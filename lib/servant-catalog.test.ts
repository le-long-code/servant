import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import {
  ALL_TEMPLATES,
  buildAllReferenceBenchmarks,
  buildReferenceBenchmark,
  calculateCodeMetrics,
  calculateStackMonthlyCost,
  compareStdlibVsProductionCost,
  generateCoolifyCompose,
  getAgilePlan,
  getArchitectureRecommendations,
  getHostingCostTiers,
  getRuntimeTemplate,
  getTemplatesByTier,
  getVariantTemplate,
  PRODUCTION_TEMPLATES,
  rankBenchmarks,
  resolveVariantId,
  RUNTIME_TEMPLATES,
} from './servant-catalog';

test('catalog defines all 4 stdlib and all 5 production variants with disk files', () => {
  const stdlibIds = RUNTIME_TEMPLATES.map((t) => t.id);
  assert.deepEqual(stdlibIds, ['node', 'python', 'go', 'php']);

  const prodVariantIds = PRODUCTION_TEMPLATES.map((t) => t.variantId);
  assert.deepEqual(prodVariantIds, [
    'node-fastify',
    'python-fastapi',
    'go-fiber',
    'php-frankenphp',
    'php-fpm-nginx',
  ]);

  assert.equal(ALL_TEMPLATES.length, 9);

  for (const tpl of ALL_TEMPLATES) {
    assert.ok(tpl.files.some((f) => f.id === 'server'), `${tpl.variantId} missing server file`);
    assert.ok(tpl.files.some((f) => f.id === 'dockerfile'), `${tpl.variantId} missing Dockerfile`);
    assert.ok(tpl.files.some((f) => f.id === 'compose'), `${tpl.variantId} missing docker-compose`);

    const dir = path.join(process.cwd(), 'templates', tpl.variantId);
    assert.ok(existsSync(dir), `missing template directory on disk: ${dir}`);
    for (const f of tpl.files) {
      const filePath = path.join(dir, f.filename);
      assert.ok(existsSync(filePath), `missing file on disk: ${filePath}`);
    }
  }
});

test('resolveVariantId and getTemplatesByTier select the right PHP and framework variants', () => {
  assert.equal(resolveVariantId('node', 'stdlib'), 'node');
  assert.equal(resolveVariantId('node', 'production'), 'node-fastify');
  assert.equal(resolveVariantId('python', 'production'), 'python-fastapi');
  assert.equal(resolveVariantId('go', 'production'), 'go-fiber');
  assert.equal(resolveVariantId('php', 'production', 'php-frankenphp'), 'php-frankenphp');
  assert.equal(resolveVariantId('php', 'production', 'php-fpm-nginx'), 'php-fpm-nginx');

  assert.equal(getTemplatesByTier('stdlib').length, 4);
  assert.equal(getTemplatesByTier('production').length, 5);
  assert.equal(getTemplatesByTier('production', 'php-frankenphp').length, 4);
  assert.equal(getTemplatesByTier('production', 'php-fpm-nginx').length, 4);
  assert.equal(getVariantTemplate('php-fpm-nginx').containerCount, 2);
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

test('generateCoolifyCompose supports production single-container and PHP-FPM + Nginx multi-container patterns', () => {
  const frankenYaml = generateCoolifyCompose({
    selectedRuntimes: ['node', 'python', 'go', 'php'],
    useCase: 'balanced-api',
    port: 3000,
    enableHealthcheck: true,
    enableResourceLimits: true,
    domain: 'prod.example.com',
    restartPolicy: 'unless-stopped',
    tier: 'production',
    phpProductionVariant: 'php-frankenphp',
  });

  assert.match(frankenYaml, /servant-node-fastify:/);
  assert.match(frankenYaml, /context: \.\/templates\/node-fastify/);
  assert.match(frankenYaml, /servant-python-fastapi:/);
  assert.match(frankenYaml, /servant-go-fiber:/);
  assert.match(frankenYaml, /servant-php-frankenphp:/);
  assert.match(frankenYaml, /memory: 128M/);
  assert.doesNotMatch(frankenYaml, /servant-php-fpm:/);

  const fpmNginxYaml = generateCoolifyCompose({
    selectedRuntimes: ['php'],
    useCase: 'balanced-api',
    port: 3000,
    enableHealthcheck: true,
    enableResourceLimits: true,
    domain: 'php.example.com',
    restartPolicy: 'unless-stopped',
    tier: 'production',
    phpProductionVariant: 'php-fpm-nginx',
  });

  assert.match(fpmNginxYaml, /servant-php-fpm:/);
  assert.match(fpmNginxYaml, /servant-php-fpm-nginx:/);
  assert.match(fpmNginxYaml, /dockerfile: Dockerfile\.nginx/);
  assert.match(fpmNginxYaml, /depends_on:\n\s+- servant-php-fpm/);
  assert.match(fpmNginxYaml, /memory: 96M/);
  assert.match(fpmNginxYaml, /memory: 64M/);
  assert.match(fpmNginxYaml, /Host\(`php\.example\.com`\)/);
});

test('generateCoolifyCompose omits optional sections when disabled', () => {
  const yaml = generateCoolifyCompose({
    selectedRuntimes: ['php'],
    useCase: 'balanced-api',
    port: 3000,
    enableHealthcheck: false,
    enableResourceLimits: false,
    enablePluginVolume: false,
    domain: '',
    restartPolicy: 'always',
  });

  assert.match(yaml, /servant-php:/);
  assert.match(yaml, /restart: always/);
  assert.doesNotMatch(yaml, /healthcheck:/);
  assert.doesNotMatch(yaml, /deploy:/);
  assert.doesNotMatch(yaml, /traefik\.enable/);
  assert.doesNotMatch(yaml, /ADMIN_TOKEN/);
  assert.doesNotMatch(yaml, /\/app\/data/);
});

test('generateCoolifyCompose emits persistent /app/data volumes and ADMIN_TOKEN when enablePluginVolume is true', () => {
  const singleNodeYaml = generateCoolifyCompose({
    selectedRuntimes: ['node'],
    useCase: 'balanced-api',
    port: 3000,
    enableHealthcheck: true,
    enableResourceLimits: true,
    enablePluginVolume: true,
    domain: '',
    restartPolicy: 'unless-stopped',
    tier: 'production',
  });
  assert.match(singleNodeYaml, /- ADMIN_TOKEN=\$\{ADMIN_TOKEN:-\}/);
  assert.match(singleNodeYaml, /- servant_data:\/app\/data/);
  assert.match(singleNodeYaml, /\nvolumes:\n {2}servant_data:/);

  const sidecarPhpYaml = generateCoolifyCompose({
    selectedRuntimes: ['php'],
    useCase: 'balanced-api',
    port: 3000,
    enableHealthcheck: true,
    enableResourceLimits: true,
    enablePluginVolume: true,
    domain: '',
    restartPolicy: 'unless-stopped',
    tier: 'production',
    phpProductionVariant: 'php-fpm-nginx',
  });
  assert.match(sidecarPhpYaml, /- ADMIN_TOKEN=\$\{ADMIN_TOKEN:-\}/);
  assert.match(sidecarPhpYaml, /- servant_data:\/app\/data\n/);
  assert.match(sidecarPhpYaml, /- servant_data:\/app\/data:ro\n/);
  assert.match(sidecarPhpYaml, /\nvolumes:\n {2}servant_data:/);

  const multiYaml = generateCoolifyCompose({
    selectedRuntimes: ['node', 'go'],
    useCase: 'multi-runtime-stack',
    port: 3000,
    enableHealthcheck: false,
    enableResourceLimits: false,
    enablePluginVolume: true,
    domain: '',
    restartPolicy: 'unless-stopped',
  });
  assert.match(multiYaml, /- servant_node_data:\/app\/data/);
  assert.match(multiYaml, /- servant_go_data:\/app\/data/);
  assert.match(multiYaml, /\nvolumes:\n {2}servant_node_data:\n {2}servant_go_data:/);
});

test('rankBenchmarks orders stdlib and production variants correctly across all metrics', () => {
  const stdlibSamples = RUNTIME_TEMPLATES.map((t) => buildReferenceBenchmark(t.id));

  const byMemory = rankBenchmarks(stdlibSamples, 'memory');
  assert.equal(byMemory[0].runtimeId, 'go');

  const byCode = rankBenchmarks(stdlibSamples, 'code');
  assert.equal(byCode[0].runtimeId, 'php');

  const byLatency = rankBenchmarks(stdlibSamples, 'latency');
  assert.equal(byLatency[0].runtimeId, 'go');

  const byImage = rankBenchmarks(stdlibSamples, 'image');
  assert.equal(byImage[0].runtimeId, 'go');

  const allSamples = buildAllReferenceBenchmarks();
  assert.equal(allSamples.length, 9);
  const fastestAll = rankBenchmarks(allSamples, 'latency')[0];
  assert.equal(fastestAll.variantId, 'go-fiber');
  const smallestMemoryAll = rankBenchmarks(allSamples, 'memory')[0];
  assert.equal(smallestMemoryAll.variantId, 'go');
});

test('recommendations, hosting tiers, and stdlib vs production monthly cost comparisons are accurate', () => {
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

  const prodFrankenComparison = compareStdlibVsProductionCost(
    ['go', 'node', 'python', 'php'],
    'multi-runtime-stack',
    'php-frankenphp'
  );
  // 192 + 256 + 48 + 128 = 624 MB
  assert.equal(prodFrankenComparison.production.totalMemoryMb, 624);
  assert.equal(prodFrankenComparison.memoryDeltaMb, 272);
  assert.ok(prodFrankenComparison.entryVpsDeltaUsd > 0);

  const prodFpmNginxComparison = compareStdlibVsProductionCost(
    ['php'],
    'balanced-api',
    'php-fpm-nginx'
  );
  // 96 + 64 = 160 MB vs 64 MB stdlib
  assert.equal(prodFpmNginxComparison.stdlib.totalMemoryMb, 64);
  assert.equal(prodFpmNginxComparison.production.totalMemoryMb, 160);
  assert.equal(prodFpmNginxComparison.memoryDeltaMb, 96);
});
