'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { onAuthStateChanged, type User } from 'firebase/auth';
import { AnimatePresence, motion } from 'motion/react';
import SidebarNav, { type NavSection } from './SidebarNav';
import TopBar from './TopBar';
import TemplatesView from './TemplatesView';
import BenchmarkView from './BenchmarkView';
import CoolifyView from './CoolifyView';
import PluginTesterView from './PluginTesterView';
import DocsPlanView from './DocsPlanView';
import {
  auth,
  authFetch,
  logOut,
  signInWithGoogle,
} from '@/src/lib/firebase';
import {
  ALL_TEMPLATES,
  buildAllReferenceBenchmarks,
} from '@/lib/servant-catalog';
import type {
  BenchmarkSample,
  CoolifyConfigOptions,
  CoolifyWebhookItem,
  DeploymentLogItem,
  PhpProductionVariant,
  PinnedBaselineItem,
  RuntimeId,
  SavedBenchmarkRun,
  SavedBenchmarkSample,
  TemplateTier,
  VariantId,
} from '@/lib/servant-types';

const STORAGE_CODE_KEY = 'servant_custom_code_v2';
const STORAGE_COOLIFY_KEY = 'servant_coolify_opts_v2';

const DEFAULT_COOLIFY_OPTIONS: CoolifyConfigOptions = {
  selectedRuntimes: ['go', 'node', 'python', 'php'],
  useCase: 'multi-runtime-stack',
  port: 3000,
  enableHealthcheck: true,
  enableResourceLimits: true,
  enablePluginVolume: true,
  domain: '',
  restartPolicy: 'unless-stopped',
  tier: 'stdlib',
  phpProductionVariant: 'php-frankenphp',
};

export default function ServantApp() {
  const [activeSection, setActiveSection] = useState<NavSection>('templates');
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [selectedRuntime, setSelectedRuntime] = useState<RuntimeId>('node');
  const [templateTier, setTemplateTier] = useState<TemplateTier>('stdlib');
  const [phpProdVariant, setPhpProdVariant] =
    useState<PhpProductionVariant>('php-frankenphp');
  const [customCodeMap, setCustomCodeMap] = useState<
    Partial<Record<VariantId, string>>
  >({});
  const [coolifyOptions, setCoolifyOptions] = useState<CoolifyConfigOptions>(
    DEFAULT_COOLIFY_OPTIONS
  );
  const [benchmarks, setBenchmarks] = useState<BenchmarkSample[]>(() =>
    buildAllReferenceBenchmarks()
  );
  const [isBenchmarkRunning, setIsBenchmarkRunning] = useState(false);
  const [benchmarkError, setBenchmarkError] = useState<string | null>(null);
  const [lastRunAt, setLastRunAt] = useState<string | null>(null);

  const [currentUser, setCurrentUser] = useState<User | null>(null);
  const [authLoading, setAuthLoading] = useState(true);
  const [authError, setAuthError] = useState<string | null>(null);

  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [runs, setRuns] = useState<SavedBenchmarkRun[]>([]);
  const [baselines, setBaselines] = useState<PinnedBaselineItem[]>([]);

  const [webhooksLoading, setWebhooksLoading] = useState(false);
  const [webhooksError, setWebhooksError] = useState<string | null>(null);
  const [webhooks, setWebhooks] = useState<CoolifyWebhookItem[]>([]);
  const [deploymentLogs, setDeploymentLogs] = useState<DeploymentLogItem[]>([]);

  useEffect(() => {
    let active = true;
    queueMicrotask(() => {
      if (!active) return;
      try {
        const savedCode = localStorage.getItem(STORAGE_CODE_KEY);
        if (savedCode) {
          setCustomCodeMap(JSON.parse(savedCode));
        }
        const savedCoolify = localStorage.getItem(STORAGE_COOLIFY_KEY);
        if (savedCoolify) {
          setCoolifyOptions({
            ...DEFAULT_COOLIFY_OPTIONS,
            ...JSON.parse(savedCoolify),
          });
        }
      } catch {
        // Ignore invalid localStorage data
      }
    });
    return () => {
      active = false;
    };
  }, []);

  const loadTeamWorkspace = useCallback(async () => {
    setHistoryLoading(true);
    setWebhooksLoading(true);
    setHistoryError(null);
    setWebhooksError(null);

    try {
      const [historyRes, webhooksRes] = await Promise.all([
        authFetch('/api/history'),
        authFetch('/api/coolify/webhooks'),
      ]);

      if (!historyRes.ok) {
        const errBody = (await historyRes.json().catch(() => ({}))) as {
          error?: string;
        };
        setHistoryError(
          errBody.error ?? `Unable to load benchmark history (HTTP ${historyRes.status}).`
        );
      } else {
        const historyData = (await historyRes.json()) as {
          runs: SavedBenchmarkRun[];
          baselines: PinnedBaselineItem[];
        };
        setRuns(historyData.runs ?? []);
        setBaselines(historyData.baselines ?? []);
      }

      if (!webhooksRes.ok) {
        const errBody = (await webhooksRes.json().catch(() => ({}))) as {
          error?: string;
        };
        setWebhooksError(
          errBody.error ?? `Unable to load Coolify webhooks (HTTP ${webhooksRes.status}).`
        );
      } else {
        const webhooksData = (await webhooksRes.json()) as {
          webhooks: CoolifyWebhookItem[];
          logs: DeploymentLogItem[];
        };
        setWebhooks(webhooksData.webhooks ?? []);
        setDeploymentLogs(webhooksData.logs ?? []);
      }
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : 'Unable to load team workspace.';
      setHistoryError(msg);
      setWebhooksError(msg);
    } finally {
      setHistoryLoading(false);
      setWebhooksLoading(false);
    }
  }, []);

  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, (user) => {
      setCurrentUser(user);
      setAuthLoading(false);
      if (user) {
        void loadTeamWorkspace();
      } else {
        setRuns([]);
        setBaselines([]);
        setWebhooks([]);
        setDeploymentLogs([]);
        setHistoryError(null);
        setWebhooksError(null);
      }
    });
    return () => unsubscribe();
  }, [loadTeamWorkspace]);

  const handleSignIn = async () => {
    setAuthError(null);
    try {
      await signInWithGoogle();
    } catch (err: unknown) {
      const code =
        typeof err === 'object' && err !== null && 'code' in err
          ? String((err as { code?: string }).code)
          : '';
      if (code !== 'auth/popup-closed-by-user') {
        setAuthError(
          err instanceof Error ? err.message : 'Unable to sign in with Google.'
        );
      }
    }
  };

  const handleSignOut = async () => {
    setAuthError(null);
    try {
      await logOut();
    } catch (err) {
      setAuthError(
        err instanceof Error ? err.message : 'Unable to sign out cleanly.'
      );
    }
  };

  const handleUpdateCustomCode = (variantId: VariantId, code: string) => {
    setCustomCodeMap((prev) => {
      const next = { ...prev, [variantId]: code };
      try {
        localStorage.setItem(STORAGE_CODE_KEY, JSON.stringify(next));
      } catch {
        // Ignore quota errors
      }
      return next;
    });
  };

  const handleResetCustomCode = (variantId: VariantId) => {
    setCustomCodeMap((prev) => {
      const next = { ...prev };
      delete next[variantId];
      try {
        localStorage.setItem(STORAGE_CODE_KEY, JSON.stringify(next));
      } catch {
        // Ignore quota errors
      }
      return next;
    });
  };

  const handleUpdateCoolify = (next: CoolifyConfigOptions) => {
    setCoolifyOptions(next);
    try {
      localStorage.setItem(STORAGE_COOLIFY_KEY, JSON.stringify(next));
    } catch {
      // Ignore quota errors
    }
  };

  const handleRunBenchmark = async () => {
    setActiveSection('benchmark');
    setIsBenchmarkRunning(true);
    setBenchmarkError(null);
    try {
      const res = await fetch('/api/benchmark', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          variants: ALL_TEMPLATES.map((t) => t.variantId),
        }),
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const data = (await res.json()) as {
        samples: BenchmarkSample[];
        executedAt: string;
      };
      if (Array.isArray(data.samples)) {
        setBenchmarks(data.samples);
        setLastRunAt(data.executedAt);
      }
    } catch (err) {
      setBenchmarkError(
        err instanceof Error ? err.message : 'Unable to execute benchmark probe'
      );
    } finally {
      setIsBenchmarkRunning(false);
    }
  };

  const handleSaveRun = async (
    label: string,
    tierScope: 'all' | 'stdlib' | 'production',
    samplesToSave: BenchmarkSample[]
  ) => {
    const res = await authFetch('/api/history', {
      method: 'POST',
      body: JSON.stringify({
        label,
        tierScope,
        samples: samplesToSave,
      }),
    });
    const data = (await res.json().catch(() => ({}))) as {
      run?: SavedBenchmarkRun;
      error?: string;
    };
    if (!res.ok || !data.run) {
      throw new Error(data.error ?? `Failed to save run (HTTP ${res.status}).`);
    }
    setRuns((prev) => [data.run!, ...prev]);
  };

  const handlePinBaselines = async (samplesToPin: BenchmarkSample[]) => {
    const res = await authFetch('/api/baselines', {
      method: 'POST',
      body: JSON.stringify({
        baselines: samplesToPin.map((s) => ({
          variantId: s.variantId,
          p50Ms: s.p50Ms,
          memoryRssMb: s.memoryRssMb,
          codeBytes: s.codeBytes,
        })),
      }),
    });
    const data = (await res.json().catch(() => ({}))) as {
      baselines?: PinnedBaselineItem[];
      error?: string;
    };
    if (!res.ok || !data.baselines) {
      throw new Error(data.error ?? `Failed to pin baselines (HTTP ${res.status}).`);
    }
    setBaselines(data.baselines);
  };

  const handlePinSavedSample = async (sample: SavedBenchmarkSample) => {
    const res = await authFetch('/api/baselines', {
      method: 'POST',
      body: JSON.stringify({
        variantId: sample.variantId,
        sampleId: sample.id,
        p50Ms: sample.p50Ms,
        memoryRssMb: sample.memoryRssMb,
        codeBytes: sample.codeBytes,
      }),
    });
    const data = (await res.json().catch(() => ({}))) as {
      baselines?: PinnedBaselineItem[];
      error?: string;
    };
    if (!res.ok || !data.baselines) {
      throw new Error(data.error ?? `Failed to pin baseline (HTTP ${res.status}).`);
    }
    setBaselines(data.baselines);
  };

  const handleCreateWebhook = async (payload: {
    name: string;
    targetUrl: string;
    environmentLabel: string;
    authHeaderToken: string;
  }) => {
    const res = await authFetch('/api/coolify/webhooks', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    const data = (await res.json().catch(() => ({}))) as {
      webhook?: CoolifyWebhookItem;
      error?: string;
    };
    if (!res.ok || !data.webhook) {
      throw new Error(data.error ?? `Failed to save webhook (HTTP ${res.status}).`);
    }
    setWebhooks((prev) => [data.webhook!, ...prev]);
  };

  const handleDeleteWebhook = async (webhookId: number) => {
    setWebhooksError(null);
    const res = await authFetch(`/api/coolify/webhooks?id=${webhookId}`, {
      method: 'DELETE',
    });
    if (!res.ok) {
      const errBody = (await res.json().catch(() => ({}))) as { error?: string };
      setWebhooksError(
        errBody.error ?? `Failed to delete webhook (HTTP ${res.status}).`
      );
      return;
    }
    setWebhooks((prev) => prev.filter((w) => w.id !== webhookId));
  };

  const handleTriggerDeploy = async (webhookId: number) => {
    setWebhooksError(null);
    const res = await authFetch('/api/coolify/deploy', {
      method: 'POST',
      body: JSON.stringify({
        webhookId,
        runId: runs[0]?.id ?? null,
      }),
    });
    const data = (await res.json().catch(() => ({}))) as {
      log?: DeploymentLogItem;
      error?: string;
    };
    if (!res.ok || !data.log) {
      setWebhooksError(
        data.error ?? `Failed to trigger deployment (HTTP ${res.status}).`
      );
      return;
    }
    setDeploymentLogs((prev) => [data.log!, ...prev]);
  };

  const handleGoToCoolify = (
    runtimeId: RuntimeId,
    tier: TemplateTier,
    phpVariant: PhpProductionVariant
  ) => {
    handleUpdateCoolify({
      ...coolifyOptions,
      selectedRuntimes: [runtimeId],
      useCase: 'edge-micro',
      tier,
      phpProductionVariant: phpVariant,
    });
    setActiveSection('coolify');
  };

  return (
    <div className="min-h-screen flex bg-slate-50 text-slate-900">
      <SidebarNav
        activeSection={activeSection}
        onSelectSection={setActiveSection}
        mobileOpen={mobileNavOpen}
        onCloseMobile={() => setMobileNavOpen(false)}
      />

      <div className="flex-1 min-w-0 flex flex-col">
        <TopBar
          activeSection={activeSection}
          isBenchmarkRunning={isBenchmarkRunning}
          onRunBenchmark={handleRunBenchmark}
          onOpenMobileNav={() => setMobileNavOpen(true)}
          userEmail={currentUser?.email ?? null}
          authLoading={authLoading}
          onSignIn={handleSignIn}
          onSignOut={handleSignOut}
        />

        {authError && (
          <div
            role="alert"
            className="mx-4 sm:mx-8 mt-4 rounded-lg border border-red-200 bg-red-50 px-4 py-2.5 text-xs text-red-800 flex items-center justify-between gap-3"
          >
            <span>Sign-in notice: {authError}</span>
            <button
              type="button"
              onClick={() => setAuthError(null)}
              className="font-medium underline shrink-0"
            >
              Dismiss
            </button>
          </div>
        )}

        <main className="flex-1 px-4 sm:px-8 py-8 max-w-[1280px] w-full mx-auto">
          <AnimatePresence mode="wait">
            <motion.div
              key={activeSection}
              initial={{ opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -4 }}
              transition={{ duration: 0.16, ease: [0.16, 1, 0.3, 1] }}
            >
              {activeSection === 'templates' && (
                <TemplatesView
                  selectedRuntime={selectedRuntime}
                  onSelectRuntime={setSelectedRuntime}
                  templateTier={templateTier}
                  onSelectTier={setTemplateTier}
                  phpProdVariant={phpProdVariant}
                  onSelectPhpProdVariant={setPhpProdVariant}
                  customCodeMap={customCodeMap}
                  onUpdateCustomCode={handleUpdateCustomCode}
                  onResetCustomCode={handleResetCustomCode}
                  onGoToCoolify={handleGoToCoolify}
                />
              )}

              {activeSection === 'benchmark' && (
                <BenchmarkView
                  samples={benchmarks}
                  isRunning={isBenchmarkRunning}
                  error={benchmarkError}
                  lastRunAt={lastRunAt}
                  onRunBenchmark={handleRunBenchmark}
                  isAuthenticated={Boolean(currentUser)}
                  authLoading={authLoading}
                  historyLoading={historyLoading}
                  historyError={historyError}
                  runs={runs}
                  baselines={baselines}
                  onSignIn={handleSignIn}
                  onSaveRun={handleSaveRun}
                  onPinBaseline={handlePinBaselines}
                  onPinSavedSample={handlePinSavedSample}
                />
              )}

              {activeSection === 'coolify' && (
                <CoolifyView
                  options={coolifyOptions}
                  onChangeOptions={handleUpdateCoolify}
                  isAuthenticated={Boolean(currentUser)}
                  authLoading={authLoading}
                  webhooksLoading={webhooksLoading}
                  webhooksError={webhooksError}
                  webhooks={webhooks}
                  deploymentLogs={deploymentLogs}
                  onSignIn={handleSignIn}
                  onCreateWebhook={handleCreateWebhook}
                  onDeleteWebhook={handleDeleteWebhook}
                  onTriggerDeploy={handleTriggerDeploy}
                />
              )}

              {activeSection === 'plugins' && <PluginTesterView />}

              {activeSection === 'docs' && (
                <DocsPlanView
                  onOpenPluginTester={() => setActiveSection('plugins')}
                  onNavigateSection={setActiveSection}
                />
              )}
            </motion.div>
          </AnimatePresence>
        </main>
      </div>
    </div>
  );
}
