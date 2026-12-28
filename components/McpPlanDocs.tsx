'use client';

import React, { useEffect, useState } from 'react';
import { Check, Copy, RotateCcw } from 'lucide-react';
import {
  computeMcpPlanProgress,
  getMcpConversationPlan,
  getMcpLanguageSpecs,
  MCP_CORE_TOOLS,
  MCP_ENDPOINT_PATH,
  MCP_HEADER_SPECS,
  MCP_JSONRPC_REQUEST_EXAMPLE,
  MCP_PROGRESS_STORAGE_KEY,
  MCP_PROTOCOL_REVISION,
  MCP_SECURITY_RULES,
  parseCompletedMcpSteps,
  toggleMcpStepCompletion,
  type McpModeFilter,
} from '@/lib/mcp-plan';
import type { RuntimeId } from '@/lib/servant-types';

const RUNTIME_FILTERS: { id: RuntimeId | 'all'; label: string }[] = [
  { id: 'all', label: 'All (4)' },
  { id: 'node', label: 'Node.js 26' },
  { id: 'python', label: 'Python 3.15' },
  { id: 'go', label: 'Go 1.27' },
  { id: 'php', label: 'PHP 8.6' },
];

const MODE_FILTERS: { id: McpModeFilter; label: string }[] = [
  { id: 'all', label: 'All (6)' },
  { id: 'Plan', label: 'Plan (1)' },
  { id: 'Build', label: 'Build (5)' },
];

interface McpPlanDocsProps {
  onOpenAgileTab?: () => void;
  onOpenRepoAgileDoc?: () => void;
}

export default function McpPlanDocs({
  onOpenAgileTab,
  onOpenRepoAgileDoc,
}: McpPlanDocsProps) {
  const [runtimeFilter, setRuntimeFilter] = useState<RuntimeId | 'all'>('all');
  const [modeFilter, setModeFilter] = useState<McpModeFilter>('all');
  const [completedSteps, setCompletedSteps] = useState<number[]>([]);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    queueMicrotask(() => {
      if (!active) return;
      try {
        const stored = localStorage.getItem(MCP_PROGRESS_STORAGE_KEY);
        setCompletedSteps(parseCompletedMcpSteps(stored));
      } catch {
        // Ignore unavailable localStorage
      }
    });
    return () => {
      active = false;
    };
  }, []);

  const persistCompletedSteps = (next: number[]) => {
    setCompletedSteps(next);
    try {
      localStorage.setItem(MCP_PROGRESS_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // Ignore unavailable localStorage
    }
  };

  const handleToggleStep = (stepNumber: number) => {
    persistCompletedSteps(toggleMcpStepCompletion(completedSteps, stepNumber));
  };

  const handleResetProgress = () => {
    persistCompletedSteps([]);
  };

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

  const languageSpecs = getMcpLanguageSpecs(runtimeFilter);
  const conversations = getMcpConversationPlan(modeFilter);
  const progress = computeMcpPlanProgress(completedSteps);

  return (
    <div className="space-y-10">
      {/* Section 1: Stateless Streamable HTTP MCP Contract */}
      <section className="space-y-5">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="space-y-1.5 max-w-3xl">
            <div className="text-xs font-mono text-slate-600 tabular-nums">
              Sprint 8 (V2.4) · POST {MCP_ENDPOINT_PATH} · Revision {MCP_PROTOCOL_REVISION} · Stateless JSON-RPC 2.0
            </div>
            <h2 className="text-lg font-semibold text-slate-900 [text-wrap:balance]">
              01. Unified Stateless Streamable HTTP Contract (All 9 Servers)
            </h2>
            <p className="text-sm text-slate-600 leading-relaxed">
              Every SERVANT runtime exposes a single stateless{' '}
              <code className="font-mono text-xs bg-slate-100 px-1.5 py-0.5 rounded text-slate-900">
                POST /mcp
              </code>{' '}
              endpoint protected by a separate fail-closed{' '}
              <code className="font-mono text-xs bg-slate-100 px-1.5 py-0.5 rounded text-slate-900">
                MCP_TOKEN
              </code>
              . Stateless request handling removes sticky-session requirements across Coolify Traefik proxies, multi-worker Uvicorn, PHP CLI, and PHP-FPM + Nginx.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-3 shrink-0 text-xs font-medium">
            {onOpenAgileTab && (
              <button
                type="button"
                onClick={onOpenAgileTab}
                className="text-blue-700 hover:text-blue-800 hover:underline underline-offset-4 whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 rounded"
              >
                View Sprint Roadmap
              </button>
            )}
            {onOpenRepoAgileDoc && (
              <button
                type="button"
                onClick={onOpenRepoAgileDoc}
                className="text-slate-700 hover:text-slate-900 hover:underline underline-offset-4 whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 rounded"
              >
                Open AGILE_PLAN.md
              </button>
            )}
          </div>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-stretch">
          <div className="lg:col-span-5 rounded-xl border border-slate-200 bg-white overflow-hidden flex flex-col">
            <div className="flex items-center justify-between gap-2 border-b border-slate-200 px-4 py-3 bg-slate-50/70">
              <span className="font-mono text-xs font-semibold text-slate-700 whitespace-nowrap">
                POST {MCP_ENDPOINT_PATH} — JSON-RPC 2.0
              </span>
              <button
                type="button"
                onClick={() => handleCopy('mcp-envelope', MCP_JSONRPC_REQUEST_EXAMPLE)}
                aria-label="Copy sample MCP JSON-RPC request"
                className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
              >
                {copiedKey === 'mcp-envelope' ? (
                  <Check className="h-3.5 w-3.5 text-emerald-600" aria-hidden="true" />
                ) : (
                  <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                )}
                <span>{copiedKey === 'mcp-envelope' ? 'Copied' : 'Copy JSON'}</span>
              </button>
            </div>
            <pre className="p-4 bg-slate-900 text-slate-100 font-mono text-xs leading-relaxed whitespace-pre overflow-x-auto flex-1">
              {MCP_JSONRPC_REQUEST_EXAMPLE}
            </pre>
          </div>

          <div className="lg:col-span-7 grid grid-cols-1 sm:grid-cols-2 gap-4">
            {MCP_SECURITY_RULES.map((rule) => (
              <div
                key={rule.id}
                className="rounded-xl border border-slate-200 bg-white p-4 space-y-1.5"
              >
                <div className="text-xs font-mono text-slate-500 tabular-nums">
                  HTTP / Policy · {rule.statusCode}
                </div>
                <h3 className="text-sm font-semibold text-slate-900">
                  {rule.title}
                </h3>
                <p className="text-xs text-slate-600 leading-relaxed">
                  {rule.detail}
                </p>
              </div>
            ))}
          </div>
        </div>

        {/* Headers Table */}
        <div className="rounded-xl border border-slate-200 bg-white overflow-hidden">
          <div className="border-b border-slate-200 px-5 py-3 bg-slate-50/70">
            <h3 className="text-sm font-semibold text-slate-900">
              Streamable HTTP Protocol Headers &amp; Proxy Mirroring
            </h3>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 text-xs font-semibold text-slate-600">
                  <th className="py-2.5 px-5">Header</th>
                  <th className="py-2.5 px-4">Direction</th>
                  <th className="py-2.5 px-4">Requirement</th>
                  <th className="py-2.5 px-5">Purpose</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-xs">
                {MCP_HEADER_SPECS.map((h) => (
                  <tr key={h.name} className="h-10">
                    <td className="py-2.5 px-5 font-mono font-semibold text-blue-700 whitespace-nowrap">
                      {h.name}
                    </td>
                    <td className="py-2.5 px-4 text-slate-700 whitespace-nowrap">
                      {h.direction}
                    </td>
                    <td className="py-2.5 px-4 text-slate-700 whitespace-nowrap">
                      {h.requirement}
                    </td>
                    <td className="py-2.5 px-5 text-slate-600">{h.purpose}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        {/* Core Tools & Auto-Exposed Plugin Tools Table */}
        <div className="rounded-xl border border-slate-200 bg-white overflow-hidden">
          <div className="border-b border-slate-200 px-5 py-3 bg-slate-50/70">
            <h3 className="text-sm font-semibold text-slate-900">
              Core Tools, Read-Only Resources &amp; Auto-Exposed Plugin Tools
            </h3>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 text-xs font-semibold text-slate-600">
                  <th className="py-2.5 px-5">Name / Pattern</th>
                  <th className="py-2.5 px-4">Kind</th>
                  <th className="py-2.5 px-4">Source</th>
                  <th className="py-2.5 px-4">Auth Scope</th>
                  <th className="py-2.5 px-5">Behavior</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-xs">
                {MCP_CORE_TOOLS.map((tool) => (
                  <tr key={tool.name} className="h-10">
                    <td className="py-2.5 px-5 font-mono font-semibold text-slate-900 whitespace-nowrap">
                      {tool.name}
                    </td>
                    <td className="py-2.5 px-4 text-slate-700 whitespace-nowrap">
                      {tool.kind}
                    </td>
                    <td className="py-2.5 px-4 font-mono text-slate-600 whitespace-nowrap">
                      {tool.source}
                    </td>
                    <td className="py-2.5 px-4 text-slate-700 whitespace-nowrap">
                      {tool.authScope}
                    </td>
                    <td className="py-2.5 px-5 text-slate-600">{tool.description}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </section>

      {/* Section 2: 4-Language MCP Adapter Matrix */}
      <section className="border-t border-slate-200 pt-8 space-y-5">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div className="space-y-1.5 max-w-2xl">
            <h2 className="text-lg font-semibold text-slate-900">
              02. Per-Language MCP Implementation Matrix
            </h2>
            <p className="text-sm text-slate-600 leading-relaxed">
              Every language implements stateless{' '}
              <code className="font-mono text-xs bg-slate-100 px-1.5 py-0.5 rounded text-slate-900">
                POST /mcp
              </code>{' '}
              with zero extra runtime dependencies, reusing V2.2 registry sync and isolation boundaries.
            </p>
          </div>

          <div
            role="group"
            aria-label="Filter MCP matrix by language"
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
                  className={`px-2.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 ${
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
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 text-xs font-semibold text-slate-600 bg-slate-50/70">
                  <th className="py-2.5 pl-5 pr-3">Language</th>
                  <th className="py-2.5 px-3">Route Mount</th>
                  <th className="py-2.5 px-3">JSON-RPC Stack</th>
                  <th className="py-2.5 px-3">Plugin Tool Sync</th>
                  <th className="py-2.5 px-3 text-right">Overhead</th>
                  <th className="py-2.5 pl-3 pr-5">Recommended Pattern</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-xs">
                {languageSpecs.map((spec) => (
                  <tr key={spec.runtimeId} className="align-top">
                    <td className="py-3 pl-5 pr-3 font-semibold text-slate-900 whitespace-nowrap">
                      <div>{spec.languageName}</div>
                      <div className="text-[11px] font-normal font-mono text-slate-500 mt-0.5 tabular-nums">
                        {spec.variantsCovered.length} variants
                      </div>
                    </td>
                    <td className="py-3 px-3 font-mono text-slate-700 min-w-[180px]">
                      {spec.routeMount}
                    </td>
                    <td className="py-3 px-3 text-slate-600 min-w-[190px]">
                      {spec.jsonRpcStack}
                    </td>
                    <td className="py-3 px-3 text-slate-600 min-w-[190px]">
                      {spec.pluginToolSync}
                    </td>
                    <td className="py-3 px-3 font-mono text-right text-slate-700 whitespace-nowrap tabular-nums">
                      {spec.imageAndMemoryDelta}
                    </td>
                    <td className="py-3 pl-3 pr-5 font-medium text-slate-900 min-w-[180px]">
                      {spec.recommendedPattern}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {languageSpecs.map((spec) => (
            <article
              key={`${spec.runtimeId}-notes`}
              className="rounded-xl border border-slate-200 bg-white p-5 space-y-3"
            >
              <div className="space-y-0.5">
                <div className="text-xs font-mono text-slate-500">
                  {spec.variantsCovered.join(' · ')}
                </div>
                <h3 className="text-sm font-semibold text-slate-900">
                  {spec.languageName} — Stateless Trade-Offs
                </h3>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-xs border-t border-slate-100 pt-3">
                <div>
                  <div className="font-semibold text-emerald-700 mb-1">Strengths</div>
                  <ul className="space-y-1 text-slate-600 list-disc pl-4">
                    {spec.pros.map((pro) => (
                      <li key={pro}>{pro}</li>
                    ))}
                  </ul>
                </div>
                <div>
                  <div className="font-semibold text-amber-700 mb-1">Watchouts</div>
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

      {/* Section 3: 6-Conversation Google AI Studio Playbook */}
      <section className="border-t border-slate-200 pt-8 space-y-5">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div className="space-y-1.5 max-w-2xl">
            <h2 className="text-lg font-semibold text-slate-900">
              03. Sprint 8 (V2.4) — 6-Conversation Google AI Studio Playbook
            </h2>
            <p className="text-sm text-slate-600 leading-relaxed">
              Execute one vertical slice per AI Studio session. Check off completed slices locally and copy each handoff prompt with its recommended Mode and Gemini 4 model.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-3 shrink-0">
            <div
              role="group"
              aria-label="Filter MCP conversations by AI Studio mode"
              className="inline-flex items-center gap-1 p-1 bg-slate-200/70 rounded-lg"
            >
              {MODE_FILTERS.map((opt) => {
                const active = modeFilter === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => setModeFilter(opt.id)}
                    aria-pressed={active}
                    className={`px-2.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 ${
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
        </div>

        {/* Quiet Progress Bar */}
        <div className="flex flex-wrap items-center justify-between gap-3 py-3 border-y border-slate-200 text-xs">
          <div className="flex items-center gap-3 flex-wrap">
            <span className="font-mono font-semibold text-slate-900 tabular-nums">
              {progress.completed} / {progress.total} conversations completed ({progress.percent}%)
            </span>
            <div
              role="progressbar"
              aria-label="MCP implementation plan progress"
              aria-valuenow={progress.percent}
              aria-valuemin={0}
              aria-valuemax={100}
              className="w-36 h-1.5 rounded-full bg-slate-200 overflow-hidden"
            >
              <div
                className="h-full bg-blue-600 transition-transform duration-200 origin-left"
                style={{ transform: `scaleX(${progress.percent / 100})` }}
              />
            </div>
          </div>

          <button
            type="button"
            onClick={handleResetProgress}
            disabled={progress.completed === 0}
            className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-600 hover:text-slate-900 disabled:text-slate-400 disabled:cursor-not-allowed whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 rounded px-1.5 py-1"
          >
            <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Reset Progress</span>
          </button>
        </div>

        <div className="space-y-4">
          {conversations.map((conv) => {
            const isDone = completedSteps.includes(conv.stepNumber);
            const promptKey = `mcp-conv-${conv.stepNumber}`;
            const checkboxId = `mcp-step-check-${conv.stepNumber}`;

            return (
              <article
                key={conv.stepNumber}
                className={`rounded-xl border p-6 space-y-4 transition-colors ${
                  isDone ? 'border-emerald-200 bg-emerald-50/30' : 'border-slate-200 bg-white'
                }`}
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="space-y-1 min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2 text-xs font-mono text-slate-600 tabular-nums">
                      <span className="font-semibold text-blue-700">
                        Conversation {conv.stepNumber} / 6
                      </span>
                      <span aria-hidden="true">·</span>
                      <span>Mode: {conv.mode}</span>
                      <span aria-hidden="true">·</span>
                      <span>Model: {conv.recommendedModel}</span>
                      {isDone && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="font-semibold text-emerald-700">Completed</span>
                        </>
                      )}
                    </div>
                    <h3 className="text-base sm:text-lg font-semibold text-slate-900">
                      {conv.title}
                    </h3>
                    <div className="text-xs text-slate-500">{conv.scopeLabel}</div>
                  </div>

                  <label
                    htmlFor={checkboxId}
                    className="inline-flex items-center gap-2 text-xs font-medium text-slate-700 cursor-pointer select-none whitespace-nowrap shrink-0 py-1 px-2 rounded-md hover:bg-slate-100"
                  >
                    <input
                      id={checkboxId}
                      type="checkbox"
                      checked={isDone}
                      onChange={() => handleToggleStep(conv.stepNumber)}
                      aria-label={`Mark Conversation ${conv.stepNumber} complete`}
                      className="h-4 w-4 rounded border-slate-300 text-blue-600 focus:ring-blue-600 cursor-pointer"
                    />
                    <span>{isDone ? 'Done' : 'Mark Complete'}</span>
                  </label>
                </div>

                <p className="text-xs text-slate-600 leading-relaxed">
                  <strong className="font-semibold text-slate-800">Model Fit:</strong>{' '}
                  {conv.modelRationale}
                </p>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-6 text-xs pt-2 border-t border-slate-100">
                  <div className="space-y-1.5">
                    <div className="font-semibold text-slate-900">
                      Conversation Deliverables
                    </div>
                    <ul className="space-y-1 text-slate-600 list-disc pl-4">
                      {conv.deliverables.map((item) => (
                        <li key={item}>{item}</li>
                      ))}
                    </ul>
                  </div>
                  <div className="space-y-1.5">
                    <div className="font-semibold text-emerald-800">
                      Verification / Acceptance Criteria
                    </div>
                    <ul className="space-y-1 text-slate-600 list-disc pl-4">
                      {conv.acceptanceCriteria.map((item) => (
                        <li key={item}>{item}</li>
                      ))}
                    </ul>
                  </div>
                </div>

                <div className="border-t border-slate-100 pt-4 space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs text-slate-700">
                      <strong className="font-semibold text-slate-900">
                        Handoff Prompt
                      </strong>{' '}
                      · Mode:{' '}
                      <span className="font-mono text-slate-900">
                        {conv.nextConversationMode}
                      </span>{' '}
                      · Model:{' '}
                      <span className="font-mono text-blue-700">
                        {conv.nextConversationModel}
                      </span>
                    </span>
                    <button
                      type="button"
                      onClick={() => handleCopy(promptKey, conv.nextConversationPrompt)}
                      aria-label={`Copy next prompt for MCP Conversation ${conv.stepNumber}`}
                      className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
                    >
                      {copiedKey === promptKey ? (
                        <Check className="h-3.5 w-3.5 text-emerald-600" aria-hidden="true" />
                      ) : (
                        <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                      )}
                      <span>
                        {copiedKey === promptKey ? 'Copied Prompt' : 'Copy Next Prompt'}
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
      </section>
    </div>
  );
}
