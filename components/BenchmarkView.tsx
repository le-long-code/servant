'use client';

import React, { useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  BookmarkCheck,
  Check,
  CheckCircle2,
  Copy,
  FileText,
  Play,
  Save,
  Server,
} from 'lucide-react';
import { LANGUAGE_PLUGIN_SPECS } from '@/lib/plugin-ecosystem';
import { getVariantTemplate, rankBenchmarks } from '@/lib/servant-catalog';
import {
  evaluateRunRegressions,
  formatPrMarkdownReport,
  type EvaluatedBenchmarkSample,
  type PinnedBaselineRecord,
} from '@/lib/servant-regression';
import type {
  BenchmarkMetricKey,
  BenchmarkSample,
  PinnedBaselineItem,
  SavedBenchmarkRun,
  SavedBenchmarkSample,
  TemplateTier,
  VariantId,
} from '@/lib/servant-types';
import BenchmarkHistorySection from './BenchmarkHistorySection';
import PrMarkdownModal from './PrMarkdownModal';

interface BenchmarkViewProps {
  samples: BenchmarkSample[];
  isRunning: boolean;
  error: string | null;
  lastRunAt: string | null;
  onRunBenchmark: () => void;
  isAuthenticated: boolean;
  authLoading: boolean;
  historyLoading: boolean;
  historyError: string | null;
  runs: SavedBenchmarkRun[];
  baselines: PinnedBaselineItem[];
  onSignIn: () => void;
  onSaveRun: (
    label: string,
    tierScope: 'all' | 'stdlib' | 'production',
    samplesToSave: BenchmarkSample[]
  ) => Promise<void>;
  onPinBaseline: (samplesToPin: BenchmarkSample[]) => Promise<void>;
  onPinSavedSample: (sample: SavedBenchmarkSample) => Promise<void>;
}

type BenchmarkFilter = 'all' | TemplateTier;

const SORT_OPTIONS: { key: BenchmarkMetricKey; label: string }[] = [
  { key: 'memory', label: 'Memory (RSS)' },
  { key: 'latency', label: 'Latency (p50)' },
  { key: 'code', label: 'Code Size (Bytes)' },
  { key: 'image', label: 'Image Size (MB)' },
];

const TIER_FILTERS: { key: BenchmarkFilter; label: string }[] = [
  { key: 'all', label: 'Compare All (9)' },
  { key: 'stdlib', label: 'Stdlib (4)' },
  { key: 'production', label: 'Production (5)' },
];

function formatDeltaCompact(pct: number | null): string {
  if (pct === null) return '';
  const sign = pct > 0 ? '+' : '';
  return `${sign}${pct.toFixed(1)}%`;
}

export default function BenchmarkView({
  samples,
  isRunning,
  error,
  lastRunAt,
  onRunBenchmark,
  isAuthenticated,
  authLoading,
  historyLoading,
  historyError,
  runs,
  baselines,
  onSignIn,
  onSaveRun,
  onPinBaseline,
  onPinSavedSample,
}: BenchmarkViewProps) {
  const [sortMetric, setSortMetric] = useState<BenchmarkMetricKey>('memory');
  const [tierFilter, setTierFilter] = useState<BenchmarkFilter>('all');
  const [copiedScript, setCopiedScript] = useState(false);

  const [runLabel, setRunLabel] = useState('');
  const [savingRun, setSavingRun] = useState(false);
  const [pinningAll, setPinningAll] = useState(false);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const [markdownPreview, setMarkdownPreview] = useState<{
    title: string;
    markdown: string;
    filename: string;
  } | null>(null);

  const baselineMap = useMemo(() => {
    const map: Partial<Record<VariantId, PinnedBaselineRecord>> = {};
    for (const b of baselines) {
      map[b.variantId] = {
        variantId: b.variantId,
        p50Ms: b.p50Ms,
        memoryRssMb: b.memoryRssMb,
        codeBytes: b.codeBytes,
        pinnedAt: b.pinnedAt,
      };
    }
    return map;
  }, [baselines]);

  const filteredSamples = useMemo(() => {
    if (tierFilter === 'all') return samples;
    return samples.filter((s) => s.tier === tierFilter);
  }, [samples, tierFilter]);

  const ranked = useMemo(
    () => rankBenchmarks(filteredSamples, sortMetric),
    [filteredSamples, sortMetric]
  );

  const evaluatedByVariant = useMemo(() => {
    const { evaluatedSamples } = evaluateRunRegressions(
      filteredSamples,
      baselineMap
    );
    const map = new Map<VariantId, EvaluatedBenchmarkSample>();
    for (const item of evaluatedSamples) {
      map.set(item.variantId, item);
    }
    return map;
  }, [filteredSamples, baselineMap]);

  const maxValues = useMemo(() => {
    const source = filteredSamples.length > 0 ? filteredSamples : samples;
    return {
      memory: Math.max(...source.map((s) => s.memoryRssMb), 1),
      latency: Math.max(...source.map((s) => s.p50Ms), 0.1),
      code: Math.max(...source.map((s) => s.codeBytes), 1),
      image: Math.max(...source.map((s) => s.imageSizeMb), 1),
    };
  }, [filteredSamples, samples]);

  const liveSamples = useMemo(
    () => samples.filter((s) => s.mode === 'live'),
    [samples]
  );

  const handleCopyScript = async () => {
    try {
      await navigator.clipboard.writeText(
        'VARIANT=all REQUESTS=200 ./scripts/benchmark.sh'
      );
      setCopiedScript(true);
      setTimeout(() => setCopiedScript(false), 1800);
    } catch {
      // Ignore clipboard failure
    }
  };

  const handleSaveRunSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setActionError(null);
    setActionNotice(null);

    if (!isAuthenticated) {
      onSignIn();
      return;
    }

    const trimmed = runLabel.trim();
    if (!trimmed) {
      setActionError('Enter a run label (e.g. coolify-prod-v1.2) before saving.');
      return;
    }

    setSavingRun(true);
    try {
      await onSaveRun(trimmed, tierFilter, filteredSamples);
      setRunLabel('');
      setActionNotice(`Saved benchmark run "${trimmed}" to team history.`);
    } catch (err) {
      setActionError(
        err instanceof Error ? err.message : 'Unable to save benchmark run.'
      );
    } finally {
      setSavingRun(false);
    }
  };

  const handlePinCurrentMatrix = async () => {
    setActionError(null);
    setActionNotice(null);

    if (!isAuthenticated) {
      onSignIn();
      return;
    }

    setPinningAll(true);
    try {
      await onPinBaseline(filteredSamples);
      setActionNotice(
        `Pinned ${filteredSamples.length} variant baseline(s) for >10% regression tracking.`
      );
    } catch (err) {
      setActionError(
        err instanceof Error ? err.message : 'Unable to pin baselines.'
      );
    } finally {
      setPinningAll(false);
    }
  };

  const handleOpenCurrentMarkdown = () => {
    const { evaluatedSamples } = evaluateRunRegressions(
      filteredSamples,
      baselineMap
    );
    const label =
      runLabel.trim() ||
      (lastRunAt ? `live-probe-${lastRunAt.slice(0, 10)}` : 'servant-matrix');
    const markdown = formatPrMarkdownReport({
      runLabel: label,
      evaluatedSamples,
      createdAt: lastRunAt ?? new Date().toISOString(),
    });
    setMarkdownPreview({
      title: `GitHub PR Benchmark Report — ${label}`,
      markdown,
      filename: `servant-benchmark-${label.replace(/[^a-z0-9-_]+/gi, '-').toLowerCase()}.md`,
    });
  };

  const handleExportSavedRunMarkdown = (run: SavedBenchmarkRun) => {
    const evaluatedSamples: EvaluatedBenchmarkSample[] = run.samples.map((s) => {
      const tmpl = getVariantTemplate(s.variantId);
      const baseline = baselineMap[s.variantId];
      return {
        runtimeId: s.runtimeId,
        variantId: s.variantId,
        tier: s.tier,
        frameworkName: s.frameworkName,
        containerCount: tmpl.containerCount,
        runtimeName: tmpl.name,
        version: tmpl.version,
        mode: s.mode,
        coldStartMs: s.coldStartMs,
        p50Ms: s.p50Ms,
        p95Ms: s.p95Ms,
        avgMs: s.p50Ms,
        requestsPerSec: s.requestsPerSec,
        memoryRssMb: s.memoryRssMb,
        imageSizeMb: s.imageSizeMb,
        codeLines: s.codeLines,
        codeBytes: s.codeBytes,
        samplePayload: '',
        measuredAt: run.createdAt,
        regressionStatus: s.regressionStatus,
        p50DeltaPct: s.p50DeltaPct,
        rssDeltaPct: s.rssDeltaPct,
        codeDeltaBytes: baseline ? s.codeBytes - baseline.codeBytes : null,
        baselineP50Ms: baseline ? baseline.p50Ms : null,
        baselineMemoryRssMb: baseline ? baseline.memoryRssMb : null,
      };
    });

    const markdown = formatPrMarkdownReport({
      runLabel: run.label,
      evaluatedSamples,
      createdAt: run.createdAt,
    });
    setMarkdownPreview({
      title: `GitHub PR Benchmark Report — ${run.label}`,
      markdown,
      filename: `servant-benchmark-${run.label.replace(/[^a-z0-9-_]+/gi, '-').toLowerCase()}.md`,
    });
  };

  return (
    <div className="space-y-8">
      <section className="flex flex-col gap-4 md:flex-row md:items-end md:justify-between">
        <div className="space-y-1.5 max-w-2xl">
          <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-slate-900 [text-wrap:balance]">
            Container &amp; Runtime Benchmark Lab
          </h1>
          <p className="text-sm sm:text-base text-slate-600 leading-relaxed">
            Compare V1 minimal stdlib servers against production frameworks (Fastify, FastAPI + Uvicorn, Fiber, FrankenPHP, and PHP-FPM + Nginx), save team baselines, and export PR Markdown reports.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 self-start md:self-auto shrink-0">
          <button
            type="button"
            onClick={handleOpenCurrentMarkdown}
            className="inline-flex items-center gap-2 rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-blue-600"
          >
            <FileText className="h-4 w-4" aria-hidden="true" />
            <span>Export PR Markdown</span>
          </button>

          <button
            type="button"
            onClick={onRunBenchmark}
            disabled={isRunning}
            className="inline-flex items-center gap-2 rounded-lg bg-slate-900 px-4 py-2 text-sm font-medium text-white hover:bg-slate-800 disabled:opacity-60 transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-blue-600"
          >
            <Play className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{isRunning ? 'Running Probes...' : 'Run Live Host Probe'}</span>
          </button>
        </div>
      </section>

      {error && (
        <div
          role="alert"
          className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800"
        >
          Benchmark error: {error}
        </div>
      )}

      <section className="rounded-xl border border-slate-200 bg-white overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-200 px-5 py-4">
          <div>
            <h2 className="text-base font-semibold text-slate-900">
              Comparative Matrix
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              {lastRunAt
                ? `Last host probe completed at ${new Date(lastRunAt).toLocaleTimeString()}`
                : 'Showing calibrated Docker baselines across all 9 variants · Click Run Live Host Probe to test Node.js & Python3'}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div
              role="group"
              aria-label="Filter Stdlib vs Production benchmarks"
              className="flex items-center gap-1 p-1 bg-slate-100 rounded-lg"
            >
              {TIER_FILTERS.map((tf) => (
                <button
                  key={tf.key}
                  type="button"
                  onClick={() => setTierFilter(tf.key)}
                  aria-pressed={tierFilter === tf.key}
                  className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                    tierFilter === tf.key
                      ? 'bg-white text-slate-900 shadow-sm'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {tf.label}
                </button>
              ))}
            </div>

            <div
              role="group"
              aria-label="Sort benchmark matrix"
              className="flex flex-wrap items-center gap-1 p-1 bg-slate-100 rounded-lg"
            >
              {SORT_OPTIONS.map((opt) => (
                <button
                  key={opt.key}
                  type="button"
                  onClick={() => setSortMetric(opt.key)}
                  className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                    sortMetric === opt.key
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

        <form
          onSubmit={handleSaveRunSubmit}
          className="border-b border-slate-200 bg-slate-50/70 px-5 py-3 flex flex-wrap items-center justify-between gap-3"
        >
          <div className="flex flex-wrap items-center gap-2.5 flex-1 min-w-[240px]">
            <label htmlFor="benchmark-run-label" className="sr-only">
              Benchmark run label
            </label>
            <input
              id="benchmark-run-label"
              type="text"
              placeholder="Run label (e.g. coolify-prod-v1.2 or pr-42)"
              value={runLabel}
              onChange={(e) => setRunLabel(e.target.value)}
              className="w-full sm:w-80 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs sm:text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none"
            />
            <button
              type="submit"
              disabled={savingRun}
              className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-3.5 py-1.5 text-xs sm:text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-60 transition-colors whitespace-nowrap shrink-0"
            >
              <Save className="h-3.5 w-3.5" aria-hidden="true" />
              <span>
                {savingRun
                  ? 'Saving...'
                  : isAuthenticated
                  ? 'Save Run'
                  : 'Sign in & Save Run'}
              </span>
            </button>
          </div>

          <button
            type="button"
            onClick={handlePinCurrentMatrix}
            disabled={pinningAll}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-60 transition-colors whitespace-nowrap shrink-0"
          >
            <BookmarkCheck className="h-3.5 w-3.5 text-blue-600" aria-hidden="true" />
            <span>
              {pinningAll
                ? 'Pinning Baselines...'
                : 'Pin Current as Regression Baseline'}
            </span>
          </button>
        </form>

        {(actionError || actionNotice) && (
          <div
            role={actionError ? 'alert' : 'status'}
            className={`px-5 py-2.5 text-xs border-b border-slate-200 ${
              actionError
                ? 'bg-red-50 text-red-800'
                : 'bg-emerald-50 text-emerald-800'
            }`}
          >
            {actionError ?? actionNotice}
          </div>
        )}

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-semibold text-slate-600">
                <th className="py-3 px-5">Runtime &amp; Variant</th>
                <th className="py-3 px-4">Source</th>
                <th className="py-3 px-4 text-right">Code (LOC / B)</th>
                <th className="py-3 px-4 text-right">Cold Start</th>
                <th className="py-3 px-4 text-right">p50 Latency</th>
                <th className="py-3 px-4 text-right">Req / sec</th>
                <th className="py-3 px-4 text-right">RSS Memory</th>
                <th className="py-3 px-4 text-right">Docker Image</th>
                <th className="py-3 px-5">vs. Baseline</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-sm">
              {isRunning
                ? filteredSamples.map((s) => (
                    <tr key={s.variantId} className="h-11 animate-pulse">
                      <td className="py-2.5 px-5">
                        <div className="h-4 w-36 rounded bg-slate-200" />
                      </td>
                      <td className="py-2.5 px-4">
                        <div className="h-4 w-24 rounded bg-slate-200" />
                      </td>
                      <td className="py-2.5 px-4">
                        <div className="h-4 w-16 ml-auto rounded bg-slate-200" />
                      </td>
                      <td className="py-2.5 px-4">
                        <div className="h-4 w-12 ml-auto rounded bg-slate-200" />
                      </td>
                      <td className="py-2.5 px-4">
                        <div className="h-4 w-12 ml-auto rounded bg-slate-200" />
                      </td>
                      <td className="py-2.5 px-4">
                        <div className="h-4 w-14 ml-auto rounded bg-slate-200" />
                      </td>
                      <td className="py-2.5 px-4">
                        <div className="h-4 w-14 ml-auto rounded bg-slate-200" />
                      </td>
                      <td className="py-2.5 px-4">
                        <div className="h-4 w-14 ml-auto rounded bg-slate-200" />
                      </td>
                      <td className="py-2.5 px-5">
                        <div className="h-4 w-20 rounded bg-slate-200" />
                      </td>
                    </tr>
                  ))
                : ranked.map((row) => {
                    const evalSample = evaluatedByVariant.get(row.variantId);
                    return (
                      <tr
                        key={row.variantId}
                        className="h-12 hover:bg-slate-50/80 transition-colors"
                      >
                        <td className="py-2.5 px-5 whitespace-nowrap">
                          <div className="font-medium text-slate-900">
                            {row.runtimeName}{' '}
                            <span className="text-xs font-normal text-slate-500">
                              · {row.frameworkName}
                            </span>
                          </div>
                          <div className="text-xs text-slate-500">
                            {row.tier === 'stdlib' ? 'Stdlib' : 'Production'} ·{' '}
                            {row.containerCount} container
                            {row.containerCount > 1 ? 's' : ''}
                          </div>
                        </td>
                        <td className="py-2.5 px-4 whitespace-nowrap text-xs">
                          {row.mode === 'live' ? (
                            <span className="inline-flex items-center gap-1.5 font-medium text-emerald-700">
                              <Activity className="h-3.5 w-3.5" aria-hidden="true" />
                              <span>Live Host Probe</span>
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1.5 font-medium text-slate-600">
                              <Server className="h-3.5 w-3.5" aria-hidden="true" />
                              <span>Docker Reference</span>
                            </span>
                          )}
                        </td>
                        <td className="py-2.5 px-4 text-right font-mono text-xs text-slate-700 tabular-nums whitespace-nowrap">
                          {row.codeLines} LOC · {row.codeBytes} B
                        </td>
                        <td className="py-2.5 px-4 text-right font-mono text-xs text-slate-700 tabular-nums whitespace-nowrap">
                          {row.coldStartMs} ms
                        </td>
                        <td className="py-2.5 px-4 text-right font-mono text-xs font-semibold text-slate-900 tabular-nums whitespace-nowrap">
                          {row.p50Ms} ms
                        </td>
                        <td className="py-2.5 px-4 text-right font-mono text-xs text-slate-700 tabular-nums whitespace-nowrap">
                          {row.requestsPerSec.toLocaleString()}
                        </td>
                        <td className="py-2.5 px-4 text-right font-mono text-xs font-semibold text-slate-900 tabular-nums whitespace-nowrap">
                          {row.memoryRssMb} MB
                        </td>
                        <td className="py-2.5 px-4 text-right font-mono text-xs text-slate-700 tabular-nums whitespace-nowrap">
                          {row.imageSizeMb} MB
                        </td>
                        <td className="py-2.5 px-5 whitespace-nowrap text-xs">
                          {!evalSample ||
                          evalSample.regressionStatus === 'unbaselined' ? (
                            <span className="text-slate-400">No Baseline</span>
                          ) : evalSample.regressionStatus === 'regression' ? (
                            <div className="space-y-0.5">
                              <span className="inline-flex items-center gap-1 font-semibold text-red-700">
                                <AlertTriangle className="h-3.5 w-3.5" aria-hidden="true" />
                                <span>Regression (&gt;10%)</span>
                              </span>
                              <div className="font-mono text-[11px] text-red-700 tabular-nums">
                                p50 {formatDeltaCompact(evalSample.p50DeltaPct)} · RSS{' '}
                                {formatDeltaCompact(evalSample.rssDeltaPct)}
                              </div>
                            </div>
                          ) : evalSample.regressionStatus === 'improved' ? (
                            <div className="space-y-0.5">
                              <span className="inline-flex items-center gap-1 font-medium text-emerald-700">
                                <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                                <span>Improved</span>
                              </span>
                              <div className="font-mono text-[11px] text-emerald-700 tabular-nums">
                                p50 {formatDeltaCompact(evalSample.p50DeltaPct)} · RSS{' '}
                                {formatDeltaCompact(evalSample.rssDeltaPct)}
                              </div>
                            </div>
                          ) : (
                            <div className="space-y-0.5">
                              <span className="inline-flex items-center gap-1 font-medium text-slate-700">
                                <CheckCircle2 className="h-3.5 w-3.5 text-slate-500" aria-hidden="true" />
                                <span>Nominal</span>
                              </span>
                              <div className="font-mono text-[11px] text-slate-500 tabular-nums">
                                p50 {formatDeltaCompact(evalSample.p50DeltaPct)} · RSS{' '}
                                {formatDeltaCompact(evalSample.rssDeltaPct)}
                              </div>
                            </div>
                          )}
                        </td>
                      </tr>
                    );
                  })}
            </tbody>
          </table>
        </div>
      </section>

      <BenchmarkHistorySection
        isAuthenticated={isAuthenticated}
        authLoading={authLoading}
        historyLoading={historyLoading}
        historyError={historyError}
        runs={runs}
        baselines={baselines}
        onSignIn={onSignIn}
        onExportRunMarkdown={handleExportSavedRunMarkdown}
        onPinSampleBaseline={onPinSavedSample}
      />

      <section className="grid grid-cols-1 md:grid-cols-3 gap-6">
        <div className="rounded-xl border border-slate-200 bg-white p-5 space-y-4">
          <h3 className="text-sm font-semibold text-slate-900">
            Memory Footprint (MB RSS)
          </h3>
          <div className="space-y-3">
            {rankBenchmarks(filteredSamples, 'memory').map((s) => (
              <div key={s.variantId} className="space-y-1">
                <div className="flex items-center justify-between text-xs gap-2">
                  <span className="font-medium text-slate-700 truncate">
                    {s.runtimeName} · {s.frameworkName}
                  </span>
                  <span className="font-mono text-slate-900 tabular-nums shrink-0">
                    {s.memoryRssMb} MB
                  </span>
                </div>
                <div className="h-2 rounded-sm bg-slate-100 overflow-hidden">
                  <div
                    className={`h-full transition-all duration-300 ${
                      s.tier === 'production' ? 'bg-blue-700' : 'bg-blue-500'
                    }`}
                    style={{
                      width: `${Math.max(6, (s.memoryRssMb / maxValues.memory) * 100)}%`,
                    }}
                  />
                </div>
              </div>
            ))}
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-5 space-y-4">
          <h3 className="text-sm font-semibold text-slate-900">
            JSON Latency p50 (ms)
          </h3>
          <div className="space-y-3">
            {rankBenchmarks(filteredSamples, 'latency').map((s) => (
              <div key={s.variantId} className="space-y-1">
                <div className="flex items-center justify-between text-xs gap-2">
                  <span className="font-medium text-slate-700 truncate">
                    {s.runtimeName} · {s.frameworkName}
                  </span>
                  <span className="font-mono text-slate-900 tabular-nums shrink-0">
                    {s.p50Ms} ms
                  </span>
                </div>
                <div className="h-2 rounded-sm bg-slate-100 overflow-hidden">
                  <div
                    className="h-full bg-slate-800 transition-all duration-300"
                    style={{
                      width: `${Math.max(6, (s.p50Ms / maxValues.latency) * 100)}%`,
                    }}
                  />
                </div>
              </div>
            ))}
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-5 space-y-4">
          <h3 className="text-sm font-semibold text-slate-900">
            Minimum Code Needed (Bytes)
          </h3>
          <div className="space-y-3">
            {rankBenchmarks(filteredSamples, 'code').map((s) => (
              <div key={s.variantId} className="space-y-1">
                <div className="flex items-center justify-between text-xs gap-2">
                  <span className="font-medium text-slate-700 truncate">
                    {s.runtimeName} · {s.frameworkName}
                  </span>
                  <span className="font-mono text-slate-900 tabular-nums shrink-0">
                    {s.codeBytes} B ({s.codeLines} LOC)
                  </span>
                </div>
                <div className="h-2 rounded-sm bg-slate-100 overflow-hidden">
                  <div
                    className="h-full bg-emerald-600 transition-all duration-300"
                    style={{
                      width: `${Math.max(6, (s.codeBytes / maxValues.code) * 100)}%`,
                    }}
                  />
                </div>
              </div>
            ))}
          </div>
        </div>
      </section>

      <section className="rounded-xl border border-slate-200 bg-white overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-5 py-4">
          <div>
            <h3 className="text-sm font-semibold text-slate-900">
              Plugin Runtime Overhead (Minimal Baseline vs. Plugin-Enabled)
            </h3>
            <p className="text-xs text-slate-500 mt-0.5">
              Measured image, ZIP parser, and active plugin isolate deltas added when mounting <code className="font-mono">/app/data</code> and <code className="font-mono">/admin/plugins/*</code> across all 9 variants.
            </p>
          </div>
          <span className="font-mono text-xs text-slate-600 bg-slate-100 px-2.5 py-1 rounded">
            VARIANT=all ./scripts/test-plugins.sh
          </span>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-semibold text-slate-600">
                <th className="py-2.5 px-5">Language &amp; Variants</th>
                <th className="py-2.5 px-4">ZIP Extraction</th>
                <th className="py-2.5 px-4">Isolate &amp; Unload</th>
                <th className="py-2.5 px-4">Image &amp; Memory Delta</th>
                <th className="py-2.5 px-5">Router Dispatcher</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-xs">
              {LANGUAGE_PLUGIN_SPECS.map((spec) => (
                <tr key={spec.runtimeId} className="hover:bg-slate-50/80 transition-colors">
                  <td className="py-3 px-5">
                    <div className="font-semibold text-slate-900">{spec.languageName}</div>
                    <div className="text-[11px] text-slate-500 mt-0.5">
                      {spec.variantsCovered.join(' · ')}
                    </div>
                  </td>
                  <td className="py-3 px-4 font-mono text-slate-700 whitespace-nowrap">
                    {spec.zipSupport.label}
                  </td>
                  <td className="py-3 px-4 text-slate-700">
                    <span className="font-semibold text-slate-900">{spec.unloadBehavior.rating}</span>
                    <span className="text-slate-500"> · {spec.isolationLevel.rating} isolation</span>
                  </td>
                  <td className="py-3 px-4 font-mono text-slate-800 tabular-nums">
                    {spec.imageAndMemoryDelta}
                  </td>
                  <td className="py-3 px-5 text-slate-600">
                    {spec.recommendedPattern}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <div className="rounded-xl border border-slate-200 bg-white p-5 space-y-3">
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-semibold text-slate-900">
              Full Docker Container Benchmark CLI
            </h3>
            <button
              type="button"
              onClick={handleCopyScript}
              className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0"
            >
              {copiedScript ? (
                <Check className="h-3.5 w-3.5 text-emerald-600" aria-hidden="true" />
              ) : (
                <Copy className="h-3.5 w-3.5" aria-hidden="true" />
              )}
              <span>{copiedScript ? 'Copied' : 'Copy Command'}</span>
            </button>
          </div>
          <p className="text-xs text-slate-600 leading-relaxed">
            Build and measure all stdlib and production Dockerfiles (including Fastify, FastAPI, Fiber, FrankenPHP, and multi-container PHP-FPM + Nginx) locally or on your Coolify VPS.
          </p>
          <pre className="rounded-lg bg-slate-900 text-slate-100 font-mono text-xs p-3 overflow-x-auto">
            <code>VARIANT=all REQUESTS=200 ./scripts/benchmark.sh</code>
          </pre>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-5 space-y-3">
          <h3 className="text-sm font-semibold text-slate-900">
            Live Probe Response Verification
          </h3>
          {liveSamples.length === 0 ? (
            <p className="text-xs text-slate-500 leading-relaxed">
              No live host probe executed in this session yet. Click &ldquo;Run Live Host Probe&rdquo; to spawn ephemeral Node.js and Python3 servers on the host and capture real JSON payloads.
            </p>
          ) : (
            <div className="space-y-2.5">
              {liveSamples.map((ls) => (
                <div key={ls.variantId} className="space-y-1">
                  <div className="text-xs font-medium text-slate-700">
                    {ls.runtimeName} ({ls.frameworkName}) ·{' '}
                    {ls.requestsPerSec.toLocaleString()} req/s · RSS{' '}
                    {ls.memoryRssMb} MB
                  </div>
                  <pre className="rounded-lg bg-slate-900 text-slate-100 font-mono text-xs p-2.5 overflow-x-auto">
                    <code>{ls.samplePayload}</code>
                  </pre>
                </div>
              ))}
            </div>
          )}
        </div>
      </section>

      {markdownPreview && (
        <PrMarkdownModal
          title={markdownPreview.title}
          markdown={markdownPreview.markdown}
          filename={markdownPreview.filename}
          onClose={() => setMarkdownPreview(null)}
        />
      )}
    </div>
  );
}
