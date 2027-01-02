import { CORE_DOCS_CHAPTERS } from './chapters-core';
import { OPERATIONS_DOCS_CHAPTERS } from './chapters-operations';
import type {
  DocChapter,
  DocChapterSearchResult,
  DocSection,
} from './types-and-references';

export const DOCS_CHAPTERS: DocChapter[] = [
  ...CORE_DOCS_CHAPTERS,
  ...OPERATIONS_DOCS_CHAPTERS,
];

function collectSectionText(section: DocSection): string {
  const parts: string[] = [
    section.title,
    section.summary,
    ...section.paragraphs,
    ...(section.bullets ?? []),
    section.note ?? '',
  ];
  if (section.codeBlocks) {
    for (const cb of section.codeBlocks) {
      parts.push(cb.label, cb.language, cb.code);
    }
  }
  if (section.table) {
    parts.push(section.table.caption ?? '', ...section.table.headers);
    for (const row of section.table.rows) {
      parts.push(...row);
    }
  }
  return parts.join(' ').toLowerCase();
}

export function searchDocumentation(query: string): DocChapterSearchResult[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) {
    return DOCS_CHAPTERS.map((chapter) => ({
      chapter,
      matchingSectionIds: chapter.sections.map((s) => s.id),
      matchCount: chapter.sections.length,
    }));
  }

  const tokens = normalized.split(/\s+/).filter(Boolean);
  const results: DocChapterSearchResult[] = [];

  for (const chapter of DOCS_CHAPTERS) {
    const chapterHeaderText = [
      chapter.title,
      chapter.shortTitle,
      chapter.summary,
      chapter.audience,
      ...chapter.keywords,
    ]
      .join(' ')
      .toLowerCase();

    const matchingSectionIds: string[] = [];

    for (const section of chapter.sections) {
      const sectionText = `${chapterHeaderText} ${collectSectionText(section)}`;
      const allMatch = tokens.every((tok) => sectionText.includes(tok));
      if (allMatch) {
        matchingSectionIds.push(section.id);
      }
    }

    if (matchingSectionIds.length > 0) {
      results.push({
        chapter,
        matchingSectionIds,
        matchCount: matchingSectionIds.length,
      });
    }
  }

  return results;
}

export type MarkdownBlock =
  | { type: 'heading'; level: 1 | 2 | 3 | 4; text: string }
  | { type: 'paragraph'; text: string }
  | { type: 'code'; language: string; code: string }
  | { type: 'list'; ordered: boolean; items: string[] }
  | { type: 'blockquote'; lines: string[] }
  | { type: 'table'; headers: string[]; rows: string[][] }
  | { type: 'hr' };

function isTableSeparatorLine(line: string): boolean {
  return /^\|?(\s*:?-+:?\s*\|)+\s*:?-+:?\s*\|?$/.test(line.trim());
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return trimmed.split('|').map((cell) => cell.trim());
}

export function parseMarkdownBlocks(markdown: string): MarkdownBlock[] {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const blocks: MarkdownBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i++;
      continue;
    }

    // Fenced code block
    if (trimmed.startsWith('```')) {
      const language = trimmed.slice(3).trim() || 'text';
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      blocks.push({ type: 'code', language, code: codeLines.join('\n') });
      continue;
    }

    // Horizontal rule
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      blocks.push({ type: 'hr' });
      i++;
      continue;
    }

    // Heading
    const headingMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (headingMatch) {
      const level = headingMatch[1].length as 1 | 2 | 3 | 4;
      blocks.push({ type: 'heading', level, text: headingMatch[2].trim() });
      i++;
      continue;
    }

    // Table
    if (
      trimmed.includes('|') &&
      i + 1 < lines.length &&
      isTableSeparatorLine(lines[i + 1])
    ) {
      const headers = splitTableRow(trimmed);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].trim().includes('|')) {
        const rowLine = lines[i].trim();
        if (!rowLine) break;
        rows.push(splitTableRow(rowLine));
        i++;
      }
      blocks.push({ type: 'table', headers, rows });
      continue;
    }

    // Blockquote
    if (trimmed.startsWith('>')) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ''));
        i++;
      }
      blocks.push({ type: 'blockquote', lines: quoteLines });
      continue;
    }

    // Unordered or ordered list
    const isUnordered = /^[-*]\s+/.test(trimmed);
    const isOrdered = /^\d+\.\s+/.test(trimmed);
    if (isUnordered || isOrdered) {
      const items: string[] = [];
      const ordered = isOrdered;
      while (i < lines.length) {
        const cur = lines[i].trim();
        if (!cur) break;
        const itemMatch = ordered
          ? cur.match(/^\d+\.\s+(.+)$/)
          : cur.match(/^[-*]\s+(.+)$/);
        if (itemMatch) {
          items.push(itemMatch[1]);
          i++;
        } else if (/^\s{2,}[-*]/.test(lines[i]) && items.length > 0) {
          items[items.length - 1] += ` — ${cur.replace(/^[-*]\s+/, '')}`;
          i++;
        } else if (/^\s{2,}\S/.test(lines[i]) && items.length > 0) {
          items[items.length - 1] += ` ${cur}`;
          i++;
        } else {
          break;
        }
      }
      blocks.push({ type: 'list', ordered, items });
      continue;
    }

    // Paragraph
    const paraLines: string[] = [trimmed];
    i++;
    while (i < lines.length) {
      const nextTrimmed = lines[i].trim();
      if (
        !nextTrimmed ||
        nextTrimmed.startsWith('#') ||
        nextTrimmed.startsWith('```') ||
        nextTrimmed.startsWith('>') ||
        /^(-{3,}|\*{3,}|_{3,})$/.test(nextTrimmed) ||
        /^[-*]\s+/.test(nextTrimmed) ||
        /^\d+\.\s+/.test(nextTrimmed)
      ) {
        break;
      }
      paraLines.push(nextTrimmed);
      i++;
    }
    blocks.push({ type: 'paragraph', text: paraLines.join(' ') });
  }

  return blocks;
}
