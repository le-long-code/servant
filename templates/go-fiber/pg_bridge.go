package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"sync"
)

// Pure-Go (CGO_ENABLED=0 safe) host DB bridge implementing the 3-method `servant_db` ABI
// (`query`, `exec`, `tx`) for wazero WASM plugins requesting the `db:postgres` permission.
//
// Zero external dependencies are added to go.mod so offline builds remain self-contained.
// In production, wrap github.com/jackc/pgx/v5/pgxpool in a 5-line adapter implementing PgPool:
//
//	type pgxAdapter struct{ pool *pgxpool.Pool }
//	func (a pgxAdapter) Query(ctx context.Context, sql string, params []any) ([]map[string]any, int64, error) {
//	    rows, err := a.pool.Query(ctx, sql, params...)
//	    ...
//	}
//	func (a pgxAdapter) Exec(ctx context.Context, sql string, params []any) (int64, error) {
//	    tag, err := a.pool.Exec(ctx, sql, params...)
//	    return tag.RowsAffected(), err
//	}
//	func (a pgxAdapter) WithTx(ctx context.Context, fn func(PgQuerier) error) error { ... }

const (
	PgHostStatementTimeoutMs = 2000
	PgHostMaxRows            = 500
	PgHostModuleName         = "servant_db"
)

var (
	pgBridgeDSNRe = regexp.MustCompile(`(?i)postgres(ql)?://[^\s'"]+`)

	ErrPgUnconfigured = errors.New("postgres pool not configured for role")
	ErrPgRoleDenied   = errors.New("insufficient role tier for database bridge call")
)

// PgQuerier executes parameterized SQL statements within a pool or active transaction.
type PgQuerier interface {
	Query(ctx context.Context, sql string, params []any) ([]map[string]any, int64, error)
	Exec(ctx context.Context, sql string, params []any) (int64, error)
}

// PgPool extends PgQuerier with explicit transaction scoping.
type PgPool interface {
	PgQuerier
	WithTx(ctx context.Context, fn func(PgQuerier) error) error
}

// PgBridgeRequest mirrors the JSON payload passed across the `servant_db` WASM host boundary.
type PgBridgeRequest struct {
	Role       string         `json:"role"`
	SQL        string         `json:"sql,omitempty"`
	Params     []any          `json:"params,omitempty"`
	Statements []PgBridgeStmt `json:"statements,omitempty"`
	MaxRows    int            `json:"maxRows,omitempty"`
}

// PgBridgeStmt represents a single parameterized statement inside a `tx` batch call.
type PgBridgeStmt struct {
	SQL    string `json:"sql"`
	Params []any  `json:"params,omitempty"`
}

// PgBridgeResponse is the JSON envelope returned from the host bridge to the WASM guest.
type PgBridgeResponse struct {
	OK       bool             `json:"ok"`
	Rows     []map[string]any `json:"rows,omitempty"`
	RowCount int64            `json:"rowCount,omitempty"`
	Results  []PgBridgeResult `json:"results,omitempty"`
	Error    string           `json:"error,omitempty"`
	Code     string           `json:"code,omitempty"`
}

// PgBridgeResult holds one statement result inside a `tx` batch response.
type PgBridgeResult struct {
	Rows     []map[string]any `json:"rows,omitempty"`
	RowCount int64            `json:"rowCount"`
}

// PgHostBridge routes role-scoped SQL calls from isolated WASM plugins to host-owned pools.
// Plugins never receive raw PostgreSQL DSNs or credentials inside WASM linear memory.
type PgHostBridge struct {
	mu    sync.RWMutex
	pools map[string]PgPool
}

func NewPgHostBridge(pools map[string]PgPool) *PgHostBridge {
	copied := make(map[string]PgPool, len(pools))
	for k, v := range pools {
		if v != nil {
			copied[strings.ToLower(strings.TrimSpace(k))] = v
		}
	}
	return &PgHostBridge{pools: copied}
}

// SetPool registers or replaces a role-scoped pool ("readonly", "operator", or "pg-admin").
func (b *PgHostBridge) SetPool(role string, pool PgPool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	key := strings.ToLower(strings.TrimSpace(role))
	if pool == nil {
		delete(b.pools, key)
		return
	}
	b.pools[key] = pool
}

func (b *PgHostBridge) getPool(role string) (PgPool, error) {
	b.mu.RLock()
	defer b.mu.RUnlock()
	key := strings.ToLower(strings.TrimSpace(role))
	if key == "" {
		key = "readonly"
	}
	p, ok := b.pools[key]
	if !ok || p == nil {
		return nil, fmt.Errorf("%w: %s", ErrPgUnconfigured, key)
	}
	return p, nil
}

// RedactPgError removes any PostgreSQL connection URIs before errors cross the guest boundary.
func RedactPgError(err error) string {
	if err == nil {
		return ""
	}
	return pgBridgeDSNRe.ReplaceAllString(err.Error(), "postgres://[REDACTED]")
}

func clampBridgeMaxRows(req int) int {
	if req <= 0 || req > PgHostMaxRows {
		return PgHostMaxRows
	}
	return req
}

// HandleQuery implements the `servant_db.query` host call with role-scoped pool lookup and bounded rows.
func (b *PgHostBridge) HandleQuery(ctx context.Context, req PgBridgeRequest) PgBridgeResponse {
	pool, err := b.getPool(req.Role)
	if err != nil {
		return PgBridgeResponse{OK: false, Code: "POSTGRES_UNCONFIGURED", Error: RedactPgError(err)}
	}
	sqlText := strings.TrimSpace(req.SQL)
	if sqlText == "" {
		return PgBridgeResponse{OK: false, Code: "INVALID_SQL", Error: "SQL statement is required"}
	}
	limit := clampBridgeMaxRows(req.MaxRows)
	var rows []map[string]any
	var rowCount int64
	txErr := pool.WithTx(ctx, func(q PgQuerier) error {
		if _, err := q.Exec(ctx, fmt.Sprintf("SET LOCAL statement_timeout = %d", PgHostStatementTimeoutMs), nil); err != nil {
			return err
		}
		var qErr error
		rows, rowCount, qErr = q.Query(ctx, sqlText, req.Params)
		return qErr
	})
	if txErr != nil {
		return PgBridgeResponse{OK: false, Code: "DB_ERROR", Error: RedactPgError(txErr)}
	}
	if len(rows) > limit {
		rows = rows[:limit]
	}
	return PgBridgeResponse{OK: true, Rows: rows, RowCount: rowCount}
}

// HandleExec implements the `servant_db.exec` host call (disallowed for `readonly` callers).
func (b *PgHostBridge) HandleExec(ctx context.Context, req PgBridgeRequest) PgBridgeResponse {
	role := strings.ToLower(strings.TrimSpace(req.Role))
	if role == "" || role == "readonly" {
		return PgBridgeResponse{OK: false, Code: "INSUFFICIENT_ROLE", Error: ErrPgRoleDenied.Error()}
	}
	pool, err := b.getPool(role)
	if err != nil {
		return PgBridgeResponse{OK: false, Code: "POSTGRES_UNCONFIGURED", Error: RedactPgError(err)}
	}
	sqlText := strings.TrimSpace(req.SQL)
	if sqlText == "" {
		return PgBridgeResponse{OK: false, Code: "INVALID_SQL", Error: "SQL statement is required"}
	}
	var affected int64
	txErr := pool.WithTx(ctx, func(q PgQuerier) error {
		if _, err := q.Exec(ctx, fmt.Sprintf("SET LOCAL statement_timeout = %d", PgHostStatementTimeoutMs), nil); err != nil {
			return err
		}
		var eErr error
		affected, eErr = q.Exec(ctx, sqlText, req.Params)
		return eErr
	})
	if txErr != nil {
		return PgBridgeResponse{OK: false, Code: "DB_ERROR", Error: RedactPgError(txErr)}
	}
	return PgBridgeResponse{OK: true, RowCount: affected}
}

// HandleTx implements the `servant_db.tx` host call executing a batch inside one transaction.
func (b *PgHostBridge) HandleTx(ctx context.Context, req PgBridgeRequest) PgBridgeResponse {
	role := strings.ToLower(strings.TrimSpace(req.Role))
	if role == "" || role == "readonly" {
		return PgBridgeResponse{OK: false, Code: "INSUFFICIENT_ROLE", Error: ErrPgRoleDenied.Error()}
	}
	pool, err := b.getPool(role)
	if err != nil {
		return PgBridgeResponse{OK: false, Code: "POSTGRES_UNCONFIGURED", Error: RedactPgError(err)}
	}
	if len(req.Statements) == 0 || len(req.Statements) > 16 {
		return PgBridgeResponse{OK: false, Code: "INVALID_PARAMS", Error: "tx requires 1..16 statements"}
	}
	limit := clampBridgeMaxRows(req.MaxRows)
	results := make([]PgBridgeResult, 0, len(req.Statements))
	txErr := pool.WithTx(ctx, func(q PgQuerier) error {
		if _, err := q.Exec(ctx, fmt.Sprintf("SET LOCAL statement_timeout = %d", PgHostStatementTimeoutMs), nil); err != nil {
			return err
		}
		for _, stmt := range req.Statements {
			sqlText := strings.TrimSpace(stmt.SQL)
			if sqlText == "" {
				return errors.New("transaction contains an empty SQL statement")
			}
			rows, count, qErr := q.Query(ctx, sqlText, stmt.Params)
			if qErr != nil {
				return qErr
			}
			if len(rows) > limit {
				rows = rows[:limit]
			}
			results = append(results, PgBridgeResult{Rows: rows, RowCount: count})
		}
		return nil
	})
	if txErr != nil {
		return PgBridgeResponse{OK: false, Code: "DB_ERROR", Error: RedactPgError(txErr)}
	}
	return PgBridgeResponse{OK: true, Results: results}
}

// DispatchJSON parses a JSON request envelope from the WASM guest and encodes the host response.
func (b *PgHostBridge) DispatchJSON(ctx context.Context, op string, rawReq []byte) []byte {
	var req PgBridgeRequest
	if err := json.Unmarshal(rawReq, &req); err != nil {
		out, _ := json.Marshal(PgBridgeResponse{OK: false, Code: "INVALID_PARAMS", Error: "invalid bridge JSON"})
		return out
	}
	var resp PgBridgeResponse
	switch op {
	case "query":
		resp = b.HandleQuery(ctx, req)
	case "exec":
		resp = b.HandleExec(ctx, req)
	case "tx":
		resp = b.HandleTx(ctx, req)
	default:
		resp = PgBridgeResponse{OK: false, Code: "UNKNOWN_OP", Error: fmt.Sprintf("unsupported servant_db op: %s", op)}
	}
	out, _ := json.Marshal(resp)
	return out
}
