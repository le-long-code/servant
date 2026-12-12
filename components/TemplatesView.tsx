'use client';

import React, { useMemo, useState } from 'react';
import { Check, Copy, Download, RotateCcw } from 'lucide-react';
import {
  calculateCodeMetrics,
  getRuntimeTemplate,
  RUNTIME_TEMPLATES,
} from '@/lib/servant-catalog';
import type { RuntimeId, TemplateFile } from '@/lib/servant-types';

interface TemplatesViewProps {
  selectedRuntime: RuntimeId;
  onSelectRuntime: (id: RuntimeId) => void;
  customCodeMap: Partial<Record<RuntimeId, string>>;
  onUpdateCustomCode: (runtimeId: RuntimeId, code: string) => void;
  onResetCustomCode: (runtimeId: RuntimeId) => void;
  onGoToCoolify: (runtimeId: RuntimeId) => void;
}

export default function TemplatesView({
  selectedRuntime,
  onSelectRuntime,
  customCodeMap,
  onUpdateCustomCode,
  onResetCustomCode,
  onGoToCoolify,
}: TemplatesViewProps) {
  const [selectedFileId, setSelectedFileId] = useState<TemplateFile['id']>('server');
  const [copied, setCopied] = useState(false);

  const template = useMemo(
    () => getRuntimeTemplate(selectedRuntime),
    [selectedRuntime]
  );

  const activeFile = useMemo(() => {
    const found = template.files.find((f) => f.id === selectedFileId);
    return found ?? template.files[0];
  }, [template, selectedFileId]);

  const activeContent =
    activeFile.id === 'server' && customCodeMap[selectedRuntime] !== undefined
      ? customCodeMap[selectedRuntime]!
      : activeFile.content;

  const isEdited =
    activeFile.id === 'server' &&
    customCodeMap[selectedRuntime] !== undefined &&
    customCodeMap[selectedRuntime] !== activeFile.content;

  const metrics = useMemo(
    () => calculateCodeMetrics(activeContent),
    [activeContent]
  );

  const serverMetrics = useMemo(() => {
    const srv = template.files.find((f) => f.id === 'server')!;
    const src = customCodeMap[selectedRuntime] ?? srv.content;
    return calculateCodeMetrics(src);
  }, [template, customCodeMap, selectedRuntime]);

  const sampleJsonResponse = useMemo(() => {
    return JSON.stringify(
      {
        service: 'servant',
        runtime: `${template.id}-${template.version.toLowerCase().replace(/\s+/g, '-')}`,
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
      <section className="flex flex-col gap-4 md:flex-row md:items-end md:justify-between">
        <div className="space-y-1.5 max-w-2xl">
          <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-slate-900 [text-wrap:balance]">
            Minimal LTS Server Templates
          </h1>
          <p className="text-sm sm:text-base text-slate-600 leading-relaxed">
            Compare zero-dependency JSON API servers across Node.js, Python, Go, and PHP. Every template exposes port 3000 with healthchecks ready for Coolify.
          </p>
        </div>

        <button
          type="button"
          onClick={() => onGoToCoolify(selectedRuntime)}
          className="self-start md:self-auto rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-800 hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-blue-600"
        >
          Configure {template.name} in Coolify
        </button>
      </section>

      <section aria-label="Runtime selector" className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
        {RUNTIME_TEMPLATES.map((item) => {
          const srv = item.files.find((f) => f.id === 'server')!;
          const itemSource = customCodeMap[item.id] ?? srv.content;
          const itemMetrics = calculateCodeMetrics(itemSource);
          const isSelected = item.id === selectedRuntime;

          return (
            <button
              key={item.id}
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
                <span className="font-mono text-xs font-medium text-slate-500 tabular-nums">
                  {item.version}
                </span>
              </div>
              <div className="mt-1 text-xs text-slate-500 truncate">
                {item.baseImage}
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

      <section className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
        <div className="xl:col-span-8 rounded-xl border border-slate-200 bg-white overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-4 py-3 bg-slate-50/70">
            <div className="flex items-center gap-1 p-1 bg-slate-200/70 rounded-lg overflow-x-auto">
              {template.files.map((file) => {
                const active = activeFile.id === file.id;
                return (
                  <button
                    key={file.id}
                    type="button"
                    onClick={() => setSelectedFileId(file.id)}
                    className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-blue-600 ${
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

            <div className="flex items-center gap-2">
              {isEdited && (
                <button
                  type="button"
                  onClick={() => onResetCustomCode(selectedRuntime)}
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
            <span>{activeFile.filename}</span>
            <span className="tabular-nums">
              {metrics.nonEmptyLines} code lines · {metrics.totalLines} total · {metrics.bytes} bytes
            </span>
          </div>

          {activeFile.id === 'server' ? (
            <div>
              <label htmlFor="server-code-editor" className="sr-only">
                Editable server source code for {template.name}
              </label>
              <textarea
                id="server-code-editor"
                value={activeContent}
                onChange={(e) => onUpdateCustomCode(selectedRuntime, e.target.value)}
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
