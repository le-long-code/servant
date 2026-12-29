# V3.0 Language & Architecture Guide: Companion vs. Embedded vs. Plugins

One of **SERVANT**'s core goals is giving engineering teams **concrete, evidence-based criteria** to choose a **language** and an **architecture**—not just for a stateless JSON hello-world, but for real agent-native capabilities:

- **Persistent Memory** (SQLite + FTS5 full-text search, optional PostgreSQL)
- **Hybrid Virtual File System (VFS) + Multimedia Store** (SHA-256 content-addressed blobs, quotas, versioning, signed HTTP `Range` streaming)
- **ZIP Archives as VFS** (read-only `/packs/<packId>/...` mounts without extraction, atomic snapshot export/import)
- **Durable Task Scheduler & Outbound Webhooks** (`idempotency_key`, leases, exponential backoff, `dead_letter`, HMAC signing)
- **Agent-Native Project Management CMS** (projects, optimistic-locked tasks with agent leasing, approvals, audit log, `workspace/brief`)

This guide documents **why** V3.0 was first built as a standalone companion container (`templates/agent-hub`), **whether V3.0 features should be shipped as `.zip` plugins**, **what changes if you implement V3.0 inside each language**, and **how much code each language requires**.

---

## 1. Three Architectural Options Compared

| Dimension | Option A: Companion Container (`templates/agent-hub`) *(Built)* | Option B: Embedded Inside Each of the 9 Base Servers | Option C: Shipped as V2.2 `.zip` Plugins |
| :--- | :--- | :--- | :--- |
| **Containers to deploy** | 2 (`servant-<lang>` + `servant-agent-hub`) | 1 (`servant-<lang>`) | 1 (`servant-<lang>`) |
| **MCP endpoints** | 2 (`/mcp` for `2.5.0` plugins, `:3100/mcp` for `3.0.0` hub) — or 1 domain via reverse proxy | 1 (`/mcp`) | 1 (`/mcp`, auto-exposed as `plugin_<id>_<route>`) |
| **Shared state across runtimes** | **Yes** — Go, Python, PHP, and Node share one memory/VFS/CMS | **No** — each container owns its own siloed DB/files | **No** — per-container state unless plugin calls external DB |
| **Base server footprint** | Unchanged (`64M` Go/PHP, `CGO_ENABLED=0` intact) | Increases significantly (`+15–50 MB` image, higher RAM) | Host stays lean; plugin carries logic/memory |
| **Maintenance multiplier** | **1×** (one tested codebase) | **9×** (port every patch across 4 languages / 9 variants) | **4×** (one plugin per language family) |
| **Streaming media / HTTP `Range`** | **Native** (direct file streams, `206 Partial Content`) | **Native** (with per-language stream plumbing) | **Limited** (buffered request/response envelopes in current contract) |
| **Background scheduler** | **Native** (single persistent process + timer loop) | Easy in Node/Go/Python-1w; **tricky** in PHP CLI/FPM & multi-worker Uvicorn | **Blocked** (request-driven; stopped on `deactivate`) |
| **Security audit surface** | **1** hardened ZIP/VFS/SQLite/auth boundary | **9** boundaries to audit identically | Relies on host sandbox limits (`5 MiB` upload guard) |
| **Best for** | Multi-runtime stacks, Coolify VPS, fast safe iteration | Single-language teams needing 1 binary/container | Domain workflows, custom tools, per-tenant logic |

> **Single-URL Tip for Option A**: If you want clients to configure **one domain**, keep the two containers and put Caddy/Nginx/Traefik in front mapping `/mcp` → `servant-<lang>:3000/mcp` and `/hub/mcp` → `servant-agent-hub:3100/mcp`.

---

## 2. Should V3.0 Features Be Shipped as V2.2 `.zip` Plugins?

Short answer: **Some of V3.0 fits plugins beautifully, and some of it fights the plugin sandbox.**

SERVANT's plugin system (`docs/PLUGIN_ECOSYSTEM.md`, `docs/plugin-contract/manifest.schema.json`) was built to extend a lean server with **hot-swappable, sandboxed HTTP/MCP tools**—not to turn a short-lived worker or WASM isolate into a streaming media server and cron daemon.

### 2.1 Fit Assessment by V3.0 Feature

| V3.0 Feature | As a V2.2 Plugin? | Why (Grounded in Current SERVANT Contract) |
| :--- | :--- | :--- |
| **Agent-Native CMS** (projects, tasks, comments, approvals) | **Good fit** | Pure JSON CRUD + validation; maps cleanly to `/p/cms/*` and `plugin_cms_*` MCP tools. |
| **Persistent Memory** (key/value, notes, search) | **Partial fit** | CRUD fits easily, *if* the host provides safe SQLite/Postgres access; raw WASM (`wazero`) has no built-in SQLite driver. |
| **Small Text VFS** (markdown briefs, configs, JSON) | **Good fit** | Small payloads fit buffered request/response handlers when `storage:plugin-rw` is granted. |
| **Large Multimedia VFS + HTTP `Range` (`206`)** | **Poor fit** | Current plugins run through buffered envelopes (`MessagePort` in Node workers, JSON envelopes in Go `wazero` WASM). Buffering a 50 MiB MP4 spikes RAM and breaks byte-range seeking. |
| **Read-Only ZIP Pack Mounts & Snapshots** | **Poor fit** | Plugin upload guards enforce `MAX_PLUGIN_ZIP_BYTES = 5 MiB` and `MAX_PLUGIN_ENTRY_COUNT = 200` to protect code uploads—too tight for media/doc packs. |
| **Durable Leased Task Scheduler** | **Not viable today** | Plugins are request-driven, unloaded on `deactivate`, have no timer loop in PHP CLI/FPM, and duplicate across `uvicorn --workers 2`. |
| **Signed Direct Download URLs (`/vfs/download/:hash`)** | **Not viable today** | Plugins are isolated under `/p/:pluginId/*`, and MCP strips `authorization`/`cookie`/`x-admin-token` before dispatch. |
| **MCP Resources (`servant://workspace/{id}/brief`)** | **Needs contract v2** | Current `manifest.json` auto-exposes HTTP `routes` as MCP **tools**, not MCP **resources**. |

### 2.2 What It Would Take to Offer "V3-Lite as a Plugin"

If SERVANT evolves the plugin contract to **v2** in a future release, adding just **three host capabilities** would make plugins dramatically more powerful while keeping the core tiny:

1. **Host-Provided Storage Binding** — Pass a scoped SQLite/Postgres query handle and blob-store API to plugins (no bundled SQLite engines inside every plugin ZIP).
2. **Optional `resources` Field in `manifest.json`** — Let plugins declare MCP resource templates (e.g., `servant://workspace/{workspace}/brief`) alongside HTTP `routes`.
3. **Streaming Pass-Through Mode** — Allow selected `GET` routes to return a file descriptor / stream reference so the host serves HTTP `Range` (`206`) with zero buffering.

Even with those three upgrades, **the scheduler, auth/signing layer, and hardened ZIP ingest engine belong in the host or companion service**, while **domain workflows** (CMS rules, custom approval policies, memory summarizers, webhook formatters) make **excellent plugins**.

---

## 3. Implications of Building V3.0 Directly in Each Language

All V3.0 storage/protocol rules remain the same across languages:
- SQLite uses `PRAGMA journal_mode = DELETE; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;` (for shared/networked volume restart safety, per PapiHost Hub standard) + **FTS5**.
- ZIP archives use `STORE` (method `0`) for already-compressed media and `DEFLATE` (method `8`) for text/JSON, with strict Zip Slip, symlink, encryption, duplicate/case-collision, and >100× bomb rejection.
- Download URLs verify HMAC-SHA256 in constant time, send `X-Content-Type-Options: nosniff` + `Content-Disposition: attachment`, and support HTTP `Range` (`206` / `416`).

Here is what each language actually entails when implementing V3.0 natively:

| Capability / Risk | **Node.js 22+/26** (`node` / `fastify`) | **Python 3.15** (`stdlib` / `fastapi`) | **Go 1.27** (`net/http` / `fiber`) | **PHP 8.6** (`cli` / `frankenphp` / `fpm-nginx`) |
| :--- | :--- | :--- | :--- | :--- |
| **SQLite + FTS5 in Stdlib?** | **Yes** (`node:sqlite` `DatabaseSync` built into Node 22+; zero deps) — currently prints `ExperimentalWarning` | **Yes** (`sqlite3` in stdlib, mature & stable; FTS5 enabled on Debian slim) | **No** — stdlib `database/sql` has no driver. Either `mattn/go-sqlite3` (**breaks `CGO_ENABLED=0`**) or pure-Go `modernc.org/sqlite` (slower compile, larger binary, C-transpiled Go) | **Yes** (`PDO_SQLITE` / `SQLite3` extension bundled in most Alpine/Debian builds; verify FTS5 build flag) |
| **PostgreSQL Scale Path** | Add `pg` (JS) | Add `psycopg` v3 (Python) | Add `pgx` (pure Go, fast, keeps `CGO_ENABLED=0`) | `pdo_pgsql` extension |
| **Native `.zip` Random-Access** | **No** — `node:zlib` only gives raw deflate, so you write ~500 LOC central-directory parser (`zip-vfs.mjs`) or add `fflate` | **Yes** — `zipfile.ZipFile` handles central directory & single-entry reads natively in stdlib | **Yes** — `archive/zip` handles `OpenReader()` central directory & streaming single-entry reads in stdlib | **Extension** (`ext-zip` `ZipArchive`, already installed in SERVANT Dockerfiles) |
| **HTTP `Range` (`206`) Streaming** | Easy (`fs.createReadStream(p, { start, end })`) | Stdlib requires manual chunk loop; FastAPI has `FileResponse` / `StreamingResponse` | **Best-in-class** (`http.ServeContent` implements `Range`, `If-Modified-Since`, `ETag`, `HEAD`, `416` in ~1 line!) | Manual headers + `fseek`/`fread` loop (or Nginx `X-Accel-Redirect` in `php-fpm-nginx`) |
| **Background Leased Scheduler** | Easy (`setInterval` in single process; graceful `clearInterval`) | Easy in `python` stdlib (daemon thread); **hazard in FastAPI `--workers 2`** (2 schedulers fight unless lease SQL is atomic or run as separate worker) | **Best-in-class** (goroutine + `time.Ticker` + `context.Context` cancel; tiny RAM) | **Hardest**: CLI & FPM have **no persistent loop** (need external cron/supervisord hitting `scheduler_tick`); FrankenPHP needs a dedicated worker/sidecar |
| **Concurrency & SQLite Locking** | Single-threaded JS event loop makes in-process writes serialized & dead-simple | GIL + `threading.RLock` in 1 worker; **multi-process lock contention** with `--workers 2` | `sync.Mutex` / `SetMaxOpenConns(1)` recommended for SQLite writes to avoid `SQLITE_BUSY` | **Highest contention risk**: multiple FPM/FrankenPHP processes hit the same SQLite file (`busy_timeout=5000` is mandatory!) |
| **Memory & Image Impact (V3.0)** | ~130–256 MB cap; **0 extra npm deps** (`templates/agent-hub`) | ~128–256 MB cap; **0 extra pip deps** on stdlib | ~64–128 MB cap; **+15–25 MB** binary with `modernc.org/sqlite` (or loses static Alpine with CGO) | ~64–128 MB cap; minimal image delta; watch PHP `memory_limit` on base64 ZIP uploads |
| **Biggest Gotcha** | `node:sqlite` is still marked experimental; custom ZIP parser required for zero-dep | `uvicorn --workers 2` duplicates scheduler timers & requires atomic DB claims | Choosing between `CGO_ENABLED=0` (`modernc.org/sqlite`) vs C SQLite speed | No built-in background timer in CLI/FPM; `upload_max_filesize`/`memory_limit` tuning for media/ZIPs |

---

## 4. Code Size & Side-by-Side Implementation Comparison

### 4.1 Measured Code Sizes in This Repository

Actual line counts (`wc -l`) from the files already in this repo:

| File | Scope | Lines of Code | Runtime Dependencies |
| :--- | :--- | ---: | :--- |
| `templates/python/mcp_server.py` | MCP `2.5.0` base server | **1,121** | 0 (stdlib) |
| `templates/node/mcp-server.mjs` | MCP `2.5.0` base server | **1,179** | 0 (`node:crypto`) |
| `templates/php/mcp_server.php` | MCP `2.5.0` base server | **1,388** | 0 (stdlib) |
| `templates/go/mcp_server.go` | MCP `2.5.0` base server | **1,456** | 0 (stdlib) |
| `templates/agent-hub/zip-vfs.mjs` | V3.0 Hardened ZIP VFS (reader + writer + security guards) | **499** | 0 (`node:zlib`) |
| `templates/agent-hub/vfs-store.mjs` | V3.0 Hybrid VFS, dedup, quotas, mounts, export/import, signer | **642** | 0 (`node:fs`, `node:crypto`) |
| `templates/agent-hub/state-store.mjs` | V3.0 SQLite FTS5 memory, leased scheduler, CMS, approvals, brief | **948** | 0 (`node:sqlite`) |
| `templates/agent-hub/server.mjs` | V3.0 HTTP + `Range` + MCP `3.0.0` (32 tool schemas + auth) | **1,480** | 0 (`node:http`) |
| `templates/agent-hub/agent-hub.test.mjs` | V3.0 unit + security test suite | **571** | 0 (`node:test`) |

*Total implemented V3.0 companion (`templates/agent-hub/`): **3,569 production LOC** + **571 test LOC**, **0 external dependencies**.*

### 4.2 Estimated Full V3.0 Implementation Effort by Language

Anchored to the measured Node.js implementation above and the measured MCP `2.5.0` boilerplate ratios:

| Language | Est. V3.0 Prod LOC | Why Larger or Smaller Than Node.js (`3,569` LOC) | External Deps Needed (Zero-CGO / Minimal) |
| :--- | ---: | :--- | :--- |
| **Python 3.15** | **~2,400 – 2,900** | Stdlib `zipfile` removes ~450 LOC of custom ZIP parsing; `sqlite3` is mature; concise dicts/JSON schemas. | **0** (stdlib only) |
| **Node.js 22+/26** *(Built)* | **3,569** *(measured)* | Custom zero-dep ZIP central-directory parser adds ~499 LOC; verbose JSON Schema objects in `server.mjs`. | **0** (`node:sqlite` + `node:zlib`) |
| **Go 1.27** | **~3,800 – 4,500** | Stdlib `archive/zip` & `http.ServeContent` save ~550 LOC, but typed structs, error returns, and SQL scanning add ~900–1,400 LOC. | **1** (`modernc.org/sqlite` for `CGO_ENABLED=0`, or `mattn/go-sqlite3` with CGO) |
| **PHP 8.6** | **~3,100 – 3,700** | `ZipArchive` saves ~400 LOC; `PDO_SQLITE` built-in; **plus external cron/sidecar config** needed for scheduler ticking in CLI/FPM. | **0–1** (`ext-zip`, `ext-pdo_sqlite`, optional external cron) |

*(Estimates are for full V3.0 feature parity including all 32 tools, security guards, and signed Range downloads, excluding tests.)*

### 4.3 Side-by-Side Code: The 3 Trickiest V3.0 Building Blocks

#### A. Safe SQLite Initialization (`DELETE` Mode + `busy_timeout=5000` + FTS5)

**Node.js 22+ (`node:sqlite` — zero deps):**
```js
import { DatabaseSync } from 'node:sqlite';

const db = new DatabaseSync('/app/data/agent-hub.sqlite');
db.exec(`
  PRAGMA journal_mode = DELETE;
  PRAGMA busy_timeout = 5000;
  PRAGMA foreign_keys = ON;
  CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(mem_id UNINDEXED, title, content);
`);
const hits = db.prepare('SELECT mem_id FROM memories_fts WHERE memories_fts MATCH ? LIMIT 20').all('"sqlite"*');
```

**Python 3.15 (`sqlite3` — zero deps):**
```python
import sqlite3

db = sqlite3.connect('/app/data/agent-hub.sqlite', timeout=5.0)
db.executescript('''
  PRAGMA journal_mode = DELETE;
  PRAGMA busy_timeout = 5000;
  PRAGMA foreign_keys = ON;
  CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(mem_id UNINDEXED, title, content);
''')
hits = db.execute('SELECT mem_id FROM memories_fts WHERE memories_fts MATCH ? LIMIT 20', ('"sqlite"*',)).fetchall()
```

**Go 1.27 (`database/sql` + `modernc.org/sqlite` — keeps `CGO_ENABLED=0`):**
```go
import (
    "database/sql"
    _ "modernc.org/sqlite" // external dependency required (stdlib has no SQLite driver)
)

db, err := sql.Open("sqlite", "file:/app/data/agent-hub.sqlite?_pragma=journal_mode(DELETE)&_pragma=busy_timeout(5000)&_pragma=foreign_keys(ON)")
if err != nil { return err }
db.SetMaxOpenConns(1) // avoid concurrent writer SQLITE_BUSY
rows, err := db.Query("SELECT mem_id FROM memories_fts WHERE memories_fts MATCH ? LIMIT 20", `"sqlite"*`)
```

**PHP 8.6 (`PDO_SQLITE`):**
```php
$db = new PDO('sqlite:/app/data/agent-hub.sqlite', null, null, [PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION]);
$db->exec('PRAGMA journal_mode = DELETE; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
$stmt = $db->prepare('SELECT mem_id FROM memories_fts WHERE memories_fts MATCH ? LIMIT 20');
$stmt->execute(['"sqlite"*']);
$hits = $stmt->fetchAll(PDO::FETCH_COLUMN);
```

#### B. Reading One File From a Mounted `.zip` Pack Without Extraction

| Language | Stdlib API | Approximate Code |
| :--- | :--- | :--- |
| **Python 3.15** | `with zipfile.ZipFile(zip_path) as zf: data = zf.read(entry_path)` | **~2 lines** (+ Zip Slip/bomb checks) |
| **Go 1.27** | `r, _ := zip.OpenReader(zipPath); f, _ := r.Open(entryPath); data, _ := io.ReadAll(io.LimitReader(f, maxBytes))` | **~6 lines** (+ Zip Slip/bomb checks) |
| **PHP 8.6** | `$z = new ZipArchive(); $z->open($zipPath); $data = $z->getFromName($entryPath);` | **~4 lines** (+ Zip Slip/bomb checks) |
| **Node.js 22+** | No container parser in `node:zlib`; locate EOCD → Central Directory → Local Header → `inflateRawSync` | **~85 lines** (`readSingleZipEntryFromFile` in `zip-vfs.mjs`) |

#### C. HTTP `Range` (`206 Partial Content`) Blob Streaming

- **Go 1.27** *(clearest & safest)*: `http.ServeContent(w, r, safeName, modTime, file)` handles `200`, `206`, `416`, `HEAD`, and `Accept-Ranges` automatically in **1 line**.
- **Node.js 22+**: Parse `Range` header (~25 lines), send `206` + `Content-Range`, pipe `fs.createReadStream(blobPath, { start, end }).pipe(res)`.
- **Python 3.15**: FastAPI serves ranges via `FileResponse` / Starlette; stdlib `http.server` needs a manual byte-range parser + chunked `wfile.write`.
- **PHP 8.6**: Parse `$_SERVER['HTTP_RANGE']`, `fseek` + `fread` chunks (or offload to Nginx via `X-Accel-Redirect` in `php-fpm-nginx`).

---

## 5. Decision Guide: Which Language & Architecture Should You Pick?

| Your Scenario | Recommended Choice | Why |
| :--- | :--- | :--- |
| **Multi-language Coolify stack (running Go/PHP/Python/Node servers together)** | **Keep Option A (`templates/agent-hub` companion)** | One shared memory/VFS/CMS across all runtimes, zero bloat on base servers, single audited security boundary. |
| **Only deploying Python (smallest zero-dep single container)** | **Port V3.0 into `templates/python` (1 worker)** | Shortest code (~2,400–2,900 LOC), mature stdlib `sqlite3` + `zipfile`, zero extra packages. |
| **Highest throughput + safest static binary for media/Range + PostgreSQL** | **Go 1.27 (`pgx` or `modernc.org/sqlite`)** | `archive/zip` + `http.ServeContent` + goroutine scheduler are unbeatable; accept `modernc.org/sqlite` build weight or use PostgreSQL (`pgx`). |
| **Zero-install JS/TS companion with full MCP `3.0.0` parity today** | **Node.js 22+ (`templates/agent-hub`)** *(Already built & tested)* | Zero `npm install`, native `node:sqlite` + FTS5, clean event-loop serialization, passes all unit & security tests locally. |
| **PHP hosting (classic shared/FPM or FrankenPHP)** | **PHP 8.6 for API + `templates/agent-hub` for V3.0 state/scheduler** | Avoids PHP FPM SQLite lock contention and missing background timer loops. |
| **Custom business workflows (approvals, webhooks, CRM/CMS rules)** | **Ship as SERVANT V2.2 `.zip` plugins** | Hot-loadable, isolated, and versioned—without bloating either the base server or the companion hub. |

---

## Related Documents

- [`docs/AGENT_HUB_V3_PLAN.md`](./AGENT_HUB_V3_PLAN.md) — Implementation plan, SQLite pragmas, and verification results for `templates/agent-hub`
- [`docs/agent-hub/agent-hub-contract.json`](./agent-hub/agent-hub-contract.json) — Machine-readable V3.0 contract (32 tools, 2 resources, ZIP limits)
- [`docs/MCP_ECOSYSTEM.md`](./MCP_ECOSYSTEM.md) — MCP `2.5.0` specification across all 9 base servers + V3.0 companion overview
- [`docs/PLUGIN_ECOSYSTEM.md`](./PLUGIN_ECOSYSTEM.md) — Dynamic `.zip` plugin contract and per-language isolation patterns
- [`docs/ARCHITECTURE_DECISIONS.md`](./ARCHITECTURE_DECISIONS.md) — Original V1–V2.2 architectural decisions and cost benchmarks
