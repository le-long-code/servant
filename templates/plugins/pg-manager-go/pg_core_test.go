package main

import (
	"context"
	"errors"
	"strings"
	"testing"
)

type fakeDBClient struct {
	queries []string
	roles   []string
	err     error
}

func (f *fakeDBClient) Query(_ context.Context, role, sql string, _ []any) (DBQueryResult, error) {
	f.roles = append(f.roles, role)
	f.queries = append(f.queries, sql)
	if f.err != nil {
		return DBQueryResult{}, f.err
	}
	return DBQueryResult{
		Rows:     []map[string]any{{"id": 1, "slug": "item-1", "counter": 2}},
		RowCount: 1,
	}, nil
}

func (f *fakeDBClient) WithTx(ctx context.Context, role string, fn func(func(string, []any) (DBQueryResult, error)) error) error {
	return fn(func(sql string, params []any) (DBQueryResult, error) {
		return f.Query(ctx, role, sql, params)
	})
}

func TestProtectedResourcesAndConfirmGuards(t *testing.T) {
	db := &fakeDBClient{}

	// Readonly blocked from creating database
	res := HandlePgRequest(context.Background(), PluginRequest{
		Method:  "POST",
		Path:    "/dbs",
		Headers: map[string]string{"x-servant-mcp-role": "readonly"},
		Body:    map[string]any{"name": "appdb"},
	}, db)
	if res.Status != 403 || res.Body["code"] != "INSUFFICIENT_ROLE" {
		t.Fatalf("expected 403 INSUFFICIENT_ROLE, got %d %v", res.Status, res.Body)
	}

	// Protected DB drop refused even for pg-admin
	res = HandlePgRequest(context.Background(), PluginRequest{
		Method:  "DELETE",
		Path:    "/dbs/postgres",
		Headers: map[string]string{"x-servant-mcp-role": "pg-admin", "x-servant-confirm": "postgres"},
	}, db)
	if res.Status != 403 || res.Body["code"] != "PROTECTED_DATABASE" {
		t.Fatalf("expected 403 PROTECTED_DATABASE, got %d %v", res.Status, res.Body)
	}

	// Destructive /sql requires confirm="EXECUTE"
	res = HandlePgRequest(context.Background(), PluginRequest{
		Method:  "POST",
		Path:    "/sql",
		Headers: map[string]string{"x-servant-mcp-role": "pg-admin", "x-servant-confirm": "WRONG"},
		Body:    map[string]any{"sql": "SELECT 1"},
	}, db)
	if res.Status != 400 || res.Body["code"] != "CONFIRMATION_MISMATCH" {
		t.Fatalf("expected 400 CONFIRMATION_MISMATCH, got %d %v", res.Status, res.Body)
	}

	// Valid /sql runs SET LOCAL statement_timeout = 2000 first
	res = HandlePgRequest(context.Background(), PluginRequest{
		Method:  "POST",
		Path:    "/sql",
		Headers: map[string]string{"x-servant-mcp-role": "pg-admin", "x-servant-confirm": "EXECUTE"},
		Body:    map[string]any{"sql": "SELECT 1"},
	}, db)
	if res.Status != 200 || len(db.queries) < 2 || db.queries[0] != "SET LOCAL statement_timeout = 2000" {
		t.Fatalf("expected 200 with statement_timeout guard, got %d %v", res.Status, db.queries)
	}
}

func TestIdentifierValidationAndSecretRedaction(t *testing.T) {
	db := &fakeDBClient{}

	// Reject SQL injection in table name
	res := HandlePgRequest(context.Background(), PluginRequest{
		Method:  "GET",
		Path:    "/rows/users;DROP%20TABLE%20x",
		Headers: map[string]string{"x-servant-mcp-role": "readonly"},
	}, db)
	if res.Status != 400 || res.Body["code"] != "INVALID_IDENTIFIER" {
		t.Fatalf("expected 400 INVALID_IDENTIFIER, got %d %v", res.Status, res.Body)
	}

	// Redact DSNs in database errors
	db.err = errors.New("dial failed: postgres://servant_admin:supersecret@postgres:5432/servant")
	res = HandlePgRequest(context.Background(), PluginRequest{
		Method:  "GET",
		Path:    "/status",
		Headers: map[string]string{"x-servant-mcp-role": "readonly"},
	}, db)
	msg, _ := res.Body["message"].(string)
	if res.Status != 500 || strings.Contains(msg, "supersecret") || !strings.Contains(msg, "postgres://[REDACTED]") {
		t.Fatalf("expected redacted DSN error, got %d %q", res.Status, msg)
	}
}

func TestBenchRoutesAndRoleForwarding(t *testing.T) {
	db := &fakeDBClient{}

	res := HandlePgRequest(context.Background(), PluginRequest{
		Method:  "POST",
		Path:    "/bench/tx",
		Headers: map[string]string{"x-servant-mcp-role": "operator"},
		Body:    map[string]any{"itemId": float64(7)},
	}, db)
	if res.Status != 200 || res.Body["txOk"] != true {
		t.Fatalf("expected 200 txOk, got %d %v", res.Status, res.Body)
	}
	if len(db.roles) != 2 || db.roles[0] != "operator" {
		t.Fatalf("expected operator role forwarding, got %v", db.roles)
	}
}

func TestSQLGuardBypassVectorsAndReadOnlyDDL(t *testing.T) {
	db := &fakeDBClient{}
	runSQL := func(body map[string]any) PluginResponse {
		return HandlePgRequest(context.Background(), PluginRequest{
			Method:  "POST",
			Path:    "/sql",
			Headers: map[string]string{"x-servant-mcp-role": "pg-admin", "x-servant-confirm": "EXECUTE"},
			Body:    body,
		}, db)
	}

	blocked := []struct {
		sql  string
		code string
	}{
		{"SELECT 1; DROP TABLE users", "STACKED_QUERY_FORBIDDEN"},
		{"SELECT 1; ;", "STACKED_QUERY_FORBIDDEN"},
		{"/* lead */ CREATE TABLE t (id int); DROP TABLE u", "STACKED_QUERY_FORBIDDEN"},
		{"SELECT E'it\\'s'; DROP TABLE users", "STACKED_QUERY_FORBIDDEN"},
		{"SELECT $$ok$$; DROP TABLE users", "STACKED_QUERY_FORBIDDEN"},
		{"WITH d AS (DELETE FROM items RETURNING *) SELECT * FROM d", "WRITABLE_CTE_FORBIDDEN"},
		{"/* sneaky */ WITH u AS (UPDATE items SET x = 1 RETURNING *) SELECT * FROM u", "WRITABLE_CTE_FORBIDDEN"},
		{"-- line comment\n/* /* nested */ */\nWITH i AS (INSERT INTO items VALUES (1) RETURNING *) SELECT * FROM i", "WRITABLE_CTE_FORBIDDEN"},
		{"/* comment */ SELECT * FROM items INTO backup_items", "WRITE_SQL_FORBIDDEN"},
		{"EXPLAIN ANALYZE DELETE FROM items", "WRITE_SQL_FORBIDDEN"},
		{"/* bypass */ SET statement_timeout = 0", "SQL_NOT_ALLOWED"},
		{"-- bypass\nALTER SYSTEM SET shared_buffers = '1GB'", "SQL_NOT_ALLOWED"},
		{"DELETE FROM items WHERE id = 1", "SQL_NOT_ALLOWED"},
		{"/* only a comment */", "INVALID_SQL"},
		{"/* unterminated comment SELECT 1", "INVALID_SQL"},
		{"SELECT 1\x00", "INVALID_SQL"},
	}
	for _, tc := range blocked {
		res := runSQL(map[string]any{"sql": tc.sql})
		if res.Status != 400 || res.Body["code"] != tc.code {
			t.Fatalf("for %q expected 400 %s, got %d %v", tc.sql, tc.code, res.Status, res.Body)
		}
	}

	roDDL := runSQL(map[string]any{"sql": "/* ok */ CREATE TABLE temp_items (id int)", "readOnly": true})
	if roDDL.Status != 400 || roDDL.Body["code"] != "READ_ONLY_SQL_VIOLATION" {
		t.Fatalf("expected 400 READ_ONLY_SQL_VIOLATION, got %d %v", roDDL.Status, roDDL.Body)
	}

	okDDL := runSQL(map[string]any{"sql": "/* migration */ CREATE INDEX idx_items ON public.items (id);"})
	if okDDL.Status != 200 || okDDL.Body["sqlKind"] != "ddl" {
		t.Fatalf("expected 200 ddl, got %d %v", okDDL.Status, okDDL.Body)
	}

	okQueries := []string{
		`/* lead */ /* /* nested */ */ SELECT 'DELETE; DROP TABLE x' AS "insert", created_at FROM items; -- trailing`,
		"-- header\nWITH RECURSIVE t AS (SELECT 1 AS n UNION ALL SELECT n + 1 FROM t WHERE n < 3) SELECT * FROM t",
		"EXPLAIN SELECT id FROM items WHERE id = $1",
	}
	for _, sqlText := range okQueries {
		db.queries = nil
		res := runSQL(map[string]any{"sql": sqlText, "readOnly": true})
		if res.Status != 200 || res.Body["sqlKind"] != "readonly" {
			t.Fatalf("for %q expected 200 readonly, got %d %v", sqlText, res.Status, res.Body)
		}
		foundRO := false
		for _, q := range db.queries {
			if q == "SET LOCAL transaction_read_only = on" {
				foundRO = true
			}
		}
		if !foundRO {
			t.Fatalf("expected SET LOCAL transaction_read_only = on for %q, got %v", sqlText, db.queries)
		}
	}
}

