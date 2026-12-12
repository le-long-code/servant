'use client';

import React, { useState } from 'react';
import { Check, Copy, Download, FileText, X } from 'lucide-react';

interface PrMarkdownModalProps {
  title: string;
  markdown: string;
  filename: string;
  onClose: () => void;
}

export default function PrMarkdownModal({
  title,
  markdown,
  filename,
  onClose,
}: PrMarkdownModalProps) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(markdown);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Ignore clipboard failure
    }
  };

  const handleDownload = () => {
    const blob = new Blob([markdown], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    link.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="pr-markdown-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4"
    >
      <div className="w-full max-w-4xl rounded-xl border border-slate-200 bg-white overflow-hidden flex flex-col max-h-[85vh]">
        <div className="flex items-center justify-between gap-4 border-b border-slate-200 px-5 py-4 bg-slate-50">
          <div className="flex items-center gap-2 min-w-0">
            <FileText className="h-4 w-4 text-blue-600 shrink-0" aria-hidden="true" />
            <h2
              id="pr-markdown-title"
              className="text-sm sm:text-base font-semibold text-slate-900 truncate"
            >
              {title}
            </h2>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={handleCopy}
              className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0"
            >
              {copied ? (
                <Check className="h-3.5 w-3.5 text-emerald-600" aria-hidden="true" />
              ) : (
                <Copy className="h-3.5 w-3.5" aria-hidden="true" />
              )}
              <span>{copied ? 'Copied' : 'Copy Markdown'}</span>
            </button>
            <button
              type="button"
              onClick={handleDownload}
              className="inline-flex items-center gap-1.5 rounded-md bg-slate-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-slate-800 whitespace-nowrap shrink-0"
            >
              <Download className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Download .md</span>
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close Markdown preview"
              className="rounded-md p-1.5 text-slate-500 hover:bg-slate-200/70 hover:text-slate-900"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
        </div>

        <div className="p-5 overflow-y-auto space-y-3">
          <p className="text-xs text-slate-500">
            Paste directly into a GitHub Pull Request comment or save as a release artifact. Variants exceeding +10% p50 latency or RSS memory against pinned baselines are flagged automatically.
          </p>
          <pre className="rounded-lg bg-slate-900 text-slate-100 font-mono text-xs leading-relaxed p-4 overflow-x-auto whitespace-pre">
            <code>{markdown}</code>
          </pre>
        </div>
      </div>
    </div>
  );
}
