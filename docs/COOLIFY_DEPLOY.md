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

## Resource Guardrails

Each Compose file sets explicit `deploy.resources.limits` so a runaway agent workload cannot starve neighboring containers on a shared VPS:

### Stdlib (V1 Minimal)
- **Go 1.27 (`net/http`)**: `32M` RAM / `0.25` CPU
- **PHP 8.6 (`php -S`)**: `64M` RAM / `0.50` CPU
- **Node.js 26 LTS (`node:http`)**: `128M` RAM / `0.50` CPU
- **Python 3.15 (`ThreadingHTTPServer`)**: `128M` RAM / `0.50` CPU

### Production Frameworks & SAPIs (V1.1)
- **Go 1.27 (`Fiber v2`)**: `48M` RAM / `0.50` CPU
- **PHP 8.6 (`FrankenPHP`)**: `128M` RAM / `0.50` CPU
- **PHP 8.6 (`PHP-FPM + Nginx`)**: `96M` FPM + `64M` Nginx (`160M` total) / `0.75` CPU
- **Node.js 26 LTS (`Fastify 5`)**: `192M` RAM / `0.75` CPU
- **Python 3.15 (`FastAPI + Uvicorn`)**: `256M` RAM / `0.75` CPU
