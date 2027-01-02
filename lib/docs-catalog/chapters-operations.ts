import { REGRESSION_THRESHOLD_PCT } from '../servant-regression';
import {
  DOCS_PLUGIN_SECURITY_LIMITS,
  ENV_VAR_REFERENCE,
  STUDIO_API_ENDPOINTS,
  type DocChapter,
} from './types-and-references';

export const OPERATIONS_DOCS_CHAPTERS: DocChapter[] = [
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
