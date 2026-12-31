import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { access, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { Unzip, UnzipInflate } from 'fflate';

export const HOST_RUNTIME = 'node-26';

export const PLUGIN_SECURITY_LIMITS = Object.freeze({
  MAX_PLUGIN_ZIP_BYTES: 5 * 1024 * 1024, // 5 MiB default
  MAX_PLUGIN_UNCOMPRESSED_BYTES: 25 * 1024 * 1024, // 25 MiB default
  MAX_PLUGIN_ENTRY_COUNT: 200,
  MAX_PLUGIN_COMPRESSION_RATIO: 100,
});

export const PLUGIN_LIMIT_CEILINGS = Object.freeze({
  MAX_PLUGIN_ZIP_BYTES: 25 * 1024 * 1024, // 25 MiB hard ceiling (use assetPacks for 100 MiB+)
  MAX_PLUGIN_UNCOMPRESSED_BYTES: 100 * 1024 * 1024, // 100 MiB hard ceiling
  MAX_PLUGIN_ENTRY_COUNT: 500,
});

function parseBoundedIntEnv(raw, fallback, min, max) {
  const parsed = Number.parseInt(String(raw ?? '').trim(), 10);
  if (!Number.isFinite(parsed) || parsed < min) return fallback;
  return Math.min(parsed, max);
}

export function resolvePluginLimits(env = process.env) {
  return Object.freeze({
    MAX_PLUGIN_ZIP_BYTES: parseBoundedIntEnv(
      env?.MAX_PLUGIN_ZIP_BYTES,
      PLUGIN_SECURITY_LIMITS.MAX_PLUGIN_ZIP_BYTES,
      64 * 1024,
      PLUGIN_LIMIT_CEILINGS.MAX_PLUGIN_ZIP_BYTES
    ),
    MAX_PLUGIN_UNCOMPRESSED_BYTES: parseBoundedIntEnv(
      env?.MAX_PLUGIN_UNCOMPRESSED_BYTES,
      PLUGIN_SECURITY_LIMITS.MAX_PLUGIN_UNCOMPRESSED_BYTES,
      256 * 1024,
      PLUGIN_LIMIT_CEILINGS.MAX_PLUGIN_UNCOMPRESSED_BYTES
    ),
    MAX_PLUGIN_ENTRY_COUNT: parseBoundedIntEnv(
      env?.MAX_PLUGIN_ENTRY_COUNT,
      PLUGIN_SECURITY_LIMITS.MAX_PLUGIN_ENTRY_COUNT,
      1,
      PLUGIN_LIMIT_CEILINGS.MAX_PLUGIN_ENTRY_COUNT
    ),
    MAX_PLUGIN_COMPRESSION_RATIO: PLUGIN_SECURITY_LIMITS.MAX_PLUGIN_COMPRESSION_RATIO,
  });
}

const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9-]{1,48}$/;
const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;
const ENTRY_RE = /^(?![/\\])(?!.*\.\.)(?![A-Za-z]:)[a-zA-Z0-9._/-]+\.(mjs|py|wasm|php)$/;
const ROUTE_PATH_RE = /^\/(?!.*\.\.)[a-zA-Z0-9/_.:*-]*$/;
const PERMISSION_RE = /^(http:outbound|storage:plugin-rw|db:postgres|env:read:[A-Z][A-Z0-9_]{0,63})$/;
const ASSET_SOURCE_RE = /^(https:\/\/|agent-hub:\/\/)[^\s@#]+$/;
const ASSET_MOUNT_RE = /^(?!\/)(?!.*\.\.)[a-zA-Z0-9._/-]+$/;
const MAX_ASSET_PACK_BYTES = 536870912; // 512 MiB
const ALLOWED_MIN_ROLES = new Set(['readonly', 'operator', 'pg-admin']);
const SHA256_RE = /^[a-f0-9]{64}$/;

const ALLOWED_RUNTIMES = new Set(['node-26', 'python-3.15', 'go-1.27', 'php-8.6']);
const ALLOWED_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS', 'ALL']);
const STRIPPED_HEADERS = new Set([
  'authorization',
  'cookie',
  'proxy-authorization',
  'x-admin-token',
  'x-forwarded-authorization',
  'x-servant-mcp-role',
  'x-servant-confirm',
]);

export class PluginHttpError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.name = 'PluginHttpError';
    this.status = status;
    this.code = code;
    this.details = details;
  }

  toEnvelope() {
    const body = {
      error: true,
      code: this.code,
      message: this.message,
    };
    if (this.details !== undefined) {
      body.details = this.details;
    }
    return body;
  }
}

export function constantTimeTokenEqual(expected, provided) {
  if (!expected || !provided) return false;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(provided, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function validateAdminBearerAuth(adminTokenEnv, authHeader) {
  const configured = (adminTokenEnv ?? '').trim();
  if (!configured) {
    return {
      ok: false,
      status: 503,
      code: 'ADMIN_TOKEN_UNCONFIGURED',
      message: 'ADMIN_TOKEN is not configured',
    };
  }
  if (typeof authHeader !== 'string' || !authHeader.startsWith('Bearer ')) {
    return {
      ok: false,
      status: 401,
      code: 'UNAUTHORIZED',
      message: 'Missing or invalid Bearer token',
    };
  }
  const token = authHeader.slice('Bearer '.length).trim();
  if (!constantTimeTokenEqual(configured, token)) {
    return {
      ok: false,
      status: 401,
      code: 'UNAUTHORIZED',
      message: 'Invalid Bearer token',
    };
  }
  return { ok: true };
}

export function validateZipEntrySafety(entryName, externalAttr = 0) {
  if (!entryName || typeof entryName !== 'string' || entryName.includes('\0')) {
    return { ok: false, code: 'ZIP_SLIP_DETECTED', reason: 'Empty or null-byte entry path' };
  }
  const unixMode = (externalAttr >>> 16) & 0o170000;
  if (unixMode === 0o120000) {
    return { ok: false, code: 'SYMLINK_REJECTED', reason: `Symbolic link rejected: ${entryName}` };
  }
  if (entryName.startsWith('/') || entryName.startsWith('\\') || /^[A-Za-z]:/.test(entryName)) {
    return { ok: false, code: 'ZIP_SLIP_DETECTED', reason: `Absolute or drive path rejected: ${entryName}` };
  }
  const posix = entryName.replace(/\\/g, '/');
  const segments = posix.split('/');
  if (segments.some((seg) => seg === '..')) {
    return { ok: false, code: 'ZIP_SLIP_DETECTED', reason: `Parent traversal rejected: ${entryName}` };
  }
  const normalized = segments.filter((seg) => seg !== '' && seg !== '.').join('/');
  if (!normalized) {
    return { ok: false, code: 'ZIP_SLIP_DETECTED', reason: `Empty normalized path: ${entryName}` };
  }
  return { ok: true, normalizedPath: normalized };
}

export function validateManifest(input) {
  const errors = [];
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, errors: ['Manifest must be a JSON object'] };
  }
  const allowedKeys = new Set([
    'id',
    'name',
    'version',
    'runtime',
    'entry',
    'description',
    'routes',
    'permissions',
    'limits',
    'assetPacks',
    'checksumSha256',
  ]);
  for (const key of Object.keys(input)) {
    if (!allowedKeys.has(key)) {
      errors.push(`Unexpected property: ${key}`);
    }
  }

  if (typeof input.id !== 'string' || !PLUGIN_ID_RE.test(input.id)) {
    errors.push('id must match ^[a-z0-9][a-z0-9-]{1,48}$');
  }
  if (typeof input.name !== 'string' || input.name.length < 1 || input.name.length > 80) {
    errors.push('name must be 1..80 characters');
  }
  if (typeof input.version !== 'string' || !SEMVER_RE.test(input.version)) {
    errors.push('version must be valid SemVer');
  }
  if (typeof input.runtime !== 'string' || !ALLOWED_RUNTIMES.has(input.runtime)) {
    errors.push('runtime must be node-26, python-3.15, go-1.27, or php-8.6');
  }
  if (typeof input.entry !== 'string' || input.entry.length > 128 || !ENTRY_RE.test(input.entry)) {
    errors.push('entry must be a safe relative .mjs, .py, .wasm, or .php path');
  }
  if (input.description !== undefined && (typeof input.description !== 'string' || input.description.length > 500)) {
    errors.push('description must be a string <= 500 chars');
  }
  if (!Array.isArray(input.routes) || input.routes.length < 1 || input.routes.length > 64) {
    errors.push('routes must be a non-empty array (max 64)');
  } else {
    input.routes.forEach((route, idx) => {
      if (!route || typeof route !== 'object' || Array.isArray(route)) {
        errors.push(`routes[${idx}] must be an object`);
        return;
      }
      const routeKeys = Object.keys(route);
      if (
        routeKeys.some(
          (k) => !['method', 'path', 'description', 'readOnly', 'inputSchema', 'outputSchema', 'minRole', 'destructive', 'requiresConfirm'].includes(k)
        )
      ) {
        errors.push(`routes[${idx}] has unexpected property`);
      }
      if (typeof route.method !== 'string' || !ALLOWED_METHODS.has(route.method)) {
        errors.push(`routes[${idx}].method is invalid`);
      }
      if (typeof route.path !== 'string' || !ROUTE_PATH_RE.test(route.path)) {
        errors.push(`routes[${idx}].path must start with / without ..`);
      }
      if (route.description !== undefined && (typeof route.description !== 'string' || route.description.length > 240)) {
        errors.push(`routes[${idx}].description must be a string <= 240 chars`);
      }
      if (route.readOnly !== undefined && typeof route.readOnly !== 'boolean') {
        errors.push(`routes[${idx}].readOnly must be a boolean`);
      }
      if (route.inputSchema !== undefined && (!route.inputSchema || typeof route.inputSchema !== 'object' || Array.isArray(route.inputSchema))) {
        errors.push(`routes[${idx}].inputSchema must be an object`);
      }
      if (route.outputSchema !== undefined && (!route.outputSchema || typeof route.outputSchema !== 'object' || Array.isArray(route.outputSchema))) {
        errors.push(`routes[${idx}].outputSchema must be an object`);
      }
      if (route.minRole !== undefined && (typeof route.minRole !== 'string' || !ALLOWED_MIN_ROLES.has(route.minRole))) {
        errors.push(`routes[${idx}].minRole must be readonly, operator, or pg-admin`);
      }
      if (route.destructive !== undefined && typeof route.destructive !== 'boolean') {
        errors.push(`routes[${idx}].destructive must be a boolean`);
      }
      if (route.requiresConfirm !== undefined && typeof route.requiresConfirm !== 'boolean') {
        errors.push(`routes[${idx}].requiresConfirm must be a boolean`);
      }
    });
  }
  if (input.permissions !== undefined) {
    if (!Array.isArray(input.permissions) || input.permissions.length > 32) {
      errors.push('permissions must be an array (max 32)');
    } else {
      const seen = new Set();
      for (const perm of input.permissions) {
        if (typeof perm !== 'string' || !PERMISSION_RE.test(perm) || seen.has(perm)) {
          errors.push(`invalid or duplicate permission: ${String(perm)}`);
        } else {
          seen.add(perm);
        }
      }
    }
  }
  if (input.limits !== undefined) {
    if (!input.limits || typeof input.limits !== 'object' || Array.isArray(input.limits)) {
      errors.push('limits must be an object');
    } else {
      for (const k of Object.keys(input.limits)) {
        if (k !== 'maxMemoryMb' && k !== 'timeoutMs') {
          errors.push(`Unexpected limits property: ${k}`);
        }
      }
      if (
        input.limits.maxMemoryMb !== undefined &&
        (!Number.isInteger(input.limits.maxMemoryMb) || input.limits.maxMemoryMb < 4 || input.limits.maxMemoryMb > 256)
      ) {
        errors.push('limits.maxMemoryMb must be integer 4..256');
      }
      if (
        input.limits.timeoutMs !== undefined &&
        (!Number.isInteger(input.limits.timeoutMs) || input.limits.timeoutMs < 50 || input.limits.timeoutMs > 30000)
      ) {
        errors.push('limits.timeoutMs must be integer 50..30000');
      }
    }
  }
  if (input.assetPacks !== undefined) {
    if (!Array.isArray(input.assetPacks) || input.assetPacks.length > 16) {
      errors.push('assetPacks must be an array (max 16)');
    } else {
      const seenPackIds = new Set();
      input.assetPacks.forEach((pack, idx) => {
        if (!pack || typeof pack !== 'object' || Array.isArray(pack)) {
          errors.push(`assetPacks[${idx}] must be an object`);
          return;
        }
        for (const k of Object.keys(pack)) {
          if (!['id', 'source', 'sha256', 'sizeBytes', 'mountPath', 'required', 'description'].includes(k)) {
            errors.push(`assetPacks[${idx}] has unexpected property: ${k}`);
          }
        }
        if (typeof pack.id !== 'string' || !PLUGIN_ID_RE.test(pack.id) || seenPackIds.has(pack.id)) {
          errors.push(`assetPacks[${idx}].id is invalid or duplicate`);
        } else {
          seenPackIds.add(pack.id);
        }
        if (
          typeof pack.source !== 'string' ||
          pack.source.length < 10 ||
          pack.source.length > 512 ||
          !ASSET_SOURCE_RE.test(pack.source)
        ) {
          errors.push(`assetPacks[${idx}].source must be https:// or agent-hub:// without credentials`);
        }
        if (typeof pack.sha256 !== 'string' || !SHA256_RE.test(pack.sha256)) {
          errors.push(`assetPacks[${idx}].sha256 must be a 64-char lowercase hex string`);
        }
        if (
          pack.sizeBytes !== undefined &&
          (!Number.isInteger(pack.sizeBytes) || pack.sizeBytes < 1 || pack.sizeBytes > MAX_ASSET_PACK_BYTES)
        ) {
          errors.push(`assetPacks[${idx}].sizeBytes must be integer 1..${MAX_ASSET_PACK_BYTES}`);
        }
        if (
          pack.mountPath !== undefined &&
          (typeof pack.mountPath !== 'string' || pack.mountPath.length > 128 || !ASSET_MOUNT_RE.test(pack.mountPath))
        ) {
          errors.push(`assetPacks[${idx}].mountPath must be a safe relative POSIX path`);
        }
        if (pack.required !== undefined && typeof pack.required !== 'boolean') {
          errors.push(`assetPacks[${idx}].required must be a boolean`);
        }
        if (pack.description !== undefined && (typeof pack.description !== 'string' || pack.description.length > 240)) {
          errors.push(`assetPacks[${idx}].description must be a string <= 240 chars`);
        }
      });
    }
  }
  if (typeof input.checksumSha256 !== 'string' || !SHA256_RE.test(input.checksumSha256)) {
    errors.push('checksumSha256 must be a 64-char lowercase hex string');
  }

  return errors.length > 0 ? { ok: false, errors } : { ok: true, manifest: input };
}

function inspectZipCentralDirectory(zipBuffer) {
  if (!Buffer.isBuffer(zipBuffer) || zipBuffer.length < 22) {
    throw new PluginHttpError(400, 'INVALID_ARCHIVE', 'Uploaded payload is not a valid ZIP archive');
  }
  const limits = resolvePluginLimits();
  if (zipBuffer.length > limits.MAX_PLUGIN_ZIP_BYTES) {
    throw new PluginHttpError(
      413,
      'ARCHIVE_TOO_LARGE',
      `Archive exceeds ${limits.MAX_PLUGIN_ZIP_BYTES} byte limit`
    );
  }

  let eocdOffset = -1;
  const minOffset = Math.max(0, zipBuffer.length - 65557);
  for (let i = zipBuffer.length - 22; i >= minOffset; i--) {
    if (zipBuffer.readUInt32LE(i) === 0x06054b50) {
      const commentLen = zipBuffer.readUInt16LE(i + 20);
      if (i + 22 + commentLen === zipBuffer.length) {
        eocdOffset = i;
        break;
      }
    }
  }
  if (eocdOffset < 0) {
    throw new PluginHttpError(400, 'INVALID_ARCHIVE', 'ZIP End of Central Directory not found');
  }

  const diskNumber = zipBuffer.readUInt16LE(eocdOffset + 4);
  const centralDisk = zipBuffer.readUInt16LE(eocdOffset + 6);
  const entryCount = zipBuffer.readUInt16LE(eocdOffset + 10);
  const centralSize = zipBuffer.readUInt32LE(eocdOffset + 12);
  const centralOffset = zipBuffer.readUInt32LE(eocdOffset + 16);

  if (diskNumber !== 0 || centralDisk !== 0 || centralOffset + centralSize > eocdOffset) {
    throw new PluginHttpError(400, 'INVALID_ARCHIVE', 'Corrupt or unsupported multi-disk ZIP central directory');
  }
  if (entryCount > limits.MAX_PLUGIN_ENTRY_COUNT) {
    throw new PluginHttpError(
      413,
      'ARCHIVE_TOO_LARGE',
      `Archive contains ${entryCount} entries, exceeding cap of ${limits.MAX_PLUGIN_ENTRY_COUNT}`
    );
  }

  let cursor = centralOffset;
  let totalDeclaredUncompressed = 0;
  let totalDeclaredCompressed = 0;

  for (let i = 0; i < entryCount; i++) {
    if (cursor + 46 > eocdOffset || zipBuffer.readUInt32LE(cursor) !== 0x02014b50) {
      throw new PluginHttpError(400, 'INVALID_ARCHIVE', 'Invalid ZIP Central Directory header');
    }
    const flags = zipBuffer.readUInt16LE(cursor + 8);
    if ((flags & 0x0001) !== 0) {
      throw new PluginHttpError(400, 'INVALID_ARCHIVE', 'Encrypted ZIP entries are not supported');
    }
    const compressedSize = zipBuffer.readUInt32LE(cursor + 20);
    const uncompressedSize = zipBuffer.readUInt32LE(cursor + 24);
    const nameLen = zipBuffer.readUInt16LE(cursor + 28);
    const extraLen = zipBuffer.readUInt16LE(cursor + 30);
    const commentLen = zipBuffer.readUInt16LE(cursor + 32);
    const externalAttr = zipBuffer.readUInt32LE(cursor + 38);

    if (cursor + 46 + nameLen + extraLen + commentLen > eocdOffset) {
      throw new PluginHttpError(400, 'INVALID_ARCHIVE', 'Truncated ZIP Central Directory entry');
    }

    const name = zipBuffer.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');
    const safety = validateZipEntrySafety(name, externalAttr);
    if (!safety.ok) {
      throw new PluginHttpError(400, safety.code, safety.reason);
    }

    totalDeclaredUncompressed += uncompressedSize;
    totalDeclaredCompressed += compressedSize;

    if (totalDeclaredUncompressed > limits.MAX_PLUGIN_UNCOMPRESSED_BYTES) {
      throw new PluginHttpError(
        413,
        'ZIP_BOMB_DETECTED',
        `Archive exceeds ${limits.MAX_PLUGIN_UNCOMPRESSED_BYTES} uncompressed byte limit`
      );
    }
    if (
      uncompressedSize > 64 * 1024 &&
      compressedSize > 0 &&
      uncompressedSize / compressedSize > PLUGIN_SECURITY_LIMITS.MAX_PLUGIN_COMPRESSION_RATIO
    ) {
      throw new PluginHttpError(413, 'ZIP_BOMB_DETECTED', `Entry ${name} exceeds maximum compression ratio`);
    }

    cursor += 46 + nameLen + extraLen + commentLen;
  }

  if (
    totalDeclaredUncompressed > 64 * 1024 &&
    totalDeclaredCompressed > 0 &&
    totalDeclaredUncompressed / totalDeclaredCompressed > PLUGIN_SECURITY_LIMITS.MAX_PLUGIN_COMPRESSION_RATIO
  ) {
    throw new PluginHttpError(413, 'ZIP_BOMB_DETECTED', 'Archive exceeds maximum compression ratio');
  }
}

export function extractZipSafely(zipBuffer) {
  inspectZipCentralDirectory(zipBuffer);

  const limits = resolvePluginLimits();
  const files = new Map();
  let totalUncompressed = 0;
  let entryCount = 0;
  let streamError = null;

  const unzipper = new Unzip((file) => {
    if (streamError) return;
    if (file.name.endsWith('/')) return;

    entryCount += 1;
    if (entryCount > limits.MAX_PLUGIN_ENTRY_COUNT) {
      streamError = new PluginHttpError(
        413,
        'ARCHIVE_TOO_LARGE',
        `Archive exceeds maximum entry count of ${limits.MAX_PLUGIN_ENTRY_COUNT}`
      );
      return;
    }

    const safety = validateZipEntrySafety(file.name, 0);
    if (!safety.ok) {
      streamError = new PluginHttpError(400, safety.code, safety.reason);
      return;
    }

    const chunks = [];
    file.ondata = (err, data, final) => {
      if (streamError) return;
      if (err) {
        streamError = new PluginHttpError(400, 'INVALID_ARCHIVE', `ZIP decompression failed: ${err.message}`);
        return;
      }
      totalUncompressed += data.length;
      if (totalUncompressed > limits.MAX_PLUGIN_UNCOMPRESSED_BYTES) {
        streamError = new PluginHttpError(
          413,
          'ZIP_BOMB_DETECTED',
          `Archive exceeds ${limits.MAX_PLUGIN_UNCOMPRESSED_BYTES} uncompressed byte limit`
        );
        return;
      }
      if (
        totalUncompressed > 64 * 1024 &&
        zipBuffer.length > 0 &&
        totalUncompressed / zipBuffer.length > PLUGIN_SECURITY_LIMITS.MAX_PLUGIN_COMPRESSION_RATIO
      ) {
        streamError = new PluginHttpError(413, 'ZIP_BOMB_DETECTED', 'Archive exceeds maximum decompression ratio');
        return;
      }
      chunks.push(Buffer.from(data));
      if (final) {
        files.set(safety.normalizedPath, Buffer.concat(chunks));
      }
    };
    file.start();
  });

  unzipper.register(UnzipInflate);

  try {
    unzipper.push(new Uint8Array(zipBuffer.buffer, zipBuffer.byteOffset, zipBuffer.byteLength), true);
  } catch (err) {
    if (streamError) throw streamError;
    throw new PluginHttpError(
      400,
      'INVALID_ARCHIVE',
      `Corrupt ZIP payload: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  if (streamError) {
    throw streamError;
  }

  return files;
}

export async function extractZipBufferFromRequest(contentTypeHeader, rawBody) {
  const ct = (contentTypeHeader || '').toLowerCase();
  if (!Buffer.isBuffer(rawBody) || rawBody.length === 0) {
    throw new PluginHttpError(400, 'INVALID_ARCHIVE', 'Empty upload body');
  }

  if (ct.includes('multipart/form-data')) {
    let form;
    try {
      const response = new Response(rawBody, {
        headers: { 'content-type': contentTypeHeader },
      });
      form = await response.formData();
    } catch {
      throw new PluginHttpError(400, 'INVALID_ARCHIVE', 'Invalid multipart/form-data payload');
    }
    const fileField = form.get('file');
    if (!fileField || typeof fileField === 'string') {
      throw new PluginHttpError(400, 'INVALID_ARCHIVE', 'Multipart upload requires a binary "file" field');
    }
    const arrBuf = await fileField.arrayBuffer();
    const limits = resolvePluginLimits();
    if (arrBuf.byteLength > limits.MAX_PLUGIN_ZIP_BYTES) {
      throw new PluginHttpError(
        413,
        'ARCHIVE_TOO_LARGE',
        `Archive exceeds ${limits.MAX_PLUGIN_ZIP_BYTES} byte limit`
      );
    }
    return Buffer.from(arrBuf);
  }

  const limits = resolvePluginLimits();
  if (rawBody.length > limits.MAX_PLUGIN_ZIP_BYTES) {
    throw new PluginHttpError(
      413,
      'ARCHIVE_TOO_LARGE',
      `Archive exceeds ${limits.MAX_PLUGIN_ZIP_BYTES} byte limit`
    );
  }
  return rawBody;
}

function normalizeSubpath(rawSubpath) {
  if (!rawSubpath || rawSubpath === '/') return '/';
  const cleaned = rawSubpath.startsWith('/') ? rawSubpath : `/${rawSubpath}`;
  if (cleaned.length > 1 && cleaned.endsWith('/')) {
    return cleaned.slice(0, -1);
  }
  return cleaned;
}

function routeMatches(routes, method, reqPath) {
  const normalizedMethod = String(method || 'GET').toUpperCase();
  const targetSegments = reqPath === '/' ? [] : reqPath.slice(1).split('/');

  for (const route of routes) {
    const routeMethod = String(route.method || 'ALL').toUpperCase();
    if (routeMethod !== 'ALL' && routeMethod !== normalizedMethod) {
      continue;
    }
    const patternPath = normalizeSubpath(route.path);
    if (patternPath === '/*' || patternPath === '*') return true;
    if (patternPath === reqPath) return true;

    const patternSegments = patternPath === '/' ? [] : patternPath.slice(1).split('/');
    let matched = true;
    let pi = 0;
    let ti = 0;
    while (pi < patternSegments.length) {
      const pSeg = patternSegments[pi];
      if (pSeg === '*') {
        return true;
      }
      if (ti >= targetSegments.length) {
        matched = false;
        break;
      }
      if (pSeg.startsWith(':') && pSeg.length > 1) {
        pi += 1;
        ti += 1;
        continue;
      }
      if (pSeg !== targetSegments[ti]) {
        matched = false;
        break;
      }
      pi += 1;
      ti += 1;
    }
    if (matched && pi === patternSegments.length && ti === targetSegments.length) {
      return true;
    }
  }
  return false;
}

function toPluginSummary(record) {
  const versions = Object.keys(record.versions || {});
  const displayVersionKey = record.activeVersion || versions[versions.length - 1] || null;
  const displayMeta = displayVersionKey ? record.versions[displayVersionKey] : null;
  return {
    id: record.id,
    name: displayMeta?.name ?? record.id,
    version: record.activeVersion ?? displayVersionKey,
    runtime: displayMeta?.runtime ?? HOST_RUNTIME,
    status: record.status,
    routes: displayMeta?.routes ?? [],
    activatedAt: record.activatedAt ?? null,
    installedVersions: versions,
  };
}

function sanitizeDispatchHeaders(headers) {
  const clean = {};
  if (!headers || typeof headers !== 'object') return clean;
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (STRIPPED_HEADERS.has(lower)) continue;
    if (Array.isArray(value)) {
      clean[lower] = value.join(', ');
    } else if (value !== undefined && value !== null) {
      clean[lower] = String(value);
    }
  }
  return clean;
}

function resolveConfinedPath(baseDir, ...segments) {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(resolvedBase, ...segments);
  if (resolvedTarget !== resolvedBase && !resolvedTarget.startsWith(resolvedBase + path.sep)) {
    throw new PluginHttpError(400, 'ZIP_SLIP_DETECTED', 'Path escapes confined directory');
  }
  return resolvedTarget;
}

export function createPluginManager(options = {}) {
  const dataDir = path.resolve(
    options.dataDir || process.env.SERVANT_DATA_DIR || process.env.PLUGIN_DATA_DIR || '/app/data'
  );
  const pluginsDir = path.join(dataDir, 'plugins');
  const registryPath = path.join(dataDir, 'registry.json');
  const getAdminToken = options.getAdminToken || (() => process.env.ADMIN_TOKEN);
  const workerScriptPath = path.resolve(path.dirname(new URL(import.meta.url).pathname), 'plugin-worker.mjs');

  let registry = {
    schemaVersion: 1,
    revision: 0,
    updatedAt: new Date().toISOString(),
    plugins: {},
  };

  /** @type {Map<string, { worker: Worker, version: string, routes: any[], timeoutMs: number, pending: Map<string, any> }>} */
  const activeWorkers = new Map();

  let mutationQueue = Promise.resolve();
  function runExclusive(fn) {
    const run = mutationQueue.then(fn, fn);
    mutationQueue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  async function ensureDirs() {
    await mkdir(pluginsDir, { recursive: true });
  }

  async function saveRegistry() {
    await mkdir(dataDir, { recursive: true });
    registry.revision += 1;
    registry.updatedAt = new Date().toISOString();
    const tmpPath = path.join(dataDir, `registry.json.tmp.${randomUUID()}`);
    await writeFile(tmpPath, JSON.stringify(registry, null, 2) + '\n', 'utf8');
    await rename(tmpPath, registryPath);
  }

  async function spawnPluginWorker(pluginId, versionRecord) {
    const entryFilePath = resolveConfinedPath(versionRecord.installPath, versionRecord.entry);
    await access(entryFilePath);

    const permissions = Array.isArray(versionRecord.permissions) ? versionRecord.permissions : [];
    const allowedEnv = {};
    for (const perm of permissions) {
      if (perm.startsWith('env:read:')) {
        const varName = perm.slice('env:read:'.length);
        if (process.env[varName] !== undefined) {
          allowedEnv[varName] = process.env[varName];
        }
      }
    }

    let storageDir = null;
    if (permissions.includes('storage:plugin-rw')) {
      storageDir = resolveConfinedPath(dataDir, 'plugin-storage', pluginId);
      await mkdir(storageDir, { recursive: true });
    }

    const maxMemoryMb = versionRecord.limits?.maxMemoryMb;
    const resourceLimits =
      typeof maxMemoryMb === 'number'
        ? { maxOldGenerationSizeMb: Math.max(16, maxMemoryMb) }
        : undefined;

    const worker = new Worker(workerScriptPath, {
      workerData: {
        pluginId,
        version: versionRecord.version,
        installPath: versionRecord.installPath,
        entryFilePath,
        storageDir,
        permissions,
        routes: versionRecord.routes,
      },
      env: allowedEnv,
      resourceLimits,
    });

    const pending = new Map();
    const handle = {
      worker,
      version: versionRecord.version,
      routes: versionRecord.routes,
      timeoutMs: versionRecord.limits?.timeoutMs ?? 5000,
      pending,
    };

    await new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(async () => {
        if (settled) return;
        settled = true;
        try {
          await worker.terminate();
        } catch {
          // ignore
        }
        reject(new PluginHttpError(422, 'PLUGIN_LOAD_FAILED', `Plugin ${pluginId} startup timed out`));
      }, 5000);

      const onStartupMessage = (msg) => {
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'ready') {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          worker.off('message', onStartupMessage);
          worker.off('error', onStartupError);
          worker.off('exit', onStartupExit);
          resolve();
        } else if (msg.type === 'init-error') {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          worker.terminate().catch(() => {});
          reject(new PluginHttpError(422, 'PLUGIN_LOAD_FAILED', msg.message || 'Plugin failed to initialize'));
        }
      };

      const onStartupError = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        worker.terminate().catch(() => {});
        reject(new PluginHttpError(422, 'PLUGIN_LOAD_FAILED', err.message || 'Plugin worker errored during load'));
      };

      const onStartupExit = (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new PluginHttpError(422, 'PLUGIN_LOAD_FAILED', `Plugin worker exited during startup (code ${code})`));
      };

      worker.on('message', onStartupMessage);
      worker.once('error', onStartupError);
      worker.once('exit', onStartupExit);
    });

    worker.on('message', (msg) => {
      if (!msg || typeof msg !== 'object') return;
      if ((msg.type === 'response' || msg.type === 'teardown-done') && msg.requestId) {
        const entry = pending.get(msg.requestId);
        if (!entry) return;
        pending.delete(msg.requestId);
        clearTimeout(entry.timer);
        if (msg.error) {
          entry.reject(new PluginHttpError(500, 'PLUGIN_LOAD_FAILED', msg.error.message || 'Plugin execution failed'));
        } else {
          entry.resolve(msg.result);
        }
      }
    });

    worker.on('exit', () => {
      for (const [reqId, entry] of pending.entries()) {
        clearTimeout(entry.timer);
        entry.reject(new PluginHttpError(500, 'PLUGIN_LOAD_FAILED', 'Plugin worker exited unexpectedly'));
        pending.delete(reqId);
      }
      if (activeWorkers.get(pluginId) === handle) {
        activeWorkers.delete(pluginId);
      }
    });

    return handle;
  }

  async function terminatePluginWorker(handle) {
    if (!handle) return;
    const reqId = randomUUID();
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        handle.pending.delete(reqId);
        resolve();
      }, 1000);
      handle.pending.set(reqId, {
        timer,
        resolve: () => resolve(),
        reject: () => resolve(),
      });
      try {
        handle.worker.postMessage({ type: 'teardown', requestId: reqId });
      } catch {
        clearTimeout(timer);
        handle.pending.delete(reqId);
        resolve();
      }
    });

    for (const [id, entry] of handle.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(new PluginHttpError(503, 'PLUGIN_INACTIVE', 'Plugin deactivated during request'));
      handle.pending.delete(id);
    }
    await handle.worker.terminate();
  }

  async function init() {
    try {
      await ensureDirs();
    } catch {
      // Allow server startup even if /app/data is not writable in local host benchmark mode
    }

    try {
      const raw = await readFile(registryPath, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && parsed.schemaVersion === 1 && parsed.plugins && typeof parsed.plugins === 'object') {
        registry = parsed;
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        // Keep empty registry if unreadable/missing
      }
    }

    for (const [pluginId, record] of Object.entries(registry.plugins)) {
      if (record?.status === 'active' && record.activeVersion && record.versions?.[record.activeVersion]) {
        try {
          const handle = await spawnPluginWorker(pluginId, record.versions[record.activeVersion]);
          activeWorkers.set(pluginId, handle);
        } catch {
          // Leave inactive in memory if boot hydration fails without crashing server
        }
      }
    }
  }

  function assertValidIdParam(pluginId) {
    if (typeof pluginId !== 'string' || !PLUGIN_ID_RE.test(pluginId)) {
      throw new PluginHttpError(404, 'PLUGIN_NOT_FOUND', `Plugin not found: ${String(pluginId)}`);
    }
  }

  function authorize(authHeader) {
    const res = validateAdminBearerAuth(getAdminToken(), authHeader);
    if (!res.ok) {
      throw new PluginHttpError(res.status, res.code, res.message);
    }
  }

  function listPlugins() {
    return {
      revision: registry.revision,
      plugins: Object.values(registry.plugins).map(toPluginSummary),
    };
  }

  async function uploadPlugin(contentTypeHeader, rawBody) {
    const zipBuffer = await extractZipBufferFromRequest(contentTypeHeader, rawBody);
    const files = extractZipSafely(zipBuffer);

    const manifestBuf = files.get('manifest.json');
    if (!manifestBuf) {
      throw new PluginHttpError(400, 'INVALID_MANIFEST', 'Archive is missing root manifest.json');
    }

    let parsedManifest;
    try {
      parsedManifest = JSON.parse(manifestBuf.toString('utf8'));
    } catch {
      throw new PluginHttpError(400, 'INVALID_MANIFEST', 'manifest.json contains invalid JSON');
    }

    const validated = validateManifest(parsedManifest);
    if (!validated.ok) {
      throw new PluginHttpError(400, 'INVALID_MANIFEST', 'manifest.json failed schema validation', {
        errors: validated.errors,
      });
    }
    const manifest = validated.manifest;

    if (manifest.runtime !== HOST_RUNTIME) {
      throw new PluginHttpError(
        422,
        'RUNTIME_MISMATCH',
        `Manifest runtime "${manifest.runtime}" does not match host "${HOST_RUNTIME}"`
      );
    }

    const entryCheck = validateZipEntrySafety(manifest.entry, 0);
    if (!entryCheck.ok) {
      throw new PluginHttpError(400, 'INVALID_MANIFEST', 'Invalid manifest entry path');
    }
    const normalizedEntry = entryCheck.normalizedPath;
    if (!normalizedEntry.endsWith('.mjs')) {
      throw new PluginHttpError(422, 'RUNTIME_MISMATCH', 'Node.js runtime requires a .mjs entrypoint');
    }

    const entryBytes = files.get(normalizedEntry);
    if (!entryBytes) {
      throw new PluginHttpError(422, 'MISSING_ENTRY', `Entrypoint "${normalizedEntry}" not found in archive`);
    }

    const actualSha = createHash('sha256').update(entryBytes).digest('hex');
    if (!constantTimeTokenEqual(manifest.checksumSha256, actualSha)) {
      throw new PluginHttpError(422, 'CHECKSUM_MISMATCH', 'Entrypoint SHA-256 checksum mismatch');
    }

    return runExclusive(async () => {
      const existingPlugin = registry.plugins[manifest.id];
      if (existingPlugin?.versions?.[manifest.version]) {
        throw new PluginHttpError(
          409,
          'DUPLICATE_PLUGIN_VERSION',
          `Plugin ${manifest.id}@${manifest.version} is already installed`
        );
      }

      await ensureDirs();
      const stagingBase = path.join(dataDir, '.staging');
      const stagingDir = path.join(stagingBase, randomUUID());
      await mkdir(stagingDir, { recursive: true });

      const installPath = resolveConfinedPath(pluginsDir, manifest.id, manifest.version);
      try {
        for (const [relPath, buf] of files.entries()) {
          const targetFile = resolveConfinedPath(stagingDir, relPath);
          await mkdir(path.dirname(targetFile), { recursive: true });
          await writeFile(targetFile, buf);
        }

        await mkdir(path.dirname(installPath), { recursive: true });
        await rename(stagingDir, installPath);
      } catch (err) {
        await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
        throw err;
      }

      const versionRecord = {
        version: manifest.version,
        runtime: manifest.runtime,
        name: manifest.name,
        entry: normalizedEntry,
        installPath,
        routes: manifest.routes,
        permissions: manifest.permissions ?? [],
        ...(manifest.limits ? { limits: manifest.limits } : {}),
        checksumSha256: manifest.checksumSha256,
        installedAt: new Date().toISOString(),
      };

      if (!existingPlugin) {
        registry.plugins[manifest.id] = {
          id: manifest.id,
          status: 'inactive',
          activeVersion: null,
          activatedAt: null,
          versions: {
            [manifest.version]: versionRecord,
          },
        };
      } else {
        existingPlugin.versions[manifest.version] = versionRecord;
      }

      await saveRegistry();
      return {
        plugin: toPluginSummary(registry.plugins[manifest.id]),
        revision: registry.revision,
      };
    });
  }

  async function activatePlugin(pluginId, requestedVersion) {
    assertValidIdParam(pluginId);

    return runExclusive(async () => {
      const record = Object.hasOwn(registry.plugins, pluginId) ? registry.plugins[pluginId] : undefined;
      if (!record) {
        throw new PluginHttpError(404, 'PLUGIN_NOT_FOUND', `Plugin "${pluginId}" is not installed`);
      }

      const versions = Object.keys(record.versions || {});
      const targetVersion = requestedVersion || record.activeVersion || versions[versions.length - 1];
      const versionRecord =
        targetVersion && record.versions && Object.hasOwn(record.versions, targetVersion)
          ? record.versions[targetVersion]
          : undefined;
      if (!versionRecord) {
        throw new PluginHttpError(
          404,
          'VERSION_NOT_FOUND',
          `Version "${String(requestedVersion)}" not found for plugin "${pluginId}"`
        );
      }

      const currentWorker = activeWorkers.get(pluginId);
      if (currentWorker && currentWorker.version === targetVersion && record.status === 'active') {
        return {
          plugin: toPluginSummary(record),
          revision: registry.revision,
        };
      }

      const newHandle = await spawnPluginWorker(pluginId, versionRecord);
      if (currentWorker) {
        activeWorkers.delete(pluginId);
        await terminatePluginWorker(currentWorker);
      }

      activeWorkers.set(pluginId, newHandle);
      record.status = 'active';
      record.activeVersion = targetVersion;
      record.activatedAt = new Date().toISOString();
      await saveRegistry();

      return {
        plugin: toPluginSummary(record),
        revision: registry.revision,
      };
    });
  }

  async function deactivatePlugin(pluginId) {
    assertValidIdParam(pluginId);

    return runExclusive(async () => {
      const record = Object.hasOwn(registry.plugins, pluginId) ? registry.plugins[pluginId] : undefined;
      if (!record) {
        throw new PluginHttpError(404, 'PLUGIN_NOT_FOUND', `Plugin "${pluginId}" is not installed`);
      }

      const currentWorker = activeWorkers.get(pluginId);
      if (currentWorker) {
        activeWorkers.delete(pluginId);
        await terminatePluginWorker(currentWorker);
      }

      if (record.status === 'inactive' && record.activeVersion === null) {
        return {
          plugin: toPluginSummary(record),
          revision: registry.revision,
        };
      }

      record.status = 'inactive';
      record.activeVersion = null;
      record.activatedAt = null;
      await saveRegistry();

      return {
        plugin: toPluginSummary(record),
        revision: registry.revision,
      };
    });
  }

  async function uninstallPlugin(pluginId) {
    assertValidIdParam(pluginId);

    return runExclusive(async () => {
      const record = registry.plugins[pluginId];
      if (!record) {
        throw new PluginHttpError(404, 'PLUGIN_NOT_FOUND', `Plugin "${pluginId}" is not installed`);
      }

      const currentWorker = activeWorkers.get(pluginId);
      if (currentWorker) {
        activeWorkers.delete(pluginId);
        await terminatePluginWorker(currentWorker);
      }

      const pluginDir = resolveConfinedPath(pluginsDir, pluginId);
      await rm(pluginDir, { recursive: true, force: true });

      const storageDir = resolveConfinedPath(dataDir, 'plugin-storage', pluginId);
      await rm(storageDir, { recursive: true, force: true }).catch(() => {});

      delete registry.plugins[pluginId];
      await saveRegistry();

      return {
        deleted: true,
        id: pluginId,
        revision: registry.revision,
      };
    });
  }

  async function dispatch(pluginId, reqInput) {
    assertValidIdParam(pluginId);

    const record = registry.plugins[pluginId];
    if (!record) {
      throw new PluginHttpError(404, 'PLUGIN_NOT_FOUND', `Plugin "${pluginId}" is not installed`);
    }
    if (record.status !== 'active') {
      throw new PluginHttpError(404, 'PLUGIN_INACTIVE', `Plugin "${pluginId}" is inactive`);
    }

    const handle = activeWorkers.get(pluginId);
    if (!handle) {
      throw new PluginHttpError(404, 'PLUGIN_INACTIVE', `Plugin "${pluginId}" worker is not active`);
    }

    const subpath = normalizeSubpath(reqInput.path);
    const method = String(reqInput.method || 'GET').toUpperCase();
    if (!routeMatches(handle.routes, method, subpath)) {
      throw new PluginHttpError(
        404,
        'ROUTE_NOT_FOUND',
        `No declared plugin route matches ${method} ${subpath}`
      );
    }

    const requestId = randomUUID();
    const sanitizedHeaders = sanitizeDispatchHeaders(reqInput.headers);
    if (reqInput.trustedHeaders && typeof reqInput.trustedHeaders === 'object') {
      if (typeof reqInput.trustedHeaders['x-servant-mcp-role'] === 'string') {
        sanitizedHeaders['x-servant-mcp-role'] = reqInput.trustedHeaders['x-servant-mcp-role'];
      }
      if (typeof reqInput.trustedHeaders['x-servant-confirm'] === 'string') {
        sanitizedHeaders['x-servant-confirm'] = reqInput.trustedHeaders['x-servant-confirm'];
      }
    }
    const sanitizedReq = {
      method,
      path: subpath,
      query: reqInput.query ?? {},
      headers: sanitizedHeaders,
      body: reqInput.body ?? null,
    };

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        handle.pending.delete(requestId);
        reject(new PluginHttpError(504, 'PLUGIN_LOAD_FAILED', `Plugin "${pluginId}" request timed out`));
      }, handle.timeoutMs);

      handle.pending.set(requestId, { timer, resolve, reject });
      try {
        handle.worker.postMessage({ type: 'request', requestId, req: sanitizedReq });
      } catch (err) {
        clearTimeout(timer);
        handle.pending.delete(requestId);
        reject(
          new PluginHttpError(
            500,
            'PLUGIN_LOAD_FAILED',
            err instanceof Error ? err.message : 'Failed to dispatch request to worker'
          )
        );
      }
    });
  }

  async function shutdown() {
    const entries = [...activeWorkers.entries()];
    activeWorkers.clear();
    await Promise.all(entries.map(([, handle]) => terminatePluginWorker(handle).catch(() => {})));
  }

  function getActiveWorkerCount() {
    return activeWorkers.size;
  }

  return {
    dataDir,
    registryPath,
    init,
    authorize,
    listPlugins,
    uploadPlugin,
    activatePlugin,
    deactivatePlugin,
    uninstallPlugin,
    dispatch,
    shutdown,
    getActiveWorkerCount,
  };
}
