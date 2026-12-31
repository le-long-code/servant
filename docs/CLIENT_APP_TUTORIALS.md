# SERVANT Client App Integration Tutorials

Complete, copy-paste-ready tutorials for building web apps, mobile backends, CLI tools, and autonomous AI agents that consume every **SERVANT** capability:

1. **Base Server & Stateless MCP (`2.5.0`)** — Health checks, JSON-RPC calls, tool discovery, resources, and `dry_run`.
2. **Dynamic `.zip` Plugins** — Uploading, activating, validating, and calling plugin routes over HTTP or MCP.
3. **PostgreSQL CRUD & 3-Tier RBAC (`pg-manager`)** — Safe reads, table/row CRUD, benchmarks, and `confirm`-guarded admin actions.
4. **Multimedia Files (Images, PDFs, Videos)** — Zero-buffering streaming uploads (`POST`/`PUT /vfs/upload`), magic-byte checks, SHA-256 integrity, signed downloads, and HTTP `Range` (`206`) seeking.
5. **Read-Only ZIP Packs & Portable Snapshots** — Mounting packs without extraction, exporting `STORE`-mode archives, and checksum-verified imports.
6. **Persistent Memory (FTS5), Agent-Native CMS & Approvals** — BM25 recall, task leasing, optimistic locking, human approvals, and one-shot workspace briefs.
7. **Durable Job Scheduler & Signed Outbound Webhooks** — Idempotent/recurring jobs, dead-letter tracking, and receiver HMAC-SHA256 verification.
8. **Drop-In TypeScript Client (`servant-client.ts`)** — Reusable helper class combining base MCP, Agent Hub MCP, streaming media uploads, and signed downloads.

---

## Before You Start: Endpoints & Token Scopes

SERVANT keeps two clean service ports and **four separate fail-closed Bearer tokens**:

| Service | Default URL | Token Env Var | Role / Scope |
| :--- | :--- | :--- | :--- |
| **Base SERVANT server** (`node`, `python`, `go`, `php` + prod variants) | `http://localhost:3000` | `ADMIN_TOKEN` | Plugin lifecycle (`/admin/plugins/*` only) |
| **Base SERVANT MCP** (`2.5.0`) | `http://localhost:3000/mcp` | `MCP_READONLY_TOKEN` | `readonly` (`roleRank: 0`, reads + `dry_run`) |
| **Base SERVANT MCP** (`2.5.0`) | `http://localhost:3000/mcp` | `MCP_TOKEN` / `MCP_TOKEN_PREVIOUS` | `operator` (`roleRank: 1`, reads + mutating tools) |
| **Base SERVANT MCP** (`2.5.0`) | `http://localhost:3000/mcp` | `PG_ADMIN_TOKEN` | `pg-admin` (`roleRank: 2`, DB/schema/role CRUD + bounded `/sql`) |
| **Agent Hub companion** (`3.0.0`) | `http://localhost:3100` | `MCP_TOKEN` / `MCP_READONLY_TOKEN` | Memory, VFS, `/vfs/upload`, scheduler, CMS |
| **Signed Media Download** | `http://localhost:3100/vfs/download/:sha256` | `VFS_SIGNING_SECRET` (HMAC) | Time-limited URL (`ws`, `exp`, `name`, `sig`) |

> **Browser clients:** Non-empty `Origin` headers must be explicitly listed in the comma-separated `MCP_ALLOWED_ORIGINS` environment variable, or requests fail closed with HTTP `403 ORIGIN_NOT_ALLOWED`. For production web apps, keep `MCP_TOKEN` and `ADMIN_TOKEN` on your backend proxy (BFF/API route) rather than shipping them to browser JavaScript.

Set shell variables used across the examples below:

```bash
export SERVANT_URL="http://localhost:3000"
export HUB_URL="http://localhost:3100"
export ADMIN_TOKEN="your-admin-token"
export MCP_TOKEN="your-operator-token"
export MCP_READONLY_TOKEN="your-readonly-token"
export PG_ADMIN_TOKEN="your-pg-admin-token"
```

---

## Tutorial 1 — Connect to a Base SERVANT Server (`:3000`)

### 1.1 Check service health

```bash
curl -sS "$SERVANT_URL/" | jq .
curl -sS "$SERVANT_URL/health" | jq .
```

### 1.2 Initialize stateless MCP & list tools

SERVANT MCP (`2026-07-28`) is **stateless** (no `Mcp-Session-Id` required). Send one JSON-RPC 2.0 object per `POST /mcp` request (batch arrays are rejected with HTTP `400`).

```bash
# Handshake
curl -sS -X POST "$SERVANT_URL/mcp" \
  -H "Authorization: Bearer $MCP_TOKEN" \
  -H "Content-Type: application/json" \
  -H "Mcp-Method: initialize" \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize"}' | jq .

# List core + active plugin tools
curl -sS -X POST "$SERVANT_URL/mcp" \
  -H "Authorization: Bearer $MCP_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' | jq '.result.tools | map({name, annotations})'
```

### 1.3 Call a tool & read live resources

```bash
# Inspect your authenticated role and rotation slot
curl -sS -X POST "$SERVANT_URL/mcp" \
  -H "Authorization: Bearer $MCP_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "jsonrpc": "2.0",
    "id": 3,
    "method": "tools/call",
    "params": { "name": "servant_whoami", "arguments": {} }
  }' | jq '.result.structuredContent'

# Read live server metrics (uptime, RSS bytes, p95 latency)
curl -sS -X POST "$SERVANT_URL/mcp" \
  -H "Authorization: Bearer $MCP_READONLY_TOKEN" \
  -H "Content-Type: application/json" \
  -H "Mcp-Method: resources/read" \
  -H "Mcp-Name: servant://server/metrics" \
  -d '{
    "jsonrpc": "2.0",
    "id": 4,
    "method": "resources/read",
    "params": { "uri": "servant://server/metrics" }
  }' | jq -r '.result.contents[0].text' | jq .
```

**Built-in base resources:**
- `servant://server/info` — runtime variant, MCP protocol version, active plugin count
- `servant://plugins/registry` — sanitized list of installed/active plugins
- `servant://server/metrics` — uptime, RSS memory, request/error counters, avg/p95 latency

---

## Tutorial 2 — Manage & Invoke Dynamic `.zip` Plugins

Plugin lifecycle endpoints live strictly behind **`ADMIN_TOKEN`** (never exposed over MCP).

### 2.1 Validate a manifest before uploading (zero disk writes)

```bash
curl -sS -X POST "$SERVANT_URL/mcp" \
  -H "Authorization: Bearer $MCP_READONLY_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "jsonrpc": "2.0",
    "id": 10,
    "method": "tools/call",
    "params": {
      "name": "servant_plugin_validate",
      "arguments": {
        "manifest": {
          "id": "hello-calc",
          "version": "1.0.0",
          "runtime": "node",
          "entry": "index.mjs",
          "checksumSha256": "0000000000000000000000000000000000000000000000000000000000000000",
          "routes": [{ "method": "GET", "path": "/ping" }]
        }
      }
    }
  }' | jq '.result.structuredContent'
```

### 2.2 Upload, activate, call, and deactivate

```bash
# 1. Upload plugin ZIP (staged inactive)
curl -sS -X POST "$SERVANT_URL/admin/plugins/upload" \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -F "file=@./pg-manager-node.zip" | jq .

# 2. Activate (mounts routes under /p/<id>/* and auto-exposes MCP tools)
curl -sS -X POST "$SERVANT_URL/admin/plugins/pg-manager/activate" \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"version":"1.0.0"}' | jq .

# 3. List installed plugins
curl -sS "$SERVANT_URL/admin/plugins" \
  -H "Authorization: Bearer $ADMIN_TOKEN" | jq .

# 4. Dry-run invoke over MCP (verifies role & path without running plugin code)
curl -sS -X POST "$SERVANT_URL/mcp" \
  -H "Authorization: Bearer $MCP_READONLY_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "jsonrpc": "2.0",
    "id": 11,
    "method": "tools/call",
    "params": {
      "name": "servant_invoke_plugin",
      "arguments": {
        "pluginId": "pg-manager",
        "method": "GET",
        "path": "/status",
        "dry_run": true
      }
    }
  }' | jq '.result.structuredContent'

# 5. Deactivate & optionally delete
curl -sS -X POST "$SERVANT_URL/admin/plugins/pg-manager/deactivate" \
  -H "Authorization: Bearer $ADMIN_TOKEN" | jq .
```

> **Security note:** When MCP calls a plugin route, the host strips caller-supplied `authorization`, `cookie`, `x-admin-token`, `x-servant-mcp-role`, and `x-servant-confirm` headers and re-injects only the verified role tier.

---

## Tutorial 3 — Manage Project Text Data in PostgreSQL (`pg-manager`)

Start the shared PostgreSQL 17 container first (automatically runs `01-init-roles.sh` and `02-init-media-schema.sql`):

```bash
docker compose -f docker-compose.postgres.yml up -d
```

Every `pg-manager` route enforces **3-tier least privilege** (`servant_ro` → `servant_rw` → `servant_admin`). See `docs/db-contract/pg-manager-contract.json` for all 31 routes.

### 3.1 Read status and tables (`readonly` token)

```bash
curl -sS -X POST "$SERVANT_URL/mcp" \
  -H "Authorization: Bearer $MCP_READONLY_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "jsonrpc": "2.0",
    "id": 20,
    "method": "tools/call",
    "params": {
      "name": "servant_invoke_plugin",
      "arguments": { "pluginId": "pg-manager", "method": "GET", "path": "/tables" }
    }
  }' | jq '.result.structuredContent'
```

### 3.2 Create a table & insert parameterized rows (`operator` token)

```bash
# Create table "notes"
curl -sS -X POST "$SERVANT_URL/mcp" \
  -H "Authorization: Bearer $MCP_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "jsonrpc": "2.0",
    "id": 21,
    "method": "tools/call",
    "params": {
      "name": "servant_invoke_plugin",
      "arguments": {
        "pluginId": "pg-manager",
        "method": "POST",
        "path": "/tables",
        "body": {
          "name": "project_notes",
          "columns": [
            { "name": "id", "type": "BIGSERIAL PRIMARY KEY" },
            { "name": "title", "type": "TEXT", "nullable": false },
            { "name": "body", "type": "TEXT", "nullable": false },
            { "name": "hero_blob_hash", "type": "TEXT", "nullable": true }
          ]
        }
      }
    }
  }' | jq '.result.structuredContent'

# Insert a row linking text content to a multimedia blob hash (Tutorial 4)
curl -sS -X POST "$SERVANT_URL/mcp" \
  -H "Authorization: Bearer $MCP_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "jsonrpc": "2.0",
    "id": 22,
    "method": "tools/call",
    "params": {
      "name": "servant_invoke_plugin",
      "arguments": {
        "pluginId": "pg-manager",
        "method": "POST",
        "path": "/rows/project_notes",
        "body": {
          "title": "Launch Brief",
          "body": "Finalized campaign copy and hero asset.",
          "hero_blob_hash": null
        }
      }
    }
  }' | jq '.result.structuredContent'
```

### 3.3 Destructive actions & `confirm` guard

Routes marked `destructive: true, requiresConfirm: true` (dropping databases, schemas, tables, indexes, roles, deleting rows, or running `/sql`) require **either** `dry_run: true` **or** `confirm` equal to the exact target name (`confirm: "EXECUTE"` for `/sql`).

```bash
# Safe preview first
curl -sS -X POST "$SERVANT_URL/mcp" \
  -H "Authorization: Bearer $PG_ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "jsonrpc": "2.0",
    "id": 23,
    "method": "tools/call",
    "params": {
      "name": "servant_invoke_plugin",
      "arguments": {
        "pluginId": "pg-manager",
        "method": "POST",
        "path": "/sql",
        "dry_run": true,
        "body": { "sql": "SELECT count(*) FROM media.assets" }
      }
    }
  }' | jq '.result.structuredContent'
```

---

## Tutorial 4 — Manage Multimedia Files (Images, PDFs, Videos)

**Best practice:** keep text/metadata/search vectors in PostgreSQL (`media` schema in `scripts/postgres-init/02-init-media-schema.sql`) and stream binary bytes through **`templates/agent-hub`** (`:3100`).

### 4.1 Stream a binary file directly with SHA-256 integrity (`POST /vfs/upload`)

Unlike base64 JSON tool calls, `POST /vfs/upload` (or `PUT /vfs/upload`) streams bytes straight to disk staging, computes SHA-256 on the fly, verifies magic bytes within the first 512 bytes, and enforces file/quota limits before atomic commit.

```bash
FILE="./hero.png"
FILE_SHA256="$(sha256sum "$FILE" | awk '{print $1}')"

UPLOAD_JSON="$(curl -sS -X POST \
  "$HUB_URL/vfs/upload?workspace=acme&path=images/hero.png&tags=hero,launch&sha256=$FILE_SHA256" \
  -H "Authorization: Bearer $MCP_TOKEN" \
  -H "Content-Type: image/png" \
  --data-binary "@$FILE")"

echo "$UPLOAD_JSON" | jq .
```

**Sample response (`201 Created`, or `200 OK` if updated/deduplicated):**

```json
{
  "workspace": "acme",
  "path": "images/hero.png",
  "blobHash": "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
  "sizeBytes": 184320,
  "mimeType": "image/png",
  "detectedMime": "image/png",
  "magicVerified": true,
  "deduplicated": false,
  "updated": false,
  "version": 1,
  "downloadUrl": "/vfs/download/9f86d0...?ws=acme&exp=1767115000&name=hero.png&sig=...",
  "downloadExpiresAt": "2026-12-30T17:16:40.000Z"
}
```

> **Optional headers instead of query params:** pass `X-Media-Workspace`, `X-Media-Path`, `X-Media-Sha256`, and `X-Media-Tags`. If you send `Content-Type: application/octet-stream`, SERVANT infers the expected type from the filename extension and verifies the file signature.

### 4.2 Download & seek video/audio with HTTP `Range` (`206`)

```bash
# Request a fresh signed URL anytime over MCP (default TTL 300s, max 86400s)
SIGNED_PATH="$(curl -sS -X POST "$HUB_URL/mcp" \
  -H "Authorization: Bearer $MCP_READONLY_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "jsonrpc": "2.0",
    "id": 30,
    "method": "tools/call",
    "params": {
      "name": "vfs_sign_url",
      "arguments": { "workspace": "acme", "path": "images/hero.png", "ttlSeconds": 600 }
    }
  }' | jq -r '.result.structuredContent.url')"

# Full download (immutable ETag + nosniff + attachment headers)
curl -i -sS "$HUB_URL$SIGNED_PATH" -o /tmp/hero-downloaded.png

# Partial byte-range request (video/audio scrubbing)
curl -i -sS -H "Range: bytes=0-1023" "$HUB_URL$SIGNED_PATH" -o /tmp/hero-head.bin
```

### 4.3 Link uploaded media to a PostgreSQL project record

Store only the immutable `blobHash` and logical `path` in your project table—**generate a fresh short-lived `downloadUrl` on read** so expired links never break stored data:

1. Client uploads file to your backend proxy → backend streams `req` to `POST $HUB_URL/vfs/upload`.
2. Backend saves `{ title, body, hero_blob_hash: saved.blobHash, hero_path: saved.path }` in PostgreSQL.
3. When a user views the project, backend reads the Postgres row, calls `vfs_sign_url` (or caches until `ttl - 30s`), and returns the project JSON plus the signed URL.

### 4.4 Multimedia upload errors to handle in your client UI

| HTTP Status | `error.code` | Cause & Recommended Client Action |
| :--- | :--- | :--- |
| `400` | `CHECKSUM_MISMATCH` | Bytes altered in transit; prompt retry |
| `403` | `READ_ONLY_TOKEN` | Client used `MCP_READONLY_TOKEN` for upload |
| `413` | `FILE_TOO_LARGE` | File exceeds `VFS_MAX_FILE_BYTES` (default 100 MiB) |
| `415` | `MIME_MISMATCH` | File signature does not match declared MIME / extension |
| `415` | `ACTIVE_CONTENT_BLOCKED` | Blocked HTML, XHTML, SVG, or JavaScript payload |
| `415` | `EXECUTABLE_REJECTED` | Blocked ELF, PE/MZ, or Mach-O binary |
| `507` | `QUOTA_EXCEEDED` | Workspace exceeded `VFS_WORKSPACE_QUOTA_BYTES` (default 500 MiB) |

> **Python quick upload example:**
> ```python
> import hashlib, requests
>
> path = "docs/spec.pdf"
> data = open("spec.pdf", "rb").read()
> sha = hashlib.sha256(data).hexdigest()
> r = requests.post(
>     f"http://localhost:3100/vfs/upload?workspace=acme&path={path}&sha256={sha}",
>     headers={"Authorization": f"Bearer {MCP_TOKEN}", "Content-Type": "application/pdf"},
>     data=data,
>     timeout=60,
> )
> r.raise_for_status()
> print(r.json()["blobHash"], r.json()["downloadUrl"])
> ```

---

## Tutorial 5 — Read-Only ZIP Packs & Portable Workspace Snapshots

Use **ZIP packs** for bundled project assets (manuals, templates, media bundles) mounted read-only at `/packs/<packId>/...` with **zero extraction**—and **workspace snapshots** to back up or move project files atomically (`STORE` method `0` for media, `DEFLATE` method `8` for text).

```bash
# 1. Mount a base64 ZIP archive as a read-only pack (≤ 10 MiB MCP envelope)
PACK_B64="$(base64 -w0 ./docs-pack.zip)"
curl -sS -X POST "$HUB_URL/mcp" \
  -H "Authorization: Bearer $MCP_TOKEN" \
  -H "Content-Type: application/json" \
  -d "{
    \"jsonrpc\": \"2.0\", \"id\": 40, \"method\": \"tools/call\",
    \"params\": {
      \"name\": \"vfs_mount_zip\",
      \"arguments\": { \"workspace\": \"acme\", \"packId\": \"handbook-v1\", \"archiveBase64\": \"$PACK_B64\" }
    }
  }" | jq '.result.structuredContent'

# 2. List both live blobs and mounted pack entries
curl -sS -X POST "$HUB_URL/mcp" \
  -H "Authorization: Bearer $MCP_READONLY_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "jsonrpc": "2.0", "id": 41, "method": "tools/call",
    "params": { "name": "vfs_list", "arguments": { "workspace": "acme", "includePacks": true } }
  }' | jq '.result.structuredContent'

# 3. Export a portable snapshot of live VFS files
curl -sS -X POST "$HUB_URL/mcp" \
  -H "Authorization: Bearer $MCP_READONLY_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "jsonrpc": "2.0", "id": 42, "method": "tools/call",
    "params": { "name": "vfs_export_zip", "arguments": { "workspace": "acme" } }
  }' | jq '.result.structuredContent | {fileCount, archiveBytes, sha256}'
```

---

## Tutorial 6 — Persistent Memory, Agent CMS, Approvals & Workspace Brief

Agent Hub (`:3100`) gives multi-agent teams shared memory (SQLite FTS5), optimistic-locked tasks with time-bounded leases, human approval gates, and a compact context resource.

### 6.1 Save and recall project memory (BM25 FTS5)

```bash
# Save pinned decision
curl -sS -X POST "$HUB_URL/mcp" \
  -H "Authorization: Bearer $MCP_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "jsonrpc": "2.0", "id": 50, "method": "tools/call",
    "params": {
      "name": "memory_save",
      "arguments": {
        "workspace": "acme",
        "key": "media-policy",
        "title": "Media Storage Policy",
        "content": "Store binary assets via POST /vfs/upload and keep only blobHash in PostgreSQL.",
        "tags": ["media", "postgres"],
        "pinned": true
      }
    }
  }' | jq '.result.structuredContent'

# Full-text search (pinned items rank first)
curl -sS -X POST "$HUB_URL/mcp" \
  -H "Authorization: Bearer $MCP_READONLY_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "jsonrpc": "2.0", "id": 51, "method": "tools/call",
    "params": { "name": "memory_search", "arguments": { "workspace": "acme", "query": "blobHash" } }
  }' | jq '.result.structuredContent'
```

### 6.2 Project → Task Leasing → Optimistic Update → Approval

1. `cms_project_upsert` — create/update `{ workspace: "acme", slug: "site-v2", title: "Site v2", goal: "Ship media gallery" }`.
2. `cms_task_create` — create task under `projectSlug: "site-v2"`; returns `{ id, version: 1 }`.
3. `cms_task_claim` — acquire a time-bounded lease `{ taskId, agentId: "worker-1", leaseSeconds: 120 }`. Competing agents receive `TASK_LEASED` until expiry or release.
4. `cms_task_update` — update with **`expectedVersion`** (returns `VERSION_CONFLICT` if another actor modified the task first).
5. `cms_approval_request` / `cms_approval_resolve` — pause high-impact actions for human sign-off.
6. Read **`servant://workspace/acme/brief`** to fetch goals, blockers, leased tasks, pending approvals, and pinned memories in **one compact call** before each agent run.

---

## Tutorial 7 — Durable Scheduler & HMAC-Signed Outbound Webhooks

### 7.1 Enqueue an idempotent or recurring job

```bash
curl -sS -X POST "$HUB_URL/mcp" \
  -H "Authorization: Bearer $MCP_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "jsonrpc": "2.0", "id": 60, "method": "tools/call",
    "params": {
      "name": "scheduler_enqueue",
      "arguments": {
        "workspace": "acme",
        "idempotencyKey": "media-gc-daily",
        "target": "https://hooks.example.com/servant/media-gc",
        "payload": { "workspace": "acme", "graceDays": 7 },
        "intervalSeconds": 86400,
        "maxAttempts": 5
      }
    }
  }' | jq '.result.structuredContent'
```

- Set `SCHEDULER_INTERVAL_SECONDS=15` in `templates/agent-hub/docker-compose.yml` for automatic background dispatch, or call `scheduler_tick` explicitly from cron/CI.
- Configure `WEBHOOK_ALLOWED_HOSTS` (comma-separated) so outbound delivery only reaches approved public hosts.
- Inspect jobs via `GET $HUB_URL/scheduler/jobs?workspace=acme&status=dead_letter` (`readonly`+), and replay a `dead_letter` or `cancelled` job while preserving its ID and `job_runs` history with:
  ```bash
  curl -sS -X POST "$HUB_URL/scheduler/jobs/<jobId>/replay?workspace=acme" \
    -H "Authorization: Bearer $MCP_TOKEN" | jq .
  ```

### 7.2 Verify `X-Servant-Signature` in your webhook receiver

**Node.js / Express / Next.js Route Handler:**

```ts
import crypto from 'node:crypto';

export function verifyServantWebhook(rawBody: string, signatureHeader: string | null, secret: string): boolean {
  if (!signatureHeader || !secret) return false;
  const expected = `sha256=${crypto.createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex')}`;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(signatureHeader.trim(), 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
```

**Python:**

```python
import hashlib, hmac

def verify_servant_webhook(raw_body: bytes, sig_header: str, secret: str) -> bool:
    if not sig_header or not secret:
        return False
    expected = "sha256=" + hmac.new(secret.encode("utf-8"), raw_body, hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected, sig_header.strip())
```

---

## Tutorial 8 — Drop-In Client (`templates/agent-hub/servant-client.mjs` & TypeScript)

A zero-dependency ESM client is bundled at **`templates/agent-hub/servant-client.mjs`** exporting `ServantClient` (`callServerTool`, `callHubTool`, `readWorkspaceBrief`, `uploadMedia`, `listMedia`, `deleteMedia`, `getStorageInfo`, `presignUpload`, `collectGarbage`, `signMediaUrl`, `listJobs`, `replayJob`) and `verifyServantWebhook`. For TypeScript projects, you can also copy the class below into your backend service or Next.js API routes:

```ts
export interface ServantClientOptions {
  baseServerUrl: string; // e.g. http://localhost:3000
  agentHubUrl: string;   // e.g. http://localhost:3100
  token: string;         // MCP_TOKEN (or MCP_READONLY_TOKEN for read-only callers)
}

export class ServantClient {
  private rpcId = 1;

  constructor(private readonly opts: ServantClientOptions) {}

  private async mcpCall<T>(targetUrl: string, method: string, params?: Record<string, unknown>): Promise<T> {
    const res = await fetch(`${targetUrl.replace(/\/$/, '')}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.opts.token}`,
        'Content-Type': 'application/json',
        'Mcp-Method': method,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: this.rpcId++, method, params }),
    });
    const json = await res.json();
    if (!res.ok || json.error) {
      const code = json?.error?.data?.code ?? `HTTP_${res.status}`;
      throw new Error(`SERVANT MCP error [${code}]: ${json?.error?.message ?? res.statusText}`);
    }
    return json.result as T;
  }

  async callServerTool<T = unknown>(name: string, args: Record<string, unknown> = {}): Promise<T> {
    const result = await this.mcpCall<{ structuredContent: T; isError?: boolean }>(
      this.opts.baseServerUrl,
      'tools/call',
      { name, arguments: args }
    );
    if (result.isError) throw new Error(`Tool ${name} failed: ${JSON.stringify(result.structuredContent)}`);
    return result.structuredContent;
  }

  async callHubTool<T = unknown>(name: string, args: Record<string, unknown> = {}): Promise<T> {
    const result = await this.mcpCall<{ structuredContent: T; isError?: boolean }>(
      this.opts.agentHubUrl,
      'tools/call',
      { name, arguments: args }
    );
    if (result.isError) throw new Error(`Hub tool ${name} failed: ${JSON.stringify(result.structuredContent)}`);
    return result.structuredContent;
  }

  async readWorkspaceBrief<T = unknown>(workspace = 'default'): Promise<T> {
    const result = await this.mcpCall<{ contents: Array<{ text: string }> }>(
      this.opts.agentHubUrl,
      'resources/read',
      { uri: `servant://workspace/${workspace}/brief` }
    );
    return JSON.parse(result.contents[0].text) as T;
  }

  async uploadMedia(params: {
    workspace?: string;
    path: string;
    contentType: string;
    body: ReadableStream<Uint8Array> | Blob | Uint8Array | Buffer;
    tags?: string[];
    expectedSha256?: string;
  }) {
    const query = new URLSearchParams({
      workspace: params.workspace ?? 'default',
      path: params.path,
    });
    if (params.tags?.length) query.set('tags', params.tags.join(','));
    if (params.expectedSha256) query.set('sha256', params.expectedSha256);

    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.opts.token}`,
      'Content-Type': params.contentType,
    };
    const isStream = typeof ReadableStream !== 'undefined' && params.body instanceof ReadableStream;
    const res = await fetch(`${this.opts.agentHubUrl.replace(/\/$/, '')}/vfs/upload?${query.toString()}`, {
      method: 'POST',
      headers,
      body: params.body as BodyInit,
      ...(isStream ? { duplex: 'half' } : {}),
    } as RequestInit);
    const json = await res.json();
    if (!res.ok) {
      throw new Error(`Upload failed [${json?.error?.code ?? res.status}]: ${json?.error?.message ?? res.statusText}`);
    }
    return json as {
      blobHash: string;
      sizeBytes: number;
      mimeType: string;
      detectedMime: string | null;
      magicVerified: boolean;
      deduplicated: boolean;
      version: number;
      downloadUrl: string | null;
      downloadExpiresAt: string | null;
    };
  }

  async signMediaUrl(workspace: string, filePath: string, ttlSeconds = 300): Promise<{ url: string; expiresAt: string }> {
    return this.callHubTool('vfs_sign_url', { workspace, path: filePath, ttlSeconds });
  }
}
```

---

## Troubleshooting & Quick Reference

| Symptom / Code | Likely Cause | Fix |
| :--- | :--- | :--- |
| `503 MCP_TOKEN_UNCONFIGURED` | No MCP token env vars set | Set `MCP_TOKEN` (and/or `MCP_READONLY_TOKEN`) and restart container |
| `401 UNAUTHORIZED` | Wrong token or missing `Bearer ` prefix | Check token scope (`ADMIN_TOKEN` vs `MCP_TOKEN` vs `PG_ADMIN_TOKEN`) |
| `403 ORIGIN_NOT_ALLOWED` | Browser `Origin` missing from allowlist | Add origin to `MCP_ALLOWED_ORIGINS` or proxy via server route |
| `-32004 READ_ONLY_TOKEN` / `INSUFFICIENT_ROLE` | Caller token rank is too low | Use `MCP_TOKEN` (`operator`) or `PG_ADMIN_TOKEN` (`pg-admin`) |
| `-32602 CONFIRMATION_REQUIRED` | Destructive plugin route omitted `confirm` | Preview with `dry_run: true`, then pass exact `confirm` target name |
| `VERSION_CONFLICT` / `TASK_LEASED` | Concurrent agent edit or active lease | Re-read task, retry with latest `version`, or wait for lease expiry |
| `415 MIME_MISMATCH` | File header disagrees with declared type | Send accurate `Content-Type` / extension matching real file bytes |
| `415 ACTIVE_CONTENT_BLOCKED` | Uploaded HTML/SVG/JS payload | Store sanitized previews separately or upload supported media formats |

## Related Documentation

- [`docs/MULTIMEDIA_STORAGE_GUIDE.md`](./MULTIMEDIA_STORAGE_GUIDE.md) — PostgreSQL `media` schema, storage backends, GC, backups, and per-runtime streaming guidance
- [`docs/media-contract/media-contract.json`](./media-contract/media-contract.json) — Machine-readable multimedia API & security contract
- [`docs/MCP_ECOSYSTEM.md`](./MCP_ECOSYSTEM.md) — Full MCP `2.5.0` & `3.0.0` protocol contract
- [`docs/PG_PLUGIN_ECOSYSTEM_PLAN.md`](./PG_PLUGIN_ECOSYSTEM_PLAN.md) — 3-tier PostgreSQL plugin architecture & benchmarks
- [`docs/AGENT_HUB_V3_PLAN.md`](./AGENT_HUB_V3_PLAN.md) — Agent Hub V3.0 architecture & verification gates
