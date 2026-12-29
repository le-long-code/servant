import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_ZIP_LIMITS,
  ZipSecurityError,
  buildZipBuffer,
  extractZipBuffer,
  guessMimeType,
  inspectZipBuffer,
  normalizeZipEntryPath,
  readSingleZipEntryFromFile,
  sha256Hex,
} from './zip-vfs.mjs';

function resolvePositiveIntEnv(raw, fallback, min, max) {
  const parsed = Number.parseInt(String(raw ?? '').trim(), 10);
  if (!Number.isFinite(parsed) || parsed < min) return fallback;
  return Math.min(parsed, max);
}

export const DEFAULT_MAX_FILE_BYTES = resolvePositiveIntEnv(
  process.env.VFS_MAX_FILE_BYTES,
  100 * 1024 * 1024, // 100 MiB
  1024 * 1024,
  512 * 1024 * 1024
);
export const DEFAULT_WORKSPACE_QUOTA_BYTES = resolvePositiveIntEnv(
  process.env.VFS_WORKSPACE_QUOTA_BYTES,
  500 * 1024 * 1024, // 500 MiB
  5 * 1024 * 1024,
  10 * 1024 * 1024 * 1024
);
export const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
export const PACK_ID_RE = /^[a-z0-9][a-z0-9-]{1,48}$/;
export const WORKSPACE_RE = /^[a-z0-9][a-z0-9_-]{0,48}$/;

const ALLOWED_MIME_PREFIXES = [
  'text/',
  'image/',
  'audio/',
  'video/',
  'application/json',
  'application/pdf',
  'application/zip',
  'application/xml',
  'application/yaml',
  'application/wasm',
  'application/octet-stream',
];

export class VfsError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = 'VfsError';
    this.code = code;
    this.status = status;
  }
}

export function normalizeWorkspace(raw) {
  const val = String(raw || 'default').trim().toLowerCase();
  if (!WORKSPACE_RE.test(val)) {
    throw new VfsError('INVALID_WORKSPACE', 'workspace must match ^[a-z0-9][a-z0-9_-]{0,48}$');
  }
  return val;
}

export function normalizeVfsPath(raw) {
  if (typeof raw !== 'string') {
    throw new VfsError('INVALID_PATH', 'path must be a string');
  }
  const trimmed = raw.trim().replace(/^\/+/, '');
  try {
    const clean = normalizeZipEntryPath(trimmed);
    if (!clean || clean.endsWith('/')) {
      throw new VfsError('INVALID_PATH', 'path must refer to a file, not a directory');
    }
    return clean;
  } catch (err) {
    throw new VfsError('INVALID_PATH', err.message);
  }
}

export function validateMimeType(rawMime, filePath) {
  const mime = String(rawMime || guessMimeType(filePath)).trim().toLowerCase();
  if (!ALLOWED_MIME_PREFIXES.some((prefix) => mime.startsWith(prefix))) {
    throw new VfsError('MIME_NOT_ALLOWED', `Disallowed MIME type: ${mime}`, 415);
  }
  return mime;
}

export function parseHttpRange(rangeHeader, totalBytes) {
  if (!rangeHeader || typeof rangeHeader !== 'string') {
    return null;
  }
  const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
  if (!match) {
    return { invalid: true };
  }
  const [, startStr, endStr] = match;
  if (startStr === '' && endStr === '') {
    return { invalid: true };
  }
  if (startStr === '') {
    const suffixLen = Number.parseInt(endStr, 10);
    if (!Number.isFinite(suffixLen) || suffixLen <= 0) {
      return { invalid: true };
    }
    const start = Math.max(0, totalBytes - suffixLen);
    return { start, end: totalBytes - 1 };
  }
  const start = Number.parseInt(startStr, 10);
  const end = endStr === '' ? totalBytes - 1 : Math.min(totalBytes - 1, Number.parseInt(endStr, 10));
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= totalBytes || end < start) {
    return { invalid: true };
  }
  return { start, end };
}

export class HybridVfsStore {
  constructor({
    dataDir,
    stateStore,
    signingSecret,
    maxFileBytes = DEFAULT_MAX_FILE_BYTES,
    workspaceQuotaBytes = DEFAULT_WORKSPACE_QUOTA_BYTES,
    zipLimits = DEFAULT_ZIP_LIMITS,
  }) {
    this.dataDir = dataDir;
    this.stateStore = stateStore;
    this.signingSecret = String(signingSecret || '').trim();
    this.maxFileBytes = maxFileBytes;
    this.workspaceQuotaBytes = workspaceQuotaBytes;
    this.zipLimits = { ...DEFAULT_ZIP_LIMITS, ...zipLimits };

    this.blobsDir = path.join(this.dataDir, 'vfs', 'blobs');
    this.packsDir = path.join(this.dataDir, 'vfs', 'packs');
    this.stagingDir = path.join(this.dataDir, 'vfs', 'staging');

    fs.mkdirSync(this.blobsDir, { recursive: true });
    fs.mkdirSync(this.packsDir, { recursive: true });
    fs.mkdirSync(this.stagingDir, { recursive: true });
  }

  blobPathForHash(hash) {
    if (!SHA256_HEX_RE.test(hash)) {
      throw new VfsError('INVALID_BLOB_HASH', 'Invalid SHA-256 blob hash');
    }
    return path.join(this.blobsDir, hash.slice(0, 2), hash.slice(2, 4), hash);
  }

  writeBlobAtomic(buf) {
    const hash = sha256Hex(buf);
    const target = this.blobPathForHash(hash);
    if (fs.existsSync(target)) {
      return { hash, deduplicated: true, blobPath: target };
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const tmp = path.join(this.stagingDir, `${hash}.${process.pid}.${Date.now()}.tmp`);
    fs.writeFileSync(tmp, buf);
    fs.renameSync(tmp, target);
    return { hash, deduplicated: false, blobPath: target };
  }

  putFile({
    workspace = 'default',
    filePath,
    data,
    mimeType,
    tags = [],
    owner = 'agent',
    dryRun = false,
  }) {
    const ws = normalizeWorkspace(workspace);
    const cleanPath = normalizeVfsPath(filePath);
    if (cleanPath.startsWith('packs/')) {
      throw new VfsError('READ_ONLY_MOUNT', 'Cannot write directly into read-only /packs mount namespace', 403);
    }
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data ?? '', 'utf8');
    if (buf.length > this.maxFileBytes) {
      throw new VfsError('FILE_TOO_LARGE', `File exceeds ${this.maxFileBytes} byte limit`, 413);
    }
    const mime = validateMimeType(mimeType, cleanPath);
    const existing = this.stateStore.getVfsFile(ws, cleanPath);
    const currentUsage = this.stateStore.getWorkspaceVfsUsage(ws);
    const delta = buf.length - (existing ? existing.size_bytes : 0);
    if (currentUsage + delta > this.workspaceQuotaBytes) {
      throw new VfsError('QUOTA_EXCEEDED', `Workspace "${ws}" quota exceeded (${this.workspaceQuotaBytes} bytes)`, 507);
    }

    const hash = sha256Hex(buf);
    const cleanTags = Array.isArray(tags)
      ? tags.filter((t) => typeof t === 'string' && t.trim()).map((t) => t.trim().slice(0, 40)).slice(0, 16)
      : [];

    if (dryRun) {
      return {
        dryRun: true,
        workspace: ws,
        path: cleanPath,
        sha256: hash,
        sizeBytes: buf.length,
        mimeType: mime,
        deduplicated: fs.existsSync(this.blobPathForHash(hash)),
        nextVersion: existing ? existing.version + 1 : 1,
      };
    }

    const { deduplicated } = this.writeBlobAtomic(buf);
    const row = this.stateStore.upsertVfsFile({
      workspace: ws,
      filePath: cleanPath,
      blobHash: hash,
      sizeBytes: buf.length,
      mimeType: mime,
      tags: cleanTags,
      owner: String(owner || 'agent').slice(0, 64),
    });
    this.stateStore.recordActivity({
      workspace: ws,
      actor: String(owner || 'agent'),
      action: existing ? 'vfs.update' : 'vfs.create',
      target: cleanPath,
      summary: `${cleanPath} (${buf.length} bytes, v${row.version})`,
    });
    return {
      ...row,
      deduplicated,
    };
  }

  statFile(workspace = 'default', filePath) {
    const ws = normalizeWorkspace(workspace);
    const cleanPath = normalizeVfsPath(filePath);
    if (cleanPath.startsWith('packs/')) {
      const { packId, innerPath } = this.parsePackPath(cleanPath);
      const pack = this.stateStore.getVfsPack(ws, packId);
      if (!pack) {
        return null;
      }
      const zipPath = path.join(this.packsDir, pack.zip_filename);
      if (!fs.existsSync(zipPath)) {
        return null;
      }
      const { entries } = inspectZipBuffer(fs.readFileSync(zipPath), this.zipLimits);
      const hit = entries.find((e) => e.path === innerPath);
      if (!hit) {
        return null;
      }
      return {
        workspace: ws,
        path: cleanPath,
        source: 'zip-pack',
        packId,
        readOnly: true,
        sizeBytes: hit.uncompressedSize,
        compressedSizeBytes: hit.compressedSize,
        compressionMethod: hit.method === 0 ? 'STORE' : 'DEFLATE',
        mimeType: guessMimeType(innerPath),
      };
    }
    const row = this.stateStore.getVfsFile(ws, cleanPath);
    if (!row) {
      return null;
    }
    return { ...row, source: 'blob', readOnly: false };
  }

  listFiles({ workspace = 'default', prefix = '', includePacks = true, limit = 100 } = {}) {
    const ws = normalizeWorkspace(workspace);
    const cleanPrefix = String(prefix || '').replace(/^\/+/, '');
    const files = this.stateStore.listVfsFiles(ws, cleanPrefix, Math.max(1, Math.min(500, limit))).map((f) => ({
      ...f,
      source: 'blob',
      readOnly: false,
    }));

    const packEntries = [];
    if (includePacks) {
      const packs = this.stateStore.listVfsPacks(ws);
      for (const pack of packs) {
        const packPrefix = `packs/${pack.pack_id}/`;
        if (cleanPrefix && !packPrefix.startsWith(cleanPrefix) && !cleanPrefix.startsWith(packPrefix)) {
          continue;
        }
        const zipPath = path.join(this.packsDir, pack.zip_filename);
        if (!fs.existsSync(zipPath)) {
          continue;
        }
        const { entries } = inspectZipBuffer(fs.readFileSync(zipPath), this.zipLimits);
        for (const e of entries) {
          const full = `${packPrefix}${e.path}`;
          if (cleanPrefix && !full.startsWith(cleanPrefix)) {
            continue;
          }
          packEntries.push({
            workspace: ws,
            path: full,
            source: 'zip-pack',
            packId: pack.pack_id,
            readOnly: true,
            sizeBytes: e.uncompressedSize,
            mimeType: guessMimeType(e.path),
            compressionMethod: e.method === 0 ? 'STORE' : 'DEFLATE',
          });
        }
      }
    }

    return {
      workspace: ws,
      files,
      packFiles: packEntries.slice(0, Math.max(1, Math.min(500, limit))),
      usageBytes: this.stateStore.getWorkspaceVfsUsage(ws),
      quotaBytes: this.workspaceQuotaBytes,
    };
  }

  readFileBuffer(workspace = 'default', filePath) {
    const ws = normalizeWorkspace(workspace);
    const cleanPath = normalizeVfsPath(filePath);
    if (cleanPath.startsWith('packs/')) {
      const { packId, innerPath } = this.parsePackPath(cleanPath);
      const pack = this.stateStore.getVfsPack(ws, packId);
      if (!pack) {
        throw new VfsError('NOT_FOUND', `Mounted ZIP pack not found: ${packId}`, 404);
      }
      const zipPath = path.join(this.packsDir, pack.zip_filename);
      const entry = readSingleZipEntryFromFile(zipPath, innerPath, this.zipLimits);
      if (!entry) {
        throw new VfsError('NOT_FOUND', `File not found in pack ${packId}: ${innerPath}`, 404);
      }
      return {
        data: entry.data,
        mimeType: guessMimeType(innerPath),
        sizeBytes: entry.size,
        source: 'zip-pack',
        readOnly: true,
        path: cleanPath,
      };
    }

    const row = this.stateStore.getVfsFile(ws, cleanPath);
    if (!row) {
      throw new VfsError('NOT_FOUND', `VFS file not found: ${cleanPath}`, 404);
    }
    const blobPath = this.blobPathForHash(row.blobHash);
    if (!fs.existsSync(blobPath)) {
      throw new VfsError('BLOB_MISSING', `Underlying blob missing for ${cleanPath}`, 500);
    }
    const data = fs.readFileSync(blobPath);
    return {
      data,
      mimeType: row.mimeType,
      sizeBytes: data.length,
      sha256: row.blobHash,
      version: row.version,
      source: 'blob',
      readOnly: false,
      path: cleanPath,
    };
  }

  readText(workspace = 'default', filePath, maxBytes = 256 * 1024) {
    const file = this.readFileBuffer(workspace, filePath);
    const capped = file.data.subarray(0, Math.max(1, Math.min(1024 * 1024, maxBytes)));
    return {
      workspace: normalizeWorkspace(workspace),
      path: file.path,
      source: file.source,
      readOnly: file.readOnly,
      mimeType: file.mimeType,
      sizeBytes: file.sizeBytes,
      truncated: file.data.length > capped.length,
      content: capped.toString('utf8'),
    };
  }

  deleteFile(workspace = 'default', filePath, actor = 'agent') {
    const ws = normalizeWorkspace(workspace);
    const cleanPath = normalizeVfsPath(filePath);
    if (cleanPath.startsWith('packs/')) {
      throw new VfsError('READ_ONLY_MOUNT', 'Cannot delete from a read-only ZIP pack mount', 403);
    }
    const deleted = this.stateStore.softDeleteVfsFile(ws, cleanPath);
    if (!deleted) {
      throw new VfsError('NOT_FOUND', `VFS file not found: ${cleanPath}`, 404);
    }
    this.stateStore.recordActivity({
      workspace: ws,
      actor,
      action: 'vfs.delete',
      target: cleanPath,
      summary: `Soft-deleted ${cleanPath}`,
    });
    return { deleted: true, workspace: ws, path: cleanPath };
  }

  parsePackPath(cleanPath) {
    const parts = cleanPath.split('/');
    if (parts.length < 3 || parts[0] !== 'packs') {
      throw new VfsError('INVALID_PATH', `Invalid pack path: ${cleanPath}`);
    }
    const packId = parts[1];
    if (!PACK_ID_RE.test(packId)) {
      throw new VfsError('INVALID_PACK_ID', `Invalid pack ID: ${packId}`);
    }
    return { packId, innerPath: parts.slice(2).join('/') };
  }

  mountZipPack({ workspace = 'default', packId, zipBuffer, actor = 'agent', dryRun = false }) {
    const ws = normalizeWorkspace(workspace);
    const pid = String(packId || '').trim().toLowerCase();
    if (!PACK_ID_RE.test(pid)) {
      throw new VfsError('INVALID_PACK_ID', 'packId must match ^[a-z0-9][a-z0-9-]{1,48}$');
    }
    const buf = Buffer.isBuffer(zipBuffer) ? zipBuffer : Buffer.from(zipBuffer);
    let info;
    try {
      info = inspectZipBuffer(buf, this.zipLimits);
    } catch (err) {
      if (err instanceof ZipSecurityError) {
        throw new VfsError(err.code, err.message, 400);
      }
      throw err;
    }
    const digest = sha256Hex(buf);
    if (dryRun) {
      return {
        dryRun: true,
        workspace: ws,
        packId: pid,
        mountPath: `/packs/${pid}/`,
        entryCount: info.entries.length,
        totalUncompressedBytes: info.totalUncompressedBytes,
        sha256: digest,
      };
    }

    const zipFilename = `${ws}--${pid}.zip`;
    const target = path.join(this.packsDir, zipFilename);
    const tmp = path.join(this.stagingDir, `${zipFilename}.${process.pid}.${Date.now()}.tmp`);
    fs.writeFileSync(tmp, buf);
    fs.renameSync(tmp, target);

    const row = this.stateStore.upsertVfsPack({
      workspace: ws,
      packId: pid,
      zipFilename,
      entryCount: info.entries.length,
      totalBytes: info.totalUncompressedBytes,
      archiveBytes: buf.length,
      sha256: digest,
    });
    this.stateStore.recordActivity({
      workspace: ws,
      actor,
      action: 'vfs.mount_zip',
      target: `/packs/${pid}/`,
      summary: `Mounted read-only ZIP pack ${pid} (${info.entries.length} entries)`,
    });
    return {
      ...row,
      mountPath: `/packs/${pid}/`,
    };
  }

  unmountZipPack(workspace = 'default', packId, actor = 'agent') {
    const ws = normalizeWorkspace(workspace);
    const pid = String(packId || '').trim().toLowerCase();
    const existing = this.stateStore.getVfsPack(ws, pid);
    if (!existing) {
      throw new VfsError('NOT_FOUND', `ZIP pack not found: ${pid}`, 404);
    }
    const zipPath = path.join(this.packsDir, existing.zip_filename);
    if (fs.existsSync(zipPath)) {
      fs.unlinkSync(zipPath);
    }
    this.stateStore.deleteVfsPack(ws, pid);
    this.stateStore.recordActivity({
      workspace: ws,
      actor,
      action: 'vfs.unmount_zip',
      target: `/packs/${pid}/`,
      summary: `Unmounted ZIP pack ${pid}`,
    });
    return { unmounted: true, workspace: ws, packId: pid };
  }

  exportWorkspaceZip({ workspace = 'default', prefix = '' } = {}) {
    const ws = normalizeWorkspace(workspace);
    const files = this.stateStore.listVfsFiles(ws, String(prefix || '').replace(/^\/+/, ''), 500);
    const entries = [];
    const manifestFiles = [];

    for (const f of files) {
      const blobPath = this.blobPathForHash(f.blobHash);
      if (!fs.existsSync(blobPath)) {
        continue;
      }
      const data = fs.readFileSync(blobPath);
      entries.push({ path: f.path, data });
      manifestFiles.push({
        path: f.path,
        sha256: f.blobHash,
        sizeBytes: f.sizeBytes,
        mimeType: f.mimeType,
        version: f.version,
        tags: f.tags,
      });
    }

    const manifest = {
      format: 'servant-vfs-snapshot-v1',
      workspace: ws,
      exportedAt: new Date().toISOString(),
      fileCount: manifestFiles.length,
      files: manifestFiles,
    };
    entries.push({
      path: 'manifest.json',
      data: Buffer.from(JSON.stringify(manifest, null, 2), 'utf8'),
      store: false,
    });

    const zipBuf = buildZipBuffer(entries);
    return {
      workspace: ws,
      fileCount: manifestFiles.length,
      archiveBytes: zipBuf.length,
      sha256: sha256Hex(zipBuf),
      zipBuffer: zipBuf,
      manifest,
    };
  }

  importWorkspaceZip({ workspace = 'default', zipBuffer, actor = 'agent', dryRun = false }) {
    const ws = normalizeWorkspace(workspace);
    const buf = Buffer.isBuffer(zipBuffer) ? zipBuffer : Buffer.from(zipBuffer);
    let extracted;
    try {
      extracted = extractZipBuffer(buf, this.zipLimits);
    } catch (err) {
      if (err instanceof ZipSecurityError) {
        throw new VfsError(err.code, err.message, 400);
      }
      throw err;
    }

    let manifestMap = new Map();
    const manifestEntry = extracted.find((e) => e.path === 'manifest.json');
    if (manifestEntry) {
      try {
        const parsed = JSON.parse(manifestEntry.data.toString('utf8'));
        if (parsed && parsed.format === 'servant-vfs-snapshot-v1' && Array.isArray(parsed.files)) {
          for (const item of parsed.files) {
            if (item && typeof item.path === 'string') {
              manifestMap.set(item.path, item);
            }
          }
        }
      } catch {
        // Ignore non-snapshot manifest.json and treat as a normal file
      }
    }

    const toImport = extracted.filter((e) => !(manifestMap.size > 0 && e.path === 'manifest.json'));
    const totalBytes = toImport.reduce((acc, item) => acc + item.size, 0);
    if (this.stateStore.getWorkspaceVfsUsage(ws) + totalBytes > this.workspaceQuotaBytes) {
      throw new VfsError('QUOTA_EXCEEDED', `Importing archive would exceed workspace "${ws}" quota`, 507);
    }

    if (dryRun) {
      return {
        dryRun: true,
        workspace: ws,
        wouldImportCount: toImport.length,
        totalBytes,
        paths: toImport.map((e) => e.path),
      };
    }

    const imported = [];
    for (const item of toImport) {
      const meta = manifestMap.get(item.path);
      if (meta && typeof meta.sha256 === 'string' && meta.sha256 !== item.sha256) {
        throw new VfsError('CHECKSUM_MISMATCH', `Snapshot checksum mismatch for ${item.path}`, 400);
      }
      const res = this.putFile({
        workspace: ws,
        filePath: item.path,
        data: item.data,
        mimeType: meta?.mimeType,
        tags: meta?.tags || [],
        owner: actor,
      });
      imported.push(res.path);
    }

    return {
      workspace: ws,
      importedCount: imported.length,
      importedPaths: imported,
    };
  }

  signDownloadUrl({ workspace = 'default', blobHash, mimeType, fileName, ttlSeconds = 300, baseUrl = '' }) {
    if (!this.signingSecret) {
      throw new VfsError('SIGNING_SECRET_UNCONFIGURED', 'VFS_SIGNING_SECRET is not configured', 503);
    }
    if (!SHA256_HEX_RE.test(blobHash)) {
      throw new VfsError('INVALID_BLOB_HASH', 'Invalid SHA-256 blob hash');
    }
    const ws = normalizeWorkspace(workspace);
    const boundedTtl = Math.max(10, Math.min(86400, Number(ttlSeconds) || 300));
    const expiresAt = Math.floor(Date.now() / 1000) + boundedTtl;
    const safeName = path.posix.basename(String(fileName || blobHash)).replace(/[^a-zA-Z0-9._-]/g, '_');
    const payload = `${ws}:${blobHash}:${expiresAt}:${safeName}`;
    const sig = crypto.createHmac('sha256', this.signingSecret).update(payload).digest('hex');
    const query = new URLSearchParams({
      ws,
      exp: String(expiresAt),
      name: safeName,
      sig,
    });
    if (mimeType) {
      query.set('mime', String(mimeType));
    }
    const relUrl = `/vfs/download/${blobHash}?${query.toString()}`;
    return {
      url: baseUrl ? `${baseUrl.replace(/\/$/, '')}${relUrl}` : relUrl,
      expiresAt: new Date(expiresAt * 1000).toISOString(),
      blobHash,
      workspace: ws,
      fileName: safeName,
    };
  }

  verifyDownloadSignature({ workspace, blobHash, expiresAtStr, fileName, signature }) {
    if (!this.signingSecret || !signature || !SHA256_HEX_RE.test(blobHash)) {
      return false;
    }
    const expiresAt = Number.parseInt(String(expiresAtStr || ''), 10);
    if (!Number.isFinite(expiresAt) || expiresAt < Math.floor(Date.now() / 1000)) {
      return false;
    }
    const safeName = path.posix.basename(String(fileName || blobHash)).replace(/[^a-zA-Z0-9._-]/g, '_');
    const payload = `${workspace}:${blobHash}:${expiresAt}:${safeName}`;
    const expected = crypto.createHmac('sha256', this.signingSecret).update(payload).digest('hex');
    const a = Buffer.from(expected, 'utf8');
    const b = Buffer.from(String(signature), 'utf8');
    if (a.length !== b.length) {
      return false;
    }
    return crypto.timingSafeEqual(a, b);
  }
}
