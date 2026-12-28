import type {
  McpConversationStep,
  McpHeaderSpec,
  McpLanguageSpec,
  McpSecurityRule,
  McpToolSpec,
  RuntimeId,
} from './servant-types';

export const MCP_PROTOCOL_REVISION = '2026-07-28';
export const MCP_ENDPOINT_PATH = '/mcp';
export const MCP_PROGRESS_STORAGE_KEY = 'servant_mcp_plan_progress_v1';

export const MCP_JSONRPC_REQUEST_EXAMPLE = `{
  "jsonrpc": "2.0",
  "id": "req-1",
  "method": "tools/call",
  "params": {
    "name": "servant_server_info",
    "arguments": {},
    "_meta": {
      "io.modelcontextprotocol/protocolVersion": "${MCP_PROTOCOL_REVISION}"
    }
  }
}`;

export const MCP_HEADER_SPECS: McpHeaderSpec[] = [
  {
    name: 'Authorization',
    direction: 'Request',
    requirement: 'Required',
    purpose: 'Bearer <MCP_TOKEN> verified in constant time (separate from ADMIN_TOKEN).',
  },
  {
    name: 'Content-Type',
    direction: 'Request / Response',
    requirement: 'Required',
    purpose: 'application/json for stateless JSON-RPC 2.0 request and response envelopes.',
  },
  {
    name: 'Accept',
    direction: 'Request',
    requirement: 'Required',
    purpose: 'Clients declare application/json and text/event-stream; V2.4 returns application/json.',
  },
  {
    name: 'Origin',
    direction: 'Request',
    requirement: 'Conditional',
    purpose: 'Validated against MCP_ALLOWED_ORIGINS to block DNS rebinding attacks (HTTP 403 on mismatch).',
  },
  {
    name: 'MCP-Protocol-Version',
    direction: 'Request / Response',
    requirement: 'Recommended',
    purpose: `Mirrors protocol revision (${MCP_PROTOCOL_REVISION}) for proxy/WAF routing without body parsing.`,
  },
  {
    name: 'Mcp-Method',
    direction: 'Request',
    requirement: 'Recommended',
    purpose: 'Mirrors JSON-RPC method (e.g., tools/list, tools/call) for rate limiting and logging.',
  },
  {
    name: 'Mcp-Name',
    direction: 'Request',
    requirement: 'Conditional',
    purpose: 'Mirrors target tool or resource name during tools/call and resources/read requests.',
  },
];

export const MCP_SECURITY_RULES: McpSecurityRule[] = [
  {
    id: 'mcp-token-fail-closed',
    title: 'Fail-Closed Separate MCP_TOKEN',
    statusCode: '503 / 401',
    detail:
      'If MCP_TOKEN is unset or empty, return HTTP 503 (MCP_TOKEN_UNCONFIGURED). Missing or invalid Bearer tokens return HTTP 401 via constant-time comparison; never reuse ADMIN_TOKEN.',
  },
  {
    id: 'origin-rebinding-guard',
    title: 'Origin Validation (DNS Rebinding)',
    statusCode: '403',
    detail:
      'Reject disallowed browser Origin headers with HTTP 403 Forbidden. Allow empty Origin for CLI/server-to-server MCP clients and configure MCP_ALLOWED_ORIGINS explicitly on Coolify.',
  },
  {
    id: 'stateless-least-privilege',
    title: 'No Admin Mutation Via MCP',
    statusCode: '403 / -32601',
    detail:
      'Keep plugin upload, activate, deactivate, and uninstall exclusively on /admin/plugins/* behind ADMIN_TOKEN. MCP tokens stay strictly scoped to read/invoke operations.',
  },
  {
    id: 'credential-header-stripping',
    title: 'Header Stripping on Plugin Calls',
    statusCode: 'Sanitized',
    detail:
      'Strip authorization, cookie, proxy-authorization, x-admin-token, and x-forwarded-authorization before invoking any active V2.2 plugin handler through MCP.',
  },
];

export const MCP_CORE_TOOLS: McpToolSpec[] = [
  {
    name: 'servant_server_info',
    kind: 'Core Tool',
    description: 'Returns variant ID, runtime version, tier (stdlib/production), MCP protocol revision, and capabilities.',
    authScope: 'MCP_TOKEN',
    source: 'Built-in metadata',
  },
  {
    name: 'servant_health_check',
    kind: 'Core Tool',
    description: 'Reports healthy status, uptime seconds, active plugin count, and registry revision number.',
    authScope: 'MCP_TOKEN',
    source: 'Live /health probe',
  },
  {
    name: 'servant_list_plugins',
    kind: 'Core Tool',
    description: 'Lists installed V2.2 plugins with status (active/inactive), version, routes, and derived MCP tool names.',
    authScope: 'MCP_TOKEN',
    source: '/app/data/registry.json',
  },
  {
    name: 'servant_invoke_plugin',
    kind: 'Core Tool',
    description: 'Generic fallback invoker accepting pluginId, method, path, query, and JSON body via the /p/:id/* engine.',
    authScope: 'MCP_TOKEN',
    source: 'V2.2 plugin dispatcher',
  },
  {
    name: 'servant://server/info',
    kind: 'Resource',
    description: 'Read-only JSON resource describing the running SERVANT variant, port, and MCP revision.',
    authScope: 'MCP_TOKEN',
    source: 'Built-in resource',
  },
  {
    name: 'servant://plugins/registry',
    kind: 'Resource',
    description: 'Read-only sanitized projection of /app/data/registry.json (excludes secrets and absolute host paths).',
    authScope: 'MCP_TOKEN',
    source: '/app/data/registry.json',
  },
  {
    name: 'plugin_<id>_<routeSlug>',
    kind: 'Auto-Plugin Pattern',
    description:
      'Dynamically synthesized in tools/list for every active plugin route in registry.json. Accepts optional pathParams, query, and body JSON.',
    authScope: 'MCP_TOKEN (stripped)',
    source: 'Active V2.2 plugin routes',
  },
];

export const MCP_LANGUAGE_SPECS: McpLanguageSpec[] = [
  {
    runtimeId: 'node',
    languageName: 'Node.js 26 LTS',
    variantsCovered: ['templates/node (node:http)', 'templates/node-fastify (Fastify 5)'],
    routeMount: 'url.pathname === "/mcp" (node:http) · app.post("/mcp", ...) (Fastify 5)',
    jsonRpcStack: 'Zero-dep JSON-RPC 2.0 router module (~180 LOC) sharing registry reader',
    statelessSupport: 'Native single-process async dispatch; returns application/json immediately',
    pluginToolSync: 'Direct in-memory PluginManager read + Worker Thread RPC reuse',
    imageAndMemoryDelta: '+0 MB deps · +2–4 MB RSS overhead',
    recommendedPattern: 'Zero-dep stateless handler + shared Worker dispatcher',
    pros: [
      'Zero extra npm dependencies preserve minimal alpine footprint',
      'Direct reuse of existing worker_threads plugin isolate bridge',
      'Instant tools/list updates on plugin activate/deactivate without restarts',
    ],
    cons: [
      'Needs explicit request body byte cap (e.g., 1 MiB) in raw node:http',
      'Strict Origin and timingSafeEqual checks must be enforced before parsing JSON',
    ],
  },
  {
    runtimeId: 'python',
    languageName: 'Python 3.15',
    variantsCovered: ['templates/python (ThreadingHTTPServer)', 'templates/python-fastapi (FastAPI + Uvicorn)'],
    routeMount: 'path == "/mcp" (do_POST) · @app.post("/mcp") (FastAPI)',
    jsonRpcStack: 'Zero-dep stdlib json + hmac router (0 new pip packages)',
    statelessSupport: 'Ideal for uvicorn --workers 2: zero sticky sessions or shared memory needed',
    pluginToolSync: 'Reads existing registry.json mtime sync helper before tools/list & tools/call',
    imageAndMemoryDelta: '+0 MB deps · negligible RSS overhead',
    recommendedPattern: 'Stdlib JSON-RPC module + registry mtime sync',
    pros: [
      'Keeps templates/python 100% dependency-free',
      'Stateless POST /mcp eliminates cross-worker session synchronization in Uvicorn',
      'Shared core tool definitions keep Stdlib and FastAPI contracts identical',
    ],
    cons: [
      'Must guard against oversized POST bodies before json.loads()',
      'Multi-worker Uvicorn reflects plugin changes via registry mtime check (already in V2.2)',
    ],
  },
  {
    runtimeId: 'go',
    languageName: 'Go 1.27',
    variantsCovered: ['templates/go (net/http)', 'templates/go-fiber (Fiber v2)'],
    routeMount: 'mux.HandleFunc("/mcp", ...) (net/http) · app.Post("/mcp", ...) (Fiber v2)',
    jsonRpcStack: 'Pure Go encoding/json + crypto/subtle handler (preserves CGO_ENABLED=0)',
    statelessSupport: 'High-throughput goroutine-safe stateless JSON-RPC with context deadlines',
    pluginToolSync: 'Reads sync.RWMutex-guarded registry and dispatches directly into wazero WASM',
    imageAndMemoryDelta: '+0.4 MB binary · <2 MB RSS overhead',
    recommendedPattern: 'Stdlib encoding/json + wazero tool invocation bridge',
    pros: [
      'Preserves static CGO_ENABLED=0 Alpine binaries with zero extra Go modules',
      'wazero WASM sandboxing isolates auto-exposed plugin tool execution safely',
      'Strict http.MaxBytesReader / fasthttp body limits built in',
    ],
    cons: [
      'Needs explicit Fiber BodyLimit & header copy helper matching net/http behavior',
      'Long-running plugin tool calls rely on Go context deadline propagation',
    ],
  },
  {
    runtimeId: 'php',
    languageName: 'PHP 8.6',
    variantsCovered: [
      'templates/php (CLI SAPI)',
      'templates/php-frankenphp (Caddy Worker)',
      'templates/php-fpm-nginx (2-Container Sidecar)',
    ],
    routeMount: 'Front-controller index.php branch for /mcp (+ Nginx & Caddy pass-through)',
    jsonRpcStack: 'Pure PHP 8.6 json_decode/json_encode + hash_equals handler',
    statelessSupport: 'Perfect fit: zero persistent SSE sockets needed on PHP CLI or FPM workers',
    pluginToolSync: 'Reads /app/data/registry.json per request; reuses closure ABI + opcache_invalidate',
    imageAndMemoryDelta: '+0 MB deps · negligible RSS overhead',
    recommendedPattern: 'Stateless JSON-RPC in front-controller + edge header pass-through',
    pros: [
      'Zero memory leaks on CLI and PHP-FPM across arbitrary tools/call volume',
      'No FrankenPHP ZTS class redeclaration risk when using closure-only plugin dispatch',
      'Avoids holding long-lived FPM worker slots open with idle SSE connections',
    ],
    cons: [
      'Nginx & Caddy configs must explicitly forward Authorization, Origin, and Mcp-* headers',
      'templates/php-fpm-nginx requires MCP_TOKEN passed on php-fpm service environment',
    ],
  },
];

export const MCP_CONVERSATION_PLAN: McpConversationStep[] = [
  {
    stepNumber: 1,
    title: 'Shared MCP Contract, JSON Schema & Security Fixtures',
    scopeLabel: 'Cross-Runtime Architecture · Conversation 1 of 6',
    mode: 'Plan',
    recommendedModel: 'Gemini 4 Carbon',
    modelRationale:
      'Deep reasoning (gemini-4-carbon) for locking the stateless 2026-07-28 Streamable HTTP contract, auto-exposed plugin tool naming rules, header mirroring, and MCP_TOKEN threat modeling across all 9 servers.',
    deliverables: [
      'Create docs/MCP_ECOSYSTEM.md and docs/mcp-contract/ schemas for POST /mcp JSON-RPC 2.0 envelopes',
      'Specify the 4 core tools, 2 read-only resources, and plugin_<id>_<routeSlug> auto-exposure mapping',
      'Add shared contract fixtures for valid calls, 503 unset MCP_TOKEN, 401 bad token, 403 bad Origin, and -32601/-32602 errors',
    ],
    acceptanceCriteria: [
      'Contract fixtures cover initialize, ping, tools/list, tools/call, resources/list, and resources/read',
      'Auto-exposed plugin tool rules explicitly forbid exposing /admin/plugins/* mutations over MCP',
    ],
    nextConversationMode: 'Build',
    nextConversationModel: 'Gemini 4 Neon',
    nextConversationPrompt:
      'Using docs/AGILE_PLAN.md (Sprint 8) and our finalized docs/mcp-contract/ schemas, implement the stateless Streamable HTTP MCP server at POST /mcp in templates/node and templates/node-fastify with separate fail-closed MCP_TOKEN auth (503/401), Origin validation (403), header mirroring (MCP-Protocol-Version, Mcp-Method, Mcp-Name), 4 core tools, 2 resources, auto-exposed active V2.2 plugin tools via the existing worker_threads dispatcher, and node:test coverage. At the end, provide the prompt for Conversation 3 with recommended AI Studio Mode and Model.',
  },
  {
    stepNumber: 2,
    title: 'Node.js 26 + Fastify 5 Stateless /mcp Server',
    scopeLabel: 'templates/node & templates/node-fastify · Conversation 2 of 6',
    mode: 'Build',
    recommendedModel: 'Gemini 4 Neon',
    modelRationale:
      'Systems engineering (gemini-4-neon) for coordinating raw node:http body caps, Fastify 5 route parity, constant-time MCP_TOKEN guards, and credential-stripped forwarding into node:worker_threads.',
    deliverables: [
      'Add shared mcp-server module mounted at POST /mcp in templates/node and templates/node-fastify',
      'Synthesize active plugin tools dynamically in tools/list and invoke via the existing Worker dispatcher',
      'Pass MCP_TOKEN and MCP_ALLOWED_ORIGINS in Compose templates and add node:test unit & HTTP lifecycle tests',
    ],
    acceptanceCriteria: [
      'POST /mcp returns 503 when MCP_TOKEN is unset, 401 on wrong token, 403 on disallowed Origin, and 200 JSON-RPC on valid calls',
      'Activating a V2.2 plugin makes plugin_<id>_<routeSlug> appear immediately in tools/list and execute cleanly via tools/call',
    ],
    nextConversationMode: 'Build',
    nextConversationModel: 'Gemini 4 Hydrogen',
    nextConversationPrompt:
      'Following the exact stateless POST /mcp contract and fixtures now passing in templates/node, implement the MCP server in templates/python and templates/python-fastapi using Python 3.15 stdlib json and hmac (zero extra pip dependencies), reusing the existing registry.json mtime sync for Uvicorn --workers 2, plus unittest coverage. At the end, provide the prompt for Conversation 4 with recommended AI Studio Mode and Model.',
  },
  {
    stepNumber: 3,
    title: 'Python 3.15 + FastAPI/Uvicorn Stateless /mcp Server',
    scopeLabel: 'templates/python & templates/python-fastapi · Conversation 3 of 6',
    mode: 'Build',
    recommendedModel: 'Gemini 4 Hydrogen',
    modelRationale:
      'Fast focused implementation (gemini-4-hydrogen) leveraging Python stdlib json/hmac and existing V2.2 mtime sync helpers established in prior sprints.',
    deliverables: [
      'Implement zero-dep POST /mcp JSON-RPC 2.0 handler in templates/python and templates/python-fastapi',
      'Sync auto-exposed plugin tools across Uvicorn --workers 2 via existing registry.json mtime checks',
      'Update Python Compose env vars (MCP_TOKEN, MCP_ALLOWED_ORIGINS) and add unittest coverage',
    ],
    acceptanceCriteria: [
      'Zero extra pip dependencies added to templates/python; all core & dynamic plugin tools pass unittest',
      'Deactivating a plugin removes its auto-exposed tool from tools/list across workers within 1 request',
    ],
    nextConversationMode: 'Build',
    nextConversationModel: 'Gemini 4 Neon',
    nextConversationPrompt:
      'Implement the stateless Streamable HTTP MCP server at POST /mcp in templates/go and templates/go-fiber using pure Go encoding/json and crypto/subtle (preserving CGO_ENABLED=0 static Alpine builds), sync.RWMutex-safe registry reads, wazero WASM tool invocation, strict body-size limits, MCP_TOKEN fail-closed 503/401 + Origin 403 checks, and go test coverage. At the end, provide the prompt for Conversation 5 with recommended AI Studio Mode and Model.',
  },
  {
    stepNumber: 4,
    title: 'Go 1.27 + Fiber v2 Stateless /mcp Server (wazero Bridge)',
    scopeLabel: 'templates/go & templates/go-fiber · Conversation 4 of 6',
    mode: 'Build',
    recommendedModel: 'Gemini 4 Neon',
    modelRationale:
      'Concurrent Go systems work (gemini-4-neon): preserving CGO_ENABLED=0 static builds, unifying net/http and Fiber v2 body/header handling, and wiring context-bounded wazero WASM calls.',
    deliverables: [
      'Add pure-Go POST /mcp handler mounted in templates/go and templates/go-fiber with MaxBytes/BodyLimit caps',
      'Route auto-exposed plugin_<id>_<routeSlug> tools through the existing sync.RWMutex-guarded wazero engine',
      'Add Go Compose env vars (MCP_TOKEN, MCP_ALLOWED_ORIGINS) and unit tests in plugin/mcp test suites',
    ],
    acceptanceCriteria: [
      'CGO_ENABLED=0 go build produces static binaries for both net/http and Fiber v2 with no new external deps',
      'tools/list and tools/call pass go test including 503/401/403 guards and invalid JSON-RPC error codes',
    ],
    nextConversationMode: 'Build',
    nextConversationModel: 'Gemini 4 Neon',
    nextConversationPrompt:
      'Implement the stateless Streamable HTTP MCP server at POST /mcp across templates/php, templates/php-frankenphp, and templates/php-fpm-nginx using pure PHP 8.6 (hash_equals, closure-based plugin invocation, opcache-safe registry reads). Update Nginx and Caddy configs to forward Authorization, Origin, and Mcp-* headers cleanly, add MCP_TOKEN/MCP_ALLOWED_ORIGINS to Compose files, and add PHP unit tests. At the end, provide the prompt for Conversation 6 with recommended AI Studio Mode and Model.',
  },
  {
    stepNumber: 5,
    title: 'PHP 8.6 CLI, FrankenPHP & PHP-FPM + Nginx /mcp Server',
    scopeLabel: 'templates/php, php-frankenphp & php-fpm-nginx · Conversation 5 of 6',
    mode: 'Build',
    recommendedModel: 'Gemini 4 Neon',
    modelRationale:
      'Multi-SAPI engineering (gemini-4-neon) spanning PHP CLI, persistent FrankenPHP ZTS workers, and 2-container Nginx FastCGI header pass-through without memory leaks or redeclaration issues.',
    deliverables: [
      'Add stateless POST /mcp JSON-RPC 2.0 handler across all 3 PHP templates reusing the closure plugin dispatcher',
      'Ensure nginx.conf and Caddyfile pass Authorization, Origin, MCP-Protocol-Version, Mcp-Method, and Mcp-Name headers',
      'Add MCP_TOKEN and MCP_ALLOWED_ORIGINS to all PHP Compose files and write PHP unit test assertions',
    ],
    acceptanceCriteria: [
      'Zero persistent SSE connections held open in PHP-FPM workers; repeated tools/call invocations leave zero leaked state',
      'FrankenPHP never triggers Cannot redeclare errors when plugins upgrade or deactivate between MCP calls',
    ],
    nextConversationMode: 'Build',
    nextConversationModel: 'Gemini 4 Neon',
    nextConversationPrompt:
      'Add an MCP_TOKEN env toggle to SERVANT Studio Coolify Compose generation, build a lightweight interactive MCP Inspector tester for POST /mcp (initialize, tools/list, tools/call, resources/list), add scripts/test-mcp.sh to run end-to-end smoke checks across all 9 templates (including 503/401/403 and auto-exposed plugin tools), and publish docs/RELEASE_V2.4.md. At the end, provide a final verification & release checklist prompt.',
  },
  {
    stepNumber: 6,
    title: 'SERVANT Studio MCP Inspector, Compose Toggle & Smoke Suite',
    scopeLabel: 'Next.js Studio + scripts/test-mcp.sh · Conversation 6 of 6',
    mode: 'Build',
    recommendedModel: 'Gemini 4 Neon',
    modelRationale:
      'Full-stack integration (gemini-4-neon) uniting Coolify Compose YAML generation, interactive Studio request inspection, cross-runtime smoke verification, and release documentation.',
    deliverables: [
      'Add MCP_TOKEN and MCP_ALLOWED_ORIGINS toggle to Coolify Compose Studio + root Compose files',
      'Build interactive /mcp tester panel inside SERVANT Studio mirroring the existing Plugin Tester flow',
      'Create scripts/test-mcp.sh running 503/401/403, core tools, resources, and active plugin tool smoke checks across all 9 variants',
    ],
    acceptanceCriteria: [
      'MODE=host ./scripts/test-mcp.sh passes on locally installed runtimes; Docker-gated variants documented cleanly',
      'Unit tests, ESLint, Next.js build, and Playwright desktop/mobile checks pass with zero console errors',
    ],
    nextConversationMode: 'Plan',
    nextConversationModel: 'Gemini 4 Hydrogen',
    nextConversationPrompt:
      'Review docs/MCP_ECOSYSTEM.md, docs/AGILE_PLAN.md, and scripts/test-mcp.sh results to finalize V2.4 release notes and outline an optional V2.5 backlog (per-tool SSE streaming, OAuth 2.1 DCR, and rate limiting by Mcp-Method).',
  },
];

export type McpModeFilter = 'all' | 'Plan' | 'Build';

export function getMcpLanguageSpecs(
  runtimeFilter: RuntimeId | 'all' = 'all'
): McpLanguageSpec[] {
  if (runtimeFilter === 'all') {
    return MCP_LANGUAGE_SPECS;
  }
  return MCP_LANGUAGE_SPECS.filter((spec) => spec.runtimeId === runtimeFilter);
}

export function getMcpConversationPlan(
  modeFilter: McpModeFilter = 'all'
): McpConversationStep[] {
  if (modeFilter === 'all') {
    return MCP_CONVERSATION_PLAN;
  }
  return MCP_CONVERSATION_PLAN.filter((step) => step.mode === modeFilter);
}

export function parseCompletedMcpSteps(raw: string | null): number[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const validSteps = new Set(MCP_CONVERSATION_PLAN.map((s) => s.stepNumber));
    const unique = new Set<number>();
    for (const item of parsed) {
      if (typeof item === 'number' && validSteps.has(item)) {
        unique.add(item);
      }
    }
    return Array.from(unique).sort((a, b) => a - b);
  } catch {
    return [];
  }
}

export function toggleMcpStepCompletion(
  completedSteps: number[],
  stepNumber: number
): number[] {
  const validSteps = new Set(MCP_CONVERSATION_PLAN.map((s) => s.stepNumber));
  if (!validSteps.has(stepNumber)) {
    return [...completedSteps].sort((a, b) => a - b);
  }
  const set = new Set(completedSteps.filter((n) => validSteps.has(n)));
  if (set.has(stepNumber)) {
    set.delete(stepNumber);
  } else {
    set.add(stepNumber);
  }
  return Array.from(set).sort((a, b) => a - b);
}

export function computeMcpPlanProgress(completedSteps: number[]): {
  completed: number;
  total: number;
  percent: number;
} {
  const total = MCP_CONVERSATION_PLAN.length;
  const validSteps = new Set(MCP_CONVERSATION_PLAN.map((s) => s.stepNumber));
  const completed = new Set(completedSteps.filter((n) => validSteps.has(n))).size;
  const percent = total === 0 ? 0 : Math.round((completed / total) * 100);
  return { completed, total, percent };
}
