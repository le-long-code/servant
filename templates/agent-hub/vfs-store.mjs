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
export const MAGIC_SNIFF_BYTES = 512;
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
  'application/gzip',
  'application/xml',
  'application/yaml',
  'application/wasm',
  'application/octet-stream',
];

export const BLOCKED_ACTIVE_MIMES = new Set([
  'text/html',
  'application/xhtml+xml',
  'image/svg+xml',
  'text/javascript',
  'application/javascript',
]);

export const INLINE_SAFE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'application/pdf',
]);

export const DEFAULT_DISALLOWED_EXTENSIONS = [
  '.php', '.phtml', '.phar',
  '.html', '.htm', '.xhtml', '.svg',
  '.js', '.mjs', '.cjs',
  '.exe', '.dll', '.sh', '.bat', '.cmd', '.ps1',
];

export function normalizeChangeCursor(raw) {
  if (raw === undefined || raw === null || raw === '') {
    return 0;
  }
  const str = String(raw).trim();
  if (!str || str === '0') {
    return 0;
  }
  const match = /^seq:(\d+)$/.exec(str);
  if (!match) {
    throw new VfsError('INVALID_CURSOR', 'sinceCursor must be empty or match "seq:<non-negative-integer>"', 400);
  }
  const seq = Number.parseInt(match[1], 10);
  if (!Number.isSafeInteger(seq) || seq < 0) {
    throw new VfsError('INVALID_CURSOR', 'sinceCursor integer is out of range', 400);
  }
  return seq;
}

const BLOCKED_EXECUTABLE_MIMES = new Set([
  'application/x-elf',
  'application/x-msdownload',
  'application/x-mach-binary',
]);

const BINARY_VERIFY_PREFIXES = [
  'image/',
  'audio/',
  'video/',
  'application/pdf',
  'application/zip',
  'application/gzip',
];

export class VfsError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = 'VfsError';
    this.code = code;
    this.status = status;
  }
}

export function normalizeBaseMime(rawMime) {
  return String(rawMime || '')
    .split(';')[0]
    .trim()
    .toLowerCase();
}

export function isActiveWebMime(rawMime) {
  return BLOCKED_ACTIVE_MIMES.has(normalizeBaseMime(rawMime));
}

function resolveConfinedPath(baseDir, targetPath, errorCode = 'INVALID_PATH') {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  if (resolvedTarget === resolvedBase || !resolvedTarget.startsWith(`${resolvedBase}${path.sep}`)) {
    throw new VfsError(errorCode, 'Resolved path escapes storage directory', 400);
  }
  return resolvedTarget;
}

function hasPrefixBytes(buf, bytes) {
  if (buf.length < bytes.length) return false;
  for (let i = 0; i < bytes.length; i += 1) {
    if (buf[i] !== bytes[i]) return false;
  }
  return true;
}

/**
 * Zero-dependency magic-byte signature detector for multimedia, documents,
 * archives, active web markup, and executable binaries.
 */
export function detectMimeFromMagicBytes(buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) {
    return null;
  }

  // Executables (reject on media upload)
  if (hasPrefixBytes(buf, [0x7f, 0x45, 0x4c, 0x46])) return 'application/x-elf';
  if (hasPrefixBytes(buf, [0x4d, 0x5a])) return 'application/x-msdownload';
  if (
    hasPrefixBytes(buf, [0xfe, 0xed, 0xfa, 0xce]) ||
    hasPrefixBytes(buf, [0xfe, 0xed, 0xfa, 0xcf]) ||
    hasPrefixBytes(buf, [0xcf, 0xfa, 0xed, 0xfe]) ||
    hasPrefixBytes(buf, [0xce, 0xfa, 0xed, 0xfe]) ||
    hasPrefixBytes(buf, [0xca, 0xfe, 0xba, 0xbe])
  ) {
    return 'application/x-mach-binary';
  }

  // Images
  if (hasPrefixBytes(buf, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (hasPrefixBytes(buf, [0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (hasPrefixBytes(buf, [0x47, 0x49, 0x46, 0x38, 0x37, 0x61]) || hasPrefixBytes(buf, [0x47, 0x49, 0x46, 0x38, 0x39, 0x61])) {
    return 'image/gif';
  }
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF') {
    const riffKind = buf.subarray(8, 12).toString('ascii');
    if (riffKind === 'WEBP') return 'image/webp';
    if (riffKind === 'WAVE') return 'audio/wav';
  }
  if (hasPrefixBytes(buf, [0x42, 0x4d])) return 'image/bmp';
  if (hasPrefixBytes(buf, [0x00, 0x00, 0x01, 0x00])) return 'image/x-icon';
  if (hasPrefixBytes(buf, [0x49, 0x49, 0x2a, 0x00]) || hasPrefixBytes(buf, [0x4d, 0x4d, 0x00, 0x2a])) return 'image/tiff';

  // Documents & archives
  if (buf.length >= 5 && buf.subarray(0, 5).toString('ascii') === '%PDF-') return 'application/pdf';
  if (
    hasPrefixBytes(buf, [0x50, 0x4b, 0x03, 0x04]) ||
    hasPrefixBytes(buf, [0x50, 0x4b, 0x05, 0x06]) ||
    hasPrefixBytes(buf, [0x50, 0x4b, 0x07, 0x08])
  ) {
    return 'application/zip';
  }
  if (hasPrefixBytes(buf, [0x1f, 0x8b])) return 'application/gzip';

  // WebM / Matroska
  if (hasPrefixBytes(buf, [0x1a, 0x45, 0xdf, 0xa3])) return 'video/webm';

  // Audio
  if (buf.length >= 4 && buf.subarray(0, 4).toString('ascii') === 'OggS') return 'audio/ogg';
  if (buf.length >= 4 && buf.subarray(0, 4).toString('ascii') === 'fLaC') return 'audio/flac';
  if (buf.length >= 3 && buf.subarray(0, 3).toString('ascii') === 'ID3') return 'audio/mpeg';
  if (buf.length >= 2 && buf[0] === 0xff && (buf[1] === 0xfb || buf[1] === 0xf3 || buf[1] === 0xf2)) {
    return 'audio/mpeg';
  }

  // ISO BMFF (MP4 / MOV / AVIF / HEIC)
  if (buf.length >= 12 && buf.subarray(4, 8).toString('ascii') === 'ftyp') {
    const brand = buf.subarray(8, 12).toString('ascii').toLowerCase();
    if (brand === 'avif' || brand === 'avis') return 'image/avif';
    if (brand === 'heic' || brand === 'heix' || brand === 'hevc' || brand === 'mif1') return 'image/heic';
    if (brand === 'qt  ') return 'video/quicktime';
    if (brand === 'm4a ') return 'audio/mp4';
    return 'video/mp4';
  }

  // Active web markup sniffing (strip UTF-8 BOM + whitespace)
  const headText = buf
    .subarray(0, MAGIC_SNIFF_BYTES)
    .toString('utf8')
    .replace(/^\uFEFF/, '')
    .trimStart()
    .toLowerCase();
  if (/^<svg[\s>/]/i.test(headText) || (/^<\?xml/i.test(headText) && /<svg[\s>/]/i.test(headText))) {
    return 'image/svg+xml';
  }
  if (/^<!doctype\s+html[\s>/]/i.test(headText) || /^<html[\s>/]/i.test(headText) || /^<script[\s>/]/i.test(headText)) {
    return 'text/html';
  }

  return null;
}

const JPEG_SOF_MARKERS = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7,
  0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
]);

const DIM_PEEK_BYTES_JPEG = 65_536;

/**
 * Zero-dependency image dimension parser supporting PNG, GIF, JPEG (SOF*), and WebP (VP8/VP8L/VP8X).
 * Returns { width, height } or null when unknown/truncated.
 */
export function parseImageDimensions(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 10) {
    return null;
  }

  // PNG: 8-byte signature + 4-byte length + 'IHDR' + 4-byte width + 4-byte height
  if (buf.length >= 24 && hasPrefixBytes(buf, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    if (buf.subarray(12, 16).toString('ascii') === 'IHDR') {
      const width = buf.readUInt32BE(16);
      const height = buf.readUInt32BE(20);
      if (width > 0 && height > 0) return { width, height };
    }
    return null;
  }

  // GIF: 'GIF87a' / 'GIF89a' + uint16LE width + uint16LE height
  if (hasPrefixBytes(buf, [0x47, 0x49, 0x46, 0x38, 0x37, 0x61]) || hasPrefixBytes(buf, [0x47, 0x49, 0x46, 0x38, 0x39, 0x61])) {
    const width = buf.readUInt16LE(6);
    const height = buf.readUInt16LE(8);
    if (width > 0 && height > 0) return { width, height };
    return null;
  }

  // WebP: RIFF....WEBP followed by VP8X, VP8L, or VP8 chunk
  if (buf.length >= 25 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') {
    const chunk = buf.subarray(12, 16).toString('ascii');
    if (chunk === 'VP8X' && buf.length >= 30) {
      const width = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
      const height = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
      if (width > 0 && height > 0) return { width, height };
    } else if (chunk === 'VP8L' && buf.length >= 25 && buf[20] === 0x2f) {
      const b1 = buf[21];
      const b2 = buf[22];
      const b3 = buf[23];
      const b4 = buf[24];
      const width = 1 + (((b2 & 0x3f) << 8) | b1);
      const height = 1 + (((b4 & 0x0f) << 10) | (b3 << 2) | ((b2 & 0xc0) >> 6));
      if (width > 0 && height > 0) return { width, height };
    } else if (chunk === 'VP8 ' && buf.length >= 30) {
      if (buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
        const width = buf.readUInt16LE(26) & 0x3fff;
        const height = buf.readUInt16LE(28) & 0x3fff;
        if (width > 0 && height > 0) return { width, height };
      }
    }
    return null;
  }

  // JPEG: scan segments for SOF marker
  if (hasPrefixBytes(buf, [0xff, 0xd8])) {
    let offset = 2;
    while (offset + 4 < buf.length) {
      if (buf[offset] !== 0xff) {
        offset += 1;
        continue;
      }
      while (offset < buf.length && buf[offset] === 0xff) {
        offset += 1;
      }
      if (offset >= buf.length) break;
      const marker = buf[offset];
      offset += 1;
      if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
        continue;
      }
      if (offset + 2 > buf.length) break;
      const segLen = buf.readUInt16BE(offset);
      if (segLen < 2) break;
      if (JPEG_SOF_MARKERS.has(marker)) {
        if (offset + 7 <= buf.length) {
          const height = buf.readUInt16BE(offset + 3);
          const width = buf.readUInt16BE(offset + 5);
          if (width > 0 && height > 0) return { width, height };
        }
        return null;
      }
      if (marker === 0xda) {
        // Start of Scan reached without SOF header
        break;
      }
      offset += segLen;
    }
  }

  return null;
}

function areMimesCompatible(declaredBase, detectedBase) {
  if (declaredBase === detectedBase) return true;
  if (declaredBase === 'image/jpg' && detectedBase === 'image/jpeg') return true;
  if ((declaredBase === 'video/mp4' || declaredBase === 'video/quicktime' || declaredBase === 'video/x-m4v') &&
      (detectedBase === 'video/mp4' || detectedBase === 'video/quicktime')) {
    return true;
  }
  if ((declaredBase === 'audio/mp4' || declaredBase === 'audio/x-m4a') &&
      (detectedBase === 'audio/mp4' || detectedBase === 'video/mp4')) {
    return true;
  }
  if ((declaredBase === 'audio/mp3' || declaredBase === 'audio/mpeg') && detectedBase === 'audio/mpeg') {
    return true;
  }
  if ((declaredBase === 'audio/x-wav' || declaredBase === 'audio/wave') && detectedBase === 'audio/wav') {
    return true;
  }
  if (declaredBase === 'video/x-matroska' && detectedBase === 'video/webm') {
    return true;
  }
  return false;
}

export function validateMediaContent({ headerBuf, declaredMime, filePath, strictMedia = false }) {
  const mime = validateMimeType(declaredMime, filePath);
  const declaredBase = normalizeBaseMime(mime);
  const detectedMime = detectMimeFromMagicBytes(headerBuf);

  if (strictMedia && BLOCKED_ACTIVE_MIMES.has(declaredBase)) {
    throw new VfsError(
      'ACTIVE_CONTENT_BLOCKED',
      `Active web MIME type is blocked for multimedia upload: ${declaredBase}`,
      415
    );
  }

  if (detectedMime && BLOCKED_EXECUTABLE_MIMES.has(detectedMime)) {
    if (strictMedia || declaredBase !== 'application/octet-stream') {
      throw new VfsError(
        'EXECUTABLE_REJECTED',
        `Executable binary signature detected (${detectedMime}) and rejected`,
        415
      );
    }
  }

  if (detectedMime && BLOCKED_ACTIVE_MIMES.has(detectedMime)) {
    if (strictMedia || BINARY_VERIFY_PREFIXES.some((prefix) => declaredBase.startsWith(prefix))) {
      throw new VfsError(
        'ACTIVE_CONTENT_BLOCKED',
        `Active web markup signature detected (${detectedMime}) and blocked`,
        415
      );
    }
  }

  const requiresBinaryCheck = BINARY_VERIFY_PREFIXES.some((prefix) => declaredBase.startsWith(prefix));
  if (requiresBinaryCheck) {
    if (!detectedMime || !areMimesCompatible(declaredBase, detectedMime)) {
      throw new VfsError(
        'MIME_MISMATCH',
        `Declared MIME type "${declaredBase}" does not match file signature "${detectedMime || 'unknown'}"`,
        415
      );
    }
    return { mimeType: mime, detectedMime, magicVerified: true };
  }

  if (detectedMime && declaredBase === 'application/octet-stream') {
    return { mimeType: detectedMime, detectedMime, magicVerified: true };
  }

  return {
    mimeType: mime,
    detectedMime: detectedMime || null,
    magicVerified: Boolean(detectedMime),
  };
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
  const base = normalizeBaseMime(mime);
  if (!base || !ALLOWED_MIME_PREFIXES.some((prefix) => base.startsWith(prefix))) {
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
    const candidate = path.join(this.blobsDir, hash.slice(0, 2), hash.slice(2, 4), hash);
    return resolveConfinedPath(this.blobsDir, candidate, 'INVALID_BLOB_HASH');
  }

  writeBlobAtomic(buf) {
    const hash = sha256Hex(buf);
    const target = this.blobPathForHash(hash);
    if (fs.existsSync(target)) {
      return { hash, deduplicated: true, blobPath: target };
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const tmp = resolveConfinedPath(
      this.stagingDir,
      path.join(this.stagingDir, `${hash}.${process.pid}.${crypto.randomUUID()}.tmp`),
      'INVALID_PATH'
    );
    fs.writeFileSync(tmp, buf);
    fs.renameSync(tmp, target);
    return { hash, deduplicated: false, blobPath: target };
  }

  sanitizeTags(tags) {
    return Array.isArray(tags)
      ? tags.filter((t) => typeof t === 'string' && t.trim()).map((t) => t.trim().slice(0, 40)).slice(0, 16)
      : [];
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
    const validation = validateMediaContent({
      headerBuf: buf.subarray(0, MAGIC_SNIFF_BYTES),
      declaredMime: mimeType,
      filePath: cleanPath,
      strictMedia: false,
    });
    const mime = validation.mimeType;
    const existing = this.stateStore.getVfsFile(ws, cleanPath);
    const currentUsage = this.stateStore.getWorkspaceVfsUsage(ws);
    const delta = buf.length - (existing ? existing.size_bytes : 0);
    if (currentUsage + delta > this.workspaceQuotaBytes) {
      throw new VfsError('QUOTA_EXCEEDED', `Workspace "${ws}" quota exceeded (${this.workspaceQuotaBytes} bytes)`, 507);
    }

    const hash = sha256Hex(buf);
    const cleanTags = this.sanitizeTags(tags);
    const dims = parseImageDimensions(buf);

    if (dryRun) {
      return {
        dryRun: true,
        workspace: ws,
        path: cleanPath,
        sha256: hash,
        sizeBytes: buf.length,
        mimeType: mime,
        detectedMime: validation.detectedMime,
        magicVerified: validation.magicVerified,
        width: dims?.width ?? null,
        height: dims?.height ?? null,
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
      width: dims?.width ?? null,
      height: dims?.height ?? null,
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
      detectedMime: validation.detectedMime,
      magicVerified: validation.magicVerified,
      deduplicated,
    };
  }

  /**
   * Stream a binary upload directly into staging while hashing SHA-256 on the fly,
   * validating magic bytes within the first 512 bytes, and enforcing size/quota caps
   * before atomic CAS commit. Never buffers the full upload in memory.
   */
  async putFileStream({
    workspace = 'default',
    filePath,
    stream,
    mimeType,
    tags = [],
    owner = 'agent',
    expectedSha256 = '',
    maxBytes,
  }) {
    const ws = normalizeWorkspace(workspace);
    const cleanPath = normalizeVfsPath(filePath);
    if (cleanPath.startsWith('packs/')) {
      throw new VfsError('READ_ONLY_MOUNT', 'Cannot write directly into read-only /packs mount namespace', 403);
    }
    const normalizedExpected = String(expectedSha256 || '').trim().toLowerCase();
    if (normalizedExpected && !SHA256_HEX_RE.test(normalizedExpected)) {
      throw new VfsError('INVALID_BLOB_HASH', 'expectedSha256 must be a 64-character lowercase hex SHA-256 digest', 400);
    }

    const effectiveMaxBytes = Number.isFinite(maxBytes) && maxBytes > 0
      ? Math.min(maxBytes, this.maxFileBytes)
      : this.maxFileBytes;
    const existing = this.stateStore.getVfsFile(ws, cleanPath);
    const currentUsage = this.stateStore.getWorkspaceVfsUsage(ws);
    const maxAllowedByQuota = this.workspaceQuotaBytes - currentUsage + (existing ? existing.size_bytes : 0);
    if (maxAllowedByQuota < 0) {
      throw new VfsError('QUOTA_EXCEEDED', `Workspace "${ws}" quota exceeded (${this.workspaceQuotaBytes} bytes)`, 507);
    }

    // Fail fast on blocked declared MIME before reading any upload bytes.
    const declaredCandidate = validateMimeType(mimeType, cleanPath);
    if (isActiveWebMime(declaredCandidate)) {
      throw new VfsError(
        'ACTIVE_CONTENT_BLOCKED',
        `Active web MIME type is blocked for multimedia upload: ${normalizeBaseMime(declaredCandidate)}`,
        415
      );
    }

    const tmpPath = resolveConfinedPath(
      this.stagingDir,
      path.join(this.stagingDir, `upload.${process.pid}.${crypto.randomUUID()}.tmp`),
      'INVALID_PATH'
    );
    const hasher = crypto.createHash('sha256');
    const headChunks = [];
    let headLen = 0;
    const dimChunks = [];
    let dimLen = 0;
    let totalBytes = 0;
    let validation = null;
    let committed = false;
    let handle = null;

    try {
      handle = await fs.promises.open(tmpPath, 'wx', 0o600);
      for await (const rawChunk of stream) {
        const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
        totalBytes += chunk.length;

        if (totalBytes > effectiveMaxBytes) {
          throw new VfsError('FILE_TOO_LARGE', `File exceeds ${effectiveMaxBytes} byte limit`, 413);
        }
        if (totalBytes > maxAllowedByQuota) {
          throw new VfsError('QUOTA_EXCEEDED', `Workspace "${ws}" quota exceeded (${this.workspaceQuotaBytes} bytes)`, 507);
        }

        if (!validation) {
          const remaining = MAGIC_SNIFF_BYTES - headLen;
          if (remaining > 0) {
            const slice = chunk.subarray(0, remaining);
            headChunks.push(slice);
            headLen += slice.length;
          }
          if (headLen >= MAGIC_SNIFF_BYTES) {
            const headerBuf = Buffer.concat(headChunks, headLen);
            validation = validateMediaContent({
              headerBuf,
              declaredMime: declaredCandidate,
              filePath: cleanPath,
              strictMedia: true,
            });
            if (validation.detectedMime === 'image/jpeg') {
              dimChunks.push(headerBuf);
              dimLen = headerBuf.length;
            }
          }
        } else if (validation.detectedMime === 'image/jpeg' && dimLen < DIM_PEEK_BYTES_JPEG) {
          const remain = DIM_PEEK_BYTES_JPEG - dimLen;
          const slice = chunk.subarray(0, remain);
          dimChunks.push(slice);
          dimLen += slice.length;
        }

        hasher.update(chunk);
        await handle.write(chunk);
      }

      if (!validation) {
        const headerBuf = headLen > 0 ? Buffer.concat(headChunks, headLen) : Buffer.alloc(0);
        validation = validateMediaContent({
          headerBuf,
          declaredMime: declaredCandidate,
          filePath: cleanPath,
          strictMedia: true,
        });
        if (validation.detectedMime && validation.detectedMime.startsWith('image/')) {
          dimChunks.push(headerBuf);
          dimLen = headerBuf.length;
        }
      }

      await handle.close();
      handle = null;

      const hash = hasher.digest('hex');
      if (normalizedExpected && hash !== normalizedExpected) {
        throw new VfsError('CHECKSUM_MISMATCH', `Uploaded SHA-256 ${hash} did not match expected ${normalizedExpected}`, 400);
      }

      const dimsBuf = dimLen > 0
        ? Buffer.concat(dimChunks, dimLen)
        : (headLen > 0 ? Buffer.concat(headChunks, headLen) : Buffer.alloc(0));
      const dims = validation.detectedMime && validation.detectedMime.startsWith('image/')
        ? parseImageDimensions(dimsBuf)
        : null;

      const targetPath = this.blobPathForHash(hash);
      let deduplicated = false;
      if (fs.existsSync(targetPath)) {
        deduplicated = true;
        await fs.promises.unlink(tmpPath);
      } else {
        fs.mkdirSync(path.dirname(targetPath), { recursive: true });
        await fs.promises.rename(tmpPath, targetPath);
      }
      committed = true;

      const cleanTags = this.sanitizeTags(tags);
      const row = this.stateStore.upsertVfsFile({
        workspace: ws,
        filePath: cleanPath,
        blobHash: hash,
        sizeBytes: totalBytes,
        mimeType: validation.mimeType,
        tags: cleanTags,
        owner: String(owner || 'agent').slice(0, 64),
        width: dims?.width ?? null,
        height: dims?.height ?? null,
      });
      this.stateStore.recordActivity({
        workspace: ws,
        actor: String(owner || 'agent'),
        action: existing ? 'vfs.upload_update' : 'vfs.upload',
        target: cleanPath,
        summary: `Streamed ${cleanPath} (${totalBytes} bytes, v${row.version}, magic=${validation.magicVerified})`,
      });
      return {
        ...row,
        detectedMime: validation.detectedMime,
        magicVerified: validation.magicVerified,
        deduplicated,
        updated: Boolean(existing),
      };
    } finally {
      if (handle) {
        try {
          await handle.close();
        } catch {
          // Best-effort close
        }
      }
      if (!committed) {
        try {
          await fs.promises.unlink(tmpPath);
        } catch {
          // Already removed or never created
        }
      }
    }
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

  /**
   * Two-phase content-addressed blob garbage collector.
   * Phase 1: Collect unreferenced soft-deleted blobs older than graceDays plus orphan files on disk.
   * Phase 2 (when dryRun=false): Unlink confined blob files and purge eligible soft-deleted DB rows.
   */
  collectGarbage({ graceDays = 7, dryRun = false, actor = 'agent', now = new Date() } = {}) {
    const numericGrace = Number(graceDays);
    const boundedGraceDays = Number.isFinite(numericGrace) ? Math.max(0, Math.min(365, numericGrace)) : 7;
    const cutoffMs = now.getTime() - boundedGraceDays * 86_400_000;
    const cutoffIso = new Date(cutoffMs).toISOString();

    const activeHashes = this.stateStore.listActiveBlobHashes();
    const recentDeletedHashes = this.stateStore.listRecentDeletedBlobHashes(cutoffIso);
    const dbCandidates = this.stateStore.listUnreferencedBlobHashes(cutoffIso);

    const candidateMap = new Map();
    for (const item of dbCandidates) {
      if (activeHashes.has(item.blobHash) || !SHA256_HEX_RE.test(item.blobHash)) {
        continue;
      }
      const p = this.blobPathForHash(item.blobHash);
      const exists = fs.existsSync(p);
      const sizeBytes = exists ? fs.statSync(p).size : 0;
      candidateMap.set(item.blobHash, {
        blobHash: item.blobHash,
        source: 'soft_deleted',
        blobPath: p,
        exists,
        sizeBytes,
        deletedCount: item.deletedCount,
      });
    }

    // Also inspect disk for orphan CAS blobs not tracked in any active or recent-grace row.
    if (fs.existsSync(this.blobsDir)) {
      for (const l1 of fs.readdirSync(this.blobsDir, { withFileTypes: true })) {
        if (!l1.isDirectory() || !/^[a-f0-9]{2}$/.test(l1.name)) continue;
        const l1Path = resolveConfinedPath(this.blobsDir, path.join(this.blobsDir, l1.name));
        for (const l2 of fs.readdirSync(l1Path, { withFileTypes: true })) {
          if (!l2.isDirectory() || !/^[a-f0-9]{2}$/.test(l2.name)) continue;
          const l2Path = resolveConfinedPath(this.blobsDir, path.join(l1Path, l2.name));
          for (const entry of fs.readdirSync(l2Path, { withFileTypes: true })) {
            if (!entry.isFile() || !SHA256_HEX_RE.test(entry.name)) continue;
            const hash = entry.name;
            if (activeHashes.has(hash) || recentDeletedHashes.has(hash) || candidateMap.has(hash)) {
              continue;
            }
            const blobPath = resolveConfinedPath(this.blobsDir, path.join(l2Path, hash));
            const st = fs.statSync(blobPath);
            if (st.mtimeMs <= cutoffMs) {
              candidateMap.set(hash, {
                blobHash: hash,
                source: 'orphan_disk',
                blobPath,
                exists: true,
                sizeBytes: st.size,
                deletedCount: 0,
              });
            }
          }
        }
      }
    }

    const candidates = Array.from(candidateMap.values());
    const reclaimableBytes = candidates.reduce((sum, c) => sum + c.sizeBytes, 0);
    const dbHashes = dbCandidates.map((d) => d.blobHash);

    if (dryRun) {
      return {
        dryRun: true,
        graceDays: boundedGraceDays,
        cutoffIso,
        candidateBlobCount: candidates.length,
        deletedBlobCount: 0,
        purgedRowCount: 0,
        reclaimableBytes,
        reclaimedBytes: 0,
        candidates: candidates.map((c) => ({
          blobHash: c.blobHash,
          source: c.source,
          sizeBytes: c.sizeBytes,
          existsOnDisk: c.exists,
        })),
      };
    }

    let deletedBlobCount = 0;
    let reclaimedBytes = 0;
    for (const c of candidates) {
      if (c.exists) {
        const confined = resolveConfinedPath(this.blobsDir, c.blobPath, 'INVALID_BLOB_HASH');
        if (fs.existsSync(confined)) {
          fs.unlinkSync(confined);
          deletedBlobCount += 1;
          reclaimedBytes += c.sizeBytes;
        }
      }
    }
    const purgedRowCount = this.stateStore.purgeSoftDeletedVfsRows(cutoffIso, dbHashes);
    this.stateStore.recordActivity({
      workspace: 'default',
      actor,
      action: 'vfs.gc',
      target: 'blobs',
      summary: `GC removed ${deletedBlobCount} blob(s) (${reclaimedBytes} bytes), purged ${purgedRowCount} row(s)`,
    });

    return {
      dryRun: false,
      graceDays: boundedGraceDays,
      cutoffIso,
      candidateBlobCount: candidates.length,
      deletedBlobCount,
      purgedRowCount,
      reclaimableBytes,
      reclaimedBytes,
    };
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

  listChanges({ workspace = 'default', prefix = '', sinceCursor = '', includeDeleted = true, limit = 100 } = {}) {
    const ws = normalizeWorkspace(workspace);
    const cleanPrefix = String(prefix || '').replace(/^\/+/, '');
    const sinceSeq = normalizeChangeCursor(sinceCursor);
    return this.stateStore.listVfsChanges({
      workspace: ws,
      prefix: cleanPrefix,
      sinceSeq,
      includeDeleted: includeDeleted !== false,
      limit,
    });
  }

  statFilesBatch({ workspace = 'default', paths = [] } = {}) {
    const ws = normalizeWorkspace(workspace);
    if (!Array.isArray(paths)) {
      throw new VfsError('INVALID_PATHS', 'paths must be an array of relative file paths', 400);
    }
    if (paths.length > 200) {
      throw new VfsError('TOO_MANY_PATHS', 'statFilesBatch supports at most 200 paths per call', 400);
    }
    const items = [];
    for (const rawPath of paths) {
      try {
        const cleanPath = normalizeVfsPath(rawPath);
        const info = this.statFile(ws, cleanPath);
        if (!info) {
          items.push({ path: cleanPath, exists: false, sha256: null, etag: null });
        } else {
          const digest = info.sha256 || info.blobHash || null;
          items.push({
            path: cleanPath,
            exists: true,
            source: info.source,
            readOnly: Boolean(info.readOnly),
            sha256: digest,
            blobHash: digest,
            etag: digest ? `"sha256-${digest}"` : null,
            sizeBytes: info.sizeBytes ?? 0,
            mimeType: info.mimeType || 'application/octet-stream',
            version: info.version ?? null,
            updatedAt: info.updatedAt ?? null,
          });
        }
      } catch (err) {
        items.push({
          path: String(rawPath ?? ''),
          exists: false,
          error: err instanceof VfsError ? err.code : 'INVALID_PATH',
        });
      }
    }
    return {
      workspace: ws,
      count: items.length,
      items,
    };
  }

  signShareToken(shareId) {
    if (!this.signingSecret) {
      throw new VfsError('SIGNING_SECRET_UNCONFIGURED', 'VFS_SIGNING_SECRET is not configured', 503);
    }
    return crypto
      .createHmac('sha256', this.signingSecret)
      .update(`share:${shareId}`)
      .digest('hex');
  }

  verifyShareSignature({ shareId, signature }) {
    if (!this.signingSecret || !shareId || !signature) {
      return false;
    }
    const expected = this.signShareToken(shareId);
    const a = crypto.createHash('sha256').update(expected, 'utf8').digest();
    const b = crypto.createHash('sha256').update(String(signature), 'utf8').digest();
    return crypto.timingSafeEqual(a, b);
  }

  createShare({
    workspace = 'default',
    filePath,
    expiresInSeconds = 3600,
    maxDownloads = null,
    disposition = 'attachment',
    label = '',
    createdBy = 'agent',
    baseUrl = '',
    dryRun = false,
  }) {
    if (!this.signingSecret) {
      throw new VfsError('SIGNING_SECRET_UNCONFIGURED', 'VFS_SIGNING_SECRET is not configured', 503);
    }
    const ws = normalizeWorkspace(workspace);
    const cleanPath = normalizeVfsPath(filePath);
    if (cleanPath.startsWith('packs/')) {
      throw new VfsError('UNSUPPORTED_SOURCE', 'Revocable shares are supported for content-addressed VFS blobs only', 400);
    }
    const info = this.statFile(ws, cleanPath);
    if (!info || info.source !== 'blob') {
      throw new VfsError('NOT_FOUND', `VFS file not found: ${cleanPath}`, 404);
    }
    const normalizedDisp = String(disposition || 'attachment').trim().toLowerCase();
    if (normalizedDisp !== 'attachment' && normalizedDisp !== 'inline') {
      throw new VfsError('INVALID_DISPOSITION', 'disposition must be "attachment" or "inline"', 400);
    }
    const baseMime = normalizeBaseMime(info.mimeType);
    if (normalizedDisp === 'inline' && !INLINE_SAFE_MIMES.has(baseMime)) {
      throw new VfsError(
        'DISPOSITION_NOT_ALLOWED',
        `Inline disposition is only allowed for PNG, JPEG, WEBP, and PDF (got ${baseMime})`,
        400
      );
    }
    const boundedTtl = Math.max(30, Math.min(2_592_000, Math.floor(Number(expiresInSeconds) || 3600)));
    const expiresAt = new Date(Date.now() + boundedTtl * 1000).toISOString();
    let safeMax = null;
    if (maxDownloads !== null && maxDownloads !== undefined) {
      const parsedMax = Math.floor(Number(maxDownloads));
      if (!Number.isFinite(parsedMax) || parsedMax < 1 || parsedMax > 100_000) {
        throw new VfsError('INVALID_MAX_DOWNLOADS', 'maxDownloads must be an integer between 1 and 100000', 400);
      }
      safeMax = parsedMax;
    }
    const safeName = path.posix.basename(cleanPath).replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120) || 'file';

    if (dryRun) {
      return {
        dryRun: true,
        workspace: ws,
        path: cleanPath,
        sha256: info.blobHash,
        fileName: safeName,
        mimeType: info.mimeType,
        disposition: normalizedDisp,
        maxDownloads: safeMax,
        expiresAt,
        label: String(label || '').slice(0, 120),
      };
    }

    const share = this.stateStore.createVfsShare({
      workspace: ws,
      filePath: cleanPath,
      blobHash: info.blobHash,
      fileName: safeName,
      mimeType: info.mimeType,
      disposition: normalizedDisp,
      maxDownloads: safeMax,
      label,
      createdBy,
      expiresAt,
    });
    const sig = this.signShareToken(share.id);
    const relUrl = `/vfs/share/${share.id}?sig=${sig}`;
    const url = baseUrl ? `${baseUrl.replace(/\/$/, '')}${relUrl}` : relUrl;
    this.stateStore.recordActivity({
      workspace: ws,
      actor: String(createdBy || 'agent'),
      action: 'vfs.share_create',
      target: cleanPath,
      summary: `Created revocable share ${share.id} for ${cleanPath} (disp=${normalizedDisp})`,
    });
    return { ...share, url };
  }

  listShares({ workspace = 'default', includeRevoked = false, limit = 100 } = {}) {
    const ws = normalizeWorkspace(workspace);
    const shares = this.stateStore.listVfsShares(ws, { includeRevoked: Boolean(includeRevoked), limit });
    return { workspace: ws, count: shares.length, shares };
  }

  revokeShare({ workspace = 'default', shareId, actor = 'agent' }) {
    const ws = normalizeWorkspace(workspace);
    const id = String(shareId || '').trim();
    if (!id) {
      throw new VfsError('INVALID_SHARE_ID', 'shareId is required', 400);
    }
    const revoked = this.stateStore.revokeVfsShare(ws, id);
    if (!revoked) {
      throw new VfsError('NOT_FOUND', `Active share not found: ${id}`, 404);
    }
    this.stateStore.recordActivity({
      workspace: ws,
      actor: String(actor || 'agent'),
      action: 'vfs.share_revoke',
      target: id,
      summary: `Revoked share ${id} (underlying CAS blob preserved)`,
    });
    return { revoked: true, workspace: ws, shareId: id };
  }

  getQuotas() {
    return {
      maxSingleFileBytes: this.maxFileBytes,
      max_single_file_bytes: this.maxFileBytes,
      workspaceQuotaBytes: this.workspaceQuotaBytes,
      workspace_quota_bytes: this.workspaceQuotaBytes,
      disallowedExtensions: DEFAULT_DISALLOWED_EXTENSIONS,
      disallowed_extensions: DEFAULT_DISALLOWED_EXTENSIONS,
      inlineAllowedMimes: Array.from(INLINE_SAFE_MIMES),
      zipLimits: this.zipLimits,
      namespaceConvention: '<app>/workspaces/<workspaceId>/files/<relativePath>',
      syncCapabilities: {
        deltaChanges: true,
        batchStat: true,
        batchPresignUpload: true,
        batchPresignDownload: true,
        revocableShares: true,
        range206: true,
        expectedSha256Upload: true,
        contentAddressedDedup: true,
      },
    };
  }
}
