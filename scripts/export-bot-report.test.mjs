import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import {
  buildReportMarkdown,
  formatCodeScanningAlerts,
  formatDependabotAlerts,
  redactText,
  tailLines,
  truncateBody,
} from './export-bot-report.mjs';

test('redactText strips DSNs, bearer tokens, GitHub tokens, API keys, and secret env assignments', () => {
  const raw = [
    'connect failed: postgres://servant_admin:supersecret@db:5432/servant',
    'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abcdef1234',
    'token=ghp_1234567890abcdefghijklmnop',
    'pat=github_pat_1234567890abcdefghijklmnopqrstuv',
    'key=AIzaSyDummyKeyValue1234567890',
    'ADMIN_TOKEN=my-secret-value-123',
    'MCP_SECRET: another_secret',
  ].join('\n');

  const safe = redactText(raw);
  assert.equal(safe.includes('supersecret'), false);
  assert.equal(safe.includes('eyJhbGciOiJIUzI1NiJ9'), false);
  assert.equal(safe.includes('ghp_1234567890'), false);
  assert.equal(safe.includes('github_pat_1234567890'), false);
  assert.equal(safe.includes('AIzaSyDummyKeyValue'), false);
  assert.equal(safe.includes('my-secret-value-123'), false);
  assert.equal(safe.includes('another_secret'), false);
  assert.equal(safe.includes('postgres://[REDACTED]'), true);
});

test('tailLines returns the last N lines redacted', () => {
  const text = ['line1', 'line2', 'POSTGRES_PASSWORD=topsecret', 'line4'].join('\n');
  const out = tailLines(text, 2);
  assert.equal(out, 'POSTGRES_PASSWORD=[REDACTED]\nline4');
});

test('tailLines extracts error context and drops Post job cleanup noise', () => {
  const text = [
    'step 1 ok',
    'compiling templates/go',
    'undefined: PgHostBridge',
    '##[error]buildx failed: exit code 1',
    'Post job cleanup.',
    'Removing credentials config',
    'Cleaning up orphan processes',
  ].join('\n');
  const out = tailLines(text, 10);
  assert.match(out, /undefined: PgHostBridge/);
  assert.match(out, /##\[error\]buildx failed/);
  assert.equal(out.includes('Post job cleanup'), false);
  assert.equal(out.includes('orphan processes'), false);
});

test('formatCodeScanningAlerts and formatDependabotAlerts handle empty, null, and populated states', () => {
  assert.match(formatCodeScanningAlerts(null), /Unable to read/);
  assert.match(formatCodeScanningAlerts([]), /No open Code Scanning alerts/);
  const cs = formatCodeScanningAlerts([
    {
      number: 7,
      tool: { name: 'CodeQL' },
      rule: { id: 'js/ssrf', security_severity_level: 'high' },
      most_recent_instance: {
        location: { path: 'lib/fetch.ts', start_line: 42 },
        message: { text: 'Unvalidated URL postgres://u:p@host/db' },
      },
    },
  ]);
  assert.match(cs, /#7/);
  assert.match(cs, /lib\/fetch\.ts:42/);
  assert.equal(cs.includes('u:p@host'), false);

  assert.match(formatDependabotAlerts(null), /unavailable/);
  assert.match(formatDependabotAlerts([]), /No open Dependabot alerts/);
  const dep = formatDependabotAlerts([
    {
      number: 3,
      security_advisory: { severity: 'moderate', summary: 'ReDoS vulnerability' },
      dependency: { package: { name: 'semver', ecosystem: 'npm' }, manifest_path: 'templates/node/package-lock.json' },
      security_vulnerability: { first_patched_version: { identifier: '7.5.4' } },
    },
  ]);
  assert.match(dep, /semver/);
  assert.match(dep, /7\.5\.4/);
});

test('buildReportMarkdown notes secret-scanning exclusion and truncates oversized bodies', () => {
  const md = buildReportMarkdown({
    repo: 'le-long-code/servant',
    branch: 'main',
    generatedAt: '2026-12-31T00:00:00Z',
    failedRuns: [],
    codeScanningAlerts: [],
    dependabotAlerts: null,
  });
  assert.match(md, /Secret Scanning alerts are \*\*intentionally excluded\*\*/);
  const capped = truncateBody('x'.repeat(500), 200);
  assert.equal(capped.length <= 200, true);
  assert.match(capped, /Report truncated/);
});

test('exporter script never queries secret-scanning alerts endpoint', () => {
  const source = fs.readFileSync(new URL('./export-bot-report.mjs', import.meta.url), 'utf8');
  assert.equal(source.includes('/secret-scanning/'), false);
});
