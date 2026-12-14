'use client';

import React, { useState } from 'react';
import { Check, Copy, Layers, ShieldCheck, Terminal } from 'lucide-react';
import {
  getLanguagePluginSpecs,
  PLUGIN_CONTROL_PLANE_ENDPOINTS,
  PLUGIN_MANIFEST_EXAMPLE,
  PLUGIN_SECURITY_REQUIREMENTS,
} from '@/lib/plugin-ecosystem';
import type { RuntimeId } from '@/lib/servant-types';

const RUNTIME_FILTERS: { id: RuntimeId | 'all'; label: string }[] = [
  { id: 'all', label: 'All Languages (4)' },
  { id: 'node', label: 'Node.js 26' },
  { id: 'python', label: 'Python 3.15' },
  { id: 'go', label: 'Go 1.27' },
  { id: 'php', label: 'PHP 8.6' },
];

interface PluginEcosystemDocsProps {
  onOpenPluginTester?: () => void;
}

export default function PluginEcosystemDocs({ onOpenPluginTester }: PluginEcosystemDocsProps) {
  const [runtimeFilter, setRuntimeFilter] = useState<RuntimeId | 'all'>('all');
  const [copiedManifest, setCopiedManifest] = useState(false);

  const specs = getLanguagePluginSpecs(runtimeFilter);

  const handleCopyManifest = async () => {
    try {
      await navigator.clipboard.writeText(PLUGIN_MANIFEST_EXAMPLE);
      setCopiedManifest(true);
      setTimeout(() => setCopiedManifest(false), 1800);
    } catch {
      // Ignore clipboard failure
    }
  };

  return (
    <div className="space-y-10">
      {/* Section 1: Common Framework & Security Contract */}
      <section className="space-y-5">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div className="space-y-1.5 max-w-3xl">
            <div className="inline-flex items-center gap-1.5 text-xs font-semibold text-blue-700">
              <Layers className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Common Cross-Runtime Architecture</span>
            </div>
            <h2 className="text-lg font-semibold text-slate-900">
              01. Unified Admin ZIP Plugin Contract &amp; Catch-All Dispatcher
            </h2>
            <p className="text-sm text-slate-600 leading-relaxed">
              To allow admins to upload a <code className="font-mono text-xs bg-slate-100 px-1.5 py-0.5 rounded">.zip</code> archive, activate, deactivate, and uninstall plugins across every SERVANT template, each server exposes the same control-plane endpoints and mounts a single <code className="font-mono text-xs bg-slate-100 px-1.5 py-0.5 rounded">/p/:pluginId/*</code> catch-all dispatcher instead of mutating static router trees after boot.
            </p>
          </div>
          {onOpenPluginTester && (
            <button
              type="button"
              onClick={onOpenPluginTester}
              className="inline-flex items-center gap-2 rounded-lg bg-blue-600 px-3.5 py-2 text-xs font-medium text-white hover:bg-blue-700 transition-colors whitespace-nowrap shrink-0"
            >
              Open Interactive Plugin Tester
            </button>
          )}
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
          {/* Manifest Snippet */}
          <div className="lg:col-span-5 rounded-xl border border-slate-200 bg-white overflow-hidden">
            <div className="flex items-center justify-between border-b border-slate-200 px-4 py-3 bg-slate-50/70">
              <div className="flex items-center gap-2">
                <Terminal className="h-3.5 w-3.5 text-slate-500" aria-hidden="true" />
                <span className="font-mono text-xs font-semibold text-slate-700">
                  plugin.zip → manifest.json
                </span>
              </div>
              <button
                type="button"
                onClick={handleCopyManifest}
                className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0"
              >
                {copiedManifest ? (
                  <Check className="h-3.5 w-3.5 text-emerald-600" aria-hidden="true" />
                ) : (
                  <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                )}
                <span>{copiedManifest ? 'Copied' : 'Copy JSON'}</span>
              </button>
            </div>
            <pre className="p-4 bg-slate-900 text-slate-100 font-mono text-xs leading-relaxed whitespace-pre-wrap break-all">
              {PLUGIN_MANIFEST_EXAMPLE}
            </pre>
          </div>

          {/* Security & Volume Requirements */}
          <div className="lg:col-span-7 grid grid-cols-1 sm:grid-cols-2 gap-3.5">
            {PLUGIN_SECURITY_REQUIREMENTS.map((req) => (
              <div
                key={req.id}
                className="rounded-xl border border-slate-200 bg-white p-4 space-y-1.5"
              >
                <div className="flex items-center gap-2 text-xs font-semibold text-slate-900">
                  <ShieldCheck className="h-4 w-4 text-blue-600 shrink-0" aria-hidden="true" />
                  <span>{req.title}</span>
                </div>
                <p className="text-xs text-slate-600 leading-relaxed">{req.detail}</p>
              </div>
            ))}
          </div>
        </div>

        {/* Unified Control-Plane API Table */}
        <div className="rounded-xl border border-slate-200 bg-white overflow-hidden">
          <div className="border-b border-slate-200 px-5 py-3 bg-slate-50/70">
            <h3 className="text-sm font-semibold text-slate-900">
              Shared Admin &amp; Plugin Dispatch Endpoints (All 9 Variants)
            </h3>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 text-xs font-semibold text-slate-600">
                  <th className="py-2.5 px-5">Method</th>
                  <th className="py-2.5 px-4">Endpoint</th>
                  <th className="py-2.5 px-4">Lifecycle Behavior</th>
                  <th className="py-2.5 px-5">Implementation Rule</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-xs">
                {PLUGIN_CONTROL_PLANE_ENDPOINTS.map((ep) => (
                  <tr key={`${ep.method}-${ep.path}`}>
                    <td className="py-2.5 px-5 font-mono font-semibold text-blue-700 whitespace-nowrap">
                      {ep.method}
                    </td>
                    <td className="py-2.5 px-4 font-mono text-slate-900 whitespace-nowrap">
                      {ep.path}
                    </td>
                    <td className="py-2.5 px-4 text-slate-700">{ep.purpose}</td>
                    <td className="py-2.5 px-5 text-slate-600">{ep.implementationRule}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </section>

      {/* Section 2: Language Ecosystem Comparison Matrix */}
      <section className="border-t border-slate-200 pt-8 space-y-5">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div className="space-y-1.5 max-w-2xl">
            <h2 className="text-lg font-semibold text-slate-900">
              02. Language Ecosystem Requirements Comparison
            </h2>
            <p className="text-sm text-slate-600 leading-relaxed">
              Compare how Node.js, Python, Go, and PHP handle ZIP parsing, runtime loading, true memory unloading, sandboxing, multi-worker state sync, and container footprint.
            </p>
          </div>

          <div
            role="group"
            aria-label="Filter plugin comparison by language"
            className="inline-flex flex-wrap items-center gap-1 p-1 bg-slate-200/70 rounded-lg"
          >
            {RUNTIME_FILTERS.map((opt) => {
              const active = runtimeFilter === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setRuntimeFilter(opt.id)}
                  aria-pressed={active}
                  className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                    active
                      ? 'bg-white text-slate-900 shadow-sm'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse table-auto">
              <thead>
                <tr className="border-b border-slate-200 text-xs font-semibold text-slate-600 bg-slate-50/70">
                  <th className="py-2.5 pl-4 pr-3">Language</th>
                  <th className="py-2.5 px-3">Native .zip Support</th>
                  <th className="py-2.5 px-3">Payload Format</th>
                  <th className="py-2.5 px-3">Memory Unload</th>
                  <th className="py-2.5 px-3">Isolation</th>
                  <th className="py-2.5 px-3">Container &amp; RAM Delta</th>
                  <th className="py-2.5 pl-3 pr-4">Recommended Pattern</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-xs align-top">
                {specs.map((spec) => (
                  <tr key={spec.runtimeId}>
                    <td className="py-3 pl-4 pr-3 font-semibold text-slate-900 whitespace-nowrap">
                      <div>{spec.languageName}</div>
                      <div className="font-mono text-[11px] font-normal text-slate-500 mt-0.5">
                        {spec.variantsCovered.length} variants
                      </div>
                    </td>
                    <td className="py-3 px-3 text-slate-700">
                      <div className="font-semibold text-slate-900">
                        {spec.zipSupport.label}
                      </div>
                      <div className="text-slate-600 mt-0.5 leading-snug">{spec.zipSupport.detail}</div>
                    </td>
                    <td className="py-3 px-3 font-mono text-[11px] text-slate-800 leading-snug">
                      {spec.payloadFormat}
                    </td>
                    <td className="py-3 px-3 text-slate-700">
                      <div className="font-semibold text-slate-900">
                        {spec.unloadBehavior.rating}
                      </div>
                      <div className="text-slate-600 mt-0.5 leading-snug">{spec.unloadBehavior.detail}</div>
                    </td>
                    <td className="py-3 px-3 text-slate-700">
                      <div className="font-semibold text-slate-900">
                        {spec.isolationLevel.rating}
                      </div>
                      <div className="text-slate-600 mt-0.5 leading-snug">{spec.isolationLevel.detail}</div>
                    </td>
                    <td className="py-3 px-3 font-mono text-[11px] text-slate-700 leading-snug">
                      {spec.imageAndMemoryDelta}
                    </td>
                    <td className="py-3 pl-3 pr-4 font-mono text-[11px] font-semibold text-blue-700 leading-snug">
                      {spec.recommendedPattern}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </section>

      {/* Section 3: Per-Language Architecture Blueprints */}
      <section className="border-t border-slate-200 pt-8 space-y-5">
        <div className="space-y-1.5 max-w-3xl">
          <h2 className="text-lg font-semibold text-slate-900">
            03. Runtime-Specific Blueprints (Stdlib vs. Production Variants)
          </h2>
          <p className="text-sm text-slate-600 leading-relaxed">
            Detailed implementation constraints for each SERVANT template, including Go&apos;s static-binary limitation, Node.js ESM cache retention, Python multi-worker Uvicorn sync, and PHP FrankenPHP worker hygiene.
          </p>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
          {specs.map((spec) => (
            <article
              key={spec.runtimeId}
              className="rounded-xl border border-slate-200 bg-white p-5 space-y-4"
            >
              <div className="space-y-1 border-b border-slate-100 pb-3">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-base font-semibold text-slate-900">
                    {spec.languageName}
                  </h3>
                  <span className="font-mono text-xs font-semibold text-blue-700">
                    {spec.recommendedPattern}
                  </span>
                </div>
                <div className="font-mono text-[11px] text-slate-500">
                  {spec.variantsCovered.join(' · ')}
                </div>
              </div>

              <div className="space-y-2.5 text-xs text-slate-700">
                <div>
                  <span className="font-semibold text-slate-900">Load Mechanism: </span>
                  {spec.loadMechanism}
                </div>
                <div>
                  <span className="font-semibold text-slate-900">Router Dispatch Rule: </span>
                  {spec.routerConstraint}
                </div>
                <div>
                  <span className="font-semibold text-slate-900">Multi-Worker Sync: </span>
                  {spec.multiWorkerSync}
                </div>
                <div>
                  <span className="font-semibold text-slate-900">Docker Volume Setup: </span>
                  {spec.dockerVolumeNote}
                </div>
                <div className="rounded-lg bg-slate-50 border border-slate-200/80 p-3 space-y-1.5">
                  <div>
                    <span className="font-semibold text-slate-900">Stdlib Variant: </span>
                    {spec.stdlibNotes}
                  </div>
                  <div>
                    <span className="font-semibold text-slate-900">Production Variant(s): </span>
                    {spec.productionNotes}
                  </div>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs border-t border-slate-100 pt-3">
                <div>
                  <div className="font-semibold text-emerald-700 mb-1">Strengths</div>
                  <ul className="space-y-1 text-slate-600 list-disc pl-4">
                    {spec.pros.map((pro) => (
                      <li key={pro}>{pro}</li>
                    ))}
                  </ul>
                </div>
                <div>
                  <div className="font-semibold text-amber-700 mb-1">Requirements / Caveats</div>
                  <ul className="space-y-1 text-slate-600 list-disc pl-4">
                    {spec.cons.map((con) => (
                      <li key={con}>{con}</li>
                    ))}
                  </ul>
                </div>
              </div>
            </article>
          ))}
        </div>
      </section>
    </div>
  );
}
