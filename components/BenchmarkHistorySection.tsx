'use client';

import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  BookmarkCheck,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  FileText,
  History,
  LogIn,
} from 'lucide-react';
import { getVariantTemplate } from '@/lib/servant-catalog';
import type {
  PinnedBaselineItem,
  SavedBenchmarkRun,
  SavedBenchmarkSample,
} from '@/lib/servant-types';

interface BenchmarkHistorySectionProps {
  isAuthenticated: boolean;
  authLoading: boolean;
  historyLoading: boolean;
  historyError: string | null;
  runs: SavedBenchmarkRun[];
  baselines: PinnedBaselineItem[];
  onSignIn: () => void;
  onExportRunMarkdown: (run: SavedBenchmarkRun) => void;
  onPinSampleBaseline: (sample: SavedBenchmarkSample) => Promise<void>;
}

function formatDeltaBadge(pct: number | null) {
  if (pct === null) return '—';
  const sign = pct > 0 ? '+' : '';
  return `${sign}${pct.toFixed(1)}%`;
}

export default function BenchmarkHistorySection({
  isAuthenticated,
  authLoading,
  historyLoading,
  historyError,
  runs,
  baselines,
  onSignIn,
  onExportRunMarkdown,
  onPinSampleBaseline,
}: BenchmarkHistorySectionProps) {
  const [filterMode, setFilterMode] = useState<'all' | 'regressions'>('all');
  const [expandedRunId, setExpandedRunId] = useState<number | null>(null);
  const [pinningSampleId, setPinningSampleId] = useState<number | null>(null);

  const visibleRuns = useMemo(() => {
    if (filterMode === 'regressions') {
      return runs.filter((r) => r.regressionCount > 0);
    }
    return runs;
  }, [runs, filterMode]);

  const handlePinSample = async (sample: SavedBenchmarkSample) => {
    setPinningSampleId(sample.id);
    try {
      await onPinSampleBaseline(sample);
    } finally {
      setPinningSampleId(null);
    }
  };

  return (
    <section className="rounded-xl border border-slate-200 bg-white overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-200 px-5 py-4">
        <div className="space-y-0.5">
          <div className="flex items-center gap-2">
            <History className="h-4 w-4 text-slate-600" aria-hidden="true" />
            <h2 className="text-base font-semibold text-slate-900">
              Team Benchmark History &amp; Regression Log
            </h2>
          </div>
          <p className="text-xs text-slate-500">
            Shared deployment history comparing saved runs against {baselines.length} pinned baseline{baselines.length === 1 ? '' : 's'} (flags p50 latency or RSS memory jumps &gt;10%).
          </p>
        </div>

        {isAuthenticated && (
          <div
            role="group"
            aria-label="Filter saved benchmark runs"
            className="flex items-center gap-1 p-1 bg-slate-100 rounded-lg"
          >
            <button
              type="button"
              onClick={() => setFilterMode('all')}
              aria-pressed={filterMode === 'all'}
              className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                filterMode === 'all'
                  ? 'bg-white text-slate-900 shadow-sm'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              All Runs ({runs.length})
            </button>
            <button
              type="button"
              onClick={() => setFilterMode('regressions')}
              aria-pressed={filterMode === 'regressions'}
              className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                filterMode === 'regressions'
                  ? 'bg-white text-slate-900 shadow-sm'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Regressions Only
            </button>
          </div>
        )}
      </div>

      {!authLoading && !isAuthenticated ? (
        <div className="px-5 py-8 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 bg-slate-50/60">
          <div className="space-y-1 max-w-xl">
            <div className="text-sm font-medium text-slate-900">
              Sign in to access shared benchmark history
            </div>
            <p className="text-xs text-slate-600 leading-relaxed">
              Team members signed in with Google can save benchmark runs, pin regression baselines across all 9 runtime variants, and compare deltas over time.
            </p>
          </div>
          <button
            type="button"
            onClick={onSignIn}
            className="self-start sm:self-auto inline-flex items-center gap-2 rounded-lg bg-slate-900 px-4 py-2 text-xs font-medium text-white hover:bg-slate-800 whitespace-nowrap shrink-0"
          >
            <LogIn className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Sign in with Google</span>
          </button>
        </div>
      ) : historyLoading ? (
        <div className="p-5 space-y-3">
          {[1, 2, 3].map((idx) => (
            <div
              key={idx}
              className="h-12 rounded-lg bg-slate-100 animate-pulse"
            />
          ))}
        </div>
      ) : historyError ? (
        <div role="alert" className="p-5 text-sm text-red-700 bg-red-50">
          {historyError}
        </div>
      ) : visibleRuns.length === 0 ? (
        <div className="px-5 py-8 text-center space-y-1.5">
          <div className="text-sm font-medium text-slate-900">
            {filterMode === 'regressions'
              ? 'No runs flagged with regressions'
              : 'No saved benchmark runs yet'}
          </div>
          <p className="text-xs text-slate-500">
            {filterMode === 'regressions'
              ? 'All saved runs are currently within the +10% p50 latency and RSS budget.'
              : 'Enter a run label above (for example, coolify-deploy-v1.2) and click Save Run to record your first shared baseline.'}
          </p>
        </div>
      ) : (
        <div className="divide-y divide-slate-100">
          {visibleRuns.map((run) => {
            const expanded = expandedRunId === run.id;
            return (
              <div key={run.id} className="bg-white">
                <div className="px-5 py-3.5 flex flex-wrap items-center justify-between gap-4 hover:bg-slate-50/70 transition-colors">
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-2.5">
                      <span className="text-sm font-semibold text-slate-900 truncate">
                        {run.label}
                      </span>
                      <span className="text-xs font-mono text-slate-500">
                        {run.tierScope === 'all'
                          ? 'All (9)'
                          : run.tierScope === 'stdlib'
                          ? 'Stdlib'
                          : 'Production'}
                      </span>
                      {run.regressionCount > 0 ? (
                        <span className="inline-flex items-center gap-1 text-xs font-semibold text-red-700">
                          <AlertTriangle className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>
                            {run.regressionCount} Regression
                            {run.regressionCount === 1 ? '' : 's'} (&gt;10%)
                          </span>
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 text-xs font-medium text-emerald-700">
                          <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>Within Budget</span>
                        </span>
                      )}
                    </div>
                    <div className="text-xs text-slate-500 font-mono tabular-nums">
                      {new Date(run.createdAt).toLocaleString()} · {run.authorEmail || 'Team member'} · {run.samples.length} variants
                    </div>
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={() => onExportRunMarkdown(run)}
                      className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0"
                    >
                      <FileText className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>PR Markdown</span>
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        setExpandedRunId(expanded ? null : run.id)
                      }
                      aria-expanded={expanded}
                      className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0"
                    >
                      <span>{expanded ? 'Hide Diff' : 'Inspect Diff'}</span>
                      {expanded ? (
                        <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
                      ) : (
                        <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                      )}
                    </button>
                  </div>
                </div>

                {expanded && (
                  <div className="border-t border-slate-100 bg-slate-50/50 overflow-x-auto">
                    <table className="w-full text-left border-collapse text-xs">
                      <thead>
                        <tr className="border-b border-slate-200 text-slate-500 font-semibold">
                          <th className="py-2.5 px-5">Variant</th>
                          <th className="py-2.5 px-3 text-right">p50 Latency</th>
                          <th className="py-2.5 px-3 text-right">p50 Delta</th>
                          <th className="py-2.5 px-3 text-right">RSS Memory</th>
                          <th className="py-2.5 px-3 text-right">RSS Delta</th>
                          <th className="py-2.5 px-3">Status</th>
                          <th className="py-2.5 px-5 text-right">Baseline</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {run.samples.map((s) => {
                          const tmpl = getVariantTemplate(s.variantId);
                          return (
                            <tr key={s.id} className="bg-white/70">
                              <td className="py-2 px-5 font-medium text-slate-800 whitespace-nowrap">
                                {tmpl.name} · {s.frameworkName}
                              </td>
                              <td className="py-2 px-3 text-right font-mono tabular-nums text-slate-700">
                                {s.p50Ms} ms
                              </td>
                              <td
                                className={`py-2 px-3 text-right font-mono tabular-nums ${
                                  (s.p50DeltaPct ?? 0) > 10
                                    ? 'font-semibold text-red-700'
                                    : (s.p50DeltaPct ?? 0) <= -5
                                    ? 'font-medium text-emerald-700'
                                    : 'text-slate-600'
                                }`}
                              >
                                {formatDeltaBadge(s.p50DeltaPct)}
                              </td>
                              <td className="py-2 px-3 text-right font-mono tabular-nums text-slate-700">
                                {s.memoryRssMb} MB
                              </td>
                              <td
                                className={`py-2 px-3 text-right font-mono tabular-nums ${
                                  (s.rssDeltaPct ?? 0) > 10
                                    ? 'font-semibold text-red-700'
                                    : (s.rssDeltaPct ?? 0) <= -5
                                    ? 'font-medium text-emerald-700'
                                    : 'text-slate-600'
                                }`}
                              >
                                {formatDeltaBadge(s.rssDeltaPct)}
                              </td>
                              <td className="py-2 px-3 whitespace-nowrap">
                                {s.regressionStatus === 'regression' ? (
                                  <span className="inline-flex items-center gap-1 font-semibold text-red-700">
                                    <AlertTriangle className="h-3 w-3" aria-hidden="true" />
                                    <span>Regression</span>
                                  </span>
                                ) : s.regressionStatus === 'improved' ? (
                                  <span className="inline-flex items-center gap-1 font-medium text-emerald-700">
                                    <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
                                    <span>Improved</span>
                                  </span>
                                ) : s.regressionStatus === 'nominal' ? (
                                  <span className="text-slate-700 font-medium">
                                    Nominal
                                  </span>
                                ) : (
                                  <span className="text-slate-400">No Baseline</span>
                                )}
                              </td>
                              <td className="py-2 px-5 text-right whitespace-nowrap">
                                <button
                                  type="button"
                                  disabled={pinningSampleId === s.id}
                                  onClick={() => handlePinSample(s)}
                                  className="inline-flex items-center gap-1 rounded border border-slate-200 bg-white px-2 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                                >
                                  <BookmarkCheck className="h-3 w-3" aria-hidden="true" />
                                  <span>
                                    {pinningSampleId === s.id ? 'Pinning...' : 'Pin'}
                                  </span>
                                </button>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
