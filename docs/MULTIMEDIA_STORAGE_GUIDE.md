# SERVANT Multimedia Storage Guide (PostgreSQL + CAS / Object Storage)

SERVANT projects use **PostgreSQL 17** for structured text, permissions, and full-text search—never for storing large binary payloads (`BYTEA` or Large Objects). This guide documents the contract, schema, streaming endpoints, security safeguards, and operational patterns implemented in this repository.

> Machine-readable contract: [`docs/media-contract/media-contract.json`](./media-contract/media-contract.json)  
> SQL migration: [`scripts/postgres-init/02-init-media-schema.sql`](../scripts/postgres-init/02-init-media-schema.sql)  
> Reference implementation: [`templates/agent-hub/vfs-store.mjs`](../templates/agent-hub/vfs-store.mjs) & [`templates/agent-hub/server.mjs`](../templates/agent-hub/server.mjs)

---

## 1. Core Storage Principle

| Data Kind | Store Here | Why |
| :--- | :--- | :--- |
| Text, tags, ownership, versions, dimensions, PDF/OCR extracted text (`tsvector`) | **PostgreSQL 17 (`media` schema)** | Fast relational queries, transactions, GIN search, least-privilege roles |
| Images, PDFs, audio, video, archives (`> 64–256 KB`) | **Content-addressed local disk CAS** (`blobs/ab/cd/<sha256>`) or **S3-compatible object storage** | Protects `shared_buffers=128MB` in `docker-compose.postgres.yml`, keeps `pg_dump` small, enables deduplication and immutable caching |

---

## 2. PostgreSQL `media` Schema

Mounted automatically by `docker-compose.postgres.yml` right after `01-init-roles.sh`:

| Table | Purpose | Key Indexes & Constraints |
| :--- | :--- | :--- |
| `media.blobs` | Physical SHA-256 content-addressed objects | PK `sha256`, GIN `extracted_text_tsv`, partial indexes for `unreferenced_at` GC and `scan_status = 'pending'` |
| `media.assets` | Logical project files (versioned & soft-deletable) | Partial unique `(workspace, project_id, virtual_path) WHERE deleted_at IS NULL`, GIN `tags` |
| `media.variants` | Derived assets (thumbnails, WebP/AVIF, PDF page-1 previews, video posters/HLS) | Unique `(source_blob_sha256, variant_kind)` |
| `media.upload_sessions` | Resumable / direct-to-S3 upload tracking | Unique `idempotency_key`, partial index on open expiring sessions |
| `media.workspace_quotas` | Atomic workspace byte counters | Lock with `SELECT ... FOR UPDATE` inside upload commit transactions |

**3-tier role grants** match `scripts/postgres-init/01-init-roles.sh`:
- `servant_ro` — `SELECT` only
- `servant_rw` — `SELECT, INSERT, UPDATE, DELETE`
- `servant_admin` — full schema ownership for quota policy and garbage collection

---

## 3. Streaming Upload & Safe Delivery Contract

### Upload: `POST` / `PUT /vfs/upload` (`templates/agent-hub`, port `3100`)

- Requires operator Bearer token (`MCP_TOKEN` or `MCP_TOKEN_PREVIOUS`). Read-only tokens return `403 READ_ONLY_TOKEN`.
- Metadata accepted via query params or headers: `workspace` / `X-Media-Workspace`, `path` / `X-Media-Path`, `mime` / `Content-Type`, `tags` / `X-Media-Tags`, `sha256` / `X-Media-Sha256`.
- Streams directly to a `0o600` temp file in `vfs/staging/` using `fs.promises.open`—**never buffers the whole upload in RAM**.
- Computes SHA-256 on the fly, verifies magic bytes within the first `512` bytes, enforces `VFS_MAX_FILE_BYTES` (default `100 MiB`) and `VFS_WORKSPACE_QUOTA_BYTES` (default `500 MiB`) mid-stream, and deterministically closes/unlinks the temp file on any rejection or abort.
- Commits atomically via rename to `vfs/blobs/ab/cd/<sha256>` (or unlinks on cross-workspace deduplication) and records parsed `width`/`height` for **PNG, GIF, JPEG, and WebP**.

### Additional Authenticated Media REST Endpoints (`:3100`)

| Endpoint | Token Scope | Purpose |
| :--- | :--- | :--- |
| `GET /vfs/files` | `readonly`+ | List workspace blobs, mounted ZIP packs, and quota usage |
| `DELETE /vfs/file` | `operator` | Soft-delete a mutable workspace file (`?workspace=...&path=...`) |
| `GET /vfs/storage-info` | `readonly`+ | Return active driver (`local-cas` or `s3`) without exposing secrets |
| `POST /vfs/presign-upload` | `operator` | Issue AWS SigV4 presigned `PUT` URL when `S3_*` env vars are set, or fallback `/vfs/upload` descriptor on `local-cas` |
| `POST /vfs/gc` | `operator` | Run two-phase CAS blob garbage collection (`{ graceDays: 7, dryRun: false }`) |

> **Optional S3-compatible object storage:** configure `S3_ENDPOINT`, `S3_BUCKET`, `S3_REGION`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_FORCE_PATH_STYLE`, and (for local HTTP MinIO only) `S3_ALLOW_PRIVATE_ENDPOINT=true`. Non-HTTPS and private/metadata endpoints are blocked by default.

### Download: `GET` / `HEAD /vfs/download/:sha256`

- Authenticated via short-lived HMAC-SHA256 signature (`ws`, `exp`, `name`, `sig`) issued by `POST /vfs/upload` (when `VFS_SIGNING_SECRET` is configured) or MCP `vfs_sign_url`.
- Enforces strict directory confinement inside `vfs/blobs/`.
- Downgrades active web MIME types (`text/html`, `application/xhtml+xml`, `image/svg+xml`, JavaScript) to `application/octet-stream`.
- Emits `X-Content-Type-Options: nosniff`, `Content-Disposition: attachment`, `Accept-Ranges: bytes`, `ETag: "sha256-<hash>"`, and `Cache-Control: private, max-age=31536000, immutable`.
- Supports HTTP `Range` (`206 Partial Content`, `416 Range Not Satisfiable`) and destroys file streams immediately when clients disconnect.

---

## 4. Magic-Byte Validation & Blocked Formats

| Category | Verified / Detected Signatures |
| :--- | :--- |
| **Images** | PNG, JPEG, GIF (`GIF87a`/`GIF89a`), WebP, BMP, ICO, TIFF, AVIF, HEIC |
| **Documents & Archives** | PDF (`%PDF-`), ZIP (`PK`), GZIP |
| **Audio & Video** | MP3 (`ID3`/sync), WAV, OGG, FLAC, MP4/MOV/M4A (`ftyp`), WebM/MKV |
| **Blocked Active Web** | `text/html`, `application/xhtml+xml`, `image/svg+xml`, `text/javascript`, `application/javascript` (`415 ACTIVE_CONTENT_BLOCKED`) |
| **Blocked Executables** | ELF, PE/MZ, Mach-O (`415 EXECUTABLE_REJECTED`) |

---

## 5. Async Derivative Pipeline, GC & Backups

1. **Keep HTTP servers fast:** after committing a blob, enqueue background jobs (`media_variants`, PDF text extraction → `media.blobs.extracted_text_tsv`, `ffprobe` poster frames, EXIF stripping, optional ClamAV scan) in a dedicated worker container—never inside lean `64–256 MB` API servers.
2. **Two-phase garbage collection:** soft-delete sets `deleted_at`; `POST /vfs/gc` (or a periodic GC worker) previews with `dryRun: true`, waits the grace window (default **7 days**), removes unreferenced/orphan blobs safely inside `vfs/blobs/`, then purges eligible soft-deleted metadata rows.
3. **Coordinated backups:** back up PostgreSQL and the blob volume (or S3 versioned bucket) together so metadata rows never reference missing blobs.

---

## 6. Per-Runtime Streaming Guidance

| Runtime | Upload & Streaming Pattern |
| :--- | :--- |
| **Go 1.27** (`go`, `go-fiber`) | `io.TeeReader` for streaming SHA-256; `http.ServeContent` handles `Range`/`ETag`/`416` natively (`CGO_ENABLED=0` safe with `aws-sdk-go-v2`/`minio-go`). |
| **Node.js 26** (`node`, `node-fastify`) | Stream directly to staging file with `crypto.createHash('sha256')`; on Fastify use `@fastify/multipart` with strict `fileSize` limits. |
| **Python 3.15** (`python`, `python-fastapi`) | Use FastAPI `UploadFile` (spools to disk) and `FileResponse` (native `Range`). Avoid running GC threads inside every Uvicorn worker. |
| **PHP 8.6** (`php`, `frankenphp`, `fpm-nginx`) | Prefer S3 presigned PUTs for large videos; on `php-fpm-nginx`, offload downloads via Nginx `X-Accel-Redirect`. |
