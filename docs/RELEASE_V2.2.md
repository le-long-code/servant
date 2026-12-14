# SERVANT V2.2 Final Release Checklist & V2.3 Backlog

**Release Scope:** Cross-Runtime Dynamic ZIP Plugin Ecosystem (`v2.2.0`–`v2.2.2`), Coolify `/app/data` Persistence & `ADMIN_TOKEN` Hardening, and Verification Audit across all 9 SERVANT server templates.

---

## 1. V2.2 Release Highlights

- **Unified Dynamic ZIP Plugin Runtime (All 9 Templates):** `manifest.json` v1 validation (`docs/plugin-contract/manifest.schema.json`), atomic `/app/data/registry.json` persistence (`docs/plugin-contract/registry.schema.json`), `/admin/plugins/*` control plane, `/p/:pluginId/*` catch-all dispatcher (`docs/plugin-contract/openapi.json`), and boot-time hydration.
- **Language-Matched Isolation:**
  - **Node.js 26 (`node`, `node-fastify`):** `fflate` extraction + `node:worker_threads` (`worker.terminate()` memory reclamation, `maxOldGenerationSizeMb` bounds, filtered `env:read:*`).
  - **Python 3.15 (`python`, `python-fastapi`):** Stdlib `zipfile` + `importlib.util` with `sys.modules` / `gc.collect()` cleanup and file-locked `registry.json` `mtime` sync for multi-worker Uvicorn (`--workers 2`).
  - **Go 1.27 (`go`, `go-fiber`):** `archive/zip` + `tetratelabs/wazero` WASM isolation preserving `CGO_ENABLED=0` static Alpine binaries and deterministic `mod.Close(ctx)` unload.
  - **PHP 8.6 (`php`, `php-frankenphp`, `php-fpm-nginx`):** `ext-zip` (`ZipArchive`), closure-returning entrypoints (`Cannot redeclare` safety), `opcache_invalidate()`, FrankenPHP worker exit on registry revision bump, and shared `rw`/`ro` FPM+Nginx volumes.
- **Coolify Persistence & Fail-Closed Hardening:**
  - All 9 standalone `templates/*/docker-compose.yml` stacks and both root multi-runtime Compose stacks (`docker-compose.coolify.yml`, `docker-compose.production.coolify.yml`) mount named `/app/data` volumes and pass `ADMIN_TOKEN=${ADMIN_TOKEN:-}`.
  - `docker-compose.production.coolify.yml` configures a `php-fpm` network alias on `servant-php-fpm` so `nginx.conf` (`fastcgi_pass php-fpm:9000;`) resolves cleanly and updates Go memory caps (`64M` stdlib, `96M` Fiber) for `wazero` WASM headroom.

---

## 2. 9-Template Verification Matrix

> **Environment Note:** In this review environment, `node` and `python3` were installed locally while Docker Engine, `uvicorn`, `go`, and `php` were absent. Host-mode smoke checks and Node/Python unit suites were executed live; Docker-only targets were audited statically and remain gated for final local/CI Docker Engine sign-off.

| Variant | Static Audit | Unit Suite | `test-plugins.sh` Host Smoke | Final Docker Gate (`MODE=docker`) |
| :--- | :--- | :--- | :--- | :--- |
| `node` | Verified (`node:http`, `fflate`, `worker_threads`, `USER node`) | **PASS** (5/5 `node --test`) | **PASS** (12/12 assertions) | `[ ]` Run `MODE=docker ./scripts/test-plugins.sh node` |
| `node-fastify` | Verified (`Fastify 5`, `fflate`, `worker_threads`, `USER node`) | **PASS** (5/5 `node --test`) | **PASS** (12/12 assertions) | `[ ]` Run `MODE=docker ./scripts/test-plugins.sh node-fastify` |
| `python` | Verified (`ThreadingHTTPServer`, stdlib `zipfile`, `USER servant`) | **PASS** (6/6 `unittest`) | **PASS** (12/12 assertions) | `[ ]` Run `MODE=docker ./scripts/test-plugins.sh python` |
| `python-fastapi` | Verified (`FastAPI`, Uvicorn `--workers 2`, `mtime` sync, `USER servant`) | **PASS** (2/3 `unittest`, 1 skipped: `httpx` absent locally) | Skipped (`uvicorn` absent) | `[ ]` Run `MODE=docker ./scripts/test-plugins.sh python-fastapi` |
| `go` | Verified (`net/http`, `wazero v1.9.0`, `CGO_ENABLED=0`, `64M` cap) | Audited (`plugin_manager_test.go`) | Skipped (`go` absent) | `[ ]` Run `MODE=docker ./scripts/test-plugins.sh go` |
| `go-fiber` | Verified (`Fiber v2`, `wazero v1.9.0`, `CGO_ENABLED=0`, `96M` cap) | Audited (`plugin_manager_test.go`) | Skipped (`go` absent) | `[ ]` Run `MODE=docker ./scripts/test-plugins.sh go-fiber` |
| `php` | Verified (`php -S`, `ext-zip`, closure ABI, `USER servant`) | Audited (`plugin_manager_test.php`) | Skipped (`php` absent) | `[ ]` Run `MODE=docker ./scripts/test-plugins.sh php` |
| `php-frankenphp` | Verified (`Caddyfile` blocks `/data`, ZTS worker reload on rev bump) | Audited (`plugin_manager_test.php`) | Skipped (Docker-only) | `[ ]` Run `MODE=docker ./scripts/test-plugins.sh php-frankenphp` |
| `php-fpm-nginx` | Verified (`php-fpm` rw / `nginx` `:ro` `/app/data`, `opcache_invalidate`) | Audited (`plugin_manager_test.php`) | Skipped (Docker-only) | `[ ]` Run `MODE=docker ./scripts/test-plugins.sh php-fpm-nginx` |

### Pre-Tag Local Docker Sign-Off Command

Run the command below on a machine with Docker Engine before tagging `v2.2.2`:

```bash
VARIANT=all MODE=docker ./scripts/test-plugins.sh
```

---

## 3. Coolify `/app/data` Persistence & `ADMIN_TOKEN` Hardening Checklist

- [x] **Per-Template Persistence:** All 9 `templates/<variant>/docker-compose.yml` files mount `servant_data:/app/data` (with `php-fpm-nginx` mounting `rw` on `php-fpm` and `:ro` on `servant-php-fpm-nginx`).
- [x] **Root Multi-Runtime Isolation:** `docker-compose.coolify.yml` and `docker-compose.production.coolify.yml` mount distinct named volumes per service (`servant_<variant>_data:/app/data`) so co-located Node, Python, Go, and PHP runtimes never clobber a shared `registry.json`.
- [x] **Unprivileged Container Ownership:** All 9 Dockerfiles create `/app/data/plugins` owned by the runtime UID (`node`, `servant`, or `www-data`) so named volume initialization preserves write permissions.
- [x] **FastCGI Service Alias Fix:** `docker-compose.production.coolify.yml` defines a `php-fpm` network alias on `servant-php-fpm` matching `templates/php-fpm-nginx/nginx.conf` (`fastcgi_pass php-fpm:9000;`).
- [x] **Fail-Closed `ADMIN_TOKEN` Contract:** Every template verifies `Authorization: Bearer <ADMIN_TOKEN>` via constant-time comparison (`crypto.timingSafeEqual`, `hmac.compare_digest`, `subtle.ConstantTimeCompare`, `hash_equals`), returning HTTP `503` (`ADMIN_TOKEN_UNCONFIGURED`) when unset/empty and HTTP `401` (`UNAUTHORIZED`) on invalid tokens.
- [x] **Credential & Archive Guards:** All 4 language managers strip `authorization`, `cookie`, `proxy-authorization`, `x-admin-token`, and `x-forwarded-authorization` prior to plugin dispatch, enforce 5 MiB zip / 25 MiB uncompressed / 200 entries / 100x compression ratio caps, and block symlinks, Zip Slip traversals, and SHA-256 mismatches.
- [x] **Studio & Next.js Build Health:** `npm run lint` and `npm run build` verified cleanly after documentation and Compose updates.
- [ ] **Operator Coolify Secret Step:** Set a high-entropy `ADMIN_TOKEN` (`openssl rand -hex 32`) in Coolify's **Environment Variables** UI before uploading plugins in production.

---

## 4. Security Audit & DX Backlog for V2.3 (Sprint 7)

### Priority Security Audit Items (V2.3)

1. **Runtime Sandboxing Parity for Python & PHP:**
   - *Gap:* Node (`worker_threads`) and Go (`wazero`) isolate plugin heap/env/imports, whereas Python (`importlib.util`) and PHP (`require`) execute in-process with host memory, `os.environ`/`getenv()`, and full filesystem/network access.
   - *V2.3 Action:* Add optional `multiprocessing` / subprocess worker isolation for Python and sandboxed worker/process boundaries (plus `open_basedir` / disabled dangerous functions profile) for PHP.
2. **Deterministic CPU / Infinite-Loop Metering:**
   - *Gap:* Go `wazero` bounds linear memory and request context deadlines, but tight synchronous WASM loops without host calls need instruction/fuel metering (`WithCoreFeatures` / interrupt checks); Node `worker_threads` request timeouts reject the caller promise without terminating a synchronously spinning worker thread (`while (true) {}`).
   - *V2.3 Action:* Enable periodic context/epoch interruption in `wazero` and terminate + respawn timed-out Node worker isolates automatically.
3. **`ADMIN_TOKEN` Entropy, Rate Limiting & Admin Audit Log:**
   - *Gap:* Any non-empty string currently satisfies `ADMIN_TOKEN`, failed auth attempts are not rate-limited per IP, and admin lifecycle mutations are not appended to an immutable audit log.
   - *V2.3 Action:* Enforce minimum token length/entropy (or warn + reject weak defaults), add sliding-window auth rate limiting (`429`), support dual-token zero-downtime rotation, and emit structured JSON audit events.
4. **Publisher Signatures & Runtime Permission Enforcement:**
   - *Gap:* `checksumSha256` verifies integrity against the archive's own `manifest.json` (self-attested) rather than publisher authenticity; `http:outbound` and `storage:plugin-rw` are schema-validated and provision storage dirs, but outbound network access is not blocked for plugins omitting `http:outbound`.
   - *V2.3 Action:* Add optional Ed25519 signature verification (`signature` + `ADMIN_PLUGIN_PUBLIC_KEYS`) and enforce declared capability grants at the isolate boundary.
5. **Non-Root Sidecar Hardening & Edge `/admin/*` Controls:**
   - *Gap:* `templates/php-fpm-nginx` Nginx/FPM master processes start as root (FPM drops workers to `www-data`), and `nginx.conf` / `Caddyfile` do not rate-limit or IP-restrict `/admin/plugins/*` at the proxy edge.
   - *V2.3 Action:* Harden Nginx unprivileged listen (`nginxinc/nginx-unprivileged` or non-root worker config) and document Coolify Traefik/Caddy IP-allowlist labels for `/admin/plugins/*`.

### Developer Experience (DX) Backlog Items (V2.3)

1. **Automated 9-Template Docker CI Matrix:** Add a GitHub Actions workflow running `VARIANT=all MODE=docker ./scripts/test-plugins.sh`, `go test ./...`, `php plugin_manager_test.php`, `pytest`, and `node --test` on every pull request.
2. **Committed Lockfiles for Reproducible Container Builds:** Commit `go.sum` in `templates/go` and `templates/go-fiber` (removing network-dependent `go mod tidy` during `docker build`) and add hash-pinned requirements in `templates/python-fastapi`.
3. **Plugin Authoring CLI (`servant-plugin`):** Add a lightweight `scripts/pack-plugin.mjs` helper to scaffold `manifest.json`, compute `checksumSha256`, validate against `docs/plugin-contract/manifest.schema.json`, and emit ready-to-upload `.zip` bundles.
4. **SERVANT Studio Catalog & Compose Generator Sync (`lib/servant-catalog.ts`):** Update the UI template snippets and `generateCoolifyCompose` helper in `lib/servant-catalog.ts` to mirror V2.2 plugin-enabled code, Go `64M`/`96M` WASM caps, and the `php-fpm` network alias.
