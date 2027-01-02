import type { RuntimeTemplate } from '../servant-types';

export const PRODUCTION_JS_PY_GO_TEMPLATES: RuntimeTemplate[] = [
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
];
