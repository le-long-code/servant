# SERVANT V2.5 MCP Upgrade — Implementation Plan

Upgrade all **9 SERVANT server templates** (`node`, `node-fastify`, `python`, `python-fastapi`, `go`, `go-fiber`, `php`, `php-frankenphp`, `php-fpm-nginx`) from MCP Server `2.4.0` to **`2.5.0`** while keeping protocol revision **`2026-07-28`**, **zero extra dependencies**, **`CGO_ENABLED=0`** static Go builds, and **stateless `application/json`** semantics.

## Goals & Prioritized Scope

1. **Tool Annotations (`annotations`) on Every Tool**
   - Core read-only tools (`servant_whoami`, `servant_server_info`, `servant_health_check`, `servant_list_plugins`, `servant_plugin_validate`, `servant_tail_logs`) emit `{ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }`.
   - `servant_invoke_plugin` emits `{ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }`.
   - Auto-exposed `plugin_<id>_<routeSlug>` tools honor optional route `readOnly` from `manifest.json`, otherwise derive hints from HTTP method (`GET`/`HEAD`/`OPTIONS` = read-only/idempotent, `PUT` = idempotent, `DELETE` = destructive/idempotent, `POST`/`PATCH`/`ALL` = mutating).
2. **Scoped & Rotating Tokens (`MCP_TOKEN`, `MCP_TOKEN_PREVIOUS`, `MCP_READONLY_TOKEN`) + `servant_whoami`**
   - Constant-time comparison against all three optional env vars (never reusing `ADMIN_TOKEN`).
   - Fail closed with HTTP `503` (`MCP_TOKEN_UNCONFIGURED`) when both `MCP_TOKEN` and `MCP_READONLY_TOKEN` are unset/empty.
   - `MCP_TOKEN_PREVIOUS` enables zero-downtime key rotation (`role: "operator"`, `rotationSlot: "previous"`).
   - `MCP_READONLY_TOKEN` grants `role: "readonly"`, `readOnly: true`, blocking non-read-only tool calls and mutating plugin HTTP methods with JSON-RPC `-32004` (`READ_ONLY_TOKEN`).
   - `servant_whoami` reports active role, read-only flag, rotation slot, server variant, and scope.
3. **Richer `manifest.json` Route Metadata**
   - Extend `docs/plugin-contract/manifest.schema.json` with optional per-route `description`, `readOnly`, `inputSchema`, and `outputSchema`.
   - Surface `description`, `annotations`, and `outputSchema` in `tools/list` for auto-exposed plugin tools.
4. **Live Metrics Resource & Sanitized Diagnostic Log Buffer**
   - Add resource `servant://server/metrics` returning uptime, active plugins, registry revision, total MCP requests, total tool calls, error count, recent error count, average & p95 latency (last 200 requests), and runtime RSS bytes.
   - Add bounded in-memory ring buffer (max 50 entries) exposed via `servant_tail_logs` (`limit` 1–50). Entries store only `timestamp`, `event`, `tool`, `method`, `status`, `durationMs`, and `role` — never tokens, auth headers, or raw request payloads.
5. **Pre-Flight `servant_plugin_validate` (Zero Disk Writes)**
   - Validate candidate `manifest.json` objects against SERVANT v1 rules (`id`, `name`, `version`, `runtime`, `entry`, `routes`, `checksumSha256`), flag route/tool-name collisions, and preview derived 64-char MCP tool names without touching `/app/data`.
6. **Deterministic `dry_run: true` Convention**
   - Support optional `dry_run: true` on `servant_invoke_plugin` and all auto-exposed plugin tools. Validates plugin ID, method, path, pathParams, read-only policy, and active plugin status, returning `{ dryRun: true, wouldInvoke: ... }` without invoking the plugin isolate.

## Explicitly Out of Scope (Kept Off Core MCP)

- Admin plugin mutations (`/admin/plugins/*` stay behind `ADMIN_TOKEN`).
- Persistent SSE worker slots (keeps PHP-FPM, FrankenPHP, and Uvicorn `--workers 2` leak-free and stateless).
- External KV/Redis dependencies (deferred to optional plugin or V2.6 `/app/data` module).

## Rollout Checklist

- [x] **Phase 1 — Shared Contract & Schemas**: Update `docs/plugin-contract/manifest.schema.json`, `docs/mcp-contract/mcp-fixtures.json`, and write `docs/MCP_V2.5_PLAN.md`.
- [x] **Phase 2 — Node.js 26 (`node`, `node-fastify`)**: Upgrade `mcp-server.mjs`, `plugin-manager.mjs`, and `mcp-server.test.mjs`; syntax-checked + direct handler suite **9/9 PASS** on both variants.
- [x] **Phase 3 — Python 3.15 (`python`, `python-fastapi`)**: Upgrade `mcp_server.py`, `plugin_manager.py`, and `test_mcp_server.py`; `python3 -m unittest` **2/2 PASS** + `py_compile` clean on both variants.
- [x] **Phase 4 — Go 1.27 (`go`, `go-fiber`)**: Upgrade `mcp_server.go`, `plugin_manager.go` (`ManifestRoute`), and `mcp_server_test.go` (preserving `CGO_ENABLED=0`, RE2-safe entry check); static audit complete, Docker verification gated.
- [x] **Phase 5 — PHP 8.6 (`php`, `php-frankenphp`, `php-fpm-nginx`)**: Upgrade `mcp_server.php`, `plugin_manager.php`, and `mcp_server_test.php`; static audit complete, Docker verification gated.
- [x] **Phase 6 — Docs, Compose, Env & Smoke Suite**: Upgrade `.env.example`, all 3 Coolify Compose files, `scripts/test-mcp.sh` (`bash -n` OK), `docs/MCP_ECOSYSTEM.md`, and `CHANGELOG.md`.

## Security Review Notes

- Constant-time checks for `MCP_TOKEN`, `MCP_TOKEN_PREVIOUS`, and `MCP_READONLY_TOKEN`.
- `servant_tail_logs` never captures `Authorization`, `Cookie`, `X-Admin-Token`, query values, or request/response bodies.
- `dry_run: true` and `servant_plugin_validate` perform zero filesystem writes and zero plugin code execution.
- Read-only tokens reject mutating tools and HTTP methods with JSON-RPC `-32004` (`READ_ONLY_TOKEN`).
- All 9 `plugin_manager` manifest validators allow and type-check optional per-route `description` (≤240 chars), `readOnly` (boolean), `inputSchema` (object), and `outputSchema` (object).

## Verification Gates

| Variant | Local Host Result | Final Docker Sign-Off |
| --- | --- | --- |
| `node`, `node-fastify` | `node --check` + direct handler suite **9/9 PASS** each (template `node_modules` not installed locally for `fflate` ZIP test) | `MODE=docker VARIANT=node ./scripts/test-mcp.sh` & `node-fastify` |
| `python` | `python3 -m unittest` **2/2 PASS** + `py_compile` OK | `MODE=docker VARIANT=python ./scripts/test-mcp.sh` |
| `python-fastapi` | `py_compile` OK (same `mcp_server.py` logic as `python`; `uvicorn`/`fastapi` not installed locally) | `MODE=docker VARIANT=python-fastapi ./scripts/test-mcp.sh` |
| `go`, `go-fiber` | Static audit OK (no local `go` toolchain) | `MODE=docker VARIANT=go ./scripts/test-mcp.sh` & `go-fiber` |
| `php`, `php-frankenphp`, `php-fpm-nginx` | Static audit OK (no local `php` toolchain) | `MODE=docker VARIANT=php ./scripts/test-mcp.sh` (all 3 PHP variants) |
| Studio helpers & contracts | `npx tsx --test lib/mcp-plan.test.ts lib/papihost-mcp.test.ts` **13/13 PASS**; `bash -n scripts/test-mcp.sh` OK; JSON schemas valid | — |
