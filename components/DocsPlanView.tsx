'use client';

import React, { useState } from 'react';
import { Check, Copy } from 'lucide-react';
import FullDocsGuide from './FullDocsGuide';
import MarkdownRenderer from './MarkdownRenderer';
import McpPlanDocs from './McpPlanDocs';
import PluginEcosystemDocs from './PluginEcosystemDocs';
import type { NavSection } from './SidebarNav';
import { getPluginConversationPlan } from '@/lib/plugin-ecosystem';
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

type DocsTab = 'guide' | 'recommendations' | 'plugins' | 'mcp' | 'agile' | 'repo';

interface DocsPlanViewProps {
  onOpenPluginTester?: () => void;
  onNavigateSection?: (section: NavSection) => void;
}

export default function DocsPlanView({
  onOpenPluginTester,
  onNavigateSection,
}: DocsPlanViewProps) {
  const [activeTab, setActiveTab] = useState<DocsTab>('guide');
  const [costTier, setCostTier] = useState<TemplateTier>('stdlib');
  const [docs, setDocs] = useState<RepoDocItem[]>([]);
  const [selectedDocId, setSelectedDocId] = useState<string>('readme');
  const [repoViewMode, setRepoViewMode] = useState<'rendered' | 'raw'>('rendered');
  const [loadingDocs, setLoadingDocs] = useState(false);
  const [docsError, setDocsError] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const recommendations = getArchitectureRecommendations();
  const hostingTiers = getHostingCostTiers();
  const agileSteps = getAgilePlan();
  const pluginConversations = getPluginConversationPlan();
  const costRows = getTemplatesByTier(costTier);

  const handleTabChange = async (tab: DocsTab) => {
    setActiveTab(tab);
    if (tab !== 'repo' || docs.length > 0 || loadingDocs) return;
    setLoadingDocs(true);
    setDocsError(null);
    try {
      const res = await fetch('/api/docs');
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const data = (await res.json()) as { docs: RepoDocItem[] };
      if (Array.isArray(data.docs)) {
        setDocs(data.docs);
      }
    } catch (err) {
      setDocsError(
        err instanceof Error ? err.message : 'Unable to load repository docs.'
      );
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
      return;
    } catch {
      // Fallback for restricted iframe contexts
    }
    try {
      const textarea = document.createElement('textarea');
      textarea.value = text;
      textarea.setAttribute('readonly', '');
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.select();
      const copied = document.execCommand('copy');
      document.body.removeChild(textarea);
      if (copied) {
        setCopiedKey(key);
        setTimeout(() => setCopiedKey(null), 1800);
      }
    } catch {
      // Ignore copy failure
    }
  };

  return (
    <div className="space-y-8">
      <section className="space-y-5">
        <div className="space-y-1.5 max-w-3xl">
          <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-slate-900 [text-wrap:balance]">
            SERVANT Documentation, VPS Setup &amp; Agile Plan
          </h1>
          <p className="text-sm sm:text-base text-slate-600 leading-relaxed">
            Complete reference across all 9 runtimes, IONOS Ubuntu 26.04 + Docker cloud-init provisioning, Coolify deployment, dynamic ZIP plugins, per-server stateless MCP plans, Studio APIs, and Google AI Studio sprint prompts.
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
            aria-selected={activeTab === 'guide'}
            onClick={() => handleTabChange('guide')}
            className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
              activeTab === 'guide'
                ? 'bg-white text-slate-900 shadow-sm'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            Full Documentation
          </button>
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
            aria-selected={activeTab === 'mcp'}
            onClick={() => handleTabChange('mcp')}
            className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
              activeTab === 'mcp'
                ? 'bg-white text-slate-900 shadow-sm'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            MCP Plan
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

      {activeTab === 'guide' && (
        <FullDocsGuide
          onNavigateSection={onNavigateSection}
          onOpenPluginTab={() => handleTabChange('plugins')}
        />
      )}

      {activeTab === 'plugins' && (
        <PluginEcosystemDocs onOpenPluginTester={onOpenPluginTester} />
      )}

      {activeTab === 'mcp' && (
        <McpPlanDocs
          onOpenAgileTab={() => handleTabChange('agile')}
          onOpenRepoAgileDoc={() => {
            setSelectedDocId('agile');
            void handleTabChange('repo');
          }}
        />
      )}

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
        <section className="space-y-10">
          <div className="rounded-xl border border-slate-200 bg-white overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 px-5 py-3.5 bg-slate-50/70">
              <div className="space-y-0.5">
                <h2 className="text-sm sm:text-base font-semibold text-slate-900">
                  Google AI Studio Model Selection Guide (Gemini 4 &amp; Gemini 3.x)
                </h2>
                <p className="text-xs text-slate-600">
                  Updated for <span className="font-mono text-slate-800">@google/genai ^3.9.0</span> — active flagship, coding, fast-thinking, and specialized Google AI Studio endpoints.
                </p>
              </div>
              <span className="font-mono text-xs font-semibold text-blue-700 whitespace-nowrap shrink-0">
                SDK v3.9.0
              </span>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-slate-200 text-xs font-semibold text-slate-600">
                    <th className="py-2.5 px-5">Model</th>
                    <th className="py-2.5 px-4">API Model ID</th>
                    <th className="py-2.5 px-4">AI Studio Mode</th>
                    <th className="py-2.5 px-5">Best Fit in SERVANT</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 text-xs">
                  <tr className="h-10">
                    <td className="py-2.5 px-5 font-semibold text-slate-900 whitespace-nowrap">
                      Gemini 4 Carbon
                    </td>
                    <td className="py-2.5 px-4 font-mono text-blue-700 whitespace-nowrap">
                      gemini-4-carbon
                    </td>
                    <td className="py-2.5 px-4 font-mono text-slate-700 whitespace-nowrap">
                      Plan
                    </td>
                    <td className="py-2.5 px-5 text-slate-600">
                      Deep architectural design, cross-runtime contracts, root-cause debugging &amp; security auditing.
                    </td>
                  </tr>
                  <tr className="h-10">
                    <td className="py-2.5 px-5 font-semibold text-slate-900 whitespace-nowrap">
                      Gemini 4 Neon
                    </td>
                    <td className="py-2.5 px-4 font-mono text-blue-700 whitespace-nowrap">
                      gemini-4-neon
                    </td>
                    <td className="py-2.5 px-4 font-mono text-slate-700 whitespace-nowrap">
                      Build
                    </td>
                    <td className="py-2.5 px-5 text-slate-600">
                      Complex systems coding: Go wazero WASM, Node worker_threads, FrankenPHP ZTS &amp; Cloud SQL/Auth.
                    </td>
                  </tr>
                  <tr className="h-10">
                    <td className="py-2.5 px-5 font-semibold text-slate-900 whitespace-nowrap">
                      Gemini 4 Hydrogen
                    </td>
                    <td className="py-2.5 px-4 font-mono text-blue-700 whitespace-nowrap">
                      gemini-4-hydrogen
                    </td>
                    <td className="py-2.5 px-4 font-mono text-slate-700 whitespace-nowrap">
                      Build / Plan
                    </td>
                    <td className="py-2.5 px-5 text-slate-600">
                      Fast default model (LOW–XHIGH thinking) for Python/API slices, UI views &amp; release reviews.
                    </td>
                  </tr>
                  <tr className="h-10">
                    <td className="py-2.5 px-5 font-semibold text-slate-900 whitespace-nowrap">
                      Gemini 3.5 Flash Lite
                    </td>
                    <td className="py-2.5 px-4 font-mono text-blue-700 whitespace-nowrap">
                      gemini-3.5-flash-lite
                    </td>
                    <td className="py-2.5 px-4 font-mono text-slate-700 whitespace-nowrap">
                      Build
                    </td>
                    <td className="py-2.5 px-5 text-slate-600">
                      Ultra-low-latency classification and minimal-thinking fast paths (ThinkingLevel.MINIMAL).
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
            <div className="border-t border-slate-100 bg-slate-50/50 px-5 py-3 text-xs text-slate-600 leading-relaxed">
              <strong className="font-semibold text-slate-800">
                Specialized Endpoints:
              </strong>{' '}
              Decisions <span className="font-mono text-slate-800">gemini-decision-1</span> · Agents{' '}
              <span className="font-mono text-slate-800">antigravity-preview-09-2026</span> /{' '}
              <span className="font-mono text-slate-800">deep-research-preview-04-2026</span> · Multimodal{' '}
              <span className="font-mono text-slate-800">gemini-nano-banana-3</span>,{' '}
              <span className="font-mono text-slate-800">gemini-omni-1.2-flash</span>,{' '}
              <span className="font-mono text-slate-800">genie-4</span>,{' '}
              <span className="font-mono text-slate-800">gemini-4-live</span>,{' '}
              <span className="font-mono text-slate-800">gemini-3.8-flash-tts</span>,{' '}
              <span className="font-mono text-slate-800">lyria-3-pro-preview</span>,{' '}
              <span className="font-mono text-slate-800">gemini-embedding-2</span>.
            </div>
          </div>

          <div className="space-y-5">
            <div className="space-y-1.5 max-w-3xl">
              <h2 className="text-lg font-semibold text-slate-900">
                01. Dynamic Plugin System — 6-Conversation Google AI Studio Playbook
              </h2>
              <p className="text-sm text-slate-600 leading-relaxed">
                Scoped into 6 single-conversation vertical slices. Each step specifies the AI Studio Mode, recommended Gemini model, acceptance criteria, and the copy-ready handoff prompt to paste at the end of that session.
              </p>
            </div>

            <div className="space-y-4">
              {pluginConversations.map((conv) => {
                const promptKey = `plugin-conv-${conv.stepNumber}`;
                return (
                  <article
                    key={conv.stepNumber}
                    className="rounded-xl border border-slate-200 bg-white p-6 space-y-4"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="space-y-1">
                        <div className="flex flex-wrap items-center gap-2 text-xs font-mono text-slate-600">
                          <span className="font-semibold text-blue-700">
                            Conversation {conv.stepNumber} / 6
                          </span>
                          <span aria-hidden="true">·</span>
                          <span>{conv.scopeLabel}</span>
                        </div>
                        <h3 className="text-base sm:text-lg font-semibold text-slate-900">
                          {conv.title}
                        </h3>
                      </div>

                      <div className="flex flex-wrap items-center gap-2 text-xs font-mono shrink-0">
                        <span className="rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1 font-semibold text-slate-800">
                          Mode: {conv.mode}
                        </span>
                        <span className="rounded-md border border-blue-200 bg-blue-50 px-2.5 py-1 font-semibold text-blue-800">
                          Model: {conv.recommendedModel}
                        </span>
                      </div>
                    </div>

                    <p className="text-xs text-slate-600 leading-relaxed">
                      <strong className="font-semibold text-slate-800">
                        Model Fit:
                      </strong>{' '}
                      {conv.modelRationale}
                    </p>

                    <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
                      <div className="rounded-lg bg-slate-50 border border-slate-200/80 p-3.5 space-y-1.5">
                        <div className="font-semibold text-slate-900">
                          Conversation Deliverables
                        </div>
                        <ul className="space-y-1 text-slate-600 list-disc pl-4">
                          {conv.deliverables.map((d) => (
                            <li key={d}>{d}</li>
                          ))}
                        </ul>
                      </div>
                      <div className="rounded-lg bg-slate-50 border border-slate-200/80 p-3.5 space-y-1.5">
                        <div className="font-semibold text-emerald-800">
                          Verification / Acceptance Criteria
                        </div>
                        <ul className="space-y-1 text-slate-600 list-disc pl-4">
                          {conv.acceptanceCriteria.map((a) => (
                            <li key={a}>{a}</li>
                          ))}
                        </ul>
                      </div>
                    </div>

                    <div className="border-t border-slate-100 pt-4 space-y-2">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-xs font-semibold text-slate-700">
                          End-of-Conversation Handoff → Next Prompt (Mode:{' '}
                          <span className="font-mono text-slate-900">
                            {conv.nextConversationMode}
                          </span>{' '}
                          · Model:{' '}
                          <span className="font-mono text-blue-700">
                            {conv.nextConversationModel}
                          </span>
                          )
                        </span>
                        <button
                          type="button"
                          onClick={() =>
                            handleCopy(promptKey, conv.nextConversationPrompt)
                          }
                          aria-label={`Copy next prompt for Conversation ${conv.stepNumber}`}
                          className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0"
                        >
                          {copiedKey === promptKey ? (
                            <Check
                              className="h-3.5 w-3.5 text-emerald-600"
                              aria-hidden="true"
                            />
                          ) : (
                            <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                          )}
                          <span>
                            {copiedKey === promptKey
                              ? 'Copied Prompt'
                              : 'Copy Next Prompt'}
                          </span>
                        </button>
                      </div>
                      <pre className="rounded-lg bg-slate-900 text-slate-100 font-mono text-xs p-3.5 whitespace-pre-wrap leading-relaxed">
                        {conv.nextConversationPrompt}
                      </pre>
                    </div>
                  </article>
                );
              })}
            </div>
          </div>

          <div className="border-t border-slate-200 pt-8 space-y-5">
            <div className="space-y-1.5 max-w-3xl">
              <h2 className="text-lg font-semibold text-slate-900">
                02. Overall SERVANT Sprint Roadmap (V1 – V2.4)
              </h2>
              <p className="text-sm text-slate-600 leading-relaxed">
                High-level release milestones with AI Studio Mode and Model assignments for every upcoming sprint.
              </p>
            </div>

            {agileSteps.map((step) => (
              <div
                key={step.sprint}
                className="rounded-xl border border-slate-200 bg-white p-6 space-y-4"
              >
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <div className="space-y-0.5">
                    <div className="text-xs font-mono text-slate-500">
                      {step.sprint} · Mode: {step.mode} · Model: {step.recommendedModel} · {step.status}
                    </div>
                    <h3 className="text-lg font-semibold text-slate-900">
                      {step.title}
                    </h3>
                  </div>
                </div>

                <ul className="text-sm text-slate-600 space-y-1.5 list-disc pl-5">
                  {step.deliverables.map((d) => (
                    <li key={d}>{d}</li>
                  ))}
                </ul>

                {step.status !== 'Complete' && (
                  <div className="border-t border-slate-100 pt-4 space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-slate-700">
                        AI Studio Next Prompt (Mode: {step.mode} · Model: {step.recommendedModel})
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
          </div>
        </section>
      )}

      {activeTab === 'repo' && (
        <section className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          <div className="lg:col-span-3 rounded-xl border border-slate-200 bg-white p-2 space-y-1">
            {loadingDocs && docs.length === 0 ? (
              <div className="p-3 space-y-2">
                <div className="h-9 rounded bg-slate-100 animate-pulse" />
                <div className="h-9 rounded bg-slate-100 animate-pulse" />
                <div className="h-9 rounded bg-slate-100 animate-pulse" />
              </div>
            ) : docsError ? (
              <div role="alert" className="p-3 text-xs text-red-700">
                {docsError}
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
                  <div className="truncate">{doc.title}</div>
                  <div className="font-mono text-[11px] text-slate-400 mt-0.5 truncate">
                    {doc.path}
                  </div>
                </button>
              ))
            )}
          </div>

          <div className="lg:col-span-9 min-w-0 rounded-xl border border-slate-200 bg-white overflow-hidden">
            {activeDoc ? (
              <>
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 px-4 py-3 bg-slate-50/70">
                  <span className="font-mono text-xs font-semibold text-slate-700 truncate">
                    {activeDoc.path}
                  </span>
                  <div className="flex items-center gap-2 shrink-0">
                    {activeDoc.path.endsWith('.md') && (
                      <div
                        role="group"
                        aria-label="Repo document view mode"
                        className="inline-flex items-center gap-1 p-0.5 bg-slate-200/70 rounded-md"
                      >
                        <button
                          type="button"
                          onClick={() => setRepoViewMode('rendered')}
                          aria-pressed={repoViewMode === 'rendered'}
                          className={`px-2 py-1 text-[11px] font-medium rounded transition-colors whitespace-nowrap ${
                            repoViewMode === 'rendered'
                              ? 'bg-white text-slate-900 shadow-sm'
                              : 'text-slate-600 hover:text-slate-900'
                          }`}
                        >
                          Formatted
                        </button>
                        <button
                          type="button"
                          onClick={() => setRepoViewMode('raw')}
                          aria-pressed={repoViewMode === 'raw'}
                          className={`px-2 py-1 text-[11px] font-medium rounded transition-colors whitespace-nowrap ${
                            repoViewMode === 'raw'
                              ? 'bg-white text-slate-900 shadow-sm'
                              : 'text-slate-600 hover:text-slate-900'
                          }`}
                        >
                          Raw
                        </button>
                      </div>
                    )}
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
                        {copiedKey === activeDoc.id ? 'Copied' : 'Copy File'}
                      </span>
                    </button>
                  </div>
                </div>

                {activeDoc.path.endsWith('.md') && repoViewMode === 'rendered' ? (
                  <div className="p-5 sm:p-6 overflow-x-auto max-h-[720px]">
                    <MarkdownRenderer markdown={activeDoc.content} />
                  </div>
                ) : (
                  <pre className="p-5 text-xs sm:text-sm font-mono text-slate-800 whitespace-pre-wrap leading-relaxed overflow-x-auto max-h-[720px]">
                    {activeDoc.content}
                  </pre>
                )}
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
