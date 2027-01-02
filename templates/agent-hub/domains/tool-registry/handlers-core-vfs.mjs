import path from 'node:path';
import { VfsError } from '../errors.mjs';
import { normalizeWorkspace } from '../../vfs-store.mjs';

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

export function createCoreAndVfsHandlers({
  tools,
  toolsSchemaHash,
  serverName,
  serverVersion,
  protocolVersion,
  stateStore,
  vfsStore,
  publicBaseUrl,
  buildPresignUploadDescriptor,
  getStatusPayload,
}) {
  return {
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
  };
}
