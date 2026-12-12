import test from 'node:test';
import assert from 'node:assert/strict';
import { buildAllReferenceBenchmarks, buildReferenceBenchmark } from './servant-catalog';
import {
  evaluateRunRegressions,
  evaluateSampleRegression,
  formatPrMarkdownReport,
  validateWebhookUrl,
  type PinnedBaselineRecord,
} from './servant-regression';

test('evaluateSampleRegression flags >10% p50 latency or RSS jumps accurately', () => {
  const baseSample = buildReferenceBenchmark('node-fastify');
  const baseline: PinnedBaselineRecord = {
    variantId: 'node-fastify',
    p50Ms: 0.28,
    memoryRssMb: 48.6,
    codeBytes: 397,
  };

  // Within +10% tolerance -> nominal
  const withinTolerance = evaluateSampleRegression(
    { ...baseSample, p50Ms: 0.30, memoryRssMb: 52.0 },
    baseline
  );
  assert.equal(withinTolerance.regressionStatus, 'nominal');

  // >10% p50 jump -> regression
  const latencyJump = evaluateSampleRegression(
    { ...baseSample, p50Ms: 0.32, memoryRssMb: 48.6 },
    baseline
  );
  assert.equal(latencyJump.regressionStatus, 'regression');
  assert.ok((latencyJump.p50DeltaPct ?? 0) > 10);

  // >10% RSS jump -> regression
  const rssJump = evaluateSampleRegression(
    { ...baseSample, p50Ms: 0.28, memoryRssMb: 55.0 },
    baseline
  );
  assert.equal(rssJump.regressionStatus, 'regression');
  assert.ok((rssJump.rssDeltaPct ?? 0) > 10);

  // >=5% improvement -> improved
  const faster = evaluateSampleRegression(
    { ...baseSample, p50Ms: 0.25, memoryRssMb: 48.0 },
    baseline
  );
  assert.equal(faster.regressionStatus, 'improved');

  // Unbaselined
  const unbaselined = evaluateSampleRegression(baseSample, null);
  assert.equal(unbaselined.regressionStatus, 'unbaselined');
});

test('evaluateRunRegressions and formatPrMarkdownReport output GitHub PR Markdown', () => {
  const samples = buildAllReferenceBenchmarks();
  const fastifySample = samples.find((s) => s.variantId === 'node-fastify')!;
  fastifySample.p50Ms = 0.45; // +60.7% vs baseline 0.28

  const { evaluatedSamples, regressionCount } = evaluateRunRegressions(samples, {
    'node-fastify': {
      variantId: 'node-fastify',
      p50Ms: 0.28,
      memoryRssMb: 48.6,
      codeBytes: 397,
    },
    'go-fiber': {
      variantId: 'go-fiber',
      p50Ms: 0.11,
      memoryRssMb: 12.8,
      codeBytes: 596,
    },
  });

  assert.equal(regressionCount, 1);

  const markdown = formatPrMarkdownReport({
    runLabel: 'pr-42-fastify-upgrade',
    evaluatedSamples,
    createdAt: '2026-12-12T15:00:00.000Z',
  });

  assert.match(markdown, /## SERVANT Benchmark Report — `pr-42-fastify-upgrade`/);
  assert.match(markdown, /1 variant\(s\) exceeded the \+10% p50 latency or RSS memory regression threshold/);
  assert.match(markdown, /REGRESSION \(>10%\)/);
  assert.match(markdown, /### Flagged Regressions/);
});

test('validateWebhookUrl allows public Coolify HTTPS endpoints and blocks private/metadata hosts', () => {
  const ok = validateWebhookUrl('https://coolify.example.com/api/v1/deploy?uuid=abc123');
  assert.equal(ok.valid, true);
  assert.equal(ok.normalizedUrl, 'https://coolify.example.com/api/v1/deploy?uuid=abc123');

  assert.equal(validateWebhookUrl('').valid, false);
  assert.equal(validateWebhookUrl('ftp://coolify.example.com/hook').valid, false);
  assert.equal(validateWebhookUrl('https://user:pass@coolify.example.com/hook').valid, false);
  assert.equal(validateWebhookUrl('http://127.0.0.1:8000/deploy').valid, false);
  assert.equal(validateWebhookUrl('http://localhost:3000/deploy').valid, false);
  assert.equal(validateWebhookUrl('http://169.254.169.254/latest/meta-data').valid, false);
  assert.equal(validateWebhookUrl('http://10.0.1.5/deploy').valid, false);
  assert.equal(validateWebhookUrl('http://192.168.1.10/deploy').valid, false);
  assert.equal(validateWebhookUrl('http://[fd00::1]/deploy').valid, false);
  assert.equal(validateWebhookUrl('http://[fe80::1]/deploy').valid, false);
});
