'use client';

import React, { useMemo, useState } from 'react';
import { Activity, Check, Copy, Play, Server } from 'lucide-react';
import { rankBenchmarks } from '@/lib/servant-catalog';
import type { BenchmarkMetricKey, BenchmarkSample } from '@/lib/servant-types';

interface BenchmarkViewProps {
  samples: BenchmarkSample[];
  isRunning: boolean;
  error: string | null;
  lastRunAt: string | null;
  onRunBenchmark: () => void;
}

const SORT_OPTIONS: { key: BenchmarkMetricKey; label: string }[] = [
  { key: 'memory', label: 'Memory (RSS)' },
  { key: 'latency', label: 'Latency (p50)' },
  { key: 'code', label: 'Code Size (Bytes)' },
  { key: 'image', label: 'Image Size (MB)' },
];

export default function BenchmarkView({
  samples,
  isRunning,
  error,
  lastRunAt,
  onRunBenchmark,
}: BenchmarkViewProps) {
  const [sortMetric, setSortMetric] = useState<BenchmarkMetricKey>('memory');
  const [copiedScript, setCopiedScript] = useState(false);

  const ranked = useMemo(
    () => rankBenchmarks(samples, sortMetric),
    [samples, sortMetric]
  );

  const maxValues = useMemo(() => {
    return {
      memory: Math.max(...samples.map((s) => s.memoryRssMb), 1),
      latency: Math.max(...samples.map((s) => s.p50Ms), 0.1),
      code: Math.max(...samples.map((s) => s.codeBytes), 1),
      image: Math.max(...samples.map((s) => s.imageSizeMb), 1),
    };
  }, [samples]);

  const liveSamples = useMemo(
    () => samples.filter((s) => s.mode === 'live'),
    [samples]
  );

  const handleCopyScript = async () => {
    try {
      await navigator.clipboard.writeText('REQUESTS=200 ./scripts/benchmark.sh');
      setCopiedScript(true);
      setTimeout(() => setCopiedScript(false), 1800);
    } catch {
      // Ignore clipboard failure
    }
  };

  return (
    <div className="space-y-8">
      <section className="flex flex-col gap-4 md:flex-row md:items-end md:justify-between">
        <div className="space-y-1.5 max-w-2xl">
          <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-slate-900 [text-wrap:balance]">
            Container & Runtime Benchmark Lab
          </h1>
          <p className="text-sm sm:text-base text-slate-600 leading-relaxed">
            Compare minimum code needed, JSON response latency, OS resident memory (RSS), and container image footprint across all four runtimes.
          </p>
        </div>

        <button
          type="button"
          onClick={onRunBenchmark}
          disabled={isRunning}
          className="self-start md:self-auto inline-flex items-center gap-2 rounded-lg bg-slate-900 px-4 py-2 text-sm font-medium text-white hover:bg-slate-800 disabled:opacity-60 transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-blue-600"
        >
          <Play className="h-3.5 w-3.5" aria-hidden="true" />
          <span>{isRunning ? 'Running Probes...' : 'Run Live Host Probe'}</span>
        </button>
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
                : 'Showing calibrated Docker baselines · Click Run Live Host Probe to execute Node.js & Python3 on this host'}
            </p>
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

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-semibold text-slate-600">
                <th className="py-3 px-5">Runtime</th>
                <th className="py-3 px-4">Measurement Source</th>
                <th className="py-3 px-4 text-right">Code (LOC / B)</th>
                <th className="py-3 px-4 text-right">Cold Start</th>
                <th className="py-3 px-4 text-right">p50 Latency</th>
                <th className="py-3 px-4 text-right">p95 Latency</th>
                <th className="py-3 px-4 text-right">RSS Memory</th>
                <th className="py-3 px-5 text-right">Docker Image</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-sm">
              {isRunning
                ? samples.map((s) => (
                    <tr key={s.runtimeId} className="h-11 animate-pulse">
                      <td className="py-2.5 px-5">
                        <div className="h-4 w-28 rounded bg-slate-200" />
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
                        <div className="h-4 w-12 ml-auto rounded bg-slate-200" />
                      </td>
                      <td className="py-2.5 px-4">
                        <div className="h-4 w-14 ml-auto rounded bg-slate-200" />
                      </td>
                      <td className="py-2.5 px-5">
                        <div className="h-4 w-14 ml-auto rounded bg-slate-200" />
                      </td>
                    </tr>
                  ))
                : ranked.map((row) => (
                    <tr
                      key={row.runtimeId}
                      className="h-11 hover:bg-slate-50/80 transition-colors"
                    >
                      <td className="py-2.5 px-5 font-medium text-slate-900 whitespace-nowrap">
                        {row.runtimeName}{' '}
                        <span className="text-xs font-normal text-slate-500">
                          {row.version}
                        </span>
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
                        {row.p95Ms} ms
                      </td>
                      <td className="py-2.5 px-4 text-right font-mono text-xs font-semibold text-slate-900 tabular-nums whitespace-nowrap">
                        {row.memoryRssMb} MB
                      </td>
                      <td className="py-2.5 px-5 text-right font-mono text-xs text-slate-700 tabular-nums whitespace-nowrap">
                        {row.imageSizeMb} MB
                      </td>
                    </tr>
                  ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className="grid grid-cols-1 md:grid-cols-3 gap-6">
        <div className="rounded-xl border border-slate-200 bg-white p-5 space-y-4">
          <h3 className="text-sm font-semibold text-slate-900">
            Memory Footprint (MB RSS)
          </h3>
          <div className="space-y-3">
            {rankBenchmarks(samples, 'memory').map((s) => (
              <div key={s.runtimeId} className="space-y-1">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-medium text-slate-700">{s.runtimeName}</span>
                  <span className="font-mono text-slate-900 tabular-nums">
                    {s.memoryRssMb} MB
                  </span>
                </div>
                <div className="h-2 rounded-sm bg-slate-100 overflow-hidden">
                  <div
                    className="h-full bg-blue-600 transition-all duration-300"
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
            {rankBenchmarks(samples, 'latency').map((s) => (
              <div key={s.runtimeId} className="space-y-1">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-medium text-slate-700">{s.runtimeName}</span>
                  <span className="font-mono text-slate-900 tabular-nums">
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
            {rankBenchmarks(samples, 'code').map((s) => (
              <div key={s.runtimeId} className="space-y-1">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-medium text-slate-700">{s.runtimeName}</span>
                  <span className="font-mono text-slate-900 tabular-nums">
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
            Run all four Dockerfiles locally or on your Coolify VPS to record real container image sizes, live Go & PHP HTTP latency, and docker stats memory usage.
          </p>
          <pre className="rounded-lg bg-slate-900 text-slate-100 font-mono text-xs p-3 overflow-x-auto">
            <code>REQUESTS=200 ./scripts/benchmark.sh</code>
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
                <div key={ls.runtimeId} className="space-y-1">
                  <div className="text-xs font-medium text-slate-700">
                    {ls.runtimeName} · {ls.requestsPerSec.toLocaleString()} req/s · RSS {ls.memoryRssMb} MB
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
    </div>
  );
}
