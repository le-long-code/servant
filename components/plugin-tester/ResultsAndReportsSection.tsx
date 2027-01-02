'use client';

import React from 'react';
import { CheckCircle2, ShieldAlert } from 'lucide-react';
import type {
  LastExchange,
  SmokeReport,
  ZipInspectionResult,
} from './types';

interface ResultsAndReportsSectionProps {
  smokeReport: SmokeReport | null;
  lastExchange: LastExchange | null;
  inspection: ZipInspectionResult | null;
}

export default function ResultsAndReportsSection({
  smokeReport,
  lastExchange,
  inspection,
}: ResultsAndReportsSectionProps) {
  if (!smokeReport && !lastExchange && !inspection) {
    return null;
  }

  return (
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
  );
}
