# Changelog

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
