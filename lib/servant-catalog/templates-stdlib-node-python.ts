import type { RuntimeTemplate } from '../servant-types';

export const STDLIB_NODE_PYTHON_TEMPLATES: RuntimeTemplate[] = [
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
];
