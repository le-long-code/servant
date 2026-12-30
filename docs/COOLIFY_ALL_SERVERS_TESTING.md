# Coolify All-Servers Testing Guide & Implementation Plan

Deploy and verify all **9 SERVANT server variants (10 containers)** as a single Coolify Docker Compose application using `docker-compose.all.coolify.yml` and the dual-mode smoke suites (`scripts/test-plugins.sh` and `scripts/test-mcp.sh`).

## Architecture Decisions

| Decision | Selected Approach |
| --- | --- |
| **Routing Topology** | Wildcard subdomains (`<variant>.<base-domain>`, container port `3000`) with full internal-only compatibility (`expose: ["3000"]`, zero host port bindings). |
| **Test Execution** | Dual mode: optional in-stack `profiles: ["test"]` runner (`servant-smoke-runner` over internal Docker DNS) **plus** `MODE=remote` for external HTTPS/Traefik verification. |
| **Token Strategy** | One shared `ADMIN_TOKEN` and one separate shared `MCP_TOKEN` across all 9 services (never reuse `ADMIN_TOKEN` for `/mcp`). |
| **Total Resource Limits** | **1.22 GiB RAM / 4.75 vCPU ceiling** across 10 containers (`384 MiB` stdlib + `832 MiB` production). Idle usage is much lower, fitting comfortably on a 2–4 GB VPS. |

## Subdomain & Volume Mapping

| Variant | Service Name | Domain in Coolify | Container Port | Volume | Resource Limit |
| --- | --- | --- | --- | --- | --- |
| `node` | `servant-node` | `https://node.<base>` | `3000` | `servant_node_data:/app/data` | `128M / 0.50 CPU` |
| `node-fastify` | `servant-node-fastify` | `https://node-fastify.<base>` | `3000` | `servant_node_fastify_data:/app/data` | `192M / 0.75 CPU` |
| `python` | `servant-python` | `https://python.<base>` | `3000` | `servant_python_data:/app/data` | `128M / 0.50 CPU` |
| `python-fastapi` | `servant-python-fastapi` | `https://python-fastapi.<base>` | `3000` | `servant_python_fastapi_data:/app/data` | `256M / 0.75 CPU` |
| `go` | `servant-go` | `https://go.<base>` | `3000` | `servant_go_data:/app/data` | `64M / 0.25 CPU` |
| `go-fiber` | `servant-go-fiber` | `https://go-fiber.<base>` | `3000` | `servant_go_fiber_data:/app/data` | `96M / 0.50 CPU` |
| `php` | `servant-php` | `https://php.<base>` | `3000` | `servant_php_data:/app/data` | `64M / 0.50 CPU` |
| `php-frankenphp` | `servant-php-frankenphp` | `https://php-frankenphp.<base>` | `3000` | `servant_php_frankenphp_data:/app/data` | `128M / 0.50 CPU` |
| `php-fpm-nginx` | `servant-php-fpm-nginx` | `https://php-fpm-nginx.<base>` | `3000` | `servant_php_fpm_data:/app/data:ro` | `64M / 0.25 CPU` |
| *(internal sidecar)* | `servant-php-fpm` | *(do not expose)* | `9000` | `servant_php_fpm_data:/app/data` | `96M / 0.50 CPU` |

> **Note:** Every template `Dockerfile` now copies its MCP module (`mcp-server.mjs`, `mcp_server.py`, `mcp_server.go`, or `mcp_server.php`), and `servant-php-fpm-nginx` waits on `servant-php-fpm` with `condition: service_healthy`.

## Two-Phase Coolify Deployment & Verification Runbook

Because a single running container cannot have `MCP_TOKEN` both unset (`503`) and configured (`200`) simultaneously, run verification in two phases:

### 1. Deploy Stack with `MCP_TOKEN` Empty (Fail-Closed Phase)
1. In Coolify, create a **New Resource → Docker Compose** pointing to `docker-compose.all.coolify.yml`.
2. Add wildcard DNS `*.<base-domain>` pointing to your VPS IP and assign each HTTP service its matching subdomain on port `3000`. Leave `servant-php-fpm` unexposed.
3. Set `ADMIN_TOKEN` (from `openssl rand -hex 32`) and leave `MCP_TOKEN` blank. Set `MCP_ALLOWED_ORIGINS=https://studio.example` (or your Studio origin).
4. Deploy and wait until all 10 containers show **Healthy**.
5. Verify fail-closed `503 MCP_TOKEN_UNCONFIGURED` across all 9 live HTTPS endpoints:

```bash
MODE=remote REMOTE_BASE_DOMAIN=servant.example.com ONLY_UNCONFIGURED=1 \
  ./scripts/test-mcp.sh all
```

### 2. Enable `MCP_TOKEN` & Run Full Smoke Suites (External HTTPS)
1. Generate a **separate** token with `openssl rand -hex 32` and save it as `MCP_TOKEN` in Coolify Environment Variables.
2. Redeploy the stack.
3. Run both the plugin lifecycle suite (12 assertions/variant) and the MCP suite (15 configured assertions/variant, including `413` oversized payload JSON fidelity) against all 9 live subdomains:

```bash
export ADMIN_TOKEN="<your-admin-token>"
export MCP_TOKEN="<your-separate-mcp-token>"
export ALLOWED_ORIGIN="https://studio.example"

MODE=remote REMOTE_BASE_DOMAIN=servant.example.com \
  ./scripts/test-plugins.sh all

MODE=remote REMOTE_BASE_DOMAIN=servant.example.com SKIP_UNCONFIGURED=1 \
  ./scripts/test-mcp.sh all
```

### 3. Internal-Only Mode (Zero Public DNS Required)
Run the exact same assertions inside the Compose Docker network via the optional `test` profile:

```bash
ADMIN_TOKEN="<your-admin-token>" \
MCP_TOKEN="<your-separate-mcp-token>" \
docker compose -f docker-compose.all.coolify.yml --profile test run --rm servant-smoke-runner
```

To target specific custom URLs outside wildcard naming, use `REMOTE_URLS` or per-variant overrides:

```bash
MODE=remote \
REMOTE_URLS="node=https://custom-node.example.com,go=https://custom-go.example.com" \
REMOTE_URL_PYTHON_FASTAPI="https://fast.example.com" \
REMOTE_INSECURE=0 \
SKIP_UNCONFIGURED=1 \
ADMIN_TOKEN="$ADMIN_TOKEN" MCP_TOKEN="$MCP_TOKEN" \
./scripts/test-mcp.sh all
```

## Reverse Proxy & Persistence Checklist

- **Header pass-through**: Confirm Traefik and Nginx preserve `Authorization`, `Origin`, `MCP-Protocol-Version: 2026-07-28`, `Mcp-Method`, `Mcp-Name`, and `Allow: POST`.
- **Error envelope fidelity**: Verify `401`, `403`, `405`, `413` (`PAYLOAD_TOO_LARGE` for `>1 MiB`), and `202` (empty-body notification) are returned directly by SERVANT instead of HTML proxy error pages.
- **Volume persistence across restart**: Upload & activate `audit-webhook` on one runtime, restart that container in Coolify, then confirm both `GET /p/audit-webhook/status` (`200`) and MCP `tools/list` (`plugin_audit_webhook_status`) remain active from `/app/data`.
- **Clean teardown**: Both remote smoke scripts run best-effort deactivate + uninstall cleanup if an assertion fails mid-flight; stop or IP-restrict the test stack in Coolify once verification finishes.

## Automated Verification via GitHub Actions

Use GitHub Actions alongside Coolify to get continuous test coverage without leaving a test VPS running 24/7:

- **PR / push (`servers-smoke.yml` & `stack-smoke.yml`)**: Automatically runs all 9 server templates in Docker mode (`MODE=docker`) and validates `docker-compose.all.coolify.yml` in both unconfigured (`503`) and configured phases via `servant-smoke-runner` using ephemeral tokens.
- **Post-deploy Coolify webhook (`remote-coolify-smoke.yml`)**: Trigger a `repository_dispatch` (`event_type: "coolify-deploy"`) from Coolify after each deploy to execute `MODE=remote` against your real HTTPS/Traefik endpoints using the protected GitHub `staging` Environment.
- **Results & logs**: Pass/fail tables append automatically to `$GITHUB_STEP_SUMMARY`, and failing container/Compose logs are saved under `LOG_DIR` and uploaded as GitHub Actions artifacts (`actions/upload-artifact`).

See [`docs/GITHUB_ACTIONS_TESTING_PLAN.md`](./GITHUB_ACTIONS_TESTING_PLAN.md) for the full setup checklist.

## Troubleshooting

- **`401` on `php-fpm-nginx` when Bearer header is sent**: Confirm `templates/php-fpm-nginx/nginx.conf` forwards `HTTP_AUTHORIZATION` via `fastcgi_param` and that Traefik is not stripping `Authorization`.
- **`502 Bad Gateway` during cold start**: Check `servant-php-fpm` health (`php-fpm -t`) and confirm `servant-php-fpm-nginx` waits on `condition: service_healthy`.
- **`413` returns HTML instead of JSON**: Traefik/proxy request body limit is lower than `1 MiB`; raise the proxy body limit above `2 MiB` so SERVANT enforces the `1 MiB` JSON-RPC cap (and `5 MiB` ZIP upload cap).
- **Minimal image healthcheck failure**: Alpine images (`node`, `node-fastify`, `go`, `go-fiber`, `php`, `php-frankenphp`, `nginx`) ship BusyBox `wget`; Python slim images use `python -c "import urllib.request..."`.
