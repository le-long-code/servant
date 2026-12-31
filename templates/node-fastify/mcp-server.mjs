import { timingSafeEqual } from 'node:crypto';

function isPluginHttpError(err) {
  return Boolean(err && typeof err === 'object' && typeof err.toEnvelope === 'function');
}

export const MCP_PROTOCOL_REVISION = '2026-07-28';
export const MCP_SERVER_VERSION = '2.5.0';
export const MAX_MCP_BODY_BYTES = 1024 * 1024; // 1 MiB
export const MAX_LOG_ENTRIES = 50;
export const MAX_LATENCY_SAMPLES = 200;

const STRIPPED_HEADERS = new Set([
  'authorization',
  'cookie',
  'proxy-authorization',
  'x-admin-token',
  'x-forwarded-authorization',
  'x-servant-mcp-role',
  'x-servant-confirm',
]);

const ALLOWED_INVOKE_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);
const READONLY_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const ALLOWED_RUNTIMES = new Set(['node-26', 'python-3.15', 'go-1.27', 'php-8.6']);
const ALLOWED_ROUTE_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS', 'ALL']);
const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9-]{1,48}$/;
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const ENTRY_RE = /^(?![/\\])(?!.*\.\.)(?![A-Za-z]:)[a-zA-Z0-9._/-]+\.(mjs|py|wasm|php)$/;
const SHA256_RE = /^[a-f0-9]{64}$/;
const ROUTE_PARAM_RE = /:([a-zA-Z0-9_]+)/g;
const STARTED_AT_MS = Date.now();

const READONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const MUTATING_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
};

function constantTimeEqual(expected, provided) {
  if (!expected || !provided) return false;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(provided, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function getHeader(headers, name) {
  if (!headers || typeof headers !== 'object') return '';
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) {
      if (Array.isArray(v)) return v.join(', ');
      return v === undefined || v === null ? '' : String(v);
    }
  }
  return '';
}

function sanitizeHeaders(headers) {
  const clean = {};
  if (!headers || typeof headers !== 'object') return clean;
  for (const [k, v] of Object.entries(headers)) {
    const lower = k.toLowerCase();
    if (STRIPPED_HEADERS.has(lower) || v === undefined || v === null) continue;
    clean[lower] = Array.isArray(v) ? v.join(', ') : String(v);
  }
  return clean;
}

function normalizeOrigin(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  return trimmed.endsWith('/') ? trimmed.slice(0, -1) : trimmed;
}

function parseAllowedOrigins(raw) {
  return String(raw || '')
    .split(',')
    .map(normalizeOrigin)
    .filter(Boolean);
}

function jsonRpcError(id, code, message, errorCode) {
  return {
    jsonrpc: '2.0',
    id: id === undefined ? null : id,
    error: {
      code,
      message,
      ...(errorCode ? { data: { code: errorCode } } : {}),
    },
  };
}

function jsonRpcResult(id, result) {
  return {
    jsonrpc: '2.0',
    id,
    result,
  };
}

function baseResponseHeaders(extra = {}) {
  return {
    'content-type': 'application/json; charset=utf-8',
    'mcp-protocol-version': MCP_PROTOCOL_REVISION,
    'cache-control': 'no-store',
    ...extra,
  };
}

function slugifySegment(raw) {
  const cleaned = String(raw || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return cleaned || 'root';
}

function buildToolName(pluginId, routePath, method, usedNames) {
  const pluginSlug = String(pluginId || '').toLowerCase().replace(/-/g, '_');
  const routeSlug = slugifySegment(routePath);
  const base = `plugin_${pluginSlug}_${routeSlug}`;
  let candidate = base.slice(0, 64);

  if (!usedNames.has(candidate)) {
    usedNames.add(candidate);
    return candidate;
  }

  const methodSuffix = `_${String(method || 'all').toLowerCase()}`;
  candidate = `${base.slice(0, Math.max(1, 64 - methodSuffix.length))}${methodSuffix}`;
  if (!usedNames.has(candidate)) {
    usedNames.add(candidate);
    return candidate;
  }

  let idx = 2;
  while (usedNames.has(`${base.slice(0, 58)}_${idx}`)) {
    idx += 1;
  }
  candidate = `${base.slice(0, 58)}_${idx}`;
  usedNames.add(candidate);
  return candidate;
}

const ROLE_RANK = Object.freeze({ readonly: 0, operator: 1, 'pg-admin': 2 });

function routeAnnotations(routeMethod, explicitReadOnly, explicitDestructive) {
  if (typeof explicitReadOnly === 'boolean') {
    return {
      readOnlyHint: explicitReadOnly,
      destructiveHint: typeof explicitDestructive === 'boolean' ? explicitDestructive : !explicitReadOnly && routeMethod === 'DELETE',
      idempotentHint: explicitReadOnly || routeMethod === 'PUT' || routeMethod === 'DELETE',
      openWorldHint: false,
    };
  }
  if (READONLY_METHODS.has(routeMethod)) {
    return { ...READONLY_ANNOTATIONS, destructiveHint: explicitDestructive === true };
  }
  if (routeMethod === 'DELETE') {
    return { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false };
  }
  if (routeMethod === 'PUT') {
    return { readOnlyHint: false, destructiveHint: explicitDestructive === true, idempotentHint: true, openWorldHint: false };
  }
  return { ...MUTATING_ANNOTATIONS, destructiveHint: explicitDestructive === true };
}

function extractPathParamNames(routePath) {
  const names = [];
  const matches = String(routePath || '').matchAll(ROUTE_PARAM_RE);
  for (const m of matches) {
    if (!names.includes(m[1])) names.push(m[1]);
  }
  return names;
}

function materializeRoutePath(routePath, pathParams) {
  if (!pathParams || typeof pathParams !== 'object' || Array.isArray(pathParams)) {
    return routePath;
  }
  return String(routePath || '/').replace(ROUTE_PARAM_RE, (_, name) => {
    const val = pathParams[name];
    return val === undefined || val === null ? `:${name}` : encodeURIComponent(String(val));
  });
}

function normalizeQuery(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw)) {
    if (v !== undefined && v !== null) {
      out[String(k)] = String(v);
    }
  }
  return out;
}

function buildDynamicPluginTools(plugins) {
  const usedNames = new Set();
  const entries = [];

  for (const plugin of Array.isArray(plugins) ? plugins : []) {
    if (!plugin || plugin.status !== 'active' || !Array.isArray(plugin.routes)) continue;
    for (const route of plugin.routes) {
      if (!route || typeof route.path !== 'string') continue;
      const routeMethod = String(route.method || 'ALL').toUpperCase();
      const toolName = buildToolName(plugin.id, route.path, routeMethod, usedNames);
      const paramNames = extractPathParamNames(route.path);
      const annotations = routeAnnotations(routeMethod, route.readOnly, route.destructive);
      const minRole =
        typeof route.minRole === 'string' && Object.prototype.hasOwnProperty.call(ROLE_RANK, route.minRole)
          ? route.minRole
          : annotations.readOnlyHint
            ? 'readonly'
            : 'operator';
      const requiresConfirm = route.requiresConfirm === true;

      const properties = {
        query: {
          type: 'object',
          additionalProperties: { type: 'string' },
          description: 'Optional URL query parameters.',
        },
        body:
          route.inputSchema && typeof route.inputSchema === 'object' && !Array.isArray(route.inputSchema)
            ? route.inputSchema
            : { description: 'Optional JSON or text request body.' },
        dry_run: {
          type: 'boolean',
          description: 'Validate request and preview dispatch without executing plugin code.',
          default: false,
        },
      };

      if (requiresConfirm) {
        properties.confirm = {
          type: 'string',
          description: 'Exact target identifier (or "EXECUTE" for raw SQL) required to confirm this destructive action.',
        };
      }
      if (routeMethod === 'ALL') {
        properties.method = {
          type: 'string',
          enum: Array.from(ALLOWED_INVOKE_METHODS),
          default: 'GET',
        };
      }
      if (paramNames.length > 0) {
        const paramProps = {};
        for (const p of paramNames) {
          paramProps[p] = { type: 'string' };
        }
        properties.pathParams = {
          type: 'object',
          properties: paramProps,
          required: paramNames,
          additionalProperties: false,
        };
      }

      const roleSuffix = minRole !== 'readonly' ? ` [role: ${minRole}]` : '';
      const routeDesc =
        typeof route.description === 'string' && route.description.trim()
          ? `${route.description.trim()}${roleSuffix} (${routeMethod} ${route.path} on plugin "${plugin.id}")`
          : `Invoke active plugin "${plugin.id}" route ${routeMethod} ${route.path}.${roleSuffix}`;

      const toolDef = {
        name: toolName,
        description: routeDesc,
        annotations,
        inputSchema: {
          type: 'object',
          properties,
          additionalProperties: false,
        },
      };
      if (route.outputSchema && typeof route.outputSchema === 'object' && !Array.isArray(route.outputSchema)) {
        toolDef.outputSchema = route.outputSchema;
      }

      entries.push({
        pluginId: plugin.id,
        pluginVersion: plugin.version,
        routeMethod,
        routePath: route.path,
        readOnly: annotations.readOnlyHint,
        minRole,
        requiresConfirm,
        tool: toolDef,
      });
    }
  }

  return entries;
}

function validateCandidateManifest(manifest, hostRuntime) {
  const errors = [];
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return {
      valid: false,
      errors: ['manifest must be a JSON object'],
      derivedTools: [],
      hostRuntime,
      matchesHostRuntime: false,
    };
  }

  const id = typeof manifest.id === 'string' ? manifest.id : '';
  if (!PLUGIN_ID_RE.test(id)) {
    errors.push('id must match ^[a-z0-9][a-z0-9-]{1,48}$');
  }
  if (typeof manifest.name !== 'string' || manifest.name.trim().length === 0 || manifest.name.length > 80) {
    errors.push('name must be a non-empty string (max 80 chars)');
  }
  if (typeof manifest.version !== 'string' || !SEMVER_RE.test(manifest.version)) {
    errors.push('version must be a valid SemVer 2.0.0 string');
  }
  const rt = typeof manifest.runtime === 'string' ? manifest.runtime : '';
  if (!ALLOWED_RUNTIMES.has(rt)) {
    errors.push('runtime must be one of: node-26, python-3.15, go-1.27, php-8.6');
  }
  if (typeof manifest.entry !== 'string' || !ENTRY_RE.test(manifest.entry)) {
    errors.push('entry must be a safe relative POSIX path ending in .mjs, .py, .wasm, or .php');
  }
  if (typeof manifest.checksumSha256 !== 'string' || !SHA256_RE.test(manifest.checksumSha256)) {
    errors.push('checksumSha256 must be a 64-character lowercase hex SHA-256 digest');
  }

  const derivedTools = [];
  const usedNames = new Set();
  if (!Array.isArray(manifest.routes) || manifest.routes.length === 0 || manifest.routes.length > 64) {
    errors.push('routes must be a non-empty array (1-64 items)');
  } else {
    manifest.routes.forEach((route, idx) => {
      if (!route || typeof route !== 'object' || Array.isArray(route)) {
        errors.push(`routes[${idx}] must be an object`);
        return;
      }
      const rm = typeof route.method === 'string' ? route.method.toUpperCase() : '';
      const rp = typeof route.path === 'string' ? route.path : '';
      if (!ALLOWED_ROUTE_METHODS.has(rm)) {
        errors.push(`routes[${idx}].method is invalid`);
      }
      if (!rp.startsWith('/') || rp.includes('..')) {
        errors.push(`routes[${idx}].path must start with / and not contain ..`);
      }
      if (id && rp) {
        derivedTools.push({
          name: buildToolName(id, rp, rm || 'ALL', usedNames),
          method: rm || 'ALL',
          path: rp,
          annotations: routeAnnotations(rm || 'ALL', route.readOnly),
        });
      }
    });
  }

  const normalizedHost = String(hostRuntime || '').startsWith('node-')
    ? 'node-26'
    : String(hostRuntime || '').startsWith('python-')
      ? 'python-3.15'
      : String(hostRuntime || '').startsWith('go-')
        ? 'go-1.27'
        : String(hostRuntime || '').startsWith('php-')
          ? 'php-8.6'
          : hostRuntime;

  return {
    valid: errors.length === 0,
    errors,
    derivedTools,
    hostRuntime: normalizedHost,
    matchesHostRuntime: rt === normalizedHost,
  };
}

function sanitizePluginList(snapshot) {
  const plugins = Array.isArray(snapshot?.plugins) ? snapshot.plugins : [];
  const dynamic = buildDynamicPluginTools(plugins);
  const toolsByPlugin = new Map();
  for (const entry of dynamic) {
    const list = toolsByPlugin.get(entry.pluginId) || [];
    list.push(entry.tool.name);
    toolsByPlugin.set(entry.pluginId, list);
  }

  return {
    revision: snapshot?.revision ?? 0,
    plugins: plugins.map((p) => ({
      id: p.id,
      name: p.name,
      version: p.version,
      runtime: p.runtime,
      status: p.status,
      routes: p.routes,
      activatedAt: p.activatedAt,
      installedVersions: p.installedVersions,
      mcpTools: toolsByPlugin.get(p.id) || [],
    })),
  };
}

function coreToolSpecs() {
  return [
    {
      name: 'servant_whoami',
      description: 'Return active MCP token role, read-only state, rotation slot, and server scope.',
      annotations: { ...READONLY_ANNOTATIONS },
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    {
      name: 'servant_server_info',
      description: 'Return SERVANT variant metadata, runtime identifier, tier, MCP protocol revision, and capabilities.',
      annotations: { ...READONLY_ANNOTATIONS },
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    {
      name: 'servant_health_check',
      description: 'Return live server health status, uptime seconds, active plugin count, and registry revision.',
      annotations: { ...READONLY_ANNOTATIONS },
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    {
      name: 'servant_list_plugins',
      description: 'List installed V2.2 plugins with status, version, routes, and auto-exposed MCP tool names.',
      annotations: { ...READONLY_ANNOTATIONS },
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    {
      name: 'servant_invoke_plugin',
      description: 'Invoke any active V2.2 plugin route through the credential-stripped dispatcher (supports dry_run).',
      annotations: { ...MUTATING_ANNOTATIONS },
      inputSchema: {
        type: 'object',
        required: ['pluginId', 'path'],
        properties: {
          pluginId: { type: 'string', description: 'Target plugin ID.' },
          method: {
            type: 'string',
            enum: Array.from(ALLOWED_INVOKE_METHODS),
            default: 'GET',
          },
          path: { type: 'string', description: 'Route subpath starting with /.' },
          query: { type: 'object', additionalProperties: { type: 'string' } },
          body: { description: 'Optional JSON or text body.' },
          dry_run: { type: 'boolean', description: 'Validate and preview invocation without executing.', default: false },
        },
        additionalProperties: false,
      },
    },
    {
      name: 'servant_plugin_validate',
      description: 'Validate a candidate plugin manifest.json and preview derived 64-char MCP tool names without writing to disk.',
      annotations: { ...READONLY_ANNOTATIONS },
      inputSchema: {
        type: 'object',
        required: ['manifest'],
        properties: {
          manifest: { type: 'object', description: 'Candidate manifest.json object.' },
        },
        additionalProperties: false,
      },
    },
    {
      name: 'servant_tail_logs',
      description: 'Return recent sanitized MCP invocation and error log entries from the in-memory ring buffer.',
      annotations: { ...READONLY_ANNOTATIONS },
      inputSchema: {
        type: 'object',
        properties: {
          limit: { type: 'integer', minimum: 1, maximum: MAX_LOG_ENTRIES, default: 20 },
        },
        additionalProperties: false,
      },
    },
  ];
}

function resourceSpecs() {
  return [
    {
      uri: 'servant://server/info',
      name: 'SERVANT Server Info',
      description: 'Read-only JSON descriptor for the running SERVANT variant and MCP protocol revision.',
      mimeType: 'application/json',
    },
    {
      uri: 'servant://plugins/registry',
      name: 'SERVANT Plugin Registry',
      description: 'Read-only sanitized projection of /app/data/registry.json.',
      mimeType: 'application/json',
    },
    {
      uri: 'servant://server/metrics',
      name: 'SERVANT Server Metrics',
      description: 'Live runtime RSS, MCP request/tool/error counters, and avg/p95 latency.',
      mimeType: 'application/json',
    },
  ];
}

function toolResultPayload(data, isError = false) {
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify(data),
      },
    ],
    structuredContent: data,
    isError,
  };
}

function computeLatencyStats(samples) {
  if (samples.length === 0) return { avgLatencyMs: 0, p95LatencyMs: 0 };
  let sum = 0;
  for (const s of samples) sum += s;
  const sorted = [...samples].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * 0.95) - 1));
  return {
    avgLatencyMs: Math.round((sum / samples.length) * 100) / 100,
    p95LatencyMs: Math.round(sorted[idx] * 100) / 100,
  };
}

export function createMcpHandler(options = {}) {
  const {
    pluginManager,
    runtime = 'node-26-fastify',
    tier = 'production',
    getMcpToken = () => process.env.MCP_TOKEN,
    getMcpTokenPrevious = () => process.env.MCP_TOKEN_PREVIOUS,
    getMcpReadonlyToken = () => process.env.MCP_READONLY_TOKEN,
    getPgAdminToken = () => process.env.PG_ADMIN_TOKEN,
    getAllowedOrigins = () => process.env.MCP_ALLOWED_ORIGINS,
  } = options;

  let totalRequests = 0;
  let totalToolCalls = 0;
  let totalErrors = 0;
  const latencySamples = [];
  const logBuffer = [];

  function recordEvent({ event, tool = null, method = null, status, durationMs, role = null }) {
    const rounded = Math.round(Math.max(0, durationMs) * 100) / 100;
    latencySamples.push(rounded);
    if (latencySamples.length > MAX_LATENCY_SAMPLES) {
      latencySamples.shift();
    }
    logBuffer.push({
      timestamp: new Date().toISOString(),
      event,
      tool,
      method,
      status,
      durationMs: rounded,
      role,
    });
    if (logBuffer.length > MAX_LOG_ENTRIES) {
      logBuffer.shift();
    }
  }

  function authenticate(headers) {
    const primary = String(getMcpToken() ?? '').trim();
    const previous = String(getMcpTokenPrevious() ?? '').trim();
    const readonly = String(getMcpReadonlyToken() ?? '').trim();
    const pgAdmin = String(getPgAdminToken() ?? '').trim();
    if (!primary && !readonly && !pgAdmin) {
      return {
        error: {
          status: 503,
          body: jsonRpcError(null, -32003, 'MCP_TOKEN is not configured', 'MCP_TOKEN_UNCONFIGURED'),
        },
      };
    }

    const authHeader = getHeader(headers, 'authorization');
    if (!authHeader.startsWith('Bearer ')) {
      return {
        error: {
          status: 401,
          body: jsonRpcError(null, -32001, 'Missing or invalid Bearer token', 'UNAUTHORIZED'),
        },
      };
    }
    const provided = authHeader.slice('Bearer '.length).trim();
    if (pgAdmin && constantTimeEqual(pgAdmin, provided)) {
      return { auth: { role: 'pg-admin', readOnly: false, rotationSlot: 'pg-admin', rank: ROLE_RANK['pg-admin'] } };
    }
    if (primary && constantTimeEqual(primary, provided)) {
      return { auth: { role: 'operator', readOnly: false, rotationSlot: 'current', rank: ROLE_RANK.operator } };
    }
    if (previous && constantTimeEqual(previous, provided)) {
      return { auth: { role: 'operator', readOnly: false, rotationSlot: 'previous', rank: ROLE_RANK.operator } };
    }
    if (readonly && constantTimeEqual(readonly, provided)) {
      return { auth: { role: 'readonly', readOnly: true, rotationSlot: 'readonly', rank: ROLE_RANK.readonly } };
    }
    return {
      error: {
        status: 401,
        body: jsonRpcError(null, -32001, 'Invalid Bearer token', 'UNAUTHORIZED'),
      },
    };
  }

  function buildWhoami(auth) {
    return {
      service: 'servant',
      runtime,
      tier,
      role: auth.role,
      roleRank: auth.rank,
      readOnly: auth.readOnly,
      rotationSlot: auth.rotationSlot,
      mcpVersion: MCP_SERVER_VERSION,
      protocolVersion: MCP_PROTOCOL_REVISION,
      allowedToolsScope: auth.readOnly
        ? 'read-only core and plugin tools'
        : auth.role === 'pg-admin'
          ? 'all core, operator, and pg-admin plugin tools'
          : 'core and operator plugin tools (excludes pg-admin)',
    };
  }

  function buildServerInfo() {
    const snapshot = pluginManager.listPlugins();
    const activeCount = (snapshot.plugins || []).filter((p) => p.status === 'active').length;
    return {
      service: 'servant',
      runtime,
      tier,
      protocolVersion: MCP_PROTOCOL_REVISION,
      mcpVersion: MCP_SERVER_VERSION,
      capabilities: {
        tools: { listChanged: false },
        resources: { subscribe: false, listChanged: false },
      },
      activePluginCount: activeCount,
      registryRevision: snapshot.revision ?? 0,
      timestamp: new Date().toISOString(),
    };
  }

  function buildHealthInfo() {
    const snapshot = pluginManager.listPlugins();
    const activeCount = (snapshot.plugins || []).filter((p) => p.status === 'active').length;
    return {
      status: 'healthy',
      runtime,
      protocolVersion: MCP_PROTOCOL_REVISION,
      uptimeSeconds: Math.floor((Date.now() - STARTED_AT_MS) / 1000),
      activePluginCount: activeCount,
      registryRevision: snapshot.revision ?? 0,
    };
  }

  function buildMetricsInfo() {
    const snapshot = pluginManager.listPlugins();
    const activeCount = (snapshot.plugins || []).filter((p) => p.status === 'active').length;
    const stats = computeLatencyStats(latencySamples);
    const recentErrorCount = logBuffer.filter((e) => e.status >= 400 || e.event === 'tool_error').length;
    return {
      runtime,
      tier,
      mcpVersion: MCP_SERVER_VERSION,
      protocolVersion: MCP_PROTOCOL_REVISION,
      uptimeSeconds: Math.floor((Date.now() - STARTED_AT_MS) / 1000),
      rssBytes: process.memoryUsage().rss,
      activePluginCount: activeCount,
      registryRevision: snapshot.revision ?? 0,
      totalMcpRequests: totalRequests,
      totalToolCalls,
      totalErrors,
      recentErrorCount,
      avgLatencyMs: stats.avgLatencyMs,
      p95LatencyMs: stats.p95LatencyMs,
    };
  }

  async function handleRequest({ method, headers, rawBody }) {
    const startMs = performance.now();
    totalRequests += 1;

    const httpMethod = String(method || 'GET').toUpperCase();
    if (httpMethod !== 'POST') {
      totalErrors += 1;
      recordEvent({ event: 'http_error', method: httpMethod, status: 405, durationMs: performance.now() - startMs });
      return {
        status: 405,
        headers: baseResponseHeaders({ allow: 'POST' }),
        body: jsonRpcError(
          null,
          -32600,
          'Only POST is supported on /mcp (stateless Streamable HTTP)',
          'METHOD_NOT_ALLOWED'
        ),
      };
    }

    const authResult = authenticate(headers);
    if (authResult.error) {
      totalErrors += 1;
      recordEvent({
        event: 'auth_error',
        method: httpMethod,
        status: authResult.error.status,
        durationMs: performance.now() - startMs,
      });
      return {
        status: authResult.error.status,
        headers: baseResponseHeaders(),
        body: authResult.error.body,
      };
    }
    const auth = authResult.auth;

    const originHeader = normalizeOrigin(getHeader(headers, 'origin'));
    if (originHeader) {
      const allowed = parseAllowedOrigins(getAllowedOrigins());
      if (!allowed.includes(originHeader)) {
        totalErrors += 1;
        recordEvent({
          event: 'origin_denied',
          method: httpMethod,
          status: 403,
          durationMs: performance.now() - startMs,
          role: auth.role,
        });
        return {
          status: 403,
          headers: baseResponseHeaders(),
          body: jsonRpcError(null, -32002, 'Origin is not allowed', 'ORIGIN_NOT_ALLOWED'),
        };
      }
    }

    const bodyBuf = Buffer.isBuffer(rawBody)
      ? rawBody
      : typeof rawBody === 'string'
        ? Buffer.from(rawBody, 'utf8')
        : Buffer.alloc(0);

    if (bodyBuf.length > MAX_MCP_BODY_BYTES) {
      totalErrors += 1;
      recordEvent({ event: 'payload_too_large', status: 413, durationMs: performance.now() - startMs, role: auth.role });
      return {
        status: 413,
        headers: baseResponseHeaders(),
        body: jsonRpcError(null, -32600, `Payload exceeds ${MAX_MCP_BODY_BYTES} byte limit`, 'PAYLOAD_TOO_LARGE'),
      };
    }

    if (bodyBuf.length === 0) {
      totalErrors += 1;
      recordEvent({ event: 'parse_error', status: 400, durationMs: performance.now() - startMs, role: auth.role });
      return {
        status: 400,
        headers: baseResponseHeaders(),
        body: jsonRpcError(null, -32700, 'Empty JSON-RPC payload', 'PARSE_ERROR'),
      };
    }

    let message;
    try {
      message = JSON.parse(bodyBuf.toString('utf8'));
    } catch {
      totalErrors += 1;
      recordEvent({ event: 'parse_error', status: 400, durationMs: performance.now() - startMs, role: auth.role });
      return {
        status: 400,
        headers: baseResponseHeaders(),
        body: jsonRpcError(null, -32700, 'Invalid JSON payload', 'PARSE_ERROR'),
      };
    }

    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      totalErrors += 1;
      recordEvent({ event: 'invalid_request', status: 400, durationMs: performance.now() - startMs, role: auth.role });
      return {
        status: 400,
        headers: baseResponseHeaders(),
        body: jsonRpcError(null, -32600, 'Expected a single JSON-RPC 2.0 request object', 'INVALID_REQUEST'),
      };
    }

    const hasId = Object.prototype.hasOwnProperty.call(message, 'id');
    const id = hasId ? message.id : null;
    if (message.jsonrpc !== '2.0' || typeof message.method !== 'string' || !message.method.trim()) {
      totalErrors += 1;
      recordEvent({ event: 'invalid_request', status: 400, durationMs: performance.now() - startMs, role: auth.role });
      return {
        status: 400,
        headers: baseResponseHeaders(),
        body: jsonRpcError(id, -32600, 'Request must specify jsonrpc "2.0" and string method', 'INVALID_REQUEST'),
      };
    }

    const rpcMethod = message.method.trim();
    const params = message.params === undefined ? {} : message.params;
    if (typeof params !== 'object' || params === null || Array.isArray(params)) {
      totalErrors += 1;
      recordEvent({ event: 'invalid_params', method: rpcMethod, status: 200, durationMs: performance.now() - startMs, role: auth.role });
      return {
        status: 200,
        headers: baseResponseHeaders(),
        body: jsonRpcError(id, -32602, 'params must be an object', 'INVALID_PARAMS'),
      };
    }

    const mirroredMethod = getHeader(headers, 'mcp-method').trim();
    if (mirroredMethod && mirroredMethod !== rpcMethod) {
      totalErrors += 1;
      recordEvent({ event: 'header_mismatch', method: rpcMethod, status: 200, durationMs: performance.now() - startMs, role: auth.role });
      return {
        status: 200,
        headers: baseResponseHeaders(),
        body: jsonRpcError(id, -32602, 'Mcp-Method header does not match JSON-RPC method', 'INVALID_PARAMS'),
      };
    }

    const mirroredName = getHeader(headers, 'mcp-name').trim();
    if (mirroredName) {
      if (rpcMethod === 'tools/call' && typeof params.name === 'string' && mirroredName !== params.name) {
        totalErrors += 1;
        recordEvent({ event: 'header_mismatch', method: rpcMethod, tool: params.name, status: 200, durationMs: performance.now() - startMs, role: auth.role });
        return {
          status: 200,
          headers: baseResponseHeaders(),
          body: jsonRpcError(id, -32602, 'Mcp-Name header does not match tool name', 'INVALID_PARAMS'),
        };
      }
      if (rpcMethod === 'resources/read' && typeof params.uri === 'string' && mirroredName !== params.uri) {
        totalErrors += 1;
        recordEvent({ event: 'header_mismatch', method: rpcMethod, status: 200, durationMs: performance.now() - startMs, role: auth.role });
        return {
          status: 200,
          headers: baseResponseHeaders(),
          body: jsonRpcError(id, -32602, 'Mcp-Name header does not match resource URI', 'INVALID_PARAMS'),
        };
      }
    }

    if (rpcMethod.startsWith('notifications/')) {
      recordEvent({ event: 'notification', method: rpcMethod, status: hasId ? 200 : 202, durationMs: performance.now() - startMs, role: auth.role });
      if (!hasId) {
        return {
          status: 202,
          headers: baseResponseHeaders(),
          body: null,
        };
      }
      return {
        status: 200,
        headers: baseResponseHeaders(),
        body: jsonRpcResult(id, {}),
      };
    }

    switch (rpcMethod) {
      case 'initialize':
        recordEvent({ event: 'initialize', method: rpcMethod, status: 200, durationMs: performance.now() - startMs, role: auth.role });
        return {
          status: 200,
          headers: baseResponseHeaders(),
          body: jsonRpcResult(id, {
            protocolVersion: MCP_PROTOCOL_REVISION,
            capabilities: {
              tools: { listChanged: false },
              resources: { subscribe: false, listChanged: false },
            },
            serverInfo: {
              name: `servant-${runtime}`,
              version: MCP_SERVER_VERSION,
            },
          }),
        };

      case 'ping':
        recordEvent({ event: 'ping', method: rpcMethod, status: 200, durationMs: performance.now() - startMs, role: auth.role });
        return {
          status: 200,
          headers: baseResponseHeaders(),
          body: jsonRpcResult(id, {}),
        };

      case 'tools/list': {
        const snapshot = pluginManager.listPlugins();
        const dynamicTools = buildDynamicPluginTools(snapshot.plugins).map((e) => e.tool);
        recordEvent({ event: 'tools_list', method: rpcMethod, status: 200, durationMs: performance.now() - startMs, role: auth.role });
        return {
          status: 200,
          headers: baseResponseHeaders(),
          body: jsonRpcResult(id, {
            tools: [...coreToolSpecs(), ...dynamicTools],
          }),
        };
      }

      case 'resources/list':
        recordEvent({ event: 'resources_list', method: rpcMethod, status: 200, durationMs: performance.now() - startMs, role: auth.role });
        return {
          status: 200,
          headers: baseResponseHeaders(),
          body: jsonRpcResult(id, {
            resources: resourceSpecs(),
          }),
        };

      case 'resources/read': {
        const uri = typeof params.uri === 'string' ? params.uri : '';
        if (uri === 'servant://server/info') {
          recordEvent({ event: 'resource_read', method: uri, status: 200, durationMs: performance.now() - startMs, role: auth.role });
          return {
            status: 200,
            headers: baseResponseHeaders(),
            body: jsonRpcResult(id, {
              contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(buildServerInfo()) }],
            }),
          };
        }
        if (uri === 'servant://plugins/registry') {
          recordEvent({ event: 'resource_read', method: uri, status: 200, durationMs: performance.now() - startMs, role: auth.role });
          return {
            status: 200,
            headers: baseResponseHeaders(),
            body: jsonRpcResult(id, {
              contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(sanitizePluginList(pluginManager.listPlugins())) }],
            }),
          };
        }
        if (uri === 'servant://server/metrics') {
          recordEvent({ event: 'resource_read', method: uri, status: 200, durationMs: performance.now() - startMs, role: auth.role });
          return {
            status: 200,
            headers: baseResponseHeaders(),
            body: jsonRpcResult(id, {
              contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(buildMetricsInfo()) }],
            }),
          };
        }
        totalErrors += 1;
        recordEvent({ event: 'resource_not_found', method: uri, status: 200, durationMs: performance.now() - startMs, role: auth.role });
        return {
          status: 200,
          headers: baseResponseHeaders(),
          body: jsonRpcError(id, -32602, `Unknown resource URI: ${uri}`, 'RESOURCE_NOT_FOUND'),
        };
      }

      case 'tools/call': {
        totalToolCalls += 1;
        const toolName = typeof params.name === 'string' ? params.name : '';
        const args = params.arguments === undefined ? {} : params.arguments;
        if (!toolName || typeof args !== 'object' || args === null || Array.isArray(args)) {
          totalErrors += 1;
          recordEvent({ event: 'invalid_params', tool: toolName || null, status: 200, durationMs: performance.now() - startMs, role: auth.role });
          return {
            status: 200,
            headers: baseResponseHeaders(),
            body: jsonRpcError(id, -32602, 'tools/call requires string name and object arguments', 'INVALID_PARAMS'),
          };
        }

        if (toolName === 'servant_whoami') {
          recordEvent({ event: 'tool_call', tool: toolName, status: 200, durationMs: performance.now() - startMs, role: auth.role });
          return { status: 200, headers: baseResponseHeaders(), body: jsonRpcResult(id, toolResultPayload(buildWhoami(auth))) };
        }
        if (toolName === 'servant_server_info') {
          recordEvent({ event: 'tool_call', tool: toolName, status: 200, durationMs: performance.now() - startMs, role: auth.role });
          return { status: 200, headers: baseResponseHeaders(), body: jsonRpcResult(id, toolResultPayload(buildServerInfo())) };
        }
        if (toolName === 'servant_health_check') {
          recordEvent({ event: 'tool_call', tool: toolName, status: 200, durationMs: performance.now() - startMs, role: auth.role });
          return { status: 200, headers: baseResponseHeaders(), body: jsonRpcResult(id, toolResultPayload(buildHealthInfo())) };
        }
        if (toolName === 'servant_list_plugins') {
          recordEvent({ event: 'tool_call', tool: toolName, status: 200, durationMs: performance.now() - startMs, role: auth.role });
          return { status: 200, headers: baseResponseHeaders(), body: jsonRpcResult(id, toolResultPayload(sanitizePluginList(pluginManager.listPlugins()))) };
        }
        if (toolName === 'servant_plugin_validate') {
          const validation = validateCandidateManifest(args.manifest, runtime);
          recordEvent({ event: 'tool_call', tool: toolName, status: 200, durationMs: performance.now() - startMs, role: auth.role });
          return { status: 200, headers: baseResponseHeaders(), body: jsonRpcResult(id, toolResultPayload(validation, false)) };
        }
        if (toolName === 'servant_tail_logs') {
          const rawLimit = Number(args.limit ?? 20);
          const limit = Number.isFinite(rawLimit) ? Math.min(MAX_LOG_ENTRIES, Math.max(1, Math.floor(rawLimit))) : 20;
          recordEvent({ event: 'tool_call', tool: toolName, status: 200, durationMs: performance.now() - startMs, role: auth.role });
          return {
            status: 200,
            headers: baseResponseHeaders(),
            body: jsonRpcResult(id, toolResultPayload({ entries: logBuffer.slice(-limit), totalBuffered: logBuffer.length })),
          };
        }

        if (toolName === 'servant_invoke_plugin') {
          const pluginId = typeof args.pluginId === 'string' ? args.pluginId.trim() : '';
          const rawPath = typeof args.path === 'string' ? args.path.trim() : '';
          const invokeMethod = String(args.method || 'GET').toUpperCase();
          const dryRun = args.dry_run === true;
          if (!pluginId || !rawPath.startsWith('/') || rawPath.includes('..') || !ALLOWED_INVOKE_METHODS.has(invokeMethod)) {
            totalErrors += 1;
            recordEvent({ event: 'invalid_params', tool: toolName, method: invokeMethod, status: 200, durationMs: performance.now() - startMs, role: auth.role });
            return {
              status: 200,
              headers: baseResponseHeaders(),
              body: jsonRpcError(id, -32602, 'Invalid pluginId, method, or path for servant_invoke_plugin', 'INVALID_PARAMS'),
            };
          }
          if (auth.readOnly && !READONLY_METHODS.has(invokeMethod)) {
            totalErrors += 1;
            recordEvent({ event: 'readonly_denied', tool: toolName, method: invokeMethod, status: 403, durationMs: performance.now() - startMs, role: auth.role });
            return {
              status: 200,
              headers: baseResponseHeaders(),
              body: jsonRpcError(id, -32004, 'Read-only MCP token cannot invoke mutating methods', 'READ_ONLY_TOKEN'),
            };
          }
          const snapshot = pluginManager.listPlugins();
          const activePlugin = (snapshot.plugins || []).find((p) => p.id === pluginId && p.status === 'active');
          const matchedRoute = activePlugin?.routes?.find((r) => {
            const rm = String(r.method || 'GET').toUpperCase();
            if (rm !== 'ALL' && rm !== invokeMethod) return false;
            const pSegs = String(r.path || '/').split('?')[0].split('/').filter(Boolean);
            const aSegs = rawPath.split('?')[0].split('/').filter(Boolean);
            if (pSegs.length !== aSegs.length && !pSegs.includes('*')) return false;
            for (let i = 0; i < pSegs.length; i += 1) {
              if (pSegs[i] === '*') return true;
              if (pSegs[i].startsWith(':')) continue;
              if (pSegs[i] !== aSegs[i]) return false;
            }
            return pSegs.length === aSegs.length;
          });
          if (activePlugin && !matchedRoute) {
            totalErrors += 1;
            recordEvent({ event: 'route_not_found', tool: toolName, method: invokeMethod, status: 404, durationMs: performance.now() - startMs, role: auth.role });
            return {
              status: 200,
              headers: baseResponseHeaders(),
              body: jsonRpcError(id, -32602, `No declared route matches ${invokeMethod} ${rawPath}`, 'ROUTE_NOT_FOUND'),
            };
          }
          if (matchedRoute) {
            const routeMethod = String(matchedRoute.method || 'GET').toUpperCase();
            const routeReadOnly = routeMethod === 'ALL'
              ? READONLY_METHODS.has(invokeMethod)
              : (matchedRoute.readOnly === true || READONLY_METHODS.has(routeMethod));
            if (auth.readOnly && !routeReadOnly) {
              totalErrors += 1;
              recordEvent({ event: 'readonly_denied', tool: toolName, method: invokeMethod, status: 403, durationMs: performance.now() - startMs, role: auth.role });
              return {
                status: 200,
                headers: baseResponseHeaders(),
                body: jsonRpcError(id, -32004, 'Read-only MCP token cannot invoke mutating plugin routes', 'READ_ONLY_TOKEN'),
              };
            }
            const routeMinRole = typeof matchedRoute.minRole === 'string' && matchedRoute.minRole
              ? matchedRoute.minRole
              : (routeReadOnly ? 'readonly' : 'operator');
            const reqRank = ROLE_RANK[routeMinRole] ?? ROLE_RANK.operator;
            if ((auth.rank ?? ROLE_RANK.readonly) < reqRank) {
              totalErrors += 1;
              recordEvent({ event: 'role_denied', tool: toolName, method: invokeMethod, status: 403, durationMs: performance.now() - startMs, role: auth.role });
              return {
                status: 200,
                headers: baseResponseHeaders(),
                body: jsonRpcError(id, -32004, `Role "${auth.role}" cannot invoke route requiring "${routeMinRole}"`, 'INSUFFICIENT_ROLE'),
              };
            }
            if ((matchedRoute.requiresConfirm === true || matchedRoute.destructive === true) && !dryRun && (typeof args.confirm !== 'string' || !args.confirm.trim())) {
              totalErrors += 1;
              recordEvent({ event: 'confirm_required', tool: toolName, method: invokeMethod, status: 200, durationMs: performance.now() - startMs, role: auth.role });
              return {
                status: 200,
                headers: baseResponseHeaders(),
                body: jsonRpcError(id, -32602, 'Destructive route requires explicit confirm string (or dry_run: true)', 'CONFIRMATION_REQUIRED'),
              };
            }
          }
          const query = normalizeQuery(args.query);
          if (dryRun) {
            recordEvent({ event: 'tool_dry_run', tool: toolName, method: invokeMethod, status: activePlugin ? 200 : 404, durationMs: performance.now() - startMs, role: auth.role });
            return {
              status: 200,
              headers: baseResponseHeaders(),
              body: jsonRpcResult(
                id,
                toolResultPayload(
                  {
                    dryRun: true,
                    pluginActive: Boolean(activePlugin),
                    wouldInvoke: { pluginId, method: invokeMethod, path: rawPath, query },
                    role: auth.role,
                    readOnly: auth.readOnly,
                  },
                  !activePlugin
                )
              ),
            };
          }
          try {
            const trustedHeaders = { 'x-servant-mcp-role': auth.role };
            if (typeof args.confirm === 'string') {
              trustedHeaders['x-servant-confirm'] = args.confirm;
            }
            const dispatched = await pluginManager.dispatch(pluginId, {
              method: invokeMethod,
              path: rawPath,
              query,
              headers: sanitizeHeaders(headers),
              trustedHeaders,
              body: args.body ?? null,
            });
            const respStatus = dispatched.status ?? 200;
            if (respStatus >= 400) totalErrors += 1;
            recordEvent({ event: respStatus >= 400 ? 'tool_error' : 'tool_call', tool: toolName, method: invokeMethod, status: respStatus, durationMs: performance.now() - startMs, role: auth.role });
            return {
              status: 200,
              headers: baseResponseHeaders(),
              body: jsonRpcResult(id, toolResultPayload(dispatched, respStatus >= 400)),
            };
          } catch (err) {
            totalErrors += 1;
            recordEvent({ event: 'tool_error', tool: toolName, method: invokeMethod, status: 500, durationMs: performance.now() - startMs, role: auth.role });
            if (isPluginHttpError(err)) {
              return {
                status: 200,
                headers: baseResponseHeaders(),
                body: jsonRpcResult(id, toolResultPayload(err.toEnvelope(), true)),
              };
            }
            return {
              status: 200,
              headers: baseResponseHeaders(),
              body: jsonRpcResult(
                id,
                toolResultPayload({ error: true, code: 'PLUGIN_LOAD_FAILED', message: 'Plugin invocation failed' }, true)
              ),
            };
          }
        }

        const dynamicEntries = buildDynamicPluginTools(pluginManager.listPlugins().plugins);
        const match = dynamicEntries.find((e) => e.tool.name === toolName);
        if (!match) {
          totalErrors += 1;
          recordEvent({ event: 'tool_not_found', tool: toolName, status: 200, durationMs: performance.now() - startMs, role: auth.role });
          return {
            status: 200,
            headers: baseResponseHeaders(),
            body: jsonRpcError(id, -32602, `Unknown tool: ${toolName}`, 'TOOL_NOT_FOUND'),
          };
        }

        const dispatchMethod =
          match.routeMethod === 'ALL'
            ? String(args.method || 'GET').toUpperCase()
            : match.routeMethod;
        if (!ALLOWED_INVOKE_METHODS.has(dispatchMethod)) {
          totalErrors += 1;
          recordEvent({ event: 'invalid_params', tool: toolName, method: dispatchMethod, status: 200, durationMs: performance.now() - startMs, role: auth.role });
          return {
            status: 200,
            headers: baseResponseHeaders(),
            body: jsonRpcError(id, -32602, `Invalid HTTP method: ${dispatchMethod}`, 'INVALID_PARAMS'),
          };
        }
        const effectiveReadOnly =
          match.routeMethod === 'ALL' ? READONLY_METHODS.has(dispatchMethod) : match.readOnly;
        if (auth.readOnly && !effectiveReadOnly) {
          totalErrors += 1;
          recordEvent({ event: 'readonly_denied', tool: toolName, method: dispatchMethod, status: 403, durationMs: performance.now() - startMs, role: auth.role });
          return {
            status: 200,
            headers: baseResponseHeaders(),
            body: jsonRpcError(id, -32004, 'Read-only MCP token cannot invoke mutating plugin tools', 'READ_ONLY_TOKEN'),
          };
        }
        const requiredRank = ROLE_RANK[match.minRole] ?? ROLE_RANK.operator;
        if ((auth.rank ?? ROLE_RANK.readonly) < requiredRank) {
          totalErrors += 1;
          recordEvent({ event: 'role_denied', tool: toolName, method: dispatchMethod, status: 403, durationMs: performance.now() - startMs, role: auth.role });
          return {
            status: 200,
            headers: baseResponseHeaders(),
            body: jsonRpcError(id, -32004, `Role "${auth.role}" cannot invoke tool requiring "${match.minRole}"`, 'INSUFFICIENT_ROLE'),
          };
        }
        if (match.requiresConfirm && args.dry_run !== true && (typeof args.confirm !== 'string' || !args.confirm.trim())) {
          totalErrors += 1;
          recordEvent({ event: 'confirm_required', tool: toolName, method: dispatchMethod, status: 200, durationMs: performance.now() - startMs, role: auth.role });
          return {
            status: 200,
            headers: baseResponseHeaders(),
            body: jsonRpcError(id, -32602, 'Destructive tool requires explicit confirm string (or dry_run: true)', 'CONFIRMATION_REQUIRED'),
          };
        }

        const targetPath = materializeRoutePath(match.routePath, args.pathParams);
        if (targetPath.includes('..')) {
          totalErrors += 1;
          recordEvent({ event: 'invalid_params', tool: toolName, method: dispatchMethod, status: 200, durationMs: performance.now() - startMs, role: auth.role });
          return {
            status: 200,
            headers: baseResponseHeaders(),
            body: jsonRpcError(id, -32602, 'Invalid route path parameters', 'INVALID_PARAMS'),
          };
        }
        const query = normalizeQuery(args.query);
        if (args.dry_run === true) {
          recordEvent({ event: 'tool_dry_run', tool: toolName, method: dispatchMethod, status: 200, durationMs: performance.now() - startMs, role: auth.role });
          return {
            status: 200,
            headers: baseResponseHeaders(),
            body: jsonRpcResult(
              id,
              toolResultPayload({
                dryRun: true,
                pluginActive: true,
                wouldInvoke: { pluginId: match.pluginId, method: dispatchMethod, path: targetPath, query },
                role: auth.role,
                minRole: match.minRole,
                requiresConfirm: match.requiresConfirm,
                readOnly: auth.readOnly,
              })
            ),
          };
        }

        try {
          const pluginHeaders = sanitizeHeaders(headers);
          const trustedHeaders = { 'x-servant-mcp-role': auth.role };
          if (typeof args.confirm === 'string') {
            trustedHeaders['x-servant-confirm'] = args.confirm;
          }
          const dispatched = await pluginManager.dispatch(match.pluginId, {
            method: dispatchMethod,
            path: targetPath,
            query,
            headers: pluginHeaders,
            trustedHeaders,
            body: args.body ?? null,
          });
          const respStatus = dispatched.status ?? 200;
          if (respStatus >= 400) totalErrors += 1;
          recordEvent({ event: respStatus >= 400 ? 'tool_error' : 'tool_call', tool: toolName, method: dispatchMethod, status: respStatus, durationMs: performance.now() - startMs, role: auth.role });
          return {
            status: 200,
            headers: baseResponseHeaders(),
            body: jsonRpcResult(id, toolResultPayload(dispatched, respStatus >= 400)),
          };
        } catch (err) {
          totalErrors += 1;
          recordEvent({ event: 'tool_error', tool: toolName, method: dispatchMethod, status: 500, durationMs: performance.now() - startMs, role: auth.role });
          if (isPluginHttpError(err)) {
            return {
              status: 200,
              headers: baseResponseHeaders(),
              body: jsonRpcResult(id, toolResultPayload(err.toEnvelope(), true)),
            };
          }
          return {
            status: 200,
            headers: baseResponseHeaders(),
            body: jsonRpcResult(
              id,
              toolResultPayload({ error: true, code: 'PLUGIN_LOAD_FAILED', message: 'Plugin invocation failed' }, true)
            ),
          };
        }
      }

      default:
        totalErrors += 1;
        recordEvent({ event: 'method_not_found', method: rpcMethod, status: 200, durationMs: performance.now() - startMs, role: auth.role });
        return {
          status: 200,
          headers: baseResponseHeaders(),
          body: jsonRpcError(id, -32601, `Method not found: ${rpcMethod}`, 'METHOD_NOT_FOUND'),
        };
    }
  }

  return { handleRequest };
}
