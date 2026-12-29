# SERVANT PostgreSQL Full-CRUD & Benchmark Plugin Ecosystem — Implementation Plan

Turns SERVANT's dynamic `.zip` plugin ecosystem into a **shared real-world PostgreSQL management & benchmarking lab** across Node.js 26, Python 3.15, Go 1.27, and PHP 8.6 — using **one shared `postgres:17-alpine` container** and **3-tier least-privilege role enforcement**.

Because SERVANT is in active development with no public legacy consumers, the plugin manifest schema (`manifest.schema.json`) and MCP server auth/guard layer are upgraded **cleanly in place** (no legacy shims or duplicate routes).

---

## Locked-In Architectural Decisions

| Decision | Choice | Rationale |
| :--- | :--- | :--- |
| **Driver Strategy** | **Host-provided optional pool (`db:postgres`)** | Inactive when `DATABASE_URL_*` env vars are unset (zero idle RAM); enables native pooling, tiny plugin ZIPs, and Go `wazero` compatibility. |
| **Go Plugin Approach** | **Host DB bridge (`pgx/v5` in Go host, called from `wazero` WASM)** | Preserves `CGO_ENABLED=0` static Alpine builds, full WASM sandboxing, deterministic `Close()` unload, and fair `pgxpool` benchmarking. |
| **Rollout Scope** | **Phase 1: Contract + Postgres Compose + Node & Python → Phase 2: Go & PHP** | Phase 1 is 100% locally testable without Docker; locks contract details before porting to Go & PHP. |
| **MCP Access Model** | **3-Tier Scoped Roles** | `MCP_READONLY_TOKEN` (`servant_ro`) → `MCP_TOKEN` (`servant_rw`) → `PG_ADMIN_TOKEN` (`servant_admin`, non-superuser `CREATEDB`/`CREATEROLE`). |
| **Destructive Safety** | **`dry_run: true` + `confirm: "<exact-name>"`** | Prevents accidental LLM drops on `pg_db_drop`, `pg_schema_drop`, `pg_table_drop`, `pg_index_drop`, `pg_user_drop`, and `pg_row_delete`. |
| **Benchmark Core** | **Core Suite First** | `status`, `tables`, `bench/seed`, `bench/point-read`, `bench/list`, `bench/write`, `bench/tx` with `statement_timeout = 2000ms` (JSONB/FTS queued for v1.1). |

---

## 3-Tier Role & Token Mapping

| Tier | MCP Token Env | Postgres Role | Allowed Scope |
| :--- | :--- | :--- | :--- |
| **`readonly`** (rank `0`) | `MCP_READONLY_TOKEN` | `servant_ro` | Inspect DBs, schemas, tables, columns, roles, grants, row reads, read-only benchmarks. |
| **`operator`** (rank `1`) | `MCP_TOKEN` / `MCP_TOKEN_PREVIOUS` | `servant_rw` | All `readonly` + table/index DDL inside app DB, row CRUD, benchmark seed/write/tx. |
| **`pg-admin`** (rank `2`) | `PG_ADMIN_TOKEN` | `servant_admin` | All `operator` + CRUD databases, schemas, roles/users, grants, and capped raw SQL escape hatch. |

> **Fail-Closed Rule**: Never pass the PostgreSQL superuser (`postgres`) DSN to SERVANT containers. Leave `PG_ADMIN_TOKEN` unset to completely disable cluster-level DB/user/grant mutations.

---

## Mandatory Security Guardrails

1. **Typed Tools + Strict Identifier Quoting**: Validate all DB, schema, table, column, index, and role identifiers against `^[a-zA-Z_][a-zA-Z0-9_]{0,62}$` and double-quote them safely (`"ident"`). Parameterize all row values (`$1`, `$2`, ...).
2. **Protected System Objects**: Refuse to drop or alter `postgres`, `template0`, `template1`, `pg_catalog`, `information_schema`, `servant_ro`, `servant_rw`, or `servant_admin`.
3. **Secret Redaction**: Never return passwords, hashes, or full DSNs in MCP responses, errors, or `servant_tail_logs`.
4. **Confirmation Guards**: Every destructive route sets `"destructive": true, "requiresConfirm": true` in `manifest.json`; MCP enforces `destructiveHint: true` and non-empty `confirm` (when `dry_run !== true`), and the plugin requires `confirm === exactTargetName`.
5. **Bounded Queries**: Enforce `statement_timeout = '2000ms'` and strict row `LIMIT` caps (`1..500`) across reads and the optional `pg-admin` SQL escape hatch.

---

## Phase 2 Blueprint: Go (`wazero` WASM) & PHP 8.6

### Go 1.27 (`templates/go` & `templates/go-fiber`)
- Because raw `wazero` WASM guests cannot open TCP sockets directly, expose a compact **host module (`servant_db`)** backed by pure-Go `github.com/jackc/pgx/v5/pgxpool` (preserves `CGO_ENABLED=0` static Alpine build):
  - `db_query(role_ptr, role_len, sql_ptr, sql_len, params_json_ptr, params_json_len) -> result_ptr_len`
  - `db_exec(role_ptr, role_len, sql_ptr, sql_len, params_json_ptr, params_json_len) -> result_ptr_len`
  - `db_tx(role_ptr, role_len, ops_json_ptr, ops_json_len) -> result_ptr_len`
- Host checks the caller's role tier (`readonly`/`operator`/`pg-admin`), selects the matching `pgxpool`, applies `statement_timeout = 2000`, and returns JSON envelopes.
- Port `manifest.schema.json` additions (`db:postgres`, `minRole`, `destructive`, `requiresConfirm`) and `PG_ADMIN_TOKEN` into `plugin_manager.go` + `mcp_server.go`.

### PHP 8.6 (`templates/php`, `templates/php-frankenphp`, `templates/php-fpm-nginx`)
- Install `libpq-dev` + `docker-php-ext-install pdo_pgsql` in the 3 PHP Dockerfiles.
- Use `PDO` with `PDO::ATTR_EMULATE_PREPARES => false` and `SET LOCAL statement_timeout = 2000` per request/transaction.
- Track connection behavior accurately in benchmarks: CLI (new conn per request), PHP-FPM (`PDO::ATTR_PERSISTENT => true` pool per FPM worker), FrankenPHP (worker-scoped persistent PDO handle with reconnect-on-error).

---

## Rollout Checklist

### Phase 1 — Implemented & Locally Verified
- [x] **1. Contract & Plan**: `docs/PG_PLUGIN_ECOSYSTEM_PLAN.md` and `docs/db-contract/pg-manager-contract.json` (31 canonical routes).
- [x] **2. Shared Postgres Compose & 3-Tier Init**: `docker-compose.postgres.yml`, `scripts/postgres-init/01-init-roles.sh`, `scripts/bench-postgres.sh`, `.env.example` (syntax validated with `bash -n`).
- [x] **3. In-Place Schema & MCP Upgrade (Node + Fastify + Python + FastAPI)**: `docs/plugin-contract/manifest.schema.json`, `plugin-manager.mjs`, `mcp-server.mjs`, `plugin_manager.py`, `mcp_server.py` (added `db:postgres`, `minRole`, `destructive`, `requiresConfirm`, `PG_ADMIN_TOKEN`, and inbound `x-servant-mcp-role` / `x-servant-confirm` header stripping).
- [x] **4. `pg-manager` Plugins (Node + Python)**: `templates/plugins/pg-manager-node/` and `templates/plugins/pg-manager-python/` with real SHA-256 `manifest.json` digests and 31/31 route parity (DB/schema/table/index/user/grant/row CRUD + bounded `/sql` + 5 `/bench/*` routes).
- [x] **5. Unit & Security Tests**: `pg-core.test.mjs` (**3/3 PASS** with `fflate` stub), `test_pg_core.py` (**3/3 PASS**), `test_mcp_server.py` (**2/2 PASS**), Python 10/10 extended route parity checks, Node Fastify spoofing defense check, `node --check`, `py_compile`, `bash -n`, JSON & SHA-256 parity checks.
- [x] **6. Docs & Studio Viewer**: Updated `.env.example`, `README.md`, `docs/PLUGIN_ECOSYSTEM.md`, `docs/MCP_ECOSYSTEM.md`, `CHANGELOG.md`, `app/api/docs/route.ts`.
- [x] **7. PapiHost AI Hub Contribution**: Searched existing standards first (zero duplicates), passed `dry_run: true` secret scanning, and published 3 `verified` global standards to `https://applh.com/mcp` (`three-tier-least-privilege-postgres-mcp-crud` / `std_13720c09e2b281f2`, `zero-dep-hybrid-vfs-and-hardened-zip-mounts` / `std_c0111d3b269f768e`, `wasm-host-db-bridge-for-cgo-free-go-plugins` / `std_d34f5b7247cc8bc8`). No token was saved to repository files.

### Phase 2 — Code Complete (Execution & Benchmarks Docker-Gated)
- [x] Port `db:postgres`, `assetPacks`, `ResolvePluginLimits`/`resolvePluginLimits`, `minRole`, `destructive`, `requiresConfirm`, `PG_ADMIN_TOKEN`, `-32004 / INSUFFICIENT_ROLE`, `-32602 / CONFIRMATION_REQUIRED`, and inbound/public `x-servant-mcp-role` / `x-servant-confirm` spoofing stripping to Go (`templates/go`, `templates/go-fiber`) and PHP (`templates/php`, `templates/php-frankenphp`, `templates/php-fpm-nginx`).
- [x] Add pure-Go (`CGO_ENABLED=0` safe, zero new `go.mod` deps) `servant_db` host bridge contract (`templates/go/pg_bridge.go`, `templates/go-fiber/pg_bridge.go`) ready for a 5-line `pgxpool` adapter.
- [x] Add `pdo_pgsql` to all 3 PHP Dockerfiles and ship `templates/plugins/pg-manager-go/` (`manifest.template.json` placeholder awaiting `plugin.wasm` build) & `templates/plugins/pg-manager-php/` (real SHA-256 `manifest.json`, 31/31 route parity).
- [ ] Compile/test Go & PHP templates and `pg-manager-go` (`plugin.wasm` + real `checksumSha256`) and run `scripts/bench-postgres.sh` across all 9 variants against `docker-compose.postgres.yml` (Docker-gated: `go`, `php`, and `docker` are not installed in this container).
