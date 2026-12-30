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

Pull requests automatically run `.github/workflows/ci.yml` (Studio, `agent-hub`, and all 4 `pg-manager` suites) and path-filtered `.github/workflows/servers-smoke.yml` (parallel Docker smoke matrix for affected variants). Full-stack Compose verification runs on `main` and nightly via `stack-smoke.yml`. See [`docs/GITHUB_ACTIONS_TESTING_PLAN.md`](./docs/GITHUB_ACTIONS_TESTING_PLAN.md) for full details.
