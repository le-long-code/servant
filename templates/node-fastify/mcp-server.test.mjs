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

    // V2.5: dry_run preview does not invoke plugin
    const dryRun = await mcp.handleRequest({
      method: 'POST',
      headers: { authorization: `Bearer ${mcpToken}` },
      rawBody: Buffer.from(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 'dr1',
          method: 'tools/call',
          params: {
            name: 'plugin_calc_svc_items_id',
            arguments: { pathParams: { id: '99' }, dry_run: true },
          },
        })
      ),
    });
    assert.equal(dryRun.status, 200);
    assert.equal(dryRun.body.result.structuredContent.dryRun, true);
    assert.equal(dryRun.body.result.structuredContent.wouldInvoke.path, '/items/99');

    // V2.5: plugin_validate checks manifest without disk writes
    const valResp = await mcp.handleRequest({
      method: 'POST',
      headers: { authorization: `Bearer ${mcpToken}` },
      rawBody: Buffer.from(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 'pv1',
          method: 'tools/call',
          params: {
            name: 'servant_plugin_validate',
            arguments: {
              manifest: {
                id: 'demo-check',
                name: 'Demo Check',
                version: '1.0.0',
                runtime: 'node-26',
                entry: 'index.mjs',
                routes: [{ method: 'GET', path: '/status', readOnly: true }],
                checksumSha256: 'a'.repeat(64),
              },
            },
          },
        })
      ),
    });
    assert.equal(valResp.body.result.structuredContent.valid, true);
    assert.equal(valResp.body.result.structuredContent.matchesHostRuntime, true);
    assert.equal(valResp.body.result.structuredContent.derivedTools[0].name, 'plugin_demo_check_status');

    // V2.5: tail_logs returns sanitized ring buffer without tokens
    const logsResp = await mcp.handleRequest({
      method: 'POST',
      headers: { authorization: `Bearer ${mcpToken}` },
      rawBody: Buffer.from(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 'tl1',
          method: 'tools/call',
          params: { name: 'servant_tail_logs', arguments: { limit: 10 } },
        })
      ),
    });
    const logsText = JSON.stringify(logsResp.body.result.structuredContent);
    assert.ok(logsResp.body.result.structuredContent.entries.length > 0);
    assert.ok(!logsText.includes(mcpToken));
    assert.ok(!logsText.includes('leak-check'));
  } finally {
    await pluginManager.shutdown();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('node-fastify mcp handler supports MCP_TOKEN_PREVIOUS rotation and MCP_READONLY_TOKEN scoping', async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'servant-fastify-mcp-rot-'));
  const pluginManager = createPluginManager({ dataDir, getAdminToken: () => 'admin-secret' });
  await pluginManager.init();
  const mcp = createMcpHandler({
    pluginManager,
    runtime: 'node-26-fastify',
    tier: 'production',
    getMcpToken: () => 'current-token',
    getMcpTokenPrevious: () => 'prev-token',
    getMcpReadonlyToken: () => 'ro-token',
    getAllowedOrigins: () => '',
  });
  try {
    const prevWho = await mcp.handleRequest({
      method: 'POST',
      headers: { authorization: 'Bearer prev-token' },
      rawBody: Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'servant_whoami', arguments: {} } })),
    });
    assert.equal(prevWho.body.result.structuredContent.rotationSlot, 'previous');
    assert.equal(prevWho.body.result.structuredContent.readOnly, false);

    const roWho = await mcp.handleRequest({
      method: 'POST',
      headers: { authorization: 'Bearer ro-token' },
      rawBody: Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'servant_whoami', arguments: {} } })),
    });
    assert.equal(roWho.body.result.structuredContent.role, 'readonly');
    assert.equal(roWho.body.result.structuredContent.readOnly, true);

    const roDenied = await mcp.handleRequest({
      method: 'POST',
      headers: { authorization: 'Bearer ro-token' },
      rawBody: Buffer.from(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'servant_invoke_plugin', arguments: { pluginId: 'x', method: 'POST', path: '/write' } },
        })
      ),
    });
    assert.equal(roDenied.body.error.code, -32004);
    assert.equal(roDenied.body.error.data.code, 'READ_ONLY_TOKEN');
  } finally {
    await pluginManager.shutdown();
    await rm(dataDir, { recursive: true, force: true });
  }
});
