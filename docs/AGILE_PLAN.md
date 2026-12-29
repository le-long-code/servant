# Agile Implementation Plan (Optimized for Google AI Studio)

SERVANT is structured into focused, **single-conversation sprints** designed for **Google AI Studio** (`Plan` and `Build` modes). Every sprint and implementation step is scoped to fit comfortably inside one context window and ends with verifiable tests plus a **copy-ready Next Conversation Prompt** specifying the exact **AI Studio Mode** and **Recommended Model** from the latest Gemini 4 / Gemini 3.x model lineup.

---

## 1. Google AI Studio Mode & Model Selection Guide

| Task Type | AI Studio Mode | Recommended Model | Model ID (`@google/genai`) | Why |
| :--- | :--- | :--- | :--- | :--- |
| **Deep reasoning, architecture, multi-runtime contracts & security threat modeling** | `Plan` | **Gemini 4 Carbon** | `gemini-4-carbon` | Maximum reasoning depth for root-cause debugging, security auditing, and cross-runtime contract design. |
| **Complex systems code (Go `wazero` WASM, Node `worker_threads`, FrankenPHP ZTS, full-stack + DB)** | `Build` | **Gemini 4 Neon** | `gemini-4-neon` | High-capability coding and systems reasoning across concurrent runtimes, ABI bridges, and database integrations. |
| **Focused single-slice implementation, fast text/JSON/UI features & release reviews** | `Build` / `Plan` | **Gemini 4 Hydrogen** | `gemini-4-hydrogen` | Fast default model (`ThinkingLevel.LOW` to `XHIGH`) ideal for Python/API slices, UI components, and release checklists. |
| **Ultra-low-latency high-throughput routing & minimal-thinking checks** | `Build` | **Gemini 3.5 Flash Lite** | `gemini-3.5-flash-lite` | Lightweight fast path when minimal reasoning overhead is required (`ThinkingLevel.MINIMAL`). |

**Specialized Google AI Studio Endpoints (`@google/genai` latest):**
- **Decisions API (`ai.decisions.create`):** `gemini-decision-1` for calibrated yes/no, choice, and rubric scoring.
- **Managed Agents (`ai.interactions.create`):** `antigravity-preview-09-2026`, `deep-research-preview-04-2026`, `deep-research-max-preview-04-2026`.
- **Multimodal & Realtime:** `gemini-nano-banana-3` / `gemini-3.1-flash-lite-image` (image), `gemini-omni-1.2-flash` (video), `genie-4` (interactive worlds), `gemini-4-live` / `gemini-4-live-translate` (realtime audio/video), `gemini-3.8-flash-tts` / `gemini-3.8-flash-lite-tts` (TTS), `lyria-3-pro-preview` (music), and `gemini-embedding-2` (embeddings).

---

## 2. Project Sprint Roadmap

| Sprint | Focus | Mode | Recommended Model | Status |
| :--- | :--- | :--- | :--- | :--- |
| **Sprint 1 (V1)** | 4 LTS minimal JSON servers, Coolify compose generator, live Node/Python host benchmarker, GitHub docs | `Build` (Ultra) | Gemini 4 Neon (`gemini-4-neon`) | Complete |
| **Sprint 2 (V1.1)** | Production variants (Fastify / FastAPI / Fiber / FrankenPHP & PHP-FPM + Nginx) + Stdlib vs. Production comparison toggles | `Build` (Ultra) | Gemini 4 Neon (`gemini-4-neon`) | Complete |
| **Sprint 3 (V1.2)** | Cloud SQL (PostgreSQL) benchmark history, Firebase Auth, >10% regression flags, PR Markdown exporter, and Coolify webhook audit log | `Plan` + `Build` | Gemini 4 Carbon (`gemini-4-carbon`) | Complete |
| **Sprint 4 (V2.0)** | Agent-native CLI & MCP discovery endpoint (`/api/templates`) + downloadable ZIP stack exporter | `Build` | Gemini 4 Hydrogen (`gemini-4-hydrogen`) | Next |
| **Sprint 5 (V2.1)** | Multi-region Coolify probe runner webhook + GitHub PR benchmark exporter | `Build` | Gemini 4 Hydrogen (`gemini-4-hydrogen`) | Planned |
| **Sprint 6 (V2.2)** | Common Framework & Dynamic ZIP Plugin System (`manifest.json`, `/admin/plugins/*`, `wazero` / `worker_threads` / `importlib` / `ZipArchive`) + Coolify hardening & release checklist | `Plan` + `Build` | Gemini 4 Neon (`gemini-4-neon`) | Complete |
| **Sprint 7 (V2.3)** | Security Audit & DX Hardening (Python/PHP process isolation, `wazero` fuel metering, `ADMIN_TOKEN` entropy/rate limits, plugin signatures, 9-template Docker CI, `go.sum` locks) | `Plan` + `Build` | Gemini 4 Carbon (`gemini-4-carbon`) | Planned |
| **Sprint 8 (V2.4)** | Per-Server Stateless Streamable HTTP MCP Server (`POST /mcp`, JSON-RPC 2.0 `2026-07-28`, separate fail-closed `MCP_TOKEN`, core + auto-exposed V2.2 plugin tools) across all 9 templates | `Plan` + `Build` | Gemini 4 Carbon (`gemini-4-carbon`) | Planned |

---

## 3. Step-by-Step AI Studio Conversation Playbook: Dynamic ZIP Plugin System (Sprint 6)

Execute Sprint 6 across **6 isolated Google AI Studio conversations**—one conversation per vertical slice—using the handoff prompt at the end of each step.

### Conversation 1 — Shared Plugin Contract, Security Schema & Docker Volume Spec
* **AI Studio Mode:** `Plan` · **Recommended Model:** `Gemini 4 Carbon` (`gemini-4-carbon`)
* **Scope:** Finalize the cross-language `manifest.json` JSON Schema, `/app/data/registry.json` format, `/admin/plugins/*` & `/p/:pluginId/*` OpenAPI contract, `ADMIN_TOKEN` bearer rules, Zip Slip/size-bomb limits, and writable `/app/data` volume mounts across all 9 `templates/*`.
* **Acceptance Criteria:** Sample `manifest.json` + malicious Zip Slip test fixtures defined; all 4 language loaders aligned to one HTTP contract.
* **Next Conversation Prompt (→ Conversation 2):**
  * **Mode:** `Build` · **Model:** `Gemini 4 Neon` (`gemini-4-neon`)
  * > Using `docs/PLUGIN_ECOSYSTEM.md` and our finalized `manifest.json` contract, implement the common plugin framework (upload, activate, deactivate, uninstall, and `/p/:pluginId/*` dispatcher) in `templates/node` and `templates/node-fastify` using `fflate` and `node:worker_threads` for true isolate unload, plus writable `/app/data` volumes and `node:test` unit tests. At the end, provide the prompt for Conversation 3 with recommended AI Studio Mode and Model.

### Conversation 2 — Node.js 26 + Fastify 5 Plugin Runtime (`worker_threads` + `fflate`)
* **AI Studio Mode:** `Build` · **Recommended Model:** `Gemini 4 Neon` (`gemini-4-neon`)
* **Scope:** `templates/node` and `templates/node-fastify`. Implement ZIP upload validation, `node:worker_threads` lifecycle (`worker.terminate()` on deactivate/uninstall to prevent V8 ESM heap leaks), `/p/:pluginId/*` catch-all dispatcher, and `USER node` `/app/data` permissions.
* **Acceptance Criteria:** Upload → activate → invoke `/p/<id>/*` → deactivate → delete passes `node:test`; Zip Slip (`../`) returns HTTP `400`.
* **Next Conversation Prompt (→ Conversation 3):**
  * **Mode:** `Build` · **Model:** `Gemini 4 Hydrogen` (`gemini-4-hydrogen`)
  * > Following the exact `/admin/plugins/*` and `manifest.json` contract now working in `templates/node`, implement the plugin framework in `templates/python` and `templates/python-fastapi` using Python 3.15 stdlib `zipfile` and `importlib.util`, including `registry.json` `mtime` synchronization for Uvicorn `--workers 2`, writable `/app/data` volumes, and `unittest` tests. At the end, provide the prompt for Conversation 4 with recommended AI Studio Mode and Model.

### Conversation 3 — Python 3.15 + FastAPI/Uvicorn Plugin Runtime (`zipfile` + `importlib`)
* **AI Studio Mode:** `Build` · **Recommended Model:** `Gemini 4 Hydrogen` (`gemini-4-hydrogen`)
* **Scope:** `templates/python` and `templates/python-fastapi`. Implement zero-dependency `zipfile` + `importlib.util` loading, `sys.modules` + `gc.collect()` cleanup, multi-worker Uvicorn `registry.json` `mtime` sync, and `USER servant` `/app/data` volumes.
* **Acceptance Criteria:** Zero extra pip dependencies in `templates/python`; Uvicorn multi-worker processes reflect activate/deactivate immediately; `unittest` passes.
* **Next Conversation Prompt (→ Conversation 4):**
  * **Mode:** `Build` · **Model:** `Gemini 4 Neon` (`gemini-4-neon`)
  * > Implement the common plugin framework in `templates/go` and `templates/go-fiber` using `archive/zip` and `tetratelabs/wazero` (WebAssembly) so Go preserves `CGO_ENABLED=0` static builds with full deterministic memory unload via `mod.Close(ctx)`. Include `sync.RWMutex`-guarded `/p/:pluginId/*` dispatch, a sample `.wasm` plugin fixture, `alpine:3.25` `/app/data` permissions, and `go test` coverage. At the end, provide the prompt for Conversation 5 with recommended AI Studio Mode and Model.

### Conversation 4 — Go 1.27 + Fiber v2 WASM Plugin Runtime (`archive/zip` + `wazero`)
* **AI Studio Mode:** `Build` · **Recommended Model:** `Gemini 4 Neon` (`gemini-4-neon`)
* **Scope:** `templates/go` and `templates/go-fiber`. Embed `tetratelabs/wazero`, expose host JSON request/response ABI, guard active module handles with `sync.RWMutex`, call `mod.Close(ctx)` on deactivate/uninstall, and keep `CGO_ENABLED=0` on `alpine:3.25`.
* **Acceptance Criteria:** `CGO_ENABLED=0 go build` succeeds; sample `.wasm` plugin passes upload → activate → invoke → deactivate → uninstall in `go test`.
* **Next Conversation Prompt (→ Conversation 5):**
  * **Mode:** `Build` · **Model:** `Gemini 4 Neon` (`gemini-4-neon`)
  * > Implement the common plugin framework across `templates/php`, `templates/php-frankenphp`, and `templates/php-fpm-nginx` using PHP 8.6 `ext-zip` (`ZipArchive`), closure-returning plugin entrypoints, `opcache_invalidate()` on upload/uninstall, FrankenPHP graceful worker reload on registry version bump, and shared `/app/data` volume mounts across both `php-fpm` and `nginx` containers. At the end, provide the prompt for Conversation 6 with recommended AI Studio Mode and Model.

### Conversation 5 — PHP 8.6 CLI, FrankenPHP Worker & PHP-FPM + Nginx Plugin Runtime
* **AI Studio Mode:** `Build` · **Recommended Model:** `Gemini 4 Neon` (`gemini-4-neon`)
* **Scope:** `templates/php`, `templates/php-frankenphp`, and `templates/php-fpm-nginx`. Enable `ext-zip`, enforce closure-returning plugins (`Cannot redeclare class` safety in FrankenPHP workers), call `opcache_invalidate()`, and mount `servant_data:/app/data` on both FPM and Nginx containers.
* **Acceptance Criteria:** Upgrades and uninstalls in FrankenPHP never cause redeclaration errors; CLI and FPM reflect state changes on the next HTTP request.
* **Next Conversation Prompt (→ Conversation 6):**
  * **Mode:** `Build` · **Model:** `Gemini 4 Neon` (`gemini-4-neon`)
  * > Add an interactive Admin Plugin Manager tester & Coolify `/app/data` volume toggle in SERVANT Studio (Next.js app) and create `scripts/test-plugins.sh` to run end-to-end ZIP upload, activate, `/p/:id` invocation, deactivate, and uninstall smoke checks across all 9 templates. At the end, provide a final verification & release checklist prompt.

### Conversation 6 — SERVANT Studio Plugin Workbench, Cross-Runtime Smoke Suite & V2.2 Release Review
* **AI Studio Mode:** `Build` · **Recommended Model:** `Gemini 4 Neon` (`gemini-4-neon`)
* **Scope:** Update Coolify Compose generator in `lib/servant-catalog.ts` with optional `servant_data:/app/data` + `ADMIN_TOKEN` env toggles, add `scripts/test-plugins.sh`, harden root `docker-compose.coolify.yml` & `docker-compose.production.coolify.yml` persistence/auth, and publish `docs/RELEASE_V2.2.md`.
* **Acceptance Criteria:** Unit tests, ESLint, Next.js build, `MODE=host ./scripts/test-plugins.sh`, and root Coolify Compose hardening pass cleanly; Docker-gated variants documented for final CI/local Docker sign-off.
* **Next Conversation Prompt (→ Sprint 7 / V2.3 Security & DX Hardening):**
  * **Mode:** `Plan` · **Model:** `Gemini 4 Carbon` (`gemini-4-carbon`)
  * > Using `docs/RELEASE_V2.2.md` and `docs/PLUGIN_ECOSYSTEM.md`, design and implement Sprint 7 (SERVANT V2.3) security & DX hardening: add `wazero` instruction/fuel metering and Node runaway-CPU worker termination, introduce `ADMIN_TOKEN` minimum-entropy + rate-limiting guardrails, commit `go.sum` lockfiles, align `lib/servant-catalog.ts` (`php-fpm` alias & V2.2 snippets), and add a GitHub Actions 9-template Docker matrix running `VARIANT=all MODE=docker ./scripts/test-plugins.sh`.

---

## 4. Step-by-Step AI Studio Conversation Playbook: Per-Server MCP Server (Sprint 8 / V2.4)

Add a **stateless Streamable HTTP MCP server (`POST /mcp`)** inside every one of SERVANT's 9 server templates across **6 isolated Google AI Studio conversations**, preserving zero sticky sessions behind Coolify/Traefik and PHP-FPM/Nginx.

### Shared Architectural Contract (All 9 SERVANT Servers)

* **Transport:** Single endpoint `POST /mcp` using stateless **JSON-RPC 2.0** (MCP protocol revision **`2026-07-28`**; responds with `application/json`, clients declare `Accept: application/json, text/event-stream`). Supports `initialize`, `ping`, `tools/list`, `tools/call`, `resources/list`, and `resources/read`.
* **Header Mirroring:** Mirror `MCP-Protocol-Version`, `Mcp-Method`, and `Mcp-Name` on HTTP headers for proxy/WAF observability, rate limiting, and audit logging without deep JSON body parsing.
* **Authentication & Security (Least Privilege):**
  * Require a **dedicated `MCP_TOKEN`** (`Authorization: Bearer <MCP_TOKEN>`, constant-time comparison). **Never reuse `ADMIN_TOKEN`.**
  * **Fail closed:** Return HTTP `503` (`MCP_TOKEN_UNCONFIGURED`) when `MCP_TOKEN` is unset or empty, HTTP `401` (`UNAUTHORIZED`) on missing/invalid tokens, and HTTP `403` when browser `Origin` fails `MCP_ALLOWED_ORIGINS` (DNS rebinding guard).
  * **Credential Stripping:** Strip `authorization`, `cookie`, `proxy-authorization`, `x-admin-token`, and `x-forwarded-authorization` before dispatching into any V2.2 plugin handler.
  * **No Admin Mutations via MCP:** Plugin upload/activate/deactivate/delete stay exclusively on `/admin/plugins/*` behind `ADMIN_TOKEN`.
* **Core Tools, Resources & Auto-Exposed Plugin Tools:**
  * **Core Tools:** `servant_server_info`, `servant_health_check`, `servant_list_plugins`, `servant_invoke_plugin`.
  * **Read-Only Resources:** `servant://server/info`, `servant://plugins/registry` (sanitized; omits host paths and secrets).
  * **Auto-Exposed Plugin Tools:** Dynamically emit `plugin_<id>_<routeSlug>` in `tools/list` for every active V2.2 plugin route in `/app/data/registry.json`, routing `tools/call` through the existing `/p/:pluginId/*` dispatcher.

### Conversation 1 — Shared MCP Contract, JSON Schema & Security Fixtures
* **AI Studio Mode:** `Plan` · **Recommended Model:** `Gemini 4 Carbon` (`gemini-4-carbon`)
* **Scope:** Create `docs/MCP_ECOSYSTEM.md` and `docs/mcp-contract/` JSON schemas for `POST /mcp` envelopes, the 4 core tools, 2 resources, `plugin_<id>_<routeSlug>` mapping rules, and shared contract fixtures covering `503` unset `MCP_TOKEN`, `401` invalid token, `403` bad `Origin`, and JSON-RPC `-32601`/`-32602` errors.
* **Acceptance Criteria:** Fixtures cover `initialize`, `ping`, `tools/list`, `tools/call`, `resources/list`, and `resources/read`; contract explicitly forbids exposing `/admin/plugins/*` mutations over MCP.
* **Next Conversation Prompt (→ Conversation 2):**
  * **Mode:** `Build` · **Model:** `Gemini 4 Neon` (`gemini-4-neon`)
  * > Using `docs/AGILE_PLAN.md` (Sprint 8) and our finalized `docs/mcp-contract/` schemas, implement the stateless Streamable HTTP MCP server at `POST /mcp` in `templates/node` and `templates/node-fastify` with separate fail-closed `MCP_TOKEN` auth (503/401), `Origin` validation (403), header mirroring (`MCP-Protocol-Version`, `Mcp-Method`, `Mcp-Name`), 4 core tools, 2 resources, auto-exposed active V2.2 plugin tools via the existing `worker_threads` dispatcher, and `node:test` coverage. At the end, provide the prompt for Conversation 3 with recommended AI Studio Mode and Model.

### Conversation 2 — Node.js 26 + Fastify 5 Stateless `/mcp` Server
* **AI Studio Mode:** `Build` · **Recommended Model:** `Gemini 4 Neon` (`gemini-4-neon`)
* **Scope:** `templates/node` and `templates/node-fastify`. Add a zero-dependency JSON-RPC 2.0 router (`~180 LOC`), enforce request body byte limits (`1 MiB`), reuse `worker_threads` plugin dispatch, add `MCP_TOKEN` / `MCP_ALLOWED_ORIGINS` to Compose templates, and write `node:test` coverage.
* **Acceptance Criteria:** `POST /mcp` returns `503` when `MCP_TOKEN` is unset, `401` on invalid token, `403` on bad `Origin`, and `200` JSON-RPC on valid calls; activating a V2.2 plugin immediately exposes `plugin_<id>_<routeSlug>` in `tools/list`.
* **Next Conversation Prompt (→ Conversation 3):**
  * **Mode:** `Build` · **Model:** `Gemini 4 Hydrogen` (`gemini-4-hydrogen`)
  * > Following the exact stateless `POST /mcp` contract and fixtures now passing in `templates/node`, implement the MCP server in `templates/python` and `templates/python-fastapi` using Python 3.15 stdlib `json` and `hmac` (zero extra pip dependencies), reusing the existing `registry.json` `mtime` sync for Uvicorn `--workers 2`, plus `unittest` coverage. At the end, provide the prompt for Conversation 4 with recommended AI Studio Mode and Model.

### Conversation 3 — Python 3.15 + FastAPI/Uvicorn Stateless `/mcp` Server
* **AI Studio Mode:** `Build` · **Recommended Model:** `Gemini 4 Hydrogen` (`gemini-4-hydrogen`)
* **Scope:** `templates/python` and `templates/python-fastapi`. Implement zero-dependency stdlib `json` + `hmac` handler at `POST /mcp`, reuse V2.2 `registry.json` `mtime` sync for `uvicorn --workers 2`, pass `MCP_TOKEN` and `MCP_ALLOWED_ORIGINS` in Compose, and add `unittest` assertions.
* **Acceptance Criteria:** Zero extra pip dependencies in `templates/python`; deactivating a plugin removes its auto-exposed tool from `tools/list` across Uvicorn workers within 1 request.
* **Next Conversation Prompt (→ Conversation 4):**
  * **Mode:** `Build` · **Model:** `Gemini 4 Neon` (`gemini-4-neon`)
  * > Implement the stateless Streamable HTTP MCP server at `POST /mcp` in `templates/go` and `templates/go-fiber` using pure Go `encoding/json` and `crypto/subtle` (preserving `CGO_ENABLED=0` static Alpine builds), `sync.RWMutex`-safe registry reads, `wazero` WASM tool invocation, strict body-size limits, `MCP_TOKEN` fail-closed 503/401 + `Origin` 403 checks, and `go test` coverage. At the end, provide the prompt for Conversation 5 with recommended AI Studio Mode and Model.

### Conversation 4 — Go 1.27 + Fiber v2 Stateless `/mcp` Server (`wazero` Bridge)
* **AI Studio Mode:** `Build` · **Recommended Model:** `Gemini 4 Neon` (`gemini-4-neon`)
* **Scope:** `templates/go` and `templates/go-fiber`. Pure-Go `encoding/json` + `crypto/subtle` `/mcp` handler with `http.MaxBytesReader` / Fiber `BodyLimit`, routing auto-exposed plugin tools through `sync.RWMutex`-guarded `wazero` WASM modules.
* **Acceptance Criteria:** `CGO_ENABLED=0 go build` succeeds with zero extra Go modules; `503`/`401`/`403`, core tools, and WASM plugin tools pass `go test`.
* **Next Conversation Prompt (→ Conversation 5):**
  * **Mode:** `Build` · **Model:** `Gemini 4 Neon` (`gemini-4-neon`)
  * > Implement the stateless Streamable HTTP MCP server at `POST /mcp` across `templates/php`, `templates/php-frankenphp`, and `templates/php-fpm-nginx` using pure PHP 8.6 (`hash_equals`, closure-based plugin invocation, opcache-safe registry reads). Update Nginx and Caddy configs to forward `Authorization`, `Origin`, and `Mcp-*` headers cleanly, add `MCP_TOKEN`/`MCP_ALLOWED_ORIGINS` to Compose files, and add PHP unit tests. At the end, provide the prompt for Conversation 6 with recommended AI Studio Mode and Model.

### Conversation 5 — PHP 8.6 CLI, FrankenPHP & PHP-FPM + Nginx `/mcp` Server
* **AI Studio Mode:** `Build` · **Recommended Model:** `Gemini 4 Neon` (`gemini-4-neon`)
* **Scope:** `templates/php`, `templates/php-frankenphp`, and `templates/php-fpm-nginx`. Pure PHP 8.6 front-controller `/mcp` branch reusing the closure plugin ABI; update `nginx.conf` and `Caddyfile` to preserve `Authorization`, `Origin`, `MCP-Protocol-Version`, `Mcp-Method`, and `Mcp-Name` headers; pass `MCP_TOKEN` / `MCP_ALLOWED_ORIGINS` in Compose.
* **Acceptance Criteria:** Zero persistent SSE connections held in PHP-FPM workers; FrankenPHP never hits `Cannot redeclare` errors across plugin updates and MCP calls.
* **Next Conversation Prompt (→ Conversation 6):**
  * **Mode:** `Build` · **Model:** `Gemini 4 Neon` (`gemini-4-neon`)
  * > Add an `MCP_TOKEN` env toggle to SERVANT Studio Coolify Compose generation, build a lightweight interactive MCP Inspector tester for `POST /mcp` (`initialize`, `tools/list`, `tools/call`, `resources/list`), add `scripts/test-mcp.sh` to run end-to-end smoke checks across all 9 templates (including 503/401/403 and auto-exposed plugin tools), and publish `docs/RELEASE_V2.4.md`. At the end, provide a final verification & release checklist prompt.

### Conversation 6 — SERVANT Studio MCP Inspector, Compose Toggle & Smoke Suite
* **AI Studio Mode:** `Build` · **Recommended Model:** `Gemini 4 Neon` (`gemini-4-neon`)
* **Scope:** Add `MCP_TOKEN` and `MCP_ALLOWED_ORIGINS` toggles in Coolify Compose Studio and root Compose files, add an interactive `/mcp` tester view in SERVANT Studio, create `scripts/test-mcp.sh`, and publish `docs/RELEASE_V2.4.md`.
* **Acceptance Criteria:** `MODE=host ./scripts/test-mcp.sh` passes on locally installed runtimes; Docker-gated variants documented clearly; unit tests, ESLint, Next.js build, and Playwright checks pass cleanly.
* **Next Conversation Prompt (→ V2.4 Release & V2.5 Backlog):**
  * **Mode:** `Plan` · **Model:** `Gemini 4 Hydrogen` (`gemini-4-hydrogen`)
  * > Review `docs/MCP_ECOSYSTEM.md`, `docs/AGILE_PLAN.md`, and `scripts/test-mcp.sh` results to finalize V2.4 release notes and outline an optional V2.5 backlog (per-tool SSE streaming, OAuth 2.1 DCR, and rate limiting by `Mcp-Method`).

---

## 5. Conversation Hygiene & End-of-Session Handoff Rules

1. **One vertical slice per conversation:** Keep each AI Studio session scoped to 1 runtime pair or 1–2 user-facing workflows so context stays sharp and verifiable.
2. **State persistence boundary:** Keep plugin registries inside `/app/data/registry.json` (container volume) for template servers, and reserve Cloud SQL / Firebase Auth for SERVANT Studio team history and audit logs.
3. **Mandatory End-of-Conversation Handoff:** Every AI Studio conversation MUST conclude with a copy-ready **Next Conversation Prompt** stating:
   - **Recommended Mode** (`Plan` or `Build`)
   - **Recommended Model** (`Gemini 4 Carbon`, `Gemini 4 Neon`, or `Gemini 4 Hydrogen`)
   - **Exact Scope & Acceptance Target** referencing existing repo docs (`docs/PLUGIN_ECOSYSTEM.md`, `docs/AGILE_PLAN.md`)

---

## 6. Coolify All-Servers Verification Harness (V2.4)

- **Combined Compose Stack**: `docker-compose.all.coolify.yml` runs all 9 variants (10 containers, isolated `/app/data` volumes, `php-fpm` health-gated dependency) plus an optional `profiles: ["test"]` runner (`servant-smoke-runner`, `scripts/Dockerfile.smoke-runner`).
- **Dual-Mode Smoke Suites**: `scripts/test-plugins.sh` and `scripts/test-mcp.sh` support `MODE=remote` with wildcard `REMOTE_BASE_DOMAIN`, `REMOTE_URLS`, `REMOTE_URL_*`, `ONLY_UNCONFIGURED=1`, `SKIP_UNCONFIGURED=1`, and `413 PAYLOAD_TOO_LARGE` proxy fidelity checks.
- **Full Runbook**: See `docs/COOLIFY_ALL_SERVERS_TESTING.md`.

