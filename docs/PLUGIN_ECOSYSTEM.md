# Common Framework & Dynamic ZIP Plugin Ecosystem

This guide documents how to extend every SERVANT server template (`node`, `node-fastify`, `python`, `python-fastapi`, `go`, `go-fiber`, `php`, `php-frankenphp`, and `php-fpm-nginx`) with a **common micro-framework** supporting **admin-uploaded `.zip` plugins**, **hot activation/deactivation**, and **clean uninstallation**, along with a cross-language comparison of runtime requirements.

---

## 1. Shared Architectural Contract (All 4 Languages)

To keep plugins portable in behavior and management across Node.js, Python, Go, and PHP, every SERVANT server implements the same control plane, archive structure, and routing boundary.

### 1.1 Standardized `.zip` Plugin Package

Every admin-uploaded archive must contain a root `manifest.json` and a runtime-specific entrypoint:

```text
my-plugin-1.0.0.zip
├── manifest.json
└── <entry>            # index.mjs | main.py | plugin.wasm (or main.go / bin) | index.php
```

Example `manifest.json`:

```json
{
  "id": "audit-webhook",
  "name": "Audit Webhook",
  "version": "1.0.0",
  "runtime": "node-26",
  "entry": "index.mjs",
  "routes": [
    { "method": "POST", "path": "/ingest" },
    { "method": "GET", "path": "/status" }
  ],
  "permissions": ["http:outbound", "env:read:WEBHOOK_SECRET"],
  "checksumSha256": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
}
```

### 1.2 Archive Upload Security & Validation Pipeline

Before extracting any `.zip` to disk, the admin upload handler must enforce:

1. **Admin Authorization:** Require `Authorization: Bearer <ADMIN_TOKEN>` (constant-time comparison) or verified admin JWT/session.
2. **Archive Limits (Zip-Bomb Guard):** Reject uploads larger than `MAX_PLUGIN_ZIP_BYTES` (e.g., 5 MB) and abort extraction if total uncompressed bytes exceed `MAX_PLUGIN_UNCOMPRESSED_BYTES` (e.g., 25 MB) or file count exceeds 200 entries.
3. **Path Traversal Guard (Zip Slip):** Normalize every entry path and reject any path containing `..`, leading `/`, Windows drive letters, or symbolic links (`external_attr` / mode checks).
4. **Manifest & Runtime Verification:** Validate `id` against `^[a-z0-9][a-z0-9-]{1,48}$`, verify `manifest.runtime` matches the host server runtime, and confirm `entry` exists inside the archive.
5. **Atomic Staging:** Extract to a temporary staging directory, validate files/checksum, then atomically rename into `/app/data/plugins/<id>/<version>/`.

### 1.3 Unified Admin & Dispatch HTTP Contract

Each SERVANT server exposes the same control-plane endpoints alongside `/` and `/health`:

| Endpoint | Method | Behavior |
| :--- | :--- | :--- |
| `/admin/plugins` | `GET` | Lists installed plugins (`id`, `version`, `status`: `active` \| `inactive`, `routes`, `activatedAt`). |
| `/admin/plugins/upload` | `POST` | Accepts `multipart/form-data` or raw `application/zip`, validates & extracts to `/app/data/plugins/<id>/`, registers as `inactive`. |
| `/admin/plugins/:id/activate` | `POST` | Loads entrypoint into the runtime registry, mounts routes under `/p/:id/*`, persists `active` in `registry.json`. |
| `/admin/plugins/:id/deactivate` | `POST` | Unmounts `/p/:id/*` from the active dispatch table, invokes `teardown()` / closes runtime handle, persists `inactive`. |
| `/admin/plugins/:id` | `DELETE` | Deactivates first if active, removes `/app/data/plugins/<id>` from disk, and deletes the entry from `registry.json`. |
| `/p/:pluginId/*` | `ALL` | **Single dynamic catch-all dispatcher** that routes requests to active plugins in memory without mutating framework static route trees. |

> **Why a catch-all `/p/:pluginId/*` dispatcher?** Production frameworks like **Fastify 5**, **FastAPI/Starlette**, and **Go Fiber v2** compile or optimize radix/static route trees at startup (`listen()`). Mutating root routers dynamically after boot causes errors, unsupported hot-removals, or route-tree memory leaks. Mounting **one** prefix dispatcher that reads an in-memory map (`RwLock` / `sync.RWMutex` / `Map`) keeps activation, deactivation, and uninstall atomic and framework-safe.

### 1.4 Container & Persistence Updates for SERVANT `templates/*`

Currently, all 9 SERVANT Dockerfiles run as unprivileged non-root users (`USER node` or `USER servant`) with no persistent volumes. Supporting dynamic plugins requires:

1. **Writable Plugin Volume Directory:** Create `/app/data/plugins` in each `Dockerfile` with `chown` for the runtime user (`node` or `servant`) and persist state via `/app/data/registry.json` (or SQLite).
2. **Coolify / Compose Volume Mount:** Mount `- servant_data:/app/data` in `docker-compose.yml` so uploaded and activated plugins survive container restarts and rolling redeploys.
3. **Sidecar Volume Sharing (`php-fpm-nginx`):** Mount `servant_data:/app/data` on **both** `php-fpm` and `nginx` (read-only on Nginx if serving static plugin assets).
4. **Boot-Time Hydration:** On server startup, read `/app/data/registry.json` and auto-activate every plugin whose persisted status is `active`.

---

## 2. Per-Language Implementation Blueprints

### 2.1 Node.js 26 LTS (`templates/node` & `templates/node-fastify`)

* **Zip Parsing:** Node.js `node:zlib` handles raw deflate/gzip streams, **not** `.zip` central directories. Add a minimal dependency (`fflate` or `adm-zip`) or invoke Alpine's built-in `busybox unzip` via `node:child_process`.
* **Dynamic Loading:** Use ESM dynamic `import(\`${entryUrl}?v=${Date.now()}\`)` expecting a module exporting `{ register(ctx), teardown() }`.
* **Deactivation & Unload Caveat:** V8 **never garbage-collects ESM modules** from its internal module graph. Logical deactivation (removing from the router `Map` and calling `teardown()`) is instant, but repeated uploads of updated code leak V8 heap memory over time.
* **Production Isolation Pattern:** Run each plugin inside a `node:worker_threads` `Worker` (communicating via `MessagePort` request/response serialization) and call `await worker.terminate()` on `deactivate` or `DELETE` for **100% memory reclamation** and crash isolation.
* **Fastify vs. `node:http`:** Both mount `app.all('/p/:pluginId/*', dispatch)` (Fastify) or check `url.startsWith('/p/')` (`node:http`). Avoid `fastify.register()` post-`listen()` because Fastify's `avvio` boot sequence locks plugin encapsulation after server start.

### 2.2 Python 3.15 (`templates/python` & `templates/python-fastapi`)

* **Zip Parsing:** Built-in `zipfile.ZipFile` in Python's standard library (`0` extra dependencies).
* **Dynamic Loading:** Use `importlib.util.spec_from_file_location(mod_name, entry_path)` and `importlib.util.module_from_spec(spec)` to load a `Plugin` class or `handle(req)` / `teardown()` functions.
* **Deactivation & Unload:** Delete the module from `sys.modules`, drop dispatcher references, and call `importlib.invalidate_caches()` + `gc.collect()`. Note that Python objects referenced by background threads or global closures will persist unless `teardown()` stops them; use `multiprocessing` subprocesses for strict isolation.
* **Stdlib vs. FastAPI + Uvicorn Multi-Worker Caveat:**
  * `templates/python` (`ThreadingHTTPServer`) runs in 1 process, so an in-memory `dict` + `threading.RLock` stays consistent.
  * `templates/python-fastapi` launches `uvicorn --workers 2`. Because each worker is a separate OS process, an upload hitting Worker 1 will **not** automatically update Worker 2's in-memory dict. Workers must either share state via `/app/data/registry.json` (checked via file `mtime` / `inotify`) or SQLite + periodic sync, or run `--workers 1` when using in-process dynamic plugins.

### 2.3 Go 1.27 (`templates/go` & `templates/go-fiber`)

* **Critical Language Constraint:** Go templates compile with `CGO_ENABLED=0` into static binaries (`alpine:3.25`). Go cannot `eval` arbitrary `.go` source files natively, and Go's standard library `plugin` package (`.so` shared objects) is **unsuitable** for dynamic plugin management:
  * Stdlib `plugin` requires `CGO_ENABLED=1` (breaks static Alpine builds and musl portability).
  * Host and `.so` plugin must be compiled with the exact same Go toolchain version, build flags, and shared package versions.
  * **Go never calls `dlclose()`** — loaded `.so` plugins cannot be unloaded or upgraded without restarting the server process.
* **Three Viable Go Architectures (all preserve `CGO_ENABLED=0`):**
  1. **WebAssembly via `tetratelabs/wazero` *(Recommended)*:** Plugins ship `plugin.wasm` (compiled from Go/TinyGo, Rust, or TypeScript) inside the `.zip`. Pure Go, zero CGO, true sandboxed memory/CPU limits, and **complete memory unload** by calling `mod.Close(ctx)`.
  2. **Embedded Go Interpreter via `traefik/yaegi`:** Plugins ship raw `.go` source code inside the `.zip`. Zero CGO and supports unloading by discarding the `interp.Interpreter` instance, though reflection/generics edge cases and slower execution apply.
  3. **Subprocess RPC (`hashicorp/go-plugin` or HTTP/JSON-RPC over Unix socket):** Plugins ship a Linux musl binary (or script); host spawns/kills the child OS process cleanly on activate/deactivate.
* **Container Note:** Keep `alpine:3.25` (not `scratch`) so writable `/app/data` permissions, TLS CA certs, and optional subprocess helpers work cleanly.

### 2.4 PHP 8.6 (`templates/php`, `templates/php-frankenphp`, `templates/php-fpm-nginx`)

* **Zip Parsing:** Install PHP's `zip` extension (`install-php-extensions zip` in `php-frankenphp`; `apk add libzip-dev && docker-php-ext-install zip` in `php` / `php-fpm-nginx`) and use built-in `ZipArchive`.
* **Stateless SAPIs (`templates/php` CLI & `templates/php-fpm-nginx`):**
  * Each HTTP request executes in an isolated, short-lived PHP execution lifecycle.
  * Reading `registry.json` and `require`-ing the active plugin's entrypoint closure per request means **activate, deactivate, and uninstall take effect on the very next request with zero memory leaks**.
  * Call `opcache_invalidate($entryPath, true)` (if OPcache is enabled in PHP-FPM) upon upload, upgrade, or uninstall so stale bytecode is never served.
* **Worker Mode (`templates/php-frankenphp`):**
  * FrankenPHP runs `frankenphp_handle_request()` inside persistent ZTS worker threads (`num_threads 2`).
  * A `require`'d file declaring named functions or classes **cannot be unloaded** and will trigger `Fatal error: Cannot redeclare class` on plugin upgrade.
  * **Required Worker Pattern:** Plugins must return an **anonymous closure** (`return static function (array $request): array { ... };`) with zero global class/function declarations, **or** trigger a graceful worker exit when `registry.json` version increments so FrankenPHP respawns clean workers automatically.

---

## 3. Language Ecosystem Comparison Matrix

| Requirement / Dimension | Node.js 26 (`node` / `fastify`) | Python 3.15 (`stdlib` / `fastapi`) | Go 1.27 (`net/http` / `fiber`) | PHP 8.6 (`cli` / `fpm` / `frankenphp`) |
| :--- | :--- | :--- | :--- | :--- |
| **Native `.zip` in Stdlib** | **No** (`node:zlib` lacks ZIP container parser; use `fflate`/`adm-zip` or `unzip`) | **Yes** (`zipfile` in stdlib) | **Yes** (`archive/zip` in stdlib) | **Extension** (`ZipArchive` via `ext-zip`) |
| **Plugin Code Format** | `.mjs` ESM module | `.py` module/package | `.wasm` (`wazero`), `.go` (`yaegi`), or static binary | `.php` script returning closure |
| **Dynamic Load Mechanism** | `import()` or `node:worker_threads` | `importlib.util.spec_from_file_location` | `wazero.Instantiate` / `yaegi.Eval` / `exec.Cmd` | `require` closure per request/boot |
| **True Memory Unload** | **Partial** (ESM cache leaks) / **Full** with `Worker.terminate()` | **Partial** (`sys.modules.pop` + `gc.collect`) / **Full** with subprocess | **Full** (`wazero` module `.Close()` or kill child process; `.so` cannot unload) | **Full** in CLI & PHP-FPM; **Worker restart / closure-only** in FrankenPHP |
| **Crash & Fault Isolation** | Low in-process; **High** in `Worker` | Low in-process; **High** in subprocess | **Very High** with `wazero` WASM (linear memory + fuel limits) | **High** in PHP-FPM (per-request worker); Low in shared FrankenPHP thread |
| **Multi-Worker State Sync** | Single process (in-memory `Map`) | Needs file `mtime`/SQLite sync when `uvicorn --workers > 1` | Single binary process (`sync.RWMutex` + JSON) | Must read shared `registry.json`/SQLite across FPM pool or FrankenPHP threads |
| **Image Size & RAM Delta** | +1–3 MB deps; +12–20 MB RSS per active `Worker` | +0 MB deps (`zipfile` stdlib); +15–25 MB RSS if subprocess | **+8–15 MB** binary size (`wazero`/`yaegi`); preserves `CGO_ENABLED=0` | +2 MB (`libzip`); negligible RSS overhead |
| **Framework Router Compatibility** | Mount single `/p/:id/*` catch-all in Fastify 5 (`avvio` freezes post-boot routes) | Mount single `/p/{id}/{path:path}` catch-all in FastAPI | Mount single `/p/:id/*` catch-all in Fiber v2 (`fasthttp` static tree) | Front-controller `index.php` handles `/p/*` naturally |
| **Recommended Pattern** | `fflate` + `node:worker_threads` | `zipfile` + `importlib` (1 worker) or subprocess | `archive/zip` + `wazero` (WASM) | `ZipArchive` + closure return + `opcache_invalidate` |

---

## 4. Architecture Selection Summary

* **Fastest Zero-Dependency Implementation:** **Python 3.15 (`templates/python`)** and **PHP-FPM + Nginx (`templates/php-fpm-nginx`)** require almost no architectural changes—Python includes `zipfile` + `importlib` in stdlib, while PHP-FPM gives clean per-request isolation and immediate unload.
* **Best Security & True Unload Semantics:** **Go + `wazero` (WASM)** provides strict memory sandboxing, deterministic unload (`Close()`), zero CGO, and sub-millisecond dispatch, making it the strongest choice when plugins come from untrusted or multi-tenant admins.
* **Best JavaScript/TypeScript Ecosystem Fit:** **Node.js 26 (`Fastify 5`) + `node:worker_threads`** avoids V8 ESM cache leaks and protects the main event loop from blocking plugin code.
