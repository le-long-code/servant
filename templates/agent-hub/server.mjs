import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AgentStateStore,
  StoreError,
  assertSafeWebhookTarget,
  parseWebhookAllowedHosts,
  resolveStorageBackend,
} from './state-store.mjs';
import {
  HybridVfsStore,
  SHA256_HEX_RE,
  VfsError,
  isActiveWebMime,
  normalizeBaseMime,
  normalizeVfsPath,
  normalizeWorkspace,
  parseHttpRange,
  validateMimeType,
} from './vfs-store.mjs';
import { StorageDriverError, resolveStorageDriver } from './storage-driver.mjs';
import { ZipSecurityError } from './zip-vfs.mjs';

export const PROTOCOL_VERSION = '2026-07-28';
export const SERVER_NAME = 'servant-agent-hub';
export const SERVER_VERSION = '3.0.0';
export const MAX_MCP_BODY_BYTES = 10 * 1024 * 1024; // 10 MiB to support base64 media & ZIP pack imports
const MAX_REST_JSON_BYTES = 64 * 1024;

const WORKSPACE_BRIEF_URI_RE = /^servant:\/\/workspace\/([a-z0-9][a-z0-9_-]{0,48})\/brief$/;
const DOWNLOAD_PATH_RE = /^\/vfs\/download\/([a-f0-9]{64})$/;
const SHARE_PATH_RE = /^\/vfs\/share\/(shr_[a-f0-9]{12})$/;
const JOB_REPLAY_PATH_RE = /^\/scheduler\/jobs\/([a-zA-Z0-9_-]{3,80})\/replay$/;

function canonicalizeValue(value) {
  if (Array.isArray(value)) {
    return value.map(canonicalizeValue);
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      out[key] = canonicalizeValue(value[key]);
    }
    return out;
  }
  return value;
}

function computeToolsSchemaHash(toolDefs) {
  const canonical = toolDefs
    .map((t) => ({ name: t.name, inputSchema: canonicalizeValue(t.inputSchema || {}) }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return crypto.createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex');
}

function constantTimeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) {
    return false;
  }
  const hashA = crypto.createHash('sha256').update(a, 'utf8').digest();
  const hashB = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

function parseOrigins(raw) {
  return String(raw || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseWebhookHosts(raw) {
  return parseWebhookAllowedHosts(raw);
}

function sanitizeDownloadFilename(raw, fallback) {
  const base = path.posix.basename(String(raw || fallback || 'file'));
  const cleaned = base.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120);
  return cleaned || 'file';
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  res.end(body);
}

function jsonRpcSuccess(id, result) {
  return { jsonrpc: '2.0', id: id ?? null, result };
}

function jsonRpcError(id, code, message, data = undefined) {
  const error = { code, message };
  if (data !== undefined) {
    error.data = data;
  }
  return { jsonrpc: '2.0', id: id ?? null, error };
}

function readBodyWithLimit(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let done = false;

    req.on('data', (chunk) => {
      if (done) {
        return;
      }
      total += chunk.length;
      if (total > maxBytes) {
        done = true;
        reject(Object.assign(new Error('Request body too large'), { code: 'PAYLOAD_TOO_LARGE', status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (!done) {
        done = true;
        resolve(Buffer.concat(chunks));
      }
    });

    req.on('error', (err) => {
      if (!done) {
        done = true;
        reject(err);
      }
    });
  });
}

function decodeBase64Strict(raw, fieldName) {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new VfsError('INVALID_BASE64', `${fieldName} must be a non-empty base64 string`, 400);
  }
  const normalized = raw.replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(normalized) || normalized.length % 4 !== 0) {
    throw new VfsError('INVALID_BASE64', `${fieldName} is not valid base64`, 400);
  }
  return Buffer.from(normalized, 'base64');
}

function formatToolResult(data, isError = false) {
  return {
    content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
    structuredContent: data,
    isError,
  };
}

function formatPackRow(row) {
  return {
    workspace: row.workspace,
    packId: row.pack_id,
    mountPath: `/packs/${row.pack_id}/`,
    entryCount: row.entry_count,
    totalBytes: row.total_bytes,
    archiveBytes: row.archive_bytes,
    sha256: row.sha256,
    mountedAt: row.mounted_at,
  };
}

function formatProjectRow(row) {
  if (!row) {
    return null;
  }
  return {
    id: row.id,
    workspace: row.workspace,
    slug: row.slug,
    title: row.title,
    description: row.description,
    goal: row.goal,
    status: row.status,
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function formatApprovalRow(row) {
  if (!row) {
    return null;
  }
  return {
    id: row.id,
    workspace: row.workspace,
    actionKind: row.action_kind,
    summary: row.summary,
    status: row.status,
    requestedBy: row.requested_by,
    resolvedBy: row.resolved_by,
    resolutionReason: row.resolution_reason,
    createdAt: row.created_at,
    resolvedAt: row.resolved_at,
  };
}

function annotations(readOnlyHint, destructiveHint = false, idempotentHint = readOnlyHint, openWorldHint = false) {
  return { readOnlyHint, destructiveHint, idempotentHint, openWorldHint };
}

function buildToolDefinitions() {
  const wsProp = { type: 'string', description: 'Workspace identifier (default: "default").' };
  return [
    {
      name: 'hub_whoami',
      description: 'Return active token role, rotation slot, read-only status, and server scope.',
      annotations: annotations(true, false, true, false),
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'hub_status',
      description: 'Return Agent Hub runtime status, storage backend, uptime, and capabilities.',
      annotations: annotations(true, false, true, false),
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'memory_save',
      description: 'Create or update a persistent memory document indexed with SQLite FTS5.',
      annotations: annotations(false, false, true, false),
      inputSchema: {
        type: 'object',
        required: ['key', 'content'],
        properties: {
          workspace: wsProp,
          key: { type: 'string' },
          title: { type: 'string' },
          content: { type: 'string' },
          tags: { type: 'array', items: { type: 'string' } },
          pinned: { type: 'boolean' },
        },
      },
    },
    {
      name: 'memory_search',
      description: 'Search persistent memories using FTS5 BM25 ranking with pinned items first.',
      annotations: annotations(true, false, true, false),
      inputSchema: {
        type: 'object',
        properties: {
          workspace: wsProp,
          query: { type: 'string' },
          limit: { type: 'integer', minimum: 1, maximum: 100 },
        },
      },
    },
    {
      name: 'memory_get',
      description: 'Fetch a single persistent memory document by workspace and key.',
      annotations: annotations(true, false, true, false),
      inputSchema: {
        type: 'object',
        required: ['key'],
        properties: {
          workspace: wsProp,
          key: { type: 'string' },
        },
      },
    },
    {
      name: 'memory_delete',
      description: 'Delete a persistent memory document and remove it from the FTS5 index.',
      annotations: annotations(false, true, true, false),
      inputSchema: {
        type: 'object',
        required: ['key'],
        properties: {
          workspace: wsProp,
          key: { type: 'string' },
        },
      },
    },
    {
      name: 'vfs_put',
      description: 'Store a text or binary (base64) file in the SHA-256 content-addressed hybrid VFS.',
      annotations: annotations(false, false, true, false),
      inputSchema: {
        type: 'object',
        required: ['path'],
        properties: {
          workspace: wsProp,
          path: { type: 'string' },
          content: { type: 'string', description: 'UTF-8 file content.' },
          contentBase64: { type: 'string', description: 'Base64-encoded binary content.' },
          mimeType: { type: 'string' },
          tags: { type: 'array', items: { type: 'string' } },
          dryRun: { type: 'boolean' },
        },
      },
    },
    {
      name: 'vfs_stat',
      description: 'Inspect metadata for a VFS blob file or a file inside a mounted read-only ZIP pack.',
      annotations: annotations(true, false, true, false),
      inputSchema: {
        type: 'object',
        required: ['path'],
        properties: {
          workspace: wsProp,
          path: { type: 'string' },
        },
      },
    },
    {
      name: 'vfs_list',
      description: 'List mutable VFS files and read-only mounted ZIP pack entries in a workspace.',
      annotations: annotations(true, false, true, false),
      inputSchema: {
        type: 'object',
        properties: {
          workspace: wsProp,
          prefix: { type: 'string' },
          includePacks: { type: 'boolean' },
          limit: { type: 'integer', minimum: 1, maximum: 500 },
        },
      },
    },
    {
      name: 'vfs_read_text',
      description: 'Read UTF-8 text from a VFS file or directly from a mounted ZIP pack without extraction.',
      annotations: annotations(true, false, true, false),
      inputSchema: {
        type: 'object',
        required: ['path'],
        properties: {
          workspace: wsProp,
          path: { type: 'string' },
          maxBytes: { type: 'integer', minimum: 1, maximum: 1048576 },
        },
      },
    },
    {
      name: 'vfs_sign_url',
      description: 'Generate a short-lived HMAC-signed download URL supporting HTTP Range streaming.',
      annotations: annotations(true, false, false, false),
      inputSchema: {
        type: 'object',
        required: ['path'],
        properties: {
          workspace: wsProp,
          path: { type: 'string' },
          ttlSeconds: { type: 'integer', minimum: 10, maximum: 86400 },
        },
      },
    },
    {
      name: 'vfs_delete',
      description: 'Soft-delete a mutable file from the workspace VFS (read-only /packs entries rejected).',
      annotations: annotations(false, true, true, false),
      inputSchema: {
        type: 'object',
        required: ['path'],
        properties: {
          workspace: wsProp,
          path: { type: 'string' },
        },
      },
    },
    {
      name: 'vfs_mount_zip',
      description: 'Validate and mount an immutable read-only ZIP archive at /packs/<packId>/ with zero extraction.',
      annotations: annotations(false, false, true, false),
      inputSchema: {
        type: 'object',
        required: ['packId', 'archiveBase64'],
        properties: {
          workspace: wsProp,
          packId: { type: 'string' },
          archiveBase64: { type: 'string' },
          dryRun: { type: 'boolean' },
        },
      },
    },
    {
      name: 'vfs_unmount_zip',
      description: 'Unmount and remove a read-only ZIP pack from a workspace.',
      annotations: annotations(false, true, true, false),
      inputSchema: {
        type: 'object',
        required: ['packId'],
        properties: {
          workspace: wsProp,
          packId: { type: 'string' },
        },
      },
    },
    {
      name: 'vfs_list_packs',
      description: 'List all read-only ZIP packs mounted in a workspace.',
      annotations: annotations(true, false, true, false),
      inputSchema: {
        type: 'object',
        properties: { workspace: wsProp },
      },
    },
    {
      name: 'vfs_export_zip',
      description: 'Build a portable ZIP snapshot of workspace VFS files (STORE for media, DEFLATE for text).',
      annotations: annotations(true, false, false, false),
      inputSchema: {
        type: 'object',
        properties: {
          workspace: wsProp,
          prefix: { type: 'string' },
          saveAs: { type: 'string', description: 'Optional VFS path to store the exported snapshot instead of returning large base64.' },
          includeBase64: { type: 'boolean' },
        },
      },
    },
    {
      name: 'vfs_import_zip',
      description: 'Verify and atomically import a ZIP archive or SERVANT snapshot into workspace VFS.',
      annotations: annotations(false, false, false, false),
      inputSchema: {
        type: 'object',
        required: ['archiveBase64'],
        properties: {
          workspace: wsProp,
          archiveBase64: { type: 'string' },
          dryRun: { type: 'boolean' },
        },
      },
    },
    {
      name: 'vfs_changes',
      description: 'Incremental VFS change feed returning monotonic seq:<N> cursor, SHA-256 metadata, and soft-delete tombstones.',
      annotations: annotations(true, false, true, false),
      inputSchema: {
        type: 'object',
        properties: {
          workspace: wsProp,
          prefix: { type: 'string' },
          sinceCursor: { type: 'string', description: 'Optional cursor ("seq:<N>") from previous vfs_changes call.' },
          includeDeleted: { type: 'boolean' },
          limit: { type: 'integer', minimum: 1, maximum: 500 },
        },
      },
    },
    {
      name: 'vfs_stat_batch',
      description: 'Inspect SHA-256 ETag metadata for up to 200 VFS paths in a single round-trip.',
      annotations: annotations(true, false, true, false),
      inputSchema: {
        type: 'object',
        required: ['paths'],
        properties: {
          workspace: wsProp,
          paths: { type: 'array', items: { type: 'string' }, maxItems: 200 },
        },
      },
    },
    {
      name: 'vfs_presign_upload_batch',
      description: 'Generate upload descriptors or S3 SigV4 presigned PUT URLs for up to 50 VFS paths.',
      annotations: annotations(false, false, false, false),
      inputSchema: {
        type: 'object',
        required: ['items'],
        properties: {
          workspace: wsProp,
          ttlSeconds: { type: 'integer', minimum: 30, maximum: 3600 },
          items: {
            type: 'array',
            maxItems: 50,
            items: {
              type: 'object',
              required: ['path'],
              properties: {
                path: { type: 'string' },
                mimeType: { type: 'string' },
                sha256: { type: 'string' },
              },
            },
          },
        },
      },
    },
    {
      name: 'vfs_presign_download_batch',
      description: 'Generate short-lived HMAC-signed download URLs for up to 50 VFS blob paths in one call.',
      annotations: annotations(true, false, false, false),
      inputSchema: {
        type: 'object',
        required: ['paths'],
        properties: {
          workspace: wsProp,
          paths: { type: 'array', items: { type: 'string' }, maxItems: 50 },
          ttlSeconds: { type: 'integer', minimum: 10, maximum: 86400 },
        },
      },
    },
    {
      name: 'vfs_share_create',
      description: 'Create a revocable HMAC-signed share link with expiry, atomic maxDownloads cap, and safe disposition.',
      annotations: annotations(false, false, false, false),
      inputSchema: {
        type: 'object',
        required: ['path'],
        properties: {
          workspace: wsProp,
          path: { type: 'string' },
          expiresInSeconds: { type: 'integer', minimum: 30, maximum: 2592000 },
          maxDownloads: { type: 'integer', minimum: 1, maximum: 100000 },
          disposition: { type: 'string', enum: ['attachment', 'inline'] },
          label: { type: 'string' },
          dryRun: { type: 'boolean' },
        },
      },
    },
    {
      name: 'vfs_share_list',
      description: 'List revocable share links for a workspace.',
      annotations: annotations(true, false, true, false),
      inputSchema: {
        type: 'object',
        properties: {
          workspace: wsProp,
          includeRevoked: { type: 'boolean' },
          limit: { type: 'integer', minimum: 1, maximum: 200 },
        },
      },
    },
    {
      name: 'vfs_share_revoke',
      description: 'Revoke a share link without deleting its underlying deduplicated CAS blob.',
      annotations: annotations(false, true, true, false),
      inputSchema: {
        type: 'object',
        required: ['shareId'],
        properties: {
          workspace: wsProp,
          shareId: { type: 'string' },
        },
      },
    },
    {
      name: 'scheduler_enqueue',
      description: 'Enqueue a durable delayed or recurring job (webhook or internal_note) with optional idempotencyKey.',
      annotations: annotations(false, false, false, true),
      inputSchema: {
        type: 'object',
        required: ['target'],
        properties: {
          workspace: wsProp,
          idempotencyKey: { type: 'string' },
          kind: { type: 'string', enum: ['webhook', 'internal_note'] },
          target: { type: 'string' },
          payload: { type: 'object' },
          runAt: { type: 'string' },
          intervalSeconds: { type: 'integer', minimum: 10 },
          maxAttempts: { type: 'integer', minimum: 1, maximum: 10 },
        },
      },
    },
    {
      name: 'scheduler_list',
      description: 'List scheduled jobs in a workspace filtered optionally by status.',
      annotations: annotations(true, false, true, false),
      inputSchema: {
        type: 'object',
        properties: {
          workspace: wsProp,
          status: { type: 'string' },
          limit: { type: 'integer', minimum: 1, maximum: 200 },
        },
      },
    },
    {
      name: 'scheduler_cancel',
      description: 'Cancel a pending or leased job by ID.',
      annotations: annotations(false, false, true, false),
      inputSchema: {
        type: 'object',
        required: ['jobId'],
        properties: {
          workspace: wsProp,
          jobId: { type: 'string' },
        },
      },
    },
    {
      name: 'scheduler_tick',
      description: 'Process due scheduled jobs with lease claiming, retries, backoff, and HMAC-signed webhooks.',
      annotations: annotations(false, false, false, true),
      inputSchema: {
        type: 'object',
        properties: {
          maxJobs: { type: 'integer', minimum: 1, maximum: 50 },
        },
      },
    },
    {
      name: 'cms_project_upsert',
      description: 'Create or update a CMS project within a workspace.',
      annotations: annotations(false, false, true, false),
      inputSchema: {
        type: 'object',
        required: ['slug', 'title'],
        properties: {
          workspace: wsProp,
          slug: { type: 'string' },
          title: { type: 'string' },
          description: { type: 'string' },
          goal: { type: 'string' },
          status: { type: 'string', enum: ['active', 'paused', 'archived'] },
        },
      },
    },
    {
      name: 'cms_project_list',
      description: 'List CMS projects in a workspace.',
      annotations: annotations(true, false, true, false),
      inputSchema: {
        type: 'object',
        properties: { workspace: wsProp },
      },
    },
    {
      name: 'cms_task_create',
      description: 'Create a CMS task attached to a project slug.',
      annotations: annotations(false, false, false, false),
      inputSchema: {
        type: 'object',
        required: ['projectSlug', 'title'],
        properties: {
          workspace: wsProp,
          projectSlug: { type: 'string' },
          title: { type: 'string' },
          body: { type: 'string' },
          priority: { type: 'integer', minimum: 0, maximum: 4 },
          artifactPaths: { type: 'array', items: { type: 'string' } },
        },
      },
    },
    {
      name: 'cms_task_claim',
      description: 'Acquire an exclusive time-bounded lease on a CMS task for an agent.',
      annotations: annotations(false, false, false, false),
      inputSchema: {
        type: 'object',
        required: ['taskId', 'agentId'],
        properties: {
          workspace: wsProp,
          taskId: { type: 'string' },
          agentId: { type: 'string' },
          leaseSeconds: { type: 'integer', minimum: 30, maximum: 3600 },
        },
      },
    },
    {
      name: 'cms_task_update',
      description: 'Update a CMS task with optimistic locking via expectedVersion.',
      annotations: annotations(false, false, false, false),
      inputSchema: {
        type: 'object',
        required: ['taskId'],
        properties: {
          workspace: wsProp,
          taskId: { type: 'string' },
          expectedVersion: { type: 'integer', minimum: 1 },
          status: { type: 'string', enum: ['todo', 'in_progress', 'blocked', 'review', 'done'] },
          title: { type: 'string' },
          body: { type: 'string' },
          artifactPaths: { type: 'array', items: { type: 'string' } },
          releaseLease: { type: 'boolean' },
        },
      },
    },
    {
      name: 'cms_task_list',
      description: 'List CMS tasks in a workspace filtered optionally by status.',
      annotations: annotations(true, false, true, false),
      inputSchema: {
        type: 'object',
        properties: {
          workspace: wsProp,
          status: { type: 'string' },
          limit: { type: 'integer', minimum: 1, maximum: 200 },
        },
      },
    },
    {
      name: 'cms_comment_add',
      description: 'Append a comment to a CMS task.',
      annotations: annotations(false, false, false, false),
      inputSchema: {
        type: 'object',
        required: ['taskId', 'body'],
        properties: {
          workspace: wsProp,
          taskId: { type: 'string' },
          author: { type: 'string' },
          body: { type: 'string' },
        },
      },
    },
    {
      name: 'cms_approval_request',
      description: 'Submit a human-in-the-loop approval request for a high-impact action.',
      annotations: annotations(false, false, false, false),
      inputSchema: {
        type: 'object',
        required: ['actionKind', 'summary'],
        properties: {
          workspace: wsProp,
          actionKind: { type: 'string' },
          summary: { type: 'string' },
          payload: { type: 'object' },
          requestedBy: { type: 'string' },
        },
      },
    },
    {
      name: 'cms_approval_resolve',
      description: 'Approve or reject a pending human-in-the-loop approval request.',
      annotations: annotations(false, false, true, false),
      inputSchema: {
        type: 'object',
        required: ['approvalId', 'decision'],
        properties: {
          workspace: wsProp,
          approvalId: { type: 'string' },
          decision: { type: 'string', enum: ['approved', 'rejected'] },
          resolvedBy: { type: 'string' },
          reason: { type: 'string' },
        },
      },
    },
    {
      name: 'cms_activity_tail',
      description: 'Read recent append-only audit log entries for a workspace.',
      annotations: annotations(true, false, true, false),
      inputSchema: {
        type: 'object',
        properties: {
          workspace: wsProp,
          limit: { type: 'integer', minimum: 1, maximum: 200 },
        },
      },
    },
    {
      name: 'cms_workspace_brief',
      description: 'Return a compact workspace context brief (projects, blockers, leases, approvals, memories, files, packs).',
      annotations: annotations(true, false, true, false),
      inputSchema: {
        type: 'object',
        properties: { workspace: wsProp },
      },
    },
  ];
}

export function createAgentHubServer(options = {}) {
  const env = options.env || process.env;
  const dataDir = options.dataDir || env.DATA_DIR || path.join(process.cwd(), 'data');
  const port = Number(options.port ?? env.PORT ?? 3100);
  const host = options.host || '0.0.0.0';
  const startedAt = Date.now();

  const mcpToken = String(options.mcpToken ?? env.MCP_TOKEN ?? '').trim();
  const mcpTokenPrevious = String(options.mcpTokenPrevious ?? env.MCP_TOKEN_PREVIOUS ?? '').trim();
  const mcpReadonlyToken = String(options.mcpReadonlyToken ?? env.MCP_READONLY_TOKEN ?? '').trim();
  const allowedOrigins = options.allowedOrigins || parseOrigins(env.MCP_ALLOWED_ORIGINS);
  const webhookAllowedHosts = options.webhookAllowedHosts || parseWebhookHosts(env.WEBHOOK_ALLOWED_HOSTS);
  const publicBaseUrl = String(options.publicBaseUrl ?? env.PUBLIC_BASE_URL ?? '').trim();

  // Fail closed when external Postgres is selected without an injected adapter.
  const backendInfo = resolveStorageBackend(env);
  if (backendInfo.backend === 'postgres' && !options.stateStore) {
    throw new StoreError(
      'POSTGRES_ADAPTER_REQUIRED',
      'DATABASE_URL selects PostgreSQL, but this zero-dependency container bundles node:sqlite only. Unset DATABASE_URL or inject a PostgreSQL stateStore adapter.',
      503
    );
  }

  const signingSecret = String(
    options.signingSecret ?? env.VFS_SIGNING_SECRET ?? crypto.randomBytes(32).toString('hex')
  ).trim();
  const webhookSecret = String(options.webhookSecret ?? env.WEBHOOK_SECRET ?? '').trim();

  const dnsLookup = typeof options.dnsLookup === 'function' ? options.dnsLookup : null;
  const stateStore =
    options.stateStore ||
    new AgentStateStore({
      dataDir,
      dbPath: options.dbPath,
      webhookSecret,
      webhookAllowedHosts,
      dnsLookup,
    });
  const ownsStateStore = !options.stateStore;

  const vfsStore =
    options.vfsStore ||
    new HybridVfsStore({
      dataDir,
      stateStore,
      signingSecret,
      maxFileBytes: options.maxFileBytes,
      workspaceQuotaBytes: options.workspaceQuotaBytes,
      zipLimits: options.zipLimits,
    });

  const storageDriver =
    options.storageDriver ||
    resolveStorageDriver(env, { blobsDir: vfsStore.blobsDir });

  const jobExecutor = options.jobExecutor || null;
  const schedulerIntervalSeconds = Number(options.schedulerIntervalSeconds ?? env.SCHEDULER_INTERVAL_SECONDS ?? 0);
  let schedulerTimer = null;

  const tools = buildToolDefinitions();
  const toolMap = new Map(tools.map((t) => [t.name, t]));
  const toolsSchemaHash = computeToolsSchemaHash(tools);

  function buildPresignUploadDescriptor({ workspace, filePath, mimeType, sha256, ttlSeconds = 300 }) {
    const ws = normalizeWorkspace(workspace || 'default');
    const cleanPath = normalizeVfsPath(filePath);
    if (cleanPath.startsWith('packs/')) {
      throw new VfsError('READ_ONLY_MOUNT', 'Cannot upload into read-only /packs mount namespace', 403);
    }
    const resolvedMime = validateMimeType(mimeType, cleanPath);
    if (isActiveWebMime(resolvedMime)) {
      throw new VfsError(
        'ACTIVE_CONTENT_BLOCKED',
        `Active web MIME type is blocked for multimedia upload: ${normalizeBaseMime(resolvedMime)}`,
        415
      );
    }
    const normalizedSha = String(sha256 || '').trim().toLowerCase();
    if (normalizedSha && !SHA256_HEX_RE.test(normalizedSha)) {
      throw new VfsError('INVALID_BLOB_HASH', 'sha256 must be a 64-character lowercase hex digest', 400);
    }
    const boundedTtl = Math.max(30, Math.min(3600, Number(ttlSeconds) || 300));

    if (storageDriver.kind === 's3') {
      // Always stage presigned uploads under a fresh UUID key so clients cannot overwrite verified CAS blobs.
      const safeName = path.posix.basename(cleanPath).replace(/[^a-zA-Z0-9._-]/g, '_');
      const objectKey = `staging/${ws}/${crypto.randomUUID()}-${safeName}`;
      const presigned = storageDriver.presignPutUrl({ key: objectKey, expiresSeconds: boundedTtl });
      return {
        driver: 's3',
        presignSupported: true,
        workspace: ws,
        path: cleanPath,
        mimeType: resolvedMime,
        uploadMethod: 'PUT',
        uploadUrl: presigned.url,
        objectKey: presigned.key,
        bucket: presigned.bucket,
        expiresAt: presigned.expiresAt,
        signedHeaders: presigned.signedHeaders,
      };
    }

    const qs = new URLSearchParams({ workspace: ws, path: cleanPath, mime: resolvedMime });
    if (normalizedSha) qs.set('sha256', normalizedSha);
    const relUrl = `/vfs/upload?${qs.toString()}`;
    return {
      driver: 'local-cas',
      presignSupported: false,
      workspace: ws,
      path: cleanPath,
      mimeType: resolvedMime,
      uploadMethod: 'POST',
      uploadUrl: publicBaseUrl ? `${publicBaseUrl.replace(/\/$/, '')}${relUrl}` : relUrl,
      requiresBearerAuth: true,
      note: 'Configure S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY_ID, and S3_SECRET_ACCESS_KEY for direct S3 SigV4 presigned uploads.',
    };
  }

  function getQuotasPayload() {
    return {
      service: SERVER_NAME,
      version: SERVER_VERSION,
      protocolVersion: PROTOCOL_VERSION,
      toolsCount: tools.length,
      toolsSchemaHash,
      tools_schema_hash: toolsSchemaHash,
      ...vfsStore.getQuotas(),
    };
  }

  function getStatusPayload() {
    return {
      service: SERVER_NAME,
      version: SERVER_VERSION,
      protocolVersion: PROTOCOL_VERSION,
      backend: backendInfo.backend,
      backendNote: backendInfo.note,
      mediaStorageDriver: storageDriver.kind,
      uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
      toolCount: tools.length,
      toolsSchemaHash,
      tools_schema_hash: toolsSchemaHash,
      signingConfigured: Boolean(vfsStore.signingSecret),
      webhookSigningConfigured: Boolean(webhookSecret),
      schedulerIntervalSeconds: schedulerIntervalSeconds > 0 ? schedulerIntervalSeconds : 0,
      timestamp: new Date().toISOString(),
    };
  }

  function authenticate(req) {
    if (!mcpToken && !mcpReadonlyToken) {
      return { ok: false, httpStatus: 503, rpcCode: -32003, code: 'MCP_TOKEN_UNCONFIGURED', message: 'Neither MCP_TOKEN nor MCP_READONLY_TOKEN is configured' };
    }
    const authHeader = String(req.headers.authorization || '').trim();
    const spaceIdx = authHeader.search(/\s/);
    if (spaceIdx === -1 || authHeader.slice(0, spaceIdx).toLowerCase() !== 'bearer') {
      return { ok: false, httpStatus: 401, rpcCode: -32001, code: 'UNAUTHORIZED', message: 'Missing or invalid Bearer token' };
    }
    const provided = authHeader.slice(spaceIdx + 1).trim();
    if (!provided) {
      return { ok: false, httpStatus: 401, rpcCode: -32001, code: 'UNAUTHORIZED', message: 'Missing or invalid Bearer token' };
    }
    if (mcpToken && constantTimeEqual(provided, mcpToken)) {
      return { ok: true, role: 'operator', readOnly: false, rotationSlot: 'current' };
    }
    if (mcpTokenPrevious && constantTimeEqual(provided, mcpTokenPrevious)) {
      return { ok: true, role: 'operator', readOnly: false, rotationSlot: 'previous' };
    }
    if (mcpReadonlyToken && constantTimeEqual(provided, mcpReadonlyToken)) {
      return { ok: true, role: 'readonly', readOnly: true, rotationSlot: 'readonly' };
    }
    return { ok: false, httpStatus: 401, rpcCode: -32001, code: 'UNAUTHORIZED', message: 'Invalid Bearer token' };
  }

  function checkOrigin(req) {
    const origin = String(req.headers.origin || '').trim();
    if (!origin) {
      return true;
    }
    if (allowedOrigins.length === 0) {
      return false;
    }
    return allowedOrigins.includes(origin);
  }

  async function callTool(name, args, auth) {
    const tool = toolMap.get(name);
    if (!tool) {
      return { rpcError: { code: -32602, message: `Unknown tool: ${name}`, data: { code: 'INVALID_PARAMS' } } };
    }
    const a = args && typeof args === 'object' ? args : {};
    const requiresWrite = !tool.annotations.readOnlyHint || (name === 'vfs_export_zip' && Boolean(a.saveAs));
    if (auth.readOnly && requiresWrite) {
      return {
        rpcError: {
          code: -32004,
          message: `Read-only token cannot invoke mutating tool: ${name}`,
          data: { code: 'READ_ONLY_TOKEN', tool: name },
        },
      };
    }

    const actor = `${auth.role}:${auth.rotationSlot}`;

    try {
      switch (name) {
        case 'hub_whoami':
          return {
            result: formatToolResult({
              role: auth.role,
              readOnly: auth.readOnly,
              rotationSlot: auth.rotationSlot,
              server: SERVER_NAME,
              version: SERVER_VERSION,
              protocolVersion: PROTOCOL_VERSION,
              toolCount: tools.length,
              toolsSchemaHash,
              tools_schema_hash: toolsSchemaHash,
            }),
          };

        case 'hub_status':
          return { result: formatToolResult(getStatusPayload()) };

        case 'memory_save': {
          const ws = normalizeWorkspace(a.workspace);
          const doc = stateStore.saveMemory({
            workspace: ws,
            key: a.key,
            title: a.title,
            content: a.content,
            tags: a.tags,
            pinned: Boolean(a.pinned),
            actor,
          });
          return { result: formatToolResult(doc) };
        }

        case 'memory_search': {
          const ws = normalizeWorkspace(a.workspace);
          const items = stateStore.searchMemories({
            workspace: ws,
            query: a.query || '',
            limit: a.limit ?? 20,
          });
          return { result: formatToolResult({ workspace: ws, count: items.length, items }) };
        }

        case 'memory_get': {
          const ws = normalizeWorkspace(a.workspace);
          const doc = stateStore.getMemory(ws, a.key);
          if (!doc) {
            return { result: formatToolResult({ error: { code: 'NOT_FOUND', message: `Memory not found: ${a.key}` } }, true) };
          }
          return { result: formatToolResult(doc) };
        }

        case 'memory_delete': {
          const ws = normalizeWorkspace(a.workspace);
          const deleted = stateStore.deleteMemory(ws, a.key, actor);
          return { result: formatToolResult({ workspace: ws, key: a.key, deleted }) };
        }

        case 'vfs_put': {
          const data =
            typeof a.contentBase64 === 'string'
              ? decodeBase64Strict(a.contentBase64, 'contentBase64')
              : Buffer.from(String(a.content ?? ''), 'utf8');
          const res = vfsStore.putFile({
            workspace: a.workspace,
            filePath: a.path,
            data,
            mimeType: a.mimeType,
            tags: a.tags,
            owner: actor,
            dryRun: Boolean(a.dryRun),
          });
          return { result: formatToolResult(res) };
        }

        case 'vfs_stat': {
          const info = vfsStore.statFile(a.workspace, a.path);
          if (!info) {
            return { result: formatToolResult({ error: { code: 'NOT_FOUND', message: `File not found: ${a.path}` } }, true) };
          }
          return { result: formatToolResult(info) };
        }

        case 'vfs_list': {
          const listing = vfsStore.listFiles({
            workspace: a.workspace,
            prefix: a.prefix || '',
            includePacks: a.includePacks !== false,
            limit: a.limit ?? 100,
          });
          return { result: formatToolResult(listing) };
        }

        case 'vfs_read_text': {
          const res = vfsStore.readText(a.workspace, a.path, a.maxBytes ?? 256 * 1024);
          return { result: formatToolResult(res) };
        }

        case 'vfs_sign_url': {
          const ws = normalizeWorkspace(a.workspace);
          const info = vfsStore.statFile(ws, a.path);
          if (!info) {
            return { result: formatToolResult({ error: { code: 'NOT_FOUND', message: `File not found: ${a.path}` } }, true) };
          }
          if (info.source !== 'blob') {
            return {
              result: formatToolResult(
                { error: { code: 'UNSUPPORTED_SOURCE', message: 'Signed URLs are supported for content-addressed VFS blobs only' } },
                true
              ),
            };
          }
          const signed = vfsStore.signDownloadUrl({
            workspace: ws,
            blobHash: info.blobHash,
            mimeType: info.mimeType,
            fileName: path.posix.basename(info.path),
            ttlSeconds: a.ttlSeconds ?? 300,
            baseUrl: publicBaseUrl,
          });
          return { result: formatToolResult(signed) };
        }

        case 'vfs_delete': {
          const res = vfsStore.deleteFile(a.workspace, a.path, actor);
          return { result: formatToolResult(res) };
        }

        case 'vfs_mount_zip': {
          const zipBuffer = decodeBase64Strict(a.archiveBase64, 'archiveBase64');
          const res = vfsStore.mountZipPack({
            workspace: a.workspace,
            packId: a.packId,
            zipBuffer,
            actor,
            dryRun: Boolean(a.dryRun),
          });
          return { result: formatToolResult(a.dryRun ? res : { ...formatPackRow(res), mountPath: res.mountPath }) };
        }

        case 'vfs_unmount_zip': {
          const res = vfsStore.unmountZipPack(a.workspace, a.packId, actor);
          return { result: formatToolResult(res) };
        }

        case 'vfs_list_packs': {
          const ws = normalizeWorkspace(a.workspace);
          const packs = stateStore.listVfsPacks(ws).map(formatPackRow);
          return { result: formatToolResult({ workspace: ws, count: packs.length, packs }) };
        }

        case 'vfs_export_zip': {
          const exported = vfsStore.exportWorkspaceZip({
            workspace: a.workspace,
            prefix: a.prefix || '',
          });
          const payload = {
            workspace: exported.workspace,
            fileCount: exported.fileCount,
            archiveBytes: exported.archiveBytes,
            sha256: exported.sha256,
            manifest: exported.manifest,
          };
          if (a.saveAs) {
            const saved = vfsStore.putFile({
              workspace: exported.workspace,
              filePath: a.saveAs,
              data: exported.zipBuffer,
              mimeType: 'application/zip',
              tags: ['snapshot'],
              owner: actor,
            });
            payload.savedAs = saved.path;
            payload.savedBlobHash = saved.blobHash;
          }
          if (a.includeBase64 !== false && (!a.saveAs || a.includeBase64 === true)) {
            payload.archiveBase64 = exported.zipBuffer.toString('base64');
          }
          return { result: formatToolResult(payload) };
        }

        case 'vfs_import_zip': {
          const zipBuffer = decodeBase64Strict(a.archiveBase64, 'archiveBase64');
          const res = vfsStore.importWorkspaceZip({
            workspace: a.workspace,
            zipBuffer,
            actor,
            dryRun: Boolean(a.dryRun),
          });
          return { result: formatToolResult(res) };
        }

        case 'vfs_changes': {
          const out = vfsStore.listChanges({
            workspace: a.workspace,
            prefix: a.prefix || '',
            sinceCursor: a.sinceCursor ?? '',
            includeDeleted: a.includeDeleted !== false,
            limit: a.limit ?? 100,
          });
          return { result: formatToolResult(out) };
        }

        case 'vfs_stat_batch': {
          const out = vfsStore.statFilesBatch({
            workspace: a.workspace,
            paths: a.paths,
          });
          return { result: formatToolResult(out) };
        }

        case 'vfs_presign_upload_batch': {
          if (!Array.isArray(a.items)) {
            throw new VfsError('INVALID_REQUEST', 'items must be an array', 400);
          }
          if (a.items.length > 50) {
            throw new VfsError('TOO_MANY_ITEMS', 'vfs_presign_upload_batch supports at most 50 items per call', 400);
          }
          const ws = normalizeWorkspace(a.workspace || 'default');
          const results = a.items.map((item) => {
            try {
              return {
                ok: true,
                ...buildPresignUploadDescriptor({
                  workspace: ws,
                  filePath: item?.path,
                  mimeType: item?.mimeType,
                  sha256: item?.sha256,
                  ttlSeconds: a.ttlSeconds ?? 300,
                }),
              };
            } catch (err) {
              return {
                ok: false,
                path: String(item?.path ?? ''),
                error: err instanceof VfsError ? err.code : 'PRESIGN_FAILED',
                message: err?.message || 'Failed to prepare upload descriptor',
              };
            }
          });
          return { result: formatToolResult({ workspace: ws, count: results.length, items: results }) };
        }

        case 'vfs_presign_download_batch': {
          if (!Array.isArray(a.paths)) {
            throw new VfsError('INVALID_PATHS', 'paths must be an array', 400);
          }
          if (a.paths.length > 50) {
            throw new VfsError('TOO_MANY_PATHS', 'vfs_presign_download_batch supports at most 50 paths per call', 400);
          }
          const ws = normalizeWorkspace(a.workspace || 'default');
          const ttlSeconds = a.ttlSeconds ?? 300;
          const items = a.paths.map((rawPath) => {
            try {
              const info = vfsStore.statFile(ws, rawPath);
              if (!info) {
                return { ok: false, path: String(rawPath ?? ''), error: 'NOT_FOUND' };
              }
              if (info.source !== 'blob') {
                return { ok: false, path: info.path, error: 'UNSUPPORTED_SOURCE' };
              }
              const signed = vfsStore.signDownloadUrl({
                workspace: ws,
                blobHash: info.blobHash,
                mimeType: info.mimeType,
                fileName: path.posix.basename(info.path),
                ttlSeconds,
                baseUrl: publicBaseUrl,
              });
              return { ok: true, path: info.path, sha256: info.blobHash, etag: `"sha256-${info.blobHash}"`, ...signed };
            } catch (err) {
              return {
                ok: false,
                path: String(rawPath ?? ''),
                error: err instanceof VfsError ? err.code : 'SIGN_FAILED',
              };
            }
          });
          return { result: formatToolResult({ workspace: ws, count: items.length, items }) };
        }

        case 'vfs_share_create': {
          const share = vfsStore.createShare({
            workspace: a.workspace,
            filePath: a.path,
            expiresInSeconds: a.expiresInSeconds ?? 3600,
            maxDownloads: a.maxDownloads ?? null,
            disposition: a.disposition || 'attachment',
            label: a.label || '',
            createdBy: actor,
            baseUrl: publicBaseUrl,
            dryRun: Boolean(a.dryRun),
          });
          return { result: formatToolResult(share) };
        }

        case 'vfs_share_list': {
          const out = vfsStore.listShares({
            workspace: a.workspace,
            includeRevoked: Boolean(a.includeRevoked),
            limit: a.limit ?? 100,
          });
          return { result: formatToolResult(out) };
        }

        case 'vfs_share_revoke': {
          const out = vfsStore.revokeShare({
            workspace: a.workspace,
            shareId: a.shareId,
            actor,
          });
          return { result: formatToolResult(out) };
        }

        case 'scheduler_enqueue': {
          const ws = normalizeWorkspace(a.workspace);
          const kind = a.kind || 'webhook';
          const target = kind === 'webhook'
            ? await assertSafeWebhookTarget(a.target, { allowedHosts: webhookAllowedHosts, dnsLookup })
            : String(a.target || '');
          const job = stateStore.enqueueJob({
            workspace: ws,
            idempotencyKey: a.idempotencyKey || null,
            kind,
            target,
            payload: a.payload || {},
            runAt: a.runAt || null,
            intervalSeconds: a.intervalSeconds || null,
            maxAttempts: a.maxAttempts ?? 3,
            actor,
          });
          return { result: formatToolResult(job) };
        }

        case 'scheduler_list': {
          const ws = normalizeWorkspace(a.workspace);
          const jobs = stateStore.listJobs(ws, a.status || null, a.limit ?? 50);
          return { result: formatToolResult({ workspace: ws, count: jobs.length, jobs }) };
        }

        case 'scheduler_cancel': {
          const ws = normalizeWorkspace(a.workspace);
          const cancelled = stateStore.cancelJob(ws, a.jobId, actor);
          return { result: formatToolResult({ workspace: ws, jobId: a.jobId, cancelled }) };
        }

        case 'scheduler_tick': {
          const out = await stateStore.tickDueJobs({
            maxJobs: a.maxJobs ?? 10,
            executor: jobExecutor,
          });
          return { result: formatToolResult(out) };
        }

        case 'cms_project_upsert': {
          const ws = normalizeWorkspace(a.workspace);
          const proj = stateStore.upsertProject({
            workspace: ws,
            slug: a.slug,
            title: a.title,
            description: a.description || '',
            goal: a.goal || '',
            status: a.status || 'active',
            actor,
          });
          return { result: formatToolResult(formatProjectRow(proj)) };
        }

        case 'cms_project_list': {
          const ws = normalizeWorkspace(a.workspace);
          const projects = stateStore.listProjects(ws).map(formatProjectRow);
          return { result: formatToolResult({ workspace: ws, count: projects.length, projects }) };
        }

        case 'cms_task_create': {
          const ws = normalizeWorkspace(a.workspace);
          const task = stateStore.createTask({
            workspace: ws,
            projectSlug: a.projectSlug,
            title: a.title,
            body: a.body || '',
            priority: a.priority ?? 2,
            artifactPaths: a.artifactPaths || [],
            actor,
          });
          return { result: formatToolResult(task) };
        }

        case 'cms_task_claim': {
          const ws = normalizeWorkspace(a.workspace);
          const task = stateStore.claimTask({
            workspace: ws,
            taskId: a.taskId,
            agentId: a.agentId,
            leaseSeconds: a.leaseSeconds ?? 300,
          });
          return { result: formatToolResult(task) };
        }

        case 'cms_task_update': {
          const ws = normalizeWorkspace(a.workspace);
          const task = stateStore.updateTask({
            workspace: ws,
            taskId: a.taskId,
            expectedVersion: a.expectedVersion,
            status: a.status,
            title: a.title,
            body: a.body,
            artifactPaths: a.artifactPaths,
            releaseLease: Boolean(a.releaseLease),
            actor,
          });
          return { result: formatToolResult(task) };
        }

        case 'cms_task_list': {
          const ws = normalizeWorkspace(a.workspace);
          const tasks = stateStore.listTasks(ws, a.status || null, a.limit ?? 50);
          return { result: formatToolResult({ workspace: ws, count: tasks.length, tasks }) };
        }

        case 'cms_comment_add': {
          const ws = normalizeWorkspace(a.workspace);
          const comment = stateStore.addComment({
            workspace: ws,
            taskId: a.taskId,
            author: a.author || actor,
            body: a.body,
          });
          return { result: formatToolResult(comment) };
        }

        case 'cms_approval_request': {
          const ws = normalizeWorkspace(a.workspace);
          const approval = stateStore.requestApproval({
            workspace: ws,
            actionKind: a.actionKind,
            summary: a.summary,
            payload: a.payload || {},
            requestedBy: a.requestedBy || actor,
          });
          return { result: formatToolResult(approval) };
        }

        case 'cms_approval_resolve': {
          const ws = normalizeWorkspace(a.workspace);
          const resolved = stateStore.resolveApproval({
            workspace: ws,
            approvalId: a.approvalId,
            decision: a.decision,
            resolvedBy: a.resolvedBy || actor,
            reason: a.reason || '',
          });
          return { result: formatToolResult(formatApprovalRow(resolved)) };
        }

        case 'cms_activity_tail': {
          const ws = normalizeWorkspace(a.workspace);
          const entries = stateStore.listActivity(ws, a.limit ?? 30);
          return { result: formatToolResult({ workspace: ws, count: entries.length, entries }) };
        }

        case 'cms_workspace_brief': {
          const ws = normalizeWorkspace(a.workspace);
          const brief = stateStore.getWorkspaceBrief(ws);
          brief.storageBackend = backendInfo.backend;
          return { result: formatToolResult(brief) };
        }

        default:
          return { rpcError: { code: -32602, message: `Unknown tool: ${name}` } };
      }
    } catch (err) {
      if (err instanceof StoreError || err instanceof VfsError || err instanceof ZipSecurityError) {
        return {
          result: formatToolResult(
            {
              error: {
                code: err.code || 'TOOL_ERROR',
                message: err.message,
                status: err.status || 400,
              },
            },
            true
          ),
        };
      }
      return {
        result: formatToolResult(
          {
            error: {
              code: 'INTERNAL_ERROR',
              message: err?.message || 'Unexpected internal error',
              status: 500,
            },
          },
          true
        ),
      };
    }
  }

  function handleResourceRead(uri) {
    if (uri === 'servant://hub/status') {
      const payload = getStatusPayload();
      return {
        contents: [
          {
            uri,
            mimeType: 'application/json',
            text: JSON.stringify(payload, null, 2),
          },
        ],
      };
    }
    if (uri === 'servant://hub/quotas') {
      const payload = getQuotasPayload();
      return {
        contents: [
          {
            uri,
            mimeType: 'application/json',
            text: JSON.stringify(payload, null, 2),
          },
        ],
      };
    }
    const briefMatch = WORKSPACE_BRIEF_URI_RE.exec(String(uri || ''));
    if (briefMatch) {
      const ws = normalizeWorkspace(briefMatch[1]);
      const payload = stateStore.getWorkspaceBrief(ws);
      payload.storageBackend = backendInfo.backend;
      return {
        contents: [
          {
            uri,
            mimeType: 'application/json',
            text: JSON.stringify(payload, null, 2),
          },
        ],
      };
    }
    return null;
  }

  async function handleMcpRequest(req, res) {
    const mcpHeaders = { 'MCP-Protocol-Version': PROTOCOL_VERSION };
    if (req.method !== 'POST') {
      return sendJson(res, 405, jsonRpcError(null, -32600, 'Method not allowed; use POST', { code: 'METHOD_NOT_ALLOWED' }), {
        ...mcpHeaders,
        Allow: 'POST',
      });
    }

    if (!checkOrigin(req)) {
      return sendJson(res, 403, jsonRpcError(null, -32002, 'Origin not allowed', { code: 'ORIGIN_NOT_ALLOWED' }), mcpHeaders);
    }

    const auth = authenticate(req);
    if (!auth.ok) {
      return sendJson(res, auth.httpStatus, jsonRpcError(null, auth.rpcCode, auth.message, { code: auth.code }), mcpHeaders);
    }

    let rawBuf;
    try {
      rawBuf = await readBodyWithLimit(req, MAX_MCP_BODY_BYTES);
    } catch (err) {
      if (err?.code === 'PAYLOAD_TOO_LARGE') {
        return sendJson(res, 413, jsonRpcError(null, -32600, 'Request body exceeds 10 MiB limit', { code: 'PAYLOAD_TOO_LARGE' }), mcpHeaders);
      }
      return sendJson(res, 400, jsonRpcError(null, -32600, 'Failed reading request body', { code: 'INVALID_REQUEST' }), mcpHeaders);
    }

    let body;
    try {
      body = JSON.parse(rawBuf.toString('utf8'));
    } catch {
      return sendJson(res, 400, jsonRpcError(null, -32700, 'Parse error: invalid JSON', { code: 'PARSE_ERROR' }), mcpHeaders);
    }

    if (Array.isArray(body) || !body || typeof body !== 'object' || body.jsonrpc !== '2.0' || typeof body.method !== 'string') {
      return sendJson(res, 400, jsonRpcError(null, -32600, 'Invalid JSON-RPC 2.0 single request object', { code: 'INVALID_REQUEST' }), mcpHeaders);
    }

    const { id, method, params } = body;
    const mirrorMethod = String(req.headers['mcp-method'] || '').trim();
    if (mirrorMethod && mirrorMethod !== method) {
      return sendJson(res, 200, jsonRpcError(id, -32602, 'Mcp-Method header does not match JSON-RPC method', { code: 'INVALID_PARAMS' }), mcpHeaders);
    }

    const mirrorName = String(req.headers['mcp-name'] || '').trim();
    if (mirrorName && (method === 'tools/call' || method === 'resources/read')) {
      const expectedName = method === 'tools/call' ? String(params?.name || '') : String(params?.uri || '');
      if (mirrorName !== expectedName) {
        return sendJson(res, 200, jsonRpcError(id, -32602, 'Mcp-Name header does not match request target', { code: 'INVALID_PARAMS' }), mcpHeaders);
      }
    }

    if (method.startsWith('notifications/') && id === undefined) {
      res.writeHead(202, { ...mcpHeaders, 'Cache-Control': 'no-store' });
      res.end();
      return;
    }

    if (method === 'initialize') {
      return sendJson(
        res,
        200,
        jsonRpcSuccess(id, {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: {
            tools: { listChanged: false },
            resources: { subscribe: false, listChanged: false },
          },
          serverInfo: {
            name: SERVER_NAME,
            version: SERVER_VERSION,
          },
        }),
        mcpHeaders
      );
    }

    if (method === 'notifications/initialized' || method === 'ping') {
      return sendJson(res, 200, jsonRpcSuccess(id, {}), mcpHeaders);
    }

    if (method === 'tools/list') {
      return sendJson(res, 200, jsonRpcSuccess(id, { tools }), mcpHeaders);
    }

    if (method === 'tools/call') {
      const toolName = String(params?.name || '');
      const toolArgs = params?.arguments || {};
      const outcome = await callTool(toolName, toolArgs, auth);
      if (outcome.rpcError) {
        return sendJson(res, 200, jsonRpcError(id, outcome.rpcError.code, outcome.rpcError.message, outcome.rpcError.data), mcpHeaders);
      }
      return sendJson(res, 200, jsonRpcSuccess(id, outcome.result), mcpHeaders);
    }

    if (method === 'resources/list') {
      return sendJson(
        res,
        200,
        jsonRpcSuccess(id, {
          resources: [
            {
              uri: 'servant://hub/status',
              name: 'Agent Hub Status',
              mimeType: 'application/json',
              description: 'Runtime version, storage backend, uptime, and capability summary.',
            },
            {
              uri: 'servant://hub/quotas',
              name: 'Agent Hub Quotas & Sync Capabilities',
              mimeType: 'application/json',
              description: 'Max file size, workspace quota, disallowed extensions, toolsSchemaHash, and sync capability flags.',
            },
            {
              uri: 'servant://workspace/default/brief',
              name: 'Default Workspace Brief',
              mimeType: 'application/json',
              description: 'Compact one-shot context brief for the default workspace.',
            },
          ],
          resourceTemplates: [
            {
              uriTemplate: 'servant://workspace/{workspace}/brief',
              name: 'Workspace Context Brief',
              mimeType: 'application/json',
              description: 'Compact context brief for any workspace.',
            },
          ],
        }),
        mcpHeaders
      );
    }

    if (method === 'resources/read') {
      const uri = String(params?.uri || '');
      const content = handleResourceRead(uri);
      if (!content) {
        return sendJson(res, 200, jsonRpcError(id, -32602, `Unknown resource URI: ${uri}`, { code: 'INVALID_PARAMS' }), mcpHeaders);
      }
      return sendJson(res, 200, jsonRpcSuccess(id, content), mcpHeaders);
    }

    return sendJson(res, 200, jsonRpcError(id, -32601, `Method not found: ${method}`, { code: 'METHOD_NOT_FOUND' }), mcpHeaders);
  }

  async function handleStreamingUpload(req, res, urlObj) {
    if (req.method !== 'POST' && req.method !== 'PUT') {
      return sendJson(res, 405, { error: { code: 'METHOD_NOT_ALLOWED', message: 'Use POST or PUT for streaming uploads' } }, {
        Allow: 'POST, PUT',
      });
    }

    if (!checkOrigin(req)) {
      return sendJson(res, 403, { error: { code: 'ORIGIN_NOT_ALLOWED', message: 'Origin not allowed' } });
    }

    const auth = authenticate(req);
    if (!auth.ok) {
      return sendJson(res, auth.httpStatus, { error: { code: auth.code, message: auth.message } });
    }
    if (auth.readOnly) {
      return sendJson(res, 403, {
        error: { code: 'READ_ONLY_TOKEN', message: 'Read-only token cannot upload media files' },
      });
    }

    const workspace = urlObj.searchParams.get('workspace') || String(req.headers['x-media-workspace'] || 'default');
    const filePath = urlObj.searchParams.get('path') || String(req.headers['x-media-path'] || '');
    const rawQueryMime = urlObj.searchParams.get('mime') || '';
    const rawHeaderMime = String(req.headers['content-type'] || '');
    const headerBaseMime = normalizeBaseMime(rawHeaderMime);
    const mimeType = rawQueryMime
      || (headerBaseMime && headerBaseMime !== 'application/octet-stream' && headerBaseMime !== 'multipart/form-data'
        ? rawHeaderMime
        : undefined);
    const expectedSha256 = urlObj.searchParams.get('sha256') || String(req.headers['x-media-sha256'] || '');
    const rawTags = urlObj.searchParams.get('tags') || String(req.headers['x-media-tags'] || '');
    const tags = rawTags
      ? rawTags.split(',').map((t) => t.trim()).filter(Boolean)
      : [];

    if (!filePath) {
      return sendJson(res, 400, { error: { code: 'INVALID_PATH', message: 'Query param "path" or header "X-Media-Path" is required' } });
    }

    const actor = `${auth.role}:${auth.rotationSlot}`;
    try {
      const saved = await vfsStore.putFileStream({
        workspace,
        filePath,
        stream: req,
        mimeType,
        tags,
        owner: actor,
        expectedSha256,
      });

      let signedDownload = null;
      if (vfsStore.signingSecret) {
        signedDownload = vfsStore.signDownloadUrl({
          workspace: saved.workspace,
          blobHash: saved.blobHash,
          mimeType: saved.mimeType,
          fileName: path.posix.basename(saved.path),
          ttlSeconds: 300,
          baseUrl: publicBaseUrl,
        });
      }

      const statusCode = saved.updated || saved.deduplicated ? 200 : 201;
      return sendJson(res, statusCode, {
        ...saved,
        downloadUrl: signedDownload?.url || null,
        downloadExpiresAt: signedDownload?.expiresAt || null,
      });
    } catch (err) {
      const status = err instanceof VfsError ? err.status : 500;
      const code = err instanceof VfsError ? err.code : 'UPLOAD_FAILED';
      const message = err?.message || 'Streaming upload failed';
      res.once('finish', () => {
        if (!req.destroyed) {
          req.destroy();
        }
      });
      return sendJson(res, status, { error: { code, message } }, { Connection: 'close' });
    }
  }

  function handleSignedDownload(req, res, urlObj) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return sendJson(res, 405, { error: 'METHOD_NOT_ALLOWED' }, { Allow: 'GET, HEAD' });
    }
    const match = DOWNLOAD_PATH_RE.exec(urlObj.pathname);
    if (!match) {
      return sendJson(res, 404, { error: 'NOT_FOUND' });
    }
    const blobHash = match[1];
    const wsRaw = urlObj.searchParams.get('ws') || 'default';
    let ws;
    try {
      ws = normalizeWorkspace(wsRaw);
    } catch {
      return sendJson(res, 403, { error: 'INVALID_SIGNATURE' });
    }
    const exp = urlObj.searchParams.get('exp') || '';
    const fileName = urlObj.searchParams.get('name') || blobHash;
    const signature = urlObj.searchParams.get('sig') || '';
    const valid = vfsStore.verifyDownloadSignature({
      workspace: ws,
      blobHash,
      expiresAtStr: exp,
      fileName,
      signature,
    });
    if (!valid) {
      return sendJson(res, 403, { error: 'INVALID_OR_EXPIRED_SIGNATURE' });
    }

    let blobPath;
    try {
      blobPath = vfsStore.blobPathForHash(blobHash);
    } catch {
      return sendJson(res, 400, { error: 'INVALID_BLOB_HASH' });
    }
    const resolvedBlobsRoot = path.resolve(vfsStore.blobsDir);
    if (!path.resolve(blobPath).startsWith(`${resolvedBlobsRoot}${path.sep}`)) {
      return sendJson(res, 400, { error: 'INVALID_BLOB_HASH' });
    }
    if (!fs.existsSync(blobPath)) {
      return sendJson(res, 404, { error: 'BLOB_NOT_FOUND' });
    }

    const stat = fs.statSync(blobPath);
    const safeName = sanitizeDownloadFilename(fileName, blobHash);
    let mimeType = 'application/octet-stream';
    const requestedMime = urlObj.searchParams.get('mime');
    if (requestedMime) {
      try {
        const candidate = validateMimeType(requestedMime, safeName);
        // Never emit scriptable/active web MIME types on download origin.
        mimeType = isActiveWebMime(candidate) ? 'application/octet-stream' : normalizeBaseMime(candidate);
      } catch {
        mimeType = 'application/octet-stream';
      }
    }

    const baseHeaders = {
      'Content-Type': mimeType,
      'Content-Disposition': `attachment; filename="${safeName}"`,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, max-age=31536000, immutable',
      'Accept-Ranges': 'bytes',
      ETag: `"sha256-${blobHash}"`,
    };

    const pipeBlob = (options = undefined) => {
      const readStream = fs.createReadStream(blobPath, options);
      const cleanup = () => {
        if (!readStream.destroyed) {
          readStream.destroy();
        }
      };
      res.on('close', cleanup);
      readStream.on('error', () => {
        cleanup();
        if (!res.headersSent) {
          sendJson(res, 500, { error: 'READ_FAILED' });
        } else {
          res.end();
        }
      });
      readStream.pipe(res);
    };

    const range = parseHttpRange(req.headers.range, stat.size);
    if (range?.invalid) {
      res.writeHead(416, {
        ...baseHeaders,
        'Content-Range': `bytes */${stat.size}`,
      });
      res.end();
      return;
    }

    if (range) {
      const length = range.end - range.start + 1;
      res.writeHead(206, {
        ...baseHeaders,
        'Content-Range': `bytes ${range.start}-${range.end}/${stat.size}`,
        'Content-Length': length,
      });
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      pipeBlob({ start: range.start, end: range.end });
      return;
    }

    res.writeHead(200, {
      ...baseHeaders,
      'Content-Length': stat.size,
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    pipeBlob();
  }

  function authorizeRest(req, res, { requireOperator = false, mutationMessage = 'Read-only token cannot perform this action' } = {}) {
    if (!checkOrigin(req)) {
      sendJson(res, 403, { error: { code: 'ORIGIN_NOT_ALLOWED', message: 'Origin not allowed' } });
      return null;
    }
    const auth = authenticate(req);
    if (!auth.ok) {
      sendJson(res, auth.httpStatus, { error: { code: auth.code, message: auth.message } });
      return null;
    }
    if (requireOperator && auth.readOnly) {
      sendJson(res, 403, { error: { code: 'READ_ONLY_TOKEN', message: mutationMessage } });
      return null;
    }
    return auth;
  }

  async function readOptionalJsonBody(req) {
    const raw = await readBodyWithLimit(req, MAX_REST_JSON_BYTES);
    if (raw.length === 0) {
      return {};
    }
    const parsed = JSON.parse(raw.toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new VfsError('INVALID_REQUEST', 'Request body must be a JSON object', 400);
    }
    return parsed;
  }

  function handleDomainError(res, err, fallbackCode = 'INTERNAL_ERROR') {
    if (err instanceof StoreError || err instanceof VfsError || err instanceof StorageDriverError || err instanceof ZipSecurityError) {
      return sendJson(res, err.status || 400, {
        error: { code: err.code || fallbackCode, message: err.message },
      });
    }
    if (err?.code === 'PAYLOAD_TOO_LARGE') {
      return sendJson(res, 413, { error: { code: 'PAYLOAD_TOO_LARGE', message: 'Request body too large' } });
    }
    if (err instanceof SyntaxError) {
      return sendJson(res, 400, { error: { code: 'INVALID_JSON', message: 'Invalid JSON request body' } });
    }
    return sendJson(res, 500, { error: { code: fallbackCode, message: err?.message || 'Unexpected error' } });
  }

  function handleVfsListRest(req, res, urlObj) {
    if (req.method !== 'GET') {
      return sendJson(res, 405, { error: { code: 'METHOD_NOT_ALLOWED', message: 'Use GET' } }, { Allow: 'GET' });
    }
    const auth = authorizeRest(req, res, { requireOperator: false });
    if (!auth) return;
    try {
      const workspace = urlObj.searchParams.get('workspace') || 'default';
      const prefix = urlObj.searchParams.get('prefix') || '';
      const includePacks = urlObj.searchParams.get('includePacks') !== 'false';
      const limit = Number.parseInt(urlObj.searchParams.get('limit') || '100', 10) || 100;
      return sendJson(res, 200, vfsStore.listFiles({ workspace, prefix, includePacks, limit }));
    } catch (err) {
      return handleDomainError(res, err, 'VFS_LIST_FAILED');
    }
  }

  function handleVfsDeleteRest(req, res, urlObj) {
    if (req.method !== 'DELETE') {
      return sendJson(res, 405, { error: { code: 'METHOD_NOT_ALLOWED', message: 'Use DELETE' } }, { Allow: 'DELETE' });
    }
    const auth = authorizeRest(req, res, {
      requireOperator: true,
      mutationMessage: 'Read-only token cannot delete media files',
    });
    if (!auth) return;
    const workspace = urlObj.searchParams.get('workspace') || String(req.headers['x-media-workspace'] || 'default');
    const filePath = urlObj.searchParams.get('path') || String(req.headers['x-media-path'] || '');
    if (!filePath) {
      return sendJson(res, 400, { error: { code: 'INVALID_PATH', message: 'Query param "path" or header "X-Media-Path" is required' } });
    }
    try {
      const actor = `${auth.role}:${auth.rotationSlot}`;
      return sendJson(res, 200, vfsStore.deleteFile(workspace, filePath, actor));
    } catch (err) {
      return handleDomainError(res, err, 'VFS_DELETE_FAILED');
    }
  }

  function handleVfsStorageInfoRest(req, res) {
    if (req.method !== 'GET') {
      return sendJson(res, 405, { error: { code: 'METHOD_NOT_ALLOWED', message: 'Use GET' } }, { Allow: 'GET' });
    }
    const auth = authorizeRest(req, res, { requireOperator: false });
    if (!auth) return;
    return sendJson(res, 200, storageDriver.getInfo());
  }

  async function handleVfsPresignUploadRest(req, res) {
    if (req.method !== 'POST') {
      return sendJson(res, 405, { error: { code: 'METHOD_NOT_ALLOWED', message: 'Use POST' } }, { Allow: 'POST' });
    }
    const auth = authorizeRest(req, res, {
      requireOperator: true,
      mutationMessage: 'Read-only token cannot request upload URLs',
    });
    if (!auth) return;
    try {
      const body = await readOptionalJsonBody(req);
      const descriptor = buildPresignUploadDescriptor({
        workspace: body.workspace || 'default',
        filePath: body.path,
        mimeType: body.mimeType,
        sha256: body.sha256,
        ttlSeconds: body.ttlSeconds ?? 300,
      });
      return sendJson(res, 200, descriptor);
    } catch (err) {
      return handleDomainError(res, err, 'PRESIGN_FAILED');
    }
  }

  function handleRevocableShareDownload(req, res, urlObj) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return sendJson(res, 405, { error: 'METHOD_NOT_ALLOWED' }, { Allow: 'GET, HEAD' });
    }
    const match = SHARE_PATH_RE.exec(urlObj.pathname);
    if (!match) {
      return sendJson(res, 404, { error: 'NOT_FOUND' });
    }
    const shareId = match[1];
    const sig = urlObj.searchParams.get('sig') || '';
    if (!vfsStore.verifyShareSignature({ shareId, signature: sig })) {
      return sendJson(res, 403, { error: 'INVALID_SIGNATURE' });
    }

    const share = stateStore.getVfsShare(shareId);
    if (!share) {
      return sendJson(res, 404, { error: 'SHARE_NOT_FOUND' });
    }
    if (share.revokedAt) {
      return sendJson(res, 410, { error: 'SHARE_REVOKED' });
    }
    if (new Date(share.expiresAt).getTime() <= Date.now()) {
      return sendJson(res, 410, { error: 'SHARE_EXPIRED' });
    }
    if (share.maxDownloads !== null && share.downloadCount >= share.maxDownloads) {
      return sendJson(res, 410, { error: 'SHARE_DOWNLOAD_LIMIT_REACHED' });
    }

    let blobPath;
    try {
      blobPath = vfsStore.blobPathForHash(share.blobHash);
    } catch {
      return sendJson(res, 400, { error: 'INVALID_BLOB_HASH' });
    }
    const resolvedBlobsRoot = path.resolve(vfsStore.blobsDir);
    if (!path.resolve(blobPath).startsWith(`${resolvedBlobsRoot}${path.sep}`)) {
      return sendJson(res, 400, { error: 'INVALID_BLOB_HASH' });
    }
    if (!fs.existsSync(blobPath)) {
      return sendJson(res, 404, { error: 'BLOB_NOT_FOUND' });
    }

    const stat = fs.statSync(blobPath);
    const range = parseHttpRange(req.headers.range, stat.size);
    const safeName = sanitizeDownloadFilename(share.fileName, share.blobHash);
    const safeMime = isActiveWebMime(share.mimeType) ? 'application/octet-stream' : normalizeBaseMime(share.mimeType || 'application/octet-stream');
    const disp = share.disposition === 'inline' ? 'inline' : 'attachment';
    const baseHeaders = {
      'Content-Type': safeMime,
      'Content-Disposition': `${disp}; filename="${safeName}"`,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, no-store, max-age=0',
      'Accept-Ranges': 'bytes',
      ETag: `"sha256-${share.blobHash}"`,
    };

    if (range?.invalid) {
      res.writeHead(416, { ...baseHeaders, 'Content-Range': `bytes */${stat.size}` });
      res.end();
      return;
    }

    if (req.method === 'GET') {
      const consumed = stateStore.consumeVfsShareDownload(shareId);
      if (!consumed.ok) {
        const latest = consumed.share;
        const code = !latest ? 'SHARE_NOT_FOUND' : latest.revokedAt ? 'SHARE_REVOKED' : 'SHARE_DOWNLOAD_LIMIT_REACHED';
        return sendJson(res, latest ? 410 : 404, { error: code });
      }
    }

    const pipeBlob = (options = undefined) => {
      const readStream = fs.createReadStream(blobPath, options);
      const cleanup = () => {
        if (!readStream.destroyed) readStream.destroy();
      };
      res.on('close', cleanup);
      readStream.on('error', () => {
        cleanup();
        if (!res.headersSent) sendJson(res, 500, { error: 'READ_FAILED' });
        else res.end();
      });
      readStream.pipe(res);
    };

    if (range) {
      res.writeHead(206, {
        ...baseHeaders,
        'Content-Range': `bytes ${range.start}-${range.end}/${stat.size}`,
        'Content-Length': range.end - range.start + 1,
      });
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      pipeBlob({ start: range.start, end: range.end });
      return;
    }

    res.writeHead(200, { ...baseHeaders, 'Content-Length': stat.size });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    pipeBlob();
  }

  async function handleVfsGcRest(req, res) {
    if (req.method !== 'POST') {
      return sendJson(res, 405, { error: { code: 'METHOD_NOT_ALLOWED', message: 'Use POST' } }, { Allow: 'POST' });
    }
    const auth = authorizeRest(req, res, {
      requireOperator: true,
      mutationMessage: 'Read-only token cannot run garbage collection',
    });
    if (!auth) return;
    try {
      const body = await readOptionalJsonBody(req);
      const graceDays = body.graceDays === undefined ? 7 : Number(body.graceDays);
      const dryRun = Boolean(body.dryRun);
      const actor = `${auth.role}:${auth.rotationSlot}`;
      const result = vfsStore.collectGarbage({ graceDays, dryRun, actor });
      return sendJson(res, 200, result);
    } catch (err) {
      return handleDomainError(res, err, 'VFS_GC_FAILED');
    }
  }

  function handleSchedulerListRest(req, res, urlObj) {
    if (req.method !== 'GET') {
      return sendJson(res, 405, { error: { code: 'METHOD_NOT_ALLOWED', message: 'Use GET' } }, { Allow: 'GET' });
    }
    const auth = authorizeRest(req, res, { requireOperator: false });
    if (!auth) return;
    try {
      const workspace = normalizeWorkspace(urlObj.searchParams.get('workspace') || 'default');
      const status = urlObj.searchParams.get('status') || null;
      const limit = Number.parseInt(urlObj.searchParams.get('limit') || '50', 10) || 50;
      const jobs = stateStore.listJobs(workspace, status, limit);
      return sendJson(res, 200, { workspace, count: jobs.length, jobs });
    } catch (err) {
      return handleDomainError(res, err, 'SCHEDULER_LIST_FAILED');
    }
  }

  async function handleSchedulerReplayRest(req, res, urlObj, jobId) {
    if (req.method !== 'POST') {
      return sendJson(res, 405, { error: { code: 'METHOD_NOT_ALLOWED', message: 'Use POST' } }, { Allow: 'POST' });
    }
    const auth = authorizeRest(req, res, {
      requireOperator: true,
      mutationMessage: 'Read-only token cannot replay scheduled jobs',
    });
    if (!auth) return;
    try {
      const body = await readOptionalJsonBody(req);
      const workspace = normalizeWorkspace(urlObj.searchParams.get('workspace') || body.workspace || 'default');
      const actor = `${auth.role}:${auth.rotationSlot}`;
      const replayed = stateStore.replayJob(workspace, jobId, actor);
      return sendJson(res, 200, replayed);
    } catch (err) {
      return handleDomainError(res, err, 'SCHEDULER_REPLAY_FAILED');
    }
  }

  const server = http.createServer(async (req, res) => {
    try {
      const urlObj = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);

      if (urlObj.pathname === '/health') {
        return sendJson(res, 200, {
          status: 'healthy',
          ...getStatusPayload(),
        });
      }

      if (urlObj.pathname === '/') {
        return sendJson(res, 200, {
          service: SERVER_NAME,
          version: SERVER_VERSION,
          status: 'ok',
          mcpEndpoint: '/mcp',
          uploadEndpoint: '/vfs/upload',
          endpoints: {
            mcp: '/mcp',
            vfsUpload: '/vfs/upload',
            vfsFiles: '/vfs/files',
            vfsDelete: '/vfs/file',
            vfsStorageInfo: '/vfs/storage-info',
            vfsPresignUpload: '/vfs/presign-upload',
            vfsGc: '/vfs/gc',
            vfsDownload: '/vfs/download/:sha256',
            vfsShare: '/vfs/share/:shareId',
            schedulerJobs: '/scheduler/jobs',
            schedulerReplay: '/scheduler/jobs/:id/replay',
          },
          protocolVersion: PROTOCOL_VERSION,
          backend: backendInfo.backend,
          mediaStorageDriver: storageDriver.kind,
          timestamp: new Date().toISOString(),
        });
      }

      if (urlObj.pathname === '/mcp') {
        return await handleMcpRequest(req, res);
      }

      if (urlObj.pathname === '/vfs/upload') {
        return await handleStreamingUpload(req, res, urlObj);
      }

      if (urlObj.pathname === '/vfs/files') {
        return handleVfsListRest(req, res, urlObj);
      }

      if (urlObj.pathname === '/vfs/file') {
        return handleVfsDeleteRest(req, res, urlObj);
      }

      if (urlObj.pathname === '/vfs/storage-info') {
        return handleVfsStorageInfoRest(req, res);
      }

      if (urlObj.pathname === '/vfs/presign-upload') {
        return await handleVfsPresignUploadRest(req, res);
      }

      if (urlObj.pathname === '/vfs/gc') {
        return await handleVfsGcRest(req, res);
      }

      if (urlObj.pathname.startsWith('/vfs/download/')) {
        return handleSignedDownload(req, res, urlObj);
      }

      if (urlObj.pathname.startsWith('/vfs/share/')) {
        return handleRevocableShareDownload(req, res, urlObj);
      }

      if (urlObj.pathname === '/scheduler/jobs') {
        return handleSchedulerListRest(req, res, urlObj);
      }

      const replayMatch = JOB_REPLAY_PATH_RE.exec(urlObj.pathname);
      if (replayMatch) {
        return await handleSchedulerReplayRest(req, res, urlObj, replayMatch[1]);
      }

      return sendJson(res, 404, { error: 'NOT_FOUND' });
    } catch (err) {
      return sendJson(res, 500, { error: 'INTERNAL_ERROR', message: err?.message || 'Unexpected error' });
    }
  });

  function startScheduler() {
    if (schedulerIntervalSeconds > 0 && !schedulerTimer) {
      schedulerTimer = setInterval(() => {
        stateStore.tickDueJobs({ maxJobs: 10, executor: jobExecutor }).catch(() => {
          // Errors are persisted per job in job_runs/last_error.
        });
      }, schedulerIntervalSeconds * 1000);
      schedulerTimer.unref?.();
    }
  }

  function start() {
    startScheduler();
    return new Promise((resolve) => {
      server.listen(port, host, () => {
        resolve(server.address());
      });
    });
  }

  function stop() {
    if (schedulerTimer) {
      clearInterval(schedulerTimer);
      schedulerTimer = null;
    }
    return new Promise((resolve) => {
      server.close(() => {
        if (ownsStateStore) {
          stateStore.close();
        }
        resolve();
      });
    });
  }

  return { server, stateStore, vfsStore, storageDriver, start, stop };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const hub = createAgentHubServer();
  hub.start().then((addr) => {
    const port = typeof addr === 'object' && addr ? addr.port : process.env.PORT || 3100;
    console.log(`${SERVER_NAME} v${SERVER_VERSION} listening on :${port} (MCP ${PROTOCOL_VERSION})`);
  });
}
