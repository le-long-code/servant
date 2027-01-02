package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// Pure, dependency-free PostgreSQL full-CRUD & benchmark handler core for SERVANT Go WASM plugins.
// Talks to the host-owned `servant_db` ABI via a minimal DBClient interface so zero drivers or
// PostgreSQL DSNs ever enter WASM linear memory (CGO_ENABLED=0 safe).

var (
	pgIdentRe = regexp.MustCompile(`^[a-zA-Z_][a-zA-Z0-9_]{0,62}$`)
	pgDSNRe   = regexp.MustCompile(`(?i)postgres(ql)?://[^\s'"]+`)

	pgRoleRank = map[string]int{
		"readonly": 0,
		"operator": 1,
		"pg-admin": 2,
	}

	pgProtectedDBs = map[string]bool{
		"postgres": true, "template0": true, "template1": true,
	}
	pgProtectedSchemas = map[string]bool{
		"pg_catalog": true, "information_schema": true, "pg_toast": true,
	}
	pgProtectedRoles = map[string]bool{
		"postgres": true, "servant_ro": true, "servant_rw": true, "servant_admin": true,
	}

	pgAllowedColTypes = map[string]bool{
		"BIGINT": true, "BIGSERIAL": true, "INTEGER": true, "SERIAL": true,
		"SMALLINT": true, "TEXT": true, "BOOLEAN": true, "TIMESTAMPTZ": true,
		"TIMESTAMP": true, "DATE": true, "JSONB": true, "JSON": true,
		"UUID": true, "NUMERIC": true, "DOUBLE PRECISION": true, "BYTEA": true,
	}
	pgAllowedPrivileges = map[string]bool{
		"SELECT": true, "INSERT": true, "UPDATE": true, "DELETE": true,
		"USAGE": true, "CREATE": true, "ALL PRIVILEGES": true,
	}

	pgReadOnlySQLKeywords = map[string]bool{
		"SELECT": true, "WITH": true, "VALUES": true, "TABLE": true, "SHOW": true, "EXPLAIN": true,
	}
	pgDDLSQLKeywords = map[string]bool{
		"CREATE": true, "ALTER": true, "DROP": true, "ANALYZE": true,
		"REINDEX": true, "COMMENT": true, "VACUUM": true, "CLUSTER": true,
	}
	pgMutatingCTERe  = regexp.MustCompile(`(?i)\b(INSERT|UPDATE|DELETE|MERGE|CREATE|ALTER|DROP|TRUNCATE|GRANT|REVOKE|COPY|CALL|DO|SET|RESET|LOCK|EXECUTE|PREPARE|DEALLOCATE|INTO)\b`)
	pgIntoRe         = regexp.MustCompile(`(?i)\bINTO\b`)
	pgRowLockRe      = regexp.MustCompile(`(?i)\b(?:FOR\s+(?:NO\s+KEY\s+UPDATE|UPDATE|KEY\s+SHARE|SHARE)|LOCK\s+IN\s+SHARE\s+MODE)\b`)
	pgLeadingWordsRe = regexp.MustCompile(`^[A-Za-z_]+(?:\s+[A-Za-z_]+)?`)
	pgDollarTagRe    = regexp.MustCompile(`^\$([A-Za-z_][A-Za-z0-9_]*)?\$`)
)

func isSQLIdentChar(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z') || (b >= '0' && b <= '9') || b == '_' || b == '$'
}

func stripSQLCommentsAndLiterals(rawSQL string) (string, error) {
	if strings.ContainsRune(rawSQL, '\x00') {
		return "", newPgErr(400, "INVALID_SQL", "sql must not contain null bytes")
	}
	n := len(rawSQL)
	var out strings.Builder
	out.Grow(n)

	for i := 0; i < n; {
		ch := rawSQL[i]
		var next byte
		if i+1 < n {
			next = rawSQL[i+1]
		}

		// Line comment: -- ...\n
		if ch == '-' && next == '-' {
			i += 2
			for i < n && rawSQL[i] != '\n' {
				i++
			}
			out.WriteByte('\n')
			continue
		}

		// Block comment (supports PostgreSQL nested /* ... */)
		if ch == '/' && next == '*' {
			i += 2
			depth := 1
			for i < n && depth > 0 {
				if rawSQL[i] == '/' && i+1 < n && rawSQL[i+1] == '*' {
					depth++
					i += 2
				} else if rawSQL[i] == '*' && i+1 < n && rawSQL[i+1] == '/' {
					depth--
					i += 2
				} else {
					i++
				}
			}
			if depth != 0 {
				return "", newPgErr(400, "INVALID_SQL", "Unterminated SQL block comment")
			}
			out.WriteByte(' ')
			continue
		}

		// Single-quoted string literal ('...' or E'...')
		if ch == '\'' {
			var prev, prevPrev byte
			if i > 0 {
				prev = rawSQL[i-1]
			}
			if i > 1 {
				prevPrev = rawSQL[i-2]
			}
			isEscape := (prev == 'E' || prev == 'e') && !isSQLIdentChar(prevPrev)
			i++
			closed := false
			for i < n {
				if isEscape && rawSQL[i] == '\\' && i+1 < n {
					i += 2
					continue
				}
				if rawSQL[i] == '\'' {
					if i+1 < n && rawSQL[i+1] == '\'' {
						i += 2
						continue
					}
					i++
					closed = true
					break
				}
				i++
			}
			if !closed {
				return "", newPgErr(400, "INVALID_SQL", "Unterminated SQL string literal")
			}
			out.WriteString(" ' ' ")
			continue
		}

		// Double-quoted identifier ("...")
		if ch == '"' {
			i++
			closed := false
			for i < n {
				if rawSQL[i] == '"' {
					if i+1 < n && rawSQL[i+1] == '"' {
						i += 2
						continue
					}
					i++
					closed = true
					break
				}
				i++
			}
			if !closed {
				return "", newPgErr(400, "INVALID_SQL", "Unterminated SQL quoted identifier")
			}
			out.WriteString(` "id" `)
			continue
		}

		// Dollar-quoted string ($tag$...$tag$)
		if ch == '$' {
			if tag := pgDollarTagRe.FindString(rawSQL[i:]); tag != "" {
				closeRel := strings.Index(rawSQL[i+len(tag):], tag)
				if closeRel == -1 {
					return "", newPgErr(400, "INVALID_SQL", "Unterminated SQL dollar-quoted literal")
				}
				i += len(tag) + closeRel + len(tag)
				out.WriteString(" ' ' ")
				continue
			}
		}

		out.WriteByte(ch)
		i++
	}

	return out.String(), nil
}

type validatedSQL struct {
	SQL      string
	Kind     string
	ReadOnly bool
}

func validateSQLStatement(rawSQL string, readOnly bool) (validatedSQL, error) {
	sqlText := strings.TrimSpace(rawSQL)
	if sqlText == "" || len(sqlText) > 4000 {
		return validatedSQL{}, newPgErr(400, "INVALID_SQL", "sql must be 1..4000 characters")
	}
	stripped, err := stripSQLCommentsAndLiterals(sqlText)
	if err != nil {
		return validatedSQL{}, err
	}
	stripped = strings.TrimSpace(stripped)
	if stripped == "" {
		return validatedSQL{}, newPgErr(400, "INVALID_SQL", "sql must contain an executable statement")
	}
	if strings.HasSuffix(stripped, ";") {
		stripped = strings.TrimSpace(strings.TrimSuffix(stripped, ";"))
	}
	if stripped == "" {
		return validatedSQL{}, newPgErr(400, "INVALID_SQL", "sql must contain an executable statement")
	}
	if strings.Contains(stripped, ";") {
		return validatedSQL{}, newPgErr(400, "STACKED_QUERY_FORBIDDEN", "Multiple or stacked SQL statements are not allowed")
	}

	match := pgLeadingWordsRe.FindString(stripped)
	tokens := strings.Fields(strings.ToUpper(match))
	first := ""
	second := ""
	if len(tokens) > 0 {
		first = tokens[0]
	}
	if len(tokens) > 1 {
		second = tokens[1]
	}

	if pgReadOnlySQLKeywords[first] {
		if first == "WITH" && pgMutatingCTERe.MatchString(stripped) {
			return validatedSQL{}, newPgErr(400, "WRITABLE_CTE_FORBIDDEN", "Writable or mutating WITH CTE statements are not allowed on /sql")
		}
		if (first == "SELECT" || first == "VALUES") && pgIntoRe.MatchString(stripped) {
			return validatedSQL{}, newPgErr(400, "WRITE_SQL_FORBIDDEN", "SELECT ... INTO is not allowed on /sql")
		}
		if first == "EXPLAIN" && pgMutatingCTERe.MatchString(stripped) {
			return validatedSQL{}, newPgErr(400, "WRITE_SQL_FORBIDDEN", "EXPLAIN wrapping a mutating or DDL statement is not allowed on /sql")
		}
		if pgRowLockRe.MatchString(stripped) {
			code := "WRITE_SQL_FORBIDDEN"
			if readOnly {
				code = "READ_ONLY_SQL_VIOLATION"
			}
			return validatedSQL{}, newPgErr(400, code, "Row-locking clauses (FOR UPDATE/SHARE) are not allowed on /sql")
		}
		return validatedSQL{SQL: sqlText, Kind: "readonly", ReadOnly: readOnly}, nil
	}

	if pgDDLSQLKeywords[first] {
		if first == "ALTER" && second == "SYSTEM" {
			return validatedSQL{}, newPgErr(400, "SQL_NOT_ALLOWED", "ALTER SYSTEM is not allowed via /sql")
		}
		if readOnly {
			return validatedSQL{}, newPgErr(400, "READ_ONLY_SQL_VIOLATION", fmt.Sprintf(`DDL statement "%s" is not allowed in read-only mode`, first))
		}
		return validatedSQL{SQL: sqlText, Kind: "ddl", ReadOnly: false}, nil
	}

	if first == "" {
		first = "unknown"
	}
	return validatedSQL{}, newPgErr(400, "SQL_NOT_ALLOWED", fmt.Sprintf(`Statement "%s" is not allowed on /sql (use dedicated parameterized routes for row DML, roles, and grants)`, first))
}

// DBQueryResult mirrors the JSON result returned by the host `servant_db` bridge.
type DBQueryResult struct {
	Rows     []map[string]any `json:"rows"`
	RowCount int64            `json:"rowCount"`
}

// DBClient abstracts the 3-method `servant_db` host ABI (`query`, `exec`, `tx`).
type DBClient interface {
	Query(ctx context.Context, role, sql string, params []any) (DBQueryResult, error)
	WithTx(ctx context.Context, role string, fn func(q func(sql string, params []any) (DBQueryResult, error)) error) error
}

// PluginRequest matches the JSON dispatch envelope passed to SERVANT plugins.
type PluginRequest struct {
	Method  string            `json:"method"`
	Path    string            `json:"path"`
	Query   map[string]string `json:"query"`
	Headers map[string]string `json:"headers"`
	Body    map[string]any    `json:"body"`
}

// PluginResponse matches the JSON response envelope expected by SERVANT hosts.
type PluginResponse struct {
	Status  int               `json:"status"`
	Headers map[string]string `json:"headers"`
	Body    map[string]any    `json:"body"`
}

// PgError maps validation, RBAC, and confirmation failures to HTTP status envelopes.
type PgError struct {
	Status  int
	Code    string
	Message string
}

func (e *PgError) Error() string { return e.Message }

func newPgErr(status int, code, msg string) *PgError {
	return &PgError{Status: status, Code: code, Message: msg}
}

func assertIdent(raw, label string) (string, error) {
	val := strings.TrimSpace(raw)
	if !pgIdentRe.MatchString(val) {
		return "", newPgErr(400, "INVALID_IDENTIFIER", fmt.Sprintf("Invalid %s: must match ^[a-zA-Z_][a-zA-Z0-9_]{0,62}$", label))
	}
	return val, nil
}

func qIdent(raw, label string) (string, error) {
	val, err := assertIdent(raw, label)
	if err != nil {
		return "", err
	}
	return `"` + val + `"`, nil
}

func qTable(schemaRaw, tableRaw string) (string, error) {
	if strings.TrimSpace(schemaRaw) == "" {
		schemaRaw = "public"
	}
	schema, err := assertIdent(schemaRaw, "schema")
	if err != nil {
		return "", err
	}
	table, err := assertIdent(tableRaw, "table")
	if err != nil {
		return "", err
	}
	if pgProtectedSchemas[strings.ToLower(schema)] {
		return "", newPgErr(403, "PROTECTED_SCHEMA", fmt.Sprintf("Cannot modify protected schema: %s", schema))
	}
	return `"` + schema + `"."` + table + `"`, nil
}

func redactSecrets(input string) string {
	return pgDSNRe.ReplaceAllString(input, "postgres://[REDACTED]")
}

func assertRole(callerRole, minRole string) error {
	callerRank, cOk := pgRoleRank[callerRole]
	if !cOk {
		callerRank = -1
	}
	minRank, mOk := pgRoleRank[minRole]
	if !mOk {
		minRank = 99
	}
	if callerRank < minRank {
		if callerRole == "" {
			callerRole = "unknown"
		}
		return newPgErr(403, "INSUFFICIENT_ROLE", fmt.Sprintf(`Role "%s" requires "%s"`, callerRole, minRole))
	}
	return nil
}

func assertConfirm(provided, expected string) error {
	if provided == "" || provided != expected {
		return newPgErr(400, "CONFIRMATION_MISMATCH", fmt.Sprintf(`Destructive operation requires confirm="%s"`, expected))
	}
	return nil
}

func matchPgPath(pattern, actualPath string) (map[string]string, bool) {
	pTrim := strings.Trim(pattern, "/")
	aTrim := strings.Trim(actualPath, "/")
	var pParts, aParts []string
	if pTrim != "" {
		pParts = strings.Split(pTrim, "/")
	}
	if aTrim != "" {
		aParts = strings.Split(aTrim, "/")
	}
	if len(pParts) != len(aParts) {
		return nil, false
	}
	params := make(map[string]string)
	for i := range pParts {
		if strings.HasPrefix(pParts[i], ":") {
			decoded, err := url.PathUnescape(aParts[i])
			if err != nil {
				decoded = aParts[i]
			}
			params[strings.TrimPrefix(pParts[i], ":")] = decoded
		} else if pParts[i] != aParts[i] {
			return nil, false
		}
	}
	return params, true
}

func pgHeaderValue(headers map[string]string, name string) string {
	target := strings.ToLower(name)
	for k, v := range headers {
		if strings.ToLower(k) == target {
			return v
		}
	}
	return ""
}

func pgJSONResp(status int, body map[string]any) PluginResponse {
	return PluginResponse{
		Status:  status,
		Headers: map[string]string{"content-type": "application/json"},
		Body:    body,
	}
}

func pgErrResp(err error) PluginResponse {
	if pe, ok := err.(*PgError); ok {
		return pgJSONResp(pe.Status, map[string]any{
			"error":   true,
			"code":    pe.Code,
			"message": redactSecrets(pe.Message),
		})
	}
	return pgJSONResp(500, map[string]any{
		"error":   true,
		"code":    "PG_ERROR",
		"message": redactSecrets(err.Error()),
	})
}

func pgStr(m map[string]any, key string) string {
	if m == nil {
		return ""
	}
	if v, ok := m[key].(string); ok {
		return v
	}
	return ""
}

func pgClampInt(raw string, fallback, minVal, maxVal int) int {
	val, err := strconv.Atoi(strings.TrimSpace(raw))
	if err != nil {
		return fallback
	}
	if val < minVal {
		return minVal
	}
	if val > maxVal {
		return maxVal
	}
	return val
}

func validateColType(raw string) (string, error) {
	upper := strings.ToUpper(strings.TrimSpace(raw))
	if !pgAllowedColTypes[upper] {
		return "", newPgErr(400, "INVALID_COLUMN_TYPE", fmt.Sprintf("Unsupported column type: %s", raw))
	}
	return upper, nil
}

func validatePrivileges(raw any) ([]string, error) {
	arr, ok := raw.([]any)
	if !ok || len(arr) == 0 {
		return nil, newPgErr(400, "INVALID_PRIVILEGES", "privileges must be a non-empty array")
	}
	out := make([]string, 0, len(arr))
	for _, item := range arr {
		s, ok := item.(string)
		upper := strings.ToUpper(strings.TrimSpace(s))
		if !ok || !pgAllowedPrivileges[upper] {
			return nil, newPgErr(400, "INVALID_PRIVILEGES", fmt.Sprintf("Disallowed privilege: %v", item))
		}
		out = append(out, upper)
	}
	return out, nil
}

// HandlePgRequest serves all 31 canonical pg-manager routes against an injected DBClient.
func HandlePgRequest(ctx context.Context, req PluginRequest, db DBClient) PluginResponse {
	if db == nil {
		return pgJSONResp(503, map[string]any{
			"error":   true,
			"code":    "POSTGRES_UNCONFIGURED",
			"message": "servant_db host bridge is not configured",
		})
	}
	method := strings.ToUpper(strings.TrimSpace(req.Method))
	if method == "" {
		method = "GET"
	}
	reqPath := strings.Split(req.Path, "?")[0]
	if reqPath == "" {
		reqPath = "/"
	}
	role := pgHeaderValue(req.Headers, "x-servant-mcp-role")
	if role == "" {
		role = "readonly"
	}
	confirm := pgHeaderValue(req.Headers, "x-servant-confirm")
	if confirm == "" {
		confirm = pgStr(req.Body, "confirm")
	}

	// 1. Cluster status
	if method == "GET" && reqPath == "/status" {
		if err := assertRole(role, "readonly"); err != nil {
			return pgErrResp(err)
		}
		t0 := time.Now()
		res, err := db.Query(ctx, role, "SELECT version() AS version, current_database() AS database, current_user AS active_user, (SELECT count(*)::int FROM pg_stat_activity) AS active_connections", nil)
		if err != nil {
			return pgErrResp(err)
		}
		out := map[string]any{"ok": true, "latencyMs": time.Since(t0).Milliseconds(), "role": role}
		if len(res.Rows) > 0 {
			for k, v := range res.Rows[0] {
				out[k] = v
			}
		}
		return pgJSONResp(200, out)
	}

	// 2. Databases CRUD
	if method == "GET" && reqPath == "/dbs" {
		if err := assertRole(role, "readonly"); err != nil {
			return pgErrResp(err)
		}
		res, err := db.Query(ctx, role, "SELECT datname AS name, pg_get_userbyid(datdba) AS owner, pg_database_size(datname) AS size_bytes FROM pg_database WHERE datistemplate = false ORDER BY datname", nil)
		if err != nil {
			return pgErrResp(err)
		}
		return pgJSONResp(200, map[string]any{"databases": res.Rows})
	}
	if method == "POST" && reqPath == "/dbs" {
		if err := assertRole(role, "pg-admin"); err != nil {
			return pgErrResp(err)
		}
		dbName, err := assertIdent(pgStr(req.Body, "name"), "database name")
		if err != nil {
			return pgErrResp(err)
		}
		if pgProtectedDBs[strings.ToLower(dbName)] {
			return pgErrResp(newPgErr(403, "PROTECTED_DATABASE", fmt.Sprintf(`Database "%s" is protected`, dbName)))
		}
		ownerSQL := ""
		if owner := pgStr(req.Body, "owner"); owner != "" {
			qOwner, qErr := qIdent(owner, "owner")
			if qErr != nil {
				return pgErrResp(qErr)
			}
			ownerSQL = " OWNER " + qOwner
		}
		sqlText := fmt.Sprintf(`CREATE DATABASE "%s"%s`, dbName, ownerSQL)
		if dry, _ := req.Body["dryRun"].(bool); dry {
			return pgJSONResp(200, map[string]any{"dryRun": true, "sql": sqlText})
		}
		if _, err := db.Query(ctx, "pg-admin", sqlText, nil); err != nil {
			return pgErrResp(err)
		}
		return pgJSONResp(201, map[string]any{"created": true, "name": dbName})
	}
	if m, ok := matchPgPath("/dbs/:name", reqPath); ok && method == "DELETE" {
		if err := assertRole(role, "pg-admin"); err != nil {
			return pgErrResp(err)
		}
		dbName, err := assertIdent(m["name"], "database name")
		if err != nil {
			return pgErrResp(err)
		}
		if pgProtectedDBs[strings.ToLower(dbName)] {
			return pgErrResp(newPgErr(403, "PROTECTED_DATABASE", fmt.Sprintf(`Refusing to drop system database "%s"`, dbName)))
		}
		if err := assertConfirm(confirm, dbName); err != nil {
			return pgErrResp(err)
		}
		if _, err := db.Query(ctx, "pg-admin", fmt.Sprintf(`DROP DATABASE IF EXISTS "%s"`, dbName), nil); err != nil {
			return pgErrResp(err)
		}
		return pgJSONResp(200, map[string]any{"dropped": true, "name": dbName})
	}

	// 3. Schemas CRUD
	if method == "GET" && reqPath == "/schemas" {
		if err := assertRole(role, "readonly"); err != nil {
			return pgErrResp(err)
		}
		res, err := db.Query(ctx, role, "SELECT schema_name AS name, schema_owner AS owner FROM information_schema.schemata WHERE schema_name NOT LIKE 'pg_%' AND schema_name <> 'information_schema' ORDER BY schema_name", nil)
		if err != nil {
			return pgErrResp(err)
		}
		return pgJSONResp(200, map[string]any{"schemas": res.Rows})
	}
	if method == "POST" && reqPath == "/schemas" {
		if err := assertRole(role, "pg-admin"); err != nil {
			return pgErrResp(err)
		}
		schemaName, err := assertIdent(pgStr(req.Body, "name"), "schema name")
		if err != nil {
			return pgErrResp(err)
		}
		if pgProtectedSchemas[strings.ToLower(schemaName)] {
			return pgErrResp(newPgErr(403, "PROTECTED_SCHEMA", fmt.Sprintf(`Schema "%s" is protected`, schemaName)))
		}
		authSQL := ""
		if owner := pgStr(req.Body, "owner"); owner != "" {
			qOwner, qErr := qIdent(owner, "owner")
			if qErr != nil {
				return pgErrResp(qErr)
			}
			authSQL = " AUTHORIZATION " + qOwner
		}
		if _, err := db.Query(ctx, "pg-admin", fmt.Sprintf(`CREATE SCHEMA IF NOT EXISTS "%s"%s`, schemaName, authSQL), nil); err != nil {
			return pgErrResp(err)
		}
		return pgJSONResp(201, map[string]any{"created": true, "name": schemaName})
	}
	if m, ok := matchPgPath("/schemas/:name", reqPath); ok && method == "DELETE" {
		if err := assertRole(role, "pg-admin"); err != nil {
			return pgErrResp(err)
		}
		schemaName, err := assertIdent(m["name"], "schema name")
		if err != nil {
			return pgErrResp(err)
		}
		if pgProtectedSchemas[strings.ToLower(schemaName)] {
			return pgErrResp(newPgErr(403, "PROTECTED_SCHEMA", fmt.Sprintf(`Refusing to drop protected schema "%s"`, schemaName)))
		}
		if err := assertConfirm(confirm, schemaName); err != nil {
			return pgErrResp(err)
		}
		cascade := " RESTRICT"
		if c, _ := req.Body["cascade"].(bool); c {
			cascade = " CASCADE"
		}
		if _, err := db.Query(ctx, "pg-admin", fmt.Sprintf(`DROP SCHEMA IF EXISTS "%s"%s`, schemaName, cascade), nil); err != nil {
			return pgErrResp(err)
		}
		return pgJSONResp(200, map[string]any{"dropped": true, "name": schemaName})
	}

	// 4. Tables & Columns CRUD
	if method == "GET" && reqPath == "/tables" {
		if err := assertRole(role, "readonly"); err != nil {
			return pgErrResp(err)
		}
		var res DBQueryResult
		var err error
		if req.Query["schema"] != "" {
			schema, sErr := assertIdent(req.Query["schema"], "schema")
			if sErr != nil {
				return pgErrResp(sErr)
			}
			res, err = db.Query(ctx, role, "SELECT schemaname AS schema, relname AS name, n_live_tup::bigint AS estimated_rows FROM pg_stat_user_tables WHERE schemaname = $1 ORDER BY relname", []any{schema})
		} else {
			res, err = db.Query(ctx, role, "SELECT schemaname AS schema, relname AS name, n_live_tup::bigint AS estimated_rows FROM pg_stat_user_tables ORDER BY schemaname, relname", nil)
		}
		if err != nil {
			return pgErrResp(err)
		}
		return pgJSONResp(200, map[string]any{"tables": res.Rows})
	}
	if m, ok := matchPgPath("/tables/:name", reqPath); ok && method == "GET" {
		if err := assertRole(role, "readonly"); err != nil {
			return pgErrResp(err)
		}
		schemaRaw := req.Query["schema"]
		if schemaRaw == "" {
			schemaRaw = "public"
		}
		schema, err := assertIdent(schemaRaw, "schema")
		if err != nil {
			return pgErrResp(err)
		}
		table, err := assertIdent(m["name"], "table")
		if err != nil {
			return pgErrResp(err)
		}
		cols, err := db.Query(ctx, role, "SELECT column_name AS name, data_type AS type, is_nullable AS nullable, column_default AS default_value FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 ORDER BY ordinal_position", []any{schema, table})
		if err != nil {
			return pgErrResp(err)
		}
		idxs, err := db.Query(ctx, role, "SELECT indexname AS name, indexdef AS definition FROM pg_indexes WHERE schemaname = $1 AND tablename = $2 ORDER BY indexname", []any{schema, table})
		if err != nil {
			return pgErrResp(err)
		}
		return pgJSONResp(200, map[string]any{"schema": schema, "name": table, "columns": cols.Rows, "indexes": idxs.Rows})
	}
	if method == "POST" && reqPath == "/tables" {
		if err := assertRole(role, "operator"); err != nil {
			return pgErrResp(err)
		}
		schemaRaw := pgStr(req.Body, "schema")
		if schemaRaw == "" {
			schemaRaw = "public"
		}
		tblSQL, err := qTable(schemaRaw, pgStr(req.Body, "name"))
		if err != nil {
			return pgErrResp(err)
		}
		rawCols, _ := req.Body["columns"].([]any)
		if len(rawCols) == 0 || len(rawCols) > 64 {
			return pgErrResp(newPgErr(400, "INVALID_COLUMNS", "columns must contain 1..64 definitions"))
		}
		colDefs := make([]string, 0, len(rawCols))
		for _, item := range rawCols {
			cm, ok := item.(map[string]any)
			if !ok {
				return pgErrResp(newPgErr(400, "INVALID_COLUMNS", "each column definition must be an object"))
			}
			cName, err := qIdent(pgStr(cm, "name"), "column name")
			if err != nil {
				return pgErrResp(err)
			}
			cType, err := validateColType(pgStr(cm, "type"))
			if err != nil {
				return pgErrResp(err)
			}
			parts := []string{cName, cType}
			if pk, _ := cm["primaryKey"].(bool); pk {
				parts = append(parts, "PRIMARY KEY")
			}
			if uniq, _ := cm["unique"].(bool); uniq {
				parts = append(parts, "UNIQUE")
			}
			if nn, _ := cm["notNull"].(bool); nn {
				parts = append(parts, "NOT NULL")
			}
			colDefs = append(colDefs, strings.Join(parts, " "))
		}
		if _, err := db.Query(ctx, role, fmt.Sprintf("CREATE TABLE IF NOT EXISTS %s (%s)", tblSQL, strings.Join(colDefs, ", ")), nil); err != nil {
			return pgErrResp(err)
		}
		return pgJSONResp(201, map[string]any{"created": true, "table": pgStr(req.Body, "name"), "schema": schemaRaw})
	}
	if m, ok := matchPgPath("/tables/:name", reqPath); ok && method == "PATCH" {
		if err := assertRole(role, "operator"); err != nil {
			return pgErrResp(err)
		}
		tblSQL, err := qTable(pgStr(req.Body, "schema"), m["name"])
		if err != nil {
			return pgErrResp(err)
		}
		action := pgStr(req.Body, "action")
		if action == "" {
			action = "add_column"
		}
		if action == "add_column" {
			colObj, _ := req.Body["column"].(map[string]any)
			cName, err := qIdent(pgStr(colObj, "name"), "column name")
			if err != nil {
				return pgErrResp(err)
			}
			cType, err := validateColType(pgStr(colObj, "type"))
			if err != nil {
				return pgErrResp(err)
			}
			notNull := ""
			if nn, _ := colObj["notNull"].(bool); nn {
				notNull = " NOT NULL"
			}
			if _, err := db.Query(ctx, role, fmt.Sprintf("ALTER TABLE %s ADD COLUMN IF NOT EXISTS %s %s%s", tblSQL, cName, cType, notNull), nil); err != nil {
				return pgErrResp(err)
			}
			return pgJSONResp(200, map[string]any{"altered": true, "table": m["name"], "action": action})
		}
		if action == "rename_column" {
			fromCol, err := qIdent(pgStr(req.Body, "from"), "column name")
			if err != nil {
				return pgErrResp(err)
			}
			toCol, err := qIdent(pgStr(req.Body, "to"), "new column name")
			if err != nil {
				return pgErrResp(err)
			}
			if _, err := db.Query(ctx, role, fmt.Sprintf("ALTER TABLE %s RENAME COLUMN %s TO %s", tblSQL, fromCol, toCol), nil); err != nil {
				return pgErrResp(err)
			}
			return pgJSONResp(200, map[string]any{"altered": true, "table": m["name"], "action": action})
		}
		return pgErrResp(newPgErr(400, "INVALID_ACTION", fmt.Sprintf("Unsupported alter action: %s", action)))
	}
	if m, ok := matchPgPath("/tables/:name", reqPath); ok && method == "DELETE" {
		if err := assertRole(role, "operator"); err != nil {
			return pgErrResp(err)
		}
		table, err := assertIdent(m["name"], "table")
		if err != nil {
			return pgErrResp(err)
		}
		if err := assertConfirm(confirm, table); err != nil {
			return pgErrResp(err)
		}
		schemaRaw := pgStr(req.Body, "schema")
		if schemaRaw == "" {
			schemaRaw = req.Query["schema"]
		}
		tblSQL, err := qTable(schemaRaw, table)
		if err != nil {
			return pgErrResp(err)
		}
		if _, err := db.Query(ctx, role, fmt.Sprintf("DROP TABLE IF EXISTS %s", tblSQL), nil); err != nil {
			return pgErrResp(err)
		}
		return pgJSONResp(200, map[string]any{"dropped": true, "table": table})
	}

	// 5. Indexes
	if method == "POST" && reqPath == "/indexes" {
		if err := assertRole(role, "operator"); err != nil {
			return pgErrResp(err)
		}
		idxName, err := qIdent(pgStr(req.Body, "name"), "index name")
		if err != nil {
			return pgErrResp(err)
		}
		tblSQL, err := qTable(pgStr(req.Body, "schema"), pgStr(req.Body, "table"))
		if err != nil {
			return pgErrResp(err)
		}
		rawCols, _ := req.Body["columns"].([]any)
		if len(rawCols) == 0 {
			return pgErrResp(newPgErr(400, "INVALID_COLUMNS", "columns must be a non-empty array"))
		}
		cols := make([]string, 0, len(rawCols))
		for _, c := range rawCols {
			cs, _ := c.(string)
			qc, err := qIdent(cs, "column")
			if err != nil {
				return pgErrResp(err)
			}
			cols = append(cols, qc)
		}
		uniqSQL := ""
		if u, _ := req.Body["unique"].(bool); u {
			uniqSQL = "UNIQUE "
		}
		if _, err := db.Query(ctx, role, fmt.Sprintf("CREATE %sINDEX IF NOT EXISTS %s ON %s (%s)", uniqSQL, idxName, tblSQL, strings.Join(cols, ", ")), nil); err != nil {
			return pgErrResp(err)
		}
		return pgJSONResp(201, map[string]any{"created": true, "name": pgStr(req.Body, "name")})
	}
	if m, ok := matchPgPath("/indexes/:name", reqPath); ok && method == "DELETE" {
		if err := assertRole(role, "operator"); err != nil {
			return pgErrResp(err)
		}
		idxName, err := assertIdent(m["name"], "index name")
		if err != nil {
			return pgErrResp(err)
		}
		if err := assertConfirm(confirm, idxName); err != nil {
			return pgErrResp(err)
		}
		schemaRaw := pgStr(req.Body, "schema")
		if schemaRaw == "" {
			schemaRaw = req.Query["schema"]
		}
		if schemaRaw == "" {
			schemaRaw = "public"
		}
		qSchema, err := qIdent(schemaRaw, "schema")
		if err != nil {
			return pgErrResp(err)
		}
		if _, err := db.Query(ctx, role, fmt.Sprintf(`DROP INDEX IF EXISTS %s."%s"`, qSchema, idxName), nil); err != nil {
			return pgErrResp(err)
		}
		return pgJSONResp(200, map[string]any{"dropped": true, "name": idxName})
	}

	// 6. Roles / Users CRUD (passwords never echoed)
	if method == "GET" && reqPath == "/users" {
		if err := assertRole(role, "readonly"); err != nil {
			return pgErrResp(err)
		}
		res, err := db.Query(ctx, role, "SELECT rolname AS name, rolsuper AS is_superuser, rolcreatedb AS can_create_db, rolcreaterole AS can_create_role, rolcanlogin AS can_login FROM pg_roles WHERE rolname NOT LIKE 'pg_%' ORDER BY rolname", nil)
		if err != nil {
			return pgErrResp(err)
		}
		return pgJSONResp(200, map[string]any{"users": res.Rows})
	}
	if method == "POST" && reqPath == "/users" {
		if err := assertRole(role, "pg-admin"); err != nil {
			return pgErrResp(err)
		}
		userName, err := assertIdent(pgStr(req.Body, "name"), "role name")
		if err != nil {
			return pgErrResp(err)
		}
		if pgProtectedRoles[strings.ToLower(userName)] {
			return pgErrResp(newPgErr(403, "PROTECTED_ROLE", fmt.Sprintf(`Role "%s" is protected`, userName)))
		}
		password := pgStr(req.Body, "password")
		if len(password) < 12 {
			return pgErrResp(newPgErr(400, "WEAK_PASSWORD", "password must be at least 12 characters"))
		}
		canLogin := true
		if cl, exists := req.Body["canLogin"].(bool); exists {
			canLogin = cl
		}
		loginFlag := "LOGIN"
		if !canLogin {
			loginFlag = "NOLOGIN"
		}
		createDBFlag := "NOCREATEDB"
		if cdb, _ := req.Body["canCreateDb"].(bool); cdb {
			createDBFlag = "CREATEDB"
		}
		safePass := strings.ReplaceAll(password, "'", "''")
		if _, err := db.Query(ctx, "pg-admin", fmt.Sprintf(`CREATE ROLE "%s" %s NOSUPERUSER %s NOCREATEROLE PASSWORD '%s'`, userName, loginFlag, createDBFlag, safePass), nil); err != nil {
			return pgErrResp(err)
		}
		return pgJSONResp(201, map[string]any{"created": true, "name": userName, "canLogin": canLogin})
	}
	if m, ok := matchPgPath("/users/:name/rotate-password", reqPath); ok && method == "POST" {
		if err := assertRole(role, "pg-admin"); err != nil {
			return pgErrResp(err)
		}
		userName, err := assertIdent(m["name"], "role name")
		if err != nil {
			return pgErrResp(err)
		}
		if pgProtectedRoles[strings.ToLower(userName)] {
			return pgErrResp(newPgErr(403, "PROTECTED_ROLE", fmt.Sprintf(`Refusing to rotate protected role "%s" via plugin`, userName)))
		}
		password := pgStr(req.Body, "password")
		if len(password) < 12 {
			return pgErrResp(newPgErr(400, "WEAK_PASSWORD", "password must be at least 12 characters"))
		}
		safePass := strings.ReplaceAll(password, "'", "''")
		if _, err := db.Query(ctx, "pg-admin", fmt.Sprintf(`ALTER ROLE "%s" WITH PASSWORD '%s'`, userName, safePass), nil); err != nil {
			return pgErrResp(err)
		}
		return pgJSONResp(200, map[string]any{"rotated": true, "name": userName})
	}
	if m, ok := matchPgPath("/users/:name", reqPath); ok && method == "DELETE" {
		if err := assertRole(role, "pg-admin"); err != nil {
			return pgErrResp(err)
		}
		userName, err := assertIdent(m["name"], "role name")
		if err != nil {
			return pgErrResp(err)
		}
		if pgProtectedRoles[strings.ToLower(userName)] {
			return pgErrResp(newPgErr(403, "PROTECTED_ROLE", fmt.Sprintf(`Refusing to drop protected role "%s"`, userName)))
		}
		if err := assertConfirm(confirm, userName); err != nil {
			return pgErrResp(err)
		}
		if _, err := db.Query(ctx, "pg-admin", fmt.Sprintf(`DROP ROLE IF EXISTS "%s"`, userName), nil); err != nil {
			return pgErrResp(err)
		}
		return pgJSONResp(200, map[string]any{"dropped": true, "name": userName})
	}

	// 7. Grants
	if method == "GET" && reqPath == "/grants" {
		if err := assertRole(role, "readonly"); err != nil {
			return pgErrResp(err)
		}
		res, err := db.Query(ctx, role, "SELECT grantee, table_schema AS schema, table_name AS table, privilege_type AS privilege FROM information_schema.role_table_grants WHERE table_schema NOT IN ('pg_catalog', 'information_schema') ORDER BY grantee, table_schema, table_name LIMIT 200", nil)
		if err != nil {
			return pgErrResp(err)
		}
		return pgJSONResp(200, map[string]any{"grants": res.Rows})
	}
	if method == "POST" && (reqPath == "/grants" || reqPath == "/grants/revoke") {
		if err := assertRole(role, "pg-admin"); err != nil {
			return pgErrResp(err)
		}
		isRevoke := reqPath == "/grants/revoke"
		privs, err := validatePrivileges(req.Body["privileges"])
		if err != nil {
			return pgErrResp(err)
		}
		targetRole, err := qIdent(pgStr(req.Body, "role"), "role name")
		if err != nil {
			return pgErrResp(err)
		}
		tblSQL, err := qTable(pgStr(req.Body, "schema"), pgStr(req.Body, "table"))
		if err != nil {
			return pgErrResp(err)
		}
		sqlText := fmt.Sprintf("GRANT %s ON TABLE %s TO %s", strings.Join(privs, ", "), tblSQL, targetRole)
		action := "grant"
		if isRevoke {
			sqlText = fmt.Sprintf("REVOKE %s ON TABLE %s FROM %s", strings.Join(privs, ", "), tblSQL, targetRole)
			action = "revoke"
		}
		if _, err := db.Query(ctx, "pg-admin", sqlText, nil); err != nil {
			return pgErrResp(err)
		}
		return pgJSONResp(200, map[string]any{"ok": true, "action": action, "role": pgStr(req.Body, "role"), "table": pgStr(req.Body, "table")})
	}

	// 8. Rows CRUD
	if m, ok := matchPgPath("/rows/:table", reqPath); ok && method == "GET" {
		if err := assertRole(role, "readonly"); err != nil {
			return pgErrResp(err)
		}
		tblSQL, err := qTable(req.Query["schema"], m["table"])
		if err != nil {
			return pgErrResp(err)
		}
		limit := pgClampInt(req.Query["limit"], 50, 1, 500)
		offset := pgClampInt(req.Query["offset"], 0, 0, 1000000)
		res, err := db.Query(ctx, role, fmt.Sprintf("SELECT * FROM %s LIMIT $1 OFFSET $2", tblSQL), []any{limit, offset})
		if err != nil {
			return pgErrResp(err)
		}
		return pgJSONResp(200, map[string]any{"rows": res.Rows, "count": len(res.Rows), "limit": limit, "offset": offset})
	}
	if m, ok := matchPgPath("/rows/:table", reqPath); ok && method == "POST" {
		if err := assertRole(role, "operator"); err != nil {
			return pgErrResp(err)
		}
		tblSQL, err := qTable(pgStr(req.Body, "schema"), m["table"])
		if err != nil {
			return pgErrResp(err)
		}
		data, _ := req.Body["data"].(map[string]any)
		if len(data) == 0 {
			return pgErrResp(newPgErr(400, "INVALID_DATA", "body.data must be a non-empty object"))
		}
		cols := make([]string, 0, len(data))
		phs := make([]string, 0, len(data))
		vals := make([]any, 0, len(data))
		i := 1
		for k, v := range data {
			qc, err := qIdent(k, "column")
			if err != nil {
				return pgErrResp(err)
			}
			cols = append(cols, qc)
			phs = append(phs, fmt.Sprintf("$%d", i))
			vals = append(vals, v)
			i++
		}
		res, err := db.Query(ctx, role, fmt.Sprintf("INSERT INTO %s (%s) VALUES (%s) RETURNING *", tblSQL, strings.Join(cols, ", "), strings.Join(phs, ", ")), vals)
		if err != nil {
			return pgErrResp(err)
		}
		var row any
		if len(res.Rows) > 0 {
			row = res.Rows[0]
		}
		return pgJSONResp(201, map[string]any{"row": row})
	}
	if m, ok := matchPgPath("/rows/:table/:id", reqPath); ok && method == "PATCH" {
		if err := assertRole(role, "operator"); err != nil {
			return pgErrResp(err)
		}
		tblSQL, err := qTable(pgStr(req.Body, "schema"), m["table"])
		if err != nil {
			return pgErrResp(err)
		}
		data, _ := req.Body["data"].(map[string]any)
		if len(data) == 0 {
			return pgErrResp(newPgErr(400, "INVALID_DATA", "body.data must be a non-empty object"))
		}
		assigns := make([]string, 0, len(data))
		vals := make([]any, 0, len(data)+1)
		i := 1
		for k, v := range data {
			qc, err := qIdent(k, "column")
			if err != nil {
				return pgErrResp(err)
			}
			assigns = append(assigns, fmt.Sprintf("%s = $%d", qc, i))
			vals = append(vals, v)
			i++
		}
		vals = append(vals, m["id"])
		res, err := db.Query(ctx, role, fmt.Sprintf("UPDATE %s SET %s WHERE id = $%d RETURNING *", tblSQL, strings.Join(assigns, ", "), i), vals)
		if err != nil {
			return pgErrResp(err)
		}
		var row any
		if len(res.Rows) > 0 {
			row = res.Rows[0]
		}
		status := 404
		if res.RowCount > 0 {
			status = 200
		}
		return pgJSONResp(status, map[string]any{"row": row, "updated": res.RowCount > 0})
	}
	if m, ok := matchPgPath("/rows/:table/:id", reqPath); ok && method == "DELETE" {
		if err := assertRole(role, "operator"); err != nil {
			return pgErrResp(err)
		}
		if err := assertConfirm(confirm, m["id"]); err != nil {
			return pgErrResp(err)
		}
		schemaRaw := pgStr(req.Body, "schema")
		if schemaRaw == "" {
			schemaRaw = req.Query["schema"]
		}
		tblSQL, err := qTable(schemaRaw, m["table"])
		if err != nil {
			return pgErrResp(err)
		}
		res, err := db.Query(ctx, role, fmt.Sprintf("DELETE FROM %s WHERE id = $1", tblSQL), []any{m["id"]})
		if err != nil {
			return pgErrResp(err)
		}
		return pgJSONResp(200, map[string]any{"deleted": res.RowCount > 0, "id": m["id"]})
	}

	// 9. Bounded SQL Escape Hatch (pg-admin only + confirm="EXECUTE" + lexical guard)
	if method == "POST" && reqPath == "/sql" {
		if err := assertRole(role, "pg-admin"); err != nil {
			return pgErrResp(err)
		}
		if err := assertConfirm(confirm, "EXECUTE"); err != nil {
			return pgErrResp(err)
		}
		readOnlyFlag, _ := req.Body["readOnly"].(bool)
		if !readOnlyFlag && strings.EqualFold(strings.TrimSpace(pgStr(req.Body, "mode")), "readonly") {
			readOnlyFlag = true
		}
		validated, vErr := validateSQLStatement(pgStr(req.Body, "sql"), readOnlyFlag)
		if vErr != nil {
			return pgErrResp(vErr)
		}
		params, _ := req.Body["params"].([]any)
		var outRes DBQueryResult
		err := db.WithTx(ctx, "pg-admin", func(q func(sql string, params []any) (DBQueryResult, error)) error {
			if _, err := q("SET LOCAL statement_timeout = 2000", nil); err != nil {
				return err
			}
			if validated.ReadOnly {
				if _, err := q("SET LOCAL transaction_read_only = on", nil); err != nil {
					return err
				}
			}
			var qErr error
			outRes, qErr = q(validated.SQL, params)
			return qErr
		})
		if err != nil {
			return pgErrResp(err)
		}
		truncated := len(outRes.Rows) > 500
		rows := outRes.Rows
		if truncated {
			rows = rows[:500]
		}
		return pgJSONResp(200, map[string]any{"sqlKind": validated.Kind, "rowCount": outRes.RowCount, "rows": rows, "truncated": truncated})
	}

	// 10. Standardized Cross-Language Benchmark Routes
	if method == "POST" && reqPath == "/bench/seed" {
		if err := assertRole(role, "operator"); err != nil {
			return pgErrResp(err)
		}
		count := 100
		if cv, ok := req.Body["count"].(float64); ok {
			count = pgClampInt(strconv.Itoa(int(cv)), 100, 1, 1000)
		}
		res, err := db.Query(ctx, role, "INSERT INTO bench.items (slug, title, payload, counter) SELECT 'item-' || g, 'Benchmark Item ' || g, jsonb_build_object('index', g), g FROM generate_series(1, $1) AS g ON CONFLICT (slug) DO NOTHING", []any{count})
		if err != nil {
			return pgErrResp(err)
		}
		return pgJSONResp(200, map[string]any{"seeded": true, "requested": count, "inserted": res.RowCount})
	}
	if m, ok := matchPgPath("/bench/point-read/:id", reqPath); ok && method == "GET" {
		if err := assertRole(role, "readonly"); err != nil {
			return pgErrResp(err)
		}
		itemID, err := strconv.Atoi(m["id"])
		if err != nil || itemID < 1 {
			return pgErrResp(newPgErr(400, "INVALID_ID", "id must be a positive integer"))
		}
		res, err := db.Query(ctx, role, "SELECT id, slug, title, payload, counter, updated_at FROM bench.items WHERE id = $1", []any{itemID})
		if err != nil {
			return pgErrResp(err)
		}
		if len(res.Rows) == 0 {
			return pgJSONResp(404, map[string]any{"item": nil})
		}
		return pgJSONResp(200, map[string]any{"item": res.Rows[0]})
	}
	if method == "GET" && reqPath == "/bench/list" {
		if err := assertRole(role, "readonly"); err != nil {
			return pgErrResp(err)
		}
		limit := pgClampInt(req.Query["limit"], 50, 1, 500)
		res, err := db.Query(ctx, role, "SELECT id, slug, title, counter, updated_at FROM bench.items ORDER BY id ASC LIMIT $1", []any{limit})
		if err != nil {
			return pgErrResp(err)
		}
		return pgJSONResp(200, map[string]any{"items": res.Rows, "count": len(res.Rows)})
	}
	if method == "POST" && reqPath == "/bench/write" {
		if err := assertRole(role, "operator"); err != nil {
			return pgErrResp(err)
		}
		prefixRaw := pgStr(req.Body, "slugPrefix")
		if prefixRaw == "" {
			prefixRaw = "bench"
		}
		prefix, err := assertIdent(prefixRaw, "slugPrefix")
		if err != nil {
			return pgErrResp(err)
		}
		slug := fmt.Sprintf("%s_%d", prefix, time.Now().UnixNano())
		payload, _ := json.Marshal(map[string]any{"ts": time.Now().UnixMilli()})
		res, err := db.Query(ctx, role, "INSERT INTO bench.items (slug, title, payload, counter) VALUES ($1, $2, $3::jsonb, 1) RETURNING id, slug, counter", []any{slug, "Bench " + slug, string(payload)})
		if err != nil {
			return pgErrResp(err)
		}
		var item any
		if len(res.Rows) > 0 {
			item = res.Rows[0]
		}
		return pgJSONResp(201, map[string]any{"item": item})
	}
	if method == "POST" && reqPath == "/bench/tx" {
		if err := assertRole(role, "operator"); err != nil {
			return pgErrResp(err)
		}
		itemID := 1
		if iv, ok := req.Body["itemId"].(float64); ok && int(iv) >= 1 {
			itemID = int(iv)
		}
		var updated, item any
		err := db.WithTx(ctx, role, func(q func(sql string, params []any) (DBQueryResult, error)) error {
			uRes, uErr := q("UPDATE bench.items SET counter = counter + 1, updated_at = NOW() WHERE id = $1 RETURNING id, counter", []any{itemID})
			if uErr != nil {
				return uErr
			}
			if len(uRes.Rows) > 0 {
				updated = uRes.Rows[0]
			}
			fRes, fErr := q("SELECT id, slug, counter FROM bench.items WHERE id = $1", []any{itemID})
			if fErr != nil {
				return fErr
			}
			if len(fRes.Rows) > 0 {
				item = fRes.Rows[0]
			}
			return nil
		})
		if err != nil {
			return pgErrResp(err)
		}
		return pgJSONResp(200, map[string]any{"txOk": true, "updated": updated, "item": item})
	}

	return pgJSONResp(404, map[string]any{"error": true, "code": "ROUTE_NOT_FOUND", "message": fmt.Sprintf("No route for %s %s", method, reqPath)})
}
