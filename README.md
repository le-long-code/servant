# SERVANT — SERvers for Agent Native Teams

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

## Documentation Index

- [IONOS VPS & Cloud-Init Setup Guide (Ubuntu 26.04 + Docker)](./docs/VPS_CLOUD_INIT.md)
- [V2.2 Final Release Checklist & V2.3 Backlog](./docs/RELEASE_V2.2.md)
- [Common Framework & Dynamic ZIP Plugin Ecosystem](./docs/PLUGIN_ECOSYSTEM.md)
- [Agile Implementation Plan (AI Studio Optimized)](./docs/AGILE_PLAN.md)
- [Architecture Decisions & Recommendations (Pros/Cons)](./docs/ARCHITECTURE_DECISIONS.md)
- [Coolify Deployment Guide](./docs/COOLIFY_DEPLOY.md)
- [Benchmarking Methodology](./docs/BENCHMARKING.md)
- [Contributing Guidelines](./CONTRIBUTING.md)
- [Changelog](./CHANGELOG.md)

## License

[MIT](./LICENSE)
