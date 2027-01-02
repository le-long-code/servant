import type { AgileSprintStep, RecommendationItem } from '../servant-types';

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
