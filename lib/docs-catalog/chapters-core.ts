import {
  CLOUD_INIT_YAML,
  buildRuntimeRows,
  type DocChapter,
} from './types-and-references';

export const CORE_DOCS_CHAPTERS: DocChapter[] = [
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
];
