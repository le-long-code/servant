# Contributing to SERVANT

Contributions for additional runtime templates, production framework variants, and automated Docker benchmark adapters are welcome.

## Template Standards

Every template submitted under `/templates/<runtime>` must include:

1. **Minimal entry server** responding to `GET /` and `GET /health` with `application/json`.
2. **Port binding** via `PORT` environment variable (default `3000`) on `0.0.0.0`.
3. **Production `Dockerfile`** pinning the latest active LTS/stable base image and running as a non-root user.
4. **Coolify-ready `docker-compose.yml`** using `expose`, `healthcheck`, and `deploy.resources.limits`.
5. **Unit test coverage** validating file metrics and compose generation.

## Running Local Checks

```bash
# 1. Install template deps for plugin-sandbox.test.ts & pg-manager-node
npm install --prefix templates/node --no-audit --no-fund
npm install --prefix templates/node-fastify --no-audit --no-fund

# 2. SERVANT Studio unit tests, ESLint, and production build
npx --yes tsx --test lib/*.test.ts
npm run lint
npm run build

# 3. Agent Hub & PostgreSQL plugin unit suites
node --test templates/agent-hub/agent-hub.test.mjs
node --test templates/plugins/pg-manager-node/pg-core.test.mjs
python3 -m unittest templates/plugins/pg-manager-python/test_pg_core.py
php templates/plugins/pg-manager-php/pg_core_test.php

# 3. Cross-runtime Docker smoke tests (per variant or all)
MODE=docker ./scripts/test-plugins.sh node
MODE=docker ./scripts/test-mcp.sh node
```

## Automated CI (GitHub Actions)

Pull requests automatically run `.github/workflows/ci.yml` (Studio, `agent-hub`, and all 4 `pg-manager` suites) and `.github/workflows/servers-smoke.yml` (using internal path filters so `Servers Smoke Summary` always reports while only affected Docker builds run). Full-stack Compose verification runs on `main` and nightly via `stack-smoke.yml`. See [`docs/GITHUB_ACTIONS_TESTING_PLAN.md`](./docs/GITHUB_ACTIONS_TESTING_PLAN.md) for full details.

## Managing GitHub PRs with Google AI Studio

Because AI Studio pushes workspace snapshots to GitHub, follow these rules to prevent drift or accidental overwrites:

1. **Sync immediately after merging on GitHub.** Batch-merge approved PRs (e.g., weekly) using **Squash and merge** with **Automatically delete head branches**, then pull/sync `main` into AI Studio before making your next AI Studio edit.
2. **Avoid editing the same files on both sides at once.** Finish and merge any short-lived GitHub PR branch before prompting AI Studio on those files.
3. **Keep root `/` majors in AI Studio.** `.github/dependabot.yml` groups `minor`/`patch` updates, caps open PRs, and ignores major bumps on root `/` (`next`, `react`, Studio tooling) so framework majors are upgraded intentionally inside AI Studio. Template lockfiles under `/templates/node` and `/templates/node-fastify` are verified directly by `servers-smoke.yml`.
4. **Verify post-merge smoke runs for infra PRs.** Changes to `scripts/Dockerfile.smoke-runner`, `docker-compose.all.coolify.yml`, `docker-compose.postgres.yml`, or `templates/php-fpm-nginx/**` are validated end-to-end by `stack-smoke.yml` after merging to `main` (not on `pull_request`).
