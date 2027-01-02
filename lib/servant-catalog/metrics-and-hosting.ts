import type {
  CodeMetrics,
  HostingUseCase,
  RuntimeId,
  VariantId,
} from '../servant-types';

export function calculateCodeMetrics(source: string): CodeMetrics {
  const normalized = source.replace(/\r\n/g, '\n');
  const lines = normalized.length === 0 ? [] : normalized.split('\n');
  const trimmedLines =
    lines.length > 0 && lines[lines.length - 1] === '' ? lines.slice(0, -1) : lines;
  const nonEmptyLines = trimmedLines.filter((line) => line.trim().length > 0).length;
  const bytes = new TextEncoder().encode(source).length;

  return {
    totalLines: trimmedLines.length,
    nonEmptyLines,
    bytes,
  };
}

export const HOSTING_USE_CASES: Record<
  HostingUseCase,
  {
    label: string;
    description: string;
    recommendedRuntime: RuntimeId;
    memoryCap: Record<RuntimeId, string>;
    cpuCap: Record<RuntimeId, string>;
    productionMemoryCap: Record<
      Exclude<VariantId, RuntimeId>,
      { total: string; sidecarFpm?: string; sidecarNginx?: string }
    >;
    productionCpuCap: Record<
      Exclude<VariantId, RuntimeId>,
      { total: string; sidecarFpm?: string; sidecarNginx?: string }
    >;
  }
> = {
  'edge-micro': {
    label: 'Edge Micro-API',
    description: 'Single-purpose JSON endpoints and webhook listeners with rapid cold starts.',
    recommendedRuntime: 'go',
    memoryCap: { node: '96M', python: '96M', go: '24M', php: '48M' },
    cpuCap: { node: '0.50', python: '0.50', go: '0.25', php: '0.50' },
    productionMemoryCap: {
      'node-fastify': { total: '160M' },
      'python-fastapi': { total: '192M' },
      'go-fiber': { total: '40M' },
      'php-frankenphp': { total: '96M' },
      'php-fpm-nginx': { total: '128M', sidecarFpm: '80M', sidecarNginx: '48M' },
    },
    productionCpuCap: {
      'node-fastify': { total: '0.50' },
      'python-fastapi': { total: '0.75' },
      'go-fiber': { total: '0.50' },
      'php-frankenphp': { total: '0.50' },
      'php-fpm-nginx': { total: '0.75', sidecarFpm: '0.50', sidecarNginx: '0.25' },
    },
  },
  'balanced-api': {
    label: 'Balanced Agent Worker',
    description: 'General-purpose JSON services for AI tool calls, queues, and middleware.',
    recommendedRuntime: 'node',
    memoryCap: { node: '128M', python: '128M', go: '32M', php: '64M' },
    cpuCap: { node: '0.50', python: '0.50', go: '0.25', php: '0.50' },
    productionMemoryCap: {
      'node-fastify': { total: '192M' },
      'python-fastapi': { total: '256M' },
      'go-fiber': { total: '48M' },
      'php-frankenphp': { total: '128M' },
      'php-fpm-nginx': { total: '160M', sidecarFpm: '96M', sidecarNginx: '64M' },
    },
    productionCpuCap: {
      'node-fastify': { total: '0.75' },
      'python-fastapi': { total: '0.75' },
      'go-fiber': { total: '0.50' },
      'php-frankenphp': { total: '0.50' },
      'php-fpm-nginx': { total: '0.75', sidecarFpm: '0.50', sidecarNginx: '0.25' },
    },
  },
  'ultra-low-memory': {
    label: 'Ultra-Low Memory VPS',
    description: 'High container density on 1 GB – 2 GB Coolify nodes.',
    recommendedRuntime: 'go',
    memoryCap: { node: '64M', python: '64M', go: '16M', php: '32M' },
    cpuCap: { node: '0.25', python: '0.25', go: '0.15', php: '0.25' },
    productionMemoryCap: {
      'node-fastify': { total: '112M' },
      'python-fastapi': { total: '128M' },
      'go-fiber': { total: '24M' },
      'php-frankenphp': { total: '80M' },
      'php-fpm-nginx': { total: '112M', sidecarFpm: '64M', sidecarNginx: '48M' },
    },
    productionCpuCap: {
      'node-fastify': { total: '0.50' },
      'python-fastapi': { total: '0.50' },
      'go-fiber': { total: '0.25' },
      'php-frankenphp': { total: '0.25' },
      'php-fpm-nginx': { total: '0.50', sidecarFpm: '0.35', sidecarNginx: '0.15' },
    },
  },
  'multi-runtime-stack': {
    label: 'Multi-Runtime Benchmark Stack',
    description: 'Deploy all selected runtimes side by side behind Coolify Traefik routing.',
    recommendedRuntime: 'go',
    memoryCap: { node: '128M', python: '128M', go: '32M', php: '64M' },
    cpuCap: { node: '0.50', python: '0.50', go: '0.25', php: '0.50' },
    productionMemoryCap: {
      'node-fastify': { total: '192M' },
      'python-fastapi': { total: '256M' },
      'go-fiber': { total: '48M' },
      'php-frankenphp': { total: '128M' },
      'php-fpm-nginx': { total: '160M', sidecarFpm: '96M', sidecarNginx: '64M' },
    },
    productionCpuCap: {
      'node-fastify': { total: '0.75' },
      'python-fastapi': { total: '0.75' },
      'go-fiber': { total: '0.50' },
      'php-frankenphp': { total: '0.50' },
      'php-fpm-nginx': { total: '0.75', sidecarFpm: '0.50', sidecarNginx: '0.25' },
    },
  },
};
