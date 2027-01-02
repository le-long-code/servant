import { createHash } from 'node:crypto';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import {
  PLUGIN_SECURITY_LIMITS,
  validateManifest,
  validateZipEntrySafety,
  type PluginHttpMethod,
  type PluginManifest,
  type PluginRouteSpec,
  type PluginRuntimeId,
} from '../plugin-contract';
import type { ZipInspectionResult } from './variants-and-fixtures';

// CRC-32 table for deterministic PKZIP creation
const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[i] = c >>> 0;
}

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function buildZipBuffer(entries: { name: string; data: Buffer | string }[]): Buffer {
  const localChunks: Buffer[] = [];
  const centralChunks: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const rawBuf = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, 'utf8');
    const compressedBuf = deflateRawSync(rawBuf, { level: 6 });
    const crc = crc32(rawBuf);
    const externalAttr = (0o100644 << 16) >>> 0;

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0x0800, 6);
    lfh.writeUInt16LE(8, 8);
    lfh.writeUInt16LE(0, 10);
    lfh.writeUInt16LE(0x5421, 12);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(compressedBuf.length, 18);
    lfh.writeUInt32LE(rawBuf.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);

    localChunks.push(lfh, nameBuf, compressedBuf);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(0x031e, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0x0800, 8);
    cdh.writeUInt16LE(8, 10);
    cdh.writeUInt16LE(0, 12);
    cdh.writeUInt16LE(0x5421, 14);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(compressedBuf.length, 20);
    cdh.writeUInt32LE(rawBuf.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt16LE(0, 34);
    cdh.writeUInt16LE(0, 36);
    cdh.writeUInt32LE(externalAttr >>> 0, 38);
    cdh.writeUInt32LE(offset, 42);

    centralChunks.push(cdh, nameBuf);
    offset += lfh.length + nameBuf.length + compressedBuf.length;
  }

  const centralSize = centralChunks.reduce((acc, b) => acc + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localChunks, ...centralChunks, eocd]);
}

export function buildCustomPluginZip(params: {
  id: string;
  name: string;
  version: string;
  runtime: PluginRuntimeId;
  code: string;
  routes?: PluginRouteSpec[];
}): { ok: true; zipBuffer: Buffer; manifest: PluginManifest } | { ok: false; errors: string[] } {
  const entryByRuntime: Record<PluginRuntimeId, string> = {
    'node-26': 'index.mjs',
    'python-3.15': 'main.py',
    'go-1.27': 'plugin.wasm',
    'php-8.6': 'index.php',
  };
  const entry = entryByRuntime[params.runtime];
  const entryBuf = Buffer.from(params.code, 'utf8');
  const checksumSha256 = createHash('sha256').update(entryBuf).digest('hex');

  const routes: PluginRouteSpec[] =
    params.routes && params.routes.length > 0
      ? params.routes
      : [
          { method: 'GET' as PluginHttpMethod, path: '/status' },
          { method: 'POST' as PluginHttpMethod, path: '/ingest' },
        ];

  const candidateManifest = {
    id: params.id.trim(),
    name: params.name.trim(),
    version: params.version.trim(),
    runtime: params.runtime,
    entry,
    routes,
    limits: { maxMemoryMb: 32, timeoutMs: 5000 },
    checksumSha256,
  };

  const validated = validateManifest(candidateManifest);
  if (!validated.ok) {
    return { ok: false, errors: validated.errors };
  }

  const zipBuffer = buildZipBuffer([
    { name: 'manifest.json', data: JSON.stringify(validated.manifest, null, 2) },
    { name: entry, data: entryBuf },
  ]);

  return { ok: true, zipBuffer, manifest: validated.manifest };
}

export function inspectZipArchive(zipBuffer: Buffer): ZipInspectionResult {
  if (zipBuffer.length < 22) {
    return {
      validArchive: false,
      entryCount: 0,
      totalUncompressedBytes: 0,
      entries: [],
      manifestPresent: false,
      manifestValid: false,
      manifestErrors: ['Archive is too small to be a valid ZIP file'],
      entryFilePresent: false,
      checksumMatch: false,
      summaryError: 'Invalid ZIP archive (missing EOCD)',
    };
  }

  let eocdOffset = -1;
  const minOffset = Math.max(0, zipBuffer.length - 65557);
  for (let i = zipBuffer.length - 22; i >= minOffset; i--) {
    if (zipBuffer.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    return {
      validArchive: false,
      entryCount: 0,
      totalUncompressedBytes: 0,
      entries: [],
      manifestPresent: false,
      manifestValid: false,
      manifestErrors: ['End of Central Directory signature not found'],
      entryFilePresent: false,
      checksumMatch: false,
      summaryError: 'Invalid ZIP archive (EOCD missing)',
    };
  }

  const entryCount = zipBuffer.readUInt16LE(eocdOffset + 10);
  const centralOffset = zipBuffer.readUInt32LE(eocdOffset + 16);

  const inspectedEntries: ZipInspectionResult['entries'] = [];
  const rawContents = new Map<string, { method: number; compressedData: Buffer; uncompressedSize: number }>();

  let cursor = centralOffset;
  let totalUncompressedBytes = 0;

  try {
    for (let i = 0; i < entryCount; i++) {
      if (cursor + 46 > zipBuffer.length || zipBuffer.readUInt32LE(cursor) !== 0x02014b50) {
        throw new Error('Malformed ZIP Central Directory header');
      }
      const method = zipBuffer.readUInt16LE(cursor + 10);
      const compressedSize = zipBuffer.readUInt32LE(cursor + 20);
      const uncompressedSize = zipBuffer.readUInt32LE(cursor + 24);
      const nameLen = zipBuffer.readUInt16LE(cursor + 28);
      const extraLen = zipBuffer.readUInt16LE(cursor + 30);
      const commentLen = zipBuffer.readUInt16LE(cursor + 32);
      const externalAttr = zipBuffer.readUInt32LE(cursor + 38);
      const localOffset = zipBuffer.readUInt32LE(cursor + 42);
      const name = zipBuffer.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');

      totalUncompressedBytes += uncompressedSize;
      const safety = validateZipEntrySafety(name, externalAttr);

      inspectedEntries.push({
        name,
        compressedSize,
        uncompressedSize,
        safe: safety.ok,
        ...(safety.ok ? {} : { safetyCode: safety.code, safetyReason: safety.reason }),
      });

      if (
        safety.ok &&
        localOffset + 30 <= zipBuffer.length &&
        zipBuffer.readUInt32LE(localOffset) === 0x04034b50
      ) {
        const lfhNameLen = zipBuffer.readUInt16LE(localOffset + 26);
        const lfhExtraLen = zipBuffer.readUInt16LE(localOffset + 28);
        const dataStart = localOffset + 30 + lfhNameLen + lfhExtraLen;
        if (dataStart + compressedSize <= zipBuffer.length) {
          rawContents.set(safety.normalizedPath, {
            method,
            compressedData: zipBuffer.subarray(dataStart, dataStart + compressedSize),
            uncompressedSize,
          });
        }
      }

      cursor += 46 + nameLen + extraLen + commentLen;
    }
  } catch (err) {
    return {
      validArchive: false,
      entryCount,
      totalUncompressedBytes,
      entries: inspectedEntries,
      manifestPresent: false,
      manifestValid: false,
      manifestErrors: [err instanceof Error ? err.message : 'Corrupt ZIP structure'],
      entryFilePresent: false,
      checksumMatch: false,
      summaryError: 'Malformed ZIP directory',
    };
  }

  let manifestPresent = false;
  let manifestValid = false;
  let manifestErrors: string[] = [];
  let manifest: PluginManifest | undefined;
  let entryFilePresent = false;
  let checksumMatch = false;
  let computedSha256: string | undefined;

  const manifestRaw = rawContents.get('manifest.json');
  if (
    manifestRaw &&
    manifestRaw.uncompressedSize <= PLUGIN_SECURITY_LIMITS.MAX_PLUGIN_UNCOMPRESSED_BYTES
  ) {
    manifestPresent = true;
    try {
      const jsonBytes =
        manifestRaw.method === 8
          ? inflateRawSync(manifestRaw.compressedData)
          : manifestRaw.compressedData;
      const parsed = JSON.parse(jsonBytes.toString('utf8'));
      const check = validateManifest(parsed);
      if (check.ok) {
        manifestValid = true;
        manifest = check.manifest;
      } else {
        manifestErrors = check.errors;
      }
    } catch {
      manifestErrors = ['manifest.json is not valid UTF-8 JSON'];
    }
  }

  if (manifest) {
    const entryRaw = rawContents.get(manifest.entry);
    if (
      entryRaw &&
      entryRaw.uncompressedSize <= PLUGIN_SECURITY_LIMITS.MAX_PLUGIN_UNCOMPRESSED_BYTES
    ) {
      entryFilePresent = true;
      try {
        const entryBytes =
          entryRaw.method === 8
            ? inflateRawSync(entryRaw.compressedData)
            : entryRaw.compressedData;
        computedSha256 = createHash('sha256').update(entryBytes).digest('hex');
        checksumMatch = computedSha256 === manifest.checksumSha256;
      } catch {
        checksumMatch = false;
      }
    }
  }

  return {
    validArchive: true,
    entryCount,
    totalUncompressedBytes,
    entries: inspectedEntries,
    manifestPresent,
    manifestValid,
    manifestErrors,
    manifest,
    entryFilePresent,
    checksumMatch,
    computedSha256,
  };
}
