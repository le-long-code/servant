import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildReferenceBenchmark,
  calculateCodeMetrics,
  calculateStackMonthlyCost,
  generateCoolifyCompose,
  getAgilePlan,
  getArchitectureRecommendations,
  getHostingCostTiers,
  getRuntimeTemplate,
  rankBenchmarks,
  RUNTIME_TEMPLATES,
} from './servant-catalog';

test('catalog defines all 4 required LTS/stable runtimes', () => {
  const ids = RUNTIME_TEMPLATES.map((t) => t.id);
  assert.deepEqual(ids, ['node', 'python', 'go', 'php']);
  for (const tpl of RUNTIME_TEMPLATES) {
    assert.ok(tpl.files.some((f) => f.id === 'server'), `${tpl.id} missing server file`);
    assert.ok(tpl.files.some((f) => f.id === 'dockerfile'), `${tpl.id} missing Dockerfile`);
    assert.ok(tpl.files.some((f) => f.id === 'compose'), `${tpl.id} missing docker-compose`);
  }
});

test('calculateCodeMetrics computes accurate line and byte counts', () => {
  const sample = 'line 1\n\nline 3\n';
  const metrics = calculateCodeMetrics(sample);
  assert.equal(metrics.totalLines, 3);
  assert.equal(metrics.nonEmptyLines, 2);
  assert.equal(metrics.bytes, Buffer.byteLength(sample, 'utf8'));
});

test('generateCoolifyCompose creates valid Coolify service blocks with expose, healthcheck, and limits', () => {
  const yaml = generateCoolifyCompose({
    selectedRuntimes: ['go', 'node'],
    useCase: 'ultra-low-memory',
    port: 4000,
    enableHealthcheck: true,
    enableResourceLimits: true,
    domain: 'https://api.example.com',
    restartPolicy: 'unless-stopped',
  });

  assert.match(yaml, /^services:/);
  assert.match(yaml, /servant-go:/);
  assert.match(yaml, /servant-node:/);
  assert.match(yaml, /- PORT=4000/);
  assert.match(yaml, /- "4000"/);
  assert.match(yaml, /memory: 16M/);
  assert.match(yaml, /memory: 64M/);
  assert.match(yaml, /Host\(`go\.api\.example\.com`\)/);
  assert.match(yaml, /healthcheck:/);
});

test('generateCoolifyCompose omits optional sections when disabled', () => {
  const yaml = generateCoolifyCompose({
    selectedRuntimes: ['php'],
    useCase: 'balanced-api',
    port: 3000,
    enableHealthcheck: false,
    enableResourceLimits: false,
    domain: '',
    restartPolicy: 'always',
  });

  assert.match(yaml, /servant-php:/);
  assert.match(yaml, /restart: always/);
  assert.doesNotMatch(yaml, /healthcheck:/);
  assert.doesNotMatch(yaml, /deploy:/);
  assert.doesNotMatch(yaml, /traefik\.enable/);
});

test('rankBenchmarks orders runtimes correctly across all metrics', () => {
  const samples = RUNTIME_TEMPLATES.map((t) => buildReferenceBenchmark(t.id));

  const byMemory = rankBenchmarks(samples, 'memory');
  assert.equal(byMemory[0].runtimeId, 'go');

  const byCode = rankBenchmarks(samples, 'code');
  assert.equal(byCode[0].runtimeId, 'php');

  const byLatency = rankBenchmarks(samples, 'latency');
  assert.equal(byLatency[0].runtimeId, 'go');

  const byImage = rankBenchmarks(samples, 'image');
  assert.equal(byImage[0].runtimeId, 'go');
});

test('recommendations, hosting tiers, and monthly cost calculations are complete', () => {
  const recs = getArchitectureRecommendations();
  assert.ok(recs.length >= 3);
  for (const rec of recs) {
    for (const opt of rec.options) {
      assert.ok(opt.monthlyCostEstimate.length > 0);
    }
  }
  assert.ok(getHostingCostTiers().length >= 3);
  assert.ok(getAgilePlan().length >= 3);
  assert.equal(getRuntimeTemplate('node').baseImage, 'node:26-alpine');

  const goUltraLow = calculateStackMonthlyCost(['go'], 'ultra-low-memory');
  assert.equal(goUltraLow.totalMemoryMb, 16);
  assert.equal(goUltraLow.maxCopiesOn1GbVps, 48);
  assert.ok(goUltraLow.entryVpsMonthlyShareUsd < 0.25);

  const multiStack = calculateStackMonthlyCost(['go', 'node', 'python', 'php'], 'multi-runtime-stack');
  assert.equal(multiStack.totalMemoryMb, 352);
  assert.equal(multiStack.maxCopiesOn1GbVps, 2);
});

