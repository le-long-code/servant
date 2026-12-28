# SERVANT MCP Ecosystem (V2.4 / Sprint 8)

Every SERVANT server template (all 4 stdlib servers and all 5 production servers) exposes a stateless **Streamable HTTP** Model Context Protocol endpoint at `POST /mcp` targeting protocol revision **`2026-07-28`**.

## Design Principles

- **Stateless JSON-RPC 2.0**: No `Mcp-Session-Id`, no sticky sessions, and no persistent SSE worker slots. Clients declare `Accept: application/json, text/event-stream` and V2.4 responds with `Content-Type: application/json; charset=utf-8`.
- **Zero Extra Dependencies**: Built strictly with native standard libraries in every runtime (`node:crypto`, Python `json`/`hmac`, Go `encoding/json`/`crypto/subtle`, PHP `json_decode`/`hash_equals`), preserving Alpine footprints and `CGO_ENABLED=0` static Go builds.
- **Separate Fail-Closed Authentication**: `MCP_TOKEN` is strictly separate from `ADMIN_TOKEN`. If `MCP_TOKEN` is unset or empty, `POST /mcp` fails closed with HTTP `503` (`MCP_TOKEN_UNCONFIGURED`). Missing or invalid Bearer tokens return HTTP `401` (`UNAUTHORIZED`) via constant-time comparison.
- **DNS Rebinding Guard**: Non-empty browser `Origin` headers must match an entry in the comma-separated `MCP_ALLOWED_ORIGINS` allowlist; otherwise `POST /mcp` returns HTTP `403` (`ORIGIN_NOT_ALLOWED`). Empty `Origin` headers are allowed for CLI and server-to-server MCP clients.
- **Least Privilege**: Plugin upload, activation, deactivation, and uninstall routes remain exclusively on `/admin/plugins/*` behind `ADMIN_TOKEN`. MCP exposes only read/inspect/invoke operations.
- **Credential Header Stripping**: Before invoking any active V2.2 plugin handler through MCP, the host strips `authorization`, `cookie`, `proxy-authorization`, `x-admin-token`, and `x-forwarded-authorization`.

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
| `503` | `-32003` | `MCP_TOKEN_UNCONFIGURED` | `MCP_TOKEN` env var is unset or empty |
| `401` | `-32001` | `UNAUTHORIZED` | Missing or invalid `Authorization: Bearer <token>` |
| `403` | `-32002` | `ORIGIN_NOT_ALLOWED` | Disallowed browser `Origin` header |
| `405` | `-32600` | `METHOD_NOT_ALLOWED` | Non-`POST` request to `/mcp` (`Allow: POST`) |
| `413` | `-32600` | `PAYLOAD_TOO_LARGE` | Request body exceeds `1 MiB` |
| `400` | `-32700` | `PARSE_ERROR` | Malformed JSON payload |
| `400` | `-32600` | `INVALID_REQUEST` | Missing `jsonrpc: "2.0"`, missing `method`, or batch array |
| `200` | `-32601` | `METHOD_NOT_FOUND` | Unsupported JSON-RPC method |
| `200` | `-32602` | `INVALID_PARAMS` | Invalid arguments, unknown tool/resource, or header mismatch |

## Supported JSON-RPC Methods

- `initialize` — Returns `protocolVersion: "2026-07-28"`, `capabilities: { tools: { listChanged: false }, resources: { subscribe: false, listChanged: false } }`, and `serverInfo: { name, version: "2.4.0" }`.
- `notifications/initialized` — Returns HTTP `202` (empty body) when sent as a notification without `id`, or `{}` when called with an `id`.
- `ping` — Returns `{}`.
- `tools/list` — Returns the 4 core tools plus auto-exposed tools derived from active V2.2 plugins in `registry.json`.
- `tools/call` — Executes a core tool or auto-exposed plugin tool and returns `{ content: [{ type: "text", text }], structuredContent, isError }`.
- `resources/list` — Returns the 2 built-in read-only JSON resources.
- `resources/read` — Returns `{ contents: [{ uri, mimeType: "application/json", text }] }`.

## Core Tools & Resources

| Identifier | Kind | Description |
|---|---|---|
| `servant_server_info` | Core Tool | Service name, runtime identifier, tier, MCP revision, timestamp, and active plugin count |
| `servant_health_check` | Core Tool | Live healthy status, runtime identifier, uptime seconds, active plugin count, and registry revision |
| `servant_list_plugins` | Core Tool | Sanitized plugin list from `registry.json` including derived MCP tool names |
| `servant_invoke_plugin` | Core Tool | Fallback invoker accepting `pluginId`, `method`, `path`, optional `query`, and optional `body` |
| `servant://server/info` | Resource | Read-only JSON projection matching `servant_server_info` |
| `servant://plugins/registry` | Resource | Read-only sanitized projection of `/app/data/registry.json` (no absolute host paths or secrets) |

## Dynamic Plugin Tool Auto-Exposure

For every plugin in `registry.json` with `status === "active"`:

- For each declared route `{ method, path }`:
  - `pluginSlug`: replace `-` with `_` in `plugin.id`.
  - `routeSlug`: lowercase `path`, replace runs of non-`[a-z0-9]` with `_`, trim leading/trailing `_` (use `root` if empty).
  - Tool name: `plugin_<pluginSlug>_<routeSlug>`. If two routes on the same plugin share the same slug (e.g., `GET /items` and `POST /items`), append `_<method>` in lowercase. Truncate cleanly to 64 characters if needed.
  - Invoking the tool dispatches into the runtime's existing V2.2 plugin engine with credential headers stripped.
  - Deactivating or uninstalling a plugin removes its auto-exposed tool immediately on the next `tools/list` call.

## Per-Template Implementation Matrix

| Variant | MCP Module | Test Suite | Notes |
|---|---|---|---|
| `templates/node` | `mcp-server.mjs` | `mcp-server.test.mjs` | Raw `node:http`, 1 MiB body cap, `worker_threads` dispatch |
| `templates/node-fastify` | `mcp-server.mjs` | `mcp-server.test.mjs` | Fastify 5 route parity, `bodyLimit` + `onError` aligned |
| `templates/python` | `mcp_server.py` | `test_mcp_server.py` | Stdlib `json` + `hmac`, zero extra pip deps |
| `templates/python-fastapi` | `mcp_server.py` | `test_mcp_server.py` | FastAPI `@app.post("/mcp")`, registry mtime sync for `--workers 2` |
| `templates/go` | `mcp_server.go` | `mcp_server_test.go` | Pure Go `encoding/json` + `crypto/subtle`, `CGO_ENABLED=0` |
| `templates/go-fiber` | `mcp_server.go` | `mcp_server_test.go` | Fiber v2 `/mcp`, `sync.RWMutex` + `wazero` WASM bridge |
| `templates/php` | `mcp_server.php` | `mcp_server_test.php` | Pure PHP 8.6 CLI SAPI, `hash_equals`, closure dispatch |
| `templates/php-frankenphp` | `mcp_server.php` | `mcp_server_test.php` | Persistent ZTS worker + Caddy `@blocked` rules |
| `templates/php-fpm-nginx` | `mcp_server.php` | `mcp_server_test.php` | Nginx FastCGI explicit header pass-through (`Authorization`, `Origin`, `Mcp-*`) |

## Verification

```bash
# Run host smoke suite across locally installed runtimes
MODE=host VARIANT=node ./scripts/test-mcp.sh
MODE=host VARIANT=python ./scripts/test-mcp.sh

# Run full Docker smoke suite across all 9 variants
MODE=docker VARIANT=all ./scripts/test-mcp.sh
```
