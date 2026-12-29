# Coolify Deployment Guide

All SERVANT templates are structured for zero-friction deployment on **Coolify v4+** using the **Docker Compose** build pack.

## Why `expose` Instead of `ports`?

Coolify manages ingress TLS and reverse proxying through Traefik or Caddy. Using `expose: ["3000"]` instead of binding host ports (`3000:3000`) prevents port collisions when deploying multiple SERVANT containers on the same VPS.

## Deploying a Single Variant

1. Fork or connect the SERVANT GitHub repository in Coolify.
2. Add a **New Resource** → **Docker Compose** (or **Dockerfile**).
3. Point the Compose file location to either a **Stdlib (V1)** or **Production** template:
   - **Stdlib (V1 Minimal)**:
     - `templates/node/docker-compose.yml`
     - `templates/python/docker-compose.yml`
     - `templates/go/docker-compose.yml`
     - `templates/php/docker-compose.yml`
   - **Production Frameworks & SAPIs (V1.1)**:
     - `templates/node-fastify/docker-compose.yml`
     - `templates/python-fastapi/docker-compose.yml`
     - `templates/go-fiber/docker-compose.yml`
     - `templates/php-frankenphp/docker-compose.yml` (single-container Caddy + Worker)
     - `templates/php-fpm-nginx/docker-compose.yml` (classic 2-container FPM + Nginx)
4. Set your domain in Coolify's ingress settings (`https://api.yourdomain.com:3000`). For `php-fpm-nginx`, map your domain to the `servant-php-fpm-nginx` service.
5. Deploy. Coolify automatically monitors `/health` via the embedded `healthcheck` block.

## Plugin Persistence & `ADMIN_TOKEN` Hardening (V2.2)

- **Persistent `/app/data` Volumes**:
  - Every standalone `templates/<variant>/docker-compose.yml` mounts `servant_data:/app/data` so uploaded `.zip` plugins and `/app/data/registry.json` survive container restarts and Coolify redeployments.
  - Both root multi-runtime Compose stacks (`docker-compose.coolify.yml` and `docker-compose.production.coolify.yml`) mount **isolated per-service named volumes** (`servant_<variant>_data:/app/data`) so Node, Python, Go, and PHP servers never collide on a shared `registry.json`.
  - For `php-fpm-nginx`, `php-fpm` (`servant-php-fpm`) mounts `/app/data` read-write while Nginx mounts `/app/data:ro` read-only. In `docker-compose.production.coolify.yml`, `servant-php-fpm` also exposes a `php-fpm` network alias so `fastcgi_pass php-fpm:9000` resolves cleanly.
- **Fail-Closed `ADMIN_TOKEN`**:
  - All Compose stacks pass `ADMIN_TOKEN=${ADMIN_TOKEN:-}` into the runtime container.
  - When `ADMIN_TOKEN` is unset or blank, `/` and `/health` continue serving normally while every `/admin/plugins/*` route fails closed with **HTTP `503` (`ADMIN_TOKEN_UNCONFIGURED`)**.
  - Before enabling dynamic plugins in Coolify, generate a high-entropy secret (e.g., `openssl rand -hex 32`) and set `ADMIN_TOKEN` in Coolify's **Environment Variables** tab.

## Resource Guardrails

Each Compose file sets explicit `deploy.resources.limits` so a runaway agent workload cannot starve neighboring containers on a shared VPS:

### Stdlib (V1 Minimal + V2.2 Plugin Runtime)
- **Go 1.27 (`net/http` + `wazero` WASM)**: `64M` RAM / `0.25` CPU
- **PHP 8.6 (`php -S` + `ext-zip`)**: `64M` RAM / `0.50` CPU
- **Node.js 26 LTS (`node:http` + `worker_threads`)**: `128M` RAM / `0.50` CPU
- **Python 3.15 (`ThreadingHTTPServer`)**: `128M` RAM / `0.50` CPU

### Production Frameworks & SAPIs (V1.1 + V2.2 Plugin Runtime)
- **Go 1.27 (`Fiber v2` + `wazero` WASM)**: `96M` RAM / `0.50` CPU
- **PHP 8.6 (`FrankenPHP` + `ext-zip`)**: `128M` RAM / `0.50` CPU
- **PHP 8.6 (`PHP-FPM + Nginx`)**: `96M` FPM + `64M` Nginx (`160M` total) / `0.75` CPU
- **Node.js 26 LTS (`Fastify 5` + `worker_threads`)**: `192M` RAM / `0.75` CPU
- **Python 3.15 (`FastAPI + Uvicorn`)**: `256M` RAM / `0.75` CPU

## Testing All 9 Servers as One Coolify App (V2.4)

- Use `docker-compose.all.coolify.yml` to deploy all **9 server variants (10 containers)** inside one Coolify Docker Compose resource (`~1.22 GiB` RAM / `4.75` vCPU total ceiling).
- Configure **separate** `ADMIN_TOKEN` and `MCP_TOKEN` secrets plus optional `MCP_ALLOWED_ORIGINS` (leaving `MCP_TOKEN` blank fails closed on `POST /mcp` with HTTP `503 MCP_TOKEN_UNCONFIGURED`).
- Run `MODE=remote` against wildcard subdomains (`<variant>.<base>`) or use the optional `profiles: ["test"]` service (`servant-smoke-runner`) over internal Docker DNS. See [`docs/COOLIFY_ALL_SERVERS_TESTING.md`](./COOLIFY_ALL_SERVERS_TESTING.md) for the full runbook and proxy checklist.
