# Architecture Decisions & Recommendations

## 1. Benchmark Execution Strategy (Hosted Studio vs. Docker Engine)

Because browser-based sandboxes and managed PaaS containers typically do not expose a Docker daemon socket (`/var/run/docker.sock`), SERVANT evaluates two primary architectures for benchmarking:

| Option | Pros | Cons |
| :--- | :--- | :--- |
| **A. Hybrid Host Probe + Calibrated Container Reference (Recommended)** | Works immediately inside AI Studio, Vercel, and Coolify without privileged Docker-in-Docker; executes real child processes for locally installed runtimes (`node`, `python3`) to measure authentic latency and OS RSS memory; pairs with `./scripts/benchmark.sh` for full Docker image stats. | Runtimes absent from the host sandbox (`go`, `php`) fall back to calibrated container baseline metrics until executed via Docker. |
| **B. Privileged Docker-in-Docker (DinD) Runner** | Measures exact `docker image inspect` size and `docker stats` inside the web app. | Requires privileged container permissions (`--privileged`), fails in Cloud Run / AI Studio sandboxes, and introduces severe security surface in multi-tenant hosting. |
| **C. External Remote Worker Queue (Coolify Webhook)** | Offloads builds to a dedicated VPS running Docker. | Adds infrastructure setup (SSH/API token, worker VPS) before a visitor can test V1. |

**Preference:** **Option A (Hybrid Host Probe + Calibrated Reference)** for V1, with **Option C** as an optional Sprint 3 integration for teams running their own Coolify build server.

---

## 2. Minimal Runtime Stack Selection (V1 Standard Library vs. Frameworks)

| Runtime | V1 Choice | Alternative | Trade-off Summary |
| :--- | :--- | :--- | :--- |
| **Node.js 26 LTS** | `node:http` (`node:26-alpine`) | Fastify / Hono | `node:http` requires `0` `node_modules` and ~14 LOC; Fastify adds routing/schema validation at the cost of ~18 MB extra disk and ~12 MB RSS. |
| **Python 3.15** | `ThreadingHTTPServer` (`python:3.15-slim`) | FastAPI + Uvicorn | Stdlib needs zero `pip install`; Uvicorn + Starlette improves async throughput by ~4–6x for high-concurrency workloads. |
| **Go 1.27** | `net/http` (`alpine:3.25` multi-stage) | `scratch` + static binary | `alpine:3.25` adds ~7 MB over `scratch` so Coolify `wget` healthchecks work cleanly; `scratch` yields ~8 MB total images if you embed a `/health` binary probe. |
| **PHP 8.6** | `php -S` (`php:8.6-cli-alpine`) | FrankenPHP / PHP-FPM + Caddy | Built-in CLI server uses 9 LOC and minimal memory for single-container V1 baselines; **FrankenPHP** is strongly preferred for concurrent production traffic. |

---

## 3. Coolify Deployment Pattern

- **Single-Runtime Compose (`templates/<lang>/docker-compose.yml`)**: Best when deploying independent microservices per repository or Coolify resource.
- **Unified Multi-Runtime Stack (`docker-compose.coolify.yml`)**: Best for side-by-side staging comparisons under one Coolify project with per-service resource caps.
