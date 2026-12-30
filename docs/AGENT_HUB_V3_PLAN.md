# SERVANT V3.0 Agent Companion Service (`templates/agent-hub`) — Implementation Plan

Upgrade SERVANT into a full **agent-native platform** by adding **one lightweight, zero-dependency companion container** (`templates/agent-hub`) alongside the 9 stateless SERVANT runtime templates. All 9 base servers stay lean, stateless, and `CGO_ENABLED=0`-safe.

## Architectural Decisions

1. **Companion Service Instead of Bloating All 9 Templates**
   - A single Node.js 22+ companion service (`templates/agent-hub`) provides **Persistent Memory (SQLite + FTS5, optional PostgreSQL contract)**, **Hybrid VFS + Multimedia Store**, **Read-Only ZIP Pack Mounts & Snapshots**, **Durable Task Scheduler + Webhook Outbox**, and an **Agent-Native Project Management CMS**.
   - Zero external runtime dependencies: uses only Node built-ins (`node:http`, `node:sqlite`, `node:crypto`, `node:fs`, `node:path`, `node:zlib`).
2. **Safe SQLite Defaults + Optional PostgreSQL Scale Path**
   - Default backend: `/app/data/agent-hub.sqlite` with `PRAGMA journal_mode = DELETE; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;` (honoring the verified PapiHost Hub standard for shared/networked volumes and safe restarts) plus **FTS5** full-text search for zero-LLM-cost recall.
   - Optional scale path: `DATABASE_URL` selects the PostgreSQL adapter contract (`postgres`, documented with exact schema mapping; fails closed with clear error if `pg` driver is not installed in the standalone container).
3. **Hybrid VFS (Content-Addressed Blobs + Hardened ZIP Packs & Snapshots)**
   - **Live mutable layer**: SHA-256 content-addressed blobs under `/app/data/vfs/blobs/ab/cd/<hash>` with SQLite metadata index (`vfs_files` with soft-delete + versioning, MIME allowlist, per-workspace byte quota).
   - **Read-only ZIP mounts**: Immutable `.zip` packs mounted at `/packs/<packId>/...` via central directory inspection with **zero extraction** and strict Zip Slip/symlink/archive-bomb/duplicate-entry hardening.
   - **Portable ZIP snapshots**: `vfs_export_zip` (stores already-compressed media with `STORE` method `0`, text/JSON with `DEFLATE` method `8`) and `vfs_import_zip` (atomic staging + manifest/hash validation).
   - **Multimedia streaming**: MCP responses return metadata and short-lived HMAC-signed `/vfs/download/:hash` URLs instead of base64 blobs. `GET /vfs/download/:hash` supports HTTP `Range` (`206 Partial Content`) for video/audio seeking.
4. **Durable Leased Task Scheduler & Signed Outbound Webhooks**
   - Durable `jobs` + `job_runs` tables with `idempotency_key`, `lease_until`, `attempts`, `max_attempts`, exponential backoff, and dead-letter status.
   - Single tick runner (plus `scheduler_tick` MCP tool and background interval when enabled) dispatches due jobs and signs outbound webhooks with `HMAC-SHA256` (`X-Servant-Signature`).
5. **Agent-Native Project Management CMS**
   - Workspaces → projects → tasks (optimistic locking via `expected_version` + **agent task leasing** via `claimed_by` & `lease_expires_at`) → comments → artifact links.
   - Human-in-the-loop **Approval Queue** (`pending_approval` records for high-impact actions).
   - Append-only **Audit Log** (`activity_log`) across mutations.
   - One-shot compact context resource: `servant://workspace/{id}/brief` (goals, open blockers, leased tasks, recent decisions, pinned VFS artifacts).

## Security & Operational Guardrails

- **Fail-closed auth**: Separate `MCP_TOKEN` (operator), `MCP_TOKEN_PREVIOUS` (rotation), `MCP_READONLY_TOKEN` (blocks mutations with JSON-RPC `-32004` / `READ_ONLY_TOKEN`), plus `VFS_SIGNING_SECRET` for download URLs and webhooks (auto-derived ephemerally in dev only if explicitly omitted; recommended explicit secret in production).
- **Zero raw SQL exposure**: Agents interact strictly through parameterized typed MCP tools.
- **Hardened ZIP ingest**: Rejects `..`, absolute paths, drive letters, backslashes, symlinks (Unix external attr `0o120000`), duplicate paths, case collisions, excessive entry counts, oversized uncompressed totals, and compression ratios above 100×.
- **Safe binary delivery**: `Content-Disposition`, `X-Content-Type-Options: nosniff`, strict MIME allowlist, expiry check, and constant-time HMAC signature verification.

## Rollout Checklist

- [x] **Phase 1 — Plan & Contract**: Create `docs/AGENT_HUB_V3_PLAN.md` and `docs/agent-hub/agent-hub-contract.json`.
- [x] **Phase 2 — Hardened ZIP VFS Library**: `templates/agent-hub/zip-vfs.mjs` (central directory reader, writer with `STORE` for media, Zip Slip/bomb/symlink validator).
- [x] **Phase 3 — Hybrid VFS + Multimedia Store**: `templates/agent-hub/vfs-store.mjs` (SHA-256 blobs, dedup, quotas, soft-delete/versioning, ZIP mounts, export/import, signed Range downloads).
- [x] **Phase 4 — Memory, Scheduler & CMS Store**: `templates/agent-hub/state-store.mjs` (SQLite `DELETE` mode + FTS5, Postgres adapter interface, leased scheduler, webhook outbox, approvals, CMS tasks with leasing & optimistic locking, `workspace/brief`).
- [x] **Phase 5 — Agent Hub Server & Container Assets**: `templates/agent-hub/server.mjs`, `package.json`, `Dockerfile`, `docker-compose.yml`.
- [x] **Phase 6 — Unit & Security Tests**: `templates/agent-hub/agent-hub.test.mjs` covering all VFS, ZIP security, memory, scheduler, CMS, approval, webhook, and MCP auth invariants.
- [x] **Phase 7 — Docs, Env & Compose Upgrade**: Update `README.md`, `docs/MCP_ECOSYSTEM.md`, `CHANGELOG.md`, `.env.example`, and optional `agent-hub` profile in `docker-compose.all.coolify.yml`.

- [x] **Phase 8 — Streaming Multimedia Hardening & Client Tutorials**: Add `POST`/`PUT /vfs/upload` streaming endpoint with magic-byte validation, active web/executable blocking, deterministic staging cleanup, immutable `ETag` downloads, `docs/media-contract/media-contract.json`, `scripts/postgres-init/02-init-media-schema.sql`, `docs/MULTIMEDIA_STORAGE_GUIDE.md`, and `docs/CLIENT_APP_TUTORIALS.md` (**10/10 PASS** in `agent-hub.test.mjs`).

## Verification Gates

| Component | Local Verification | Container / Scale Gate |
| --- | --- | --- |
| `templates/agent-hub` | `node --test templates/agent-hub/agent-hub.test.mjs` (**10/10 PASS**), `node --check` (**OK**), contract JSON (**OK**) | `docker compose -f templates/agent-hub/docker-compose.yml up --build` (Docker-gated; Docker not installed locally) |
| 9 base SERVANT runtimes | Untouched (remain lean & `CGO_ENABLED=0`) | Existing `MODE=docker VARIANT=all ./scripts/test-mcp.sh` |
| Studio app | `lib/mcp-plan.test.ts` + `lib/papihost-mcp.test.ts` (**13/13 PASS**), `compile_applet` + `lint_applet` | — |

## Further Reading

- [Client App Integration Tutorials](./CLIENT_APP_TUTORIALS.md) — end-to-end cURL, Python, and TypeScript recipes for every SERVANT feature.
- [Multimedia Storage Guide](./MULTIMEDIA_STORAGE_GUIDE.md) — PostgreSQL `media` metadata schema, streaming uploads, magic-byte validation, GC, backups, and per-runtime patterns.
- [V3.0 Language & Architecture Guide (Companion vs. Embedded vs. Plugins)](./V3_LANGUAGE_AND_ARCHITECTURE_GUIDE.md) — full trade-off matrix, plugin-sandbox assessment, per-language implications, measured LOC counts, and side-by-side code snippets.
