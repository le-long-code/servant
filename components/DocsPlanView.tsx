'use client';

import React, { useState } from 'react';
import { Check, Copy } from 'lucide-react';
import PluginEcosystemDocs from './PluginEcosystemDocs';
import {
  calculateStackMonthlyCost,
  getAgilePlan,
  getArchitectureRecommendations,
  getHostingCostTiers,
  getTemplatesByTier,
  HOSTING_USE_CASES,
} from '@/lib/servant-catalog';
import type { TemplateTier, VariantId } from '@/lib/servant-types';

interface RepoDocItem {
  id: string;
  title: string;
  path: string;
  content: string;
}

type DocsTab = 'recommendations' | 'plugins' | 'agile' | 'repo';

export default function DocsPlanView() {
  const [activeTab, setActiveTab] = useState<DocsTab>('recommendations');
  const [costTier, setCostTier] = useState<TemplateTier>('stdlib');
  const [docs, setDocs] = useState<RepoDocItem[]>([]);
  const [selectedDocId, setSelectedDocId] = useState<string>('readme');
  const [loadingDocs, setLoadingDocs] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const recommendations = getArchitectureRecommendations();
  const hostingTiers = getHostingCostTiers();
  const agileSteps = getAgilePlan();
  const costRows = getTemplatesByTier(costTier);

  const handleTabChange = async (tab: DocsTab) => {
    setActiveTab(tab);
    if (tab !== 'repo' || docs.length > 0 || loadingDocs) return;
    setLoadingDocs(true);
    try {
      const res = await fetch('/api/docs');
      const data = (await res.json()) as { docs: RepoDocItem[] };
      if (Array.isArray(data.docs)) {
        setDocs(data.docs);
      }
    } catch {
      // Keep empty fallback
    } finally {
      setLoadingDocs(false);
    }
  };

  const activeDoc = docs.find((d) => d.id === selectedDocId) ?? docs[0];

  const handleCopy = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(null), 1800);
    } catch {
      // Ignore clipboard failure
    }
  };

  return (
    <div className="space-y-8">
      <section className="space-y-5">
        <div className="space-y-1.5 max-w-2xl">
          <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-slate-900 [text-wrap:balance]">
            Architecture Decisions, Agile Plan &amp; Repo Docs
          </h1>
          <p className="text-sm sm:text-base text-slate-600 leading-relaxed">
            Review pros/cons recommendations, copy-ready Google AI Studio sprint prompts, and the public GitHub documentation suite.
          </p>
        </div>

        <div
          role="tablist"
          aria-label="Documentation sections"
          className="inline-flex flex-wrap items-center gap-1 p-1 bg-slate-200/70 rounded-lg"
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'recommendations'}
            onClick={() => handleTabChange('recommendations')}
            className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
              activeTab === 'recommendations'
                ? 'bg-white text-slate-900 shadow-sm'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            Pros &amp; Cons
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'plugins'}
            onClick={() => handleTabChange('plugins')}
            className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
              activeTab === 'plugins'
                ? 'bg-white text-slate-900 shadow-sm'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            Plugin System
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'agile'}
            onClick={() => handleTabChange('agile')}
            className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
              activeTab === 'agile'
                ? 'bg-white text-slate-900 shadow-sm'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            Agile Plan &amp; Next Prompt
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'repo'}
            onClick={() => handleTabChange('repo')}
            className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
              activeTab === 'repo'
                ? 'bg-white text-slate-900 shadow-sm'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            Repo Docs
          </button>
        </div>
      </section>

      {activeTab === 'plugins' && <PluginEcosystemDocs />}

      {activeTab === 'recommendations' && (
        <section className="space-y-10">
          {recommendations.map((rec, index) => (
            <div
              key={rec.id}
              className={
                index > 0
                  ? 'border-t border-slate-200 pt-8 space-y-5'
                  : 'space-y-5'
              }
            >
              <div className="space-y-1.5 max-w-3xl">
                <h2 className="text-lg font-semibold text-slate-900">
                  0{index + 1}. {rec.topic}
                </h2>
                <p className="text-sm text-slate-700 leading-relaxed">
                  <strong className="font-semibold text-slate-900">
                    Preference:
                  </strong>{' '}
                  {rec.preferenceSummary}
                </p>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
                {rec.options.map((opt) => (
                  <div
                    key={opt.title}
                    className={`rounded-xl border p-5 space-y-3 bg-white ${
                      opt.recommended
                        ? 'border-blue-600 ring-1 ring-blue-600'
                        : 'border-slate-200'
                    }`}
                  >
                    <div className="space-y-1">
                      <div className="flex items-start justify-between gap-2">
                        <h3 className="text-sm font-semibold text-slate-900">
                          {opt.title}
                        </h3>
                        {opt.recommended && (
                          <span className="text-xs font-semibold text-blue-700 whitespace-nowrap shrink-0">
                            Recommended
                          </span>
                        )}
                      </div>
                      <div className="font-mono text-xs text-slate-600 tabular-nums">
                        Est. Cost: {opt.monthlyCostEstimate}
                      </div>
                    </div>

                    <div className="space-y-2.5 text-xs border-t border-slate-100 pt-3">
                      <div>
                        <div className="font-semibold text-emerald-700 mb-1">
                          Pros
                        </div>
                        <ul className="space-y-1 text-slate-600 list-disc pl-4">
                          {opt.pros.map((p) => (
                            <li key={p}>{p}</li>
                          ))}
                        </ul>
                      </div>
                      <div>
                        <div className="font-semibold text-amber-700 mb-1">
                          Cons
                        </div>
                        <ul className="space-y-1 text-slate-600 list-disc pl-4">
                          {opt.cons.map((c) => (
                            <li key={c}>{c}</li>
                          ))}
                        </ul>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ))}

          <div className="border-t border-slate-200 pt-8 space-y-5">
            <div className="space-y-1.5 max-w-3xl">
              <h2 className="text-lg font-semibold text-slate-900">
                04. Monthly Hosting Cost Estimation by Platform Tier
              </h2>
              <p className="text-sm text-slate-700 leading-relaxed">
                <strong className="font-semibold text-slate-900">
                  Preference:
                </strong>{' '}
                Deploy SERVANT containers on Coolify with a flat $4.50–$6.00/mo VPS so always-on agent endpoints cost ~$0.10–$1.67/mo per container without serverless cold starts or per-service PaaS markups.
              </p>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
              {hostingTiers.map((tier) => (
                <div
                  key={tier.provider}
                  className={`rounded-xl border p-5 space-y-3 bg-white ${
                    tier.recommendedForV1
                      ? 'border-blue-600 ring-1 ring-blue-600'
                      : 'border-slate-200'
                  }`}
                >
                  <div className="space-y-1">
                    <div className="flex items-start justify-between gap-2">
                      <h3 className="text-sm font-semibold text-slate-900">
                        {tier.provider}
                      </h3>
                      {tier.recommendedForV1 && (
                        <span className="text-xs font-semibold text-blue-700 whitespace-nowrap shrink-0">
                          Recommended
                        </span>
                      )}
                    </div>
                    <div className="text-xs text-slate-500">{tier.tierLabel}</div>
                    <div className="font-mono text-xs font-semibold text-slate-900 tabular-nums pt-1">
                      {tier.monthlyBaseUsd}
                    </div>
                    <div className="font-mono text-[11px] text-slate-500 tabular-nums">
                      {tier.containerShareModel}
                    </div>
                  </div>

                  <div className="space-y-2.5 text-xs border-t border-slate-100 pt-3">
                    <div>
                      <div className="font-semibold text-emerald-700 mb-1">
                        Pros
                      </div>
                      <ul className="space-y-1 text-slate-600 list-disc pl-4">
                        {tier.pros.map((p) => (
                          <li key={p}>{p}</li>
                        ))}
                      </ul>
                    </div>
                    <div>
                      <div className="font-semibold text-amber-700 mb-1">
                        Cons
                      </div>
                      <ul className="space-y-1 text-slate-600 list-disc pl-4">
                        {tier.cons.map((c) => (
                          <li key={c}>{c}</li>
                        ))}
                      </ul>
                    </div>
                  </div>
                </div>
              ))}
            </div>

            <div className="rounded-xl border border-slate-200 bg-white overflow-hidden">
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-5 py-3 bg-slate-50/70">
                <h3 className="text-sm font-semibold text-slate-900">
                  Per-Variant Monthly Cost Share (Balanced Agent Worker Caps)
                </h3>
                <div
                  role="group"
                  aria-label="Per-variant cost table tier"
                  className="inline-flex items-center gap-1 p-1 bg-slate-200/70 rounded-lg"
                >
                  <button
                    type="button"
                    onClick={() => setCostTier('stdlib')}
                    aria-pressed={costTier === 'stdlib'}
                    className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                      costTier === 'stdlib'
                        ? 'bg-white text-slate-900 shadow-sm'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    Stdlib (4)
                  </button>
                  <button
                    type="button"
                    onClick={() => setCostTier('production')}
                    aria-pressed={costTier === 'production'}
                    className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                      costTier === 'production'
                        ? 'bg-white text-slate-900 shadow-sm'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    Production (5)
                  </button>
                </div>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-slate-200 text-xs font-semibold text-slate-600">
                      <th className="py-2.5 px-5">Runtime &amp; Variant</th>
                      <th className="py-2.5 px-4 text-right">Containers</th>
                      <th className="py-2.5 px-4 text-right">Memory Cap</th>
                      <th className="py-2.5 px-4 text-right">
                        Density (1 GB VPS)
                      </th>
                      <th className="py-2.5 px-4 text-right">
                        Entry $5/mo VPS Share
                      </th>
                      <th className="py-2.5 px-5 text-right">
                        4 GB Hetzner Share
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 text-xs">
                    {costRows.map((rt) => {
                      const phpVariant =
                        rt.variantId === 'php-fpm-nginx'
                          ? 'php-fpm-nginx'
                          : 'php-frankenphp';
                      const est = calculateStackMonthlyCost([rt.id], 'balanced-api', {
                        tier: rt.tier,
                        phpProductionVariant: phpVariant,
                      });
                      const cap =
                        rt.tier === 'stdlib'
                          ? HOSTING_USE_CASES['balanced-api'].memoryCap[rt.id]
                          : HOSTING_USE_CASES['balanced-api'].productionMemoryCap[
                              rt.variantId as Exclude<VariantId, typeof rt.id>
                            ].total;

                      return (
                        <tr key={rt.variantId} className="h-10">
                          <td className="py-2 px-5 font-medium text-slate-900 whitespace-nowrap">
                            {rt.name} · {rt.frameworkName}
                          </td>
                          <td className="py-2 px-4 text-right font-mono tabular-nums text-slate-700">
                            {rt.containerCount}x
                          </td>
                          <td className="py-2 px-4 text-right font-mono tabular-nums text-slate-700">
                            {cap}
                          </td>
                          <td className="py-2 px-4 text-right font-mono tabular-nums text-slate-700">
                            {est.maxCopiesOn1GbVps} stacks
                          </td>
                          <td className="py-2 px-4 text-right font-mono tabular-nums font-semibold text-slate-900">
                            ${est.entryVpsMonthlyShareUsd.toFixed(2)} / mo
                          </td>
                          <td className="py-2 px-5 text-right font-mono tabular-nums text-slate-700">
                            ${est.hetzner4GbMonthlyShareUsd.toFixed(2)} / mo
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        </section>
      )}

      {activeTab === 'agile' && (
        <section className="space-y-5">
          {agileSteps.map((step) => (
            <div
              key={step.sprint}
              className="rounded-xl border border-slate-200 bg-white p-6 space-y-4"
            >
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <div className="space-y-0.5">
                  <div className="text-xs font-mono text-slate-500">
                    {step.sprint} · Recommended Mode: {step.mode} · {step.status}
                  </div>
                  <h2 className="text-lg font-semibold text-slate-900">
                    {step.title}
                  </h2>
                </div>
              </div>

              <ul className="text-sm text-slate-600 space-y-1.5 list-disc pl-5">
                {step.deliverables.map((d) => (
                  <li key={d}>{d}</li>
                ))}
              </ul>

              {step.status !== 'Complete' && (
                <div className="border-t border-slate-100 pt-4 space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold text-slate-700">
                      AI Studio Next Prompt (Mode: {step.mode})
                    </span>
                    <button
                      type="button"
                      onClick={() => handleCopy(step.sprint, step.aiStudioPrompt)}
                      className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0"
                    >
                      {copiedKey === step.sprint ? (
                        <Check
                          className="h-3.5 w-3.5 text-emerald-600"
                          aria-hidden="true"
                        />
                      ) : (
                        <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                      )}
                      <span>
                        {copiedKey === step.sprint
                          ? 'Copied Prompt'
                          : 'Copy Prompt'}
                      </span>
                    </button>
                  </div>
                  <pre className="rounded-lg bg-slate-900 text-slate-100 font-mono text-xs p-3.5 whitespace-pre-wrap leading-relaxed">
                    {step.aiStudioPrompt}
                  </pre>
                </div>
              )}
            </div>
          ))}
        </section>
      )}

      {activeTab === 'repo' && (
        <section className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          <div className="lg:col-span-3 rounded-xl border border-slate-200 bg-white p-2 space-y-1">
            {loadingDocs && docs.length === 0 ? (
              <div className="p-3 text-xs text-slate-500">
                Loading repository files...
              </div>
            ) : (
              docs.map((doc) => (
                <button
                  key={doc.id}
                  type="button"
                  onClick={() => setSelectedDocId(doc.id)}
                  className={`w-full text-left rounded-lg px-3 py-2 text-xs font-medium transition-colors ${
                    activeDoc?.id === doc.id
                      ? 'bg-blue-50 text-blue-700 font-semibold'
                      : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
                  }`}
                >
                  <div>{doc.title}</div>
                  <div className="font-mono text-[11px] text-slate-400 mt-0.5 truncate">
                    {doc.path}
                  </div>
                </button>
              ))
            )}
          </div>

          <div className="lg:col-span-9 rounded-xl border border-slate-200 bg-white overflow-hidden">
            {activeDoc ? (
              <>
                <div className="flex items-center justify-between border-b border-slate-200 px-4 py-3 bg-slate-50/70">
                  <span className="font-mono text-xs font-semibold text-slate-700">
                    {activeDoc.path}
                  </span>
                  <button
                    type="button"
                    onClick={() => handleCopy(activeDoc.id, activeDoc.content)}
                    className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0"
                  >
                    {copiedKey === activeDoc.id ? (
                      <Check
                        className="h-3.5 w-3.5 text-emerald-600"
                        aria-hidden="true"
                      />
                    ) : (
                      <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                    )}
                    <span>
                      {copiedKey === activeDoc.id ? 'Copied' : 'Copy Markdown'}
                    </span>
                  </button>
                </div>
                <pre className="p-5 text-xs sm:text-sm font-mono text-slate-800 whitespace-pre-wrap leading-relaxed overflow-x-auto max-h-[600px]">
                  {activeDoc.content}
                </pre>
              </>
            ) : (
              <div className="p-6 text-sm text-slate-500">
                Select a repository documentation file to inspect its contents.
              </div>
            )}
          </div>
        </section>
      )}
    </div>
  );
}
