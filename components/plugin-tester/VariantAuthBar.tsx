'use client';

import React from 'react';
import {
  AlertCircle,
  Check,
  Copy,
  Play,
  RefreshCw,
  RotateCcw,
} from 'lucide-react';
import type { VariantId } from '@/lib/servant-types';
import type { AuthMode, VariantMeta } from './types';

interface VariantAuthBarProps {
  variants: VariantMeta[];
  selectedVariant: VariantId;
  activeVariantMeta: VariantMeta | null;
  authMode: AuthMode;
  isHostSupported: boolean;
  busyAction: string | null;
  copiedCmd: boolean;
  errorMsg: string | null;
  onSelectVariant: (variantId: VariantId) => void;
  onSetAuthMode: (mode: AuthMode) => void;
  onCopyCommand: (cmd: string) => void;
  onRunAction: (actionKey: string, payload: Record<string, unknown>) => void;
}

export default function VariantAuthBar({
  variants,
  selectedVariant,
  activeVariantMeta,
  authMode,
  isHostSupported,
  busyAction,
  copiedCmd,
  errorMsg,
  onSelectVariant,
  onSetAuthMode,
  onCopyCommand,
  onRunAction,
}: VariantAuthBarProps) {
  return (
    <>
      {/* Header & Top Actions */}
      <section className="flex flex-wrap items-end justify-between gap-4">
        <div className="space-y-1.5 max-w-3xl">
          <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-slate-900 [text-wrap:balance]">
            Admin Plugin Manager Tester
          </h1>
          <p className="text-sm sm:text-base text-slate-600 leading-relaxed">
            Test ZIP upload validation, <code className="font-mono text-xs bg-slate-100 px-1.5 py-0.5 rounded">ADMIN_TOKEN</code> Bearer auth, lifecycle activation, and <code className="font-mono text-xs bg-slate-100 px-1.5 py-0.5 rounded">/p/:pluginId/*</code> routing against live template servers or inspect contract ZIPs.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 max-w-full">
          <button
            type="button"
            disabled={!isHostSupported || busyAction !== null}
            onClick={() => onRunAction('smoke-suite', { action: 'smoke-suite' })}
            className="inline-flex items-center gap-2 rounded-lg bg-blue-600 px-4 py-2 text-xs sm:text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0"
          >
            <Play className="h-3.5 w-3.5" aria-hidden="true" />
            <span>
              {busyAction === 'smoke-suite' ? 'Running Smoke Suite...' : 'Run Full Smoke Suite'}
            </span>
          </button>

          <button
            type="button"
            disabled={!isHostSupported || busyAction !== null}
            onClick={() => onRunAction('list', { action: 'list' })}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs sm:text-sm font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap shrink-0"
          >
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Refresh Registry</span>
          </button>

          <button
            type="button"
            disabled={!isHostSupported || busyAction !== null}
            onClick={() => onRunAction('reset', { action: 'reset' })}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs sm:text-sm font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap shrink-0"
          >
            <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Reset Sandbox</span>
          </button>
        </div>
      </section>

      {/* Target Variant & Auth Selector Bar */}
      <section className="rounded-xl border border-slate-200 bg-white p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="space-y-1">
            <div className="text-sm font-semibold text-slate-900">
              Target Template Server (All 9 Variants)
            </div>
            <div className="text-xs text-slate-500 font-mono">
              {activeVariantMeta
                ? `${activeVariantMeta.runtimeEnum} · ${activeVariantMeta.hostReason}`
                : 'Loading host capabilities...'}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 min-w-0">
            <span className="text-xs font-medium text-slate-600 whitespace-nowrap">
              Auth Mode:
            </span>
            <div
              role="group"
              aria-label="Bearer token simulation mode"
              className="inline-flex flex-wrap items-center gap-1 p-1 bg-slate-100 rounded-lg max-w-full"
            >
              {(
                [
                  { id: 'valid', label: 'Valid Token' },
                  { id: 'missing', label: 'No Auth (401)' },
                  { id: 'invalid', label: 'Wrong Token (401)' },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => onSetAuthMode(opt.id)}
                  aria-pressed={authMode === opt.id}
                  className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                    authMode === opt.id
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

        <div className="grid grid-cols-1 sm:grid-cols-3 lg:grid-cols-5 gap-2">
          {variants.map((v) => {
            const active = v.variantId === selectedVariant;
            return (
              <button
                key={v.variantId}
                type="button"
                onClick={() => onSelectVariant(v.variantId)}
                aria-pressed={active}
                className={`rounded-lg border px-3 py-2.5 text-left transition-colors ${
                  active
                    ? 'border-blue-600 bg-blue-50/70 text-slate-900'
                    : 'border-slate-200 bg-white text-slate-700 hover:border-slate-300'
                }`}
              >
                <div className="text-xs font-semibold truncate">{v.variantId}</div>
                <div className="text-[11px] text-slate-500 mt-0.5 truncate">
                  {v.hostSupported ? 'Live Host Sandbox' : 'Docker Smoke Only'}
                </div>
              </button>
            );
          })}
        </div>

        {!isHostSupported && activeVariantMeta && (
          <div className="rounded-lg border border-amber-200 bg-amber-50/70 px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs">
            <div className="text-amber-900">
              <strong>Docker Runtime Required for Live Execution:</strong>{' '}
              <span className="text-amber-800">
                Inspect ZIP manifests below in-browser, or run the full container lifecycle check locally:
              </span>{' '}
              <code className="font-mono bg-white/80 border border-amber-200 px-1.5 py-0.5 rounded text-amber-950">
                {activeVariantMeta.dockerCommand}
              </code>
            </div>
            <button
              type="button"
              onClick={() => onCopyCommand(activeVariantMeta.dockerCommand)}
              className="inline-flex items-center gap-1.5 rounded-md border border-amber-300 bg-white px-2.5 py-1 text-xs font-medium text-amber-900 hover:bg-amber-50 whitespace-nowrap shrink-0"
            >
              {copiedCmd ? (
                <Check className="h-3.5 w-3.5 text-emerald-600" aria-hidden="true" />
              ) : (
                <Copy className="h-3.5 w-3.5" aria-hidden="true" />
              )}
              <span>{copiedCmd ? 'Copied' : 'Copy Command'}</span>
            </button>
          </div>
        )}

        {errorMsg && (
          <div
            role="alert"
            className="rounded-lg border border-red-200 bg-red-50 px-4 py-2.5 text-xs text-red-800 flex items-center gap-2"
          >
            <AlertCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span>{errorMsg}</span>
          </div>
        )}
      </section>
    </>
  );
}
