import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import {
  PLUGIN_SECURITY_LIMITS,
  validateManifest,
  validateZipEntrySafety,
  type PluginHttpMethod,
  type PluginManifest,
  type PluginRouteSpec,
  type PluginRuntimeId,
} from './plugin-contract';
import type { VariantId } from './servant-types';

export interface SandboxVariantMeta {
  variantId: VariantId;
  label: string;
  runtimeEnum: PluginRuntimeId;
  hostSupported: boolean;
  hostReason: string;
  dockerCommand: string;
}

export interface ContractFixtureMeta {
  filename: string;
  category: 'valid' | 'zip-slip' | 'symlink' | 'zip-bomb' | 'invalid';
  runtimeHint: PluginRuntimeId | 'any';
  expectedStatus: number;
  expectedCode: string;
  sizeBytes: number;
  description: string;
}

export interface ZipInspectionResult {
  validArchive: boolean;
  entryCount: number;
  totalUncompressedBytes: number;
  entries: {
    name: string;
    compressedSize: number;
    uncompressedSize: number;
    safe: boolean;
    safetyCode?: string;
    safetyReason?: string;
  }[];
  manifestPresent: boolean;
  manifestValid: boolean;
  manifestErrors: string[];
  manifest?: PluginManifest;
  entryFilePresent: boolean;
  checksumMatch: boolean;
  computedSha256?: string;
  summaryError?: string;
}

export interface SmokeStepResult {
  step: number;
  name: string;
  method: string;
  path: string;
  expectedStatus: number;
  actualStatus: number;
  passed: boolean;
  latencyMs: number;
  code?: string;
  body: unknown;
}

const FIXTURES_ZIPS_DIR = path.resolve(
  process.cwd(),
  'docs',
  'plugin-contract',
  'fixtures',
  'zips'
);

export const SANDBOX_VARIANTS: readonly SandboxVariantMeta[] = [
  {
    variantId: 'node',
    label: 'Node.js 26 (node:http)',
    runtimeEnum: 'node-26',
    hostSupported: true,
    hostReason: 'Live Node.js + worker_threads sandbox running on studio host',
    dockerCommand: './scripts/test-plugins.sh node',
  },
  {
    variantId: 'node-fastify',
    label: 'Node.js 26 · Fastify 5',
    runtimeEnum: 'node-26',
    hostSupported: true,
    hostReason: 'Live Fastify 5 + worker_threads sandbox running on studio host',
    dockerCommand: './scripts/test-plugins.sh node-fastify',
  },
  {
    variantId: 'python',
    label: 'Python 3.15 (ThreadingHTTPServer)',
    runtimeEnum: 'python-3.15',
    hostSupported: true,
    hostReason: 'Live Python 3 stdlib zipfile + importlib sandbox running on studio host',
    dockerCommand: './scripts/test-plugins.sh python',
  },
  {
    variantId: 'python-fastapi',
    label: 'Python 3.15 · FastAPI + Uvicorn',
    runtimeEnum: 'python-3.15',
    hostSupported: false,
    hostReason: 'Requires FastAPI/Uvicorn container environment (run via Docker smoke script)',
    dockerCommand: './scripts/test-plugins.sh python-fastapi',
  },
  {
    variantId: 'go',
    label: 'Go 1.27 (net/http + wazero WASM)',
    runtimeEnum: 'go-1.27',
    hostSupported: false,
    hostReason: 'Requires Go 1.27 / Alpine container environment (run via Docker smoke script)',
    dockerCommand: './scripts/test-plugins.sh go',
  },
  {
    variantId: 'go-fiber',
    label: 'Go 1.27 · Fiber v2 + wazero WASM',
    runtimeEnum: 'go-1.27',
    hostSupported: false,
    hostReason: 'Requires Go 1.27 / Alpine container environment (run via Docker smoke script)',
    dockerCommand: './scripts/test-plugins.sh go-fiber',
  },
  {
    variantId: 'php',
    label: 'PHP 8.6 (CLI SAPI + ext-zip)',
    runtimeEnum: 'php-8.6',
    hostSupported: false,
    hostReason: 'Requires PHP 8.6 + ext-zip container environment (run via Docker smoke script)',
    dockerCommand: './scripts/test-plugins.sh php',
  },
  {
    variantId: 'php-frankenphp',
    label: 'PHP 8.6 · FrankenPHP Worker',
    runtimeEnum: 'php-8.6',
    hostSupported: false,
    hostReason: 'Requires FrankenPHP ZTS container environment (run via Docker smoke script)',
    dockerCommand: './scripts/test-plugins.sh php-frankenphp',
  },
  {
    variantId: 'php-fpm-nginx',
    label: 'PHP 8.6 · PHP-FPM + Nginx Sidecar',
    runtimeEnum: 'php-8.6',
    hostSupported: false,
    hostReason: 'Requires 2-container FPM + Nginx Compose stack (run via Docker smoke script)',
    dockerCommand: './scripts/test-plugins.sh php-fpm-nginx',
  },
];

export const FIXTURE_DESCRIPTIONS: Record<string, Omit<ContractFixtureMeta, 'filename' | 'sizeBytes'>> = {
  'valid-node-audit-webhook-1.0.0.zip': {
    category: 'valid',
    runtimeHint: 'node-26',
    expectedStatus: 201,
    expectedCode: 'CREATED',
    description: 'Valid Node.js 26 ESM plugin (audit-webhook@1.0.0) with /status and /ingest routes.',
  },
  'valid-python-audit-webhook-1.0.0.zip': {
    category: 'valid',
    runtimeHint: 'python-3.15',
    expectedStatus: 201,
    expectedCode: 'CREATED',
    description: 'Valid Python 3.15 plugin (audit-webhook@1.0.0) with /status and /ingest routes.',
  },
  'valid-go-audit-webhook-1.0.0.zip': {
    category: 'valid',
    runtimeHint: 'go-1.27',
    expectedStatus: 201,
    expectedCode: 'CREATED',
    description: 'Valid Go 1.27 wazero WASM plugin (audit-webhook@1.0.0) with ABI v1 exports.',
  },
  'valid-php-audit-webhook-1.0.0.zip': {
    category: 'valid',
    runtimeHint: 'php-8.6',
    expectedStatus: 201,
    expectedCode: 'CREATED',
    description: 'Valid PHP 8.6 closure-returning plugin (audit-webhook@1.0.0) safe for FrankenPHP workers.',
  },
  'malicious-zip-slip-dotdot.zip': {
    category: 'zip-slip',
    runtimeHint: 'any',
    expectedStatus: 400,
    expectedCode: 'ZIP_SLIP_DETECTED',
    description: 'Adversarial archive with ../../etc/cron.d/pwn traversal entry.',
  },
  'malicious-zip-slip-abs.zip': {
    category: 'zip-slip',
    runtimeHint: 'any',
    expectedStatus: 400,
    expectedCode: 'ZIP_SLIP_DETECTED',
    description: 'Adversarial archive with absolute POSIX path /tmp/pwned.txt.',
  },
  'malicious-zip-slip-win-drive.zip': {
    category: 'zip-slip',
    runtimeHint: 'any',
    expectedStatus: 400,
    expectedCode: 'ZIP_SLIP_DETECTED',
    description: 'Adversarial archive with Windows drive prefix C:\\Windows\\System32\\pwn.dll.',
  },
  'malicious-zip-symlink.zip': {
    category: 'symlink',
    runtimeHint: 'any',
    expectedStatus: 400,
    expectedCode: 'SYMLINK_REJECTED',
    description: 'Adversarial archive containing a POSIX symbolic link (0120000).',
  },
  'malicious-zip-bomb-uncompressed.zip': {
    category: 'zip-bomb',
    runtimeHint: 'any',
    expectedStatus: 413,
    expectedCode: 'ZIP_BOMB_DETECTED',
    description: 'Adversarial archive expanding to 26 MiB (>25 MiB uncompressed limit).',
  },
  'malicious-zip-bomb-entries.zip': {
    category: 'zip-bomb',
    runtimeHint: 'any',
    expectedStatus: 413,
    expectedCode: 'ARCHIVE_TOO_LARGE',
    description: 'Adversarial archive containing 203 entries (>200 file limit).',
  },
  'invalid-missing-entry.zip': {
    category: 'invalid',
    runtimeHint: 'any',
    expectedStatus: 422,
    expectedCode: 'MISSING_ENTRY',
    description: 'Manifest declares missing.mjs which is absent from the ZIP.',
  },
  'invalid-runtime-mismatch.zip': {
    category: 'invalid',
    runtimeHint: 'any',
    expectedStatus: 422,
    expectedCode: 'RUNTIME_MISMATCH',
    description: 'Manifest targets go-1.27 to verify runtime mismatch rejection on other hosts.',
  },
  'invalid-checksum-mismatch.zip': {
    category: 'invalid',
    runtimeHint: 'any',
    expectedStatus: 422,
    expectedCode: 'CHECKSUM_MISMATCH',
    description: 'Manifest checksumSha256 does not match the entrypoint SHA-256 digest.',
  },
};

export function getVariantMeta(variantId: string): SandboxVariantMeta | null {
  return SANDBOX_VARIANTS.find((v) => v.variantId === variantId) ?? null;
}

export function listContractFixtures(): ContractFixtureMeta[] {
  if (!existsSync(FIXTURES_ZIPS_DIR)) return [];
  const files = readdirSync(FIXTURES_ZIPS_DIR).filter((f) => f.endsWith('.zip')).sort();
  return files.map((filename) => {
    const fullPath = path.resolve(FIXTURES_ZIPS_DIR, filename);
    const meta = FIXTURE_DESCRIPTIONS[filename] ?? {
      category: 'invalid' as const,
      runtimeHint: 'any' as const,
      expectedStatus: 400,
      expectedCode: 'INVALID_ARCHIVE',
      description: 'Contract ZIP fixture.',
    };
    const sizeBytes = existsSync(fullPath) ? readFileSync(fullPath).length : 0;
    return {
      filename,
      sizeBytes,
      ...meta,
    };
  });
}

export function readContractFixtureZip(filename: string): Buffer | null {
  if (!Object.prototype.hasOwnProperty.call(FIXTURE_DESCRIPTIONS, filename)) {
    return null;
  }
  const resolved = path.resolve(FIXTURES_ZIPS_DIR, filename);
  if (!resolved.startsWith(FIXTURES_ZIPS_DIR + path.sep)) {
    return null;
  }
  if (!existsSync(resolved)) {
    return null;
  }
  return readFileSync(resolved);
}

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

// Ephemeral in-memory sandbox server state (survives Next.js dev route reloads)
interface SandboxInstance {
  variantId: 'node' | 'node-fastify' | 'python';
  port: number;
  dataDir: string;
  child: ChildProcess;
  startedAt: string;
}

interface SandboxGlobalState {
  adminToken: string;
  instances: Map<string, SandboxInstance>;
  starting: Map<string, Promise<SandboxInstance>>;
}

const g = globalThis as unknown as { __servantPluginSandboxState?: SandboxGlobalState };
if (!g.__servantPluginSandboxState) {
  g.__servantPluginSandboxState = {
    adminToken: randomBytes(24).toString('hex'),
    instances: new Map(),
    starting: new Map(),
  };
}

function getSandboxState(): SandboxGlobalState {
  if (!g.__servantPluginSandboxState!.starting) {
    g.__servantPluginSandboxState!.starting = new Map();
  }
  return g.__servantPluginSandboxState!;
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (addr && typeof addr === 'object') {
        const port = addr.port;
        srv.close(() => resolve(port));
      } else {
        srv.close(() => reject(new Error('Failed to bind ephemeral loopback port')));
      }
    });
  });
}

async function waitForSandboxHealth(baseUrl: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/health`, { cache: 'no-store' });
      if (res.ok) return;
    } catch {
      // Retry shortly
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('Sandbox server did not pass /health within timeout');
}

export function isHostRunnableVariant(
  variantId: string
): variantId is 'node' | 'node-fastify' | 'python' {
  return variantId === 'node' || variantId === 'node-fastify' || variantId === 'python';
}

const SANDBOX_BASE_DIR = path.resolve(os.tmpdir(), 'servant-studio-plugin-sandbox');
const ALLOWED_SANDBOX_DIR_NAMES = new Set<string>(SANDBOX_VARIANTS.map((v) => v.variantId));

export function getSandboxDataDir(variantId: string): string {
  const safeId = ALLOWED_SANDBOX_DIR_NAMES.has(variantId) ? variantId : '';
  if (!safeId) {
    throw new Error(`Invalid sandbox variant id: ${variantId}`);
  }
  const resolved = path.resolve(SANDBOX_BASE_DIR, safeId);
  if (!resolved.startsWith(SANDBOX_BASE_DIR + path.sep)) {
    throw new Error('Sandbox path escapes base directory');
  }
  return resolved;
}

export async function ensureSandboxRunning(
  variantId: 'node' | 'node-fastify' | 'python'
): Promise<SandboxInstance> {
  const state = getSandboxState();

  const inflight = state.starting.get(variantId);
  if (inflight) {
    return inflight;
  }

  const startPromise = (async (): Promise<SandboxInstance> => {
    const existing = state.instances.get(variantId);

    if (existing && existing.child.exitCode === null && !existing.child.killed) {
      try {
        const check = await fetch(`http://127.0.0.1:${existing.port}/health`, {
          cache: 'no-store',
        });
        if (check.ok) {
          return existing;
        }
      } catch {
        // Respawn below
      }
    }

    if (existing && existing.child.pid) {
      try {
        existing.child.kill('SIGTERM');
      } catch {
        // Ignore cleanup errors
      }
      state.instances.delete(variantId);
    }

    const dataDir = getSandboxDataDir(variantId);
    mkdirSync(path.join(dataDir, 'plugins'), { recursive: true });
    const port = await getFreePort();

    let cmd: string;
    let args: string[];
    if (variantId === 'node') {
      cmd = 'node';
      args = [path.join(process.cwd(), 'templates', 'node', 'server.mjs')];
    } else if (variantId === 'node-fastify') {
      cmd = 'node';
      args = [path.join(process.cwd(), 'templates', 'node-fastify', 'server.mjs')];
    } else {
      cmd = 'python3';
      args = [path.join(process.cwd(), 'templates', 'python', 'server.py')];
    }

    const child = spawn(cmd, args, {
      shell: false,
      stdio: 'ignore',
      env: {
        ...process.env,
        PORT: String(port),
        SERVANT_DATA_DIR: dataDir,
        ADMIN_TOKEN: state.adminToken,
        PYTHONUNBUFFERED: '1',
      },
    });

    child.on('exit', () => {
      const cur = state.instances.get(variantId);
      if (cur && cur.child === child) {
        state.instances.delete(variantId);
      }
    });

    const instance: SandboxInstance = {
      variantId,
      port,
      dataDir,
      child,
      startedAt: new Date().toISOString(),
    };

    try {
      await waitForSandboxHealth(`http://127.0.0.1:${port}`, 5000);
      state.instances.set(variantId, instance);
      return instance;
    } catch (err) {
      try {
        child.kill('SIGTERM');
      } catch {
        // Ignore cleanup
      }
      throw err;
    }
  })();

  state.starting.set(variantId, startPromise);
  try {
    return await startPromise;
  } finally {
    if (state.starting.get(variantId) === startPromise) {
      state.starting.delete(variantId);
    }
  }
}

export async function resetSandbox(variantId: 'node' | 'node-fastify' | 'python'): Promise<void> {
  const state = getSandboxState();
  const inflight = state.starting.get(variantId);
  if (inflight) {
    try {
      await inflight;
    } catch {
      // Ignore startup error prior to reset
    }
  }
  const existing = state.instances.get(variantId);
  if (existing) {
    try {
      existing.child.kill('SIGTERM');
    } catch {
      // Ignore
    }
    state.instances.delete(variantId);
    await new Promise((r) => setTimeout(r, 80));
  }
  const dataDir = getSandboxDataDir(variantId);
  rmSync(dataDir, { recursive: true, force: true });
  mkdirSync(path.join(dataDir, 'plugins'), { recursive: true });
}

export async function callSandboxHttp(params: {
  variantId: 'node' | 'node-fastify' | 'python';
  method: string;
  reqPath: string;
  authMode?: 'valid' | 'missing' | 'invalid';
  contentType?: string;
  body?: Buffer | string;
}): Promise<{ status: number; body: unknown; latencyMs: number }> {
  const instance = await ensureSandboxRunning(params.variantId);
  const state = getSandboxState();
  const headers: Record<string, string> = {};

  if (params.authMode === 'valid') {
    headers.Authorization = `Bearer ${state.adminToken}`;
  } else if (params.authMode === 'invalid') {
    headers.Authorization = 'Bearer invalid-sandbox-token';
  }

  if (params.contentType) {
    headers['Content-Type'] = params.contentType;
  }

  const started = performance.now();
  const res = await fetch(`http://127.0.0.1:${instance.port}${params.reqPath}`, {
    method: params.method,
    headers,
    body: params.body as BodyInit | undefined,
    cache: 'no-store',
  });
  const latencyMs = Number((performance.now() - started).toFixed(2));
  const text = await res.text();
  let parsed: unknown = text;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    // Keep text response
  }
  return { status: res.status, body: parsed, latencyMs };
}

export async function runVariantSmokeSuite(
  variantId: 'node' | 'node-fastify' | 'python'
): Promise<{
  variantId: VariantId;
  allPassed: boolean;
  totalLatencyMs: number;
  steps: SmokeStepResult[];
}> {
  await resetSandbox(variantId);
  await ensureSandboxRunning(variantId);

  const meta = getVariantMeta(variantId)!;
  const validZipName =
    meta.runtimeEnum === 'node-26'
      ? 'valid-node-audit-webhook-1.0.0.zip'
      : 'valid-python-audit-webhook-1.0.0.zip';
  const validZip = readContractFixtureZip(validZipName);
  const zipSlipZip = readContractFixtureZip('malicious-zip-slip-dotdot.zip');
  if (!validZip || !zipSlipZip) {
    throw new Error('Required contract ZIP fixtures are missing on disk');
  }

  const steps: SmokeStepResult[] = [];
  const suiteStart = performance.now();

  const record = (
    step: number,
    name: string,
    method: string,
    reqPath: string,
    expectedStatus: number,
    res: { status: number; body: unknown; latencyMs: number },
    extraCheck = true
  ) => {
    const bodyObj =
      res.body && typeof res.body === 'object' ? (res.body as Record<string, unknown>) : null;
    steps.push({
      step,
      name,
      method,
      path: reqPath,
      expectedStatus,
      actualStatus: res.status,
      passed: res.status === expectedStatus && extraCheck,
      latencyMs: res.latencyMs,
      code: typeof bodyObj?.code === 'string' ? bodyObj.code : undefined,
      body: res.body,
    });
  };

  // 1. Health check
  {
    const res = await callSandboxHttp({
      variantId,
      method: 'GET',
      reqPath: '/health',
      authMode: 'missing',
    });
    record(1, 'Health check', 'GET', '/health', 200, res);
  }

  // 2. Fail-closed auth check (missing Bearer token -> 401)
  {
    const res = await callSandboxHttp({
      variantId,
      method: 'GET',
      reqPath: '/admin/plugins',
      authMode: 'missing',
    });
    const codeOk =
      Boolean(res.body && typeof res.body === 'object' && (res.body as Record<string, unknown>).code === 'UNAUTHORIZED');
    record(2, 'Fail-closed auth guard', 'GET', '/admin/plugins', 401, res, codeOk);
  }

  // 3. Zip Slip rejection check
  {
    const res = await callSandboxHttp({
      variantId,
      method: 'POST',
      reqPath: '/admin/plugins/upload',
      authMode: 'valid',
      contentType: 'application/zip',
      body: zipSlipZip,
    });
    const codeOk =
      Boolean(res.body && typeof res.body === 'object' && (res.body as Record<string, unknown>).code === 'ZIP_SLIP_DETECTED');
    record(3, 'Zip Slip rejection', 'POST', '/admin/plugins/upload', 400, res, codeOk);
  }

  // 4. Upload valid plugin ZIP -> 201 inactive
  {
    const res = await callSandboxHttp({
      variantId,
      method: 'POST',
      reqPath: '/admin/plugins/upload',
      authMode: 'valid',
      contentType: 'application/zip',
      body: validZip,
    });
    record(4, 'Upload valid plugin ZIP', 'POST', '/admin/plugins/upload', 201, res);
  }

  // 5. Invoke while inactive -> 404 PLUGIN_INACTIVE
  {
    const res = await callSandboxHttp({
      variantId,
      method: 'GET',
      reqPath: '/p/audit-webhook/status',
      authMode: 'missing',
    });
    record(5, 'Dispatch blocked while inactive', 'GET', '/p/audit-webhook/status', 404, res);
  }

  // 6. Activate plugin -> 200
  {
    const res = await callSandboxHttp({
      variantId,
      method: 'POST',
      reqPath: '/admin/plugins/audit-webhook/activate',
      authMode: 'valid',
      contentType: 'application/json',
      body: JSON.stringify({ version: '1.0.0' }),
    });
    record(6, 'Activate plugin', 'POST', '/admin/plugins/audit-webhook/activate', 200, res);
  }

  // 7. Invoke GET /p/audit-webhook/status -> 200 (also verify credential stripping)
  {
    const res = await callSandboxHttp({
      variantId,
      method: 'GET',
      reqPath: '/p/audit-webhook/status',
      authMode: 'invalid',
    });
    const ok = Boolean(
      res.body &&
        typeof res.body === 'object' &&
        (res.body as Record<string, unknown>).plugin === 'audit-webhook' &&
        (res.body as Record<string, unknown>).ok === true
    );
    record(7, 'Invoke GET /p/:id/status', 'GET', '/p/audit-webhook/status', 200, res, ok);
  }

  // 8. Invoke POST /p/audit-webhook/ingest -> 200
  {
    const res = await callSandboxHttp({
      variantId,
      method: 'POST',
      reqPath: '/p/audit-webhook/ingest',
      authMode: 'missing',
      contentType: 'application/json',
      body: JSON.stringify({ event: 'studio.smoke.check' }),
    });
    const ok = Boolean(
      res.body &&
        typeof res.body === 'object' &&
        (res.body as Record<string, unknown>).accepted === true &&
        (res.body as Record<string, unknown>).event === 'studio.smoke.check'
    );
    record(8, 'Invoke POST /p/:id/ingest', 'POST', '/p/audit-webhook/ingest', 200, res, ok);
  }

  // 9. Deactivate plugin -> 200, then verify /p/audit-webhook/status -> 404
  {
    const res = await callSandboxHttp({
      variantId,
      method: 'POST',
      reqPath: '/admin/plugins/audit-webhook/deactivate',
      authMode: 'valid',
    });
    record(9, 'Deactivate & unload plugin', 'POST', '/admin/plugins/audit-webhook/deactivate', 200, res);
  }

  {
    const res = await callSandboxHttp({
      variantId,
      method: 'GET',
      reqPath: '/p/audit-webhook/status',
      authMode: 'missing',
    });
    record(10, 'Verify unmounted after deactivate', 'GET', '/p/audit-webhook/status', 404, res);
  }

  // 11. Uninstall plugin -> 200, then verify /p/audit-webhook/status -> 404
  {
    const res = await callSandboxHttp({
      variantId,
      method: 'DELETE',
      reqPath: '/admin/plugins/audit-webhook',
      authMode: 'valid',
    });
    record(11, 'Uninstall plugin from disk', 'DELETE', '/admin/plugins/audit-webhook', 200, res);
  }

  {
    const res = await callSandboxHttp({
      variantId,
      method: 'GET',
      reqPath: '/p/audit-webhook/status',
      authMode: 'missing',
    });
    record(12, 'Verify removed after uninstall', 'GET', '/p/audit-webhook/status', 404, res);
  }

  return {
    variantId,
    allPassed: steps.every((s) => s.passed),
    totalLatencyMs: Number((performance.now() - suiteStart).toFixed(2)),
    steps,
  };
}
