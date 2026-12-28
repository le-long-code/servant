import { realpathSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import Fastify from 'fastify';
import {
  createPluginManager,
  PLUGIN_SECURITY_LIMITS,
  PluginHttpError,
} from './plugin-manager.mjs';
import { createMcpHandler, MAX_MCP_BODY_BYTES } from './mcp-server.mjs';

const MAX_UPLOAD_BODY_BYTES = PLUGIN_SECURITY_LIMITS.MAX_PLUGIN_ZIP_BYTES + 256 * 1024;

export async function createFastifyApp(options = {}) {
  const pluginManager = createPluginManager(options);
  await pluginManager.init();
  const mcpHandler = createMcpHandler({
    pluginManager,
    runtime: 'node-26-fastify',
    tier: 'production',
    getMcpToken: options.getMcpToken,
    getAllowedOrigins: options.getAllowedOrigins,
  });

  const app = Fastify({
    logger: false,
    bodyLimit: MAX_UPLOAD_BODY_BYTES,
  });

  app.addContentTypeParser(
    ['application/zip', 'application/octet-stream'],
    { parseAs: 'buffer' },
    (req, payload, done) => done(null, payload)
  );

  app.addContentTypeParser(
    'multipart/form-data',
    { parseAs: 'buffer' },
    (req, payload, done) => done(null, payload)
  );

  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    if (!body || body.trim() === '') {
      done(null, {});
      return;
    }
    try {
      done(null, JSON.parse(body));
    } catch (err) {
      done(new PluginHttpError(400, 'INVALID_MANIFEST', 'Request body contains invalid JSON'));
    }
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof PluginHttpError) {
      return reply.code(err.status).send(err.toEnvelope());
    }
    if (err?.statusCode === 413 || err?.code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
      return reply.code(413).send({
        error: true,
        code: 'ARCHIVE_TOO_LARGE',
        message: 'Upload exceeds maximum allowed size',
      });
    }
    return reply.code(err?.statusCode || 500).send({
      error: true,
      code: 'PLUGIN_LOAD_FAILED',
      message: err?.message || 'Internal server error',
    });
  });

  app.setNotFoundHandler((req, reply) => {
    return reply.code(404).send({
      error: true,
      code: 'ROUTE_NOT_FOUND',
      message: `Route not found: ${req.method} ${req.url}`,
    });
  });

  app.get('/health', async () => ({
    status: 'healthy',
    runtime: 'node-26-fastify',
  }));

  app.get('/', async () => ({
    service: 'servant',
    runtime: 'node-26-fastify',
    status: 'ok',
    timestamp: new Date().toISOString(),
  }));

  await app.register(async function mcpScope(scope) {
    scope.removeContentTypeParser('application/json');
    scope.addContentTypeParser('application/json', { parseAs: 'buffer', bodyLimit: MAX_MCP_BODY_BYTES }, (req, body, done) => {
      done(null, body);
    });
    scope.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: MAX_MCP_BODY_BYTES }, (req, body, done) => {
      done(null, body);
    });
    scope.setErrorHandler((err, req, reply) => {
      if (err?.statusCode === 413 || err?.code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
        return reply
          .code(413)
          .header('mcp-protocol-version', '2026-07-28')
          .header('cache-control', 'no-store')
          .send({
            jsonrpc: '2.0',
            id: null,
            error: {
              code: -32600,
              message: `Payload exceeds ${MAX_MCP_BODY_BYTES} byte limit`,
              data: { code: 'PAYLOAD_TOO_LARGE' },
            },
          });
      }
      return reply
        .code(err?.statusCode || 500)
        .header('mcp-protocol-version', '2026-07-28')
        .header('cache-control', 'no-store')
        .send({
          jsonrpc: '2.0',
          id: null,
          error: {
            code: -32603,
            message: err?.message || 'Internal server error',
          },
        });
    });

    scope.all('/mcp', { bodyLimit: MAX_MCP_BODY_BYTES }, async (req, reply) => {
      const rawBody = Buffer.isBuffer(req.body)
        ? req.body
        : typeof req.body === 'string'
          ? Buffer.from(req.body, 'utf8')
          : Buffer.alloc(0);
      const mcpRes = await mcpHandler.handleRequest({
        method: req.method,
        headers: req.headers,
        rawBody,
      });
      reply.code(mcpRes.status);
      for (const [k, v] of Object.entries(mcpRes.headers)) {
        reply.header(k, v);
      }
      if (mcpRes.body === null) {
        return reply.send();
      }
      return reply.send(mcpRes.body);
    });
  });

  await app.register(async function adminPluginScope(admin) {
    admin.addHook('onRequest', async (req) => {
      pluginManager.authorize(req.headers.authorization);
    });

    admin.get('/admin/plugins', async () => pluginManager.listPlugins());

    admin.post('/admin/plugins/upload', async (req, reply) => {
      const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      const result = await pluginManager.uploadPlugin(req.headers['content-type'], rawBody);
      return reply.code(201).send(result);
    });

    admin.post('/admin/plugins/:id/activate', async (req) => {
      const version = req.body && typeof req.body === 'object' ? req.body.version : undefined;
      return pluginManager.activatePlugin(req.params.id, version);
    });

    admin.post('/admin/plugins/:id/deactivate', async (req) => {
      return pluginManager.deactivatePlugin(req.params.id);
    });

    admin.delete('/admin/plugins/:id', async (req) => {
      return pluginManager.uninstallPlugin(req.params.id);
    });
  });

  const dispatchHandler = async (req, reply) => {
    const pluginId = req.params.pluginId;
    const wildcard = req.params['*'] || '';
    const subpath = wildcard ? `/${wildcard}` : '/';
    const result = await pluginManager.dispatch(pluginId, {
      method: req.method,
      path: subpath,
      query: req.query ?? {},
      headers: req.headers,
      body: req.body ?? null,
    });
    reply.code(result.status);
    for (const [k, v] of Object.entries(result.headers || {})) {
      reply.header(k, v);
    }
    if (result.body === null || result.body === undefined) {
      return reply.send();
    }
    return reply.send(result.body);
  };

  app.all('/p/:pluginId', dispatchHandler);
  app.all('/p/:pluginId/*', dispatchHandler);

  app.addHook('onClose', async () => {
    await pluginManager.shutdown();
  });

  return { app, pluginManager };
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
  const { app } = await createFastifyApp();
  await app.listen({ port, host: '0.0.0.0' });

  const shutdown = async () => {
    await app.close();
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
