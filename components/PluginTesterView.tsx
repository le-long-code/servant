'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import type { VariantId } from '@/lib/servant-types';
import RegistryAndDispatcherPanel from './plugin-tester/RegistryAndDispatcherPanel';
import ResultsAndReportsSection from './plugin-tester/ResultsAndReportsSection';
import {
  DEFAULT_NODE_PLUGIN_CODE,
  DEFAULT_PYTHON_PLUGIN_CODE,
  normalizePlugins,
  type AuthMode,
  type DispatchMethod,
  type FixtureMeta,
  type LastExchange,
  type RegistryResponse,
  type SmokeReport,
  type UploadTab,
  type VariantMeta,
  type ZipInspectionResult,
} from './plugin-tester/types';
import UploadInspectorPanel from './plugin-tester/UploadInspectorPanel';
import VariantAuthBar from './plugin-tester/VariantAuthBar';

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
  const [dispatchMethod, setDispatchMethod] = useState<DispatchMethod>('GET');
  const [dispatchSubpath, setDispatchSubpath] = useState('/status');
  const [dispatchPayload, setDispatchPayload] = useState('{"event":"manual.test"}');

  // Last response / smoke report / ZIP inspection
  const [lastExchange, setLastExchange] = useState<LastExchange | null>(null);
  const [smokeReport, setSmokeReport] = useState<SmokeReport | null>(null);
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
      <VariantAuthBar
        variants={variants}
        selectedVariant={selectedVariant}
        activeVariantMeta={activeVariantMeta}
        authMode={authMode}
        isHostSupported={isHostSupported}
        busyAction={busyAction}
        copiedCmd={copiedCmd}
        errorMsg={errorMsg}
        onSelectVariant={handleSelectVariant}
        onSetAuthMode={setAuthMode}
        onCopyCommand={handleCopyCommand}
        onRunAction={postSandboxAction}
      />

      {/* Main 2-Column Interactive Workbench */}
      <section className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
        <UploadInspectorPanel
          uploadTab={uploadTab}
          fixtures={fixtures}
          selectedFixture={selectedFixture}
          activeFixtureMeta={activeFixtureMeta}
          localZipFile={localZipFile}
          customId={customId}
          customName={customName}
          customVersion={customVersion}
          customCode={customCode}
          activeVariantMeta={activeVariantMeta}
          isHostSupported={isHostSupported}
          busyAction={busyAction}
          onSetUploadTab={setUploadTab}
          onSetSelectedFixture={setSelectedFixture}
          onSetLocalZipFile={setLocalZipFile}
          onSetCustomId={setCustomId}
          onSetCustomName={setCustomName}
          onSetCustomVersion={setCustomVersion}
          onSetCustomCode={setCustomCode}
          onUploadLocalFile={handleUploadLocalFile}
          onRunAction={postSandboxAction}
        />

        <RegistryAndDispatcherPanel
          loading={loading}
          registry={registry}
          installedPlugins={installedPlugins}
          sandboxDataDir={sandboxDataDir}
          isHostSupported={isHostSupported}
          busyAction={busyAction}
          dispatchPluginId={dispatchPluginId}
          dispatchMethod={dispatchMethod}
          dispatchSubpath={dispatchSubpath}
          dispatchPayload={dispatchPayload}
          onSetDispatchPluginId={setDispatchPluginId}
          onSetDispatchMethod={setDispatchMethod}
          onSetDispatchSubpath={setDispatchSubpath}
          onSetDispatchPayload={setDispatchPayload}
          onRunAction={postSandboxAction}
        />
      </section>

      <ResultsAndReportsSection
        smokeReport={smokeReport}
        lastExchange={lastExchange}
        inspection={inspection}
      />
    </div>
  );
}
