import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { PluginManifest, PluginRuntimeId } from '../plugin-contract';
import type { VariantId } from '../servant-types';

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
