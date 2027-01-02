import { annotations, strictObjectSchema } from './validation.mjs';

export function buildCoreAndVfsToolDefinitions(wsProp) {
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
  ];
}
