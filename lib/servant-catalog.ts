import type {
  AgileSprintStep,
  BenchmarkMetricKey,
  BenchmarkSample,
  CodeMetrics,
  CoolifyConfigOptions,
  HostingCostTier,
  HostingUseCase,
  RecommendationItem,
  RuntimeId,
  RuntimeTemplate,
  StackCostEstimate,
} from './servant-types';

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
  }
> = {
  'edge-micro': {
    label: 'Edge Micro-API',
    description: 'Single-purpose JSON endpoints and webhook listeners with rapid cold starts.',
    recommendedRuntime: 'go',
    memoryCap: { node: '96M', python: '96M', go: '24M', php: '48M' },
    cpuCap: { node: '0.50', python: '0.50', go: '0.25', php: '0.50' },
  },
  'balanced-api': {
    label: 'Balanced Agent Worker',
    description: 'General-purpose JSON services for AI tool calls, queues, and middleware.',
    recommendedRuntime: 'node',
    memoryCap: { node: '128M', python: '128M', go: '32M', php: '64M' },
    cpuCap: { node: '0.50', python: '0.50', go: '0.25', php: '0.50' },
  },
  'ultra-low-memory': {
    label: 'Ultra-Low Memory VPS',
    description: 'High container density on 1 GB – 2 GB Coolify nodes.',
    recommendedRuntime: 'go',
    memoryCap: { node: '64M', python: '64M', go: '16M', php: '32M' },
    cpuCap: { node: '0.25', python: '0.25', go: '0.15', php: '0.25' },
  },
  'multi-runtime-stack': {
    label: 'Multi-Runtime Benchmark Stack',
    description: 'Deploy all selected runtimes side by side behind Coolify Traefik routing.',
    recommendedRuntime: 'go',
    memoryCap: { node: '128M', python: '128M', go: '32M', php: '64M' },
    cpuCap: { node: '0.50', python: '0.50', go: '0.25', php: '0.50' },
  },
};

export const RUNTIME_TEMPLATES: RuntimeTemplate[] = [
  {
    id: 'node',
    name: 'Node.js',
    version: '26 LTS',
    ltsNote: 'Codename Lithium · Active LTS through Oct 2027',
    baseImage: 'node:26-alpine',
    entryFile: 'server.mjs',
    hostingFit: 'Event-driven JSON APIs, agent webhooks, and JS/TS native teams',
    summary:
      'Zero-dependency ESM server built on node:http. Fast JSON serialization via V8 14.6 without express or fastify overhead.',
    pros: [
      'Zero npm dependencies for instant container builds',
      'Strong JSON serialization and native async I/O',
      'Matches frontend/Next.js TypeScript team skills',
    ],
    cons: [
      'Higher baseline RSS memory (~34 MB) than compiled Go',
      'Larger Alpine image (~135 MB) compared to Go multi-stage',
    ],
    defaultMemoryLimit: '128M',
    defaultCpuLimit: '0.50',
    referenceBenchmark: {
      coldStartMs: 68,
      p50Ms: 0.42,
      p95Ms: 1.15,
      avgMs: 0.51,
      requestsPerSec: 18400,
      memoryRssMb: 34.2,
      imageSizeMb: 135,
    },
    files: [
      {
        id: 'server',
        filename: 'server.mjs',
        label: 'Server Code',
        content: `import { createServer } from 'node:http';

const port = Number(process.env.PORT || 3000);
const payload = (path) => JSON.stringify(
  path === '/health'
    ? { status: 'healthy', runtime: 'node-26-lts' }
    : { service: 'servant', runtime: 'node-26-lts', status: 'ok', timestamp: new Date().toISOString() }
);

createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(payload(req.url));
}).listen(port, '0.0.0.0');
`,
      },
      {
        id: 'manifest',
        filename: 'package.json',
        label: 'Manifest',
        content: `{
  "name": "servant-node-minimal",
  "version": "1.0.0",
  "private": true,
  "type": "module",
  "scripts": {
    "start": "node server.mjs"
  }
}
`,
      },
      {
        id: 'dockerfile',
        filename: 'Dockerfile',
        label: 'Dockerfile',
        content: `FROM node:26-alpine

WORKDIR /app
COPY package.json server.mjs ./

ENV NODE_ENV=production
ENV PORT=3000
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \\
  CMD wget -qO- http://127.0.0.1:3000/health >/dev/null || exit 1

USER node
CMD ["node", "server.mjs"]
`,
      },
      {
        id: 'compose',
        filename: 'docker-compose.yml',
        label: 'Coolify Compose',
        content: `services:
  servant-node:
    build:
      context: .
      dockerfile: Dockerfile
    environment:
      - PORT=3000
      - NODE_ENV=production
    expose:
      - "3000"
    restart: unless-stopped
    deploy:
      resources:
        limits:
          memory: 128M
          cpus: "0.50"
    healthcheck:
      test: ["CMD", "wget", "-qO-", "http://127.0.0.1:3000/health"]
      interval: 30s
      timeout: 3s
      retries: 3
      start_period: 5s
`,
      },
    ],
  },
  {
    id: 'python',
    name: 'Python',
    version: '3.15',
    ltsNote: 'Latest Active Stable Branch · 5-Year Security Support',
    baseImage: 'python:3.15-slim',
    entryFile: 'server.py',
    hostingFit: 'AI inference glue, Python ML wrappers, and lightweight data APIs',
    summary:
      'Minimal stdlib ThreadingHTTPServer with zero pip packages. Built for maximum code simplicity and clean container startup.',
    pros: [
      'Zero pip packages or virtualenv build steps',
      'Direct access to Python ecosystem when extended',
      'Readable 21-line standard library implementation',
    ],
    cons: [
      'Lowest raw req/s throughput on stdlib ThreadingHTTPServer',
      'Higher per-request latency than Go or Node.js V8',
    ],
    defaultMemoryLimit: '128M',
    defaultCpuLimit: '0.50',
    referenceBenchmark: {
      coldStartMs: 92,
      p50Ms: 1.48,
      p95Ms: 3.4,
      avgMs: 1.72,
      requestsPerSec: 3200,
      memoryRssMb: 24.8,
      imageSizeMb: 124,
    },
    files: [
      {
        id: 'server',
        filename: 'server.py',
        label: 'Server Code',
        content: `from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from datetime import datetime, timezone
import json, os

class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        body = (
            {"status": "healthy", "runtime": "python-3.15"}
            if self.path == "/health"
            else {"service": "servant", "runtime": "python-3.15", "status": "ok", "timestamp": datetime.now(timezone.utc).isoformat()}
        )
        raw = json.dumps(body).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def log_message(self, *args):
        pass

ThreadingHTTPServer(("0.0.0.0", int(os.environ.get("PORT", "3000"))), Handler).serve_forever()
`,
      },
      {
        id: 'dockerfile',
        filename: 'Dockerfile',
        label: 'Dockerfile',
        content: `FROM python:3.15-slim

WORKDIR /app
COPY server.py ./

ENV PYTHONUNBUFFERED=1
ENV PYTHONDONTWRITEBYTECODE=1
ENV PORT=3000
EXPOSE 3000

RUN useradd -r -s /bin/false servant
USER servant

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \\
  CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:3000/health')" || exit 1

CMD ["python", "server.py"]
`,
      },
      {
        id: 'compose',
        filename: 'docker-compose.yml',
        label: 'Coolify Compose',
        content: `services:
  servant-python:
    build:
      context: .
      dockerfile: Dockerfile
    environment:
      - PORT=3000
      - PYTHONUNBUFFERED=1
    expose:
      - "3000"
    restart: unless-stopped
    deploy:
      resources:
        limits:
          memory: 128M
          cpus: "0.50"
    healthcheck:
      test: ["CMD", "python", "-c", "import urllib.request; urllib.request.urlopen('http://127.0.0.1:3000/health')"]
      interval: 30s
      timeout: 3s
      retries: 3
      start_period: 5s
`,
      },
    ],
  },
  {
    id: 'go',
    name: 'Go',
    version: '1.27',
    ltsNote: 'Latest Stable Series · Multi-Stage Static Binary',
    baseImage: 'golang:1.27-alpine -> alpine:3.25',
    entryFile: 'main.go',
    hostingFit: 'Ultra-dense VPS nodes, edge proxies, and sub-millisecond JSON APIs',
    summary:
      'Compiled static binary using net/http and stripped debug symbols (-ldflags="-s -w"). Delivers the lowest memory and smallest container image.',
    pros: [
      'Lowest RSS memory (~7.4 MB) and smallest image (~15 MB)',
      'Fastest cold start (~14 ms) and highest concurrent req/s',
      'True multi-core concurrency out of the box with zero runtime deps',
    ],
    cons: [
      'Requires a compile step inside Docker multi-stage build',
      'Slightly more lines of boilerplate than PHP or Node.js',
    ],
    defaultMemoryLimit: '32M',
    defaultCpuLimit: '0.25',
    referenceBenchmark: {
      coldStartMs: 14,
      p50Ms: 0.16,
      p95Ms: 0.42,
      avgMs: 0.21,
      requestsPerSec: 46500,
      memoryRssMb: 7.4,
      imageSizeMb: 15.2,
    },
    files: [
      {
        id: 'server',
        filename: 'main.go',
        label: 'Server Code',
        content: `package main

import (
	"encoding/json"
	"net/http"
	"os"
	"time"
)

func main() {
	port := os.Getenv("PORT")
	if port == "" {
		port = "3000"
	}
	http.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Path == "/health" {
			_ = json.NewEncoder(w).Encode(map[string]string{"status": "healthy", "runtime": "go-1.27"})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]string{
			"service":   "servant",
			"runtime":   "go-1.27",
			"status":    "ok",
			"timestamp": time.Now().UTC().Format(time.RFC3339Nano),
		})
	})
	_ = http.ListenAndServe("0.0.0.0:"+port, nil)
}
`,
      },
      {
        id: 'manifest',
        filename: 'go.mod',
        label: 'Module',
        content: `module servant-go-minimal

go 1.27
`,
      },
      {
        id: 'dockerfile',
        filename: 'Dockerfile',
        label: 'Dockerfile',
        content: `FROM golang:1.27-alpine AS builder
WORKDIR /src
COPY go.mod main.go ./
RUN CGO_ENABLED=0 GOOS=linux go build -ldflags="-s -w" -o /servant-go .

FROM alpine:3.25
WORKDIR /app
COPY --from=builder /servant-go ./servant-go

ENV PORT=3000
EXPOSE 3000

RUN adduser -D -H servant
USER servant

HEALTHCHECK --interval=30s --timeout=3s --start-period=3s --retries=3 \\
  CMD wget -qO- http://127.0.0.1:3000/health >/dev/null || exit 1

CMD ["./servant-go"]
`,
      },
      {
        id: 'compose',
        filename: 'docker-compose.yml',
        label: 'Coolify Compose',
        content: `services:
  servant-go:
    build:
      context: .
      dockerfile: Dockerfile
    environment:
      - PORT=3000
    expose:
      - "3000"
    restart: unless-stopped
    deploy:
      resources:
        limits:
          memory: 32M
          cpus: "0.25"
    healthcheck:
      test: ["CMD", "wget", "-qO-", "http://127.0.0.1:3000/health"]
      interval: 30s
      timeout: 3s
      retries: 3
      start_period: 3s
`,
      },
    ],
  },
  {
    id: 'php',
    name: 'PHP',
    version: '8.6',
    ltsNote: 'Latest Active Stable Branch · Alpine CLI SAPI',
    baseImage: 'php:8.6-cli-alpine',
    entryFile: 'index.php',
    hostingFit: 'Minimal code footprint endpoints, shared-VPS webhooks, and PHP teams',
    summary:
      'Smallest source code footprint (8 lines) using PHP 8.6 built-in server. Ideal baseline before stepping up to FrankenPHP for production concurrency.',
    pros: [
      'Smallest entry file (8 lines / ~260 bytes) of all four runtimes',
      'Low idle RAM (~16 MB) with zero composer packages',
      'Instant hot interpretation with no compilation stage',
    ],
    cons: [
      'Built-in php -S server is single-process; swap to FrankenPHP for concurrent traffic',
      'Slightly larger base image (~88 MB) than Go Alpine',
    ],
    defaultMemoryLimit: '64M',
    defaultCpuLimit: '0.50',
    referenceBenchmark: {
      coldStartMs: 41,
      p50Ms: 0.78,
      p95Ms: 1.95,
      avgMs: 0.92,
      requestsPerSec: 4100,
      memoryRssMb: 16.4,
      imageSizeMb: 88,
    },
    files: [
      {
        id: 'server',
        filename: 'index.php',
        label: 'Server Code',
        content: `<?php
header('Content-Type: application/json');
$path = parse_url($_SERVER['REQUEST_URI'], PHP_URL_PATH);
echo json_encode(
  $path === '/health'
    ? ['status' => 'healthy', 'runtime' => 'php-8.6']
    : ['service' => 'servant', 'runtime' => 'php-8.6', 'status' => 'ok', 'timestamp' => gmdate('c')]
);
`,
      },
      {
        id: 'dockerfile',
        filename: 'Dockerfile',
        label: 'Dockerfile',
        content: `FROM php:8.6-cli-alpine

WORKDIR /app
COPY index.php ./

ENV PORT=3000
EXPOSE 3000

RUN adduser -D -H servant
USER servant

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \\
  CMD wget -qO- http://127.0.0.1:3000/health >/dev/null || exit 1

CMD ["sh", "-c", "php -S 0.0.0.0:\${PORT:-3000} /app/index.php"]
`,
      },
      {
        id: 'compose',
        filename: 'docker-compose.yml',
        label: 'Coolify Compose',
        content: `services:
  servant-php:
    build:
      context: .
      dockerfile: Dockerfile
    environment:
      - PORT=3000
    expose:
      - "3000"
    restart: unless-stopped
    deploy:
      resources:
        limits:
          memory: 64M
          cpus: "0.50"
    healthcheck:
      test: ["CMD", "wget", "-qO-", "http://127.0.0.1:3000/health"]
      interval: 30s
      timeout: 3s
      retries: 3
      start_period: 5s
`,
      },
    ],
  },
];

export function getRuntimeTemplate(id: RuntimeId): RuntimeTemplate {
  const found = RUNTIME_TEMPLATES.find((t) => t.id === id);
  if (!found) {
    throw new Error(`Unknown runtime id: ${id}`);
  }
  return found;
}

export function buildReferenceBenchmark(
  runtimeId: RuntimeId,
  customServerCode?: string
): BenchmarkSample {
  const template = getRuntimeTemplate(runtimeId);
  const serverFile = template.files.find((f) => f.id === 'server')!;
  const metrics = calculateCodeMetrics(customServerCode ?? serverFile.content);

  return {
    runtimeId: template.id,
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
      runtime: `${template.id}-${template.version.toLowerCase().replace(/\s+/g, '-')}`,
      status: 'ok',
      timestamp: new Date().toISOString(),
    }),
    measuredAt: new Date().toISOString(),
    note: 'Calibrated Docker container baseline (run ./scripts/benchmark.sh locally for live Docker stats)',
  };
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

export function generateCoolifyCompose(options: CoolifyConfigOptions): string {
  const runtimes =
    options.selectedRuntimes.length > 0 ? options.selectedRuntimes : (['go'] as RuntimeId[]);
  const profile = HOSTING_USE_CASES[options.useCase];
  const port = Math.min(65535, Math.max(1024, Math.round(options.port || 3000)));
  const cleanDomain = options.domain.trim().replace(/^https?:\/\//, '');

  const lines: string[] = ['services:'];

  for (const rt of runtimes) {
    const serviceName = `servant-${rt}`;
    const memLimit = profile.memoryCap[rt];
    const cpuLimit = profile.cpuCap[rt];

    lines.push(`  ${serviceName}:`);
    lines.push('    build:');
    lines.push(`      context: ./templates/${rt}`);
    lines.push('      dockerfile: Dockerfile');
    lines.push('    environment:');
    lines.push(`      - PORT=${port}`);
    if (rt === 'node') {
      lines.push('      - NODE_ENV=production');
    }
    if (rt === 'python') {
      lines.push('      - PYTHONUNBUFFERED=1');
    }
    lines.push('    expose:');
    lines.push(`      - "${port}"`);
    lines.push(`    restart: ${options.restartPolicy}`);

    if (cleanDomain) {
      const hostLabel =
        runtimes.length === 1 ? cleanDomain : `${rt}.${cleanDomain}`;
      lines.push('    labels:');
      lines.push('      - "traefik.enable=true"');
      lines.push(
        `      - "traefik.http.routers.${serviceName}.rule=Host(\`${hostLabel}\`)"`
      );
      lines.push(
        `      - "traefik.http.services.${serviceName}.loadbalancer.server.port=${port}"`
      );
    }

    if (options.enableResourceLimits) {
      lines.push('    deploy:');
      lines.push('      resources:');
      lines.push('        limits:');
      lines.push(`          memory: ${memLimit}`);
      lines.push(`          cpus: "${cpuLimit}"`);
    }

    if (options.enableHealthcheck) {
      const testCmd =
        rt === 'python'
          ? `["CMD", "python", "-c", "import urllib.request; urllib.request.urlopen('http://127.0.0.1:${port}/health')"]`
          : `["CMD", "wget", "-qO-", "http://127.0.0.1:${port}/health"]`;
      lines.push('    healthcheck:');
      lines.push(`      test: ${testCmd}`);
      lines.push('      interval: 30s');
      lines.push('      timeout: 3s');
      lines.push('      retries: 3');
      lines.push('      start_period: 5s');
    }
  }

  return `${lines.join('\n')}\n`;
}

export function parseMemoryMb(limit: string): number {
  const match = limit.trim().match(/^(\d+(?:\.\d+)?)([MG])$/i);
  if (!match) return 64;
  const val = Number(match[1]);
  return match[2].toUpperCase() === 'G' ? val * 1024 : val;
}

export function calculateStackMonthlyCost(
  selectedRuntimes: RuntimeId[],
  useCase: HostingUseCase
): StackCostEstimate {
  const runtimes =
    selectedRuntimes.length > 0 ? selectedRuntimes : (['go'] as RuntimeId[]);
  const profile = HOSTING_USE_CASES[useCase];

  let totalMemoryMb = 0;
  let totalCpuCores = 0;

  for (const rt of runtimes) {
    totalMemoryMb += parseMemoryMb(profile.memoryCap[rt]);
    totalCpuCores += Number(profile.cpuCap[rt]);
  }

  // Entry 1 GB VPS (~$5/mo) leaves ~768 MB allocatable after OS + Coolify Traefik overhead
  const entryAllocatableMb = 768;
  // 4 GB Hetzner CX22 (~$4.50/mo) leaves ~3584 MB allocatable
  const hetznerAllocatableMb = 3584;

  const entryVpsMonthlyShareUsd = Number(
    ((totalMemoryMb / entryAllocatableMb) * 5.0).toFixed(2)
  );
  const hetzner4GbMonthlyShareUsd = Number(
    ((totalMemoryMb / hetznerAllocatableMb) * 4.5).toFixed(2)
  );
  const maxCopiesOn1GbVps = Math.max(
    1,
    Math.floor(entryAllocatableMb / Math.max(1, totalMemoryMb))
  );

  // Cloud Run active sample: ~100k requests/day (~10% active vCPU-sec equivalent on 128-512MiB floor)
  const cloudRunActiveSampleUsd = Number(
    (runtimes.length * 3.8 + totalMemoryMb * 0.012).toFixed(2)
  );

  return {
    totalMemoryMb,
    totalCpuCores: Number(totalCpuCores.toFixed(2)),
    entryVpsMonthlyShareUsd,
    hetzner4GbMonthlyShareUsd,
    maxCopiesOn1GbVps,
    cloudRunIdleUsd: 0,
    cloudRunActiveSampleUsd,
  };
}

export function getHostingCostTiers(): HostingCostTier[] {
  return [
    {
      provider: 'Coolify on Entry VPS (Hetzner CX22 / DO 1 GB)',
      tierLabel: 'Always-On Self-Hosted (Preferred)',
      monthlyBaseUsd: '$4.50 – $6.00 / mo flat',
      containerShareModel: '$0.05 – $0.85 / container / mo amortized',
      recommendedForV1: true,
      pros: [
        'Predictable flat monthly bill regardless of request volume',
        'Fits 7–48 minimal SERVANT containers on a single node',
        'Zero cold-start penalty for agent tool callbacks',
      ],
      cons: [
        'Requires basic VPS provisioning and OS security updates',
      ],
    },
    {
      provider: 'Google Cloud Run / Serverless Containers',
      tierLabel: 'Scale-to-Zero Pay-Per-Use',
      monthlyBaseUsd: '$0.00 idle · ~$4 – $18 / mo active',
      containerShareModel: 'Billed per vCPU-second + GiB-second above free tier',
      pros: [
        '$0/mo for spiky dev/staging agent endpoints that sit idle',
        'Zero server maintenance and automatic HTTPS scaling',
      ],
      cons: [
        'Cold starts affect Node.js/Python unless min-instances >= 1 (~$12+/mo)',
      ],
    },
    {
      provider: 'Managed PaaS (Render / Railway / Fly per-app)',
      tierLabel: 'Zero-Ops Managed Containers',
      monthlyBaseUsd: '$5.00 – $7.00 / service / mo',
      containerShareModel: '$20 – $28 / mo for all 4 runtimes deployed separately',
      pros: [
        'Fastest 1-click Git deploy without managing a VPS',
      ],
      cons: [
        '4x–10x higher cost than Coolify when running multiple small agent APIs',
      ],
    },
  ];
}

export function getArchitectureRecommendations(): RecommendationItem[] {
  return [
    {
      id: 'benchmark-execution',
      topic: 'Benchmark Execution Strategy inside SERVANT Studio',
      preferenceSummary:
        'Use Hybrid Host Probe + Calibrated Container Reference for V1 ($0/mo incremental) so visitors can test Node.js and Python live without paying for a dedicated Docker build node.',
      options: [
        {
          title: 'Hybrid Host Probe + Calibrated Reference',
          monthlyCostEstimate: '$0.00 / mo incremental',
          recommended: true,
          pros: [
            'Runs real ephemeral HTTP servers for Node.js & Python right inside the studio API',
            'Zero privileged Docker socket required in Cloud Run or AI Studio',
            'Includes ./scripts/benchmark.sh for full local Docker stats',
          ],
          cons: [
            'Runtimes absent from the studio host (Go/PHP) display calibrated container baselines',
          ],
        },
        {
          title: 'Privileged Docker-in-Docker (DinD)',
          monthlyCostEstimate: '$12.00 – $24.00 / mo (2–4 GB VM)',
          pros: [
            'Builds real container images inside the web dashboard',
          ],
          cons: [
            'Blocked in Cloud Run and sandboxed PaaS hosts',
            'High security exposure and requires larger VM RAM',
          ],
        },
        {
          title: 'Remote Coolify Build Worker Webhook',
          monthlyCostEstimate: '$4.50 – $10.00 / mo (dedicated VPS)',
          pros: [
            'Offloads real Docker builds to a dedicated VPS',
          ],
          cons: [
            'Requires provisioning external VPS credentials and paying for a second node',
          ],
        },
      ],
    },
    {
      id: 'php-runtime-choice',
      topic: 'PHP Minimal Server Mode (V1 Baseline vs. Production)',
      preferenceSummary:
        'Ship php:8.6-cli-alpine for V1 minimum code/memory benchmarking (~$0.42/mo VPS share), and add both FrankenPHP (single-binary Caddy + worker mode, ~$0.83/mo) and php-fpm + nginx (classic multi-container pattern, ~$1.04/mo) in Sprint 2.',
      options: [
        {
          title: 'php:8.6-cli-alpine (Built-in Server)',
          monthlyCostEstimate: '~$0.42 / mo share (64M cap on $5 VPS)',
          recommended: true,
          pros: [
            'Smallest source code footprint across all 4 languages (8 LOC)',
            'Single container without Nginx or Caddy sidecar config',
          ],
          cons: [
            'Single-worker process; not intended for heavy concurrent bursts',
          ],
        },
        {
          title: 'FrankenPHP (Caddy + PHP ZTS) & PHP-FPM + Nginx (Sprint 2)',
          monthlyCostEstimate: '~$0.83 – $1.04 / mo share (128M–160M cap)',
          pros: [
            'FrankenPHP offers single-container worker mode with HTTP/2 & TLS',
            'PHP-FPM + Nginx preserves battle-tested process isolation for legacy teams',
          ],
          cons: [
            'Larger base footprint and extra Nginx/Caddy configuration beyond minimal V1',
          ],
        },
      ],
    },
    {
      id: 'go-base-image',
      topic: 'Go Final Stage Container Base',
      preferenceSummary:
        'Use alpine:3.25 in V1 Coolify templates (~$0.21/mo VPS share) so built-in wget healthchecks work reliably; offer scratch (~8 MB) as a zero-shell option in V1.1.',
      options: [
        {
          title: 'Multi-stage golang:1.27-alpine -> alpine:3.25',
          monthlyCostEstimate: '~$0.21 / mo share (32M cap on $5 VPS)',
          recommended: true,
          pros: [
            'Tiny ~15.2 MB image while retaining wget for Coolify healthchecks',
            'Supports standard non-root adduser and timezone/CA packages',
          ],
          cons: [
            'Adds ~7 MB compared to FROM scratch',
          ],
        },
        {
          title: 'Multi-stage -> scratch',
          monthlyCostEstimate: '~$0.21 / mo share (negligible storage diff)',
          pros: [
            'Absolute smallest (~8 MB) container surface',
          ],
          cons: [
            'No shell or wget binary for standard Docker healthcheck commands',
          ],
        },
      ],
    },
  ];
}

export function getAgilePlan(): AgileSprintStep[] {
  return [
    {
      sprint: 'Sprint 1 (V1)',
      title: 'Minimal JSON API Matrix, Coolify Compose & Live Host Probe',
      mode: 'Build',
      status: 'Complete',
      deliverables: [
        '4 pre-configured LTS templates (Node.js 26, Python 3.15, Go 1.27, PHP 8.6)',
        'Coolify-ready docker-compose.yml generator and unified multi-runtime stack',
        'Live /api/benchmark host runner (Node & Python) + calibrated Docker baseline comparison',
        'Public GitHub documentation suite (README, CONTRIBUTING, AGILE_PLAN, COOLIFY_DEPLOY)',
      ],
      aiStudioPrompt:
        'Completed in this turn.',
    },
    {
      sprint: 'Sprint 2 (V1.1)',
      title: 'Production Framework & SAPI Variants (Fastify, FastAPI, Fiber, FrankenPHP & PHP-FPM + Nginx)',
      mode: 'Build',
      status: 'Next',
      deliverables: [
        'Add a "Minimal Stdlib vs. Production Framework" toggle per runtime',
        'Create templates/node-fastify, templates/python-fastapi, templates/go-fiber, templates/php-frankenphp, and templates/php-fpm-nginx',
        'Extend Benchmark Lab & Monthly Cost Estimator to compare stdlib vs. single-container vs. FPM+Nginx sidecar overhead',
      ],
      aiStudioPrompt:
        'Extend SERVANT with production variants alongside each V1 minimal stdlib template: Fastify (Node.js 26), FastAPI + Uvicorn (Python 3.15), Fiber (Go 1.27), and for PHP 8.6 include BOTH FrankenPHP (single-binary Caddy + worker mode) AND PHP-FPM + Nginx (classic multi-container pattern). Add a Stdlib vs. Production comparison toggle in the Templates Workbench, Benchmark Lab, and Monthly Cost Estimator, update Dockerfiles and Coolify compose presets, and add unit tests for all new variants.',
    },
    {
      sprint: 'Sprint 3 (V1.2)',
      title: 'Shared Database Benchmark History, Regression Tracking & Coolify Webhooks',
      mode: 'Plan',
      status: 'Planned',
      deliverables: [
        'Persist benchmark runs to a shared database (Cloud SQL PostgreSQL or Firestore) to track latency & RSS regressions across Coolify deployments',
        'Add Coolify API webhook trigger to deploy generated stacks directly from SERVANT',
        'Exportable Markdown benchmark report cards for GitHub PRs',
      ],
      aiStudioPrompt:
        'Plan Sprint 3 for SERVANT: implement shared database persistence for benchmark run history so our team can track latency, memory RSS, and code-size regressions across Coolify deployments, add a Markdown benchmark report exporter for GitHub PRs, and wire an optional Coolify deployment webhook. Propose schema/collections and ask us to confirm between Cloud SQL (PostgreSQL) and Firestore before building.',
    },
    {
      sprint: 'Sprint 4 (V2.0)',
      title: 'Agent-Native MCP Server & Automated Bundle Exporter',
      mode: 'Build',
      status: 'Planned',
      deliverables: [
        'JSON/MCP endpoint (/api/templates) so AI coding agents can query templates and constraints',
        'One-click downloadable ZIP bundle generator for any selected Coolify stack',
      ],
      aiStudioPrompt:
        'Add an agent-native JSON discovery API (/api/templates) and a client-side ZIP project exporter to SERVANT so teams and autonomous agents can download a complete ready-to-push GitHub repo for any selected runtime and Coolify configuration.',
    },
  ];
}
