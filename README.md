# SERVANT — SERvers for Agent Native Teams

[![CI](https://github.com/le-long-code/servant/actions/workflows/ci.yml/badge.svg)](https://github.com/le-long-code/servant/actions/workflows/ci.yml)
[![Servers Smoke](https://github.com/le-long-code/servant/actions/workflows/servers-smoke.yml/badge.svg)](https://github.com/le-long-code/servant/actions/workflows/servers-smoke.yml)

> Multi-language server templates (Stdlib & Production frameworks), Coolify `docker-compose` deployment configurations, and container benchmark suite for Node.js, Python, Go, and PHP.

SERVANT helps engineering teams and autonomous AI agents scaffold, inspect, benchmark, and deploy ultra-minimal JSON API servers—and compare them side-by-side against production frameworks—across Coolify and serverless hosting tiers.

## Capabilities (V1 Stdlib + V1.1 Production Variants)

- **Four Minimal Stdlib LTS Templates (V1)**:
  - **Node.js 26 LTS** (`node:26-alpine`) — Zero-dependency `node:http` server (`templates/node`)
  - **Python 3.15** (`python:3.15-slim`) — Zero-dependency `ThreadingHTTPServer` (`templates/python`)
  - **Go 1.27** (`golang:1.27-alpine` + `alpine:3.25`) — Static binary `net/http` server (`templates/go`)
  - **PHP 8.6** (`php:8.6-cli-alpine`) — Zero-dependency built-in SAPI server (`templates/php`)
- **Five Production Framework & SAPI Variants (V1.1)**:
  - **Node.js 26 + Fastify 5** (`templates/node-fastify`)
  - **Python 3.15 + FastAPI + Uvicorn** (`templates/python-fastapi`)
  - **Go 1.27 + Fiber v2** (`templates/go-fiber`)
  - **PHP 8.6 + FrankenPHP** (`templates/php-frankenphp`) — Single-binary Caddy + PHP ZTS worker mode
  - **PHP 8.6 + PHP-FPM + Nginx** (`templates/php-fpm-nginx`) — Classic 2-container FastCGI sidecar pattern
- **Standardized JSON API Contract**:
  - `GET /` → `{"service":"servant","runtime":"<variant>","status":"ok","timestamp":"<iso8601>"}`
  - `GET /health` → `{"status":"healthy","runtime":"<variant>"}`
- **Stdlib vs. Production Comparison**: Interactive toggles across the Templates Workbench, Benchmark Lab, Coolify Compose Studio, and Monthly Cost Estimator.

## V3.0 Agent Companion Service (`templates/agent-hub`)

Keep all 9 base SERVANT servers lean and stateless while adding full agent-native state via one zero-dependency Node.js 22+ companion container (`templates/agent-hub`, port `3100`):

- **Persistent Memory (SQLite + FTS5)**: Embedded `node:sqlite` (`journal_mode = DELETE`, `busy_timeout = 5000`, `foreign_keys = ON`) with BM25 FTS5 recall and an optional external PostgreSQL scale contract via `DATABASE_URL`.
- **Hybrid VFS + Multimedia Store + ZIP Packs**: SHA-256 content-addressed blobs with deduplication, quotas, versioning, soft-delete, streaming `POST`/`PUT /vfs/upload` with magic-byte validation, read-only `/packs/<packId>/...` ZIP mounts (no extraction), atomic snapshot export/import (`STORE` method `0` for media, `DEFLATE` for text), and HMAC-signed `/vfs/download/:hash` URLs with immutable caching and HTTP `Range` (`206 Partial Content`).
- **Durable Leased Scheduler & Signed Webhooks**: `idempotency_key`, exponential backoff, `dead_letter`, recurring intervals, and `HMAC-SHA256` (`X-Servant-Signature`) outbound webhooks with optional `WEBHOOK_ALLOWED_HOSTS` SSRF guard.
- **Agent-Native Project Management CMS**: Projects, optimistic-locked tasks with time-bounded agent leasing, comments, human-in-the-loop approvals, append-only audit log, and compact `servant://workspace/{workspace}/brief` resource.

```bash
# Run locally with Node 22+ (zero npm install required)
node --test templates/agent-hub/agent-hub.test.mjs

# Or launch via Docker Compose
docker compose -f templates/agent-hub/docker-compose.yml up --build
```

## Quick Start

### 1. Run the SERVANT Studio Web App

```bash
npm install
npm run dev
```

Open `http://localhost:3000` to compare Stdlib vs. Production templates, run live host benchmarks, configure Coolify `docker-compose.yml` stacks, and estimate monthly VPS costs.

### 2. Run Container Benchmarks Locally (Docker)

```bash
chmod +x ./scripts/benchmark.sh
VARIANT=all REQUESTS=200 ./scripts/benchmark.sh
```

### 3. Deploy on Coolify

1. Create a new **Docker Compose** resource in Coolify pointing to this repository.
2. Set the Compose path to `docker-compose.coolify.yml` (Stdlib), `docker-compose.production.coolify.yml` (Production), or any individual `templates/<variant>/docker-compose.yml`.
3. Map your domain in Coolify to port `3000` (for `php-fpm-nginx`, bind the domain to `servant-php-fpm-nginx`).
4. Set `ADMIN_TOKEN` in Coolify Environment Variables to unlock `/admin/plugins/*` (endpoints fail closed with HTTP `503` when unset).

### 4. Run Plugin Lifecycle Smoke Checks

```bash
chmod +x ./scripts/test-plugins.sh
VARIANT=all ./scripts/test-plugins.sh
```

### 5. PostgreSQL Full-CRUD & Benchmark Plugin Ecosystem (All 4 Languages)

Manage and benchmark a single shared `postgres:17-alpine` container across all 9 SERVANT runtimes via `pg-manager` plugins (`db:postgres` permission, 3-tier `readonly` / `operator` / `pg-admin` roles, `confirm` guards on destructive routes, Option C `assetPacks` & env-capped limits):

```bash
# Start shared PostgreSQL 17 with idempotent 3-tier roles (servant_ro, servant_rw, servant_admin)
docker compose -f docker-compose.postgres.yml up -d

# Run Node & Python unit/security suites locally
node --test templates/plugins/pg-manager-node/pg-core.test.mjs
python3 -m unittest templates/plugins/pg-manager-python/test_pg_core.py

# Go & PHP unit suites (run where go/php/docker are installed)
# go test ./templates/plugins/pg-manager-go/...
# php templates/plugins/pg-manager-php/pg_core_test.php

# Run cross-language HTTP benchmark harness against active servers
./scripts/bench-postgres.sh
```

### 6. Automated CI/CD with GitHub Actions

Five workflows under `.github/workflows/` automatically test all 9 server templates, `templates/agent-hub`, all 4 `pg-manager` plugins, `docker-compose.all.coolify.yml`, `docker-compose.postgres.yml`, and weekly container benchmarks (`$GITHUB_STEP_SUMMARY` tables + failure log artifacts). See [GitHub Actions Testing Plan & Guide](./docs/GITHUB_ACTIONS_TESTING_PLAN.md) for setup, Branch Protection rules, and Coolify post-deploy webhook dispatch.

## Documentation Index

- [Agent Hub Compatibility Guide](./docs/AGENT_HUB_COMPATIBILITY.md) & [Project Manifest](./project-manifest.json)
- [Client App Integration Tutorials (MCP, Plugins, Postgres, Media, Webhooks & TS Client)](./docs/CLIENT_APP_TUTORIALS.md)
- [Multimedia Storage Guide (PostgreSQL `media` Schema + CAS / S3 + Magic-Byte Hardening)](./docs/MULTIMEDIA_STORAGE_GUIDE.md)
- [GitHub Actions Testing Plan & Automation Guide](./docs/GITHUB_ACTIONS_TESTING_PLAN.md)
- [Coolify All-Servers Testing Guide](./docs/COOLIFY_ALL_SERVERS_TESTING.md)
- [V3.0 Language & Architecture Guide (Companion vs. Embedded vs. Plugins)](./docs/V3_LANGUAGE_AND_ARCHITECTURE_GUIDE.md)
- [V3.0 Agent Companion Service Plan (`templates/agent-hub`)](./docs/AGENT_HUB_V3_PLAN.md)
- [MCP Ecosystem Specification (V2.5 & V3.0 Companion)](./docs/MCP_ECOSYSTEM.md)
- [IONOS VPS & Cloud-Init Setup Guide (Ubuntu 26.04 + Docker)](./docs/VPS_CLOUD_INIT.md)
- [V2.2 Final Release Checklist & V2.3 Backlog](./docs/RELEASE_V2.2.md)
- [PostgreSQL Full-CRUD & Benchmark Plugin Plan](./docs/PG_PLUGIN_ECOSYSTEM_PLAN.md)
- [Common Framework & Dynamic ZIP Plugin Ecosystem](./docs/PLUGIN_ECOSYSTEM.md)
- [Agile Implementation Plan (AI Studio Optimized)](./docs/AGILE_PLAN.md)
- [Architecture Decisions & Recommendations (Pros/Cons)](./docs/ARCHITECTURE_DECISIONS.md)
- [Coolify Deployment Guide](./docs/COOLIFY_DEPLOY.md)
- [Benchmarking Methodology](./docs/BENCHMARKING.md)
- [Contributing Guidelines](./CONTRIBUTING.md)
- [Changelog](./CHANGELOG.md)

## License

[MIT](./LICENSE)
