import type { RuntimeTemplate } from '../servant-types';

export const PRODUCTION_PHP_TEMPLATES: RuntimeTemplate[] = [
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
