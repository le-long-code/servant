import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { zipSync, strToU8 } from 'fflate';
import { createPluginManager } from './plugin-manager.mjs';
import { createMcpHandler, MCP_PROTOCOL_REVISION, MAX_MCP_BODY_BYTES } from './mcp-server.mjs';

function buildZipPlugin(id, version, routes, code) {
  const entryBytes = strToU8(code);
  const checksumSha256 = createHash('sha256').update(entryBytes).digest('hex');
  const manifest = {
    id,
    name: `Plugin ${id}`,
    version,
    runtime: 'node-26',
    entry: 'index.mjs',
    routes,
    permissions: [],
    checksumSha256,
  };
  return Buffer.from(
    zipSync({
      'manifest.json': strToU8(JSON.stringify(manifest)),
      'index.mjs': entryBytes,
    })
  );
}

test('node-fastify mcp handler enforces auth, origin, size caps, and plugin tool dispatch', async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'servant-fastify-mcp-'));
  const pluginManager = createPluginManager({
    dataDir,
    getAdminToken: () => 'admin-secret',
  });
  await pluginManager.init();

  let mcpToken = '';
  const mcp = createMcpHandler({
    pluginManager,
    runtime: 'node-26-fastify',
    tier: 'production',
    getMcpToken: () => mcpToken,
    getAllowedOrigins: () => 'https://studio.example',
  });

  try {
    const unset = await mcp.handleRequest({
      method: 'POST',
      headers: {},
      rawBody: Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })),
    });
    assert.equal(unset.status, 503);

    mcpToken = 'fastify-mcp-token';

    const wrongMethod = await mcp.handleRequest({ method: 'DELETE', headers: {}, rawBody: Buffer.alloc(0) });
    assert.equal(wrongMethod.status, 405);

    const oversized = await mcp.handleRequest({
      method: 'POST',
      headers: { authorization: `Bearer ${mcpToken}` },
      rawBody: Buffer.alloc(MAX_MCP_BODY_BYTES + 1, 65),
    });
    assert.equal(oversized.status, 413);

    const badOrigin = await mcp.handleRequest({
      method: 'POST',
      headers: { authorization: `Bearer ${mcpToken}`, origin: 'https://blocked.example' },
      rawBody: Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' })),
    });
    assert.equal(badOrigin.status, 403);

    const init = await mcp.handleRequest({
      method: 'POST',
      headers: { authorization: `Bearer ${mcpToken}`, origin: 'https://studio.example' },
      rawBody: Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 'init', method: 'initialize' })),
    });
    assert.equal(init.status, 200);
    assert.equal(init.body.result.protocolVersion, MCP_PROTOCOL_REVISION);
    assert.equal(init.body.result.serverInfo.name, 'servant-node-26-fastify');

    const pluginZip = buildZipPlugin(
      'calc-svc',
      '1.0.0',
      [{ method: 'GET', path: '/items/:id' }],
      `export default async function handle(req) {
        return { status: 200, body: { path: req.path, hasAdmin: 'x-admin-token' in (req.headers || {}) } };
      }`
    );
    await pluginManager.uploadPlugin('application/zip', pluginZip);
    await pluginManager.activatePlugin('calc-svc', '1.0.0');

    const call = await mcp.handleRequest({
      method: 'POST',
      headers: { authorization: `Bearer ${mcpToken}`, 'x-admin-token': 'leak-check' },
      rawBody: Buffer.from(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 'p1',
          method: 'tools/call',
          params: {
            name: 'plugin_calc_svc_items_id',
            arguments: { pathParams: { id: '42' } },
          },
        })
      ),
    });
    assert.equal(call.status, 200);
    assert.equal(call.body.result.isError, false);
    assert.deepEqual(call.body.result.structuredContent.body, {
      path: '/items/42',
      hasAdmin: false,
    });
  } finally {
    await pluginManager.shutdown();
    await rm(dataDir, { recursive: true, force: true });
  }
});
