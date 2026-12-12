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
npm run lint
npm run build
npx --yes tsx --test lib/servant-catalog.test.ts
```
