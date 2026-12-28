import { timingSafeEqual } from 'node:crypto';

function isPluginHttpError(err) {
  return Boolean(err && typeof err === 'object' && typeof err.toEnvelope === 'function');
}

export const MCP_PROTOCOL_REVISION = '2026-07-28';
export const MCP_SERVER_VERSION = '2.4.0';
export const MAX_MCP_BODY_BYTES = 1024 * 1024; // 1 MiB

const STRIPPED_HEADERS = new Set([
  'authorization',
  'cookie',
  'proxy-authorization',
  'x-admin-token',
  'x-forwarded-authorization',
]);

const ALLOWED_INVOKE_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);
const ROUTE_PARAM_RE = /:([a-zA-Z0-9_]+)/g;
const STARTED_AT_MS = Date.now();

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

      const properties = {
        query: {
          type: 'object',
          additionalProperties: { type: 'string' },
          description: 'Optional URL query parameters.',
        },
        body: {
          description: 'Optional JSON or text request body.',
        },
      };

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

      entries.push({
        pluginId: plugin.id,
        pluginVersion: plugin.version,
        routeMethod,
        routePath: route.path,
        tool: {
          name: toolName,
          description: `Invoke active plugin "${plugin.id}" route ${routeMethod} ${route.path}.`,
          inputSchema: {
            type: 'object',
            properties,
            additionalProperties: false,
          },
        },
      });
    }
  }

  return entries;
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
      name: 'servant_server_info',
      description: 'Return SERVANT variant metadata, runtime identifier, tier, MCP protocol revision, and capabilities.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    {
      name: 'servant_health_check',
      description: 'Return live server health status, uptime seconds, active plugin count, and registry revision.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    {
      name: 'servant_list_plugins',
      description: 'List installed V2.2 plugins with status, version, routes, and auto-exposed MCP tool names.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    {
      name: 'servant_invoke_plugin',
      description: 'Invoke any active V2.2 plugin route through the credential-stripped dispatcher.',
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

export function createMcpHandler(options = {}) {
  const {
    pluginManager,
    runtime = 'node-26-fastify',
    tier = 'production',
    getMcpToken = () => process.env.MCP_TOKEN,
    getAllowedOrigins = () => process.env.MCP_ALLOWED_ORIGINS,
  } = options;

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

  async function handleRequest({ method, headers, rawBody }) {
    const httpMethod = String(method || 'GET').toUpperCase();
    if (httpMethod !== 'POST') {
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

    const configuredToken = String(getMcpToken() ?? '').trim();
    if (!configuredToken) {
      return {
        status: 503,
        headers: baseResponseHeaders(),
        body: jsonRpcError(null, -32003, 'MCP_TOKEN is not configured', 'MCP_TOKEN_UNCONFIGURED'),
      };
    }

    const authHeader = getHeader(headers, 'authorization');
    if (!authHeader.startsWith('Bearer ')) {
      return {
        status: 401,
        headers: baseResponseHeaders(),
        body: jsonRpcError(null, -32001, 'Missing or invalid Bearer token', 'UNAUTHORIZED'),
      };
    }
    const providedToken = authHeader.slice('Bearer '.length).trim();
    if (!constantTimeEqual(configuredToken, providedToken)) {
      return {
        status: 401,
        headers: baseResponseHeaders(),
        body: jsonRpcError(null, -32001, 'Invalid Bearer token', 'UNAUTHORIZED'),
      };
    }

    const originHeader = normalizeOrigin(getHeader(headers, 'origin'));
    if (originHeader) {
      const allowed = parseAllowedOrigins(getAllowedOrigins());
      if (!allowed.includes(originHeader)) {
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
      return {
        status: 413,
        headers: baseResponseHeaders(),
        body: jsonRpcError(null, -32600, `Payload exceeds ${MAX_MCP_BODY_BYTES} byte limit`, 'PAYLOAD_TOO_LARGE'),
      };
    }

    if (bodyBuf.length === 0) {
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
      return {
        status: 400,
        headers: baseResponseHeaders(),
        body: jsonRpcError(null, -32700, 'Invalid JSON payload', 'PARSE_ERROR'),
      };
    }

    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      return {
        status: 400,
        headers: baseResponseHeaders(),
        body: jsonRpcError(null, -32600, 'Expected a single JSON-RPC 2.0 request object', 'INVALID_REQUEST'),
      };
    }

    const hasId = Object.prototype.hasOwnProperty.call(message, 'id');
    const id = hasId ? message.id : null;
    if (message.jsonrpc !== '2.0' || typeof message.method !== 'string' || !message.method.trim()) {
      return {
        status: 400,
        headers: baseResponseHeaders(),
        body: jsonRpcError(id, -32600, 'Request must specify jsonrpc "2.0" and string method', 'INVALID_REQUEST'),
      };
    }

    const rpcMethod = message.method.trim();
    const params = message.params === undefined ? {} : message.params;
    if (typeof params !== 'object' || params === null || Array.isArray(params)) {
      return {
        status: 200,
        headers: baseResponseHeaders(),
        body: jsonRpcError(id, -32602, 'params must be an object', 'INVALID_PARAMS'),
      };
    }

    const mirroredMethod = getHeader(headers, 'mcp-method').trim();
    if (mirroredMethod && mirroredMethod !== rpcMethod) {
      return {
        status: 200,
        headers: baseResponseHeaders(),
        body: jsonRpcError(id, -32602, 'Mcp-Method header does not match JSON-RPC method', 'INVALID_PARAMS'),
      };
    }

    const mirroredName = getHeader(headers, 'mcp-name').trim();
    if (mirroredName) {
      if (rpcMethod === 'tools/call' && typeof params.name === 'string' && mirroredName !== params.name) {
        return {
          status: 200,
          headers: baseResponseHeaders(),
          body: jsonRpcError(id, -32602, 'Mcp-Name header does not match tool name', 'INVALID_PARAMS'),
        };
      }
      if (rpcMethod === 'resources/read' && typeof params.uri === 'string' && mirroredName !== params.uri) {
        return {
          status: 200,
          headers: baseResponseHeaders(),
          body: jsonRpcError(id, -32602, 'Mcp-Name header does not match resource URI', 'INVALID_PARAMS'),
        };
      }
    }

    if (rpcMethod.startsWith('notifications/')) {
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
        return {
          status: 200,
          headers: baseResponseHeaders(),
          body: jsonRpcResult(id, {}),
        };

      case 'tools/list': {
        const snapshot = pluginManager.listPlugins();
        const dynamicTools = buildDynamicPluginTools(snapshot.plugins).map((e) => e.tool);
        return {
          status: 200,
          headers: baseResponseHeaders(),
          body: jsonRpcResult(id, {
            tools: [...coreToolSpecs(), ...dynamicTools],
          }),
        };
      }

      case 'resources/list':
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
          return {
            status: 200,
            headers: baseResponseHeaders(),
            body: jsonRpcResult(id, {
              contents: [
                {
                  uri,
                  mimeType: 'application/json',
                  text: JSON.stringify(buildServerInfo()),
                },
              ],
            }),
          };
        }
        if (uri === 'servant://plugins/registry') {
          return {
            status: 200,
            headers: baseResponseHeaders(),
            body: jsonRpcResult(id, {
              contents: [
                {
                  uri,
                  mimeType: 'application/json',
                  text: JSON.stringify(sanitizePluginList(pluginManager.listPlugins())),
                },
              ],
            }),
          };
        }
        return {
          status: 200,
          headers: baseResponseHeaders(),
          body: jsonRpcError(id, -32602, `Unknown resource URI: ${uri}`, 'RESOURCE_NOT_FOUND'),
        };
      }

      case 'tools/call': {
        const toolName = typeof params.name === 'string' ? params.name : '';
        const args = params.arguments === undefined ? {} : params.arguments;
        if (!toolName || typeof args !== 'object' || args === null || Array.isArray(args)) {
          return {
            status: 200,
            headers: baseResponseHeaders(),
            body: jsonRpcError(id, -32602, 'tools/call requires string name and object arguments', 'INVALID_PARAMS'),
          };
        }

        if (toolName === 'servant_server_info') {
          return {
            status: 200,
            headers: baseResponseHeaders(),
            body: jsonRpcResult(id, toolResultPayload(buildServerInfo())),
          };
        }
        if (toolName === 'servant_health_check') {
          return {
            status: 200,
            headers: baseResponseHeaders(),
            body: jsonRpcResult(id, toolResultPayload(buildHealthInfo())),
          };
        }
        if (toolName === 'servant_list_plugins') {
          return {
            status: 200,
            headers: baseResponseHeaders(),
            body: jsonRpcResult(id, toolResultPayload(sanitizePluginList(pluginManager.listPlugins()))),
          };
        }
        if (toolName === 'servant_invoke_plugin') {
          const pluginId = typeof args.pluginId === 'string' ? args.pluginId.trim() : '';
          const rawPath = typeof args.path === 'string' ? args.path.trim() : '';
          const invokeMethod = String(args.method || 'GET').toUpperCase();
          if (!pluginId || !rawPath.startsWith('/') || rawPath.includes('..') || !ALLOWED_INVOKE_METHODS.has(invokeMethod)) {
            return {
              status: 200,
              headers: baseResponseHeaders(),
              body: jsonRpcError(id, -32602, 'Invalid pluginId, method, or path for servant_invoke_plugin', 'INVALID_PARAMS'),
            };
          }
          try {
            const dispatched = await pluginManager.dispatch(pluginId, {
              method: invokeMethod,
              path: rawPath,
              query: normalizeQuery(args.query),
              headers: sanitizeHeaders(headers),
              body: args.body ?? null,
            });
            return {
              status: 200,
              headers: baseResponseHeaders(),
              body: jsonRpcResult(id, toolResultPayload(dispatched, (dispatched.status ?? 200) >= 400)),
            };
          } catch (err) {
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
          return {
            status: 200,
            headers: baseResponseHeaders(),
            body: jsonRpcError(id, -32602, `Invalid HTTP method: ${dispatchMethod}`, 'INVALID_PARAMS'),
          };
        }
        const targetPath = materializeRoutePath(match.routePath, args.pathParams);
        if (targetPath.includes('..')) {
          return {
            status: 200,
            headers: baseResponseHeaders(),
            body: jsonRpcError(id, -32602, 'Invalid route path parameters', 'INVALID_PARAMS'),
          };
        }

        try {
          const dispatched = await pluginManager.dispatch(match.pluginId, {
            method: dispatchMethod,
            path: targetPath,
            query: normalizeQuery(args.query),
            headers: sanitizeHeaders(headers),
            body: args.body ?? null,
          });
          return {
            status: 200,
            headers: baseResponseHeaders(),
            body: jsonRpcResult(id, toolResultPayload(dispatched, (dispatched.status ?? 200) >= 400)),
          };
        } catch (err) {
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
        return {
          status: 200,
          headers: baseResponseHeaders(),
          body: jsonRpcError(id, -32601, `Method not found: ${rpcMethod}`, 'METHOD_NOT_FOUND'),
        };
    }
  }

  return { handleRequest };
}
