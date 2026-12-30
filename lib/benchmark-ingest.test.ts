import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_INGEST_OWNER_EMAIL,
  MAX_INGEST_SAMPLES,
  normalizeIngestRequest,
  resolveIngestOwnerEmail,
  verifyIngestBearerToken,
} from './benchmark-ingest';

test('verifyIngestBearerToken fails closed when unconfigured', () => {
  assert.equal(verifyIngestBearerToken(undefined, 'Bearer secret'), 'unconfigured');
  assert.equal(verifyIngestBearerToken('', 'Bearer secret'), 'unconfigured');
  assert.equal(verifyIngestBearerToken('   ', 'Bearer secret'), 'unconfigured');
});

test('verifyIngestBearerToken rejects missing, malformed, and mismatched tokens', () => {
  assert.equal(verifyIngestBearerToken('top-secret', null), 'unauthorized');
  assert.equal(verifyIngestBearerToken('top-secret', ''), 'unauthorized');
  assert.equal(verifyIngestBearerToken('top-secret', 'Basic top-secret'), 'unauthorized');
  assert.equal(verifyIngestBearerToken('top-secret', 'Bearer wrong'), 'unauthorized');
  assert.equal(verifyIngestBearerToken('top-secret', 'Bearer top-secret-extra'), 'unauthorized');
  assert.equal(verifyIngestBearerToken('top-secret', 'Bearer top-secret extra'), 'unauthorized');
});

test('verifyIngestBearerToken accepts exact matching Bearer token', () => {
  assert.equal(verifyIngestBearerToken('top-secret', 'Bearer top-secret'), 'ok');
  assert.equal(verifyIngestBearerToken('  top-secret  ', 'bearer top-secret'), 'ok');
});

test('resolveIngestOwnerEmail validates email and falls back cleanly', () => {
  assert.equal(resolveIngestOwnerEmail('ci@example.com'), 'ci@example.com');
  assert.equal(resolveIngestOwnerEmail(''), DEFAULT_INGEST_OWNER_EMAIL);
  assert.equal(resolveIngestOwnerEmail('not an email'), DEFAULT_INGEST_OWNER_EMAIL);
  assert.equal(resolveIngestOwnerEmail(undefined), DEFAULT_INGEST_OWNER_EMAIL);
});

test('normalizeIngestRequest accepts compact scripts/benchmark.sh payloads', () => {
  const result = normalizeIngestRequest({
    generatedAt: '2026-12-30T04:15:00Z',
    variantScope: 'production',
    requests: 200,
    results: [
      {
        variant: 'go-fiber',
        tier: 'production',
        imageMb: 18.4,
        rssMb: 14.2,
        coldStartMs: 120.5,
        p50Ms: 1.4,
        p95Ms: 3.1,
        avgLatencyMs: 1.6,
        requestsPerSec: 625,
        requests: 200,
      },
      {
        variant: 'php-fpm-nginx',
        imageMb: 112.0,
        rssMb: 44.5,
        avgLatencyMs: 4.0,
      },
    ],
  });

  assert.equal(result.ok, true);
  if (!result.ok) return;

  assert.equal(result.data.tierScope, 'production');
  assert.equal(result.data.label, 'GitHub Actions (production) — 2026-12-30');
  assert.equal(result.data.samples.length, 2);

  const goFiber = result.data.samples[0];
  assert.equal(goFiber.runtimeId, 'go');
  assert.equal(goFiber.variantId, 'go-fiber');
  assert.equal(goFiber.tier, 'production');
  assert.equal(goFiber.mode, 'live');
  assert.equal(goFiber.coldStartMs, 120.5);
  assert.equal(goFiber.p50Ms, 1.4);
  assert.equal(goFiber.p95Ms, 3.1);
  assert.equal(goFiber.avgMs, 1.6);
  assert.equal(goFiber.requestsPerSec, 625);
  assert.equal(goFiber.memoryRssMb, 14.2);
  assert.equal(goFiber.imageSizeMb, 18.4);
  assert.ok(goFiber.codeLines > 0);
  assert.ok(goFiber.codeBytes > 0);

  const fpm = result.data.samples[1];
  assert.equal(fpm.runtimeId, 'php');
  assert.equal(fpm.containerCount, 2);
  assert.equal(fpm.p50Ms, 4);
  assert.equal(fpm.p95Ms, 4);
  assert.equal(fpm.coldStartMs, 0);
  assert.equal(fpm.requestsPerSec, 250);
});

test('normalizeIngestRequest accepts full BenchmarkSample arrays and preserves custom label', () => {
  const result = normalizeIngestRequest({
    label: 'Weekly CI — Ubuntu Runner',
    tierScope: 'stdlib',
    samples: [
      {
        runtimeId: 'node',
        variantId: 'node',
        tier: 'stdlib',
        frameworkName: 'Spoofed Name',
        runtimeName: 'Spoofed',
        version: '0.0',
        mode: 'reference',
        coldStartMs: 210,
        p50Ms: 2.2,
        p95Ms: 4.9,
        avgMs: 2.5,
        requestsPerSec: 400,
        memoryRssMb: 31.8,
        imageSizeMb: 129.4,
        codeLines: 88,
        codeBytes: 2400,
      },
    ],
  });

  assert.equal(result.ok, true);
  if (!result.ok) return;

  assert.equal(result.data.label, 'Weekly CI — Ubuntu Runner');
  assert.equal(result.data.samples[0].mode, 'reference');
  assert.equal(result.data.samples[0].codeLines, 88);
  assert.equal(result.data.samples[0].codeBytes, 2400);
  // Canonical catalog metadata overrides untrusted label fields
  assert.notEqual(result.data.samples[0].frameworkName, 'Spoofed Name');
});

test('normalizeIngestRequest rejects invalid payloads and bounds', () => {
  assert.equal(normalizeIngestRequest(null).ok, false);
  assert.equal(normalizeIngestRequest([]).ok, false);
  assert.equal(normalizeIngestRequest({ results: [] }).ok, false);
  assert.equal(
    normalizeIngestRequest({
      tierScope: 'invalid',
      results: [{ variant: 'node', imageMb: 10, rssMb: 10, avgLatencyMs: 1 }],
    }).ok,
    false
  );
  assert.equal(
    normalizeIngestRequest({
      results: [{ variant: 'unknown-rt', imageMb: 10, rssMb: 10, avgLatencyMs: 1 }],
    }).ok,
    false
  );
  assert.equal(
    normalizeIngestRequest({
      results: [{ variant: 'node', imageMb: -5, rssMb: 10, avgLatencyMs: 1 }],
    }).ok,
    false
  );
  assert.equal(
    normalizeIngestRequest({
      results: [{ variant: 'node', imageMb: 10, rssMb: 10, p50Ms: Number.NaN }],
    }).ok,
    false
  );
  assert.equal(
    normalizeIngestRequest({
      results: Array.from({ length: MAX_INGEST_SAMPLES + 1 }, () => ({
        variant: 'node',
        imageMb: 10,
        rssMb: 10,
        avgLatencyMs: 1,
      })),
    }).ok,
    false
  );
  assert.equal(
    normalizeIngestRequest({
      label: 'x'.repeat(121),
      results: [{ variant: 'node', imageMb: 10, rssMb: 10, avgLatencyMs: 1 }],
    }).ok,
    false
  );
});
