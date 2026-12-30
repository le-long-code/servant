# GitHub Actions Testing Plan & Automation Guide

> Automated CI/CD testing strategy for all **9 SERVANT server variants (10 containers)**, **`templates/agent-hub`**, the **4 `pg-manager` plugins**, **shared PostgreSQL 17**, and **SERVANT Studio** in the public repository `https://github.com/le-long-code/servant`.

## 1. Architecture & Workflow Split

Because `le-long-code/servant` is public, standard `ubuntu-latest` GitHub Actions runners provide free CI minutes with Docker Engine and Docker Compose pre-installed. Splitting automation into five focused workflows keeps pull request feedback fast, isolates container builds, and keeps live Coolify verification separate from PR checks:

| Workflow File | Trigger | Purpose | Gate PR Merge? |
| --- | --- | --- | --- |
| `.github/workflows/ci.yml` | PR & push to `main` | Fast, Docker-free checks: Studio (`npm run lint`, `npm run build`, `lib/*.test.ts`), `templates/agent-hub` (`node --test` on Node `>=22.5`), and all 4 `pg-manager` unit suites (Node, Python, Go, PHP). | Yes |
| `.github/workflows/servers-smoke.yml` | PR & push (path-filtered) | Parallel 9-variant matrix (`fail-fast: false`) running `MODE=docker ./scripts/test-plugins.sh <variant>` and `MODE=docker ./scripts/test-mcp.sh <variant>` with Buildx GHA layer caching. | Yes |
| `.github/workflows/stack-smoke.yml` | Push to `main`, nightly cron (`03:17 UTC`), manual | Full-stack integration: two-phase `docker-compose.all.coolify.yml` via `servant-smoke-runner` (`503` unconfigured + configured `12/12` plugin & `15/15` MCP), `docker-compose.postgres.yml` 3-tier role check, and `templates/agent-hub` container smoke. | No (post-merge / nightly) |
| `.github/workflows/remote-coolify-smoke.yml` | `workflow_dispatch`, `repository_dispatch` (`coolify-deploy`) | Post-deploy live HTTPS/Traefik verification (`MODE=remote`) against a protected `staging` GitHub Environment (`Authorization`, `Origin`, `MCP-Protocol-Version`, JSON `413` fidelity). | No (post-deploy) |
| `.github/workflows/benchmarks.yml` | Weekly cron (`Sun 04:00 UTC`), manual | Runs `scripts/benchmark.sh` across all 9 variants (including `php-fpm-nginx`), writes Markdown table to Job Summary, and uploads `benchmark-results.json`. | No (informational) |

## 2. Scope & Test Matrix Coverage

| Component | Tested In | Assertions / Checks |
| --- | --- | --- |
| **SERVANT Studio (`app/`, `lib/`)** | `ci.yml` | `npm ci`, `npx tsx --test lib/*.test.ts`, `npm run lint`, `npm run build` |
| **Agent Companion (`templates/agent-hub`)** | `ci.yml` + `stack-smoke.yml` | `node --test templates/agent-hub/agent-hub.test.mjs` (SQLite FTS5, VFS, ZIP packs, scheduler, CMS) + container `/health` & fail-closed `503` |
| **PG Manager Plugins (`templates/plugins/pg-manager-*`)** | `ci.yml` | Node (`node --test`), Python (`unittest`), Go (temp stdlib module `go test -v`), PHP (`php pg_core_test.php`) |
| **9 Server Variants (`node`, `node-fastify`, `python`, `python-fastapi`, `go`, `go-fiber`, `php`, `php-frankenphp`, `php-fpm-nginx`)** | `servers-smoke.yml` + `stack-smoke.yml` | 12/12 plugin lifecycle + Zip Slip assertions, 16/16 MCP assertions (fail-closed `503`, `401`, `403`, `405`, `202`, `200`, `413 >1 MiB` JSON, auto-exposed plugin tool) |
| **Shared PostgreSQL 17 (`docker-compose.postgres.yml`)** | `stack-smoke.yml` | `scripts/postgres-init/01-init-roles.sh` bootstrap, `servant_ro` / `servant_rw` / `servant_admin` isolation, `bench.items` seed |
| **Coolify Live Ingress (`MODE=remote`)** | `remote-coolify-smoke.yml` | External TLS, wildcard subdomains, proxy header pass-through, `413` JSON error envelope |

## 3. Security & Best Practices (Public Repo)

1. **Least-privilege permissions:** Every workflow defaults to `permissions: contents: read`.
2. **Zero secrets required for PR smoke tests:** `servers-smoke.yml` and `stack-smoke.yml` generate ephemeral `ADMIN_TOKEN` and `MCP_TOKEN` values at runtime using `openssl rand -hex 32`. Fork PRs run cleanly with zero secret exposure.
3. **Never use `pull_request_target` with untrusted PR code.**
4. **Protected `staging` Environment for Coolify:** Store `REMOTE_BASE_DOMAIN`, `ADMIN_TOKEN`, `MCP_TOKEN`, and `ALLOWED_ORIGIN` inside **Settings -> Environments -> `staging`** so only authorized dispatches (`workflow_dispatch` / `repository_dispatch`) access live endpoints.
5. **Path-filtered matrix builds:** `servers-smoke.yml` uses `dorny/paths-filter` so changing `templates/go/**` tests only `go` (and shared runtime helpers trigger affected variants), while changes to `scripts/**`, `docs/plugin-contract/**`, `docs/mcp-contract/**`, or root `docker-compose*.yml` run all 9 variants.
6. **Buildx caching + concurrency cancellation:** `type=gha,scope=<variant>` reuses base layers and dependency installs; PR `concurrency` groups cancel superseded runs.
7. **Failure diagnostics before cleanup:** `scripts/test-plugins.sh` and `scripts/test-mcp.sh` dump `docker logs` / `docker compose logs` on failure *before* teardown and write structured logs to `LOG_DIR` when set.
8. **Pinned base image tags:** Audit template Dockerfiles (`node:26-alpine`, `python:3.15-slim`, `golang:1.27-alpine`, `alpine:3.25`, `php:8.6-cli-alpine`) whenever upstream tags move; `.github/dependabot.yml` tracks `github-actions`, `npm`, and `docker` updates.

## 4. Getting Test Results Automatically

### Built-In GitHub Feedback
* **Job Summaries (`$GITHUB_STEP_SUMMARY`):** Both smoke scripts and `scripts/benchmark.sh` automatically append Markdown pass/fail tables when `GITHUB_STEP_SUMMARY` is present.
* **Branch Protection / Rulesets:** Under **Settings -> Rules -> Rulesets**, protect `main` and require `ci.yml` jobs plus the `smoke-summary` rollup check in `servers-smoke.yml` to pass before merging.
* **Artifacts (`actions/upload-artifact`):** Failure logs (`LOG_DIR`, `docker compose logs`) and weekly `benchmark-results.json` are retained for 14–30 days for download without re-running CI.

### Post-Deploy Webhook from Coolify
Trigger `remote-coolify-smoke.yml` after every Coolify deployment by sending a `repository_dispatch` request using a fine-grained GitHub token (`actions: write` / `contents: write` scoped to `le-long-code/servant`):

```bash
curl -fsS -X POST \
  -H "Accept: application/vnd.github+json" \
  -H "Authorization: Bearer ${GITHUB_DISPATCH_TOKEN}" \
  https://api.github.com/repos/le-long-code/servant/dispatches \
  -d '{"event_type":"coolify-deploy","client_payload":{"phase":"configured"}}'
```

### Automatic Benchmark Storage in SERVANT Studio (`POST /api/history/ingest`)
`.github/workflows/benchmarks.yml` can automatically store every scheduled or manual benchmark run in the published SERVANT Studio PostgreSQL history database:

1. **In the published app (server-side Secrets):**
   * `BENCHMARK_INGEST_TOKEN` — strong random secret (e.g. `openssl rand -hex 32`). Leave empty to fail closed with HTTP `503`.
   * `BENCHMARK_INGEST_EMAIL` *(optional)* — email recorded as the author for CI runs (defaults to `ci@github-actions.local`).
2. **In GitHub (`Settings -> Secrets and variables -> Actions`):**
   * Secret `SERVANT_INGEST_TOKEN` — exact same value as `BENCHMARK_INGEST_TOKEN`.
   * Variable `SERVANT_SITE_URL` — base URL of the published app that serves `/api/history/ingest` directly without a login redirect (for example `https://servant.ai.studio` if API routes accept direct Bearer requests, otherwise the public Cloud Run/Coolify URL).
3. **Behavior:** When both are set, the workflow sends `POST ${SERVANT_SITE_URL}/api/history/ingest` with `Authorization: Bearer ${SERVANT_INGEST_TOKEN}` and `benchmark-results.json`. The endpoint validates every variant and metric, evaluates regressions against pinned baselines, saves the run, and returns HTTP `201`. If either setting is absent, the upload step logs a skip notice and succeeds cleanly.

### Managing GitHub PRs & Dependabot with Google AI Studio
* **Prevent workspace drift:** Batch-merge green PRs on GitHub using **Squash and merge** (enable **Automatically delete head branches**), then sync/pull `main` back into AI Studio before making the next AI Studio edit. Never edit the same files concurrently on a GitHub branch and in AI Studio.
* **Grouped Dependabot updates:** `.github/dependabot.yml` groups `minor`/`patch` bumps per ecosystem, sets `open-pull-requests-limit`, and ignores `semver-major` bumps on root `/` so Next.js/React/Studio major upgrades stay intentional inside AI Studio while `/templates/node` and `/templates/node-fastify` lockfiles stay tested via `servers-smoke.yml`.
* **Post-merge Compose checks:** Because `stack-smoke.yml` runs on push to `main` and nightly (not on `pull_request`), confirm the post-merge **Full-Stack Compose Smoke** run turns green whenever merging PRs touching `scripts/Dockerfile.smoke-runner`, `docker-compose.all.coolify.yml`, `docker-compose.postgres.yml`, or `templates/php-fpm-nginx/**`.

### Notifications & Programmatic Access
* **Email / Mobile / Slack / Discord:** Enable GitHub Actions failure notifications for scheduled nightly runs (`stack-smoke.yml` and `benchmarks.yml`), or add an `if: failure()` webhook step (store the webhook URL in repository Secrets).
* **CLI & Agent Polling:** Inspect runs directly from local terminals or autonomous agents:

```bash
# List recent workflow runs
gh run list --repo le-long-code/servant --limit 10

# Inspect failing logs from the latest run
gh run view <run-id> --repo le-long-code/servant --log-failed
```

* **Status Badges:** Embed the badges shown in `README.md` (`actions/workflows/ci.yml/badge.svg`, `actions/workflows/servers-smoke.yml/badge.svg`).

## 5. Required GitHub Repository Setup Checklist

1. Push the `.github/` directory to `main` on `le-long-code/servant`.
2. In **Settings -> Actions -> General**, confirm **Allow all actions and reusable workflows** and default **Read repository contents** permissions.
3. In **Settings -> Environments**, create **`staging`** and add secrets: `ADMIN_TOKEN`, `MCP_TOKEN`, plus variables: `REMOTE_BASE_DOMAIN`, `ALLOWED_ORIGIN` (optional `REMOTE_URLS` if not using wildcard subdomains).
4. In **Settings -> Rules -> Rulesets**, add a branch rule for `main` requiring status checks from `ci.yml` and `smoke-summary`.
5. Run **Actions -> Servers Smoke -> Run workflow** once manually to seed Buildx GHA caches and verify all 9 server base images pull cleanly.
6. *(Optional)* To auto-store weekly benchmarks in SERVANT Studio, set `BENCHMARK_INGEST_TOKEN` in the published app secrets and configure `SERVANT_INGEST_TOKEN` (secret) + `SERVANT_SITE_URL` (variable) under **Settings -> Secrets and variables -> Actions**.

## 6. Acceptance Checks & Verification

- [x] Plan committed at `docs/GITHUB_ACTIONS_TESTING_PLAN.md` and registered in Studio Docs API (`app/api/docs/route.ts`).
- [x] `scripts/test-plugins.sh` and `scripts/test-mcp.sh` emit `$GITHUB_STEP_SUMMARY` Markdown rows, persist logs under `LOG_DIR`, and dump container/Compose logs on failure before cleanup.
- [x] `scripts/benchmark.sh` measures `php-fpm-nginx` latency/RSS/image size plus `coldStartMs`, `p50Ms`, `p95Ms`, `avgLatencyMs`, and `requestsPerSec`, and supports `BENCH_OUTPUT_JSON`, `BENCH_LABEL`, and `$GITHUB_STEP_SUMMARY`.
- [x] `POST /api/history/ingest` accepts Bearer-authenticated `benchmark-results.json` uploads (failing closed with `503` when `BENCHMARK_INGEST_TOKEN` is unset) and stores runs + regression checks in PostgreSQL.
- [x] Five focused workflows created under `.github/workflows/` plus grouped `.github/dependabot.yml` (root `/` majors ignored for AI Studio safety) and `scripts/Dockerfile.smoke-runner` aligned to `alpine:3.25`.
- [x] `README.md`, `CONTRIBUTING.md`, `docs/COOLIFY_ALL_SERVERS_TESTING.md`, `docs/BENCHMARKING.md`, `lib/docs-catalog.ts`, and `CHANGELOG.md` updated.
- [x] Shell scripts pass `bash -n`, workflow YAML files parse cleanly, unit tests pass, and Next.js lint/build succeed.
