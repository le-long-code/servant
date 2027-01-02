import json
from pathlib import Path
import sys
import unittest

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / "templates" / "python"))
sys.path.insert(0, str(ROOT / "templates" / "plugins" / "pg-manager-python"))

from mcp_server import McpServer  # noqa: E402
from pg_core import handle_pg_request, redact_secrets  # noqa: E402
from plugin_manager import validate_manifest  # noqa: E402


class _MockPool:
    def __init__(self, role: str, calls: list[dict]) -> None:
        self.role = role
        self.calls = calls

    def query(self, sql: str, params: list | None = None) -> dict:
        p = params or []
        self.calls.append({"role": self.role, "sql": sql, "params": p})
        if "version()" in sql:
            return {"rows": [{"version": "PostgreSQL 17.0", "database": "servant", "active_user": self.role}], "rowCount": 1}
        if "UPDATE bench.items" in sql:
            return {"rows": [{"id": p[0], "counter": 2}], "rowCount": 1}
        if "SELECT id, slug, title, payload" in sql:
            return {"rows": [{"id": p[0], "slug": "item-1", "counter": 1}], "rowCount": 1}
        return {"rows": [], "rowCount": 1}


class PgManagerPythonTests(unittest.TestCase):
    def setUp(self) -> None:
        self.calls: list[dict] = []
        self.pools = {
            "readonly": _MockPool("servant_ro", self.calls),
            "operator": _MockPool("servant_rw", self.calls),
            "pg-admin": _MockPool("servant_admin", self.calls),
        }
        manifest_path = ROOT / "templates" / "plugins" / "pg-manager-python" / "manifest.json"
        self.manifest = json.loads(manifest_path.read_text(encoding="utf-8"))

    def test_manifest_valid(self) -> None:
        res = validate_manifest(self.manifest)
        self.assertTrue(res["ok"], res.get("errors"))
        self.assertIn("db:postgres", self.manifest["permissions"])

    def test_roles_protected_objects_confirm_and_redaction(self) -> None:
        st = handle_pg_request({"method": "GET", "path": "/status", "headers": {"x-servant-mcp-role": "readonly"}}, self.pools)
        self.assertEqual(st["status"], 200)
        self.assertEqual(st["body"]["active_user"], "servant_ro")

        denied = handle_pg_request({"method": "POST", "path": "/dbs", "headers": {"x-servant-mcp-role": "operator"}, "body": {"name": "appdb"}}, self.pools)
        self.assertEqual(denied["status"], 403)
        self.assertEqual(denied["body"]["code"], "INSUFFICIENT_ROLE")

        prot = handle_pg_request({"method": "DELETE", "path": "/dbs/postgres", "headers": {"x-servant-mcp-role": "pg-admin", "x-servant-confirm": "postgres"}}, self.pools)
        self.assertEqual(prot["status"], 403)
        self.assertEqual(prot["body"]["code"], "PROTECTED_DATABASE")

        bad_confirm = handle_pg_request({"method": "DELETE", "path": "/dbs/appdb", "headers": {"x-servant-mcp-role": "pg-admin", "x-servant-confirm": "nope"}}, self.pools)
        self.assertEqual(bad_confirm["status"], 400)

        ok_drop = handle_pg_request({"method": "DELETE", "path": "/dbs/appdb", "headers": {"x-servant-mcp-role": "pg-admin", "x-servant-confirm": "appdb"}}, self.pools)
        self.assertEqual(ok_drop["status"], 200)

        bad_ident = handle_pg_request({"method": "GET", "path": "/rows/users;DROP", "headers": {"x-servant-mcp-role": "readonly"}}, self.pools)
        self.assertEqual(bad_ident["status"], 400)

        ok_sql = handle_pg_request({"method": "POST", "path": "/sql", "headers": {"x-servant-mcp-role": "pg-admin", "x-servant-confirm": "EXECUTE"}, "body": {"sql": "SELECT 1"}}, self.pools)
        self.assertEqual(ok_sql["status"], 200)
        self.assertTrue(any("statement_timeout = 2000" in c["sql"] for c in self.calls))

        self.assertEqual(redact_secrets("err postgres://u:pw@host:5432/db"), "err postgres://[REDACTED]")

    def test_mcp_server_3_tier_guards(self) -> None:
        manifest = self.manifest
        pools = self.pools

        class _FakePm:
            def list_plugins(self) -> dict:
                return {"revision": 1, "plugins": [{"id": manifest["id"], "version": manifest["version"], "status": "active", "routes": manifest["routes"]}]}

            def dispatch(self, _pid: str, req: dict) -> dict:
                return handle_pg_request(req, pools)

        srv = McpServer(
            _FakePm(),  # type: ignore[arg-type]
            get_mcp_token=lambda: "op-tok",
            get_mcp_readonly_token=lambda: "ro-tok",
            get_pg_admin_token=lambda: "pg-adm-tok",
            get_allowed_origins=lambda: "",
        )

        def rpc(token: str, method: str, params: dict) -> dict:
            status, _hdrs, body = srv.handle_request(
                method="POST",
                headers={"authorization": f"Bearer {token}"},
                raw_body=json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).encode("utf-8"),
            )
            self.assertEqual(status, 200)
            assert body is not None
            return body

        who = rpc("pg-adm-tok", "tools/call", {"name": "servant_whoami", "arguments": {}})
        self.assertEqual(who["result"]["structuredContent"]["role"], "pg-admin")
        self.assertEqual(who["result"]["structuredContent"]["roleRank"], 2)

        listed = rpc("op-tok", "tools/list", {})
        drop_db = next(t for t in listed["result"]["tools"] if "dbs_name" in t["name"])
        self.assertTrue(drop_db["annotations"]["destructiveHint"])

        denied = rpc("op-tok", "tools/call", {"name": drop_db["name"], "arguments": {"pathParams": {"name": "appdb"}, "confirm": "appdb"}})
        self.assertEqual(denied["error"]["code"], -32004)
        self.assertEqual(denied["error"]["data"]["code"], "INSUFFICIENT_ROLE")

        no_confirm = rpc("pg-adm-tok", "tools/call", {"name": drop_db["name"], "arguments": {"pathParams": {"name": "appdb"}}})
        self.assertEqual(no_confirm["error"]["code"], -32602)
        self.assertEqual(no_confirm["error"]["data"]["code"], "CONFIRMATION_REQUIRED")

        ok = rpc("pg-adm-tok", "tools/call", {"name": drop_db["name"], "arguments": {"pathParams": {"name": "appdb"}, "confirm": "appdb"}})
        self.assertFalse(ok["result"]["isError"])
        self.assertTrue(ok["result"]["structuredContent"]["body"]["dropped"])

    def test_sql_guard_blocks_bypass_vectors_and_enforces_readonly_ddl(self) -> None:
        def run_sql(body: dict) -> dict:
            return handle_pg_request(
                {
                    "method": "POST",
                    "path": "/sql",
                    "headers": {"x-servant-mcp-role": "pg-admin", "x-servant-confirm": "EXECUTE"},
                    "body": body,
                },
                self.pools,
            )

        blocked_cases = [
            ("SELECT 1; DROP TABLE users", "STACKED_QUERY_FORBIDDEN"),
            ("SELECT 1; ;", "STACKED_QUERY_FORBIDDEN"),
            ("/* lead */ CREATE TABLE t (id int); DROP TABLE u", "STACKED_QUERY_FORBIDDEN"),
            ("SELECT E'it\\'s'; DROP TABLE users", "STACKED_QUERY_FORBIDDEN"),
            ("SELECT $$ok$$; DROP TABLE users", "STACKED_QUERY_FORBIDDEN"),
            ("WITH d AS (DELETE FROM items RETURNING *) SELECT * FROM d", "WRITABLE_CTE_FORBIDDEN"),
            ("/* sneaky */ WITH u AS (UPDATE items SET x = 1 RETURNING *) SELECT * FROM u", "WRITABLE_CTE_FORBIDDEN"),
            ("-- line comment\n/* /* nested */ */\nWITH i AS (INSERT INTO items VALUES (1) RETURNING *) SELECT * FROM i", "WRITABLE_CTE_FORBIDDEN"),
            ("/* comment */ SELECT * FROM items INTO backup_items", "WRITE_SQL_FORBIDDEN"),
            ("SELECT * FROM items FOR UPDATE", "WRITE_SQL_FORBIDDEN"),
            ("SELECT * FROM items FOR NO KEY UPDATE", "WRITE_SQL_FORBIDDEN"),
            ("SELECT * FROM items FOR SHARE", "WRITE_SQL_FORBIDDEN"),
            ("SELECT * FROM items FOR KEY SHARE", "WRITE_SQL_FORBIDDEN"),
            ("SELECT * FROM items LOCK IN SHARE MODE", "WRITE_SQL_FORBIDDEN"),
            ("EXPLAIN ANALYZE DELETE FROM items", "WRITE_SQL_FORBIDDEN"),
            ("/* bypass */ SET statement_timeout = 0", "SQL_NOT_ALLOWED"),
            ("-- bypass\nALTER SYSTEM SET shared_buffers = '1GB'", "SQL_NOT_ALLOWED"),
            ("DELETE FROM items WHERE id = 1", "SQL_NOT_ALLOWED"),
            ("/* only a comment */", "INVALID_SQL"),
            ("/* unterminated comment SELECT 1", "INVALID_SQL"),
            ("SELECT 1\x00", "INVALID_SQL"),
        ]
        for sql, expected_code in blocked_cases:
            res = run_sql({"sql": sql})
            self.assertEqual(res["status"], 400, f"expected 400 for: {sql}")
            self.assertEqual(res["body"]["code"], expected_code, f"expected {expected_code} for: {sql}, got {res['body']['code']}")

        ro_lock = run_sql({"sql": "SELECT * FROM items FOR UPDATE", "readOnly": True})
        self.assertEqual(ro_lock["status"], 400)
        self.assertEqual(ro_lock["body"]["code"], "READ_ONLY_SQL_VIOLATION")

        ro_ddl = run_sql({"sql": "/* ok */ CREATE TABLE temp_items (id int)", "readOnly": True})
        self.assertEqual(ro_ddl["status"], 400)
        self.assertEqual(ro_ddl["body"]["code"], "READ_ONLY_SQL_VIOLATION")

        ok_ddl = run_sql({"sql": "/* migration */ CREATE INDEX idx_items ON public.items (id);"})
        self.assertEqual(ok_ddl["status"], 200)
        self.assertEqual(ok_ddl["body"]["sqlKind"], "ddl")

        ok_queries = [
            "/* lead */ /* /* nested */ */ SELECT 'DELETE; DROP TABLE x' AS \"insert\", created_at FROM items; -- trailing",
            "-- header\nWITH RECURSIVE t AS (SELECT 1 AS n UNION ALL SELECT n + 1 FROM t WHERE n < 3) SELECT * FROM t",
            "EXPLAIN SELECT id FROM items WHERE id = %s",
        ]
        for sql in ok_queries:
            self.calls.clear()
            res = run_sql({"sql": sql, "readOnly": True})
            self.assertEqual(res["status"], 200, f"expected 200 for: {sql}, got {res['body']}")
            self.assertEqual(res["body"]["sqlKind"], "readonly")
            self.assertTrue(any(c["sql"] == "SET LOCAL transaction_read_only = on" for c in self.calls))


if __name__ == "__main__":
    unittest.main()

