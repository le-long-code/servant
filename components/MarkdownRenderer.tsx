'use client';

import React, { useState } from 'react';
import { Check, Copy } from 'lucide-react';
import { parseMarkdownBlocks } from '@/lib/docs-catalog';

interface MarkdownRendererProps {
  markdown: string;
}

export function renderInlineSegments(text: string): React.ReactNode[] {
  const parts: React.ReactNode[] = [];
  const tokenRegex = /(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\([^)]+\))/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let keyIdx = 0;

  while ((match = tokenRegex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      parts.push(text.slice(lastIndex, match.index));
    }
    const token = match[0];
    if (token.startsWith('**') && token.endsWith('**')) {
      parts.push(
        <strong key={keyIdx++} className="font-semibold text-slate-900">
          {token.slice(2, -2)}
        </strong>
      );
    } else if (token.startsWith('`') && token.endsWith('`')) {
      parts.push(
        <code
          key={keyIdx++}
          className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[12px] text-slate-800"
        >
          {token.slice(1, -1)}
        </code>
      );
    } else if (token.startsWith('[')) {
      const linkMatch = token.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
      if (linkMatch) {
        const [, label, href] = linkMatch;
        const isExternal = /^https?:\/\//i.test(href);
        parts.push(
          isExternal ? (
            <a
              key={keyIdx++}
              href={href}
              target="_blank"
              rel="noopener noreferrer"
              className="font-medium text-blue-700 underline underline-offset-2 hover:text-blue-800"
            >
              {label}
            </a>
          ) : (
            <span key={keyIdx++} className="font-mono text-xs text-blue-700">
              {label} ({href})
            </span>
          )
        );
      } else {
        parts.push(token);
      }
    }
    lastIndex = match.index + token.length;
  }

  if (lastIndex < text.length) {
    parts.push(text.slice(lastIndex));
  }

  return parts;
}

export default function MarkdownRenderer({ markdown }: MarkdownRendererProps) {
  const [copiedCodeIndex, setCopiedCodeIndex] = useState<number | null>(null);
  const blocks = parseMarkdownBlocks(markdown);

  const handleCopyCode = async (idx: number, code: string) => {
    try {
      await navigator.clipboard.writeText(code);
      setCopiedCodeIndex(idx);
      setTimeout(() => setCopiedCodeIndex(null), 1800);
    } catch {
      // Ignore clipboard failure
    }
  };

  return (
    <div className="space-y-4 text-sm text-slate-700 leading-relaxed">
      {blocks.map((block, idx) => {
        if (block.type === 'hr') {
          return <hr key={idx} className="border-slate-200 my-5" />;
        }

        if (block.type === 'heading') {
          if (block.level === 1) {
            return (
              <h2
                key={idx}
                className="text-xl font-bold tracking-tight text-slate-900 pt-1"
              >
                {renderInlineSegments(block.text)}
              </h2>
            );
          }
          if (block.level === 2) {
            return (
              <h3
                key={idx}
                className="text-base sm:text-lg font-semibold text-slate-900 pt-3 border-t border-slate-100"
              >
                {renderInlineSegments(block.text)}
              </h3>
            );
          }
          return (
            <h4 key={idx} className="text-sm font-semibold text-slate-900 pt-1">
              {renderInlineSegments(block.text)}
            </h4>
          );
        }

        if (block.type === 'paragraph') {
          return <p key={idx}>{renderInlineSegments(block.text)}</p>;
        }

        if (block.type === 'blockquote') {
          return (
            <div
              key={idx}
              className="rounded-lg border border-slate-200 bg-slate-50 px-4 py-3 text-xs sm:text-sm text-slate-700 space-y-1"
            >
              {block.lines.map((line, lIdx) => (
                <p key={lIdx}>{renderInlineSegments(line)}</p>
              ))}
            </div>
          );
        }

        if (block.type === 'list') {
          const ListTag = block.ordered ? 'ol' : 'ul';
          return (
            <ListTag
              key={idx}
              className={`space-y-1.5 pl-5 ${
                block.ordered ? 'list-decimal' : 'list-disc'
              }`}
            >
              {block.items.map((item, iIdx) => (
                <li key={iIdx}>{renderInlineSegments(item)}</li>
              ))}
            </ListTag>
          );
        }

        if (block.type === 'table') {
          return (
            <div
              key={idx}
              className="rounded-lg border border-slate-200 overflow-x-auto"
            >
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50/70 text-slate-600 font-semibold">
                    {block.headers.map((h, hIdx) => (
                      <th key={hIdx} className="py-2.5 px-3.5 whitespace-nowrap">
                        {renderInlineSegments(h)}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {block.rows.map((row, rIdx) => (
                    <tr key={rIdx}>
                      {row.map((cell, cIdx) => (
                        <td key={cIdx} className="py-2 px-3.5 text-slate-700 align-top">
                          {renderInlineSegments(cell)}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          );
        }

        return (
          <div
            key={idx}
            className="rounded-lg border border-slate-800 bg-slate-900 overflow-hidden"
          >
            <div className="flex items-center justify-between border-b border-slate-800 px-3.5 py-2 text-xs text-slate-400">
              <span className="font-mono">{block.language}</span>
              <button
                type="button"
                onClick={() => handleCopyCode(idx, block.code)}
                className="inline-flex items-center gap-1.5 rounded border border-slate-700 bg-slate-800 px-2 py-0.5 text-[11px] font-medium text-slate-200 hover:bg-slate-700 whitespace-nowrap shrink-0"
              >
                {copiedCodeIndex === idx ? (
                  <Check className="h-3 w-3 text-emerald-400" aria-hidden="true" />
                ) : (
                  <Copy className="h-3 w-3" aria-hidden="true" />
                )}
                <span>{copiedCodeIndex === idx ? 'Copied' : 'Copy'}</span>
              </button>
            </div>
            <pre className="p-3.5 text-xs font-mono text-slate-100 overflow-x-auto leading-relaxed">
              <code>{block.code}</code>
            </pre>
          </div>
        );
      })}
    </div>
  );
}
