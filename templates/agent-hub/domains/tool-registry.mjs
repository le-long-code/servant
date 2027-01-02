import crypto from 'node:crypto';
import path from 'node:path';
import { StoreError, VfsError } from './errors.mjs';
import { assertSafeWebhookTarget } from './http-ssrf.mjs';
import { normalizeWorkspace } from '../vfs-store.mjs';
import { ZipSecurityError } from '../zip-vfs.mjs';

export function canonicalizeValue(value) {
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

export function computeToolsSchemaHash(toolDefs) {
  const canonical = toolDefs
    .map((t) => ({ name: t.name, inputSchema: canonicalizeValue(t.inputSchema || {}) }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return crypto.createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex');
}

function annotations(readOnlyHint, destructiveHint = false, idempotentHint = readOnlyHint, openWorldHint = false) {
  return { readOnlyHint, destructiveHint, idempotentHint, openWorldHint };
}

function strictObjectSchema({ properties = {}, required = undefined } = {}) {
  const schema = {
    type: 'object',
    additionalProperties: false,
    properties,
  };
  if (Array.isArray(required) && required.length > 0) {
    schema.required = required;
  }
  return schema;
}

/**
 * Strictly validate MCP tool arguments against the tool's JSON Schema:
 * rejects non-object args, unknown keys (additionalProperties: false),
 * missing required keys, and nested object keys inside array items.
 */
export function validateToolArgs(tool, rawArgs) {
  if (rawArgs !== undefined && (rawArgs === null || typeof rawArgs !== 'object' || Array.isArray(rawArgs))) {
    return {
      ok: false,
      rpcError: {
        code: -32602,
        message: `Tool arguments for "${tool.name}" must be a JSON object`,
        data: { code: 'VALIDATION_ERROR', tool: tool.name },
      },
    };
  }
  const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
  const schema = tool.inputSchema || {};
  const props = schema.properties || {};
  const allowedKeys = Object.keys(props);
  const allowedSet = new Set(allowedKeys);

  if (schema.additionalProperties === false) {
    const unexpectedKeys = Object.keys(args).filter((k) => !allowedSet.has(k));
    if (unexpectedKeys.length > 0) {
      return {
        ok: false,
        rpcError: {
          code: -32602,
          message: `Unknown argument(s) for tool "${tool.name}": ${unexpectedKeys.join(', ')}`,
          data: {
            code: 'VALIDATION_ERROR',
            tool: tool.name,
            unexpected_keys: unexpectedKeys,
            allowed_keys: allowedKeys,
          },
        },
      };
    }
  }

  const required = Array.isArray(schema.required) ? schema.required : [];
  const missingKeys = required.filter((k) => args[k] === undefined || args[k] === null);
  if (missingKeys.length > 0) {
    return {
      ok: false,
      rpcError: {
        code: -32602,
        message: `Missing required argument(s) for tool "${tool.name}": ${missingKeys.join(', ')}`,
        data: {
          code: 'VALIDATION_ERROR',
          tool: tool.name,
          missing_keys: missingKeys,
          allowed_keys: allowedKeys,
        },
      },
    };
  }

  // Validate nested object schemas on array properties (e.g. vfs_presign_upload_batch.items[]).
  for (const [key, propSchema] of Object.entries(props)) {
    const val = args[key];
    if (val === undefined || propSchema?.type !== 'array' || !Array.isArray(val)) {
      continue;
    }
    const itemSchema = propSchema.items;
    if (itemSchema?.type !== 'object' || itemSchema.additionalProperties !== false) {
      continue;
    }
    const itemAllowedKeys = Object.keys(itemSchema.properties || {});
    const itemAllowedSet = new Set(itemAllowedKeys);
    const itemRequired = Array.isArray(itemSchema.required) ? itemSchema.required : [];
    for (let i = 0; i < val.length; i += 1) {
      const entry = val[i];
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        return {
          ok: false,
          rpcError: {
            code: -32602,
            message: `Invalid item at ${key}[${i}] for tool "${tool.name}": expected object`,
            data: { code: 'VALIDATION_ERROR', tool: tool.name, field: `${key}[${i}]` },
          },
        };
      }
      const badKeys = Object.keys(entry).filter((k) => !itemAllowedSet.has(k));
      if (badKeys.length > 0) {
        return {
          ok: false,
          rpcError: {
            code: -32602,
            message: `Unknown key(s) in ${key}[${i}] for tool "${tool.name}": ${badKeys.join(', ')}`,
            data: {
              code: 'VALIDATION_ERROR',
              tool: tool.name,
              field: `${key}[${i}]`,
              unexpected_keys: badKeys,
              allowed_keys: itemAllowedKeys,
            },
          },
        };
      }
      const missingItemKeys = itemRequired.filter((k) => entry[k] === undefined || entry[k] === null);
      if (missingItemKeys.length > 0) {
        return {
          ok: false,
          rpcError: {
            code: -32602,
            message: `Missing required key(s) in ${key}[${i}] for tool "${tool.name}": ${missingItemKeys.join(', ')}`,
            data: {
              code: 'VALIDATION_ERROR',
              tool: tool.name,
              field: `${key}[${i}]`,
              missing_keys: missingItemKeys,
              allowed_keys: itemAllowedKeys,
            },
          },
        };
      }
    }
  }

  return { ok: true, args };
}

export function buildToolDefinitions() {
  const wsProp = { type: 'string', description: 'Workspace identifier (default: "default").' };
  return [
    {
      name: 'hub_whoami',
      description: 'Return active token role, rotation slot, read-only status, and server scope.',
      annotations: annotations(true, false, true, false),
      inputSchema: strictObjectSchema(),
    },
    {
      name: 'hub_status',
      description: 'Return Agent Hub runtime status, storage backend, uptime, and capabilities.',
      annotations: annotations(true, false, true, false),
      inputSchema: strictObjectSchema(),
    },
    {
      name: 'memory_save',
      description: 'Create or update a persistent memory document indexed with SQLite FTS5.',
      annotations: annotations(false, false, true, false),
      inputSchema: strictObjectSchema({
        required: ['key', 'content'],
        properties: {
          workspace: wsProp,
          key: { type: 'string' },
          title: { type: 'string' },
          content: { type: 'string' },
          tags: { type: 'array', items: { type: 'string' } },
          pinned: { type: 'boolean' },
        },
      }),
    },
    {
      name: 'memory_search',
      description: 'Search persistent memories using FTS5 BM25 ranking with pinned items first.',
      annotations: annotations(true, false, true, false),
      inputSchema: strictObjectSchema({
        properties: {
          workspace: wsProp,
          query: { type: 'string' },
          limit: { type: 'integer', minimum: 1, maximum: 100 },
        },
      }),
    },
    {
      name: 'memory_get',
      description: 'Fetch a single persistent memory document by workspace and key.',
      annotations: annotations(true, false, true, false),
      inputSchema: strictObjectSchema({
        required: ['key'],
        properties: {
          workspace: wsProp,
          key: { type: 'string' },
        },
      }),
    },
    {
      name: 'memory_delete',
      description: 'Delete a persistent memory document and remove it from the FTS5 index.',
      annotations: annotations(false, true, true, false),
      inputSchema: strictObjectSchema({
        required: ['key'],
        properties: {
          workspace: wsProp,
          key: { type: 'string' },
        },
      }),
    },
    {
      name: 'vfs_put',
      description: 'Store a text or binary (base64) file in the SHA-256 content-addressed hybrid VFS.',
      annotations: annotations(false, false, true, false),
      inputSchema: strictObjectSchema({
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
      }),
    },
    {
      name: 'vfs_stat',
      description: 'Inspect metadata for a VFS blob file or a file inside a mounted read-only ZIP pack.',
      annotations: annotations(true, false, true, false),
      inputSchema: strictObjectSchema({
        required: ['path'],
        properties: {
          workspace: wsProp,
          path: { type: 'string' },
        },
      }),
    },
    {
      name: 'vfs_list',
      description: 'List mutable VFS files and read-only mounted ZIP pack entries in a workspace.',
      annotations: annotations(true, false, true, false),
      inputSchema: strictObjectSchema({
        properties: {
          workspace: wsProp,
          prefix: { type: 'string' },
          includePacks: { type: 'boolean' },
          limit: { type: 'integer', minimum: 1, maximum: 500 },
        },
      }),
    },
    {
      name: 'vfs_read_text',
      description: 'Read UTF-8 text from a VFS file or directly from a mounted ZIP pack without extraction.',
      annotations: annotations(true, false, true, false),
      inputSchema: strictObjectSchema({
        required: ['path'],
        properties: {
          workspace: wsProp,
          path: { type: 'string' },
          maxBytes: { type: 'integer', minimum: 1, maximum: 1048576 },
        },
      }),
    },
    {
      name: 'vfs_sign_url',
      description: 'Generate a short-lived HMAC-signed download URL supporting HTTP Range streaming.',
      annotations: annotations(true, false, false, false),
      inputSchema: strictObjectSchema({
        required: ['path'],
        properties: {
          workspace: wsProp,
          path: { type: 'string' },
          ttlSeconds: { type: 'integer', minimum: 10, maximum: 86400 },
        },
      }),
    },
    {
      name: 'vfs_delete',
      description: 'Soft-delete a mutable file from the workspace VFS (read-only /packs entries rejected).',
      annotations: annotations(false, true, true, false),
      inputSchema: strictObjectSchema({
        required: ['path'],
        properties: {
          workspace: wsProp,
          path: { type: 'string' },
        },
      }),
    },
    {
      name: 'vfs_mount_zip',
      description: 'Validate and mount an immutable read-only ZIP archive at /packs/<packId>/ with zero extraction.',
      annotations: annotations(false, false, true, false),
      inputSchema: strictObjectSchema({
        required: ['packId', 'archiveBase64'],
        properties: {
          workspace: wsProp,
          packId: { type: 'string' },
          archiveBase64: { type: 'string' },
          dryRun: { type: 'boolean' },
        },
      }),
    },
    {
      name: 'vfs_unmount_zip',
      description: 'Unmount and remove a read-only ZIP pack from a workspace.',
      annotations: annotations(false, true, true, false),
      inputSchema: strictObjectSchema({
        required: ['packId'],
        properties: {
          workspace: wsProp,
          packId: { type: 'string' },
        },
      }),
    },
    {
      name: 'vfs_list_packs',
      description: 'List all read-only ZIP packs mounted in a workspace.',
      annotations: annotations(true, false, true, false),
      inputSchema: strictObjectSchema({
        properties: { workspace: wsProp },
      }),
    },
    {
      name: 'vfs_export_zip',
      description: 'Build a portable ZIP snapshot of workspace VFS files (STORE for media, DEFLATE for text).',
      annotations: annotations(true, false, false, false),
      inputSchema: strictObjectSchema({
        properties: {
          workspace: wsProp,
          prefix: { type: 'string' },
          saveAs: { type: 'string', description: 'Optional VFS path to store the exported snapshot instead of returning large base64.' },
          includeBase64: { type: 'boolean' },
        },
      }),
    },
    {
      name: 'vfs_import_zip',
      description: 'Verify and atomically import a ZIP archive or SERVANT snapshot into workspace VFS.',
      annotations: annotations(false, false, false, false),
      inputSchema: strictObjectSchema({
        required: ['archiveBase64'],
        properties: {
          workspace: wsProp,
          archiveBase64: { type: 'string' },
          dryRun: { type: 'boolean' },
        },
      }),
    },
    {
      name: 'vfs_changes',
      description: 'Incremental VFS change feed returning monotonic seq:<N> cursor, SHA-256 metadata, and soft-delete tombstones.',
      annotations: annotations(true, false, true, false),
      inputSchema: strictObjectSchema({
        properties: {
          workspace: wsProp,
          prefix: { type: 'string' },
          sinceCursor: { type: 'string', description: 'Optional cursor ("seq:<N>") from previous vfs_changes call.' },
          includeDeleted: { type: 'boolean' },
          limit: { type: 'integer', minimum: 1, maximum: 500 },
        },
      }),
    },
    {
      name: 'vfs_stat_batch',
      description: 'Inspect SHA-256 ETag metadata for up to 200 VFS paths in a single round-trip.',
      annotations: annotations(true, false, true, false),
      inputSchema: strictObjectSchema({
        required: ['paths'],
        properties: {
          workspace: wsProp,
          paths: { type: 'array', items: { type: 'string' }, maxItems: 200 },
        },
      }),
    },
    {
      name: 'vfs_presign_upload_batch',
      description: 'Generate upload descriptors or S3 SigV4 presigned PUT URLs for up to 50 VFS paths.',
      annotations: annotations(false, false, false, false),
      inputSchema: strictObjectSchema({
        required: ['items'],
        properties: {
          workspace: wsProp,
          ttlSeconds: { type: 'integer', minimum: 30, maximum: 3600 },
          items: {
            type: 'array',
            maxItems: 50,
            items: strictObjectSchema({
              required: ['path'],
              properties: {
                path: { type: 'string' },
                mimeType: { type: 'string' },
                sha256: { type: 'string' },
              },
            }),
          },
        },
      }),
    },
    {
      name: 'vfs_presign_download_batch',
      description: 'Generate short-lived HMAC-signed download URLs for up to 50 VFS blob paths in one call.',
      annotations: annotations(true, false, false, false),
      inputSchema: strictObjectSchema({
        required: ['paths'],
        properties: {
          workspace: wsProp,
          paths: { type: 'array', items: { type: 'string' }, maxItems: 50 },
          ttlSeconds: { type: 'integer', minimum: 10, maximum: 86400 },
        },
      }),
    },
    {
      name: 'vfs_share_create',
      description: 'Create a revocable HMAC-signed share link with expiry, atomic maxDownloads cap, and safe disposition.',
      annotations: annotations(false, false, false, false),
      inputSchema: strictObjectSchema({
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
      }),
    },
    {
      name: 'vfs_share_list',
      description: 'List revocable share links for a workspace.',
      annotations: annotations(true, false, true, false),
      inputSchema: strictObjectSchema({
        properties: {
          workspace: wsProp,
          includeRevoked: { type: 'boolean' },
          limit: { type: 'integer', minimum: 1, maximum: 200 },
        },
      }),
    },
    {
      name: 'vfs_share_revoke',
      description: 'Revoke a share link without deleting its underlying deduplicated CAS blob.',
      annotations: annotations(false, true, true, false),
      inputSchema: strictObjectSchema({
        required: ['shareId'],
        properties: {
          workspace: wsProp,
          shareId: { type: 'string' },
        },
      }),
    },
    {
      name: 'scheduler_enqueue',
      description: 'Enqueue a durable delayed or recurring job (webhook or internal_note) with optional idempotencyKey.',
      annotations: annotations(false, false, false, true),
      inputSchema: strictObjectSchema({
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
      }),
    },
    {
      name: 'scheduler_list',
      description: 'List scheduled jobs in a workspace filtered optionally by status.',
      annotations: annotations(true, false, true, false),
      inputSchema: strictObjectSchema({
        properties: {
          workspace: wsProp,
          status: { type: 'string' },
          limit: { type: 'integer', minimum: 1, maximum: 200 },
        },
      }),
    },
    {
      name: 'scheduler_cancel',
      description: 'Cancel a pending or leased job by ID.',
      annotations: annotations(false, false, true, false),
      inputSchema: strictObjectSchema({
        required: ['jobId'],
        properties: {
          workspace: wsProp,
          jobId: { type: 'string' },
        },
      }),
    },
    {
      name: 'scheduler_tick',
      description: 'Process due scheduled jobs with lease claiming, retries, backoff, and HMAC-signed webhooks.',
      annotations: annotations(false, false, false, true),
      inputSchema: strictObjectSchema({
        properties: {
          maxJobs: { type: 'integer', minimum: 1, maximum: 50 },
        },
      }),
    },
    {
      name: 'cms_project_upsert',
      description: 'Create or update a CMS project within a workspace.',
      annotations: annotations(false, false, true, false),
      inputSchema: strictObjectSchema({
        required: ['slug', 'title'],
        properties: {
          workspace: wsProp,
          slug: { type: 'string' },
          title: { type: 'string' },
          description: { type: 'string' },
          goal: { type: 'string' },
          status: { type: 'string', enum: ['active', 'paused', 'archived'] },
        },
      }),
    },
    {
      name: 'cms_project_list',
      description: 'List CMS projects in a workspace.',
      annotations: annotations(true, false, true, false),
      inputSchema: strictObjectSchema({
        properties: { workspace: wsProp },
      }),
    },
    {
      name: 'cms_task_create',
      description: 'Create a CMS task attached to a project slug.',
      annotations: annotations(false, false, false, false),
      inputSchema: strictObjectSchema({
        required: ['projectSlug', 'title'],
        properties: {
          workspace: wsProp,
          projectSlug: { type: 'string' },
          title: { type: 'string' },
          body: { type: 'string' },
          priority: { type: 'integer', minimum: 0, maximum: 4 },
          artifactPaths: { type: 'array', items: { type: 'string' } },
        },
      }),
    },
    {
      name: 'cms_task_claim',
      description: 'Acquire an exclusive time-bounded lease on a CMS task for an agent.',
      annotations: annotations(false, false, false, false),
      inputSchema: strictObjectSchema({
        required: ['taskId', 'agentId'],
        properties: {
          workspace: wsProp,
          taskId: { type: 'string' },
          agentId: { type: 'string' },
          leaseSeconds: { type: 'integer', minimum: 30, maximum: 3600 },
        },
      }),
    },
    {
      name: 'cms_task_update',
      description: 'Update a CMS task with optimistic locking via expectedVersion.',
      annotations: annotations(false, false, false, false),
      inputSchema: strictObjectSchema({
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
      }),
    },
    {
      name: 'cms_task_list',
      description: 'List CMS tasks in a workspace filtered optionally by status.',
      annotations: annotations(true, false, true, false),
      inputSchema: strictObjectSchema({
        properties: {
          workspace: wsProp,
          status: { type: 'string' },
          limit: { type: 'integer', minimum: 1, maximum: 200 },
        },
      }),
    },
    {
      name: 'cms_comment_add',
      description: 'Append a comment to a CMS task.',
      annotations: annotations(false, false, false, false),
      inputSchema: strictObjectSchema({
        required: ['taskId', 'body'],
        properties: {
          workspace: wsProp,
          taskId: { type: 'string' },
          author: { type: 'string' },
          body: { type: 'string' },
        },
      }),
    },
    {
      name: 'cms_approval_request',
      description: 'Submit a human-in-the-loop approval request for a high-impact action.',
      annotations: annotations(false, false, false, false),
      inputSchema: strictObjectSchema({
        required: ['actionKind', 'summary'],
        properties: {
          workspace: wsProp,
          actionKind: { type: 'string' },
          summary: { type: 'string' },
          payload: { type: 'object' },
          requestedBy: { type: 'string' },
        },
      }),
    },
    {
      name: 'cms_approval_resolve',
      description: 'Approve or reject a pending human-in-the-loop approval request.',
      annotations: annotations(false, false, true, false),
      inputSchema: strictObjectSchema({
        required: ['approvalId', 'decision'],
        properties: {
          workspace: wsProp,
          approvalId: { type: 'string' },
          decision: { type: 'string', enum: ['approved', 'rejected'] },
          resolvedBy: { type: 'string' },
          reason: { type: 'string' },
        },
      }),
    },
    {
      name: 'cms_activity_tail',
      description: 'Read recent append-only audit log entries for a workspace.',
      annotations: annotations(true, false, true, false),
      inputSchema: strictObjectSchema({
        properties: {
          workspace: wsProp,
          limit: { type: 'integer', minimum: 1, maximum: 200 },
        },
      }),
    },
    {
      name: 'cms_workspace_brief',
      description: 'Return a compact workspace context brief (projects, blockers, leases, approvals, memories, files, packs).',
      annotations: annotations(true, false, true, false),
      inputSchema: strictObjectSchema({
        properties: { workspace: wsProp },
      }),
    },
  ];
}

function formatToolResult(data, isError = false) {
  return {
    content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
    structuredContent: data,
    isError,
  };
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
  if (!row) return null;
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
  if (!row) return null;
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

export function createToolExecutor({
  tools,
  toolMap,
  toolsSchemaHash,
  serverName,
  serverVersion,
  protocolVersion,
  backendInfo,
  stateStore,
  vfsStore,
  publicBaseUrl,
  webhookAllowedHosts,
  dnsLookup,
  jobExecutor,
  buildPresignUploadDescriptor,
  getStatusPayload,
}) {
  const handlers = {
    hub_whoami: (a, auth) => ({
      role: auth.role,
      readOnly: auth.readOnly,
      rotationSlot: auth.rotationSlot,
      server: serverName,
      version: serverVersion,
      protocolVersion,
      toolCount: tools.length,
      toolsSchemaHash,
      tools_schema_hash: toolsSchemaHash,
    }),

    hub_status: () => getStatusPayload(),

    memory_save: (a, _auth, actor) => {
      const ws = normalizeWorkspace(a.workspace);
      return stateStore.saveMemory({
        workspace: ws,
        key: a.key,
        title: a.title,
        content: a.content,
        tags: a.tags,
        pinned: Boolean(a.pinned),
        actor,
      });
    },

    memory_search: (a) => {
      const ws = normalizeWorkspace(a.workspace);
      const items = stateStore.searchMemories({
        workspace: ws,
        query: a.query || '',
        limit: a.limit ?? 20,
      });
      return { workspace: ws, count: items.length, items };
    },

    memory_get: (a) => {
      const ws = normalizeWorkspace(a.workspace);
      const doc = stateStore.getMemory(ws, a.key);
      if (!doc) {
        return { __isError: true, payload: { error: { code: 'NOT_FOUND', message: `Memory not found: ${a.key}` } } };
      }
      return doc;
    },

    memory_delete: (a, _auth, actor) => {
      const ws = normalizeWorkspace(a.workspace);
      const deleted = stateStore.deleteMemory(ws, a.key, actor);
      return { workspace: ws, key: a.key, deleted };
    },

    vfs_put: (a, _auth, actor) => {
      const data =
        typeof a.contentBase64 === 'string'
          ? decodeBase64Strict(a.contentBase64, 'contentBase64')
          : Buffer.from(String(a.content ?? ''), 'utf8');
      return vfsStore.putFile({
        workspace: a.workspace,
        filePath: a.path,
        data,
        mimeType: a.mimeType,
        tags: a.tags,
        owner: actor,
        dryRun: Boolean(a.dryRun),
      });
    },

    vfs_stat: (a) => {
      const info = vfsStore.statFile(a.workspace, a.path);
      if (!info) {
        return { __isError: true, payload: { error: { code: 'NOT_FOUND', message: `File not found: ${a.path}` } } };
      }
      return info;
    },

    vfs_list: (a) =>
      vfsStore.listFiles({
        workspace: a.workspace,
        prefix: a.prefix || '',
        includePacks: a.includePacks !== false,
        limit: a.limit ?? 100,
      }),

    vfs_read_text: (a) => vfsStore.readText(a.workspace, a.path, a.maxBytes ?? 256 * 1024),

    vfs_sign_url: (a) => {
      const ws = normalizeWorkspace(a.workspace);
      const info = vfsStore.statFile(ws, a.path);
      if (!info) {
        return { __isError: true, payload: { error: { code: 'NOT_FOUND', message: `File not found: ${a.path}` } } };
      }
      if (info.source !== 'blob') {
        return {
          __isError: true,
          payload: { error: { code: 'UNSUPPORTED_SOURCE', message: 'Signed URLs are supported for content-addressed VFS blobs only' } },
        };
      }
      return vfsStore.signDownloadUrl({
        workspace: ws,
        blobHash: info.blobHash,
        mimeType: info.mimeType,
        fileName: path.posix.basename(info.path),
        ttlSeconds: a.ttlSeconds ?? 300,
        baseUrl: publicBaseUrl,
      });
    },

    vfs_delete: (a, _auth, actor) => vfsStore.deleteFile(a.workspace, a.path, actor),

    vfs_mount_zip: (a, _auth, actor) => {
      const zipBuffer = decodeBase64Strict(a.archiveBase64, 'archiveBase64');
      const res = vfsStore.mountZipPack({
        workspace: a.workspace,
        packId: a.packId,
        zipBuffer,
        actor,
        dryRun: Boolean(a.dryRun),
      });
      return a.dryRun ? res : { ...formatPackRow(res), mountPath: res.mountPath };
    },

    vfs_unmount_zip: (a, _auth, actor) => vfsStore.unmountZipPack(a.workspace, a.packId, actor),

    vfs_list_packs: (a) => {
      const ws = normalizeWorkspace(a.workspace);
      const packs = stateStore.listVfsPacks(ws).map(formatPackRow);
      return { workspace: ws, count: packs.length, packs };
    },

    vfs_export_zip: (a, _auth, actor) => {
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
      return payload;
    },

    vfs_import_zip: (a, _auth, actor) => {
      const zipBuffer = decodeBase64Strict(a.archiveBase64, 'archiveBase64');
      return vfsStore.importWorkspaceZip({
        workspace: a.workspace,
        zipBuffer,
        actor,
        dryRun: Boolean(a.dryRun),
      });
    },

    vfs_changes: (a) =>
      vfsStore.listChanges({
        workspace: a.workspace,
        prefix: a.prefix || '',
        sinceCursor: a.sinceCursor ?? '',
        includeDeleted: a.includeDeleted !== false,
        limit: a.limit ?? 100,
      }),

    vfs_stat_batch: (a) =>
      vfsStore.statFilesBatch({
        workspace: a.workspace,
        paths: a.paths,
      }),

    vfs_presign_upload_batch: (a) => {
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
      return { workspace: ws, count: results.length, items: results };
    },

    vfs_presign_download_batch: (a) => {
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
      return { workspace: ws, count: items.length, items };
    },

    vfs_share_create: (a, _auth, actor) =>
      vfsStore.createShare({
        workspace: a.workspace,
        filePath: a.path,
        expiresInSeconds: a.expiresInSeconds ?? 3600,
        maxDownloads: a.maxDownloads ?? null,
        disposition: a.disposition || 'attachment',
        label: a.label || '',
        createdBy: actor,
        baseUrl: publicBaseUrl,
        dryRun: Boolean(a.dryRun),
      }),

    vfs_share_list: (a) =>
      vfsStore.listShares({
        workspace: a.workspace,
        includeRevoked: Boolean(a.includeRevoked),
        limit: a.limit ?? 100,
      }),

    vfs_share_revoke: (a, _auth, actor) =>
      vfsStore.revokeShare({
        workspace: a.workspace,
        shareId: a.shareId,
        actor,
      }),

    scheduler_enqueue: async (a, _auth, actor) => {
      const ws = normalizeWorkspace(a.workspace);
      const kind = a.kind || 'webhook';
      const target = kind === 'webhook'
        ? await assertSafeWebhookTarget(a.target, { allowedHosts: webhookAllowedHosts, dnsLookup })
        : String(a.target || '');
      return stateStore.enqueueJob({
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
    },

    scheduler_list: (a) => {
      const ws = normalizeWorkspace(a.workspace);
      const jobs = stateStore.listJobs(ws, a.status || null, a.limit ?? 50);
      return { workspace: ws, count: jobs.length, jobs };
    },

    scheduler_cancel: (a, _auth, actor) => {
      const ws = normalizeWorkspace(a.workspace);
      const cancelled = stateStore.cancelJob(ws, a.jobId, actor);
      return { workspace: ws, jobId: a.jobId, cancelled };
    },

    scheduler_tick: (a) =>
      stateStore.tickDueJobs({
        maxJobs: a.maxJobs ?? 10,
        executor: jobExecutor,
      }),

    cms_project_upsert: (a, _auth, actor) => {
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
      return formatProjectRow(proj);
    },

    cms_project_list: (a) => {
      const ws = normalizeWorkspace(a.workspace);
      const projects = stateStore.listProjects(ws).map(formatProjectRow);
      return { workspace: ws, count: projects.length, projects };
    },

    cms_task_create: (a, _auth, actor) => {
      const ws = normalizeWorkspace(a.workspace);
      return stateStore.createTask({
        workspace: ws,
        projectSlug: a.projectSlug,
        title: a.title,
        body: a.body || '',
        priority: a.priority ?? 2,
        artifactPaths: a.artifactPaths || [],
        actor,
      });
    },

    cms_task_claim: (a) => {
      const ws = normalizeWorkspace(a.workspace);
      return stateStore.claimTask({
        workspace: ws,
        taskId: a.taskId,
        agentId: a.agentId,
        leaseSeconds: a.leaseSeconds ?? 300,
      });
    },

    cms_task_update: (a, _auth, actor) => {
      const ws = normalizeWorkspace(a.workspace);
      return stateStore.updateTask({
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
    },

    cms_task_list: (a) => {
      const ws = normalizeWorkspace(a.workspace);
      const tasks = stateStore.listTasks(ws, a.status || null, a.limit ?? 50);
      return { workspace: ws, count: tasks.length, tasks };
    },

    cms_comment_add: (a, _auth, actor) => {
      const ws = normalizeWorkspace(a.workspace);
      return stateStore.addComment({
        workspace: ws,
        taskId: a.taskId,
        author: a.author || actor,
        body: a.body,
      });
    },

    cms_approval_request: (a, _auth, actor) => {
      const ws = normalizeWorkspace(a.workspace);
      return stateStore.requestApproval({
        workspace: ws,
        actionKind: a.actionKind,
        summary: a.summary,
        payload: a.payload || {},
        requestedBy: a.requestedBy || actor,
      });
    },

    cms_approval_resolve: (a, _auth, actor) => {
      const ws = normalizeWorkspace(a.workspace);
      const resolved = stateStore.resolveApproval({
        workspace: ws,
        approvalId: a.approvalId,
        decision: a.decision,
        resolvedBy: a.resolvedBy || actor,
        reason: a.reason || '',
      });
      return formatApprovalRow(resolved);
    },

    cms_activity_tail: (a) => {
      const ws = normalizeWorkspace(a.workspace);
      const entries = stateStore.listActivity(ws, a.limit ?? 30);
      return { workspace: ws, count: entries.length, entries };
    },

    cms_workspace_brief: (a) => {
      const ws = normalizeWorkspace(a.workspace);
      const brief = stateStore.getWorkspaceBrief(ws);
      brief.storageBackend = backendInfo.backend;
      return brief;
    },
  };

  return async function callTool(name, rawArgs, auth) {
    const tool = toolMap.get(name);
    if (!tool) {
      return { rpcError: { code: -32602, message: `Unknown tool: ${name}`, data: { code: 'INVALID_PARAMS' } } };
    }
    const rawObj = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : {};
    const requiresWrite = !tool.annotations.readOnlyHint || (name === 'vfs_export_zip' && Boolean(rawObj.saveAs));
    if (auth.readOnly && requiresWrite) {
      return {
        rpcError: {
          code: -32004,
          message: `Read-only token cannot invoke mutating tool: ${name}`,
          data: { code: 'READ_ONLY_TOKEN', tool: name },
        },
      };
    }
    const validation = validateToolArgs(tool, rawArgs);
    if (!validation.ok) {
      return { rpcError: validation.rpcError };
    }
    const a = validation.args;

    const handler = handlers[name];
    if (!handler) {
      return { rpcError: { code: -32602, message: `Unknown tool: ${name}` } };
    }
    const actor = `${auth.role}:${auth.rotationSlot}`;

    try {
      const out = await handler(a, auth, actor);
      if (out && typeof out === 'object' && out.__isError === true) {
        return { result: formatToolResult(out.payload, true) };
      }
      return { result: formatToolResult(out) };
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
  };
}
