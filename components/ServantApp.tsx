'use client';

import React, { useEffect, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import SidebarNav, { type NavSection } from './SidebarNav';
import TopBar from './TopBar';
import TemplatesView from './TemplatesView';
import BenchmarkView from './BenchmarkView';
import CoolifyView from './CoolifyView';
import DocsPlanView from './DocsPlanView';
import {
  buildReferenceBenchmark,
  RUNTIME_TEMPLATES,
} from '@/lib/servant-catalog';
import type {
  BenchmarkSample,
  CoolifyConfigOptions,
  RuntimeId,
} from '@/lib/servant-types';

const STORAGE_CODE_KEY = 'servant_custom_code_v1';
const STORAGE_COOLIFY_KEY = 'servant_coolify_opts_v1';

const DEFAULT_COOLIFY_OPTIONS: CoolifyConfigOptions = {
  selectedRuntimes: ['go', 'node', 'python', 'php'],
  useCase: 'multi-runtime-stack',
  port: 3000,
  enableHealthcheck: true,
  enableResourceLimits: true,
  domain: '',
  restartPolicy: 'unless-stopped',
};

export default function ServantApp() {
  const [activeSection, setActiveSection] = useState<NavSection>('templates');
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [selectedRuntime, setSelectedRuntime] = useState<RuntimeId>('node');
  const [customCodeMap, setCustomCodeMap] = useState<
    Partial<Record<RuntimeId, string>>
  >({});
  const [coolifyOptions, setCoolifyOptions] = useState<CoolifyConfigOptions>(
    DEFAULT_COOLIFY_OPTIONS
  );
  const [benchmarks, setBenchmarks] = useState<BenchmarkSample[]>(() =>
    RUNTIME_TEMPLATES.map((t) => buildReferenceBenchmark(t.id))
  );
  const [isBenchmarkRunning, setIsBenchmarkRunning] = useState(false);
  const [benchmarkError, setBenchmarkError] = useState<string | null>(null);
  const [lastRunAt, setLastRunAt] = useState<string | null>(null);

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
          setCoolifyOptions(JSON.parse(savedCoolify));
        }
      } catch {
        // Ignore invalid localStorage data
      }
    });
    return () => {
      active = false;
    };
  }, []);

  const handleUpdateCustomCode = (runtimeId: RuntimeId, code: string) => {
    setCustomCodeMap((prev) => {
      const next = { ...prev, [runtimeId]: code };
      try {
        localStorage.setItem(STORAGE_CODE_KEY, JSON.stringify(next));
      } catch {
        // Ignore quota errors
      }
      return next;
    });
  };

  const handleResetCustomCode = (runtimeId: RuntimeId) => {
    setCustomCodeMap((prev) => {
      const next = { ...prev };
      delete next[runtimeId];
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
        body: JSON.stringify({ runtimes: ['node', 'python', 'go', 'php'] }),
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

  const handleGoToCoolify = (runtimeId: RuntimeId) => {
    handleUpdateCoolify({
      ...coolifyOptions,
      selectedRuntimes: [runtimeId],
      useCase: 'edge-micro',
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
        />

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
                />
              )}

              {activeSection === 'coolify' && (
                <CoolifyView
                  options={coolifyOptions}
                  onChangeOptions={handleUpdateCoolify}
                />
              )}

              {activeSection === 'docs' && <DocsPlanView />}
            </motion.div>
          </AnimatePresence>
        </main>
      </div>
    </div>
  );
}
