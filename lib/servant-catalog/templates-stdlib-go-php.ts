import type { RuntimeTemplate } from '../servant-types';

export const STDLIB_GO_PHP_TEMPLATES: RuntimeTemplate[] = [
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
