import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

export const DEFAULT_ZIP_LIMITS = Object.freeze({
  maxEntries: 1000,
  maxEntryBytes: 100 * 1024 * 1024, // 100 MiB
  maxTotalUncompressedBytes: 250 * 1024 * 1024, // 250 MiB
  maxCompressionRatio: 100,
});

export const STORE_MEDIA_EXTENSIONS = new Set([
  '.jpg',
  '.jpeg',
  '.png',
  '.webp',
  '.gif',
  '.avif',
  '.ico',
  '.mp4',
  '.webm',
  '.mov',
  '.m4v',
  '.mp3',
  '.ogg',
  '.wav',
  '.flac',
  '.pdf',
  '.zip',
  '.gz',
  '.br',
  '.zst',
  '.woff2',
]);

const SIG_LOCAL_HEADER = 0x04034b50;
const SIG_CENTRAL_DIR = 0x02014b50;
const SIG_EOCD = 0x06054b50;
const UNIX_FILETYPE_MASK = 0o170000;
const UNIX_SYMLINK_TYPE = 0o120000;

const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i += 1) {
  let c = i;
  for (let j = 0; j < 8; j += 1) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[i] = c >>> 0;
}

export class ZipSecurityError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ZipSecurityError';
    this.code = code;
  }
}

export function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export function shouldStoreUncompressed(filePath) {
  const ext = path.posix.extname(String(filePath || '').toLowerCase());
  return STORE_MEDIA_EXTENSIONS.has(ext);
}

export function normalizeZipEntryPath(rawPath) {
  if (typeof rawPath !== 'string' || rawPath.length === 0 || rawPath.length > 240) {
    throw new ZipSecurityError('ZIP_INVALID_PATH', 'Entry path must be a non-empty string (max 240 chars)');
  }
  if (rawPath.includes('\0') || rawPath.includes('\\')) {
    throw new ZipSecurityError('ZIP_INVALID_PATH', `Entry path contains forbidden characters: ${rawPath}`);
  }
  if (rawPath.startsWith('/') || /^[a-zA-Z]:/.test(rawPath)) {
    throw new ZipSecurityError('ZIP_PATH_TRAVERSAL', `Absolute path rejected: ${rawPath}`);
  }
  const isDir = rawPath.endsWith('/');
  const parts = rawPath.split('/');
  const clean = [];
  for (const part of parts) {
    if (part === '' || part === '.') {
      continue;
    }
    if (part === '..') {
      throw new ZipSecurityError('ZIP_PATH_TRAVERSAL', `Parent traversal rejected: ${rawPath}`);
    }
    clean.push(part);
  }
  if (clean.length === 0) {
    return isDir ? '' : '';
  }
  const joined = clean.join('/');
  return isDir ? `${joined}/` : joined;
}

function dosDateTime(date = new Date()) {
  const year = Math.max(1980, date.getUTCFullYear());
  const dosDate = ((year - 1980) << 9) | ((date.getUTCMonth() + 1) << 5) | date.getUTCDate();
  const dosTime = (date.getUTCHours() << 11) | (date.getUTCMinutes() << 5) | Math.floor(date.getUTCSeconds() / 2);
  return { dosDate, dosTime };
}

/**
 * Build a deterministic, valid ZIP archive from [{ path, data, store? }].
 * Automatically uses STORE (method 0) for already-compressed media extensions.
 */
export function buildZipBuffer(entries) {
  if (!Array.isArray(entries)) {
    throw new TypeError('entries must be an array');
  }
  const localChunks = [];
  const centralChunks = [];
  const seenLower = new Set();
  let offset = 0;
  const { dosDate, dosTime } = dosDateTime();

  for (const item of entries) {
    const cleanPath = normalizeZipEntryPath(item.path);
    if (!cleanPath || cleanPath.endsWith('/')) {
      continue;
    }
    const lower = cleanPath.toLowerCase();
    if (seenLower.has(lower)) {
      throw new ZipSecurityError('ZIP_DUPLICATE_ENTRY', `Duplicate ZIP entry: ${cleanPath}`);
    }
    seenLower.add(lower);

    const raw = Buffer.isBuffer(item.data) ? item.data : Buffer.from(item.data ?? '', 'utf8');
    const nameBuf = Buffer.from(cleanPath, 'utf8');
    const useStore = item.store === true || (item.store !== false && shouldStoreUncompressed(cleanPath));
    const method = useStore ? 0 : 8;
    const payload = useStore ? raw : zlib.deflateRawSync(raw);
    const checksum = crc32(raw);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(SIG_LOCAL_HEADER, 0);
    localHeader.writeUInt16LE(20, 4); // version needed
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 flag
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(raw.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // extra length

    localChunks.push(localHeader, nameBuf, payload);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(SIG_CENTRAL_DIR, 0);
    centralHeader.writeUInt16LE((3 << 8) | 20, 4); // Unix made by
    centralHeader.writeUInt16LE(20, 6); // version needed
    centralHeader.writeUInt16LE(0x0800, 8); // UTF-8 flag
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(payload.length, 20);
    centralHeader.writeUInt32LE(raw.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30); // extra length
    centralHeader.writeUInt16LE(0, 32); // comment length
    centralHeader.writeUInt16LE(0, 34); // disk number
    centralHeader.writeUInt16LE(0, 36); // internal attr
    centralHeader.writeUInt32LE((0o100644 << 16) >>> 0, 38); // regular file external attr
    centralHeader.writeUInt32LE(offset, 42);

    centralChunks.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + payload.length;
  }

  const centralDirBuf = Buffer.concat(centralChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(SIG_EOCD, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(seenLower.size, 8);
  eocd.writeUInt16LE(seenLower.size, 10);
  eocd.writeUInt32LE(centralDirBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localChunks, centralDirBuf, eocd]);
}

function findEocdOffset(buf) {
  const minOffset = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOffset; i -= 1) {
    if (buf.readUInt32LE(i) === SIG_EOCD) {
      const commentLen = buf.readUInt16LE(i + 20);
      if (i + 22 + commentLen === buf.length) {
        return i;
      }
    }
  }
  throw new ZipSecurityError('ZIP_CORRUPT', 'Invalid ZIP archive: End of Central Directory record not found');
}

function parseCentralDirectoryFromBuffer(buf, limits = {}) {
  const cfg = { ...DEFAULT_ZIP_LIMITS, ...limits };
  if (!Buffer.isBuffer(buf) || buf.length < 22) {
    throw new ZipSecurityError('ZIP_CORRUPT', 'ZIP archive is too small or invalid');
  }
  const eocdOffset = findEocdOffset(buf);
  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);

  if (totalEntries > cfg.maxEntries) {
    throw new ZipSecurityError('ZIP_TOO_MANY_ENTRIES', `Archive has ${totalEntries} entries (max ${cfg.maxEntries})`);
  }
  if (cdOffset + cdSize > eocdOffset) {
    throw new ZipSecurityError('ZIP_CORRUPT', 'Central directory exceeds archive bounds');
  }

  const entries = [];
  const seenLower = new Set();
  let totalUncompressed = 0;
  let pos = cdOffset;

  for (let i = 0; i < totalEntries; i += 1) {
    if (pos + 46 > cdOffset + cdSize || buf.readUInt32LE(pos) !== SIG_CENTRAL_DIR) {
      throw new ZipSecurityError('ZIP_CORRUPT', `Corrupt central directory entry at index ${i}`);
    }
    const versionMadeBy = buf.readUInt16LE(pos + 4);
    const gpFlag = buf.readUInt16LE(pos + 8);
    const method = buf.readUInt16LE(pos + 10);
    const expectedCrc = buf.readUInt32LE(pos + 16);
    const compressedSize = buf.readUInt32LE(pos + 20);
    const uncompressedSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const externalAttr = buf.readUInt32LE(pos + 38);
    const localHeaderOffset = buf.readUInt32LE(pos + 42);

    const nameEnd = pos + 46 + nameLen;
    if (nameEnd + extraLen + commentLen > cdOffset + cdSize) {
      throw new ZipSecurityError('ZIP_CORRUPT', `Truncated central directory entry at index ${i}`);
    }
    const rawName = buf.subarray(pos + 46, nameEnd).toString('utf8');
    pos = nameEnd + extraLen + commentLen;

    if ((gpFlag & 0x0001) !== 0) {
      throw new ZipSecurityError('ZIP_ENCRYPTED_ENTRY', `Encrypted ZIP entry rejected: ${rawName}`);
    }
    if (method !== 0 && method !== 8) {
      throw new ZipSecurityError('ZIP_UNSUPPORTED_METHOD', `Unsupported compression method ${method} for ${rawName}`);
    }
    const madeByOS = versionMadeBy >>> 8;
    const unixType = (externalAttr >>> 16) & UNIX_FILETYPE_MASK;
    if (madeByOS === 3 && unixType === UNIX_SYMLINK_TYPE) {
      throw new ZipSecurityError('ZIP_SYMLINK_REJECTED', `Symlink entry rejected: ${rawName}`);
    }

    const cleanPath = normalizeZipEntryPath(rawName);
    if (!cleanPath || cleanPath.endsWith('/')) {
      continue;
    }
    const lower = cleanPath.toLowerCase();
    if (seenLower.has(lower)) {
      throw new ZipSecurityError('ZIP_DUPLICATE_ENTRY', `Duplicate or case-colliding ZIP entry: ${cleanPath}`);
    }
    seenLower.add(lower);

    if (uncompressedSize > cfg.maxEntryBytes) {
      throw new ZipSecurityError('ZIP_ENTRY_TOO_LARGE', `Entry ${cleanPath} exceeds ${cfg.maxEntryBytes} bytes`);
    }
    totalUncompressed += uncompressedSize;
    if (totalUncompressed > cfg.maxTotalUncompressedBytes) {
      throw new ZipSecurityError('ZIP_ARCHIVE_BOMB', `Total uncompressed size exceeds ${cfg.maxTotalUncompressedBytes} bytes`);
    }
    if (method === 8 && uncompressedSize > 0) {
      const denom = Math.max(1, compressedSize);
      if (uncompressedSize / denom > cfg.maxCompressionRatio) {
        throw new ZipSecurityError('ZIP_ARCHIVE_BOMB', `Compression ratio too high for ${cleanPath}`);
      }
    }

    entries.push({
      path: cleanPath,
      method,
      compressedSize,
      uncompressedSize,
      crc32: expectedCrc,
      localHeaderOffset,
    });
  }

  return { entries, totalUncompressedBytes: totalUncompressed };
}

function readLocalPayload(buf, entry, limits) {
  const cfg = { ...DEFAULT_ZIP_LIMITS, ...limits };
  const off = entry.localHeaderOffset;
  if (off + 30 > buf.length || buf.readUInt32LE(off) !== SIG_LOCAL_HEADER) {
    throw new ZipSecurityError('ZIP_CORRUPT', `Invalid local header for ${entry.path}`);
  }
  const nameLen = buf.readUInt16LE(off + 26);
  const extraLen = buf.readUInt16LE(off + 28);
  const dataStart = off + 30 + nameLen + extraLen;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > buf.length) {
    throw new ZipSecurityError('ZIP_CORRUPT', `Truncated payload for ${entry.path}`);
  }
  const rawSlice = buf.subarray(dataStart, dataEnd);
  let out;
  if (entry.method === 0) {
    out = Buffer.from(rawSlice);
  } else {
    try {
      out = zlib.inflateRawSync(rawSlice, { maxOutputLength: cfg.maxEntryBytes });
    } catch {
      throw new ZipSecurityError('ZIP_ARCHIVE_BOMB', `Failed inflating entry ${entry.path} within safe limits`);
    }
  }
  if (out.length !== entry.uncompressedSize) {
    throw new ZipSecurityError('ZIP_CORRUPT', `Size mismatch for ${entry.path}`);
  }
  if (entry.method === 8 && out.length > 0 && out.length / Math.max(1, entry.compressedSize) > cfg.maxCompressionRatio) {
    throw new ZipSecurityError('ZIP_ARCHIVE_BOMB', `Actual compression ratio exceeded for ${entry.path}`);
  }
  if (crc32(out) !== entry.crc32) {
    throw new ZipSecurityError('ZIP_CRC_MISMATCH', `CRC32 mismatch for ${entry.path}`);
  }
  return out;
}

/**
 * Inspect and validate an entire ZIP archive without writing anything to disk.
 */
export function inspectZipBuffer(buf, limits = {}) {
  return parseCentralDirectoryFromBuffer(buf, limits);
}

/**
 * Extract all validated entries from a ZIP buffer into memory [{ path, data, sha256, size }].
 */
export function extractZipBuffer(buf, limits = {}) {
  const cfg = { ...DEFAULT_ZIP_LIMITS, ...limits };
  const { entries } = parseCentralDirectoryFromBuffer(buf, cfg);
  let actualTotal = 0;
  return entries.map((entry) => {
    const data = readLocalPayload(buf, entry, cfg);
    actualTotal += data.length;
    if (actualTotal > cfg.maxTotalUncompressedBytes) {
      throw new ZipSecurityError('ZIP_ARCHIVE_BOMB', 'Actual total uncompressed bytes exceeded limit');
    }
    return {
      path: entry.path,
      data,
      size: data.length,
      sha256: sha256Hex(data),
      method: entry.method,
    };
  });
}

/**
 * Read a single file from a mounted ZIP archive on disk using only its central directory
 * and local payload offset (no archive extraction).
 */
export function readSingleZipEntryFromFile(zipFilePath, entryPath, limits = {}) {
  const cfg = { ...DEFAULT_ZIP_LIMITS, ...limits };
  const target = normalizeZipEntryPath(entryPath);
  const stat = fs.statSync(zipFilePath);
  const fd = fs.openSync(zipFilePath, 'r');
  try {
    const tailLen = Math.min(stat.size, 65557);
    const tail = Buffer.alloc(tailLen);
    fs.readSync(fd, tail, 0, tailLen, stat.size - tailLen);
    const relEocd = findEocdOffset(tail);
    const cdSize = tail.readUInt32LE(relEocd + 12);
    const cdOffset = tail.readUInt32LE(relEocd + 16);
    const totalEntries = tail.readUInt16LE(relEocd + 10);
    if (totalEntries > cfg.maxEntries) {
      throw new ZipSecurityError('ZIP_TOO_MANY_ENTRIES', `Archive has ${totalEntries} entries (max ${cfg.maxEntries})`);
    }
    if (cdOffset + cdSize > stat.size) {
      throw new ZipSecurityError('ZIP_CORRUPT', 'Central directory exceeds file bounds');
    }

    const cdBuf = Buffer.alloc(cdSize);
    fs.readSync(fd, cdBuf, 0, cdSize, cdOffset);

    let pos = 0;
    for (let i = 0; i < totalEntries; i += 1) {
      if (pos + 46 > cdSize || cdBuf.readUInt32LE(pos) !== SIG_CENTRAL_DIR) {
        throw new ZipSecurityError('ZIP_CORRUPT', 'Corrupt central directory');
      }
      const versionMadeBy = cdBuf.readUInt16LE(pos + 4);
      const gpFlag = cdBuf.readUInt16LE(pos + 8);
      const method = cdBuf.readUInt16LE(pos + 10);
      const expectedCrc = cdBuf.readUInt32LE(pos + 16);
      const compressedSize = cdBuf.readUInt32LE(pos + 20);
      const uncompressedSize = cdBuf.readUInt32LE(pos + 24);
      const nameLen = cdBuf.readUInt16LE(pos + 28);
      const extraLen = cdBuf.readUInt16LE(pos + 30);
      const commentLen = cdBuf.readUInt16LE(pos + 32);
      const externalAttr = cdBuf.readUInt32LE(pos + 38);
      const localHeaderOffset = cdBuf.readUInt32LE(pos + 42);
      const rawName = cdBuf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
      pos += 46 + nameLen + extraLen + commentLen;

      const clean = normalizeZipEntryPath(rawName);
      if (clean !== target) {
        continue;
      }
      if ((gpFlag & 0x1) !== 0) {
        throw new ZipSecurityError('ZIP_ENCRYPTED_ENTRY', 'Encrypted entry rejected');
      }
      if ((versionMadeBy >>> 8) === 3 && ((externalAttr >>> 16) & UNIX_FILETYPE_MASK) === UNIX_SYMLINK_TYPE) {
        throw new ZipSecurityError('ZIP_SYMLINK_REJECTED', 'Symlink entry rejected');
      }
      if (uncompressedSize > cfg.maxEntryBytes) {
        throw new ZipSecurityError('ZIP_ENTRY_TOO_LARGE', `Entry exceeds ${cfg.maxEntryBytes} bytes`);
      }

      const localHdr = Buffer.alloc(30);
      fs.readSync(fd, localHdr, 0, 30, localHeaderOffset);
      if (localHdr.readUInt32LE(0) !== SIG_LOCAL_HEADER) {
        throw new ZipSecurityError('ZIP_CORRUPT', 'Invalid local header');
      }
      const lNameLen = localHdr.readUInt16LE(26);
      const lExtraLen = localHdr.readUInt16LE(28);
      const dataStart = localHeaderOffset + 30 + lNameLen + lExtraLen;
      const payload = Buffer.alloc(compressedSize);
      fs.readSync(fd, payload, 0, compressedSize, dataStart);

      const out =
        method === 0
          ? payload
          : zlib.inflateRawSync(payload, { maxOutputLength: cfg.maxEntryBytes });
      if (out.length !== uncompressedSize || crc32(out) !== expectedCrc) {
        throw new ZipSecurityError('ZIP_CRC_MISMATCH', `Integrity check failed for ${target}`);
      }
      return {
        path: target,
        data: out,
        size: out.length,
        method,
        dataOffset: dataStart,
      };
    }
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

export function guessMimeType(filePath) {
  const ext = path.posix.extname(String(filePath || '').toLowerCase());
  const map = {
    '.txt': 'text/plain; charset=utf-8',
    '.md': 'text/markdown; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.csv': 'text/csv; charset=utf-8',
    '.xml': 'application/xml; charset=utf-8',
    '.yaml': 'application/yaml; charset=utf-8',
    '.yml': 'application/yaml; charset=utf-8',
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.ts': 'text/plain; charset=utf-8',
    '.py': 'text/plain; charset=utf-8',
    '.go': 'text/plain; charset=utf-8',
    '.php': 'text/plain; charset=utf-8',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
    '.avif': 'image/avif',
    '.svg': 'image/svg+xml',
    '.mp4': 'video/mp4',
    '.webm': 'video/webm',
    '.mov': 'video/quicktime',
    '.mp3': 'audio/mpeg',
    '.ogg': 'audio/ogg',
    '.wav': 'audio/wav',
    '.flac': 'audio/flac',
    '.pdf': 'application/pdf',
    '.zip': 'application/zip',
    '.wasm': 'application/wasm',
  };
  return map[ext] || 'application/octet-stream';
}
