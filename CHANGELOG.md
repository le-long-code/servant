# Changelog

## [3.2.0] - 2026-12-30

### Added & Changed
- **GitHub Actions CI/CD & Automated Multi-Server Testing (`docs/GITHUB_ACTIONS_TESTING_PLAN.md`)**:
  - **5 Focused Workflows + Dependabot**: Added `.github/workflows/ci.yml` (Studio, `agent-hub`, and all 4 `pg-manager` unit suites), `servers-smoke.yml` (path-filtered 9-variant Docker smoke matrix with Buildx GHA layer caching and stable `smoke-summary` rollup check), `stack-smoke.yml` (2-phase `docker-compose.all.coolify.yml`, `docker-compose.postgres.yml` 3-tier role verification, and `agent-hub` fail-closed container smoke), `remote-coolify-smoke.yml` (`workflow_dispatch` / `repository_dispatch` targeting protected `staging` Environment), `benchmarks.yml` (weekly container benchmarks), and `.github/dependabot.yml`.
  - **CI-Ready Test & Benchmark Scripts**: Updated `scripts/test-plugins.sh` and `scripts/test-mcp.sh` with pre-teardown Docker/Compose failure log dumps, optional `LOG_DIR` persistence, and automatic Markdown `$GITHUB_STEP_SUMMARY` / `SUMMARY_FILE` tables. Upgraded `scripts/benchmark.sh` to measure `php-fpm-nginx` Compose latency/RSS/image size alongside the other 8 variants and export `BENCH_OUTPUT_JSON` + Markdown summaries.
  - **Documentation Refresh**: Updated `README.md` (status badges + CI section), `CONTRIBUTING.md`, `docs/COOLIFY_ALL_SERVERS_TESTING.md`, `docs/BENCHMARKING.md`, `lib/docs-catalog.ts` (Studio Docs Chapter 05), and `app/api/docs/route.ts`.

## [3.1.0] - 2026-12-29

### Added & Changed
- **PostgreSQL Full-CRUD & Benchmark Plugin Ecosystem — Phase 1 (`docs/PG_PLUGIN_ECOSYSTEM_PLAN.md`, `docs/db-contract/pg-manager-contract.json`)**:
  - **Shared PostgreSQL 17 Stack**: Added `docker-compose.postgres.yml` (`postgres:17-alpine`, `512M` cap, `statement_timeout = 2000ms`), idempotent 3-tier bootstrap `scripts/postgres-init/01-init-roles.sh` (`servant_ro`, `servant_rw`, `servant_admin`, seeded `bench.items`), and HTTP benchmark harness `scripts/bench-postgres.sh`.
  - **In-Place Plugin Schema & 3-Tier MCP Upgrade (Node, Fastify, Python, FastAPI)**: Added `db:postgres` permission and route-level `minRole`, `destructive`, and `requiresConfirm` metadata to `docs/plugin-contract/manifest.schema.json` and plugin validators; added `PG_ADMIN_TOKEN` (`pg-admin` rank `2`), `-32004 / INSUFFICIENT_ROLE`, `-32602 / CONFIRMATION_REQUIRED`, `x-servant-mcp-role`/`x-servant-confirm` forwarding, and inbound spoofing header stripping (`STRIPPED_HEADERS`).
  - **Node.js & Python `pg-manager` Plugins (31/31 route parity)**: Added `templates/plugins/pg-manager-node/` and `templates/plugins/pg-manager-python/` with real SHA-256 `manifest.json` digests, strict identifier quoting, protected system DB/schema/role lists, password/DSN redaction, bounded `/sql`, and 5 standardized `/bench/*` routes.
  - **Option C Code vs. Asset Pack Split (`assetPacks`)**: Added optional `assetPacks` manifest declarations (`https://` or `agent-hub://`, SHA-256 pinned, no credentials) and env-capped `resolvePluginLimits` / `resolve_plugin_limits` / `ResolvePluginLimits` (`MAX_PLUGIN_ZIP_BYTES`, `MAX_PLUGIN_UNCOMPRESSED_BYTES`, `MAX_PLUGIN_ENTRY_COUNT`; default `5 MiB` / `25 MiB` / `200`, hard ceiling `25 MiB` / `100 MiB` / `500`) across all 9 templates (`node`, `node-fastify`, `python`, `python-fastapi`, `go`, `go-fiber`, `php`, `php-frankenphp`, `php-fpm-nginx`). Raised `templates/agent-hub` VFS/ZIP asset-pack defaults to `100 MiB` file/entry, `250 MiB` total uncompressed, `1000` entries, and `500 MiB` workspace quota (`VFS_MAX_FILE_BYTES`, `VFS_WORKSPACE_QUOTA_BYTES`).
  - **PostgreSQL Ecosystem Phase 2 — Go & PHP Parity (Execution & Benchmarks Docker-Gated)**:
    - Upgraded `templates/go` and `templates/go-fiber` (`plugin_manager.go`, `mcp_server.go`, `main.go`) with `db:postgres`, `assetPacks`, `ResolvePluginLimits()`, `PG_ADMIN_TOKEN`, `-32004 / INSUFFICIENT_ROLE`, `-32602 / CONFIRMATION_REQUIRED`, header spoofing stripping on direct `/p/` calls, and pure-Go `servant_db` host bridge (`pg_bridge.go`, zero new `go.mod` deps).
    - Upgraded `templates/php`, `templates/php-frankenphp`, and `templates/php-fpm-nginx` (`plugin_manager.php`, `mcp_server.php`, and `pdo_pgsql` across all 3 Dockerfiles) with full 3-tier RBAC, confirmation guards, spoofing stripping, `assetPacks`, and `resolvePluginLimits()`.
    - Added `templates/plugins/pg-manager-go/` (`pg_core.go`, `main.go`, `pg_core_test.go`, `manifest.template.json` awaiting compiled `plugin.wasm` SHA-256) and `templates/plugins/pg-manager-php/` (`pg_core.php`, `index.php` FrankenPHP worker-safe closure, `pg_core_test.php`, real SHA-256 `manifest.json`) with 31/31 route parity.

## [3.0.0] - 2026-12-29

### Added
- **SERVANT V3.0 Agent Companion Service (`templates/agent-hub`)** (`version: "3.0.0"`, MCP protocol revision `2026-07-28`, zero external runtime dependencies, Node.js 22+ built-ins only; all 9 base SERVANT servers remain untouched and lean):
  - **Hardened ZIP VFS Library (`zip-vfs.mjs`)**: Central-directory random-access reader/writer using `STORE` (method `0`) for media extensions and `DEFLATE` for text/JSON, with strict Zip Slip, symlink (`0o120000`), encrypted flag, duplicate/case-collision, and compression-bomb (>100×) rejection.
  - **Hybrid VFS + Multimedia Store (`vfs-store.mjs`)**: SHA-256 content-addressed blobs with atomic writes, cross-workspace deduplication, byte quotas, versioning, soft-delete, read-only `/packs/<packId>/...` ZIP mounts (zero extraction), snapshot export/import with manifest checksum validation, and short-lived HMAC-signed `/vfs/download/:hash` URLs with HTTP `Range` (`206 Partial Content`).
  - **Persistent Memory, Task Scheduler & Agent-Native CMS (`state-store.mjs`)**: Embedded `node:sqlite` (`journal_mode = DELETE`, `busy_timeout = 5000`, `foreign_keys = ON`) with FTS5 BM25 recall, fail-closed optional PostgreSQL adapter contract via `DATABASE_URL`, durable leased jobs (`idempotency_key`, exponential backoff, `dead_letter`, recurring intervals, HMAC-signed outbound webhooks), optimistic-locked CMS tasks with agent leasing, human-in-the-loop approvals, append-only `activity_log`, and compact `servant://workspace/{workspace}/brief` resource.
  - **MCP Server, Container & Compose Assets**: `server.mjs` (32 annotated tools, 2 resources, fail-closed `MCP_TOKEN`/`MCP_TOKEN_PREVIOUS`/`MCP_READONLY_TOKEN` auth, `WEBHOOK_ALLOWED_HOSTS` SSRF guard), `package.json`, non-root `Dockerfile`, standalone `docker-compose.yml`, optional `agent-hub` profile in `docker-compose.all.coolify.yml`, `.env.example` placeholders, `docs/AGENT_HUB_V3_PLAN.md`, `docs/agent-hub/agent-hub-contract.json`, and `templates/agent-hub/agent-hub.test.mjs`.

## [2.5.0] - 2026-12-29

### Added
- **SERVANT V2.5 MCP Upgrade Across All 9 Templates** (`mcpVersion: "2.5.0"`, protocol revision `2026-07-28`, zero extra dependencies, `CGO_ENABLED=0` Go builds, stateless `application/json`):
  - **Tool Annotations**: Added `annotations` (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`) on every core and auto-exposed plugin tool.
  - **Scoped & Rotating Tokens**: Added optional `MCP_TOKEN_PREVIOUS` (zero-downtime operator key rotation) and `MCP_READONLY_TOKEN` (blocks mutating methods with JSON-RPC `-32004` / `READ_ONLY_TOKEN`), plus `servant_whoami`. Fail-closed `503 MCP_TOKEN_UNCONFIGURED` triggers when both `MCP_TOKEN` and `MCP_READONLY_TOKEN` are unset.
  - **Richer `manifest.json` Route Metadata**: Extended `docs/plugin-contract/manifest.schema.json` and all 9 manifest validators with optional per-route `description`, `readOnly`, `inputSchema`, and `outputSchema` surfaced on auto-exposed `plugin_<id>_<routeSlug>` tools.
  - **Live Metrics & Sanitized Ring Buffer**: Added `servant://server/metrics` resource (uptime, RSS bytes, active plugins, registry revision, request/tool/error counters, avg/p95 latency) and `servant_tail_logs` tool (max 50 sanitized entries; never stores auth headers, tokens, or payloads).
  - **Pre-Flight Validation & Dry-Run Mode**: Added `servant_plugin_validate` (zero disk writes) and optional `dry_run: true` on `servant_invoke_plugin` and auto-exposed plugin tools.
  - Updated `docs/MCP_V2.5_PLAN.md`, `docs/MCP_ECOSYSTEM.md`, `docs/mcp-contract/mcp-fixtures.json`, `.env.example`, all 3 Coolify Compose files, and `scripts/test-mcp.sh`.

## [2.2.2] - 2026-12-14

### Fixed & Hardened
- **Root Coolify Compose Persistence & `ADMIN_TOKEN` Hardening**:
  - Updated `docker-compose.coolify.yml` and `docker-compose.production.coolify.yml` to mount isolated per-service `/app/data` named volumes (`servant_<variant>_data:/app/data`), pass fail-closed `ADMIN_TOKEN=${ADMIN_TOKEN:-}`, include `/health` checks across all stdlib services, and align Go WASM memory limits (`64M` for `servant-go`, `96M` for `servant-go-fiber`).
  - Added a `php-fpm` network alias on `servant-php-fpm` and shared `rw`/`ro` volume mounts in `docker-compose.production.coolify.yml` so `templates/php-fpm-nginx/nginx.conf` (`fastcgi_pass php-fpm:9000;`) resolves cleanly.
  - Added `ADMIN_TOKEN=` placeholder to `.env.example`.

### Added
- **V2.2 Release Checklist & V2.3 Backlog (`docs/RELEASE_V2.2.md`)**:
  - Published the 9-template verification matrix (live `node` / `node-fastify` / `python` host smoke + unit suites and Docker-gated sign-off commands for the remaining 6 variants), Coolify hardening checklist, and prioritized V2.3 Security Audit & DX Backlog.
  - Updated `docs/COOLIFY_DEPLOY.md`, `docs/PLUGIN_ECOSYSTEM.md`, `docs/AGILE_PLAN.md` (Sprint 7 V2.3 roadmap), and `README.md`.

## [2.2.1] - 2026-12-14

### Changed
- **Google AI Studio Models & SDK Upgrade**:
  - Upgraded `@google/genai` dependency in `package.json` to `^3.9.0`.
  - Updated all sprint prompts, conversation handoffs, `docs/AGILE_PLAN.md`, and **Docs & Agile Plan** model references from legacy Gemini 2.5 models to the latest Google AI Studio lineup (**Gemini 4 Carbon** `gemini-4-carbon`, **Gemini 4 Neon** `gemini-4-neon`, **Gemini 4 Hydrogen** `gemini-4-hydrogen`, **Gemini 3.5 Flash Lite** `gemini-3.5-flash-lite`, plus specialized Interactions/Decisions/Live/Multimodal endpoints).

## [2.2.0] - 2026-12-14

### Added
- **Cross-Runtime Dynamic ZIP Plugin Ecosystem (All 9 Templates)**:
  - Unified `manifest.json` v1 contract, SHA-256 checksum verification, atomic `/app/data/registry.json` persistence, constant-time Bearer `ADMIN_TOKEN` authentication, Zip Slip/symlink/archive-bomb validation, and `/p/:pluginId/*` catch-all dispatcher across `node`, `node-fastify`, `python`, `python-fastapi`, `go`, `go-fiber`, `php`, `php-frankenphp`, and `php-fpm-nginx`.
  - **Node.js 26 + Fastify 5**: `fflate` extraction + isolated `node:worker_threads` runtime with `worker.terminate()` heap cleanup.
  - **Python 3.15 + FastAPI/Uvicorn**: Stdlib `zipfile` + `importlib.util` loader with `sys.modules`/`gc.collect()` cleanup and `registry.json` mtime sync across Uvicorn workers.
  - **Go 1.27 + Fiber v2**: Stdlib `archive/zip` + `tetratelabs/wazero` WASM isolation (`CGO_ENABLED=0` static Alpine build) with deterministic `mod.Close(ctx)` unload.
  - **PHP 8.6 (CLI, FrankenPHP Worker, PHP-FPM + Nginx)**: `ext-zip` (`ZipArchive`), closure-returning entrypoints (`Cannot redeclare` safety), `opcache_invalidate()`, FrankenPHP worker exit on registry revision bump, and shared `servant_data:/app/data` (`:ro` Nginx) Compose volume.
- **SERVANT Studio Plugin Workbench & Coolify Volume Toggle**:
  - Added `/api/plugins/sandbox` and **Admin Plugin Manager Tester** view (`PluginTesterView`) supporting live Node/Fastify/Python host testing, all 13 contract ZIP fixtures, local `.zip` upload & central-directory inspection, custom plugin ZIP packing, auth failure simulation (`401`), and a 12-step smoke suite.
  - Added **"Mount Persistent `/app/data` Volume & `ADMIN_TOKEN`"** toggle in Coolify Compose Studio (`generateCoolifyCompose`).
- **End-to-End Cross-Runtime Smoke CLI**:
  - Added `scripts/test-plugins.sh` supporting Docker (all 9 templates including 2-container `php-fpm-nginx`) and host execution modes.

## [1.0.0] - 2026-12-12

### Added
- Pre-configured minimal JSON API templates for **Node.js 26 LTS**, **Python 3.15**, **Go 1.27**, and **PHP 8.6**.
- Coolify-ready `docker-compose.yml` configs per runtime plus unified `/docker-compose.coolify.yml`.
- Server-side `/api/benchmark` live runner for host-installed runtimes (`node`, `python3`) with real RSS memory and p50/p95 latency measurement.
- Interactive SERVANT Studio web application with Templates Workbench, Benchmark Lab, Coolify Compose Generator, and GitHub Documentation / Agile Plan explorer.
- Public GitHub documentation suite (`README.md`, `CONTRIBUTING.md`, `LICENSE`, `docs/AGILE_PLAN.md`, `docs/COOLIFY_DEPLOY.md`, `docs/BENCHMARKING.md`, `docs/ARCHITECTURE_DECISIONS.md`).
