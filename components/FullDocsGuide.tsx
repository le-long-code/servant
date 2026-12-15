'use client';

import React, { useMemo, useState } from 'react';
import {
  ArrowRight,
  Check,
  Copy,
  Search,
  X,
} from 'lucide-react';
import {
  DOCS_CHAPTERS,
  searchDocumentation,
  type DocChapter,
} from '@/lib/docs-catalog';
import { renderInlineSegments } from './MarkdownRenderer';
import type { NavSection } from './SidebarNav';

interface FullDocsGuideProps {
  onNavigateSection?: (section: NavSection) => void;
  onOpenPluginTab?: () => void;
}

export default function FullDocsGuide({
  onNavigateSection,
  onOpenPluginTab,
}: FullDocsGuideProps) {
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedChapterId, setSelectedChapterId] =
    useState<DocChapter['id']>('getting-started');
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const searchResults = useMemo(
    () => searchDocumentation(searchQuery),
    [searchQuery]
  );

  const activeResult = useMemo(() => {
    const exact = searchResults.find(
      (r) => r.chapter.id === selectedChapterId
    );
    return exact ?? searchResults[0] ?? null;
  }, [searchResults, selectedChapterId]);

  const activeChapter = activeResult?.chapter ?? null;

  const visibleSections = useMemo(() => {
    if (!activeChapter || !activeResult) return [];
    if (!searchQuery.trim()) return activeChapter.sections;
    const matchSet = new Set(activeResult.matchingSectionIds);
    return activeChapter.sections.filter((s) => matchSet.has(s.id));
  }, [activeChapter, activeResult, searchQuery]);

  const handleCopy = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(null), 1800);
      return;
    } catch {
      // Fallback
    }
    try {
      const textarea = document.createElement('textarea');
      textarea.value = text;
      textarea.setAttribute('readonly', '');
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.select();
      if (document.execCommand('copy')) {
        setCopiedKey(key);
        setTimeout(() => setCopiedKey(null), 1800);
      }
      document.body.removeChild(textarea);
    } catch {
      // Ignore
    }
  };

  return (
    <div className="space-y-6">
      {/* Search & Quick Jump Bar */}
      <div className="rounded-xl border border-slate-200 bg-white p-4 flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div className="relative flex-1 max-w-xl">
          <label htmlFor="docs-search-input" className="sr-only">
            Search SERVANT documentation
          </label>
          <Search
            className="h-4 w-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
            aria-hidden="true"
          />
          <input
            id="docs-search-input"
            type="search"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search docs (cloud-init, ADMIN_TOKEN, Fastify...)"
            className="w-full rounded-lg border border-slate-300 bg-white pl-9 pr-9 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none"
          />
          {searchQuery && (
            <button
              type="button"
              onClick={() => setSearchQuery('')}
              aria-label="Clear documentation search"
              className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded p-1 text-slate-400 hover:text-slate-700"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
          <span className="text-slate-500 font-mono tabular-nums whitespace-nowrap">
            {searchResults.length} / {DOCS_CHAPTERS.length} chapters
          </span>
          <div className="flex items-center gap-2 shrink-0">
            {onNavigateSection && (
              <button
                type="button"
                onClick={() => onNavigateSection('coolify')}
                className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-3 py-1.5 font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0"
              >
                <span>Coolify Studio</span>
                <ArrowRight className="h-3 w-3" aria-hidden="true" />
              </button>
            )}
            {onOpenPluginTab && (
              <button
                type="button"
                onClick={onOpenPluginTab}
                className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-3 py-1.5 font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0"
              >
                <span>Plugin Spec</span>
                <ArrowRight className="h-3 w-3" aria-hidden="true" />
              </button>
            )}
          </div>
        </div>
      </div>

      {searchResults.length === 0 ? (
        <div className="rounded-xl border border-slate-200 bg-white p-10 text-center space-y-3">
          <p className="text-sm font-semibold text-slate-900">
            No documentation sections match &ldquo;{searchQuery}&rdquo;
          </p>
          <p className="text-xs text-slate-500 max-w-md mx-auto">
            Try searching for a runtime name (`node`, `python`, `go`, `php`), `cloud-init`, `ADMIN_TOKEN`, `Coolify`, or `/api/benchmark`.
          </p>
          <button
            type="button"
            onClick={() => setSearchQuery('')}
            className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3.5 py-2 text-xs font-medium text-white hover:bg-slate-800"
          >
            Clear Search
          </button>
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          {/* Chapter List */}
          <nav
            aria-label="Documentation chapters"
            className="lg:col-span-3 rounded-xl border border-slate-200 bg-white p-2 space-y-1 lg:sticky lg:top-24"
          >
            {searchResults.map(({ chapter, matchCount }) => {
              const isActive = activeChapter?.id === chapter.id;
              return (
                <button
                  key={chapter.id}
                  type="button"
                  onClick={() => setSelectedChapterId(chapter.id)}
                  aria-current={isActive ? 'true' : undefined}
                  className={`w-full text-left rounded-lg px-3 py-2.5 transition-colors focus-visible:outline-2 focus-visible:outline-blue-600 ${
                    isActive
                      ? 'bg-blue-50 text-blue-700'
                      : 'text-slate-700 hover:bg-slate-100 hover:text-slate-900'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2 text-xs font-semibold">
                    <span className="truncate">
                      {chapter.number}. {chapter.shortTitle}
                    </span>
                    <span className="font-mono text-[11px] text-slate-400 tabular-nums shrink-0">
                      {matchCount}
                    </span>
                  </div>
                  <div className="text-[11px] text-slate-500 mt-0.5 truncate">
                    {chapter.audience}
                  </div>
                </button>
              );
            })}
          </nav>

          {/* Active Chapter Content */}
          {activeChapter && (
            <article className="lg:col-span-9 min-w-0 space-y-6">
              <div className="rounded-xl border border-slate-200 bg-white p-6 space-y-3">
                <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500 font-mono">
                  <span className="font-semibold text-blue-700">
                    Chapter {activeChapter.number}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span>{activeChapter.audience}</span>
                  <span aria-hidden="true">·</span>
                  <span>{activeChapter.updatedAt}</span>
                </div>
                <h2 className="text-xl sm:text-2xl font-bold tracking-tight text-slate-900 [text-wrap:balance]">
                  {activeChapter.title}
                </h2>
                <p className="text-sm text-slate-600 leading-relaxed max-w-3xl">
                  {activeChapter.summary}
                </p>

                <div className="pt-2 border-t border-slate-100 flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs">
                  <span className="text-slate-500 font-medium">On this page:</span>
                  {visibleSections.map((sec) => (
                    <a
                      key={sec.id}
                      href={`#doc-sec-${sec.id}`}
                      className="text-blue-700 hover:underline underline-offset-2 whitespace-nowrap"
                    >
                      {sec.title}
                    </a>
                  ))}
                </div>
              </div>

              {visibleSections.map((section) => (
                <section
                  key={section.id}
                  id={`doc-sec-${section.id}`}
                  className="rounded-xl border border-slate-200 bg-white p-6 space-y-4 scroll-mt-24"
                >
                  <div className="space-y-1.5">
                    <h3 className="text-base sm:text-lg font-semibold text-slate-900">
                      {section.title}
                    </h3>
                    <p className="text-sm text-slate-600 leading-relaxed">
                      {renderInlineSegments(section.summary)}
                    </p>
                  </div>

                  {section.paragraphs.map((para, pIdx) => (
                    <p
                      key={pIdx}
                      className="text-sm text-slate-700 leading-relaxed"
                    >
                      {renderInlineSegments(para)}
                    </p>
                  ))}

                  {section.bullets && section.bullets.length > 0 && (
                    <ul className="space-y-1.5 text-sm text-slate-700 list-disc pl-5 leading-relaxed">
                      {section.bullets.map((bullet, bIdx) => (
                        <li key={bIdx}>{renderInlineSegments(bullet)}</li>
                      ))}
                    </ul>
                  )}

                  {section.table && (
                    <div className="space-y-2">
                      {section.table.caption && (
                        <div className="text-xs font-medium text-slate-500">
                          {section.table.caption}
                        </div>
                      )}
                      <div className="rounded-lg border border-slate-200 overflow-x-auto">
                        <table className="w-full text-left border-collapse text-xs">
                          <thead>
                            <tr className="border-b border-slate-200 bg-slate-50/70 text-slate-600 font-semibold">
                              {section.table.headers.map((header) => (
                                <th
                                  key={header}
                                  className="py-2.5 px-3.5 whitespace-nowrap"
                                >
                                  {header}
                                </th>
                              ))}
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-100">
                            {section.table.rows.map((row, rIdx) => (
                              <tr key={rIdx} className="hover:bg-slate-50/70">
                                {row.map((cell, cIdx) => (
                                  <td
                                    key={cIdx}
                                    className={`py-2.5 px-3.5 align-top ${
                                      cIdx === 0
                                        ? 'font-mono font-semibold text-slate-900 whitespace-nowrap'
                                        : cell.startsWith('/') ||
                                            cell.includes('MB') ||
                                            cell.includes('CPU') ||
                                            cell.includes('ms') ||
                                            cell.includes('alpine') ||
                                            cell.includes('slim') ||
                                            cell.includes('debian') ||
                                            cell.includes('1x') ||
                                            cell.includes('2x')
                                          ? 'text-slate-700 font-mono tabular-nums'
                                          : 'text-slate-700 leading-relaxed'
                                    }`}
                                  >
                                    {renderInlineSegments(cell)}
                                  </td>
                                ))}
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  )}

                  {section.codeBlocks &&
                    section.codeBlocks.map((cb, cIdx) => {
                      const key = `${section.id}-${cIdx}`;
                      return (
                        <div
                          key={key}
                          className="rounded-lg border border-slate-800 bg-slate-900 overflow-hidden"
                        >
                          <div className="flex items-center justify-between gap-2 border-b border-slate-800 px-4 py-2 text-xs text-slate-300">
                            <span className="font-mono font-medium truncate">
                              {cb.label}
                            </span>
                            <button
                              type="button"
                              onClick={() => handleCopy(key, cb.code)}
                              aria-label={`Copy ${cb.label}`}
                              className="inline-flex items-center gap-1.5 rounded border border-slate-700 bg-slate-800 px-2.5 py-1 text-[11px] font-medium text-slate-200 hover:bg-slate-700 whitespace-nowrap shrink-0"
                            >
                              {copiedKey === key ? (
                                <Check
                                  className="h-3 w-3 text-emerald-400"
                                  aria-hidden="true"
                                />
                              ) : (
                                <Copy className="h-3 w-3" aria-hidden="true" />
                              )}
                              <span>
                                {copiedKey === key ? 'Copied' : 'Copy'}
                              </span>
                            </button>
                          </div>
                          <pre className="p-4 text-xs font-mono text-slate-100 overflow-x-auto leading-relaxed">
                            <code>{cb.code}</code>
                          </pre>
                        </div>
                      );
                    })}
                </section>
              ))}
            </article>
          )}
        </div>
      )}
    </div>
  );
}
