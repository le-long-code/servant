import type { VariantId } from '@/lib/servant-types';

export interface VariantMeta {
  variantId: VariantId;
  label: string;
  runtimeEnum: 'node-26' | 'python-3.15' | 'go-1.27' | 'php-8.6';
  hostSupported: boolean;
  hostReason: string;
  dockerCommand: string;
}

export interface FixtureMeta {
  filename: string;
  category: 'valid' | 'zip-slip' | 'symlink' | 'zip-bomb' | 'invalid';
  runtimeHint: string;
  expectedStatus: number;
  expectedCode: string;
  sizeBytes: number;
  description: string;
}

export interface InstalledPluginItem {
  id: string;
  name?: string;
  version?: string;
  activeVersion?: string | null;
  status: 'active' | 'inactive';
  runtime?: string;
  routes?: { method: string; path: string }[];
  installedVersions?: string[];
  activatedAt?: string | null;
}

export interface RegistryResponse {
  schemaVersion?: number;
  revision?: number;
  plugins?: InstalledPluginItem[] | Record<string, InstalledPluginItem>;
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
  manifest?: {
    id: string;
    name: string;
    version: string;
    runtime: string;
    entry: string;
    checksumSha256: string;
  };
  entryFilePresent: boolean;
  checksumMatch: boolean;
  computedSha256?: string;
  summaryError?: string;
}

export interface LastExchange {
  requestLabel: string;
  status: number;
  latencyMs: number;
  body: unknown;
}

export interface SmokeReport {
  variantId: VariantId;
  allPassed: boolean;
  totalLatencyMs: number;
  steps: SmokeStepResult[];
}

export type UploadTab = 'fixtures' | 'file' | 'custom';
export type AuthMode = 'valid' | 'missing' | 'invalid';
export type DispatchMethod = 'GET' | 'POST' | 'PUT' | 'DELETE';

export const DEFAULT_NODE_PLUGIN_CODE = `export async function register() {}
export async function teardown() {}
export async function handle(req) {
  if (req.path === '/status') {
    return { status: 200, body: { plugin: 'custom-agent', ok: true, method: req.method } };
  }
  if (req.path === '/ingest' && req.method === 'POST') {
    return { status: 200, body: { accepted: true, payload: req.body || null } };
  }
  return { status: 404, body: { error: true, code: 'ROUTE_NOT_FOUND', message: 'Not found' } };
}
`;

export const DEFAULT_PYTHON_PLUGIN_CODE = `def handle(req):
    if req.get("path") == "/status":
        return {"status": 200, "body": {"plugin": "custom-agent", "ok": True, "method": req.get("method")}}
    if req.get("path") == "/ingest" and req.get("method") == "POST":
        return {"status": 200, "body": {"accepted": True, "payload": req.get("body")}}
    return {"status": 404, "body": {"error": True, "code": "ROUTE_NOT_FOUND", "message": "Not found"}}

def teardown():
    pass
`;

export function normalizePlugins(registry: RegistryResponse | null): InstalledPluginItem[] {
  if (!registry || !registry.plugins) return [];
  if (Array.isArray(registry.plugins)) {
    return registry.plugins;
  }
  return Object.values(registry.plugins);
}
