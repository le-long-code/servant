'use client';

import React, { useMemo, useState } from 'react';
import { ArrowLeftRight, Check, Copy, Download, RotateCcw } from 'lucide-react';
import {
  calculateCodeMetrics,
  getTemplatesByTier,
  getVariantTemplate,
  resolveVariantId,
} from '@/lib/servant-catalog';
import type {
  PhpProductionVariant,
  RuntimeId,
  TemplateFile,
  TemplateTier,
  VariantId,
} from '@/lib/servant-types';

interface TemplatesViewProps {
  selectedRuntime: RuntimeId;
  onSelectRuntime: (id: RuntimeId) => void;
  templateTier: TemplateTier;
  onSelectTier: (tier: TemplateTier) => void;
  phpProdVariant: PhpProductionVariant;
  onSelectPhpProdVariant: (variant: PhpProductionVariant) => void;
  customCodeMap: Partial<Record<VariantId, string>>;
  onUpdateCustomCode: (variantId: VariantId, code: string) => void;
  onResetCustomCode: (variantId: VariantId) => void;
  onGoToCoolify: (
    runtimeId: RuntimeId,
    tier: TemplateTier,
    phpProdVariant: PhpProductionVariant
  ) => void;
}

export default function TemplatesView({
  selectedRuntime,
  onSelectRuntime,
  templateTier,
  onSelectTier,
  phpProdVariant,
  onSelectPhpProdVariant,
  customCodeMap,
  onUpdateCustomCode,
  onResetCustomCode,
  onGoToCoolify,
}: TemplatesViewProps) {
  const [selectedFileId, setSelectedFileId] = useState<TemplateFile['id']>('server');
  const [showComparison, setShowComparison] = useState(true);
  const [copied, setCopied] = useState(false);

  const visibleTemplates = useMemo(
    () => getTemplatesByTier(templateTier, phpProdVariant),
    [templateTier, phpProdVariant]
  );

  const activeVariantId = useMemo(
    () => resolveVariantId(selectedRuntime, templateTier, phpProdVariant),
    [selectedRuntime, templateTier, phpProdVariant]
  );

  const template = useMemo(
    () => getVariantTemplate(activeVariantId),
    [activeVariantId]
  );

  const stdlibBaseline = useMemo(
    () => getVariantTemplate(selectedRuntime),
    [selectedRuntime]
  );

  const prodCounterpart = useMemo(() => {
    const prodId = resolveVariantId(selectedRuntime, 'production', phpProdVariant);
    return getVariantTemplate(prodId);
  }, [selectedRuntime, phpProdVariant]);

  const activeFile = useMemo(() => {
    const found = template.files.find((f) => f.id === selectedFileId);
    return found ?? template.files[0];
  }, [template, selectedFileId]);

  const activeContent =
    activeFile.id === 'server' && customCodeMap[activeVariantId] !== undefined
      ? customCodeMap[activeVariantId]!
      : activeFile.content;

  const isEdited =
    activeFile.id === 'server' &&
    customCodeMap[activeVariantId] !== undefined &&
    customCodeMap[activeVariantId] !== activeFile.content;

  const metrics = useMemo(
    () => calculateCodeMetrics(activeContent),
    [activeContent]
  );

  const serverMetrics = useMemo(() => {
    const srv = template.files.find((f) => f.id === 'server')!;
    const src = customCodeMap[activeVariantId] ?? srv.content;
    return calculateCodeMetrics(src);
  }, [template, customCodeMap, activeVariantId]);

  const stdlibServerMetrics = useMemo(() => {
    const srv = stdlibBaseline.files.find((f) => f.id === 'server')!;
    const src = customCodeMap[stdlibBaseline.variantId] ?? srv.content;
    return calculateCodeMetrics(src);
  }, [stdlibBaseline, customCodeMap]);

  const prodServerMetrics = useMemo(() => {
    const srv = prodCounterpart.files.find((f) => f.id === 'server')!;
    const src = customCodeMap[prodCounterpart.variantId] ?? srv.content;
    return calculateCodeMetrics(src);
  }, [prodCounterpart, customCodeMap]);

  const sampleJsonResponse = useMemo(() => {
    return JSON.stringify(
      {
        service: 'servant',
        runtime:
          template.tier === 'stdlib'
            ? `${template.id}-${template.version.toLowerCase().replace(/\s+/g, '-')}`
            : template.variantId,
        status: 'ok',
        timestamp: '2026-12-12T14:00:00.000Z',
      },
      null,
      2
    );
  }, [template]);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(activeContent);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard fallback ignored
    }
  };

  const handleDownload = () => {
    const blob = new Blob([activeContent], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = activeFile.filename;
    link.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="space-y-8">
      <section className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
        <div className="space-y-1.5 max-w-2xl">
          <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-slate-900 [text-wrap:balance]">
            {templateTier === 'stdlib'
              ? 'Minimal Stdlib Server Templates'
              : 'Production Server Templates'}
          </h1>
          <p className="text-sm sm:text-base text-slate-600 leading-relaxed">
            {templateTier === 'stdlib'
              ? 'Zero-dependency JSON API servers across Node.js 26, Python 3.15, Go 1.27, and PHP 8.6. Toggle to Production to inspect Fastify, FastAPI, Fiber, FrankenPHP, and PHP-FPM + Nginx.'
              : 'Production-hardened variants alongside every stdlib baseline: Fastify 5, FastAPI + Uvicorn, Fiber v2, FrankenPHP worker mode, and multi-container PHP-FPM + Nginx.'}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3 shrink-0">
          <div
            role="group"
            aria-label="Template tier comparison toggle"
            className="inline-flex items-center gap-1 p-1 bg-slate-200/70 rounded-lg"
          >
            <button
              type="button"
              onClick={() => {
                onSelectTier('stdlib');
                setSelectedFileId('server');
              }}
              aria-pressed={templateTier === 'stdlib'}
              className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-blue-600 ${
                templateTier === 'stdlib'
                  ? 'bg-white text-slate-900 shadow-sm'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Stdlib (V1)
            </button>
            <button
              type="button"
              onClick={() => {
                onSelectTier('production');
                setSelectedFileId('server');
              }}
              aria-pressed={templateTier === 'production'}
              className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-blue-600 ${
                templateTier === 'production'
                  ? 'bg-white text-slate-900 shadow-sm'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Production
            </button>
          </div>

          <button
            type="button"
            onClick={() => setShowComparison((prev) => !prev)}
            aria-pressed={showComparison}
            className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-2 text-xs font-medium transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-blue-600 ${
              showComparison
                ? 'border-blue-600 bg-blue-50 text-blue-700'
                : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50'
            }`}
          >
            <ArrowLeftRight className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Compare Stdlib vs. Prod</span>
          </button>

          <button
            type="button"
            onClick={() =>
              onGoToCoolify(selectedRuntime, templateTier, phpProdVariant)
            }
            className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-800 hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-blue-600"
          >
            Configure in Coolify
          </button>
        </div>
      </section>

      {templateTier === 'production' && (
        <section
          aria-label="PHP production architecture pattern"
          className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-slate-200 bg-white px-4 py-3"
        >
          <div className="text-xs text-slate-600">
            <span className="font-semibold text-slate-900">
              PHP 8.6 Production SAPI Pattern:
            </span>{' '}
            Switch between single-binary FrankenPHP (Caddy + Worker) and classic multi-container PHP-FPM + Nginx.
          </div>

          <div
            role="group"
            aria-label="PHP 8.6 production variant"
            className="inline-flex items-center gap-1 p-1 bg-slate-100 rounded-lg"
          >
            <button
              type="button"
              onClick={() => {
                onSelectPhpProdVariant('php-frankenphp');
                onSelectRuntime('php');
                setSelectedFileId('server');
              }}
              aria-pressed={phpProdVariant === 'php-frankenphp'}
              className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                phpProdVariant === 'php-frankenphp'
                  ? 'bg-white text-slate-900 shadow-sm'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              FrankenPHP (Caddy + Worker)
            </button>
            <button
              type="button"
              onClick={() => {
                onSelectPhpProdVariant('php-fpm-nginx');
                onSelectRuntime('php');
                setSelectedFileId('server');
              }}
              aria-pressed={phpProdVariant === 'php-fpm-nginx'}
              className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                phpProdVariant === 'php-fpm-nginx'
                  ? 'bg-white text-slate-900 shadow-sm'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              PHP-FPM + Nginx (2 Containers)
            </button>
          </div>
        </section>
      )}

      <section
        aria-label="Runtime selector"
        className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4"
      >
        {visibleTemplates.map((item) => {
          const srv = item.files.find((f) => f.id === 'server')!;
          const itemSource = customCodeMap[item.variantId] ?? srv.content;
          const itemMetrics = calculateCodeMetrics(itemSource);
          const isSelected = item.id === selectedRuntime;

          return (
            <button
              key={item.variantId}
              type="button"
              onClick={() => {
                onSelectRuntime(item.id);
                setSelectedFileId('server');
              }}
              aria-pressed={isSelected}
              className={`text-left rounded-xl border p-4 transition-colors focus-visible:outline-2 focus-visible:outline-blue-600 ${
                isSelected
                  ? 'border-blue-600 bg-white ring-1 ring-blue-600'
                  : 'border-slate-200 bg-white hover:border-slate-300'
              }`}
            >
              <div className="flex items-baseline justify-between gap-2">
                <span className="text-base font-semibold text-slate-900">
                  {item.name}
                </span>
                <span className="font-mono text-xs font-medium text-slate-500 tabular-nums truncate">
                  {item.frameworkName}
                </span>
              </div>
              <div className="mt-1 text-xs text-slate-500 truncate">
                {item.baseImage} · {item.containerCount} container
                {item.containerCount > 1 ? 's' : ''}
              </div>
              <div className="mt-4 pt-3 border-t border-slate-100 flex items-center justify-between text-xs text-slate-600 font-mono tabular-nums">
                <span>{itemMetrics.nonEmptyLines} LOC</span>
                <span>{itemMetrics.bytes} B</span>
                <span>{item.referenceBenchmark.memoryRssMb} MB</span>
              </div>
            </button>
          );
        })}
      </section>

      {showComparison && (
        <section
          aria-label="Stdlib versus Production comparison"
          className="rounded-xl border border-slate-200 bg-white overflow-hidden"
        >
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-5 py-3 bg-slate-50/70">
            <div>
              <h2 className="text-sm font-semibold text-slate-900">
                Stdlib vs. Production Delta · {stdlibBaseline.name}
              </h2>
              <p className="text-xs text-slate-500">
                Side-by-side overhead from {stdlibBaseline.frameworkName} to{' '}
                {prodCounterpart.frameworkName}
              </p>
            </div>
            {selectedRuntime === 'php' && (
              <div className="flex items-center gap-1 p-1 bg-slate-200/70 rounded-lg">
                <button
                  type="button"
                  onClick={() => onSelectPhpProdVariant('php-frankenphp')}
                  className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                    phpProdVariant === 'php-frankenphp'
                      ? 'bg-white text-slate-900 shadow-sm'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  vs. FrankenPHP
                </button>
                <button
                  type="button"
                  onClick={() => onSelectPhpProdVariant('php-fpm-nginx')}
                  className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                    phpProdVariant === 'php-fpm-nginx'
                      ? 'bg-white text-slate-900 shadow-sm'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  vs. FPM + Nginx
                </button>
              </div>
            )}
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-slate-200 text-slate-500 font-semibold">
                  <th className="py-2.5 px-5">Variant</th>
                  <th className="py-2.5 px-4">Pattern</th>
                  <th className="py-2.5 px-4 text-right">Entry Code</th>
                  <th className="py-2.5 px-4 text-right">p50 Latency</th>
                  <th className="py-2.5 px-4 text-right">Throughput</th>
                  <th className="py-2.5 px-4 text-right">RSS Memory</th>
                  <th className="py-2.5 px-4 text-right">Image Size</th>
                  <th className="py-2.5 px-5 text-right">Coolify Cap</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                <tr
                  className={
                    templateTier === 'stdlib' ? 'bg-blue-50/40 font-medium' : ''
                  }
                >
                  <td className="py-2.5 px-5 text-slate-900 whitespace-nowrap">
                    {stdlibBaseline.frameworkName}
                  </td>
                  <td className="py-2.5 px-4 text-slate-600 whitespace-nowrap">
                    {stdlibBaseline.containerCount} container · Stdlib
                  </td>
                  <td className="py-2.5 px-4 text-right font-mono tabular-nums text-slate-700 whitespace-nowrap">
                    {stdlibServerMetrics.nonEmptyLines} LOC · {stdlibServerMetrics.bytes} B
                  </td>
                  <td className="py-2.5 px-4 text-right font-mono tabular-nums text-slate-700 whitespace-nowrap">
                    {stdlibBaseline.referenceBenchmark.p50Ms} ms
                  </td>
                  <td className="py-2.5 px-4 text-right font-mono tabular-nums text-slate-700 whitespace-nowrap">
                    {stdlibBaseline.referenceBenchmark.requestsPerSec.toLocaleString()} req/s
                  </td>
                  <td className="py-2.5 px-4 text-right font-mono tabular-nums text-slate-900 whitespace-nowrap">
                    {stdlibBaseline.referenceBenchmark.memoryRssMb} MB
                  </td>
                  <td className="py-2.5 px-4 text-right font-mono tabular-nums text-slate-700 whitespace-nowrap">
                    {stdlibBaseline.referenceBenchmark.imageSizeMb} MB
                  </td>
                  <td className="py-2.5 px-5 text-right font-mono tabular-nums text-slate-700 whitespace-nowrap">
                    {stdlibBaseline.defaultMemoryLimit} / {stdlibBaseline.defaultCpuLimit} CPU
                  </td>
                </tr>
                <tr
                  className={
                    templateTier === 'production' ? 'bg-blue-50/40 font-medium' : ''
                  }
                >
                  <td className="py-2.5 px-5 text-slate-900 whitespace-nowrap">
                    {prodCounterpart.frameworkName}
                  </td>
                  <td className="py-2.5 px-4 text-slate-600 whitespace-nowrap">
                    {prodCounterpart.containerCount} container
                    {prodCounterpart.containerCount > 1 ? 's' : ''} · Production
                  </td>
                  <td className="py-2.5 px-4 text-right font-mono tabular-nums text-slate-700 whitespace-nowrap">
                    {prodServerMetrics.nonEmptyLines} LOC · {prodServerMetrics.bytes} B
                  </td>
                  <td className="py-2.5 px-4 text-right font-mono tabular-nums text-slate-700 whitespace-nowrap">
                    {prodCounterpart.referenceBenchmark.p50Ms} ms
                  </td>
                  <td className="py-2.5 px-4 text-right font-mono tabular-nums text-emerald-700 whitespace-nowrap">
                    {prodCounterpart.referenceBenchmark.requestsPerSec.toLocaleString()} req/s
                  </td>
                  <td className="py-2.5 px-4 text-right font-mono tabular-nums text-slate-900 whitespace-nowrap">
                    {prodCounterpart.referenceBenchmark.memoryRssMb} MB
                  </td>
                  <td className="py-2.5 px-4 text-right font-mono tabular-nums text-slate-700 whitespace-nowrap">
                    {prodCounterpart.referenceBenchmark.imageSizeMb} MB
                  </td>
                  <td className="py-2.5 px-5 text-right font-mono tabular-nums text-slate-700 whitespace-nowrap">
                    {prodCounterpart.defaultMemoryLimit} / {prodCounterpart.defaultCpuLimit} CPU
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>
      )}

      <section className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
        <div className="xl:col-span-8 rounded-xl border border-slate-200 bg-white overflow-hidden">
          <div className="flex flex-wrap sm:flex-nowrap items-center justify-between gap-2 border-b border-slate-200 px-4 py-3 bg-slate-50/70">
            <div className="flex items-center gap-1 p-1 bg-slate-200/70 rounded-lg overflow-x-auto min-w-0">
              {template.files.map((file) => {
                const active = activeFile.id === file.id;
                return (
                  <button
                    key={file.id}
                    type="button"
                    onClick={() => setSelectedFileId(file.id)}
                    className={`px-2.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-blue-600 ${
                      active
                        ? 'bg-white text-slate-900 shadow-sm'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    {file.label}
                  </button>
                );
              })}
            </div>

            <div className="flex items-center gap-2 shrink-0">
              {isEdited && (
                <button
                  type="button"
                  onClick={() => onResetCustomCode(activeVariantId)}
                  className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0"
                >
                  <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Reset</span>
                </button>
              )}
              <button
                type="button"
                onClick={handleCopy}
                className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0"
              >
                {copied ? (
                  <Check className="h-3.5 w-3.5 text-emerald-600" aria-hidden="true" />
                ) : (
                  <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                )}
                <span>{copied ? 'Copied' : 'Copy'}</span>
              </button>
              <button
                type="button"
                onClick={handleDownload}
                className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0"
              >
                <Download className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Download</span>
              </button>
            </div>
          </div>

          <div className="flex items-center justify-between px-4 py-2 bg-slate-900 border-b border-slate-800 text-xs text-slate-400 font-mono">
            <span>
              templates/{template.variantId}/{activeFile.filename}
            </span>
            <span className="tabular-nums">
              {metrics.nonEmptyLines} code lines · {metrics.totalLines} total ·{' '}
              {metrics.bytes} bytes
            </span>
          </div>

          {activeFile.id === 'server' ? (
            <div>
              <label htmlFor="server-code-editor" className="sr-only">
                Editable server source code for {template.name} {template.frameworkName}
              </label>
              <textarea
                id="server-code-editor"
                value={activeContent}
                onChange={(e) =>
                  onUpdateCustomCode(activeVariantId, e.target.value)
                }
                spellCheck={false}
                rows={16}
                className="w-full bg-slate-900 text-slate-100 font-mono text-xs sm:text-sm leading-relaxed p-4 focus:outline-none resize-y"
              />
            </div>
          ) : (
            <pre className="bg-slate-900 text-slate-100 font-mono text-xs sm:text-sm leading-relaxed p-4 overflow-x-auto">
              <code>{activeContent}</code>
            </pre>
          )}
        </div>

        <div className="xl:col-span-4 space-y-6">
          <div className="rounded-xl border border-slate-200 bg-white p-5 space-y-4">
            <div>
              <h2 className="text-base font-semibold text-slate-900">
                {template.name} {template.version}
              </h2>
              <p className="text-xs text-slate-500 mt-0.5">{template.ltsNote}</p>
              <p className="text-xs font-medium text-blue-700 mt-1">
                {template.architecturePattern}
              </p>
            </div>

            <p className="text-sm text-slate-600 leading-relaxed">
              {template.summary}
            </p>

            <div className="border-t border-slate-100 pt-4 grid grid-cols-2 gap-y-3 gap-x-4 text-xs">
              <div>
                <div className="text-slate-500">Entry Code</div>
                <div className="font-mono font-semibold text-slate-900 mt-0.5 tabular-nums">
                  {serverMetrics.nonEmptyLines} LOC ({serverMetrics.bytes} B)
                </div>
              </div>
              <div>
                <div className="text-slate-500">Image Footprint</div>
                <div className="font-mono font-semibold text-slate-900 mt-0.5 tabular-nums">
                  {template.referenceBenchmark.imageSizeMb} MB
                </div>
              </div>
              <div>
                <div className="text-slate-500">Reference RSS</div>
                <div className="font-mono font-semibold text-slate-900 mt-0.5 tabular-nums">
                  {template.referenceBenchmark.memoryRssMb} MB
                </div>
              </div>
              <div>
                <div className="text-slate-500">Coolify Cap</div>
                <div className="font-mono font-semibold text-slate-900 mt-0.5 tabular-nums">
                  {template.defaultMemoryLimit} / {template.defaultCpuLimit} CPU
                </div>
              </div>
            </div>

            <div className="border-t border-slate-100 pt-4 space-y-3 text-xs">
              <div>
                <div className="font-semibold text-slate-800 mb-1">Strengths</div>
                <ul className="space-y-1 text-slate-600 list-disc pl-4">
                  {template.pros.map((pro) => (
                    <li key={pro}>{pro}</li>
                  ))}
                </ul>
              </div>
              <div>
                <div className="font-semibold text-slate-800 mb-1">Trade-offs</div>
                <ul className="space-y-1 text-slate-600 list-disc pl-4">
                  {template.cons.map((con) => (
                    <li key={con}>{con}</li>
                  ))}
                </ul>
              </div>
            </div>
          </div>

          <div className="rounded-xl border border-slate-200 bg-white p-5 space-y-3">
            <div className="flex items-center justify-between text-xs">
              <span className="font-semibold text-slate-800">JSON API Contract</span>
              <span className="font-mono text-slate-500">GET / · 200 OK</span>
            </div>
            <pre className="rounded-lg bg-slate-900 text-slate-100 font-mono text-xs p-3 overflow-x-auto">
              <code>{sampleJsonResponse}</code>
            </pre>
          </div>
        </div>
      </section>
    </div>
  );
}
