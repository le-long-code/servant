import { NextResponse } from 'next/server';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const DOC_FILES = [
  { id: 'readme', title: 'README.md', path: 'README.md' },
  { id: 'plugin-ecosystem', title: 'Dynamic Plugin Ecosystem', path: 'docs/PLUGIN_ECOSYSTEM.md' },
  { id: 'agile', title: 'Agile Plan (AI Studio)', path: 'docs/AGILE_PLAN.md' },
  { id: 'decisions', title: 'Architecture & Pros/Cons', path: 'docs/ARCHITECTURE_DECISIONS.md' },
  { id: 'coolify', title: 'Coolify Deploy Guide', path: 'docs/COOLIFY_DEPLOY.md' },
  { id: 'benchmark', title: 'Benchmarking Methodology', path: 'docs/BENCHMARKING.md' },
  { id: 'contributing', title: 'Contributing', path: 'CONTRIBUTING.md' },
];

export async function GET() {
  const docs = await Promise.all(
    DOC_FILES.map(async (entry) => {
      try {
        const content = await readFile(path.join(process.cwd(), entry.path), 'utf8');
        return { ...entry, content };
      } catch {
        return { ...entry, content: `# ${entry.title}\n\nFile not found.` };
      }
    })
  );

  return NextResponse.json({ docs });
}
