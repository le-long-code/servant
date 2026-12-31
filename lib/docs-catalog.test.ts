import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CLOUD_INIT_YAML,
  DOCS_CHAPTERS,
  DOCS_PLUGIN_SECURITY_LIMITS,
  DOCUMENTED_VARIANT_IDS,
  parseMarkdownBlocks,
  searchDocumentation,
  STUDIO_API_ENDPOINTS,
} from './docs-catalog';
import { PLUGIN_SECURITY_LIMITS } from './plugin-contract';
import { ALL_TEMPLATES } from './servant-catalog';

test('DOCS_PLUGIN_SECURITY_LIMITS stays in sync with PLUGIN_SECURITY_LIMITS', () => {
  assert.equal(
    DOCS_PLUGIN_SECURITY_LIMITS.MAX_PLUGIN_ZIP_BYTES,
    PLUGIN_SECURITY_LIMITS.MAX_PLUGIN_ZIP_BYTES
  );
  assert.equal(
    DOCS_PLUGIN_SECURITY_LIMITS.MAX_PLUGIN_UNCOMPRESSED_BYTES,
    PLUGIN_SECURITY_LIMITS.MAX_PLUGIN_UNCOMPRESSED_BYTES
  );
  assert.equal(
    DOCS_PLUGIN_SECURITY_LIMITS.MAX_PLUGIN_ENTRY_COUNT,
    PLUGIN_SECURITY_LIMITS.MAX_PLUGIN_ENTRY_COUNT
  );
  assert.equal(
    DOCS_PLUGIN_SECURITY_LIMITS.MAX_COMPRESSION_RATIO,
    PLUGIN_SECURITY_LIMITS.MAX_PLUGIN_COMPRESSION_RATIO
  );
});

test('DOCS_CHAPTERS covers all core chapters and documents every template variant', () => {
  assert.equal(DOCS_CHAPTERS.length, 7);
  for (const ch of DOCS_CHAPTERS) {
    assert.ok(ch.sections.length >= 2, `${ch.id} should have at least 2 sections`);
  }
  assert.ok(DOCS_CHAPTERS.some((c) => c.id === 'client-tutorials'));

  assert.equal(DOCUMENTED_VARIANT_IDS.length, ALL_TEMPLATES.length);
  const runtimesChapter = DOCS_CHAPTERS.find((c) => c.id === 'runtimes');
  assert.ok(runtimesChapter);
  const matrixSection = runtimesChapter.sections.find(
    (s) => s.id === 'nine-variants-matrix'
  );
  assert.ok(matrixSection?.table);
  assert.equal(matrixSection.table.rows.length, ALL_TEMPLATES.length);

  for (const tmpl of ALL_TEMPLATES) {
    const found = matrixSection.table.rows.some((r) => r[0] === tmpl.variantId);
    assert.equal(found, true, `Variant ${tmpl.variantId} missing from runtime docs matrix`);
  }
});

test('CLOUD_INIT_YAML includes essential Ubuntu 26.04 + Docker hardening and tools', () => {
  assert.ok(CLOUD_INIT_YAML.startsWith('#cloud-config'));
  assert.ok(CLOUD_INIT_YAML.includes('PermitRootLogin no'));
  assert.ok(CLOUD_INIT_YAML.includes('ufw allow 443/tcp'));
  assert.ok(CLOUD_INIT_YAML.includes('/etc/docker/daemon.json'));
  assert.ok(CLOUD_INIT_YAML.includes('hyperfine'));
  assert.ok(CLOUD_INIT_YAML.includes('oha'));
});

test('STUDIO_API_ENDPOINTS documents every Next.js API family', () => {
  const paths = new Set(STUDIO_API_ENDPOINTS.map((e) => e.path));
  for (const expected of [
    '/api/benchmark',
    '/api/history',
    '/api/history/ingest',
    '/api/baselines',
    '/api/coolify/webhooks',
    '/api/coolify/deploy',
    '/api/plugins/sandbox',
    '/api/docs',
  ]) {
    assert.equal(paths.has(expected), true, `Missing API doc for ${expected}`);
  }
});

test('searchDocumentation returns all chapters on empty query and filters accurately', () => {
  const all = searchDocumentation('');
  assert.equal(all.length, DOCS_CHAPTERS.length);

  const cloudInitResults = searchDocumentation('cloud-init');
  assert.ok(cloudInitResults.length >= 1);
  assert.equal(cloudInitResults[0].chapter.id, 'vps-cloud-init');

  const wazeroResults = searchDocumentation('wazero');
  assert.ok(wazeroResults.some((r) => r.chapter.id === 'runtimes'));

  const tutorialResults = searchDocumentation('servant-client');
  assert.ok(tutorialResults.some((r) => r.chapter.id === 'client-tutorials'));

  const noMatch = searchDocumentation('nonexistent-xyz-token-999');
  assert.equal(noMatch.length, 0);
});

test('parseMarkdownBlocks parses headings, code fences, lists, blockquotes, and tables', () => {
  const sample = `# Title

Intro paragraph with **bold** and \`code\`.

---

> A helpful note.

- First item
- Second item

| Col A | Col B |
| :--- | :--- |
| One | Two |

\`\`\`bash
echo "hello"
\`\`\``;

  const blocks = parseMarkdownBlocks(sample);
  assert.equal(blocks[0]?.type, 'heading');
  assert.equal(blocks[1]?.type, 'paragraph');
  assert.equal(blocks[2]?.type, 'hr');
  assert.equal(blocks[3]?.type, 'blockquote');
  assert.equal(blocks[4]?.type, 'list');
  assert.equal(blocks[5]?.type, 'table');
  assert.equal(blocks[6]?.type, 'code');

  if (blocks[5]?.type === 'table') {
    assert.deepEqual(blocks[5].headers, ['Col A', 'Col B']);
    assert.deepEqual(blocks[5].rows, [['One', 'Two']]);
  }
  if (blocks[6]?.type === 'code') {
    assert.equal(blocks[6].language, 'bash');
    assert.equal(blocks[6].code, 'echo "hello"');
  }
});
