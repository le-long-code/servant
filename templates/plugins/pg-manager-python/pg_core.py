"""Pure, dependency-free PostgreSQL full-CRUD & benchmark handler core for SERVANT."""

from __future__ import annotations

import json
import random
import re
import time
from typing import Any
from urllib.parse import unquote

IDENT_RE = re.compile(r"^[a-zA-Z_][a-zA-Z0-9_]{0,62}$")
DSN_RE = re.compile(r"postgres(?:ql)?://[^\s'\"]+", re.IGNORECASE)

ROLE_RANK = {"readonly": 0, "operator": 1, "pg-admin": 2}
PROTECTED_DBS = frozenset({"postgres", "template0", "template1"})
PROTECTED_SCHEMAS = frozenset({"pg_catalog", "information_schema", "pg_toast"})
PROTECTED_ROLES = frozenset({"postgres", "servant_ro", "servant_rw", "servant_admin"})

ALLOWED_COL_TYPES = frozenset(
    {
        "BIGINT",
        "BIGSERIAL",
        "INTEGER",
        "SERIAL",
        "SMALLINT",
        "TEXT",
        "BOOLEAN",
        "TIMESTAMPTZ",
        "TIMESTAMP",
        "DATE",
        "JSONB",
        "JSON",
        "UUID",
        "NUMERIC",
        "DOUBLE PRECISION",
        "BYTEA",
    }
)

ALLOWED_PRIVILEGES = frozenset({"SELECT", "INSERT", "UPDATE", "DELETE", "USAGE", "CREATE", "ALL PRIVILEGES"})

READONLY_SQL_KEYWORDS = frozenset({"SELECT", "WITH", "VALUES", "TABLE", "SHOW", "EXPLAIN"})
DDL_SQL_KEYWORDS = frozenset({"CREATE", "ALTER", "DROP", "ANALYZE", "REINDEX", "COMMENT", "VACUUM", "CLUSTER"})
MUTATING_CTE_RE = re.compile(
    r"\b(INSERT|UPDATE|DELETE|MERGE|CREATE|ALTER|DROP|TRUNCATE|GRANT|REVOKE|COPY|CALL|DO|SET|RESET|LOCK|EXECUTE|PREPARE|DEALLOCATE|INTO)\b",
    re.IGNORECASE,
)
INTO_RE = re.compile(r"\bINTO\b", re.IGNORECASE)
ROW_LOCK_RE = re.compile(
    r"\b(?:FOR\s+(?:NO\s+KEY\s+UPDATE|UPDATE|KEY\s+SHARE|SHARE)|LOCK\s+IN\s+SHARE\s+MODE)\b",
    re.IGNORECASE,
)
LEADING_WORDS_RE = re.compile(r"^[A-Za-z_]+(?:\s+[A-Za-z_]+)?")
DOLLAR_TAG_RE = re.compile(r"^\$([A-Za-z_][A-Za-z0-9_]*)?\$")


def _is_ident_char(ch: str) -> bool:
    return bool(ch) and (ch.isalnum() or ch in ("_", "$"))


def strip_sql_comments_and_literals(raw_sql: str) -> str:
    """Strip PostgreSQL comments (nested /* ... */ and --) and neutralize literals/quoted identifiers."""
    if "\x00" in raw_sql:
        raise PgPluginError(400, "INVALID_SQL", "sql must not contain null bytes")
    length = len(raw_sql)
    i = 0
    out: list[str] = []

    while i < length:
        ch = raw_sql[i]
        nxt = raw_sql[i + 1] if i + 1 < length else ""

        if ch == "-" and nxt == "-":
            i += 2
            while i < length and raw_sql[i] != "\n":
                i += 1
            out.append("\n")
            continue

        if ch == "/" and nxt == "*":
            i += 2
            depth = 1
            while i < length and depth > 0:
                if raw_sql[i] == "/" and i + 1 < length and raw_sql[i + 1] == "*":
                    depth += 1
                    i += 2
                elif raw_sql[i] == "*" and i + 1 < length and raw_sql[i + 1] == "/":
                    depth -= 1
                    i += 2
                else:
                    i += 1
            if depth != 0:
                raise PgPluginError(400, "INVALID_SQL", "Unterminated SQL block comment")
            out.append(" ")
            continue

        if ch == "'":
            prev = raw_sql[i - 1] if i > 0 else ""
            prev_prev = raw_sql[i - 2] if i > 1 else ""
            is_escape = prev in ("E", "e") and not _is_ident_char(prev_prev)
            i += 1
            closed = False
            while i < length:
                if is_escape and raw_sql[i] == "\\" and i + 1 < length:
                    i += 2
                    continue
                if raw_sql[i] == "'":
                    if i + 1 < length and raw_sql[i + 1] == "'":
                        i += 2
                        continue
                    i += 1
                    closed = True
                    break
                i += 1
            if not closed:
                raise PgPluginError(400, "INVALID_SQL", "Unterminated SQL string literal")
            out.append(" ' ' ")
            continue

        if ch == '"':
            i += 1
            closed = False
            while i < length:
                if raw_sql[i] == '"':
                    if i + 1 < length and raw_sql[i + 1] == '"':
                        i += 2
                        continue
                    i += 1
                    closed = True
                    break
                i += 1
            if not closed:
                raise PgPluginError(400, "INVALID_SQL", "Unterminated SQL quoted identifier")
            out.append(' "id" ')
            continue

        if ch == "$":
            tag_match = DOLLAR_TAG_RE.match(raw_sql[i:])
            if tag_match:
                tag = tag_match.group(0)
                close_idx = raw_sql.find(tag, i + len(tag))
                if close_idx == -1:
                    raise PgPluginError(400, "INVALID_SQL", "Unterminated SQL dollar-quoted literal")
                i = close_idx + len(tag)
                out.append(" ' ' ")
                continue

        out.append(ch)
        i += 1

    return "".join(out)


def validate_sql_statement(raw_sql: Any, *, read_only: bool = False) -> dict[str, Any]:
    sql = str(raw_sql or "").strip()
    if not sql or len(sql) > 4000:
        raise PgPluginError(400, "INVALID_SQL", "sql must be 1..4000 characters")
    stripped = strip_sql_comments_and_literals(sql).strip()
    if not stripped:
        raise PgPluginError(400, "INVALID_SQL", "sql must contain an executable statement")
    if stripped.endswith(";"):
        stripped = stripped[:-1].strip()
    if not stripped:
        raise PgPluginError(400, "INVALID_SQL", "sql must contain an executable statement")
    if ";" in stripped:
        raise PgPluginError(400, "STACKED_QUERY_FORBIDDEN", "Multiple or stacked SQL statements are not allowed")

    m = LEADING_WORDS_RE.match(stripped)
    tokens = m.group(0).upper().split() if m else []
    first = tokens[0] if tokens else ""
    second = tokens[1] if len(tokens) > 1 else ""

    if first in READONLY_SQL_KEYWORDS:
        if first == "WITH" and MUTATING_CTE_RE.search(stripped):
            raise PgPluginError(400, "WRITABLE_CTE_FORBIDDEN", "Writable or mutating WITH CTE statements are not allowed on /sql")
        if first in ("SELECT", "VALUES") and INTO_RE.search(stripped):
            raise PgPluginError(400, "WRITE_SQL_FORBIDDEN", "SELECT ... INTO is not allowed on /sql")
        if first == "EXPLAIN" and MUTATING_CTE_RE.search(stripped):
            raise PgPluginError(400, "WRITE_SQL_FORBIDDEN", "EXPLAIN wrapping a mutating or DDL statement is not allowed on /sql")
        if ROW_LOCK_RE.search(stripped):
            raise PgPluginError(
                400,
                "READ_ONLY_SQL_VIOLATION" if read_only else "WRITE_SQL_FORBIDDEN",
                "Row-locking clauses (FOR UPDATE/SHARE) are not allowed on /sql",
            )
        return {"sql": sql, "kind": "readonly", "readOnly": bool(read_only)}

    if first in DDL_SQL_KEYWORDS:
        if first == "ALTER" and second == "SYSTEM":
            raise PgPluginError(400, "SQL_NOT_ALLOWED", "ALTER SYSTEM is not allowed via /sql")
        if read_only:
            raise PgPluginError(400, "READ_ONLY_SQL_VIOLATION", f'DDL statement "{first}" is not allowed in read-only mode')
        return {"sql": sql, "kind": "ddl", "readOnly": False}

    raise PgPluginError(
        400,
        "SQL_NOT_ALLOWED",
        f'Statement "{first or "unknown"}" is not allowed on /sql (use dedicated parameterized routes for row DML, roles, and grants)',
    )


class PgPluginError(Exception):
    def __init__(self, status: int, code: str, message: str) -> None:
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message


def assert_ident(raw: Any, label: str = "identifier") -> str:
    val = str(raw or "").strip()
    if not IDENT_RE.match(val):
        raise PgPluginError(400, "INVALID_IDENTIFIER", f"Invalid {label}: must match ^[a-zA-Z_][a-zA-Z0-9_]{{0,62}}$")
    return val


def q_ident(raw: Any, label: str = "identifier") -> str:
    return f'"{assert_ident(raw, label)}"'


def q_table(schema_raw: Any, table_raw: Any) -> str:
    schema = assert_ident(schema_raw or "public", "schema")
    table = assert_ident(table_raw, "table")
    if schema.lower() in PROTECTED_SCHEMAS:
        raise PgPluginError(403, "PROTECTED_SCHEMA", f"Cannot modify protected schema: {schema}")
    return f"{q_ident(schema, 'schema')}.{q_ident(table, 'table')}"


def redact_secrets(text: Any) -> str:
    return DSN_RE.sub("postgres://[REDACTED]", str(text or ""))


def assert_role(caller_role: str, min_role: str) -> None:
    if ROLE_RANK.get(caller_role, -1) < ROLE_RANK.get(min_role, 99):
        raise PgPluginError(403, "INSUFFICIENT_ROLE", f'Role "{caller_role or "unknown"}" requires "{min_role}"')


def assert_confirm(provided: Any, expected: str) -> None:
    if not isinstance(provided, str) or provided != expected:
        raise PgPluginError(400, "CONFIRMATION_MISMATCH", f'Destructive operation requires confirm="{expected}"')


def _get_pool(pools: dict[str, Any], role: str) -> Any:
    pool = pools.get(role)
    if pool is None or not hasattr(pool, "query"):
        suffix = "RO" if role == "readonly" else ("RW" if role == "operator" else "ADMIN")
        raise PgPluginError(503, "POSTGRES_UNCONFIGURED", f'PostgreSQL pool for role "{role}" is not configured (set DATABASE_URL_{suffix})')
    return pool


def _run_in_tx(pool: Any, fn: Any) -> Any:
    if hasattr(pool, "with_tx"):
        return pool.with_tx(fn)
    pool.query("BEGIN", [])
    try:
        out = fn(pool)
        pool.query("COMMIT", [])
        return out
    except Exception:
        pool.query("ROLLBACK", [])
        raise


def _match_path(pattern: str, actual: str) -> dict[str, str] | None:
    p_parts = [p for p in pattern.split("/") if p]
    a_parts = [p for p in str(actual or "/").split("/") if p]
    if len(p_parts) != len(a_parts):
        return None
    params: dict[str, str] = {}
    for p, a in zip(p_parts, a_parts):
        if p.startswith(":"):
            params[p[1:]] = unquote(a)
        elif p != a:
            return None
    return params


def _header(headers: dict[str, Any] | None, name: str) -> str:
    if not isinstance(headers, dict):
        return ""
    target = name.lower()
    for k, v in headers.items():
        if str(k).lower() == target:
            return str(v or "")
    return ""


def _resp(status: int, body: dict[str, Any]) -> dict[str, Any]:
    return {"status": status, "headers": {"content-type": "application/json"}, "body": body}


def handle_pg_request(req: dict[str, Any], pools: dict[str, Any]) -> dict[str, Any]:
    method = str(req.get("method") or "GET").upper()
    req_path = str(req.get("path") or "/").split("?", 1)[0] or "/"
    query = req.get("query") if isinstance(req.get("query"), dict) else {}
    raw_body = req.get("body")
    body = raw_body if isinstance(raw_body, dict) else {}
    headers = req.get("headers") if isinstance(req.get("headers"), dict) else {}
    role = _header(headers, "x-servant-mcp-role") or "readonly"
    confirm = _header(headers, "x-servant-confirm") or (body.get("confirm") if isinstance(body.get("confirm"), str) else "")

    try:
        if method == "GET" and req_path == "/status":
            assert_role(role, "readonly")
            t0 = time.monotonic()
            res = _get_pool(pools, role).query(
                "SELECT version() AS version, current_database() AS database, current_user AS active_user, (SELECT count(*)::int FROM pg_stat_activity) AS active_connections",
                [],
            )
            row = res["rows"][0] if res["rows"] else {}
            return _resp(200, {"ok": True, "latencyMs": round((time.monotonic() - t0) * 1000, 2), "role": role, **row})

        if method == "GET" and req_path == "/dbs":
            assert_role(role, "readonly")
            res = _get_pool(pools, role).query(
                "SELECT datname AS name, pg_get_userbyid(datdba) AS owner, pg_database_size(datname) AS size_bytes FROM pg_database WHERE datistemplate = false ORDER BY datname",
                [],
            )
            return _resp(200, {"databases": res["rows"]})

        if method == "POST" and req_path == "/dbs":
            assert_role(role, "pg-admin")
            db_name = assert_ident(body.get("name"), "database name")
            if db_name.lower() in PROTECTED_DBS:
                raise PgPluginError(403, "PROTECTED_DATABASE", f'Database "{db_name}" is protected')
            owner_sql = f" OWNER {q_ident(body['owner'], 'owner')}" if body.get("owner") else ""
            sql = f"CREATE DATABASE {q_ident(db_name, 'database name')}{owner_sql}"
            if body.get("dryRun"):
                return _resp(200, {"dryRun": True, "sql": sql})
            _get_pool(pools, "pg-admin").query(sql, [])
            return _resp(201, {"created": True, "name": db_name})

        m = _match_path("/dbs/:name", req_path)
        if method == "DELETE" and m is not None:
            assert_role(role, "pg-admin")
            db_name = assert_ident(m["name"], "database name")
            if db_name.lower() in PROTECTED_DBS:
                raise PgPluginError(403, "PROTECTED_DATABASE", f'Refusing to drop system database "{db_name}"')
            assert_confirm(confirm, db_name)
            _get_pool(pools, "pg-admin").query(f"DROP DATABASE IF EXISTS {q_ident(db_name, 'database name')}", [])
            return _resp(200, {"dropped": True, "name": db_name})

        if method == "GET" and req_path == "/schemas":
            assert_role(role, "readonly")
            res = _get_pool(pools, role).query(
                "SELECT schema_name AS name, schema_owner AS owner FROM information_schema.schemata WHERE schema_name NOT LIKE 'pg_%' AND schema_name <> 'information_schema' ORDER BY schema_name",
                [],
            )
            return _resp(200, {"schemas": res["rows"]})

        if method == "POST" and req_path == "/schemas":
            assert_role(role, "pg-admin")
            s_name = assert_ident(body.get("name"), "schema name")
            if s_name.lower() in PROTECTED_SCHEMAS:
                raise PgPluginError(403, "PROTECTED_SCHEMA", f'Schema "{s_name}" is protected')
            auth_sql = f" AUTHORIZATION {q_ident(body['owner'], 'owner')}" if body.get("owner") else ""
            _get_pool(pools, "pg-admin").query(f"CREATE SCHEMA IF NOT EXISTS {q_ident(s_name, 'schema name')}{auth_sql}", [])
            return _resp(201, {"created": True, "name": s_name})

        m = _match_path("/schemas/:name", req_path)
        if method == "DELETE" and m is not None:
            assert_role(role, "pg-admin")
            s_name = assert_ident(m["name"], "schema name")
            if s_name.lower() in PROTECTED_SCHEMAS:
                raise PgPluginError(403, "PROTECTED_SCHEMA", f'Refusing to drop protected schema "{s_name}"')
            assert_confirm(confirm, s_name)
            cascade = " CASCADE" if body.get("cascade") is True else " RESTRICT"
            _get_pool(pools, "pg-admin").query(f"DROP SCHEMA IF EXISTS {q_ident(s_name, 'schema name')}{cascade}", [])
            return _resp(200, {"dropped": True, "name": s_name})

        if method == "GET" and req_path == "/tables":
            assert_role(role, "readonly")
            if query.get("schema"):
                res = _get_pool(pools, role).query(
                    "SELECT schemaname AS schema, relname AS name, n_live_tup::bigint AS estimated_rows FROM pg_stat_user_tables WHERE schemaname = %s ORDER BY relname",
                    [assert_ident(query["schema"], "schema")],
                )
            else:
                res = _get_pool(pools, role).query(
                    "SELECT schemaname AS schema, relname AS name, n_live_tup::bigint AS estimated_rows FROM pg_stat_user_tables ORDER BY schemaname, relname",
                    [],
                )
            return _resp(200, {"tables": res["rows"]})

        m = _match_path("/tables/:name", req_path)
        if method == "GET" and m is not None:
            assert_role(role, "readonly")
            schema = assert_ident(query.get("schema") or "public", "schema")
            table = assert_ident(m["name"], "table")
            cols = _get_pool(pools, role).query(
                "SELECT column_name AS name, data_type AS type, is_nullable AS nullable, column_default AS default_value FROM information_schema.columns WHERE table_schema = %s AND table_name = %s ORDER BY ordinal_position",
                [schema, table],
            )
            idxs = _get_pool(pools, role).query(
                "SELECT indexname AS name, indexdef AS definition FROM pg_indexes WHERE schemaname = %s AND tablename = %s ORDER BY indexname",
                [schema, table],
            )
            return _resp(200, {"schema": schema, "name": table, "columns": cols["rows"], "indexes": idxs["rows"]})

        if method == "POST" and req_path == "/tables":
            assert_role(role, "operator")
            tbl_sql = q_table(body.get("schema") or "public", body.get("name"))
            columns = body.get("columns") if isinstance(body.get("columns"), list) else []
            if not columns or len(columns) > 64:
                raise PgPluginError(400, "INVALID_COLUMNS", "columns must contain 1..64 definitions")
            defs = []
            for col in columns:
                c_type = str(col.get("type") or "").strip().upper()
                if c_type not in ALLOWED_COL_TYPES:
                    raise PgPluginError(400, "INVALID_COLUMN_TYPE", f"Unsupported column type: {col.get('type')}")
                parts = [q_ident(col.get("name"), "column name"), c_type]
                if col.get("primaryKey"):
                    parts.append("PRIMARY KEY")
                if col.get("unique"):
                    parts.append("UNIQUE")
                if col.get("notNull"):
                    parts.append("NOT NULL")
                defs.append(" ".join(parts))
            _get_pool(pools, role).query(f"CREATE TABLE IF NOT EXISTS {tbl_sql} ({', '.join(defs)})", [])
            return _resp(201, {"created": True, "table": body.get("name"), "schema": body.get("schema") or "public"})

        if method == "PATCH" and m is not None:
            assert_role(role, "operator")
            tbl_sql = q_table(body.get("schema") or "public", m["name"])
            action = str(body.get("action") or "add_column")
            if action == "add_column":
                col = body.get("column") if isinstance(body.get("column"), dict) else {}
                c_type = str(col.get("type") or "").strip().upper()
                if c_type not in ALLOWED_COL_TYPES:
                    raise PgPluginError(400, "INVALID_COLUMN_TYPE", f"Unsupported column type: {col.get('type')}")
                not_null = " NOT NULL" if col.get("notNull") else ""
                _get_pool(pools, role).query(
                    f"ALTER TABLE {tbl_sql} ADD COLUMN IF NOT EXISTS {q_ident(col.get('name'), 'column name')} {c_type}{not_null}",
                    [],
                )
                return _resp(200, {"altered": True, "table": m["name"], "action": action})
            if action == "rename_column":
                from_col = q_ident(body.get("from"), "column name")
                to_col = q_ident(body.get("to"), "new column name")
                _get_pool(pools, role).query(f"ALTER TABLE {tbl_sql} RENAME COLUMN {from_col} TO {to_col}", [])
                return _resp(200, {"altered": True, "table": m["name"], "action": action})
            raise PgPluginError(400, "INVALID_ACTION", f"Unsupported alter action: {action}")

        if method == "DELETE" and m is not None:
            assert_role(role, "operator")
            table = assert_ident(m["name"], "table")
            assert_confirm(confirm, table)
            tbl_sql = q_table(body.get("schema") or query.get("schema") or "public", table)
            _get_pool(pools, role).query(f"DROP TABLE IF EXISTS {tbl_sql}", [])
            return _resp(200, {"dropped": True, "table": table})

        if method == "POST" and req_path == "/indexes":
            assert_role(role, "operator")
            idx_name = q_ident(body.get("name"), "index name")
            tbl_sql = q_table(body.get("schema") or "public", body.get("table"))
            raw_cols = body.get("columns") if isinstance(body.get("columns"), list) else []
            cols = [q_ident(c, "column") for c in raw_cols]
            if not cols:
                raise PgPluginError(400, "INVALID_COLUMNS", "columns must be a non-empty array")
            unique_sql = "UNIQUE " if body.get("unique") else ""
            _get_pool(pools, role).query(f"CREATE {unique_sql}INDEX IF NOT EXISTS {idx_name} ON {tbl_sql} ({', '.join(cols)})", [])
            return _resp(201, {"created": True, "name": body.get("name")})

        m = _match_path("/indexes/:name", req_path)
        if method == "DELETE" and m is not None:
            assert_role(role, "operator")
            idx_name = assert_ident(m["name"], "index name")
            assert_confirm(confirm, idx_name)
            schema_sql = q_ident(body.get("schema") or query.get("schema") or "public", "schema")
            _get_pool(pools, role).query(f"DROP INDEX IF EXISTS {schema_sql}.{q_ident(idx_name, 'index name')}", [])
            return _resp(200, {"dropped": True, "name": idx_name})

        if method == "GET" and req_path == "/users":
            assert_role(role, "readonly")
            res = _get_pool(pools, role).query(
                "SELECT rolname AS name, rolsuper AS is_superuser, rolcreatedb AS can_create_db, rolcreaterole AS can_create_role, rolcanlogin AS can_login FROM pg_roles WHERE rolname NOT LIKE 'pg_%' ORDER BY rolname",
                [],
            )
            return _resp(200, {"users": res["rows"]})

        if method == "POST" and req_path == "/users":
            assert_role(role, "pg-admin")
            user_name = assert_ident(body.get("name"), "role name")
            if user_name.lower() in PROTECTED_ROLES:
                raise PgPluginError(403, "PROTECTED_ROLE", f'Role "{user_name}" is protected')
            password = str(body.get("password") or "")
            if len(password) < 12:
                raise PgPluginError(400, "WEAK_PASSWORD", "password must be at least 12 characters")
            safe_pass = password.replace("'", "''")
            login_flag = "NOLOGIN" if body.get("canLogin") is False else "LOGIN"
            cdb_flag = "CREATEDB" if body.get("canCreateDb") is True else "NOCREATEDB"
            _get_pool(pools, "pg-admin").query(
                f"CREATE ROLE {q_ident(user_name, 'role name')} {login_flag} NOSUPERUSER {cdb_flag} NOCREATEROLE PASSWORD '{safe_pass}'",
                [],
            )
            return _resp(201, {"created": True, "name": user_name, "canLogin": body.get("canLogin") is not False})

        m = _match_path("/users/:name/rotate-password", req_path)
        if method == "POST" and m is not None:
            assert_role(role, "pg-admin")
            user_name = assert_ident(m["name"], "role name")
            if user_name.lower() in PROTECTED_ROLES:
                raise PgPluginError(403, "PROTECTED_ROLE", f'Refusing to rotate protected role "{user_name}" via plugin')
            password = str(body.get("password") or "")
            if len(password) < 12:
                raise PgPluginError(400, "WEAK_PASSWORD", "password must be at least 12 characters")
            safe_pass = password.replace("'", "''")
            _get_pool(pools, "pg-admin").query(f"ALTER ROLE {q_ident(user_name, 'role name')} WITH PASSWORD '{safe_pass}'", [])
            return _resp(200, {"rotated": True, "name": user_name})

        m = _match_path("/users/:name", req_path)
        if method == "DELETE" and m is not None:
            assert_role(role, "pg-admin")
            user_name = assert_ident(m["name"], "role name")
            if user_name.lower() in PROTECTED_ROLES:
                raise PgPluginError(403, "PROTECTED_ROLE", f'Refusing to drop protected role "{user_name}"')
            assert_confirm(confirm, user_name)
            _get_pool(pools, "pg-admin").query(f"DROP ROLE IF EXISTS {q_ident(user_name, 'role name')}", [])
            return _resp(200, {"dropped": True, "name": user_name})

        if method == "GET" and req_path == "/grants":
            assert_role(role, "readonly")
            res = _get_pool(pools, role).query(
                "SELECT grantee, table_schema AS schema, table_name AS table, privilege_type AS privilege FROM information_schema.role_table_grants WHERE table_schema NOT IN ('pg_catalog', 'information_schema') ORDER BY grantee, table_schema, table_name LIMIT 200",
                [],
            )
            return _resp(200, {"grants": res["rows"]})

        if method == "POST" and req_path in ("/grants", "/grants/revoke"):
            assert_role(role, "pg-admin")
            privs = body.get("privileges")
            if not isinstance(privs, list) or not privs:
                raise PgPluginError(400, "INVALID_PRIVILEGES", "privileges must be a non-empty array")
            clean_privs = []
            for p in privs:
                up = str(p or "").strip().upper()
                if up not in ALLOWED_PRIVILEGES:
                    raise PgPluginError(400, "INVALID_PRIVILEGES", f"Disallowed privilege: {p}")
                clean_privs.append(up)
            is_revoke = req_path == "/grants/revoke"
            tbl_sql = q_table(body.get("schema") or "public", body.get("table"))
            target_role = q_ident(body.get("role"), "role name")
            sql = (
                f"REVOKE {', '.join(clean_privs)} ON TABLE {tbl_sql} FROM {target_role}"
                if is_revoke
                else f"GRANT {', '.join(clean_privs)} ON TABLE {tbl_sql} TO {target_role}"
            )
            _get_pool(pools, "pg-admin").query(sql, [])
            return _resp(200, {"ok": True, "action": "revoke" if is_revoke else "grant", "role": body.get("role"), "table": body.get("table")})

        m = _match_path("/rows/:table", req_path)
        if method == "GET" and m is not None:
            assert_role(role, "readonly")
            tbl_sql = q_table(query.get("schema") or "public", m["table"])
            limit = max(1, min(500, int(query.get("limit") or 50)))
            offset = max(0, int(query.get("offset") or 0))
            res = _get_pool(pools, role).query(f"SELECT * FROM {tbl_sql} LIMIT %s OFFSET %s", [limit, offset])
            return _resp(200, {"rows": res["rows"], "count": len(res["rows"]), "limit": limit, "offset": offset})

        if method == "POST" and m is not None:
            assert_role(role, "operator")
            tbl_sql = q_table(body.get("schema") or "public", m["table"])
            data = body.get("data") if isinstance(body.get("data"), dict) else None
            if not data:
                raise PgPluginError(400, "INVALID_DATA", "body.data must be a non-empty object")
            keys = list(data.keys())
            cols = [q_ident(k, "column") for k in keys]
            placeholders = ["%s"] * len(keys)
            values = [data[k] for k in keys]
            res = _get_pool(pools, role).query(
                f"INSERT INTO {tbl_sql} ({', '.join(cols)}) VALUES ({', '.join(placeholders)}) RETURNING *",
                values,
            )
            return _resp(201, {"row": res["rows"][0] if res["rows"] else None})

        m = _match_path("/rows/:table/:id", req_path)
        if method == "PATCH" and m is not None:
            assert_role(role, "operator")
            tbl_sql = q_table(body.get("schema") or "public", m["table"])
            data = body.get("data") if isinstance(body.get("data"), dict) else None
            if not data:
                raise PgPluginError(400, "INVALID_DATA", "body.data must be a non-empty object")
            keys = list(data.keys())
            assigns = [f"{q_ident(k, 'column')} = %s" for k in keys]
            values = [data[k] for k in keys] + [m["id"]]
            res = _get_pool(pools, role).query(
                f"UPDATE {tbl_sql} SET {', '.join(assigns)} WHERE id = %s RETURNING *",
                values,
            )
            updated = res.get("rowCount", len(res["rows"])) > 0
            return _resp(200 if updated else 404, {"row": res["rows"][0] if res["rows"] else None, "updated": updated})

        if method == "DELETE" and m is not None:
            assert_role(role, "operator")
            assert_confirm(confirm, m["id"])
            tbl_sql = q_table(body.get("schema") or query.get("schema") or "public", m["table"])
            res = _get_pool(pools, role).query(f"DELETE FROM {tbl_sql} WHERE id = %s", [m["id"]])
            return _resp(200, {"deleted": res.get("rowCount", 0) > 0, "id": m["id"]})

        if method == "POST" and req_path == "/sql":
            assert_role(role, "pg-admin")
            assert_confirm(confirm, "EXECUTE")
            read_only = body.get("readOnly") is True or str(body.get("mode") or "").lower() == "readonly"
            validated = validate_sql_statement(body.get("sql"), read_only=read_only)
            params = body.get("params") if isinstance(body.get("params"), list) else []

            def _exec(tx: Any) -> Any:
                tx.query("SET LOCAL statement_timeout = 2000", [])
                if validated["readOnly"]:
                    tx.query("SET LOCAL transaction_read_only = on", [])
                return tx.query(validated["sql"], params)

            res = _run_in_tx(_get_pool(pools, "pg-admin"), _exec)
            rows = res["rows"]
            return _resp(
                200,
                {
                    "sqlKind": validated["kind"],
                    "rowCount": res.get("rowCount", len(rows)),
                    "rows": rows[:500],
                    "truncated": len(rows) > 500,
                },
            )

        if method == "POST" and req_path == "/bench/seed":
            assert_role(role, "operator")
            count = max(1, min(1000, int(body.get("count") or 100)))
            res = _get_pool(pools, role).query(
                "INSERT INTO bench.items (slug, title, payload, counter) SELECT 'item-' || g, 'Benchmark Item ' || g, jsonb_build_object('index', g), g FROM generate_series(1, %s) AS g ON CONFLICT (slug) DO NOTHING",
                [count],
            )
            return _resp(200, {"seeded": True, "requested": count, "inserted": res.get("rowCount", 0)})

        m = _match_path("/bench/point-read/:id", req_path)
        if method == "GET" and m is not None:
            assert_role(role, "readonly")
            item_id = int(m["id"])
            if item_id < 1:
                raise PgPluginError(400, "INVALID_ID", "id must be a positive integer")
            res = _get_pool(pools, role).query(
                "SELECT id, slug, title, payload, counter, updated_at FROM bench.items WHERE id = %s",
                [item_id],
            )
            return _resp(200 if res["rows"] else 404, {"item": res["rows"][0] if res["rows"] else None})

        if method == "GET" and req_path == "/bench/list":
            assert_role(role, "readonly")
            limit = max(1, min(500, int(query.get("limit") or 50)))
            res = _get_pool(pools, role).query(
                "SELECT id, slug, title, counter, updated_at FROM bench.items ORDER BY id ASC LIMIT %s",
                [limit],
            )
            return _resp(200, {"items": res["rows"], "count": len(res["rows"])})

        if method == "POST" and req_path == "/bench/write":
            assert_role(role, "operator")
            prefix = assert_ident(body.get("slugPrefix") or "bench", "slugPrefix")
            slug = f"{prefix}_{int(time.time() * 1000)}_{random.randint(0, 99999)}"
            res = _get_pool(pools, role).query(
                "INSERT INTO bench.items (slug, title, payload, counter) VALUES (%s, %s, %s::jsonb, 1) RETURNING id, slug, counter",
                [slug, f"Bench {slug}", json.dumps({"ts": int(time.time() * 1000)})],
            )
            return _resp(201, {"item": res["rows"][0] if res["rows"] else None})

        if method == "POST" and req_path == "/bench/tx":
            assert_role(role, "operator")
            item_id = max(1, int(body.get("itemId") or 1))

            def _tx(tx: Any) -> dict[str, Any]:
                upd = tx.query(
                    "UPDATE bench.items SET counter = counter + 1, updated_at = NOW() WHERE id = %s RETURNING id, counter",
                    [item_id],
                )
                got = tx.query("SELECT id, slug, counter FROM bench.items WHERE id = %s", [item_id])
                return {
                    "updated": upd["rows"][0] if upd["rows"] else None,
                    "item": got["rows"][0] if got["rows"] else None,
                }

            out = _run_in_tx(_get_pool(pools, role), _tx)
            return _resp(200, {"txOk": True, **out})

        return _resp(404, {"error": True, "code": "ROUTE_NOT_FOUND", "message": f"No route for {method} {req_path}"})
    except PgPluginError as err:
        return _resp(err.status, {"error": True, "code": err.code, "message": redact_secrets(err.message)})
    except Exception as exc:
        return _resp(500, {"error": True, "code": "PG_ERROR", "message": redact_secrets(exc)})
