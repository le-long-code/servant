import { ALL_TEMPLATES } from './servant-catalog';
import { REGRESSION_THRESHOLD_PCT } from './servant-regression';
import type { VariantId } from './servant-types';

export const DOCS_PLUGIN_SECURITY_LIMITS = {
  MAX_PLUGIN_ZIP_BYTES: 5 * 1024 * 1024,
  MAX_PLUGIN_UNCOMPRESSED_BYTES: 25 * 1024 * 1024,
  MAX_PLUGIN_ENTRY_COUNT: 200,
  MAX_COMPRESSION_RATIO: 100,
} as const;

export interface DocCodeBlock {
  label: string;
  language: string;
  code: string;
}

export interface DocTableData {
  caption?: string;
  headers: string[];
  rows: string[][];
}

export interface DocSection {
  id: string;
  title: string;
  summary: string;
  paragraphs: string[];
  bullets?: string[];
  codeBlocks?: DocCodeBlock[];
  table?: DocTableData;
  note?: string;
}

export interface DocChapter {
  id:
    | 'getting-started'
    | 'runtimes'
    | 'vps-cloud-init'
    | 'coolify-deploy'
    | 'benchmarking'
    | 'api-reference'
    | 'client-tutorials';
  number: string;
  title: string;
  shortTitle: string;
  audience: string;
  updatedAt: string;
  summary: string;
  keywords: string[];
  sections: DocSection[];
}

export interface DocChapterSearchResult {
  chapter: DocChapter;
  matchingSectionIds: string[];
  matchCount: number;
}

export interface StudioApiEndpointDoc {
  method: 'GET' | 'POST' | 'DELETE';
  path: string;
  auth: 'Public' | 'Firebase Bearer' | 'Ingest Bearer';
  purpose: string;
  requestOrQuery: string;
}

export interface EnvVarDoc {
  name: string;
  scope: 'Server Secret' | 'Platform Runtime' | 'Container Runtime';
  required: string;
  description: string;
}

export const CLOUD_INIT_YAML = `#cloud-config
package_update: true
package_upgrade: true

packages:
  - ufw
  - fail2ban
  - jq
  - git
  - curl
  - sysstat
  - unattended-upgrades

users:
  - name: deploy
    groups: [sudo, docker]
    shell: /bin/bash
    sudo: ["ALL=(ALL) NOPASSWD:ALL"]
    ssh_authorized_keys:
      - <YOUR_SSH_PUBLIC_KEY>

write_files:
  - path: /etc/ssh/sshd_config.d/99-hardening.conf
    permissions: "0644"
    content: |
      PermitRootLogin no
      PasswordAuthentication no
      KbdInteractiveAuthentication no
      MaxAuthTries 3

  - path: /etc/docker/daemon.json
    permissions: "0644"
    content: |
      {
        "live-restore": true,
        "features": { "buildkit": true },
        "log-driver": "json-file",
        "log-opts": {
          "max-size": "10m",
          "max-file": "3"
        },
        "default-ulimits": {
          "nofile": { "Name": "nofile", "Hard": 65536, "Soft": 65536 }
        }
      }

  - path: /etc/cron.daily/docker-bench-cleanup
    permissions: "0755"
    content: |
      #!/bin/bash
      docker container prune -f --filter "until=12h" >/dev/null 2>&1
      docker builder prune -f --keep-storage=10GB >/dev/null 2>&1

runcmd:
  - systemctl enable --now docker
  - systemctl restart docker
  - systemctl reload ssh || systemctl restart ssh

  - ufw default deny incoming
  - ufw default allow outgoing
  - ufw allow OpenSSH
  - ufw allow 80/tcp
  - ufw allow 443/tcp
  - ufw --force enable
  - systemctl enable --now fail2ban

  - |
    ARCH=$(dpkg --print-architecture)
    if [ "$ARCH" = "amd64" ]; then
      curl -fsSL https://github.com/sharkdp/hyperfine/releases/download/v1.19.0/hyperfine_1.19.0_amd64.deb -o /tmp/hf.deb && dpkg -i /tmp/hf.deb && rm /tmp/hf.deb
      curl -fsSL https://github.com/hatoo/oha/releases/latest/download/oha-linux-amd64 -o /usr/local/bin/oha && chmod +x /usr/local/bin/oha
    fi

  - docker network create bench-net || true
  - mkdir -p /opt/bench-runner && chown -R deploy:deploy /opt/bench-runner`;

export const STUDIO_API_ENDPOINTS: StudioApiEndpointDoc[] = [
  {
    method: 'GET',
    path: '/api/benchmark',
    auth: 'Public',
    purpose: 'Returns host probe capabilities (node, python) and calibrated baselines for all 9 templates.',
    requestOrQuery: 'No parameters',
  },
  {
    method: 'POST',
    path: '/api/benchmark',
    auth: 'Public',
    purpose: 'Spawns live child processes for Node/Python3 on localhost to measure p50/p95, throughput, and Linux VmRSS.',
    requestOrQuery: '{ variants?: VariantId[] }',
  },
  {
    method: 'GET',
    path: '/api/history',
    auth: 'Firebase Bearer',
    purpose: 'Loads the latest 25 saved benchmark runs and all pinned variant baselines from Cloud SQL PostgreSQL.',
    requestOrQuery: 'Authorization: Bearer <Firebase ID Token>',
  },
  {
    method: 'POST',
    path: '/api/history',
    auth: 'Firebase Bearer',
    purpose: 'Evaluates samples against pinned baselines (>10% regression threshold), saves run, and returns PR Markdown.',
    requestOrQuery: '{ label, tierScope, samples[] }',
  },
  {
    method: 'POST',
    path: '/api/history/ingest',
    auth: 'Ingest Bearer',
    purpose: 'Accepts CI benchmark-results.json uploads via BENCHMARK_INGEST_TOKEN (fails closed 503 if unset) and stores runs + regression checks.',
    requestOrQuery: 'Authorization: Bearer <BENCHMARK_INGEST_TOKEN> · { label?, variantScope?, results[] }',
  },
  {
    method: 'GET',
    path: '/api/baselines',
    auth: 'Firebase Bearer',
    purpose: 'Returns current pinned regression baselines per variant.',
    requestOrQuery: 'Authorization: Bearer <Firebase ID Token>',
  },
  {
    method: 'POST',
    path: '/api/baselines',
    auth: 'Firebase Bearer',
    purpose: 'Pins one or up to 20 variant baselines (p50Ms, memoryRssMb, codeBytes) for regression comparison.',
    requestOrQuery: '{ variantId, p50Ms, memoryRssMb, codeBytes } | { baselines[] }',
  },
  {
    method: 'GET',
    path: '/api/coolify/webhooks',
    auth: 'Firebase Bearer',
    purpose: 'Lists team Coolify webhook targets and recent deployment dispatch audit logs.',
    requestOrQuery: 'Authorization: Bearer <Firebase ID Token>',
  },
  {
    method: 'POST',
    path: '/api/coolify/webhooks',
    auth: 'Firebase Bearer',
    purpose: 'Registers an HTTPS Coolify deploy webhook (validates public URLs and blocks SSRF/private IPs).',
    requestOrQuery: '{ name, targetUrl, environmentLabel?, authHeaderToken? }',
  },
  {
    method: 'DELETE',
    path: '/api/coolify/webhooks',
    auth: 'Firebase Bearer',
    purpose: 'Deletes a Coolify webhook owned by the authenticated user.',
    requestOrQuery: '?id=<numericWebhookId>',
  },
  {
    method: 'POST',
    path: '/api/coolify/deploy',
    auth: 'Firebase Bearer',
    purpose: 'Dispatches an authenticated POST payload to the stored Coolify webhook (8s timeout) and logs outcome.',
    requestOrQuery: '{ webhookId, runId? }',
  },
  {
    method: 'GET',
    path: '/api/plugins/sandbox',
    auth: 'Public',
    purpose: 'Queries live sandbox registry state for Node/Fastify/Python variants and lists 13 contract ZIP fixtures.',
    requestOrQuery: '?variant=<VariantId>',
  },
  {
    method: 'POST',
    path: '/api/plugins/sandbox',
    auth: 'Public',
    purpose: 'Runs upload/inspect/activate/deactivate/uninstall, /p/:id/* dispatch, or the 12-step smoke suite.',
    requestOrQuery: 'JSON { action, variantId, authMode, ... } or multipart/form-data (.zip)',
  },
  {
    method: 'GET',
    path: '/api/docs',
    auth: 'Public',
    purpose: 'Reads repository Markdown and JSON schema/OpenAPI documentation files directly from disk.',
    requestOrQuery: 'No parameters',
  },
];

export const ENV_VAR_REFERENCE: EnvVarDoc[] = [
  {
    name: 'PORT',
    scope: 'Container Runtime',
    required: 'Optional (default 3000)',
    description: 'Internal HTTP port bound on 0.0.0.0 inside every SERVANT template container.',
  },
  {
    name: 'ADMIN_TOKEN',
    scope: 'Container Runtime',
    required: 'Required for plugins',
    description: 'High-entropy Bearer token (e.g. openssl rand -hex 32). When unset/blank, /admin/plugins/* fails closed with HTTP 503.',
  },
  {
    name: 'MCP_TOKEN',
    scope: 'Container Runtime',
    required: 'Required for /mcp',
    description: 'Separate Bearer token for stateless POST /mcp (never reuse ADMIN_TOKEN). Fails closed with HTTP 503 MCP_TOKEN_UNCONFIGURED when unset.',
  },
  {
    name: 'MCP_ALLOWED_ORIGINS',
    scope: 'Container Runtime',
    required: 'Optional (browser clients)',
    description: 'Comma-separated browser Origin allowlist for /mcp (returns 403 ORIGIN_NOT_ALLOWED on mismatch; empty Origin allowed for CLI/server-to-server).',
  },
  {
    name: 'SERVANT_DATA_DIR',
    scope: 'Container Runtime',
    required: 'Optional (default /app/data)',
    description: 'Directory storing registry.json and extracted plugins/<id>/<version>/. Mount as a persistent Coolify named volume.',
  },
  {
    name: 'SQL_HOST / SQL_USER / SQL_PASSWORD / SQL_DB_NAME',
    scope: 'Server Secret',
    required: 'For team history & webhooks',
    description: 'Cloud SQL PostgreSQL connection parameters used by Studio API routes for runs, baselines, and deployment logs.',
  },
  {
    name: 'APP_URL',
    scope: 'Platform Runtime',
    required: 'Auto-injected',
    description: 'Canonical URL of the deployed SERVANT Studio Next.js application.',
  },
  {
    name: 'GEMINI_API_KEY',
    scope: 'Server Secret',
    required: 'Optional',
    description: 'Server-only Gemini API key for Google AI Studio workflows; never expose via NEXT_PUBLIC_*.',
  },
];

function buildRuntimeRows(): string[][] {
  return ALL_TEMPLATES.map((t) => [
    t.variantId,
    t.tier === 'stdlib' ? 'Stdlib (V1)' : 'Production (V1.1)',
    t.frameworkName,
    t.baseImage,
    `${t.containerCount}x`,
    `${t.defaultMemoryLimit} / ${t.defaultCpuLimit} CPU`,
    `${t.referenceBenchmark.p50Ms} ms · ${t.referenceBenchmark.memoryRssMb} MB · ${t.referenceBenchmark.imageSizeMb} MB`,
  ]);
}

export const DOCUMENTED_VARIANT_IDS: VariantId[] = ALL_TEMPLATES.map((t) => t.variantId);

export const DOCS_CHAPTERS: DocChapter[] = [
  {
    id: 'getting-started',
    number: '01',
    title: 'Getting Started & Workspace Overview',
    shortTitle: 'Getting Started',
    audience: 'All Developers & AI Agents',
    updatedAt: 'Dec 2026 · V2.2.2',
    summary:
      'What SERVANT is, how the five Studio views fit together, the unified JSON API contract, and local quick-start commands.',
    keywords: [
      'quickstart',
      'overview',
      'health',
      'json',
      'contract',
      'install',
      'dev',
      'workspace',
    ],
    sections: [
      {
        id: 'what-is-servant',
        title: 'What SERVANT Provides',
        summary:
          'SERvers for Agent Native Teams (SERVANT) pairs 9 minimal and production container templates across Node.js, Python, Go, and PHP with live benchmarking, Coolify Compose generation, and a cross-runtime dynamic ZIP plugin system.',
        paragraphs: [
          'Every server template implements the exact same HTTP JSON contract (`GET /`, `GET /health`), runs under non-root container privileges, and mounts persistent `/app/data` storage for hot-loaded `.zip` plugins.',
          'Inside SERVANT Studio, you can inspect or edit source files in Templates, probe live Node.js/Python3 processes in Benchmark Lab, generate hardened multi-service YAML in Coolify Deploy, and run a 12-step security & lifecycle smoke suite in Plugin Tester.',
        ],
        bullets: [
          'Templates: Inspect and edit all 4 Stdlib V1 servers and 5 Production V1.1 variants side by side.',
          'Benchmark Lab: Run live host probes, track >10% latency/RSS regressions, and export GitHub PR Markdown reports.',
          'Coolify Deploy: Generate single-tier or multi-runtime docker-compose files, estimate VPS monthly shares, and trigger Coolify webhooks.',
          'Plugin Tester: Validate manifest.json, inspect Zip Slip/bomb guards, and invoke /p/:pluginId/* live.',
        ],
      },
      {
        id: 'http-contract',
        title: 'Standardized JSON API Contract',
        summary:
          'Every SERVANT runtime binds `0.0.0.0:$PORT` (default `3000`) and exposes identical root and health endpoints so benchmarks, Coolify healthchecks, and agents work without runtime-specific logic.',
        paragraphs: [
          'Stdlib servers keep dependencies at zero so teams can measure raw runtime overhead before adding routing or schema layers in Production variants.',
        ],
        codeBlocks: [
          {
            label: 'GET / and GET /health JSON Contract',
            language: 'json',
            code: `// GET / -> 200 OK
{
  "service": "servant",
  "runtime": "node-26-lts",
  "status": "ok",
  "timestamp": "2026-12-15T12:00:00.000Z"
}

// GET /health -> 200 OK
{
  "status": "healthy",
  "runtime": "node-26-lts"
}`,
          },
        ],
      },
      {
        id: 'local-quickstart',
        title: 'Local Quick Start & Verification Commands',
        summary:
          'Run SERVANT Studio locally with Next.js 15, execute container benchmarks against Docker Engine, or run the 12-assertion plugin smoke suite.',
        paragraphs: [
          'All repository scripts are safe to run locally or inside CI runners. In environments without Docker Engine, `test-plugins.sh` automatically detects host runtimes when `MODE=auto`.',
        ],
        codeBlocks: [
          {
            label: 'Run Studio, Benchmarks & Plugin Smoke Suite',
            language: 'bash',
            code: `# 1. Start SERVANT Studio web app on http://localhost:3000
npm install
npm run dev

# 2. Run container benchmarks across all variants (requires Docker)
chmod +x ./scripts/benchmark.sh
VARIANT=all REQUESTS=200 ./scripts/benchmark.sh

# 3. Run 12-step plugin lifecycle smoke tests (auto-detects docker vs host)
chmod +x ./scripts/test-plugins.sh
VARIANT=all MODE=auto ./scripts/test-plugins.sh

# 4. Run Studio unit tests, ESLint, and production Next.js build
npx --yes tsx --test lib/*.test.ts
npm run lint && npm run build`,
          },
        ],
      },
    ],
  },
  {
    id: 'runtimes',
    number: '02',
    title: 'All 9 Server Runtimes & Templates',
    shortTitle: '9 Server Runtimes',
    audience: 'Backend & Infrastructure Engineers',
    updatedAt: 'Dec 2026 · V1 + V1.1 + V2.2',
    summary:
      'Complete reference matrix for all 4 Stdlib V1 baselines and 5 Production V1.1 framework/SAPI variants, including base images, memory caps, and plugin engines.',
    keywords: [
      'node',
      'fastify',
      'python',
      'fastapi',
      'uvicorn',
      'go',
      'fiber',
      'wazero',
      'php',
      'frankenphp',
      'php-fpm',
      'nginx',
      'templates',
    ],
    sections: [
      {
        id: 'nine-variants-matrix',
        title: 'Complete 9-Variant Comparison Matrix',
        summary:
          'Every SERVANT language ships a zero-dependency Stdlib template alongside a Production framework variant (two options for PHP: single-binary FrankenPHP or classic PHP-FPM + Nginx).',
        paragraphs: [
          'Reference metrics below reflect calibrated container measurements (`p50` warm JSON latency, RSS memory, and extracted Docker image size) alongside default Balanced Agent Worker Coolify resource caps.',
        ],
        table: {
          caption: 'All 9 SERVANT server templates under /templates/*',
          headers: [
            'Variant ID',
            'Tier',
            'Framework / Server',
            'Base Image',
            'Containers',
            'Default Cap',
            'Ref (p50 · RSS · Image)',
          ],
          rows: buildRuntimeRows(),
        },
      },
      {
        id: 'choosing-a-runtime',
        title: 'Runtime Selection & Plugin Execution Engine',
        summary:
          'Each language family implements the shared `/admin/plugins/*` and `/p/:pluginId/*` contract using isolation primitives native to its memory model.',
        paragraphs: [
          'Because Go compiles static binaries (`CGO_ENABLED=0` on `alpine:3.25`), Go templates embed `tetratelabs/wazero` to execute `.wasm` plugins in sandboxed linear memory with deterministic `mod.Close(ctx)` unloading.',
          'Node.js 26 templates pair `fflate` extraction with `node:worker_threads` (`worker.terminate()`) to avoid V8 ESM module cache leaks; Python 3.15 uses stdlib `zipfile` + `importlib.util` with `registry.json` `mtime` synchronization across Uvicorn workers; PHP 8.6 uses `ext-zip` (`ZipArchive`) with closure-returning entrypoints and `opcache_invalidate()`.',
        ],
        bullets: [
          'Lowest Memory & Highest Container Density: Go 1.27 (`go` / `go-fiber`) — ~10–14 MB RSS, 15–19 MB Alpine image.',
          'Strongest Multi-Tenant Plugin Isolation: Go + wazero WASM or Node.js + worker_threads.',
          'Fastest Zero-Dependency Prototyping: Python 3.15 (`zipfile` + `importlib` built into stdlib) or PHP-FPM + Nginx (clean per-request unload).',
          'Single-Container Modern PHP: PHP 8.6 + FrankenPHP (Caddy + ZTS worker mode with graceful worker reload on registry revision bump).',
        ],
      },
    ],
  },
  {
    id: 'vps-cloud-init',
    number: '03',
    title: 'IONOS VPS & Cloud-Init Setup (Ubuntu 26.04 + Docker)',
    shortTitle: 'VPS & Cloud-Init',
    audience: 'DevOps & Self-Hosting Teams',
    updatedAt: 'Dec 2026 · Production Blueprint',
    summary:
      'Step-by-step architecture for provisioning an Ubuntu 26.04 + Docker VPS on IONOS that Google AI Studio and SERVANT can safely control for deployments and reliable benchmarks.',
    keywords: [
      'ionos',
      'vps',
      'cloud-init',
      'ubuntu',
      'docker',
      'ufw',
      'hyperfine',
      'oha',
      'steal',
      'caddy',
      'traefik',
      'tailscale',
    ],
    sections: [
      {
        id: 'control-plane-safety',
        title: 'Safe Control Plane from Google AI Studio',
        summary:
          'Never expose raw Docker TCP sockets (`2375`/`2376`) or password SSH to the internet. Connect AI Studio server-side API routes exclusively through an authenticated HTTPS endpoint or pull-based worker.',
        paragraphs: [
          'In SERVANT Studio, Next.js server routes (`/api/coolify/deploy`) trigger deployments over HTTPS with an optional `Authorization: Bearer` secret stored server-side. For custom benchmark orchestration on an IONOS VPS, run Coolify v4+ or a local runner bound to `127.0.0.1` behind Traefik/Caddy TLS (or Cloudflare Tunnel / Tailscale).',
          'Point wildcard DNS (`*.bench.yourdomain.com`) at your VPS IP so every test runtime receives an automatic HTTPS URL without mixed-content iframe blocks.',
        ],
        bullets: [
          'Push Pattern: AI Studio Server API Route -> HTTPS Reverse Proxy (TLS + Bearer/HMAC) -> Local Runner / Coolify Webhook.',
          'Pull Pattern: Zero inbound control ports; VPS worker polls a queue or database and posts benchmark JSON back.',
          'Docker Firewall Gotcha: Docker bypasses UFW whenever `-p 8080:8080` is used. Always use `expose: ["3000"]` on an internal Docker network (`bench-net`) or bind explicitly to `127.0.0.1:PORT:PORT`.',
        ],
      },
      {
        id: 'cloud-init-script',
        title: 'Production cloud-init.yaml for IONOS (Ubuntu 26.04 + Docker)',
        summary:
          'Paste this idempotent cloud-init configuration when creating your IONOS VPS to harden SSH, configure Docker BuildKit & log rotation, enable UFW + fail2ban, and install `hyperfine`, `oha`, and `sysstat`.',
        paragraphs: [
          'Replace `<YOUR_SSH_PUBLIC_KEY>` before booting. After first boot, SSH in as `deploy` and run `cloud-init status --wait` to confirm provisioning completed cleanly.',
        ],
        codeBlocks: [
          {
            label: 'cloud-init.yaml (IONOS Ubuntu 26.04 + Docker)',
            language: 'yaml',
            code: CLOUD_INIT_YAML,
          },
        ],
      },
      {
        id: 'reliable-vps-benchmarks',
        title: 'Accurate VPS Benchmarking Discipline',
        summary:
          'Shared VPS nodes experience noisy neighbors and CPU steal. Enforce sequential execution, CPU pinning, swap disabling, and warmup phases so measurements remain reproducible.',
        paragraphs: [
          'Always separate image builds from runtime timing, inspect host CPU steal (`%st`) via `mpstat 1 5`, and discard runs where `%st` exceeds `1.5%`.',
        ],
        codeBlocks: [
          {
            label: 'Sequential Core-Pinned Benchmark & Host Noise Check',
            language: 'bash',
            code: `# 1. Check host CPU steal (%st) before and during benchmark
mpstat 1 5

# 2. Run SUT container pinned to cores 0-1 with swap disabled (--memory-swap == --memory)
docker run -d --rm --name bench-sut \\
  --cpuset-cpus="0-1" --memory="128m" --memory-swap="128m" \\
  --network=bench-net servant-bench-go

# 3. Run HTTP load probe pinned to separate cores (on 4+ vCPU VPS) after warmup
oha -z 10s -c 32 --json http://127.0.0.1:3100/

# 4. Run full SERVANT suite sequentially
VARIANT=all REQUESTS=200 ./scripts/benchmark.sh`,
          },
        ],
      },
    ],
  },
  {
    id: 'coolify-deploy',
    number: '04',
    title: 'Coolify Deployment, Persistence & Security',
    shortTitle: 'Coolify & Security',
    audience: 'Platform Operators',
    updatedAt: 'Dec 2026 · V2.4 Hardened',
    summary:
      'Deploy single templates, split stacks, or all 9 SERVANT servers together (`docker-compose.all.coolify.yml`) with isolated `/app/data` volumes, fail-closed `ADMIN_TOKEN` + `MCP_TOKEN`, and dual-mode smoke tests.',
    keywords: [
      'coolify',
      'docker-compose',
      'all-servers',
      'expose',
      'volume',
      'admin_token',
      'mcp_token',
      'remote',
      '503',
      '401',
      '403',
      '413',
      'webhook',
      'ssrf',
      'php-fpm',
    ],
    sections: [
      {
        id: 'compose-patterns',
        title: 'Single-Template, Split, & All-9-Servers Compose Stacks',
        summary:
          'SERVANT provides per-template Compose files, split stacks (`docker-compose.coolify.yml` and `docker-compose.production.coolify.yml`), and a combined all-9-servers test stack (`docker-compose.all.coolify.yml`, 10 containers).',
        paragraphs: [
          'Every Compose file uses `expose: ["3000"]` instead of host port bindings (`3000:3000`) so Coolify Traefik/Caddy can route multiple SERVANT services on one VPS without port collisions.',
          'In `docker-compose.production.coolify.yml` and `docker-compose.all.coolify.yml`, `servant-php-fpm` declares a `php-fpm` network alias and healthcheck dependency so `nginx` never races cold starts.',
        ],
        bullets: [
          'Isolated Named Volumes: Multi-runtime stacks mount per-service volumes (`servant_<variant>_data:/app/data`) so Node, Python, Go, and PHP never clobber each other’s registry.json.',
          'PHP-FPM + Nginx Sidecar: php-fpm mounts /app/data read-write while Nginx mounts /app/data:ro read-only.',
          'All-Servers Ceiling: All 9 variants combined cap at ~1.22 GiB RAM / 4.75 vCPU across 10 containers (idle usage is far lower).',
        ],
      },
      {
        id: 'admin-token-hardening',
        title: 'Fail-Closed ADMIN_TOKEN, MCP_TOKEN & Webhook Security',
        summary:
          'Every `/admin/plugins/*` route uses `ADMIN_TOKEN` and every `POST /mcp` route uses a separate `MCP_TOKEN` — both fail closed with HTTP `503` when unset.',
        paragraphs: [
          'Public routes (`/` and `/health`) stay online even when tokens are blank. Generate two separate 32-byte secrets before enabling plugins and MCP in Coolify.',
          'When registering Coolify deployment webhooks in SERVANT Studio, `validateWebhookUrl` enforces valid `https://` and blocks loopback/RFC-1918/metadata IP ranges to prevent SSRF.',
        ],
        codeBlocks: [
          {
            label: 'Generate Separate High-Entropy Secrets for Coolify',
            language: 'bash',
            code: `# Paste each output into Coolify -> Environment Variables
ADMIN_TOKEN=$(openssl rand -hex 32)
MCP_TOKEN=$(openssl rand -hex 32)`,
          },
        ],
      },
      {
        id: 'coolify-dual-mode-testing',
        title: 'Dual-Mode Testing (In-Stack Profile & Remote Wildcard HTTPS)',
        summary:
          'Verify all 9 servers internally over Docker DNS via `profiles: ["test"]` or externally behind Coolify Traefik via `MODE=remote`.',
        paragraphs: [
          'Use wildcard subdomains (`<variant>.<base>`) so root-relative routes (`/health`, `/mcp`, `/admin/plugins/*`, `/p/<id>/*`) and `MCP_ALLOWED_ORIGINS` match standalone deployments without Traefik `StripPrefix` side effects.',
          'Run `ONLY_UNCONFIGURED=1` before setting `MCP_TOKEN` to verify fail-closed `503`, then set `MCP_TOKEN`, redeploy, and run `SKIP_UNCONFIGURED=1` for the full configured plugin + MCP suites (including `413` >1 MiB JSON fidelity).',
        ],
        codeBlocks: [
          {
            label: 'External Wildcard HTTPS & Internal Compose Test Commands',
            language: 'bash',
            code: `# Phase 1: Confirm fail-closed 503 with MCP_TOKEN unset
MODE=remote REMOTE_BASE_DOMAIN=servant.example.com ONLY_UNCONFIGURED=1 ./scripts/test-mcp.sh all

# Phase 2: Full suites after setting distinct ADMIN_TOKEN + MCP_TOKEN
MODE=remote REMOTE_BASE_DOMAIN=servant.example.com ADMIN_TOKEN="$ADMIN_TOKEN" ./scripts/test-plugins.sh all
MODE=remote REMOTE_BASE_DOMAIN=servant.example.com ADMIN_TOKEN="$ADMIN_TOKEN" MCP_TOKEN="$MCP_TOKEN" SKIP_UNCONFIGURED=1 ./scripts/test-mcp.sh all

# Alternative: Internal-only Docker network runner (zero public DNS)
ADMIN_TOKEN="$ADMIN_TOKEN" MCP_TOKEN="$MCP_TOKEN" \\
  docker compose -f docker-compose.all.coolify.yml --profile test run --rm servant-smoke-runner`,
          },
        ],
      },
    ],
  },
  {
    id: 'benchmarking',
    number: '05',
    title: 'Benchmarking Methodology & Regression Gates',
    shortTitle: 'Benchmarking & CI',
    audience: 'Performance & Release Engineers',
    updatedAt: 'Dec 2026 · V3.2 CI/CD',
    summary:
      'How SERVANT measures code size, image footprint, RSS memory, and latency—plus Cloud SQL history, >10% regression pinning, GitHub Actions automation, and PR Markdown exports.',
    keywords: [
      'benchmark',
      'latency',
      'p50',
      'p95',
      'rss',
      'regression',
      'baseline',
      'markdown',
      'pr',
      'cloud sql',
      'github actions',
      'ci',
      'smoke',
      'dependabot',
    ],
    sections: [
      {
        id: 'four-dimensions',
        title: 'Four Measured Dimensions & Hybrid Host Probes',
        summary:
          'SERVANT tracks entry source footprint (LOC & UTF-8 bytes), Docker image size (MB), process Resident Set Size (`VmRSS`), and warm JSON response latency (`p50`, `p95`, req/s).',
        paragraphs: [
          'Inside hosted Studio sandboxes without a Docker socket, clicking "Run Live Host Probe" spawns ephemeral `node` and `python3` child processes on `127.0.0.1`, runs warmup requests, executes 40 timed HTTP `GET /` probes, and reads Linux `/proc/<pid>/status` `VmRSS`.',
          'Runtimes absent from the Studio host (`go`, `php`, and framework stacks) show calibrated Docker Reference metrics until measured directly with `./scripts/benchmark.sh` (which now covers all 9 variants including `php-fpm-nginx` Compose and exports `BENCH_OUTPUT_JSON`).',
        ],
      },
      {
        id: 'regression-thresholds',
        title: 'Pinned Baselines, >10% Regression Flags & PR Reports',
        summary:
          `When signed in with Google (Firebase Auth), teams can persist benchmark runs to Cloud SQL PostgreSQL and pin reference baselines per variant. Latency or RSS increases exceeding +${REGRESSION_THRESHOLD_PCT}% are flagged automatically.`,
        paragraphs: [
          'Any saved or live matrix can be exported via "Export PR Markdown" into a formatted Markdown summary table ready to paste into GitHub pull requests.',
        ],
        table: {
          caption: 'Regression evaluation status rules (lib/servant-regression.ts)',
          headers: ['Status', 'Condition vs. Pinned Baseline', 'Usage'],
          rows: [
            ['regression', 'p50DeltaPct > +10.0% OR rssDeltaPct > +10.0%', 'Flags PR/deploy for investigation'],
            ['improved', 'p50DeltaPct <= -5.0% OR rssDeltaPct <= -5.0% (without regression)', 'Highlights measurable optimization'],
            ['nominal', 'Within [-5.0%, +10.0%] bounds', 'Safe to promote'],
            ['unbaselined', 'No pinned baseline for variantId', 'Pin a baseline in Benchmark Lab'],
          ],
        },
      },
      {
        id: 'github-actions-ci',
        title: 'Automated Testing with GitHub Actions',
        summary:
          'Five focused workflows under `.github/workflows/` test Studio, `agent-hub`, all 4 `pg-manager` plugins, all 9 server containers, full-stack Compose, and Coolify post-deploy endpoints.',
        paragraphs: [
          'PR checks use ephemeral `openssl rand -hex 32` tokens with `permissions: contents: read` so fork PRs require zero secrets. Live Coolify verification (`remote-coolify-smoke.yml`) is isolated to a protected `staging` GitHub Environment and triggered manually or via Coolify `repository_dispatch` webhooks.',
          'Both smoke scripts and `scripts/benchmark.sh` append Markdown tables to `$GITHUB_STEP_SUMMARY` automatically and dump container/Compose logs on failure before teardown.',
        ],
        table: {
          caption: 'GitHub Actions workflows in le-long-code/servant',
          headers: ['Workflow', 'Trigger', 'Scope'],
          rows: [
            ['ci.yml', 'PR & push', 'Studio lint/tests/build, agent-hub, 4 pg-manager unit suites'],
            ['servers-smoke.yml', 'PR & push (path-filtered)', '9-variant parallel Docker matrix with Buildx GHA cache'],
            ['stack-smoke.yml', 'main, nightly, manual', '2-phase all-servers Compose, Postgres 17 roles, agent-hub container'],
            ['remote-coolify-smoke.yml', 'dispatch / webhook', 'MODE=remote HTTPS/Traefik verification (staging Environment)'],
            ['benchmarks.yml', 'Weekly & manual', 'scripts/benchmark.sh (all 9 variants) -> JSON artifact'],
          ],
        },
      },
    ],
  },
  {
    id: 'api-reference',
    number: '06',
    title: 'Studio API, Plugin Contract & Environment Variables',
    shortTitle: 'API & Env Reference',
    audience: 'Integrators & Plugin Authors',
    updatedAt: 'Dec 2026 · OpenAPI 3.1',
    summary:
      'Complete endpoint directory for SERVANT Studio Next.js routes, container `/admin/plugins/*` security limits, error codes, and `.env.example` variables.',
    keywords: [
      'api',
      'endpoints',
      'env',
      'openapi',
      'error',
      'zip-slip',
      'limits',
      'firebase',
      'cloud sql',
    ],
    sections: [
      {
        id: 'studio-api-table',
        title: 'SERVANT Studio Next.js API Routes (/app/api/*)',
        summary:
          'All database-backed routes authenticate requests using Firebase ID tokens (`Authorization: Bearer <token>`) verified server-side.',
        paragraphs: [
          'Public workbench routes (`/api/benchmark`, `/api/plugins/sandbox`, `/api/docs`) work immediately without sign-in so visitors can test templates, host probes, and plugin ZIPs out of the box.',
        ],
        table: {
          caption: 'Studio API Endpoints',
          headers: ['Method', 'Path', 'Auth', 'Purpose', 'Payload / Query'],
          rows: STUDIO_API_ENDPOINTS.map((ep) => [
            ep.method,
            ep.path,
            ep.auth,
            ep.purpose,
            ep.requestOrQuery,
          ]),
        },
      },
      {
        id: 'plugin-security-limits',
        title: 'Plugin Upload Security Limits & Error Codes',
        summary:
          'All 9 template servers enforce strict archive bounds and canonical JSON error envelopes (`{ error: true, code, message }`) defined in `docs/plugin-contract/openapi.json`.',
        paragraphs: [
          `Uploads are capped at ${(DOCS_PLUGIN_SECURITY_LIMITS.MAX_PLUGIN_ZIP_BYTES / (1024 * 1024)).toFixed(0)} MiB compressed (${DOCS_PLUGIN_SECURITY_LIMITS.MAX_PLUGIN_ZIP_BYTES} B), ${(DOCS_PLUGIN_SECURITY_LIMITS.MAX_PLUGIN_UNCOMPRESSED_BYTES / (1024 * 1024)).toFixed(0)} MiB uncompressed, ${DOCS_PLUGIN_SECURITY_LIMITS.MAX_PLUGIN_ENTRY_COUNT} entries, and ${DOCS_PLUGIN_SECURITY_LIMITS.MAX_COMPRESSION_RATIO}x compression ratio.`,
        ],
        bullets: [
          '503 ADMIN_TOKEN_UNCONFIGURED: Returned when ADMIN_TOKEN is unset or blank on any /admin/plugins/* route.',
          '401 UNAUTHORIZED: Missing or invalid Bearer token (constant-time comparison).',
          '400 ZIP_SLIP_DETECTED / SYMLINK_REJECTED / INVALID_MANIFEST: Traversal (..), absolute path, symlink attribute, or invalid manifest.json.',
          '409 DUPLICATE_PLUGIN_VERSION: Attempted re-upload of an already installed (id, version) pair.',
          '413 ARCHIVE_TOO_LARGE / ZIP_BOMB_DETECTED: Exceeds 5 MiB zip, 25 MiB extracted, 200 entries, or 100x ratio.',
          '422 RUNTIME_MISMATCH / MISSING_ENTRY / CHECKSUM_MISMATCH: Wrong runtime enum, missing entry file, or SHA-256 mismatch.',
        ],
      },
      {
        id: 'env-vars-table',
        title: 'Environment Variables (.env.example)',
        summary:
          'Keep private secrets (`ADMIN_TOKEN`, `GEMINI_API_KEY`, `SQL_*`) strictly on the server or inside container environment configs.',
        paragraphs: [
          'Public Firebase client config is loaded from `firebase-applet-config.json`, while server verification uses `firebase-admin`.',
        ],
        table: {
          caption: 'Environment variables across Studio and Template Containers',
          headers: ['Variable', 'Scope', 'Requirement', 'Description'],
          rows: ENV_VAR_REFERENCE.map((v) => [
            v.name,
            v.scope,
            v.required,
            v.description,
          ]),
        },
      },
    ],
  },
  {
    id: 'client-tutorials',
    number: '07',
    title: 'Client App Tutorials (MCP, Plugins, Postgres, Media & Webhooks)',
    shortTitle: 'Client Tutorials',
    audience: 'App Developers & Agent Builders',
    updatedAt: 'Dec 2026 · V3.0 + Media Contract',
    summary:
      'Copy-ready integration tutorials for calling base SERVANT servers (:3000), managing PostgreSQL data with 3-tier roles, streaming multimedia uploads (:3100/vfs/upload), mounting ZIP packs, using FTS5 memory & CMS leasing, and verifying signed webhooks.',
    keywords: [
      'tutorial',
      'client',
      'mcp',
      'upload',
      'multimedia',
      'vfs',
      'video',
      'pdf',
      'image',
      'range',
      'postgres',
      'pg-manager',
      'zip',
      'webhook',
      'hmac',
      'typescript',
      'cms',
      'memory',
    ],
    sections: [
      {
        id: 'client-auth-scopes',
        title: '1. Endpoints & Token Scopes',
        summary:
          'Keep tokens server-side (BFF / API routes) and never mix `ADMIN_TOKEN`, `MCP_TOKEN`, `MCP_READONLY_TOKEN`, and `PG_ADMIN_TOKEN`.',
        paragraphs: [
          'Browser requests with a non-empty `Origin` header must match `MCP_ALLOWED_ORIGINS` or they fail closed with HTTP `403 ORIGIN_NOT_ALLOWED`.',
        ],
        table: {
          caption: 'SERVANT Client Endpoints & Required Auth',
          headers: ['Endpoint', 'Method', 'Token / Auth', 'Purpose'],
          rows: [
            ['/admin/plugins/*', 'GET/POST/DELETE', 'ADMIN_TOKEN', 'Upload, activate, deactivate, and delete .zip plugins'],
            ['/mcp (:3000)', 'POST', 'MCP_READONLY_TOKEN / MCP_TOKEN / PG_ADMIN_TOKEN', 'Stateless MCP 2.5.0 tools, resources & plugin invocations'],
            ['/mcp (:3100)', 'POST', 'MCP_READONLY_TOKEN / MCP_TOKEN', 'Agent Hub V3.0 memory, VFS, ZIP packs, scheduler & CMS'],
            ['/vfs/upload (:3100)', 'POST / PUT', 'MCP_TOKEN (operator only)', 'Streaming binary upload with magic-byte & SHA-256 verification'],
            ['/vfs/download/:sha256', 'GET / HEAD', 'HMAC sig (ws, exp, name, sig)', 'Signed immutable download with HTTP Range (206) seeking'],
          ],
        },
      },
      {
        id: 'client-mcp-plugins',
        title: '2. Base MCP, Plugins & PostgreSQL 3-Tier CRUD',
        summary:
          'Call stateless JSON-RPC 2.0 on `:3000/mcp` to inspect health/metrics, validate manifests, and invoke `pg-manager` routes under least-privilege roles.',
        paragraphs: [
          'Always preview destructive plugin routes (`DELETE`, `/sql`) with `dry_run: true` before sending `confirm` equal to the exact target name (`EXECUTE` for `/sql`).',
        ],
        codeBlocks: [
          {
            label: 'cURL · Base MCP & pg-manager dry_run',
            language: 'bash',
            code: `# 1. Read live metrics resource
curl -sS -X POST "$SERVANT_URL/mcp" \\
  -H "Authorization: Bearer $MCP_READONLY_TOKEN" \\
  -H "Content-Type: application/json" \\
  -d '{"jsonrpc":"2.0","id":1,"method":"resources/read","params":{"uri":"servant://server/metrics"}}'

# 2. Preview a PostgreSQL query via pg-manager (pg-admin token)
curl -sS -X POST "$SERVANT_URL/mcp" \\
  -H "Authorization: Bearer $PG_ADMIN_TOKEN" \\
  -H "Content-Type: application/json" \\
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"servant_invoke_plugin","arguments":{"pluginId":"pg-manager","method":"POST","path":"/sql","dry_run":true,"body":{"sql":"SELECT count(*) FROM media.assets"}}}}'`,
          },
        ],
      },
      {
        id: 'client-media-streaming',
        title: '3. Multimedia Streaming Uploads & Signed Range Downloads',
        summary:
          'Keep metadata, tags, and search vectors in PostgreSQL (`media` schema) and stream images, PDFs, audio, and videos through `POST /vfs/upload` on `:3100`.',
        paragraphs: [
          'Store only the immutable `blobHash` and virtual `path` inside your PostgreSQL project rows, then mint fresh short-lived signed URLs on read via `vfs_sign_url`.',
        ],
        bullets: [
          'Magic-byte validation checks the first 512 bytes and blocks spoofed types (`415 MIME_MISMATCH`), executables (`415 EXECUTABLE_REJECTED`), and active HTML/SVG/JS (`415 ACTIVE_CONTENT_BLOCKED`).',
          'Downloads enforce `nosniff`, `Content-Disposition: attachment`, immutable `ETag` caching, and `206 Partial Content` for video/audio scrubbing.',
          'Failed, oversized (`413`), or over-quota (`507`) uploads automatically delete temporary staging files.',
        ],
        codeBlocks: [
          {
            label: 'cURL · Stream upload + Range download',
            language: 'bash',
            code: `FILE="./hero.png"
SHA256="$(sha256sum "$FILE" | awk '{print $1}')"

UPLOAD="$(curl -sS -X POST \\
  "$HUB_URL/vfs/upload?workspace=acme&path=images/hero.png&tags=hero,launch&sha256=$SHA256" \\
  -H "Authorization: Bearer $MCP_TOKEN" \\
  -H "Content-Type: image/png" \\
  --data-binary "@$FILE")"

DL_URL="$(echo "$UPLOAD" | jq -r '.downloadUrl')"
curl -i -sS -H "Range: bytes=0-1023" "$HUB_URL$DL_URL" -o /tmp/hero-head.bin`,
          },
        ],
      },
      {
        id: 'client-memory-cms-webhooks',
        title: '4. Memory, CMS Leasing, Brief Resource & Signed Webhooks',
        summary:
          'Coordinate multi-agent tasks with optimistic locking (`expectedVersion`), time-bounded leases (`cms_task_claim`), human approvals, and HMAC-verified webhooks.',
        paragraphs: [
          'Read `servant://workspace/{workspace}/brief` at the start of an agent run to load project goals, open blockers, pending approvals, and pinned FTS5 memories in one call. A zero-dependency client (`templates/agent-hub/servant-client.mjs`) wraps MCP tools, streaming uploads, `/vfs/presign-upload`, `/vfs/gc`, and dead-letter replay (`/scheduler/jobs/:id/replay`). See `docs/CLIENT_APP_TUTORIALS.md` in the **Repo Docs** tab for the full TypeScript client class, ZIP pack examples, and Python snippets.',
        ],
        codeBlocks: [
          {
            label: 'TypeScript · Verify X-Servant-Signature',
            language: 'typescript',
            code: `import crypto from 'node:crypto';

export function verifyServantWebhook(rawBody: string, signatureHeader: string | null, secret: string): boolean {
  if (!signatureHeader || !secret) return false;
  const expected = \`sha256=\${crypto.createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex')}\`;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(signatureHeader.trim(), 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}`,
          },
        ],
      },
    ],
  },
];

function collectSectionText(section: DocSection): string {
  const parts: string[] = [
    section.title,
    section.summary,
    ...section.paragraphs,
    ...(section.bullets ?? []),
    section.note ?? '',
  ];
  if (section.codeBlocks) {
    for (const cb of section.codeBlocks) {
      parts.push(cb.label, cb.language, cb.code);
    }
  }
  if (section.table) {
    parts.push(section.table.caption ?? '', ...section.table.headers);
    for (const row of section.table.rows) {
      parts.push(...row);
    }
  }
  return parts.join(' ').toLowerCase();
}

export function searchDocumentation(query: string): DocChapterSearchResult[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) {
    return DOCS_CHAPTERS.map((chapter) => ({
      chapter,
      matchingSectionIds: chapter.sections.map((s) => s.id),
      matchCount: chapter.sections.length,
    }));
  }

  const tokens = normalized.split(/\s+/).filter(Boolean);
  const results: DocChapterSearchResult[] = [];

  for (const chapter of DOCS_CHAPTERS) {
    const chapterHeaderText = [
      chapter.title,
      chapter.shortTitle,
      chapter.summary,
      chapter.audience,
      ...chapter.keywords,
    ]
      .join(' ')
      .toLowerCase();

    const matchingSectionIds: string[] = [];

    for (const section of chapter.sections) {
      const sectionText = `${chapterHeaderText} ${collectSectionText(section)}`;
      const allMatch = tokens.every((tok) => sectionText.includes(tok));
      if (allMatch) {
        matchingSectionIds.push(section.id);
      }
    }

    if (matchingSectionIds.length > 0) {
      results.push({
        chapter,
        matchingSectionIds,
        matchCount: matchingSectionIds.length,
      });
    }
  }

  return results;
}

export type MarkdownBlock =
  | { type: 'heading'; level: 1 | 2 | 3 | 4; text: string }
  | { type: 'paragraph'; text: string }
  | { type: 'code'; language: string; code: string }
  | { type: 'list'; ordered: boolean; items: string[] }
  | { type: 'blockquote'; lines: string[] }
  | { type: 'table'; headers: string[]; rows: string[][] }
  | { type: 'hr' };

function isTableSeparatorLine(line: string): boolean {
  return /^\|?(\s*:?-+:?\s*\|)+\s*:?-+:?\s*\|?$/.test(line.trim());
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return trimmed.split('|').map((cell) => cell.trim());
}

export function parseMarkdownBlocks(markdown: string): MarkdownBlock[] {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const blocks: MarkdownBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i++;
      continue;
    }

    // Fenced code block
    if (trimmed.startsWith('```')) {
      const language = trimmed.slice(3).trim() || 'text';
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      blocks.push({ type: 'code', language, code: codeLines.join('\n') });
      continue;
    }

    // Horizontal rule
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      blocks.push({ type: 'hr' });
      i++;
      continue;
    }

    // Heading
    const headingMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (headingMatch) {
      const level = headingMatch[1].length as 1 | 2 | 3 | 4;
      blocks.push({ type: 'heading', level, text: headingMatch[2].trim() });
      i++;
      continue;
    }

    // Table
    if (
      trimmed.includes('|') &&
      i + 1 < lines.length &&
      isTableSeparatorLine(lines[i + 1])
    ) {
      const headers = splitTableRow(trimmed);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].trim().includes('|')) {
        const rowLine = lines[i].trim();
        if (!rowLine) break;
        rows.push(splitTableRow(rowLine));
        i++;
      }
      blocks.push({ type: 'table', headers, rows });
      continue;
    }

    // Blockquote
    if (trimmed.startsWith('>')) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ''));
        i++;
      }
      blocks.push({ type: 'blockquote', lines: quoteLines });
      continue;
    }

    // Unordered or ordered list
    const isUnordered = /^[-*]\s+/.test(trimmed);
    const isOrdered = /^\d+\.\s+/.test(trimmed);
    if (isUnordered || isOrdered) {
      const items: string[] = [];
      const ordered = isOrdered;
      while (i < lines.length) {
        const cur = lines[i].trim();
        if (!cur) break;
        const itemMatch = ordered
          ? cur.match(/^\d+\.\s+(.+)$/)
          : cur.match(/^[-*]\s+(.+)$/);
        if (itemMatch) {
          items.push(itemMatch[1]);
          i++;
        } else if (/^\s{2,}[-*]/.test(lines[i]) && items.length > 0) {
          items[items.length - 1] += ` — ${cur.replace(/^[-*]\s+/, '')}`;
          i++;
        } else if (/^\s{2,}\S/.test(lines[i]) && items.length > 0) {
          items[items.length - 1] += ` ${cur}`;
          i++;
        } else {
          break;
        }
      }
      blocks.push({ type: 'list', ordered, items });
      continue;
    }

    // Paragraph
    const paraLines: string[] = [trimmed];
    i++;
    while (i < lines.length) {
      const nextTrimmed = lines[i].trim();
      if (
        !nextTrimmed ||
        nextTrimmed.startsWith('#') ||
        nextTrimmed.startsWith('```') ||
        nextTrimmed.startsWith('>') ||
        /^(-{3,}|\*{3,}|_{3,})$/.test(nextTrimmed) ||
        /^[-*]\s+/.test(nextTrimmed) ||
        /^\d+\.\s+/.test(nextTrimmed)
      ) {
        break;
      }
      paraLines.push(nextTrimmed);
      i++;
    }
    blocks.push({ type: 'paragraph', text: paraLines.join(' ') });
  }

  return blocks;
}
