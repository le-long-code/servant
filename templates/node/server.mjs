import { realpathSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  createPluginManager,
  PLUGIN_SECURITY_LIMITS,
  PluginHttpError,
} from './plugin-manager.mjs';
import { createMcpHandler, MAX_MCP_BODY_BYTES } from './mcp-server.mjs';

const MAX_UPLOAD_BODY_BYTES = PLUGIN_SECURITY_LIMITS.MAX_PLUGIN_ZIP_BYTES + 256 * 1024;
const MAX_DISPATCH_BODY_BYTES = 1024 * 1024;

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

async function readBodyBuffer(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let oversized = false;

    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        oversized = true;
        chunks.length = 0;
        return;
      }
      if (!oversized) {
        chunks.push(chunk);
      }
    });

    req.on('end', () => {
      if (oversized) {
        reject(new PluginHttpError(413, 'ARCHIVE_TOO_LARGE', `Payload exceeds ${maxBytes} byte limit`));
      } else {
        resolve(Buffer.concat(chunks));
      }
    });

    req.on('error', (err) => reject(err));
  });
}

async function parseJsonBody(req, maxBytes = 64 * 1024) {
  const buf = await readBodyBuffer(req, maxBytes);
  if (buf.length === 0) return {};
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch {
    throw new PluginHttpError(400, 'INVALID_MANIFEST', 'Request body contains invalid JSON');
  }
}

export async function createNodeApp(options = {}) {
  const pluginManager = createPluginManager(options);
  await pluginManager.init();
  const mcpHandler = createMcpHandler({
    pluginManager,
    runtime: 'node-26-lts',
    tier: 'stdlib',
    getMcpToken: options.getMcpToken,
    getAllowedOrigins: options.getAllowedOrigins,
  });

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = url.pathname;
      const method = (req.method || 'GET').toUpperCase();

      if (pathname === '/health' && (method === 'GET' || method === 'HEAD')) {
        return sendJson(res, 200, { status: 'healthy', runtime: 'node-26-lts' });
      }

      if (pathname === '/' && (method === 'GET' || method === 'HEAD')) {
        return sendJson(res, 200, {
          service: 'servant',
          runtime: 'node-26-lts',
          status: 'ok',
          timestamp: new Date().toISOString(),
        });
      }

      if (pathname === '/mcp') {
        let rawBody = Buffer.alloc(0);
        if (method === 'POST') {
          try {
            rawBody = await readBodyBuffer(req, MAX_MCP_BODY_BYTES);
          } catch (err) {
            if (err instanceof PluginHttpError && err.status === 413) {
              const payload = JSON.stringify({
                jsonrpc: '2.0',
                id: null,
                error: {
                  code: -32600,
                  message: `Payload exceeds ${MAX_MCP_BODY_BYTES} byte limit`,
                  data: { code: 'PAYLOAD_TOO_LARGE' },
                },
              });
              res.writeHead(413, {
                'Content-Type': 'application/json; charset=utf-8',
                'MCP-Protocol-Version': '2026-07-28',
                'Cache-Control': 'no-store',
                'Content-Length': Buffer.byteLength(payload),
              });
              return res.end(payload);
            }
            throw err;
          }
        }
        const mcpRes = await mcpHandler.handleRequest({
          method,
          headers: req.headers,
          rawBody,
        });
        if (mcpRes.body === null) {
          res.writeHead(mcpRes.status, mcpRes.headers);
          return res.end();
        }
        const payload = JSON.stringify(mcpRes.body);
        res.writeHead(mcpRes.status, {
          ...mcpRes.headers,
          'content-length': String(Buffer.byteLength(payload)),
        });
        return res.end(payload);
      }

      if (pathname === '/admin/plugins' || pathname.startsWith('/admin/plugins/')) {
        pluginManager.authorize(req.headers.authorization);

        if (pathname === '/admin/plugins' && method === 'GET') {
          return sendJson(res, 200, pluginManager.listPlugins());
        }

        if (pathname === '/admin/plugins/upload' && method === 'POST') {
          const rawBody = await readBodyBuffer(req, MAX_UPLOAD_BODY_BYTES);
          const result = await pluginManager.uploadPlugin(req.headers['content-type'], rawBody);
          return sendJson(res, 201, result);
        }

        const activateMatch = pathname.match(/^\/admin\/plugins\/([^/]+)\/activate$/);
        if (activateMatch && method === 'POST') {
          const pluginId = decodeURIComponent(activateMatch[1]);
          const body = await parseJsonBody(req);
          const result = await pluginManager.activatePlugin(pluginId, body?.version);
          return sendJson(res, 200, result);
        }

        const deactivateMatch = pathname.match(/^\/admin\/plugins\/([^/]+)\/deactivate$/);
        if (deactivateMatch && method === 'POST') {
          const pluginId = decodeURIComponent(deactivateMatch[1]);
          const result = await pluginManager.deactivatePlugin(pluginId);
          return sendJson(res, 200, result);
        }

        const deleteMatch = pathname.match(/^\/admin\/plugins\/([^/]+)$/);
        if (deleteMatch && method === 'DELETE') {
          const pluginId = decodeURIComponent(deleteMatch[1]);
          const result = await pluginManager.uninstallPlugin(pluginId);
          return sendJson(res, 200, result);
        }

        return sendJson(res, 404, {
          error: true,
          code: 'ROUTE_NOT_FOUND',
          message: `Unknown admin route: ${method} ${pathname}`,
        });
      }

      if (pathname.startsWith('/p/')) {
        const rest = pathname.slice('/p/'.length);
        const slashIdx = rest.indexOf('/');
        const rawPluginId = slashIdx === -1 ? rest : rest.slice(0, slashIdx);
        const pluginId = decodeURIComponent(rawPluginId);
        const subpath = slashIdx === -1 ? '/' : rest.slice(slashIdx) || '/';

        let parsedBody = null;
        if (method !== 'GET' && method !== 'HEAD') {
          const rawBody = await readBodyBuffer(req, MAX_DISPATCH_BODY_BYTES);
          if (rawBody.length > 0) {
            const ct = String(req.headers['content-type'] || '').toLowerCase();
            if (ct.includes('application/json')) {
              try {
                parsedBody = JSON.parse(rawBody.toString('utf8'));
              } catch {
                return sendJson(res, 400, {
                  error: true,
                  code: 'INVALID_MANIFEST',
                  message: 'Request body contains invalid JSON',
                });
              }
            } else {
              parsedBody = rawBody.toString('utf8');
            }
          }
        }

        const query = Object.fromEntries(url.searchParams.entries());
        const result = await pluginManager.dispatch(pluginId, {
          method,
          path: subpath,
          query,
          headers: req.headers,
          body: parsedBody,
        });

        const outHeaders = { ...(result.headers || {}) };
        if (result.body === null || result.body === undefined) {
          res.writeHead(result.status, outHeaders);
          return res.end();
        }
        if (typeof result.body === 'string' || Buffer.isBuffer(result.body) || result.body instanceof Uint8Array) {
          if (!outHeaders['content-type']) {
            outHeaders['content-type'] = 'text/plain; charset=utf-8';
          }
          const buf = typeof result.body === 'string' ? Buffer.from(result.body, 'utf8') : Buffer.from(result.body);
          outHeaders['content-length'] = String(buf.length);
          res.writeHead(result.status, outHeaders);
          return res.end(buf);
        }
        const jsonBuf = Buffer.from(JSON.stringify(result.body), 'utf8');
        if (!outHeaders['content-type']) {
          outHeaders['content-type'] = 'application/json; charset=utf-8';
        }
        outHeaders['content-length'] = String(jsonBuf.length);
        res.writeHead(result.status, outHeaders);
        return res.end(jsonBuf);
      }

      return sendJson(res, 404, {
        error: true,
        code: 'ROUTE_NOT_FOUND',
        message: 'Not found',
      });
    } catch (err) {
      if (err instanceof PluginHttpError) {
        return sendJson(res, err.status, err.toEnvelope());
      }
      if (err instanceof URIError) {
        return sendJson(res, 400, {
          error: true,
          code: 'INVALID_ARCHIVE',
          message: 'Malformed URL encoding',
        });
      }
      return sendJson(res, 500, {
        error: true,
        code: 'PLUGIN_LOAD_FAILED',
        message: 'Internal server error',
      });
    }
  });

  async function close() {
    await pluginManager.shutdown();
    await new Promise((resolve) => server.close(() => resolve()));
  }

  return { server, pluginManager, close };
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(path.resolve(process.argv[1]))).href;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  const port = Number(process.env.PORT || 3000);
  const app = await createNodeApp();
  app.server.listen(port, '0.0.0.0');

  const shutdown = async () => {
    await app.close();
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
