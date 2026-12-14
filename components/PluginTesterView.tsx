'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  Copy,
  FileArchive,
  Play,
  Power,
  PowerOff,
  RefreshCw,
  RotateCcw,
  Send,
  ShieldAlert,
  Trash2,
  Upload,
} from 'lucide-react';
import type { VariantId } from '@/lib/servant-types';

interface VariantMeta {
  variantId: VariantId;
  label: string;
  runtimeEnum: 'node-26' | 'python-3.15' | 'go-1.27' | 'php-8.6';
  hostSupported: boolean;
  hostReason: string;
  dockerCommand: string;
}

interface FixtureMeta {
  filename: string;
  category: 'valid' | 'zip-slip' | 'symlink' | 'zip-bomb' | 'invalid';
  runtimeHint: string;
  expectedStatus: number;
  expectedCode: string;
  sizeBytes: number;
  description: string;
}

interface InstalledPluginItem {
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

interface RegistryResponse {
  schemaVersion?: number;
  revision?: number;
  plugins?: InstalledPluginItem[] | Record<string, InstalledPluginItem>;
}

interface SmokeStepResult {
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

interface ZipInspectionResult {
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

type UploadTab = 'fixtures' | 'file' | 'custom';
type AuthMode = 'valid' | 'missing' | 'invalid';

const DEFAULT_NODE_PLUGIN_CODE = `export async function register() {}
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

const DEFAULT_PYTHON_PLUGIN_CODE = `def handle(req):
    if req.get("path") == "/status":
        return {"status": 200, "body": {"plugin": "custom-agent", "ok": True, "method": req.get("method")}}
    if req.get("path") == "/ingest" and req.get("method") == "POST":
        return {"status": 200, "body": {"accepted": True, "payload": req.get("body")}}
    return {"status": 404, "body": {"error": True, "code": "ROUTE_NOT_FOUND", "message": "Not found"}}

def teardown():
    pass
`;

function normalizePlugins(registry: RegistryResponse | null): InstalledPluginItem[] {
  if (!registry || !registry.plugins) return [];
  if (Array.isArray(registry.plugins)) {
    return registry.plugins;
  }
  return Object.values(registry.plugins);
}

export default function PluginTesterView() {
  const [selectedVariant, setSelectedVariant] = useState<VariantId>('node');
  const [variants, setVariants] = useState<VariantMeta[]>([]);
  const [fixtures, setFixtures] = useState<FixtureMeta[]>([]);
  const [sandboxDataDir, setSandboxDataDir] = useState<string>('');
  const [registry, setRegistry] = useState<RegistryResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [authMode, setAuthMode] = useState<AuthMode>('valid');
  const [uploadTab, setUploadTab] = useState<UploadTab>('fixtures');
  const [selectedFixture, setSelectedFixture] = useState<string>(
    'valid-node-audit-webhook-1.0.0.zip'
  );
  const [localZipFile, setLocalZipFile] = useState<File | null>(null);

  // Custom plugin builder
  const [customId, setCustomId] = useState('custom-agent');
  const [customName, setCustomName] = useState('Custom Agent Plugin');
  const [customVersion, setCustomVersion] = useState('1.0.0');
  const [customCode, setCustomCode] = useState(DEFAULT_NODE_PLUGIN_CODE);

  // /p/:pluginId/* dispatcher state
  const [dispatchPluginId, setDispatchPluginId] = useState('audit-webhook');
  const [dispatchMethod, setDispatchMethod] = useState<'GET' | 'POST' | 'PUT' | 'DELETE'>('GET');
  const [dispatchSubpath, setDispatchSubpath] = useState('/status');
  const [dispatchPayload, setDispatchPayload] = useState('{"event":"manual.test"}');

  // Last response / smoke report / ZIP inspection
  const [lastExchange, setLastExchange] = useState<{
    requestLabel: string;
    status: number;
    latencyMs: number;
    body: unknown;
  } | null>(null);
  const [smokeReport, setSmokeReport] = useState<{
    variantId: VariantId;
    allPassed: boolean;
    totalLatencyMs: number;
    steps: SmokeStepResult[];
  } | null>(null);
  const [inspection, setInspection] = useState<ZipInspectionResult | null>(null);
  const [copiedCmd, setCopiedCmd] = useState(false);

  const fetchSandboxState = useCallback(async (variant: VariantId) => {
    const res = await fetch(`/api/plugins/sandbox?variant=${encodeURIComponent(variant)}`, {
      cache: 'no-store',
    });
    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    return data;
  }, []);

  useEffect(() => {
    let cancelled = false;
    fetchSandboxState(selectedVariant)
      .then((data) => {
        if (cancelled) return;
        setVariants(data.variants ?? []);
        setFixtures(data.fixtures ?? []);
        setSandboxDataDir(data.sandboxDataDir ?? '');
        setRegistry(data.registry ?? null);
        setErrorMsg(null);
      })
      .catch((err) => {
        if (cancelled) return;
        setErrorMsg(err instanceof Error ? err.message : 'Unable to load plugin sandbox.');
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [selectedVariant, fetchSandboxState]);

  const activeVariantMeta = useMemo(
    () => variants.find((v) => v.variantId === selectedVariant) ?? null,
    [variants, selectedVariant]
  );

  const activeFixtureMeta = useMemo(
    () => fixtures.find((f) => f.filename === selectedFixture) ?? null,
    [fixtures, selectedFixture]
  );

  const installedPlugins = useMemo(() => normalizePlugins(registry), [registry]);

  const handleSelectVariant = (variantId: VariantId) => {
    setLoading(true);
    setErrorMsg(null);
    setSelectedVariant(variantId);
    setSmokeReport(null);
    setLastExchange(null);
    setInspection(null);

    const nextMeta = variants.find((v) => v.variantId === variantId);
    if (nextMeta?.runtimeEnum === 'python-3.15') {
      setSelectedFixture('valid-python-audit-webhook-1.0.0.zip');
      setCustomCode(DEFAULT_PYTHON_PLUGIN_CODE);
    } else if (nextMeta?.runtimeEnum === 'go-1.27') {
      setSelectedFixture('valid-go-audit-webhook-1.0.0.zip');
    } else if (nextMeta?.runtimeEnum === 'php-8.6') {
      setSelectedFixture('valid-php-audit-webhook-1.0.0.zip');
    } else {
      setSelectedFixture('valid-node-audit-webhook-1.0.0.zip');
      setCustomCode(DEFAULT_NODE_PLUGIN_CODE);
    }
  };

  const postSandboxAction = async (
    actionKey: string,
    payload: Record<string, unknown>
  ) => {
    setBusyAction(actionKey);
    setErrorMsg(null);
    try {
      const res = await fetch('/api/plugins/sandbox', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          variantId: selectedVariant,
          authMode,
          ...payload,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || `HTTP ${res.status}`);
      }
      if (data.registry) {
        setRegistry(data.registry);
      }
      if (data.inspection) {
        setInspection(data.inspection);
      }
      if (data.response) {
        setLastExchange({
          requestLabel: `${data.request?.method ?? 'HTTP'} ${data.request?.path ?? ''}`,
          status: data.response.status,
          latencyMs: data.response.latencyMs,
          body: data.response.body,
        });
      }
      if (data.smokeReport) {
        setSmokeReport(data.smokeReport);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Sandbox request failed.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleUploadLocalFile = async () => {
    if (!localZipFile) return;
    setBusyAction('upload-file');
    setErrorMsg(null);
    try {
      const formData = new FormData();
      formData.append(
        'action',
        activeVariantMeta?.hostSupported ? 'upload-file' : 'inspect-file'
      );
      formData.append('variantId', selectedVariant);
      formData.append('authMode', authMode);
      formData.append('file', localZipFile);

      const res = await fetch('/api/plugins/sandbox', {
        method: 'POST',
        body: formData,
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || `HTTP ${res.status}`);
      }
      if (data.registry) setRegistry(data.registry);
      if (data.inspection) setInspection(data.inspection);
      if (data.response) {
        setLastExchange({
          requestLabel: `POST /admin/plugins/upload (${localZipFile.name})`,
          status: data.response.status,
          latencyMs: data.response.latencyMs,
          body: data.response.body,
        });
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Upload failed.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleCopyCommand = async (cmd: string) => {
    try {
      await navigator.clipboard.writeText(cmd);
      setCopiedCmd(true);
      setTimeout(() => setCopiedCmd(false), 1800);
    } catch {
      // Ignore clipboard failure
    }
  };

  const isHostSupported = activeVariantMeta?.hostSupported ?? true;

  return (
    <div className="space-y-8">
      {/* Header & Top Actions */}
      <section className="flex flex-wrap items-end justify-between gap-4">
        <div className="space-y-1.5 max-w-3xl">
          <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-slate-900 [text-wrap:balance]">
            Admin Plugin Manager Tester
          </h1>
          <p className="text-sm sm:text-base text-slate-600 leading-relaxed">
            Test ZIP upload validation, <code className="font-mono text-xs bg-slate-100 px-1.5 py-0.5 rounded">ADMIN_TOKEN</code> Bearer auth, lifecycle activation, and <code className="font-mono text-xs bg-slate-100 px-1.5 py-0.5 rounded">/p/:pluginId/*</code> routing against live template servers or inspect contract ZIPs.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 max-w-full">
          <button
            type="button"
            disabled={!isHostSupported || busyAction !== null}
            onClick={() => postSandboxAction('smoke-suite', { action: 'smoke-suite' })}
            className="inline-flex items-center gap-2 rounded-lg bg-blue-600 px-4 py-2 text-xs sm:text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0"
          >
            <Play className="h-3.5 w-3.5" aria-hidden="true" />
            <span>
              {busyAction === 'smoke-suite' ? 'Running Smoke Suite...' : 'Run Full Smoke Suite'}
            </span>
          </button>

          <button
            type="button"
            disabled={!isHostSupported || busyAction !== null}
            onClick={() => postSandboxAction('list', { action: 'list' })}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs sm:text-sm font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap shrink-0"
          >
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Refresh Registry</span>
          </button>

          <button
            type="button"
            disabled={!isHostSupported || busyAction !== null}
            onClick={() => postSandboxAction('reset', { action: 'reset' })}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs sm:text-sm font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap shrink-0"
          >
            <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Reset Sandbox</span>
          </button>
        </div>
      </section>

      {/* Target Variant & Auth Selector Bar */}
      <section className="rounded-xl border border-slate-200 bg-white p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="space-y-1">
            <div className="text-sm font-semibold text-slate-900">
              Target Template Server (All 9 Variants)
            </div>
            <div className="text-xs text-slate-500 font-mono">
              {activeVariantMeta
                ? `${activeVariantMeta.runtimeEnum} · ${activeVariantMeta.hostReason}`
                : 'Loading host capabilities...'}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 min-w-0">
            <span className="text-xs font-medium text-slate-600 whitespace-nowrap">
              Auth Mode:
            </span>
            <div
              role="group"
              aria-label="Bearer token simulation mode"
              className="inline-flex flex-wrap items-center gap-1 p-1 bg-slate-100 rounded-lg max-w-full"
            >
              {(
                [
                  { id: 'valid', label: 'Valid Token' },
                  { id: 'missing', label: 'No Auth (401)' },
                  { id: 'invalid', label: 'Wrong Token (401)' },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setAuthMode(opt.id)}
                  aria-pressed={authMode === opt.id}
                  className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                    authMode === opt.id
                      ? 'bg-white text-slate-900 shadow-sm'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 lg:grid-cols-5 gap-2">
          {variants.map((v) => {
            const active = v.variantId === selectedVariant;
            return (
              <button
                key={v.variantId}
                type="button"
                onClick={() => handleSelectVariant(v.variantId)}
                aria-pressed={active}
                className={`rounded-lg border px-3 py-2.5 text-left transition-colors ${
                  active
                    ? 'border-blue-600 bg-blue-50/70 text-slate-900'
                    : 'border-slate-200 bg-white text-slate-700 hover:border-slate-300'
                }`}
              >
                <div className="text-xs font-semibold truncate">{v.variantId}</div>
                <div className="text-[11px] text-slate-500 mt-0.5 truncate">
                  {v.hostSupported ? 'Live Host Sandbox' : 'Docker Smoke Only'}
                </div>
              </button>
            );
          })}
        </div>

        {!isHostSupported && activeVariantMeta && (
          <div className="rounded-lg border border-amber-200 bg-amber-50/70 px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs">
            <div className="text-amber-900">
              <strong>Docker Runtime Required for Live Execution:</strong>{' '}
              <span className="text-amber-800">
                Inspect ZIP manifests below in-browser, or run the full container lifecycle check locally:
              </span>{' '}
              <code className="font-mono bg-white/80 border border-amber-200 px-1.5 py-0.5 rounded text-amber-950">
                {activeVariantMeta.dockerCommand}
              </code>
            </div>
            <button
              type="button"
              onClick={() => handleCopyCommand(activeVariantMeta.dockerCommand)}
              className="inline-flex items-center gap-1.5 rounded-md border border-amber-300 bg-white px-2.5 py-1 text-xs font-medium text-amber-900 hover:bg-amber-50 whitespace-nowrap shrink-0"
            >
              {copiedCmd ? (
                <Check className="h-3.5 w-3.5 text-emerald-600" aria-hidden="true" />
              ) : (
                <Copy className="h-3.5 w-3.5" aria-hidden="true" />
              )}
              <span>{copiedCmd ? 'Copied' : 'Copy Command'}</span>
            </button>
          </div>
        )}

        {errorMsg && (
          <div
            role="alert"
            className="rounded-lg border border-red-200 bg-red-50 px-4 py-2.5 text-xs text-red-800 flex items-center gap-2"
          >
            <AlertCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span>{errorMsg}</span>
          </div>
        )}
      </section>

      {/* Main 2-Column Interactive Workbench */}
      <section className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
        {/* Left: Upload / Fixture / Custom Plugin Builder */}
        <div className="xl:col-span-5 min-w-0 rounded-xl border border-slate-200 bg-white p-5 space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-slate-900">
              01. Plugin ZIP Upload &amp; Contract Inspector
            </h2>
            <div
              role="tablist"
              aria-label="Upload source"
              className="inline-flex flex-wrap items-center gap-1 p-1 bg-slate-100 rounded-lg max-w-full"
            >
              {(
                [
                  { id: 'fixtures', label: 'Fixtures (13)' },
                  { id: 'file', label: 'Upload .zip' },
                  { id: 'custom', label: 'Custom Code' },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={uploadTab === tab.id}
                  onClick={() => setUploadTab(tab.id)}
                  className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                    uploadTab === tab.id
                      ? 'bg-white text-slate-900 shadow-sm'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>
          </div>

          {uploadTab === 'fixtures' && (
            <div className="space-y-4">
              <div className="space-y-1.5">
                <label
                  htmlFor="fixture-select"
                  className="block text-xs font-semibold text-slate-700"
                >
                  Select Contract ZIP Fixture
                </label>
                <select
                  id="fixture-select"
                  value={selectedFixture}
                  onChange={(e) => setSelectedFixture(e.target.value)}
                  className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-mono text-slate-900 focus:border-blue-600 focus:outline-none"
                >
                  {fixtures.map((f) => (
                    <option key={f.filename} value={f.filename}>
                      {f.filename} ({f.expectedStatus} {f.expectedCode})
                    </option>
                  ))}
                </select>
              </div>

              {activeFixtureMeta && (
                <div className="rounded-lg bg-slate-50 border border-slate-200/80 p-3.5 space-y-1.5 text-xs">
                  <div className="flex flex-wrap items-center gap-2 text-slate-600 font-mono">
                    <span className="font-semibold text-slate-900">
                      {activeFixtureMeta.category}
                    </span>
                    <span aria-hidden="true">·</span>
                    <span>Runtime: {activeFixtureMeta.runtimeHint}</span>
                    <span aria-hidden="true">·</span>
                    <span className="tabular-nums">
                      {(activeFixtureMeta.sizeBytes / 1024).toFixed(1)} KB
                    </span>
                    <span aria-hidden="true">·</span>
                    <span className="tabular-nums">
                      Expect HTTP {activeFixtureMeta.expectedStatus}
                    </span>
                  </div>
                  <p className="text-slate-600 leading-relaxed">
                    {activeFixtureMeta.description}
                  </p>
                </div>
              )}

              <div className="flex flex-wrap items-center gap-2">
                {isHostSupported && (
                  <button
                    type="button"
                    disabled={busyAction !== null}
                    onClick={() =>
                      postSandboxAction('upload-fixture', {
                        action: 'upload-fixture',
                        fixtureName: selectedFixture,
                      })
                    }
                    className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3.5 py-2 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap shrink-0"
                  >
                    <Upload className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>
                      {busyAction === 'upload-fixture'
                        ? 'Uploading...'
                        : 'Upload to /admin/plugins/upload'}
                    </span>
                  </button>
                )}

                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={() =>
                    postSandboxAction('inspect-fixture', {
                      action: 'inspect-fixture',
                      fixtureName: selectedFixture,
                    })
                  }
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap shrink-0"
                >
                  <FileArchive className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Inspect ZIP Contents</span>
                </button>
              </div>
            </div>
          )}

          {uploadTab === 'file' && (
            <div className="space-y-4">
              <div className="space-y-1.5">
                <label
                  htmlFor="local-zip-upload"
                  className="block text-xs font-semibold text-slate-700"
                >
                  Choose Local Plugin Archive (.zip, max 5 MiB)
                </label>
                <input
                  id="local-zip-upload"
                  type="file"
                  accept=".zip,application/zip"
                  onChange={(e) => setLocalZipFile(e.target.files?.[0] ?? null)}
                  className="block w-full text-xs text-slate-600 file:mr-3 file:rounded-md file:border file:border-slate-300 file:bg-white file:px-3 file:py-1.5 file:text-xs file:font-medium file:text-slate-700 hover:file:bg-slate-50"
                />
              </div>

              <button
                type="button"
                disabled={!localZipFile || busyAction !== null}
                onClick={handleUploadLocalFile}
                className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3.5 py-2 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap shrink-0"
              >
                <Upload className="h-3.5 w-3.5" aria-hidden="true" />
                <span>
                  {busyAction === 'upload-file'
                    ? 'Uploading...'
                    : isHostSupported
                    ? 'Upload & Validate ZIP'
                    : 'Inspect Local ZIP'}
                </span>
              </button>
            </div>
          )}

          {uploadTab === 'custom' && (
            <div className="space-y-3.5">
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div className="space-y-1">
                  <label
                    htmlFor="custom-plugin-id"
                    className="block text-xs font-semibold text-slate-700"
                  >
                    Plugin ID
                  </label>
                  <input
                    id="custom-plugin-id"
                    type="text"
                    value={customId}
                    onChange={(e) => setCustomId(e.target.value)}
                    className="w-full rounded-lg border border-slate-300 px-2.5 py-1.5 text-xs font-mono text-slate-900 focus:border-blue-600 focus:outline-none"
                  />
                </div>
                <div className="space-y-1">
                  <label
                    htmlFor="custom-plugin-name"
                    className="block text-xs font-semibold text-slate-700"
                  >
                    Display Name
                  </label>
                  <input
                    id="custom-plugin-name"
                    type="text"
                    value={customName}
                    onChange={(e) => setCustomName(e.target.value)}
                    className="w-full rounded-lg border border-slate-300 px-2.5 py-1.5 text-xs text-slate-900 focus:border-blue-600 focus:outline-none"
                  />
                </div>
                <div className="space-y-1">
                  <label
                    htmlFor="custom-plugin-version"
                    className="block text-xs font-semibold text-slate-700"
                  >
                    SemVer
                  </label>
                  <input
                    id="custom-plugin-version"
                    type="text"
                    value={customVersion}
                    onChange={(e) => setCustomVersion(e.target.value)}
                    className="w-full rounded-lg border border-slate-300 px-2.5 py-1.5 text-xs font-mono text-slate-900 focus:border-blue-600 focus:outline-none"
                  />
                </div>
              </div>

              <div className="space-y-1">
                <label
                  htmlFor="custom-plugin-code"
                  className="block text-xs font-semibold text-slate-700"
                >
                  Entrypoint Code ({activeVariantMeta?.runtimeEnum === 'python-3.15' ? 'main.py' : 'index.mjs'})
                </label>
                <textarea
                  id="custom-plugin-code"
                  rows={7}
                  value={customCode}
                  onChange={(e) => setCustomCode(e.target.value)}
                  spellCheck={false}
                  className="w-full rounded-lg border border-slate-300 bg-slate-900 text-slate-100 p-3 text-xs font-mono leading-relaxed focus:border-blue-600 focus:outline-none"
                />
              </div>

              <button
                type="button"
                disabled={!isHostSupported || busyAction !== null}
                onClick={() =>
                  postSandboxAction('upload-custom', {
                    action: 'upload-custom',
                    id: customId,
                    name: customName,
                    version: customVersion,
                    runtime: activeVariantMeta?.runtimeEnum ?? 'node-26',
                    code: customCode,
                  })
                }
                className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3.5 py-2 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap shrink-0"
              >
                <Upload className="h-3.5 w-3.5" aria-hidden="true" />
                <span>
                  {busyAction === 'upload-custom'
                    ? 'Packing & Uploading...'
                    : 'Pack Signed .zip & Upload'}
                </span>
              </button>
            </div>
          )}
        </div>

        {/* Right: Installed Registry & /p/:pluginId/* Catch-All Dispatcher */}
        <div className="xl:col-span-7 min-w-0 space-y-6">
          {/* Installed Plugins Table */}
          <div className="rounded-xl border border-slate-200 bg-white overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 px-5 py-3 bg-slate-50/70">
              <div className="min-w-0">
                <h2 className="text-sm font-semibold text-slate-900">
                  02. Persistent Registry State (/app/data/registry.json)
                </h2>
                <div className="text-[11px] font-mono text-slate-500 mt-0.5 tabular-nums break-all">
                  Revision #{registry?.revision ?? 0} · {installedPlugins.length} installed ·{' '}
                  {sandboxDataDir || '/tmp/servant-studio-plugin-sandbox'}
                </div>
              </div>
            </div>

            {loading ? (
              <div className="p-5 space-y-2">
                <div className="h-8 rounded bg-slate-100 animate-pulse" />
                <div className="h-8 rounded bg-slate-100 animate-pulse" />
              </div>
            ) : installedPlugins.length === 0 ? (
              <div className="p-6 text-center space-y-2">
                <p className="text-sm font-medium text-slate-700">
                  No plugins installed in this sandbox yet.
                </p>
                <p className="text-xs text-slate-500">
                  Upload a valid fixture ZIP on the left or run the full smoke suite to test upload, activation, dispatch, and cleanup.
                </p>
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-slate-200 text-xs font-semibold text-slate-600">
                      <th className="py-2.5 px-5">Plugin</th>
                      <th className="py-2.5 px-3">Version</th>
                      <th className="py-2.5 px-3">Status</th>
                      <th className="py-2.5 px-3">Routes</th>
                      <th className="py-2.5 px-5 text-right">Lifecycle Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 text-xs">
                    {installedPlugins.map((plugin) => {
                      const ver =
                        plugin.activeVersion ??
                        plugin.version ??
                        plugin.installedVersions?.[0] ??
                        '1.0.0';
                      const isActive = plugin.status === 'active';
                      return (
                        <tr key={plugin.id} className="hover:bg-slate-50/70">
                          <td className="py-2.5 px-5 font-mono font-semibold text-slate-900">
                            {plugin.id}
                          </td>
                          <td className="py-2.5 px-3 font-mono tabular-nums text-slate-700">
                            {ver}
                          </td>
                          <td className="py-2.5 px-3">
                            <span
                              className={`inline-flex items-center gap-1 font-medium ${
                                isActive ? 'text-emerald-700' : 'text-slate-600'
                              }`}
                            >
                              {isActive ? (
                                <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                              ) : (
                                <PowerOff className="h-3.5 w-3.5" aria-hidden="true" />
                              )}
                              <span>{isActive ? 'Active' : 'Inactive'}</span>
                            </span>
                          </td>
                          <td className="py-2.5 px-3 font-mono text-[11px] text-slate-600">
                            {(plugin.routes ?? [])
                              .map((r) => `${r.method} ${r.path}`)
                              .join(', ') || '/status'}
                          </td>
                          <td className="py-2.5 px-5 text-right">
                            <div className="inline-flex items-center justify-end gap-1.5">
                              {isActive ? (
                                <button
                                  type="button"
                                  disabled={busyAction !== null}
                                  onClick={() =>
                                    postSandboxAction(`deactivate-${plugin.id}`, {
                                      action: 'deactivate',
                                      pluginId: plugin.id,
                                    })
                                  }
                                  className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap"
                                >
                                  <PowerOff className="h-3 w-3" aria-hidden="true" />
                                  <span>Deactivate</span>
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  disabled={busyAction !== null}
                                  onClick={() =>
                                    postSandboxAction(`activate-${plugin.id}`, {
                                      action: 'activate',
                                      pluginId: plugin.id,
                                      version: ver,
                                    })
                                  }
                                  className="inline-flex items-center gap-1 rounded-md bg-blue-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-blue-700 whitespace-nowrap"
                                >
                                  <Power className="h-3 w-3" aria-hidden="true" />
                                  <span>Activate</span>
                                </button>
                              )}

                              <button
                                type="button"
                                onClick={() => setDispatchPluginId(plugin.id)}
                                className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap"
                              >
                                Target
                              </button>

                              <button
                                type="button"
                                disabled={busyAction !== null}
                                onClick={() =>
                                  postSandboxAction(`uninstall-${plugin.id}`, {
                                    action: 'uninstall',
                                    pluginId: plugin.id,
                                  })
                                }
                                aria-label={`Uninstall ${plugin.id}`}
                                className="inline-flex items-center gap-1 rounded-md border border-red-200 bg-white px-2 py-1 text-xs font-medium text-red-700 hover:bg-red-50 whitespace-nowrap"
                              >
                                <Trash2 className="h-3 w-3" aria-hidden="true" />
                                <span>Uninstall</span>
                              </button>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {/* /p/:pluginId/* Dispatcher Console */}
          <div className="rounded-xl border border-slate-200 bg-white p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-sm font-semibold text-slate-900">
                03. Catch-All Dispatcher Probe (/p/:pluginId/*)
              </h2>
              <span className="text-xs font-mono text-slate-500">
                /p/{dispatchPluginId || '<id>'}
                {dispatchSubpath}
              </span>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-12 gap-2.5">
              <div className="sm:col-span-2">
                <label htmlFor="dispatch-method" className="sr-only">
                  HTTP Method
                </label>
                <select
                  id="dispatch-method"
                  value={dispatchMethod}
                  onChange={(e) =>
                    setDispatchMethod(e.target.value as 'GET' | 'POST' | 'PUT' | 'DELETE')
                  }
                  className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-2 text-xs font-mono font-semibold text-slate-900 focus:border-blue-600 focus:outline-none"
                >
                  <option value="GET">GET</option>
                  <option value="POST">POST</option>
                  <option value="PUT">PUT</option>
                  <option value="DELETE">DELETE</option>
                </select>
              </div>
              <div className="sm:col-span-4">
                <label htmlFor="dispatch-plugin-id" className="sr-only">
                  Plugin ID
                </label>
                <input
                  id="dispatch-plugin-id"
                  type="text"
                  value={dispatchPluginId}
                  onChange={(e) => setDispatchPluginId(e.target.value)}
                  placeholder="audit-webhook"
                  className="w-full rounded-lg border border-slate-300 px-3 py-2 text-xs font-mono text-slate-900 focus:border-blue-600 focus:outline-none"
                />
              </div>
              <div className="sm:col-span-4">
                <label htmlFor="dispatch-subpath" className="sr-only">
                  Plugin Subpath
                </label>
                <input
                  id="dispatch-subpath"
                  type="text"
                  value={dispatchSubpath}
                  onChange={(e) => setDispatchSubpath(e.target.value)}
                  placeholder="/status"
                  className="w-full rounded-lg border border-slate-300 px-3 py-2 text-xs font-mono text-slate-900 focus:border-blue-600 focus:outline-none"
                />
              </div>
              <div className="sm:col-span-2">
                <button
                  type="button"
                  disabled={!isHostSupported || busyAction !== null}
                  onClick={() =>
                    postSandboxAction('invoke', {
                      action: 'invoke',
                      pluginId: dispatchPluginId,
                      method: dispatchMethod,
                      subpath: dispatchSubpath,
                      payload: dispatchPayload,
                    })
                  }
                  className="w-full inline-flex items-center justify-center gap-1.5 rounded-lg bg-slate-900 px-3 py-2 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap"
                >
                  <Send className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Send</span>
                </button>
              </div>
            </div>

            {dispatchMethod !== 'GET' && (
              <div className="space-y-1">
                <label
                  htmlFor="dispatch-json-body"
                  className="block text-xs font-semibold text-slate-700"
                >
                  JSON Request Body
                </label>
                <textarea
                  id="dispatch-json-body"
                  rows={2}
                  value={dispatchPayload}
                  onChange={(e) => setDispatchPayload(e.target.value)}
                  spellCheck={false}
                  className="w-full rounded-lg border border-slate-300 px-3 py-2 text-xs font-mono text-slate-900 focus:border-blue-600 focus:outline-none"
                />
              </div>
            )}
          </div>
        </div>
      </section>

      {/* Smoke Suite Report, HTTP Trace, and ZIP Contract Inspection */}
      {(smokeReport || lastExchange || inspection) && (
        <section className="space-y-6">
          {smokeReport && (
            <div className="rounded-xl border border-slate-200 bg-white overflow-hidden">
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-5 py-3 bg-slate-50/70">
                <div className="flex items-center gap-2">
                  {smokeReport.allPassed ? (
                    <CheckCircle2 className="h-4 w-4 text-emerald-600" aria-hidden="true" />
                  ) : (
                    <ShieldAlert className="h-4 w-4 text-red-600" aria-hidden="true" />
                  )}
                  <h3 className="text-sm font-semibold text-slate-900">
                    End-to-End Smoke Suite ({smokeReport.variantId})
                  </h3>
                </div>
                <div className="text-xs font-mono tabular-nums text-slate-600">
                  {smokeReport.steps.filter((s) => s.passed).length} / {smokeReport.steps.length} checks passed ·{' '}
                  {smokeReport.totalLatencyMs.toFixed(1)} ms total
                </div>
              </div>

              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-slate-200 text-xs font-semibold text-slate-600">
                      <th className="py-2 px-5">#</th>
                      <th className="py-2 px-3">Check</th>
                      <th className="py-2 px-3">HTTP Request</th>
                      <th className="py-2 px-3 text-right">Expected</th>
                      <th className="py-2 px-3 text-right">Actual</th>
                      <th className="py-2 px-3 text-right">Latency</th>
                      <th className="py-2 px-5 text-right">Outcome</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 text-xs">
                    {smokeReport.steps.map((s) => (
                      <tr key={s.step}>
                        <td className="py-2 px-5 font-mono tabular-nums text-slate-500">
                          {s.step}
                        </td>
                        <td className="py-2 px-3 font-medium text-slate-900">{s.name}</td>
                        <td className="py-2 px-3 font-mono text-slate-700">
                          {s.method} {s.path}
                        </td>
                        <td className="py-2 px-3 text-right font-mono tabular-nums text-slate-600">
                          {s.expectedStatus}
                        </td>
                        <td className="py-2 px-3 text-right font-mono tabular-nums font-semibold text-slate-900">
                          {s.actualStatus}
                        </td>
                        <td className="py-2 px-3 text-right font-mono tabular-nums text-slate-600">
                          {s.latencyMs.toFixed(1)} ms
                        </td>
                        <td className="py-2 px-5 text-right">
                          <span
                            className={`font-semibold ${
                              s.passed ? 'text-emerald-700' : 'text-red-700'
                            }`}
                          >
                            {s.passed ? 'Passed' : 'Failed'}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 items-start">
            {lastExchange && (
              <div className="min-w-0 rounded-xl border border-slate-200 bg-white overflow-hidden">
                <div className="flex items-center justify-between gap-2 border-b border-slate-200 px-4 py-3 bg-slate-50/70">
                  <span className="font-mono text-xs font-semibold text-slate-800 truncate">
                    {lastExchange.requestLabel}
                  </span>
                  <span
                    className={`font-mono text-xs font-semibold tabular-nums whitespace-nowrap ${
                      lastExchange.status >= 200 && lastExchange.status < 300
                        ? 'text-emerald-700'
                        : 'text-amber-700'
                    }`}
                  >
                    HTTP {lastExchange.status} · {lastExchange.latencyMs.toFixed(1)} ms
                  </span>
                </div>
                <pre className="bg-slate-900 text-slate-100 p-4 font-mono text-xs leading-relaxed overflow-x-auto max-h-72">
                  {JSON.stringify(lastExchange.body, null, 2)}
                </pre>
              </div>
            )}

            {inspection && (
              <div className="min-w-0 rounded-xl border border-slate-200 bg-white overflow-hidden">
                <div className="flex items-center justify-between gap-2 border-b border-slate-200 px-4 py-3 bg-slate-50/70">
                  <span className="text-xs font-semibold text-slate-900">
                    ZIP Archive Contract Verification
                  </span>
                  <span className="font-mono text-xs text-slate-600 tabular-nums">
                    {inspection.entryCount} entries ·{' '}
                    {(inspection.totalUncompressedBytes / 1024).toFixed(1)} KB uncompressed
                  </span>
                </div>
                <div className="p-4 space-y-3 text-xs">
                  <div className="grid grid-cols-2 gap-2 font-mono">
                    <div className="text-slate-600">
                      Manifest Valid:{' '}
                      <strong
                        className={
                          inspection.manifestValid ? 'text-emerald-700' : 'text-red-700'
                        }
                      >
                        {inspection.manifestValid ? 'Yes' : 'No'}
                      </strong>
                    </div>
                    <div className="text-slate-600">
                      SHA-256 Match:{' '}
                      <strong
                        className={
                          inspection.checksumMatch ? 'text-emerald-700' : 'text-red-700'
                        }
                      >
                        {inspection.checksumMatch ? 'Verified' : 'Mismatch'}
                      </strong>
                    </div>
                  </div>

                  {inspection.manifestErrors.length > 0 && (
                    <div className="rounded-md border border-red-200 bg-red-50 p-2.5 text-red-800">
                      {inspection.manifestErrors.join('; ')}
                    </div>
                  )}

                  <div className="border-t border-slate-100 pt-2.5 space-y-1 max-h-48 overflow-y-auto font-mono">
                    {inspection.entries.slice(0, 20).map((e, idx) => (
                      <div
                        key={`${e.name}-${idx}`}
                        className="flex items-center justify-between gap-2"
                      >
                        <span className="truncate text-slate-800">{e.name}</span>
                        <span
                          className={`shrink-0 ${
                            e.safe ? 'text-emerald-700' : 'text-red-700 font-semibold'
                          }`}
                        >
                          {e.safe ? 'Safe' : e.safetyCode}
                        </span>
                      </div>
                    ))}
                    {inspection.entries.length > 20 && (
                      <div className="text-slate-500">
                        …and {inspection.entries.length - 20} more entries
                      </div>
                    )}
                  </div>
                </div>
              </div>
            )}
          </div>
        </section>
      )}
    </div>
  );
}
