import { ALL_TEMPLATES } from '../servant-catalog';
import type { VariantId } from '../servant-types';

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

export function buildRuntimeRows(): string[][] {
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
