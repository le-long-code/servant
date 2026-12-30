import type {
  AgileSprintStep,
  BenchmarkMetricKey,
  BenchmarkSample,
  CodeMetrics,
  CoolifyConfigOptions,
  HostingCostTier,
  HostingUseCase,
  PhpProductionVariant,
  RecommendationItem,
  RuntimeId,
  RuntimeTemplate,
  StackCostComparison,
  StackCostEstimate,
  TemplateTier,
  VariantId,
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

export const RUNTIME_TEMPLATES: RuntimeTemplate[] = [
  {
    id: 'node',
    variantId: 'node',
    tier: 'stdlib',
    frameworkName: 'node:http (Stdlib)',
    containerCount: 1,
    architecturePattern: 'Single-Container Stdlib',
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
    variantId: 'python',
    tier: 'stdlib',
    frameworkName: 'ThreadingHTTPServer',
    containerCount: 1,
    architecturePattern: 'Single-Container Stdlib',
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
    variantId: 'go',
    tier: 'stdlib',
    frameworkName: 'net/http (Stdlib)',
    containerCount: 1,
    architecturePattern: 'Multi-Stage Static Binary',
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
    variantId: 'php',
    tier: 'stdlib',
    frameworkName: 'php -S (CLI SAPI)',
    containerCount: 1,
    architecturePattern: 'Single-Container Built-in Server',
    name: 'PHP',
    version: '8.6',
    ltsNote: 'Latest Active Stable Branch · Alpine CLI SAPI',
    baseImage: 'php:8.6-cli-alpine',
    entryFile: 'index.php',
    hostingFit: 'Minimal code footprint endpoints, shared-VPS webhooks, and PHP teams',
    summary:
      'Smallest source code footprint (8 lines) using PHP 8.6 built-in server. Ideal baseline before stepping up to FrankenPHP or PHP-FPM + Nginx.',
    pros: [
      'Smallest entry file (8 lines / ~260 bytes) of all four runtimes',
      'Low idle RAM (~16 MB) with zero composer packages',
      'Instant hot interpretation with no compilation stage',
    ],
    cons: [
      'Built-in php -S server is single-process; swap to FrankenPHP or FPM+Nginx for concurrent traffic',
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

export const PRODUCTION_TEMPLATES: RuntimeTemplate[] = [
  {
    id: 'node',
    variantId: 'node-fastify',
    tier: 'production',
    frameworkName: 'Fastify 5',
    containerCount: 1,
    architecturePattern: 'Single-Container ASGI/HTTP Framework',
    name: 'Node.js',
    version: '26 LTS · Fastify 5',
    ltsNote: 'Codename Lithium + Fastify v5 · Schema-Compiled JSON Router',
    baseImage: 'node:26-alpine',
    entryFile: 'server.mjs',
    hostingFit: 'High-throughput production JSON APIs, structured validation, and plugin hooks',
    summary:
      'Production Fastify v5 server with fast-json-stringify routing, structured error handling, and minimal npm surface on Node.js 26 Alpine.',
    pros: [
      '~2x higher req/s than naive node:http routing with built-in schema hooks',
      'Clean plugin architecture, CORS, and OpenAPI ergonomics',
      'Still runs cleanly inside a 192M memory guardrail on Coolify',
    ],
    cons: [
      'Adds ~16 MB node_modules disk footprint and ~14 MB extra baseline RSS',
      'Requires npm install step during Docker image builds',
    ],
    defaultMemoryLimit: '192M',
    defaultCpuLimit: '0.75',
    referenceBenchmark: {
      coldStartMs: 118,
      p50Ms: 0.28,
      p95Ms: 0.78,
      avgMs: 0.34,
      requestsPerSec: 34200,
      memoryRssMb: 48.6,
      imageSizeMb: 152,
    },
    files: [
      {
        id: 'server',
        filename: 'server.mjs',
        label: 'Server Code',
        content: `import Fastify from 'fastify';

const app = Fastify({ logger: false });
const port = Number(process.env.PORT || 3000);

app.get('/health', async () => ({
  status: 'healthy',
  runtime: 'node-26-fastify',
}));

app.get('/', async () => ({
  service: 'servant',
  runtime: 'node-26-fastify',
  status: 'ok',
  timestamp: new Date().toISOString(),
}));

await app.listen({ port, host: '0.0.0.0' });
`,
      },
      {
        id: 'manifest',
        filename: 'package.json',
        label: 'package.json',
        content: `{
  "name": "servant-node-fastify",
  "version": "1.0.0",
  "private": true,
  "type": "module",
  "scripts": {
    "start": "node server.mjs"
  },
  "dependencies": {
    "fastify": "^5.3.3"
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
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund
COPY server.mjs ./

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
  servant-node-fastify:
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
          memory: 192M
          cpus: "0.75"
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
    variantId: 'python-fastapi',
    tier: 'production',
    frameworkName: 'FastAPI + Uvicorn',
    containerCount: 1,
    architecturePattern: 'ASGI Multi-Worker Container',
    name: 'Python',
    version: '3.15 · FastAPI + Uvicorn',
    ltsNote: 'Python 3.15 + FastAPI 0.116 + Uvicorn 0.35 (2 Workers)',
    baseImage: 'python:3.15-slim',
    entryFile: 'server.py',
    hostingFit: 'Async AI agent gateways, Pydantic validation, and ML inference APIs',
    summary:
      'Production ASGI stack pairing FastAPI with 2-worker Uvicorn (uvloop + httptools) for 5x throughput over stdlib ThreadingHTTPServer.',
    pros: [
      '~5x higher concurrent throughput than stdlib ThreadingHTTPServer',
      'Native async/await, Pydantic v2 validation, and OpenAPI schema generation',
      'Multi-worker Uvicorn saturates multi-core VPS allocations',
    ],
    cons: [
      'Multi-worker ASGI increases RSS memory to ~64 MB (256M Coolify cap)',
      'Slower cold start (~310 ms) and larger pip layer (+48 MB)',
    ],
    defaultMemoryLimit: '256M',
    defaultCpuLimit: '0.75',
    referenceBenchmark: {
      coldStartMs: 310,
      p50Ms: 0.58,
      p95Ms: 1.45,
      avgMs: 0.69,
      requestsPerSec: 16800,
      memoryRssMb: 64.2,
      imageSizeMb: 172,
    },
    files: [
      {
        id: 'server',
        filename: 'server.py',
        label: 'Server Code',
        content: `from datetime import datetime, timezone
from fastapi import FastAPI

app = FastAPI(title="servant-python-fastapi", docs_url=None, redoc_url=None)


@app.get("/health")
async def health():
    return {"status": "healthy", "runtime": "python-3.15-fastapi"}


@app.get("/")
async def root():
    return {
        "service": "servant",
        "runtime": "python-3.15-fastapi",
        "status": "ok",
        "timestamp": datetime.now(timezone.utc).isoformat(),
    }
`,
      },
      {
        id: 'manifest',
        filename: 'requirements.txt',
        label: 'requirements.txt',
        content: `fastapi==0.116.1
uvicorn[standard]==0.35.0
`,
      },
      {
        id: 'dockerfile',
        filename: 'Dockerfile',
        label: 'Dockerfile',
        content: `FROM python:3.15-slim

WORKDIR /app
COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt
COPY server.py ./

ENV PYTHONUNBUFFERED=1
ENV PYTHONDONTWRITEBYTECODE=1
ENV PORT=3000
EXPOSE 3000

RUN useradd -r -s /bin/false servant
USER servant

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \\
  CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:3000/health')" || exit 1

CMD ["sh", "-c", "uvicorn server:app --host 0.0.0.0 --port \${PORT:-3000} --workers 2 --no-access-log"]
`,
      },
      {
        id: 'compose',
        filename: 'docker-compose.yml',
        label: 'Coolify Compose',
        content: `services:
  servant-python-fastapi:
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
          memory: 256M
          cpus: "0.75"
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
    variantId: 'go-fiber',
    tier: 'production',
    frameworkName: 'Fiber v2',
    containerCount: 1,
    architecturePattern: 'Multi-Stage Static Binary (fasthttp)',
    name: 'Go',
    version: '1.27 · Fiber v2',
    ltsNote: 'Go 1.27 + Fiber v2 (fasthttp) · Static Alpine Binary',
    baseImage: 'golang:1.27-alpine -> alpine:3.25',
    entryFile: 'main.go',
    hostingFit: 'Ultra-low-latency API gateways, middleware chains, and dense Coolify clusters',
    summary:
      'Production Go Fiber v2 server powered by fasthttp zero-allocation routing. Compiles to a single ~21 MB Alpine image with 12.8 MB RSS.',
    pros: [
      'Highest throughput (~78,000 req/s) and lowest p50 latency (0.11 ms)',
      'Express-style middleware, rate-limiting, and body parsing out of the box',
      'Still fits inside a 48M Coolify memory cap (5.4 MB above net/http stdlib)',
    ],
    cons: [
      'Uses fasthttp rather than net/http (standard http.Handler middleware needs adapter)',
      'Adds ~6 MB binary weight vs stdlib net/http',
    ],
    defaultMemoryLimit: '48M',
    defaultCpuLimit: '0.50',
    referenceBenchmark: {
      coldStartMs: 18,
      p50Ms: 0.11,
      p95Ms: 0.29,
      avgMs: 0.14,
      requestsPerSec: 78000,
      memoryRssMb: 12.8,
      imageSizeMb: 21.4,
    },
    files: [
      {
        id: 'server',
        filename: 'main.go',
        label: 'Server Code',
        content: `package main

import (
	"os"
	"time"

	"github.com/gofiber/fiber/v2"
)

func main() {
	port := os.Getenv("PORT")
	if port == "" {
		port = "3000"
	}

	app := fiber.New(fiber.Config{DisableStartupMessage: true})

	app.Get("/health", func(c *fiber.Ctx) error {
		return c.JSON(fiber.Map{"status": "healthy", "runtime": "go-1.27-fiber"})
	})

	app.Get("/", func(c *fiber.Ctx) error {
		return c.JSON(fiber.Map{
			"service":   "servant",
			"runtime":   "go-1.27-fiber",
			"status":    "ok",
			"timestamp": time.Now().UTC().Format(time.RFC3339Nano),
		})
	})

	_ = app.Listen("0.0.0.0:" + port)
}
`,
      },
      {
        id: 'manifest',
        filename: 'go.mod',
        label: 'go.mod',
        content: `module servant-go-fiber

go 1.27

require github.com/gofiber/fiber/v2 v2.52.6
`,
      },
      {
        id: 'dockerfile',
        filename: 'Dockerfile',
        label: 'Dockerfile',
        content: `FROM golang:1.27-alpine AS builder
WORKDIR /src
COPY go.mod main.go ./
RUN go mod tidy && CGO_ENABLED=0 GOOS=linux go build -ldflags="-s -w" -o /servant-go-fiber .

FROM alpine:3.25
WORKDIR /app
COPY --from=builder /servant-go-fiber ./servant-go-fiber

ENV PORT=3000
EXPOSE 3000

RUN adduser -D -H servant
USER servant

HEALTHCHECK --interval=30s --timeout=3s --start-period=3s --retries=3 \\
  CMD wget -qO- http://127.0.0.1:3000/health >/dev/null || exit 1

CMD ["./servant-go-fiber"]
`,
      },
      {
        id: 'compose',
        filename: 'docker-compose.yml',
        label: 'Coolify Compose',
        content: `services:
  servant-go-fiber:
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
          memory: 48M
          cpus: "0.50"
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
    variantId: 'php-frankenphp',
    tier: 'production',
    frameworkName: 'FrankenPHP (Caddy + Worker)',
    containerCount: 1,
    architecturePattern: 'Single-Binary Caddy + PHP ZTS Worker',
    name: 'PHP',
    version: '8.6 · FrankenPHP Worker',
    ltsNote: 'PHP 8.6 ZTS + Caddy 2 Embedded Worker Mode',
    baseImage: 'dunglas/frankenphp:1-php8.6-alpine',
    entryFile: 'index.php',
    hostingFit: 'Modern single-container PHP APIs with persistent worker memory & HTTP/2',
    summary:
      'Single-binary Caddy + PHP 8.6 ZTS server running in persistent worker mode. Keeps PHP booted in memory across requests with zero Nginx sidecar.',
    pros: [
      'Single container (Caddy + PHP ZTS) — no FastCGI socket or Nginx sidecar needed',
      'Worker mode keeps runtime warm in memory for ~5.5x throughput over php -S',
      'Built-in HTTP/2, HTTP/3, Early Hints, and graceful worker restarts',
    ],
    cons: [
      'Larger base image (~138 MB) due to embedded Caddy + Go runtime',
      'Worker scripts must avoid leaking global state across requests',
    ],
    defaultMemoryLimit: '128M',
    defaultCpuLimit: '0.50',
    referenceBenchmark: {
      coldStartMs: 74,
      p50Ms: 0.34,
      p95Ms: 0.92,
      avgMs: 0.41,
      requestsPerSec: 22400,
      memoryRssMb: 38.4,
      imageSizeMb: 138,
    },
    files: [
      {
        id: 'server',
        filename: 'index.php',
        label: 'Server Code',
        content: `<?php
ignore_user_abort(true);

$handler = static function (): void {
    header('Content-Type: application/json');
    $path = parse_url($_SERVER['REQUEST_URI'] ?? '/', PHP_URL_PATH);
    echo json_encode(
        $path === '/health'
            ? ['status' => 'healthy', 'runtime' => 'php-8.6-frankenphp']
            : ['service' => 'servant', 'runtime' => 'php-8.6-frankenphp', 'status' => 'ok', 'timestamp' => gmdate('c')]
    );
};

if (function_exists('frankenphp_handle_request')) {
    while (frankenphp_handle_request($handler)) {
        gc_collect_cycles();
    }
} else {
    $handler();
}
`,
      },
      {
        id: 'proxy',
        filename: 'Caddyfile',
        label: 'Caddyfile',
        content: `{
	admin off
	frankenphp {
		num_threads 2
	}
}

:{$PORT:3000} {
	root * /app
	php_server {
		worker /app/index.php 2
	}
}
`,
      },
      {
        id: 'dockerfile',
        filename: 'Dockerfile',
        label: 'Dockerfile',
        content: `FROM dunglas/frankenphp:1-php8.6-alpine

WORKDIR /app
COPY Caddyfile /etc/caddy/Caddyfile
COPY index.php /app/index.php

ENV PORT=3000
ENV FRANKENPHP_CONFIG="worker /app/index.php"
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \\
  CMD wget -qO- http://127.0.0.1:3000/health >/dev/null || exit 1

CMD ["frankenphp", "run", "--config", "/etc/caddy/Caddyfile"]
`,
      },
      {
        id: 'compose',
        filename: 'docker-compose.yml',
        label: 'Coolify Compose',
        content: `services:
  servant-php-frankenphp:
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
    id: 'php',
    variantId: 'php-fpm-nginx',
    tier: 'production',
    frameworkName: 'PHP-FPM + Nginx',
    containerCount: 2,
    architecturePattern: 'Classic Multi-Container (FPM + Nginx Sidecar)',
    name: 'PHP',
    version: '8.6 · PHP-FPM + Nginx',
    ltsNote: 'php:8.6-fpm-alpine + nginx:1.27-alpine · FastCGI Sidecar',
    baseImage: 'php:8.6-fpm-alpine + nginx:1.27-alpine',
    entryFile: 'index.php',
    hostingFit: 'Traditional enterprise PHP stacks requiring strict Nginx/FPM process isolation',
    summary:
      'Classic 2-container production pattern pairing Nginx 1.27 Alpine reverse proxy over FastCGI (:9000) with PHP 8.6 FPM + OPcache.',
    pros: [
      'Strict process & container isolation between static/HTTP ingress (Nginx) and PHP workers',
      'Zero shared-state leak risks — each request runs in an isolated FPM worker pool',
      'Battle-tested FastCGI tuning for existing DevOps & SRE teams',
    ],
    cons: [
      'Requires 2 containers (96M FPM + 64M Nginx = 160M total cap) and extra FastCGI hop',
      'Higher combined memory (~44.6 MB RSS) and image footprint (~141 MB) than FrankenPHP',
    ],
    defaultMemoryLimit: '160M',
    defaultCpuLimit: '0.75',
    referenceBenchmark: {
      coldStartMs: 145,
      p50Ms: 0.62,
      p95Ms: 1.55,
      avgMs: 0.74,
      requestsPerSec: 11800,
      memoryRssMb: 44.6,
      imageSizeMb: 141,
    },
    files: [
      {
        id: 'server',
        filename: 'index.php',
        label: 'Server',
        content: `<?php
header('Content-Type: application/json');
$path = parse_url($_SERVER['REQUEST_URI'] ?? '/', PHP_URL_PATH);
echo json_encode(
  $path === '/health'
    ? ['status' => 'healthy', 'runtime' => 'php-8.6-fpm-nginx']
    : ['service' => 'servant', 'runtime' => 'php-8.6-fpm-nginx', 'status' => 'ok', 'timestamp' => gmdate('c')]
);
`,
      },
      {
        id: 'proxy',
        filename: 'nginx.conf',
        label: 'nginx.conf',
        content: `server {
    listen 3000;
    server_name _;
    root /app;

    # Re-resolve Docker service DNS so recreating php-fpm never leaves a stale IP.
    resolver 127.0.0.11 valid=5s ipv6=off;
    resolver_timeout 2s;

    location / {
        include fastcgi_params;
        fastcgi_param SCRIPT_FILENAME /app/index.php;
        fastcgi_param REQUEST_URI $request_uri;
        fastcgi_connect_timeout 2s;
        set $php_fpm_upstream php-fpm:9000;
        fastcgi_pass $php_fpm_upstream;
    }
}
`,
      },
      {
        id: 'dockerfile',
        filename: 'Dockerfile',
        label: 'FPM Docker',
        content: `FROM php:8.6-fpm-alpine

WORKDIR /app
RUN printf "[www]\nclear_env = no\n" > /usr/local/etc/php-fpm.d/zz-servant.conf
COPY index.php /app/index.php

EXPOSE 9000

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \\
  CMD php-fpm -t >/dev/null || exit 1

CMD ["php-fpm", "-F"]
`,
      },
      {
        id: 'dockerfile-sidecar',
        filename: 'Dockerfile.nginx',
        label: 'Nginx Docker',
        content: `FROM nginx:1.27-alpine

COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY index.php /app/index.php

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \\
  CMD wget -qO- http://127.0.0.1:3000/health >/dev/null || exit 1
`,
      },
      {
        id: 'compose',
        filename: 'docker-compose.yml',
        label: 'Compose',
        content: `services:
  php-fpm:
    build:
      context: .
      dockerfile: Dockerfile
    restart: unless-stopped
    deploy:
      resources:
        limits:
          memory: 96M
          cpus: "0.50"

  servant-php-fpm-nginx:
    build:
      context: .
      dockerfile: Dockerfile.nginx
    depends_on:
      - php-fpm
    expose:
      - "3000"
    restart: unless-stopped
    deploy:
      resources:
        limits:
          memory: 64M
          cpus: "0.25"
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

export function generateCoolifyCompose(options: CoolifyConfigOptions): string {
  const runtimes =
    options.selectedRuntimes.length > 0 ? options.selectedRuntimes : (['go'] as RuntimeId[]);
  const profile = HOSTING_USE_CASES[options.useCase];
  const port = Math.min(65535, Math.max(1024, Math.round(options.port || 3000)));
  const cleanDomain = options.domain.trim().replace(/^https?:\/\//, '');
  const tier: TemplateTier = options.tier ?? 'stdlib';
  const phpProdVariant: PhpProductionVariant =
    options.phpProductionVariant ?? 'php-frankenphp';
  const enablePluginVolume = Boolean(options.enablePluginVolume);
  const useSharedVolumeName = runtimes.length === 1;

  const lines: string[] = ['services:'];
  const declaredVolumes: string[] = [];

  for (const rt of runtimes) {
    const variantId = resolveVariantId(rt, tier, phpProdVariant);

    if (variantId === 'php-fpm-nginx') {
      const fpmMem = profile.productionMemoryCap['php-fpm-nginx'].sidecarFpm ?? '96M';
      const fpmCpu = profile.productionCpuCap['php-fpm-nginx'].sidecarFpm ?? '0.50';
      const nginxMem = profile.productionMemoryCap['php-fpm-nginx'].sidecarNginx ?? '64M';
      const nginxCpu = profile.productionCpuCap['php-fpm-nginx'].sidecarNginx ?? '0.25';
      const phpVolumeName = useSharedVolumeName ? 'servant_data' : 'servant_php_fpm_data';
      if (enablePluginVolume) {
        declaredVolumes.push(phpVolumeName);
      }

      lines.push('  servant-php-fpm:');
      lines.push('    build:');
      lines.push('      context: ./templates/php-fpm-nginx');
      lines.push('      dockerfile: Dockerfile');
      if (enablePluginVolume) {
        lines.push('    environment:');
        lines.push('      - ADMIN_TOKEN=${ADMIN_TOKEN:-}');
        lines.push('    volumes:');
        lines.push(`      - ${phpVolumeName}:/app/data`);
      }
      lines.push(`    restart: ${options.restartPolicy}`);
      if (options.enableResourceLimits) {
        lines.push('    deploy:');
        lines.push('      resources:');
        lines.push('        limits:');
        lines.push(`          memory: ${fpmMem}`);
        lines.push(`          cpus: "${fpmCpu}"`);
      }
      if (options.enableHealthcheck) {
        lines.push('    healthcheck:');
        lines.push('      test: ["CMD", "php-fpm", "-t"]');
        lines.push('      interval: 30s');
        lines.push('      timeout: 3s');
        lines.push('      retries: 3');
        lines.push('      start_period: 5s');
      }

      const nginxService = 'servant-php-fpm-nginx';
      lines.push(`  ${nginxService}:`);
      lines.push('    build:');
      lines.push('      context: ./templates/php-fpm-nginx');
      lines.push('      dockerfile: Dockerfile.nginx');
      lines.push('    depends_on:');
      lines.push('      - servant-php-fpm');
      if (enablePluginVolume) {
        lines.push('    volumes:');
        lines.push(`      - ${phpVolumeName}:/app/data:ro`);
      }
      lines.push('    expose:');
      lines.push(`      - "${port}"`);
      lines.push(`    restart: ${options.restartPolicy}`);

      if (cleanDomain) {
        const hostLabel =
          runtimes.length === 1 ? cleanDomain : `php.${cleanDomain}`;
        lines.push('    labels:');
        lines.push('      - "traefik.enable=true"');
        lines.push(
          `      - "traefik.http.routers.${nginxService}.rule=Host(\`${hostLabel}\`)"`
        );
        lines.push(
          `      - "traefik.http.services.${nginxService}.loadbalancer.server.port=${port}"`
        );
      }

      if (options.enableResourceLimits) {
        lines.push('    deploy:');
        lines.push('      resources:');
        lines.push('        limits:');
        lines.push(`          memory: ${nginxMem}`);
        lines.push(`          cpus: "${nginxCpu}"`);
      }

      if (options.enableHealthcheck) {
        lines.push('    healthcheck:');
        lines.push(
          `      test: ["CMD", "wget", "-qO-", "http://127.0.0.1:${port}/health"]`
        );
        lines.push('      interval: 30s');
        lines.push('      timeout: 3s');
        lines.push('      retries: 3');
        lines.push('      start_period: 5s');
      }
      continue;
    }

    const isProd = tier === 'production';
    const serviceName = `servant-${variantId}`;
    const volumeName = useSharedVolumeName
      ? 'servant_data'
      : `servant_${variantId.replace(/-/g, '_')}_data`;
    if (enablePluginVolume) {
      declaredVolumes.push(volumeName);
    }

    const memLimit = isProd
      ? profile.productionMemoryCap[variantId as Exclude<VariantId, RuntimeId>].total
      : profile.memoryCap[rt];
    const cpuLimit = isProd
      ? profile.productionCpuCap[variantId as Exclude<VariantId, RuntimeId>].total
      : profile.cpuCap[rt];

    lines.push(`  ${serviceName}:`);
    lines.push('    build:');
    lines.push(`      context: ./templates/${variantId}`);
    lines.push('      dockerfile: Dockerfile');
    lines.push('    environment:');
    lines.push(`      - PORT=${port}`);
    if (rt === 'node') {
      lines.push('      - NODE_ENV=production');
    }
    if (rt === 'python') {
      lines.push('      - PYTHONUNBUFFERED=1');
    }
    if (enablePluginVolume) {
      lines.push('      - ADMIN_TOKEN=${ADMIN_TOKEN:-}');
      lines.push('    volumes:');
      lines.push(`      - ${volumeName}:/app/data`);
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

  if (enablePluginVolume && declaredVolumes.length > 0) {
    lines.push('');
    lines.push('volumes:');
    for (const vol of declaredVolumes) {
      lines.push(`  ${vol}:`);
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
  useCase: HostingUseCase,
  options?: {
    tier?: TemplateTier;
    phpProductionVariant?: PhpProductionVariant;
  }
): StackCostEstimate {
  const runtimes =
    selectedRuntimes.length > 0 ? selectedRuntimes : (['go'] as RuntimeId[]);
  const profile = HOSTING_USE_CASES[useCase];
  const tier: TemplateTier = options?.tier ?? 'stdlib';
  const phpProdVariant: PhpProductionVariant =
    options?.phpProductionVariant ?? 'php-frankenphp';

  let totalMemoryMb = 0;
  let totalCpuCores = 0;

  for (const rt of runtimes) {
    if (tier === 'stdlib') {
      totalMemoryMb += parseMemoryMb(profile.memoryCap[rt]);
      totalCpuCores += Number(profile.cpuCap[rt]);
    } else {
      const variantId = resolveVariantId(rt, 'production', phpProdVariant) as Exclude<
        VariantId,
        RuntimeId
      >;
      totalMemoryMb += parseMemoryMb(profile.productionMemoryCap[variantId].total);
      totalCpuCores += Number(profile.productionCpuCap[variantId].total);
    }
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

export function compareStdlibVsProductionCost(
  selectedRuntimes: RuntimeId[],
  useCase: HostingUseCase,
  phpProductionVariant: PhpProductionVariant = 'php-frankenphp'
): StackCostComparison {
  const stdlib = calculateStackMonthlyCost(selectedRuntimes, useCase, {
    tier: 'stdlib',
  });
  const production = calculateStackMonthlyCost(selectedRuntimes, useCase, {
    tier: 'production',
    phpProductionVariant,
  });

  return {
    stdlib,
    production,
    memoryDeltaMb: production.totalMemoryMb - stdlib.totalMemoryMb,
    cpuDeltaCores: Number((production.totalCpuCores - stdlib.totalCpuCores).toFixed(2)),
    entryVpsDeltaUsd: Number(
      (production.entryVpsMonthlyShareUsd - stdlib.entryVpsMonthlyShareUsd).toFixed(2)
    ),
    hetzner4GbDeltaUsd: Number(
      (production.hetzner4GbMonthlyShareUsd - stdlib.hetzner4GbMonthlyShareUsd).toFixed(2)
    ),
    densityDelta: production.maxCopiesOn1GbVps - stdlib.maxCopiesOn1GbVps,
  };
}

export function getHostingCostTiers(): HostingCostTier[] {
  return [
    {
      provider: 'Coolify on Entry VPS (Hetzner CX22 / DO 1 GB)',
      tierLabel: 'Always-On Self-Hosted (Preferred)',
      monthlyBaseUsd: '$4.50 – $6.00 / mo flat',
      containerShareModel: '$0.05 – $1.67 / container / mo amortized',
      recommendedForV1: true,
      pros: [
        'Predictable flat monthly bill regardless of request volume',
        'Fits 7–48 stdlib or 3–32 production SERVANT containers on a single node',
        'Zero cold-start penalty for agent tool callbacks',
      ],
      cons: [
        'Requires basic VPS provisioning and OS security updates',
      ],
    },
    {
      provider: 'Google Cloud Run / Serverless Containers',
      tierLabel: 'Scale-to-Zero Pay-Per-Use',
      monthlyBaseUsd: '$0.00 idle · ~$4 – $22 / mo active',
      containerShareModel: 'Billed per vCPU-second + GiB-second above free tier',
      pros: [
        '$0/mo for spiky dev/staging agent endpoints that sit idle',
        'Zero server maintenance and automatic HTTPS scaling',
      ],
      cons: [
        'Cold starts affect FastAPI/Fastify unless min-instances >= 1 (~$14+/mo)',
      ],
    },
    {
      provider: 'Managed PaaS (Render / Railway / Fly per-app)',
      tierLabel: 'Zero-Ops Managed Containers',
      monthlyBaseUsd: '$5.00 – $7.00 / service / mo',
      containerShareModel: '$20 – $35 / mo for multi-runtime or FPM+Nginx sidecar deploys',
      pros: [
        'Fastest 1-click Git deploy without managing a VPS',
      ],
      cons: [
        '4x–10x higher cost than Coolify when running multiple small agent APIs or sidecars',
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
        'Use Hybrid Host Probe + Calibrated Container Reference ($0/mo incremental) so visitors can test Node.js and Python live without paying for a dedicated Docker build node.',
      options: [
        {
          title: 'Hybrid Host Probe + Calibrated Reference',
          monthlyCostEstimate: '$0.00 / mo incremental',
          recommended: true,
          pros: [
            'Runs real ephemeral HTTP servers for Node.js & Python right inside the studio API',
            'Zero privileged Docker socket required in Cloud Run or AI Studio',
            'Includes ./scripts/benchmark.sh for full local Docker stats across all 9 variants',
          ],
          cons: [
            'Runtimes/frameworks absent from the studio host display calibrated container baselines',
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
      topic: 'PHP Minimal Server Mode vs. FrankenPHP & PHP-FPM + Nginx',
      preferenceSummary:
        'Use php:8.6-cli-alpine for minimal stdlib baselines (~$0.42/mo VPS share), FrankenPHP (single-binary Caddy + worker mode, ~$0.83/mo) for modern single-container throughput, and PHP-FPM + Nginx (~$1.04/mo) when strict FastCGI process isolation is required.',
      options: [
        {
          title: 'FrankenPHP (Caddy + PHP ZTS Worker)',
          monthlyCostEstimate: '~$0.83 / mo share (128M cap on $5 VPS)',
          recommended: true,
          pros: [
            'Single container with HTTP/2, TLS, and persistent worker memory (~5.5x req/s over php -S)',
            'No separate Nginx container or FastCGI TCP socket hop',
          ],
          cons: [
            'Larger base image (~138 MB) and requires stateless worker hygiene',
          ],
        },
        {
          title: 'PHP-FPM + Nginx (Classic Multi-Container)',
          monthlyCostEstimate: '~$1.04 / mo share (96M FPM + 64M Nginx)',
          pros: [
            'Strict process and container isolation between Nginx ingress and PHP workers',
            'Zero cross-request state leaks; familiar SRE tuning',
          ],
          cons: [
            'Deploys 2 containers per service and adds +32M memory cap over FrankenPHP',
          ],
        },
        {
          title: 'php:8.6-cli-alpine (Stdlib Baseline)',
          monthlyCostEstimate: '~$0.42 / mo share (64M cap on $5 VPS)',
          pros: [
            'Smallest source code footprint across all runtimes (8 LOC)',
            'Zero composer or proxy files',
          ],
          cons: [
            'Single-process built-in server; not intended for concurrent production traffic',
          ],
        },
      ],
    },
    {
      id: 'go-base-image',
      topic: 'Go Stdlib net/http vs. Fiber v2',
      preferenceSummary:
        'Default to stdlib net/http on alpine:3.25 (~$0.21/mo VPS share, 32M cap) for ultra-dense microservices, or step up to Fiber v2 (~$0.31/mo, 48M cap) when Express-style middleware and ~78k req/s fasthttp throughput are needed.',
      options: [
        {
          title: 'Go 1.27 net/http -> alpine:3.25',
          monthlyCostEstimate: '~$0.21 / mo share (32M cap on $5 VPS)',
          recommended: true,
          pros: [
            'Tiny ~15.2 MB image with wget for Coolify healthchecks',
            'Zero external Go modules and lowest RSS memory (7.4 MB)',
          ],
          cons: [
            'Minimal routing ergonomics compared to Fiber',
          ],
        },
        {
          title: 'Go 1.27 Fiber v2 -> alpine:3.25',
          monthlyCostEstimate: '~$0.31 / mo share (48M cap on $5 VPS)',
          pros: [
            'Highest raw throughput (~78,000 req/s) via fasthttp zero-alloc router',
            'Built-in middleware ecosystem (CORS, rate limiter, structured JSON)',
          ],
          cons: [
            'Adds +6.2 MB image weight and fasthttp compatibility considerations',
          ],
        },
      ],
    },
    {
      id: 'plugin-ecosystem',
      topic: 'Common Framework & Dynamic ZIP Plugin System Across All 4 Languages',
      preferenceSummary:
        'Keep one unified /admin/plugins/* ZIP control plane and /p/:pluginId/* catch-all dispatcher across all 9 variants, using wazero WASM for Go (preserving CGO_ENABLED=0), Worker Threads for Node.js, zipfile + importlib for Python, and closure-returning scripts + opcache_invalidate for PHP.',
      options: [
        {
          title: 'Go + wazero (WASM) / Node Worker Threads',
          monthlyCostEstimate: '+8–15 MB Go binary · +12–20 MB Node RSS',
          recommended: true,
          pros: [
            'True deterministic memory unload on deactivate/uninstall (Close / terminate)',
            'Crash & sandbox isolation protects the host API server from buggy plugins',
            'Preserves CGO_ENABLED=0 static Go builds without .so ABI lock-in',
          ],
          cons: [
            'Go plugins require compiling to .wasm before creating the upload .zip',
          ],
        },
        {
          title: 'Python zipfile + importlib / PHP ZipArchive + Closures',
          monthlyCostEstimate: '0 MB extra deps (Python) · +2 MB ext-zip (PHP)',
          pros: [
            'Minimal boilerplate and immediate source-level interpretation from .zip',
            'PHP-FPM + Nginx provides zero-leak per-request unload automatically',
          ],
          cons: [
            'Multi-worker Uvicorn and FrankenPHP worker mode need shared registry sync or closure hygiene',
          ],
        },
        {
          title: 'In-Process Go .so Plugins / Unisolated Node ESM import()',
          monthlyCostEstimate: 'Requires CGO_ENABLED=1 (Go) · Leaks heap (Node)',
          pros: [
            'Native function-call speed without serialization overhead',
          ],
          cons: [
            'Go stdlib plugin (.so) cannot unload (no dlclose) and breaks static Alpine portability',
            'V8 ESM module cache retains deactivated plugin memory until process restart',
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
      recommendedModel: 'Gemini 4 Neon',
      status: 'Complete',
      deliverables: [
        '4 pre-configured LTS templates (Node.js 26, Python 3.15, Go 1.27, PHP 8.6)',
        'Coolify-ready docker-compose.yml generator and unified multi-runtime stack',
        'Live /api/benchmark host runner (Node & Python) + calibrated Docker baseline comparison',
        'Public GitHub documentation suite (README, CONTRIBUTING, AGILE_PLAN, COOLIFY_DEPLOY)',
      ],
      aiStudioPrompt: 'Completed in V1.',
    },
    {
      sprint: 'Sprint 2 (V1.1)',
      title: 'Production Framework & SAPI Variants (Fastify, FastAPI, Fiber, FrankenPHP & PHP-FPM + Nginx)',
      mode: 'Build',
      recommendedModel: 'Gemini 4 Neon',
      status: 'Complete',
      deliverables: [
        'Stdlib vs. Production comparison toggle across Templates Workbench, Benchmark Lab, and Monthly Cost Estimator',
        '5 production template directories: node-fastify, python-fastapi, go-fiber, php-frankenphp, and multi-container php-fpm-nginx',
        'Updated Dockerfiles, Coolify compose presets (including 2-container FPM+Nginx sidecar), and full unit test coverage',
      ],
      aiStudioPrompt: 'Completed in V1.1.',
    },
    {
      sprint: 'Sprint 3 (V1.2)',
      title: 'Cloud SQL Benchmark History, Regression Tracking & Coolify Webhooks',
      mode: 'Plan',
      recommendedModel: 'Gemini 4 Carbon',
      status: 'Complete',
      deliverables: [
        'Cloud SQL (PostgreSQL) persistence via Drizzle ORM for benchmark runs, samples, and pinned baselines',
        'Firebase Auth (Google Sign-In) gating saved runs, baselines, and Coolify webhook triggers',
        'Automatic >10% p50 latency or RSS regression flagging and GitHub PR Markdown report exporter',
        'Server-side Coolify deployment webhook dispatcher with SSRF checks and PostgreSQL audit logs',
      ],
      aiStudioPrompt: 'Completed in V1.2.',
    },
    {
      sprint: 'Sprint 4 (V2.0)',
      title: 'Agent-Native MCP Server & Automated Bundle Exporter',
      mode: 'Build',
      recommendedModel: 'Gemini 4 Hydrogen',
      status: 'Next',
      deliverables: [
        'JSON/MCP endpoint (/api/templates) so AI coding agents can query templates and constraints',
        'One-click downloadable ZIP bundle generator for any selected Coolify stack',
      ],
      aiStudioPrompt:
        'Add an agent-native JSON discovery API (/api/templates) and a client-side ZIP project exporter to SERVANT so teams and autonomous agents can download a complete ready-to-push GitHub repo for any selected runtime and Coolify configuration.',
    },
    {
      sprint: 'Sprint 5 (V2.1)',
      title: 'Multi-Region Container Probe Runner & GitHub PR Exporter',
      mode: 'Build',
      recommendedModel: 'Gemini 4 Hydrogen',
      status: 'Planned',
      deliverables: [
        'Remote Coolify probe runner webhook integration for real multi-region Docker stats',
        'GitHub PR branch/gist export for benchmark regression summaries',
      ],
      aiStudioPrompt:
        'Implement a remote Coolify probe runner integration and one-click GitHub PR benchmark summary exporter in SERVANT, keeping all secrets server-side and adding unit tests for payload formatting.',
    },
    {
      sprint: 'Sprint 6 (V2.2)',
      title: 'Common Framework & Admin ZIP Plugin Ecosystem Across All Templates',
      mode: 'Build',
      recommendedModel: 'Gemini 4 Neon',
      status: 'Complete',
      deliverables: [
        'Unified /admin/plugins/* upload, activate, deactivate, uninstall & /p/:pluginId/* catch-all dispatcher across all 9 variants',
        'Zip Slip / zip-bomb validation + /app/data persistent volume mounts in templates/* Dockerfiles and Compose',
        'Language-specific loaders: wazero WASM (Go), worker_threads (Node), zipfile/importlib (Python), ZipArchive + closures (PHP)',
        'SERVANT Studio interactive Admin Plugin Manager tester, Coolify /app/data volume toggle, and scripts/test-plugins.sh smoke suite',
      ],
      aiStudioPrompt: 'Completed in V2.2.',
    },
    {
      sprint: 'Sprint 7 (V2.3)',
      title: 'Security Audit & DX Hardening Across Plugin Runtimes',
      mode: 'Plan',
      recommendedModel: 'Gemini 4 Carbon',
      status: 'Planned',
      deliverables: [
        'Process/fuel sandboxing parity: wazero fuel metering, Node runaway-CPU worker termination, Python subprocess & PHP open_basedir profiles',
        'ADMIN_TOKEN minimum-entropy guardrails, sliding-window auth rate limiting (429), and structured admin audit logs',
        'Committed go.sum lockfiles, optional Ed25519 plugin signatures, and GitHub Actions 9-template Docker CI matrix',
      ],
      aiStudioPrompt:
        'Using docs/RELEASE_V2.2.md and docs/PLUGIN_ECOSYSTEM.md, design and implement Sprint 7 (SERVANT V2.3) security & DX hardening: add wazero instruction/fuel metering and Node runaway-CPU worker termination, introduce ADMIN_TOKEN minimum-entropy + rate-limiting guardrails, commit go.sum lockfiles, and add a GitHub Actions 9-template Docker matrix running VARIANT=all MODE=docker ./scripts/test-plugins.sh.',
    },
    {
      sprint: 'Sprint 8 (V2.4)',
      title: 'Per-Server Stateless MCP Server Across All 9 Templates',
      mode: 'Plan',
      recommendedModel: 'Gemini 4 Carbon',
      status: 'Planned',
      deliverables: [
        'Unified stateless Streamable HTTP endpoint (POST /mcp, JSON-RPC 2.0, revision 2026-07-28) across all 9 server templates',
        'Separate fail-closed MCP_TOKEN bearer auth (HTTP 503/401), Origin DNS-rebinding guard (403), and mirrored Mcp-* headers',
        '4 core tools + 2 read-only resources + dynamic auto-exposure of active V2.2 plugin routes via plugin_<id>_<routeSlug>',
        '6-conversation Google AI Studio playbook, interactive Studio MCP Plan tab, and scripts/test-mcp.sh smoke suite',
      ],
      aiStudioPrompt:
        'Using docs/AGILE_PLAN.md (Sprint 8 — Per-Server MCP Playbook), start Conversation 1 in Plan mode to create docs/MCP_ECOSYSTEM.md and docs/mcp-contract/ schemas covering POST /mcp stateless JSON-RPC 2.0 (2026-07-28), separate fail-closed MCP_TOKEN (503/401), Origin validation (403), 4 core tools, 2 resources, and auto-exposed active V2.2 plugin tools (plugin_<id>_<routeSlug>). At the end, provide the copy-ready prompt for Conversation 2.',
    },
  ];
}

