# SERVANT MCP Ecosystem (V2.5)

Every SERVANT server template (all 4 stdlib servers and all 5 production servers) exposes a stateless **Streamable HTTP** Model Context Protocol endpoint at `POST /mcp` targeting protocol revision **`2026-07-28`** and MCP server version **`2.5.0`**.

## Design Principles

- **Stateless JSON-RPC 2.0**: No `Mcp-Session-Id`, no sticky sessions, and no persistent SSE worker slots. Clients declare `Accept: application/json, text/event-stream` and V2.5 responds with `Content-Type: application/json; charset=utf-8`.
- **Zero Extra Dependencies**: Built strictly with native standard libraries in every runtime (`node:crypto`, Python `json`/`hmac`, Go `encoding/json`/`crypto/subtle`, PHP `json_decode`/`hash_equals`), preserving Alpine footprints and `CGO_ENABLED=0` static Go builds.
- **Scoped & Rotating Fail-Closed Authentication**: MCP tokens are strictly separate from `ADMIN_TOKEN`.
  - `MCP_TOKEN` — Primary operator token (`role: "operator"`, `rotationSlot: "current"`).
  - `MCP_TOKEN_PREVIOUS` — Optional previous operator token for zero-downtime rotation (`role: "operator"`, `rotationSlot: "previous"`).
  - `MCP_READONLY_TOKEN` — Optional read-only token (`role: "readonly"`, `roleRank: 0`, `rotationSlot: "readonly"`). Allows read/inspect/`dry_run` operations and `GET`/`HEAD`/`OPTIONS` dispatches; blocks mutating methods with JSON-RPC `-32004` (`READ_ONLY_TOKEN`).
  - `PG_ADMIN_TOKEN` — Optional cluster-admin token (`role: "pg-admin"`, `roleRank: 2`, `rotationSlot: "pg-admin"`). Required for plugin routes declaring `"minRole": "pg-admin"` (e.g., PostgreSQL DB/schema/role/grant CRUD and bounded `/sql`). Leave unset to disable `pg-admin` routes completely.
  - If all MCP tokens (`MCP_TOKEN`, `MCP_READONLY_TOKEN`, and `PG_ADMIN_TOKEN`) are unset or empty, `POST /mcp` fails closed with HTTP `503` (`MCP_TOKEN_UNCONFIGURED`). Missing or invalid Bearer tokens return HTTP `401` (`UNAUTHORIZED`) via constant-time comparison.
- **DNS Rebinding Guard**: Non-empty browser `Origin` headers must match an entry in the comma-separated `MCP_ALLOWED_ORIGINS` allowlist; otherwise `POST /mcp` returns HTTP `403` (`ORIGIN_NOT_ALLOWED`). Empty `Origin` headers are allowed for CLI and server-to-server MCP clients.
- **Least Privilege & Tool Annotations**: Plugin upload, activation, deactivation, and uninstall routes remain exclusively on `/admin/plugins/*` behind `ADMIN_TOKEN`. Every MCP tool emits `annotations` (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`) so agents can gate confirmations accurately.
- **Credential & Role Header Stripping**: Before invoking any active V2.2 plugin handler through MCP, the host strips caller-supplied `authorization`, `cookie`, `proxy-authorization`, `x-admin-token`, `x-forwarded-authorization`, `x-servant-mcp-role`, and `x-servant-confirm` so clients cannot spoof elevated roles via `servant_invoke_plugin`. The host then injects the authenticated `x-servant-mcp-role` (and validated `x-servant-confirm` when provided).

## HTTP Contract (`POST /mcp`)

- **Allowed Method**: `POST` only. Other methods return HTTP `405` with `Allow: POST`.
- **Max Body Size**: `1 MiB` (`1048576` bytes). Larger payloads return HTTP `413` (`PAYLOAD_TOO_LARGE`).
- **Mirrored Headers**:
  - Response always includes `MCP-Protocol-Version: 2026-07-28` and `Cache-Control: no-store`.
  - If request includes `Mcp-Method` and it disagrees with the JSON-RPC `method`, return `-32602` (`INVALID_PARAMS`).
  - If request includes `Mcp-Name` on `tools/call` or `resources/read` and it disagrees with `params.name` or `params.uri`, return `-32602` (`INVALID_PARAMS`).
- **Single-Request Envelopes**: JSON-RPC batch arrays are rejected with HTTP `400` / `-32600` so mirrored headers and status codes stay deterministic.
- **Notifications**: Requests with `method` starting with `notifications/` and no `id` return HTTP `202 Accepted` with an empty body.

### Error Status & Code Mapping

| HTTP Status | JSON-RPC Code | `error.data.code` | Meaning |
|---|---|---|---|
| `503` | `-32003` | `MCP_TOKEN_UNCONFIGURED` | Both `MCP_TOKEN` and `MCP_READONLY_TOKEN` are unset or empty |
| `401` | `-32001` | `UNAUTHORIZED` | Missing or invalid `Authorization: Bearer <token>` |
| `403` | `-32002` | `ORIGIN_NOT_ALLOWED` | Disallowed browser `Origin` header |
| `200` | `-32004` | `READ_ONLY_TOKEN` | Read-only token attempted a mutating tool or HTTP method |
| `200` | `-32004` | `INSUFFICIENT_ROLE` | Caller token role rank is below the route's declared `minRole` (e.g., `operator` calling `pg-admin`) |
| `405` | `-32600` | `METHOD_NOT_ALLOWED` | Non-`POST` request to `/mcp` (`Allow: POST`) |
| `413` | `-32600` | `PAYLOAD_TOO_LARGE` | Request body exceeds `1 MiB` |
| `400` | `-32700` | `PARSE_ERROR` | Malformed JSON payload |
| `400` | `-32600` | `INVALID_REQUEST` | Missing `jsonrpc: "2.0"`, missing `method`, or batch array |
| `200` | `-32601` | `METHOD_NOT_FOUND` | Unsupported JSON-RPC method |
| `200` | `-32602` | `INVALID_PARAMS` | Invalid arguments, unknown tool/resource, or header mismatch |
| `200` | `-32602` | `CONFIRMATION_REQUIRED` | Route declares `requiresConfirm: true` and caller omitted `confirm` (when `dry_run !== true`) |

## Supported JSON-RPC Methods

- `initialize` — Returns `protocolVersion: "2026-07-28"`, `capabilities: { tools: { listChanged: false }, resources: { subscribe: false, listChanged: false } }`, and `serverInfo: { name, version: "2.5.0" }`.
- `notifications/initialized` — Returns HTTP `202` (empty body) when sent as a notification without `id`, or `{}` when called with an `id`.
- `ping` — Returns `{}`.
- `tools/list` — Returns the **7 core tools** (all with `annotations`) plus auto-exposed tools derived from active plugins in `registry.json`.
- `tools/call` — Executes a core tool or auto-exposed plugin tool and returns `{ content: [{ type: "text", text }], structuredContent, isError }`. Plugin tools and `servant_invoke_plugin` support optional `dry_run: true`.
- `resources/list` — Returns the **3 built-in read-only JSON resources**.
- `resources/read` — Returns `{ contents: [{ uri, mimeType: "application/json", text }] }`.

## Core Tools & Resources

| Identifier | Kind | Read-Only Hint | Description |
|---|---|---|---|
| `servant_whoami` | Core Tool | `true` | Active token role, `readOnly` flag, `rotationSlot` (`current` / `previous` / `readonly`), and allowed tool scope |
| `servant_server_info` | Core Tool | `true` | Service name, runtime identifier, tier, MCP revision, server version `2.5.0`, timestamp, and active plugin count |
| `servant_health_check` | Core Tool | `true` | Live healthy status, runtime identifier, uptime seconds, active plugin count, and registry revision |
| `servant_list_plugins` | Core Tool | `true` | Sanitized plugin list from `registry.json` including derived MCP tool names |
| `servant_invoke_plugin` | Core Tool | `false` | Fallback invoker accepting `pluginId`, `method`, `path`, optional `query`, optional `body`, and optional `dry_run` |
| `servant_plugin_validate` | Core Tool | `true` | Pre-flight validator for candidate `manifest.json` objects with derived 64-char tool-name preview (zero disk writes) |
| `servant_tail_logs` | Core Tool | `true` | Recent sanitized MCP log entries (max 50 in-memory ring buffer: `timestamp`, `event`, `tool`, `method`, `status`, `durationMs`, `role` — no headers, tokens, or bodies) |
| `servant://server/info` | Resource | — | Read-only JSON projection matching `servant_server_info` |
| `servant://plugins/registry` | Resource | — | Read-only sanitized projection of `/app/data/registry.json` (no absolute host paths or secrets) |
| `servant://server/metrics` | Resource | — | Live uptime, RSS bytes, active plugins, registry revision, request/tool/error counters, recent errors, and avg/p95 latency (last 200 requests) |

## Dynamic Plugin Tool Auto-Exposure & Rich Route Metadata

For every plugin in `registry.json` with `status === "active"`:

- Each declared route in `manifest.json` accepts `{ method, path }` plus optional V2.5 metadata:
  - `description` (string, max 240 chars) — prepended to the tool description in `tools/list`.
  - `readOnly` (boolean) — overrides default HTTP-method `readOnlyHint` derivation (`GET`/`HEAD`/`OPTIONS` = read-only, `PUT` = idempotent, `DELETE` = destructive + idempotent, `POST`/`PATCH`/`ALL` = mutating).
  - `minRole` (`"readonly"` | `"operator"` | `"pg-admin"`) — enforces minimum caller token rank across all 9 templates (`node`, `node-fastify`, `python`, `python-fastapi`, `go`, `go-fiber`, `php`, `php-frankenphp`, `php-fpm-nginx`).
  - `destructive` (boolean) — explicit override for `annotations.destructiveHint`.
  - `requiresConfirm` (boolean) — requires non-empty `confirm` argument when `dry_run !== true`, forwarded to the plugin via `x-servant-confirm`.
  - `inputSchema` (JSON object) — defines the `body` schema for the generated tool.
  - `outputSchema` (JSON object) — surfaced directly as `tool.outputSchema` in `tools/list`.
- Tool naming: `plugin_<pluginSlug>_<routeSlug>` (truncated cleanly to 64 characters; appends `_<method>` on collision).
- `dry_run: true`: validates plugin ID, method, path, `pathParams`, and read-only scope without executing the plugin isolate, returning `{ dryRun: true, pluginActive, wouldInvoke, role, readOnly }`.
- Deactivating or uninstalling a plugin removes its auto-exposed tool immediately on the next `tools/list` call.

## Per-Template Implementation Matrix

| Variant | MCP Module | Test Suite | Notes |
|---|---|---|---|
| `templates/node` | `mcp-server.mjs` | `mcp-server.test.mjs` | Raw `node:http`, 1 MiB body cap, `worker_threads` dispatch |
| `templates/node-fastify` | `mcp-server.mjs` | `mcp-server.test.mjs` | Fastify 5 route parity, `bodyLimit` + `onError` aligned |
| `templates/python` | `mcp_server.py` | `test_mcp_server.py` | Stdlib `json` + `hmac`, thread-safe `deque` metrics & ring buffer |
| `templates/python-fastapi` | `mcp_server.py` | `test_mcp_server.py` | FastAPI `@app.post("/mcp")`, registry mtime sync for `--workers 2` |
| `templates/go` | `mcp_server.go` | `mcp_server_test.go` | Pure Go `encoding/json` + `crypto/subtle`, `sync.Mutex`, `CGO_ENABLED=0` |
| `templates/go-fiber` | `mcp_server.go` | `mcp_server_test.go` | Fiber v2 `/mcp`, `sync.RWMutex` + `wazero` WASM bridge |
| `templates/php` | `mcp_server.php` | `mcp_server_test.php` | Pure PHP 8.6 CLI SAPI, `hash_equals`, closure dispatch |
| `templates/php-frankenphp` | `mcp_server.php` | `mcp_server_test.php` | Persistent ZTS worker + Caddy `@blocked` rules |
| `templates/php-fpm-nginx` | `mcp_server.php` | `mcp_server_test.php` | Nginx FastCGI explicit header pass-through (`Authorization`, `Origin`, `Mcp-*`) |

> Note on PHP/multi-worker diagnostics: `servant_tail_logs` and `servant://server/metrics` hold process-local in-memory state (zero external KV/Redis deps). Persistent workers (Node, Go, Python, FrankenPHP) accumulate across requests; short-lived PHP CLI/FPM workers report the active process/worker state.

## Verification

```bash
# Run host smoke suite across locally installed runtimes
MODE=host VARIANT=node ./scripts/test-mcp.sh
MODE=host VARIANT=python ./scripts/test-mcp.sh

# Run full Docker smoke suite across all 9 variants
MODE=docker VARIANT=all ./scripts/test-mcp.sh
```

## V3.0 Agent Companion Service (`templates/agent-hub`)

While all 9 base SERVANT runtimes remain stateless on MCP `2.5.0`, the optional zero-dependency **`templates/agent-hub`** companion container (`mcpVersion: "3.0.0"`, protocol revision `2026-07-28`, port `3100`, 10 MiB max body) adds:

- **32 typed MCP tools** (see [`docs/agent-hub/agent-hub-contract.json`](./agent-hub/agent-hub-contract.json)) covering FTS5 persistent memory, hybrid content-addressed VFS + read-only ZIP pack mounts & snapshots, durable leased job scheduling with HMAC-signed webhooks, and an agent-native CMS with task leasing, optimistic locking, approvals, and audit logging.
- **2 resources**: `servant://hub/status` and `servant://workspace/{workspace}/brief`.
- **Streaming multimedia upload**: `POST`/`PUT /vfs/upload` (operator token, magic-byte validation, on-the-fly SHA-256, quota enforcement, deterministic staging cleanup).
- **Signed multimedia delivery**: `GET`/`HEAD /vfs/download/:blobHash` with HMAC-SHA256 verification, `X-Content-Type-Options: nosniff`, `Content-Disposition: attachment`, `ETag`, immutable caching, and HTTP `Range` (`206 Partial Content` / `416`).
- **Client tutorials & media architecture**: See [`docs/CLIENT_APP_TUTORIALS.md`](./CLIENT_APP_TUTORIALS.md) and [`docs/MULTIMEDIA_STORAGE_GUIDE.md`](./MULTIMEDIA_STORAGE_GUIDE.md).
- Full architecture, SQLite pragmas (`DELETE` / `busy_timeout=5000`), and rollout checklist: [`docs/AGENT_HUB_V3_PLAN.md`](./AGENT_HUB_V3_PLAN.md).
- Companion vs. embedded vs. plugin trade-offs, per-language implications, and code comparisons: [`docs/V3_LANGUAGE_AND_ARCHITECTURE_GUIDE.md`](./V3_LANGUAGE_AND_ARCHITECTURE_GUIDE.md).
- Enable alongside the unified stack via `docker compose -f docker-compose.all.coolify.yml --profile agent-hub up -d servant-agent-hub`.
