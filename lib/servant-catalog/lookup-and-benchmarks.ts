import type {
  BenchmarkMetricKey,
  BenchmarkSample,
  PhpProductionVariant,
  RuntimeId,
  RuntimeTemplate,
  TemplateTier,
  VariantId,
} from '../servant-types';
import { calculateCodeMetrics } from './metrics-and-hosting';
import { PRODUCTION_JS_PY_GO_TEMPLATES } from './templates-production-js-py-go';
import { PRODUCTION_PHP_TEMPLATES } from './templates-production-php';
import { STDLIB_GO_PHP_TEMPLATES } from './templates-stdlib-go-php';
import { STDLIB_NODE_PYTHON_TEMPLATES } from './templates-stdlib-node-python';

export const RUNTIME_TEMPLATES: RuntimeTemplate[] = [
  ...STDLIB_NODE_PYTHON_TEMPLATES,
  ...STDLIB_GO_PHP_TEMPLATES,
];

export const PRODUCTION_TEMPLATES: RuntimeTemplate[] = [
  ...PRODUCTION_JS_PY_GO_TEMPLATES,
  ...PRODUCTION_PHP_TEMPLATES,
];

export const ALL_TEMPLATES: RuntimeTemplate[] = [
  ...RUNTIME_TEMPLATES,
  ...PRODUCTION_TEMPLATES,
];

export function resolveVariantId(
  runtimeId: RuntimeId,
  tier: TemplateTier = 'stdlib',
  phpProdVariant: PhpProductionVariant = 'php-frankenphp'
): VariantId {
  if (tier === 'stdlib') {
    return runtimeId;
  }
  switch (runtimeId) {
    case 'node':
      return 'node-fastify';
    case 'python':
      return 'python-fastapi';
    case 'go':
      return 'go-fiber';
    case 'php':
      return phpProdVariant;
  }
}

export function getRuntimeTemplate(id: RuntimeId): RuntimeTemplate {
  const found = RUNTIME_TEMPLATES.find((t) => t.id === id);
  if (!found) {
    throw new Error(`Unknown runtime id: ${id}`);
  }
  return found;
}

export function getVariantTemplate(variantId: VariantId): RuntimeTemplate {
  const found = ALL_TEMPLATES.find((t) => t.variantId === variantId);
  if (!found) {
    throw new Error(`Unknown variant id: ${variantId}`);
  }
  return found;
}

export function getTemplatesByTier(
  tier: TemplateTier,
  phpProdVariant?: PhpProductionVariant
): RuntimeTemplate[] {
  if (tier === 'stdlib') {
    return RUNTIME_TEMPLATES;
  }
  if (!phpProdVariant) {
    return PRODUCTION_TEMPLATES;
  }
  return PRODUCTION_TEMPLATES.filter(
    (t) => t.id !== 'php' || t.variantId === phpProdVariant
  );
}

export function buildReferenceBenchmark(
  id: VariantId,
  customServerCode?: string
): BenchmarkSample {
  const template = getVariantTemplate(id);
  const serverFile = template.files.find((f) => f.id === 'server')!;
  const metrics = calculateCodeMetrics(customServerCode ?? serverFile.content);

  return {
    runtimeId: template.id,
    variantId: template.variantId,
    tier: template.tier,
    frameworkName: template.frameworkName,
    containerCount: template.containerCount,
    runtimeName: template.name,
    version: template.version,
    mode: 'reference',
    coldStartMs: template.referenceBenchmark.coldStartMs,
    p50Ms: template.referenceBenchmark.p50Ms,
    p95Ms: template.referenceBenchmark.p95Ms,
    avgMs: template.referenceBenchmark.avgMs,
    requestsPerSec: template.referenceBenchmark.requestsPerSec,
    memoryRssMb: template.referenceBenchmark.memoryRssMb,
    imageSizeMb: template.referenceBenchmark.imageSizeMb,
    codeLines: metrics.nonEmptyLines,
    codeBytes: metrics.bytes,
    samplePayload: JSON.stringify({
      service: 'servant',
      runtime:
        template.tier === 'stdlib'
          ? `${template.id}-${template.version.toLowerCase().replace(/\s+/g, '-')}`
          : template.variantId,
      status: 'ok',
      timestamp: new Date().toISOString(),
    }),
    measuredAt: new Date().toISOString(),
    note: 'Calibrated Docker container baseline (run ./scripts/benchmark.sh locally for live Docker stats)',
  };
}

export function buildAllReferenceBenchmarks(): BenchmarkSample[] {
  return ALL_TEMPLATES.map((t) => buildReferenceBenchmark(t.variantId));
}

export function rankBenchmarks(
  samples: BenchmarkSample[],
  metric: BenchmarkMetricKey
): BenchmarkSample[] {
  return [...samples].sort((a, b) => {
    switch (metric) {
      case 'latency':
        return a.p50Ms - b.p50Ms;
      case 'memory':
        return a.memoryRssMb - b.memoryRssMb;
      case 'code':
        return a.codeBytes - b.codeBytes;
      case 'image':
        return a.imageSizeMb - b.imageSizeMb;
    }
  });
}
