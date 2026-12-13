import { timingSafeEqual } from 'node:crypto';

export type PluginRuntimeId = 'node-26' | 'python-3.15' | 'go-1.27' | 'php-8.6';

export type PluginHttpMethod =
  | 'GET'
  | 'POST'
  | 'PUT'
  | 'PATCH'
  | 'DELETE'
  | 'HEAD'
  | 'OPTIONS'
  | 'ALL';

export interface PluginRouteSpec {
  method: PluginHttpMethod;
  path: string;
}

export interface PluginLimitsSpec {
  maxMemoryMb?: number;
  timeoutMs?: number;
}

export interface PluginManifest {
  id: string;
  name: string;
  version: string;
  runtime: PluginRuntimeId;
  entry: string;
  description?: string;
  routes: PluginRouteSpec[];
  permissions?: string[];
  limits?: PluginLimitsSpec;
  checksumSha256: string;
}

export interface PluginVersionRecord {
  version: string;
  runtime: PluginRuntimeId;
  name: string;
  entry: string;
  installPath: string;
  routes: PluginRouteSpec[];
  permissions?: string[];
  limits?: PluginLimitsSpec;
  checksumSha256: string;
  installedAt: string;
}

export interface PluginRegistryRecord {
  id: string;
  status: 'active' | 'inactive';
  activeVersion: string | null;
  activatedAt: string | null;
  versions: Record<string, PluginVersionRecord>;
}

export interface PluginRegistryFile {
  schemaVersion: 1;
  revision: number;
  updatedAt: string;
  plugins: Record<string, PluginRegistryRecord>;
}

export const PLUGIN_SECURITY_LIMITS = {
  MAX_PLUGIN_ZIP_BYTES: 5 * 1024 * 1024, // 5 MiB
  MAX_PLUGIN_UNCOMPRESSED_BYTES: 25 * 1024 * 1024, // 25 MiB
  MAX_PLUGIN_ENTRY_COUNT: 200,
  MAX_PLUGIN_COMPRESSION_RATIO: 100,
} as const;

export const PLUGIN_RUNTIMES: readonly PluginRuntimeId[] = [
  'node-26',
  'python-3.15',
  'go-1.27',
  'php-8.6',
];

const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9-]{1,48}$/;
const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;
const ENTRY_RE = /^(?![/\\])(?!.*\.\.)(?![A-Za-z]:)[a-zA-Z0-9._/-]+\.(mjs|py|wasm|php)$/;
const ROUTE_PATH_RE = /^\/(?!.*\.\.)[a-zA-Z0-9/_.:*-]*$/;
const PERMISSION_RE = /^(http:outbound|storage:plugin-rw|env:read:[A-Z][A-Z0-9_]{0,63})$/;
const SHA256_RE = /^[a-f0-9]{64}$/;
const INSTALL_PATH_RE = /^\/app\/data\/plugins\/[a-z0-9][a-z0-9-]{1,48}\/[^/]+$/;

const ALLOWED_METHODS = new Set<string>([
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'HEAD',
  'OPTIONS',
  'ALL',
]);

export function constantTimeTokenEqual(expected: string, provided: string): boolean {
  if (!expected || !provided) return false;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(provided, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function validateAdminBearerAuth(
  adminTokenEnv: string | undefined,
  authHeader: string | undefined
): { ok: true } | { ok: false; status: 401 | 503; code: 'ADMIN_TOKEN_UNCONFIGURED' | 'UNAUTHORIZED' } {
  const configured = (adminTokenEnv ?? '').trim();
  if (!configured) {
    return { ok: false, status: 503, code: 'ADMIN_TOKEN_UNCONFIGURED' };
  }
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return { ok: false, status: 401, code: 'UNAUTHORIZED' };
  }
  const token = authHeader.slice('Bearer '.length).trim();
  if (!constantTimeTokenEqual(configured, token)) {
    return { ok: false, status: 401, code: 'UNAUTHORIZED' };
  }
  return { ok: true };
}

export function validateZipEntrySafety(
  entryName: string,
  externalAttr = 0
): { ok: true; normalizedPath: string } | { ok: false; code: 'ZIP_SLIP_DETECTED' | 'SYMLINK_REJECTED'; reason: string } {
  if (!entryName || entryName.includes('\0')) {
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

export function validateManifest(input: unknown): { ok: true; manifest: PluginManifest } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, errors: ['Manifest must be a JSON object'] };
  }
  const obj = input as Record<string, unknown>;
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
    'checksumSha256',
  ]);
  for (const key of Object.keys(obj)) {
    if (!allowedKeys.has(key)) {
      errors.push(`Unexpected property: ${key}`);
    }
  }

  if (typeof obj.id !== 'string' || !PLUGIN_ID_RE.test(obj.id)) {
    errors.push('id must match ^[a-z0-9][a-z0-9-]{1,48}$');
  }
  if (typeof obj.name !== 'string' || obj.name.length < 1 || obj.name.length > 80) {
    errors.push('name must be 1..80 characters');
  }
  if (typeof obj.version !== 'string' || !SEMVER_RE.test(obj.version)) {
    errors.push('version must be valid SemVer');
  }
  if (typeof obj.runtime !== 'string' || !PLUGIN_RUNTIMES.includes(obj.runtime as PluginRuntimeId)) {
    errors.push(`runtime must be one of ${PLUGIN_RUNTIMES.join(', ')}`);
  }
  if (typeof obj.entry !== 'string' || obj.entry.length > 128 || !ENTRY_RE.test(obj.entry)) {
    errors.push('entry must be a safe relative .mjs, .py, .wasm, or .php path');
  }
  if (obj.description !== undefined && (typeof obj.description !== 'string' || obj.description.length > 500)) {
    errors.push('description must be a string <= 500 chars');
  }
  if (!Array.isArray(obj.routes) || obj.routes.length < 1 || obj.routes.length > 64) {
    errors.push('routes must be a non-empty array (max 64)');
  } else {
    obj.routes.forEach((route, idx) => {
      if (!route || typeof route !== 'object' || Array.isArray(route)) {
        errors.push(`routes[${idx}] must be an object`);
        return;
      }
      const r = route as Record<string, unknown>;
      if (typeof r.method !== 'string' || !ALLOWED_METHODS.has(r.method)) {
        errors.push(`routes[${idx}].method is invalid`);
      }
      if (typeof r.path !== 'string' || !ROUTE_PATH_RE.test(r.path)) {
        errors.push(`routes[${idx}].path must start with / without ..`);
      }
    });
  }
  if (obj.permissions !== undefined) {
    if (!Array.isArray(obj.permissions) || obj.permissions.length > 32) {
      errors.push('permissions must be an array (max 32)');
    } else {
      const seen = new Set<string>();
      for (const perm of obj.permissions) {
        if (typeof perm !== 'string' || !PERMISSION_RE.test(perm) || seen.has(perm)) {
          errors.push(`invalid or duplicate permission: ${String(perm)}`);
        } else {
          seen.add(perm);
        }
      }
    }
  }
  if (obj.limits !== undefined) {
    if (!obj.limits || typeof obj.limits !== 'object' || Array.isArray(obj.limits)) {
      errors.push('limits must be an object');
    } else {
      const lim = obj.limits as Record<string, unknown>;
      if (
        lim.maxMemoryMb !== undefined &&
        (typeof lim.maxMemoryMb !== 'number' || !Number.isInteger(lim.maxMemoryMb) || lim.maxMemoryMb < 4 || lim.maxMemoryMb > 256)
      ) {
        errors.push('limits.maxMemoryMb must be integer 4..256');
      }
      if (
        lim.timeoutMs !== undefined &&
        (typeof lim.timeoutMs !== 'number' || !Number.isInteger(lim.timeoutMs) || lim.timeoutMs < 50 || lim.timeoutMs > 30000)
      ) {
        errors.push('limits.timeoutMs must be integer 50..30000');
      }
    }
  }
  if (typeof obj.checksumSha256 !== 'string' || !SHA256_RE.test(obj.checksumSha256)) {
    errors.push('checksumSha256 must be a 64-char lowercase hex string');
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }
  return { ok: true, manifest: obj as unknown as PluginManifest };
}

export function validateRegistry(input: unknown): { ok: true; registry: PluginRegistryFile } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, errors: ['Registry must be a JSON object'] };
  }
  const obj = input as Record<string, unknown>;
  if (obj.schemaVersion !== 1) errors.push('schemaVersion must be 1');
  if (typeof obj.revision !== 'number' || !Number.isInteger(obj.revision) || obj.revision < 0) {
    errors.push('revision must be a non-negative integer');
  }
  if (typeof obj.updatedAt !== 'string' || Number.isNaN(Date.parse(obj.updatedAt))) {
    errors.push('updatedAt must be an RFC 3339 date-time string');
  }
  if (!obj.plugins || typeof obj.plugins !== 'object' || Array.isArray(obj.plugins)) {
    errors.push('plugins must be an object map');
  } else {
    for (const [key, val] of Object.entries(obj.plugins as Record<string, unknown>)) {
      if (!PLUGIN_ID_RE.test(key)) {
        errors.push(`plugin key ${key} is invalid`);
      }
      if (!val || typeof val !== 'object' || Array.isArray(val)) {
        errors.push(`plugins.${key} must be an object`);
        continue;
      }
      const rec = val as Record<string, unknown>;
      if (rec.id !== key) errors.push(`plugins.${key}.id must match key`);
      if (rec.status !== 'active' && rec.status !== 'inactive') {
        errors.push(`plugins.${key}.status must be active or inactive`);
      }
      if (rec.status === 'active' && (typeof rec.activeVersion !== 'string' || !SEMVER_RE.test(rec.activeVersion))) {
        errors.push(`plugins.${key}.activeVersion must be SemVer when active`);
      }
      if (rec.status === 'inactive' && rec.activeVersion !== null) {
        errors.push(`plugins.${key}.activeVersion must be null when inactive`);
      }
      if (!rec.versions || typeof rec.versions !== 'object' || Array.isArray(rec.versions) || Object.keys(rec.versions).length === 0) {
        errors.push(`plugins.${key}.versions must be a non-empty map`);
      } else {
        for (const [verKey, verVal] of Object.entries(rec.versions as Record<string, unknown>)) {
          const v = verVal as Record<string, unknown>;
          if (v.version !== verKey) errors.push(`plugins.${key}.versions.${verKey}.version mismatch`);
          if (typeof v.installPath !== 'string' || !INSTALL_PATH_RE.test(v.installPath)) {
            errors.push(`plugins.${key}.versions.${verKey}.installPath invalid`);
          }
          if (typeof v.checksumSha256 !== 'string' || !SHA256_RE.test(v.checksumSha256)) {
            errors.push(`plugins.${key}.versions.${verKey}.checksumSha256 invalid`);
          }
        }
      }
    }
  }
  if (errors.length > 0) {
    return { ok: false, errors };
  }
  return { ok: true, registry: obj as unknown as PluginRegistryFile };
}
