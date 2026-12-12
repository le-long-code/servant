# SERVANT — SERvers for Agent Native Teams

> Multi-language minimal server templates, Coolify `docker-compose` deployment configurations, and container benchmark suite for Node.js, Python, Go, and PHP.

SERVANT helps engineering teams and autonomous AI agents scaffold, inspect, benchmark, and deploy ultra-minimal JSON API servers across multiple hosting profiles without framework bloat.

## V1 Capabilities

- **Four Pre-Configured LTS Runtime Templates**:
  - **Node.js 26 LTS** (`node:26-alpine`) — Zero-dependency `node:http` server (`14` lines)
  - **Python 3.15** (`python:3.15-slim`) — Zero-dependency `ThreadingHTTPServer` (`21` lines)
  - **Go 1.27** (`golang:1.27-alpine` + `alpine:3.25`) — Static binary `net/http` server (`29` lines)
  - **PHP 8.6** (`php:8.6-cli-alpine`) — Zero-dependency built-in SAPI server (`9` lines)
- **Standardized JSON API Contract**:
  - `GET /` → `{"service":"servant","runtime":"<id>","status":"ok","timestamp":"<iso8601>"}`
  - `GET /health` → `{"status":"healthy","runtime":"<id>"}`
- **Coolify-Ready Compose Generator**: Pre-configured `docker-compose.yml` manifests with `expose`, `healthcheck`, `restart: unless-stopped`, and resource limits.
- **Interactive Workbench & Benchmark Studio**: Inspect LOC, byte footprint, live local runtime response latency & RSS memory, and calibrated container metrics in the Next.js studio UI.

## Quick Start

### 1. Run the SERVANT Studio Web App

```bash
npm install
npm run dev
```

Open `http://localhost:3000` to browse templates, run live host benchmarks, configure Coolify `docker-compose.yml` stacks, and read the agile roadmap.

### 2. Run Container Benchmarks Locally (Docker)

```bash
chmod +x ./scripts/benchmark.sh
REQUESTS=200 ./scripts/benchmark.sh
```

### 3. Deploy a Template on Coolify

1. Create a new **Docker Compose** resource in Coolify pointing to this repository.
2. Set the Compose path to `templates/go/docker-compose.yml` (or `node`, `python`, `php`, or `/docker-compose.coolify.yml`).
3. Map your domain in Coolify to port `3000` (Coolify's Traefik/Caddy proxy routes automatically via `expose: ["3000"]`).

## Documentation Index

- [Agile Implementation Plan (AI Studio Optimized)](./docs/AGILE_PLAN.md)
- [Architecture Decisions & Recommendations (Pros/Cons)](./docs/ARCHITECTURE_DECISIONS.md)
- [Coolify Deployment Guide](./docs/COOLIFY_DEPLOY.md)
- [Benchmarking Methodology](./docs/BENCHMARKING.md)
- [Contributing Guidelines](./CONTRIBUTING.md)
- [Changelog](./CHANGELOG.md)

## License

[MIT](./LICENSE)
