# Architecture Decisions & Recommendations

## 1. Benchmark Execution Strategy (Hosted Studio vs. Docker Engine)

Because browser-based sandboxes and managed PaaS containers typically do not expose a Docker daemon socket (`/var/run/docker.sock`), SERVANT evaluates three architectures for benchmarking:

| Option | Est. Monthly Cost | Pros | Cons |
| :--- | :--- | :--- | :--- |
| **A. Hybrid Host Probe + Calibrated Reference (Recommended)** | **$0.00 / mo** incremental | Works immediately inside AI Studio, Cloud Run, and Coolify without privileged Docker-in-Docker; executes real child processes for locally installed runtimes (`node`, `python3`) to measure authentic latency and OS RSS memory; pairs with `./scripts/benchmark.sh` for full Docker image stats. | Runtimes absent from the host sandbox (`go`, `php`) fall back to calibrated container baseline metrics until executed via Docker. |
| **B. Privileged Docker-in-Docker (DinD) Runner** | **$12.00 – $24.00 / mo** (2–4 GB VM) | Measures exact `docker image inspect` size and `docker stats` inside the web app. | Requires privileged container permissions (`--privileged`), fails in Cloud Run / AI Studio sandboxes, and introduces severe security surface in multi-tenant hosting. |
| **C. External Remote Worker Queue (Coolify Webhook)** | **$4.50 – $10.00 / mo** (dedicated VPS) | Offloads builds to a dedicated VPS running Docker. | Adds infrastructure cost and credential setup before a visitor can test V1. |

**Preference:** **Option A (Hybrid Host Probe + Calibrated Reference)** for V1 ($0 incremental cost), with **Option C** as an optional Sprint 3 integration for teams running their own Coolify build server.

---

## 2. Minimal Runtime Stack Selection (V1 Standard Library vs. Frameworks)

| Runtime | V1 Choice | Est. Monthly Share (1 GB $5 VPS) | Alternative | Trade-off Summary |
| :--- | :--- | :--- | :--- | :--- |
| **Node.js 26 LTS** | `node:http` (`node:26-alpine`) | **~$0.83 / mo** (`128M` cap) | Fastify / Hono | `node:http` requires `0` `node_modules` and ~11 LOC; Fastify adds routing/schema validation at ~18 MB extra disk and ~12 MB RSS. |
| **Python 3.15** | `ThreadingHTTPServer` (`python:3.15-slim`) | **~$0.83 / mo** (`128M` cap) | FastAPI + Uvicorn | Stdlib needs zero `pip install`; Uvicorn + Starlette improves async throughput by ~4–6x for high-concurrency workloads. |
| **Go 1.27** | `net/http` (`alpine:3.25` multi-stage) | **~$0.21 / mo** (`32M` cap) | `scratch` + static binary | `alpine:3.25` adds ~7 MB over `scratch` so Coolify `wget` healthchecks work cleanly; `scratch` yields ~8 MB total images if you embed a binary probe. |
| **PHP 8.6** | `php -S` (`php:8.6-cli-alpine`) | **~$0.42 / mo** (`64M` cap) | FrankenPHP (`~$0.83/mo`) & PHP-FPM + Nginx (`~$1.04/mo`) | Built-in CLI server uses 8 LOC and minimal memory for V1 baselines; Sprint 2 adds both **FrankenPHP** (single-container worker mode) and **PHP-FPM + Nginx** (classic multi-container pattern). |

---

## 3. Monthly Hosting Cost Estimation by Platform Tier

Assuming a single entry-level Coolify VPS (`$5.00 / mo` for 1 GB RAM with `768 MB` allocatable after Linux + Traefik overhead) or a 4 GB Hetzner CX22 (`$4.50 / mo` with `3,584 MB` allocatable):

| Hosting Tier | Monthly Base Cost | All-4 Stack Cost (`352 MB` total) | Max Go Containers (`16M` ultra-low) | Best Fit |
| :--- | :--- | :--- | :--- | :--- |
| **Coolify on Hetzner CX22 (4 GB)** *(Preferred)* | **$4.50 / mo flat** | **$0.44 / mo** share (`$4.50` node) | **224 containers** (memory-bound) | Multi-agent production APIs with predictable flat billing |
| **Coolify on Entry 1 GB VPS** | **$5.00 / mo flat** | **$2.29 / mo** share (`$5.00` node) | **48 containers** | Small teams running 2–15 low-memory micro-APIs |
| **Serverless (Cloud Run Pay-Per-Use)** | **$0.00 idle** · ~$4–$18 active | ~$8.00 / mo (spiky traffic) | Scales to zero | Intermittent webhook listeners & staging previews |
| **Managed PaaS (Per-Service Pricing)** | **$5.00 – $7.00 / service** | **$20.00 – $28.00 / mo** | $5+ per service | Zero-ops single-service prototypes |

---

## 4. Common Framework & Dynamic ZIP Plugin Architecture

When extending SERVANT servers with admin-uploaded `.zip` plugins (upload → activate → deactivate → uninstall), keep a single `/admin/plugins/*` control plane + `/p/:pluginId/*` catch-all dispatcher while matching the plugin execution engine to each language's memory model:

| Approach | Est. Container Overhead | Pros | Cons |
| :--- | :--- | :--- | :--- |
| **Go + WebAssembly (`wazero`)** *(Recommended for isolation)* | **+8–15 MB** binary, `CGO_ENABLED=0` preserved | True memory sandbox, deterministic unload (`Close()`), multi-language plugin targets | Requires compiling plugins to `.wasm` before zipping |
| **Node.js `Worker` Threads (`fflate` + `worker_threads`)** | **+1–3 MB** disk, ~12–20 MB RSS per active worker | True V8 isolate unload via `worker.terminate()`; avoids ESM module cache leaks | Requires `fflate`/`adm-zip` or Alpine `unzip` for `.zip` extraction |
| **Python `zipfile` + `importlib` (or subprocess)** | **0 MB** extra deps in stdlib | Native `zipfile` + `importlib`; simplest single-worker implementation | Multi-worker `uvicorn --workers > 1` needs shared `registry.json` / SQLite sync |
| **PHP `ZipArchive` + Closure Dispatch** | **+2 MB** (`ext-zip`) | Zero-leak per-request unload in CLI & PHP-FPM + Nginx (`opcache_invalidate`) | FrankenPHP persistent workers cannot unload global classes (closures or worker recycle required) |

See [Common Framework & Dynamic ZIP Plugin Ecosystem](./PLUGIN_ECOSYSTEM.md) for the complete `manifest.json` contract, security checklist, and language comparison matrix.

---

## 5. V3.0 Agent-Native State Architecture (Companion vs. Embedded vs. Plugins)

For stateful V3.0 capabilities (SQLite/FTS5 memory, hybrid VFS + multimedia `Range` downloads, read-only ZIP pack mounts/snapshots, leased task scheduler, and agent-native CMS), SERVANT keeps all 9 base servers lean and ships **`templates/agent-hub`** as an optional zero-dependency Node.js 22+ companion container:

- **Companion (`templates/agent-hub`)**: One shared state store across all runtimes, preserves `CGO_ENABLED=0` static Go binaries and `64M` PHP/Go limits, and keeps security auditing in one codebase.
- **As V2.2 `.zip` Plugins**: Best for **domain workflows** (CMS rules, approvals, small text VFS), **not** ideal for large multimedia HTTP `Range` streaming, >5 MiB ZIP mounts, or background cron/scheduler loops under the current plugin contract.
- **Embedded Per Language**: Viable when deploying a **single** runtime (Python 3.15 is smallest zero-dep at ~2,400–2,900 est. LOC; Go 1.27 has the strongest `archive/zip` + `http.ServeContent` + goroutine scheduler).

See [V3.0 Language & Architecture Guide](./V3_LANGUAGE_AND_ARCHITECTURE_GUIDE.md) for measured LOC comparisons, real side-by-side code snippets, and the full decision matrix.


