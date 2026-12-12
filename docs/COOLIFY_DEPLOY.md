# Coolify Deployment Guide

All SERVANT templates are structured for zero-friction deployment on **Coolify v4+** using the **Docker Compose** build pack.

## Why `expose` Instead of `ports`?

Coolify manages ingress TLS and reverse proxying through Traefik or Caddy. Using `expose: ["3000"]` instead of binding host ports (`3000:3000`) prevents port collisions when deploying multiple SERVANT containers on the same VPS.

## Deploying a Single Runtime

1. Fork or connect the SERVANT GitHub repository in Coolify.
2. Add a **New Resource** → **Docker Compose** (or **Dockerfile**).
3. Point the Compose file location to:
   - `templates/node/docker-compose.yml`
   - `templates/python/docker-compose.yml`
   - `templates/go/docker-compose.yml`
   - `templates/php/docker-compose.yml`
4. Set your domain in Coolify's service settings (`https://api.yourdomain.com:3000`).
5. Deploy. Coolify automatically monitors `/health` via the embedded `healthcheck` block.

## Resource Guardrails

Each Compose file sets explicit `deploy.resources.limits` so a runaway agent workload cannot starve neighboring containers on a shared VPS:

- **Go 1.27**: `32M` RAM / `0.25` CPU
- **PHP 8.6**: `64M` RAM / `0.50` CPU
- **Node.js 26 LTS**: `128M` RAM / `0.50` CPU
- **Python 3.15**: `128M` RAM / `0.50` CPU
