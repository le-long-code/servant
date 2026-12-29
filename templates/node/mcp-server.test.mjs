import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { zipSync, strToU8 } from 'fflate';
import { createNodeApp } from './server.mjs';
import { MCP_PROTOCOL_REVISION } from './mcp-server.mjs';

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

test('node /mcp enforces fail-closed MCP_TOKEN, Origin guard, methods, and auto-exposed plugin tools', async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'servant-node-mcp-'));
  let mcpToken = '';
  let allowedOrigins = 'https://studio.example';
  const adminToken = 'admin-secret-token';

  const app = await createNodeApp({
    dataDir,
    getAdminToken: () => adminToken,
    getMcpToken: () => mcpToken,
    getAllowedOrigins: () => allowedOrigins,
  });

  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const { port } = app.server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Fail-closed 503 when MCP_TOKEN unset
    const unsetRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    assert.equal(unsetRes.status, 503);
    const unsetBody = await unsetRes.json();
    assert.equal(unsetBody.error.data.code, 'MCP_TOKEN_UNCONFIGURED');

    // 2. Method not allowed on GET /mcp
    const getRes = await fetch(`${baseUrl}/mcp`, { method: 'GET' });
    assert.equal(getRes.status, 405);
    assert.equal(getRes.headers.get('allow'), 'POST');

    mcpToken = 'mcp-separate-secret';

    // 3. Rejects ADMIN_TOKEN reused on /mcp (401)
    const reusedRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }),
    });
    assert.equal(reusedRes.status, 401);

    // 4. Rejects disallowed browser Origin (403)
    const badOriginRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${mcpToken}`,
        origin: 'https://evil.example',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping' }),
    });
    assert.equal(badOriginRes.status, 403);

    // 5. Allows matching Origin & returns initialize payload + protocol header
    const initRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${mcpToken}`,
        origin: 'https://studio.example',
        'mcp-method': 'initialize',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 'init-1', method: 'initialize', params: {} }),
    });
    assert.equal(initRes.status, 200);
    assert.equal(initRes.headers.get('mcp-protocol-version'), MCP_PROTOCOL_REVISION);
    const initBody = await initRes.json();
    assert.equal(initBody.result.protocolVersion, MCP_PROTOCOL_REVISION);

    // 6. Rejects batch arrays & mismatched Mcp-Method header
    const batchRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${mcpToken}` },
      body: JSON.stringify([{ jsonrpc: '2.0', id: 1, method: 'ping' }]),
    });
    assert.equal(batchRes.status, 400);

    const mismatchRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${mcpToken}`,
        'mcp-method': 'tools/list',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 'mm', method: 'ping' }),
    });
    assert.equal((await mismatchRes.json()).error.code, -32602);

    // 7. Notification returns 202 empty body
    const notifRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${mcpToken}` },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    });
    assert.equal(notifRes.status, 202);

    // 8. Core tools (7), annotations & resources (3)
    const toolsRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${mcpToken}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 't1', method: 'tools/list' }),
    });
    const toolsBody = await toolsRes.json();
    assert.deepEqual(
      toolsBody.result.tools.map((t) => t.name),
      [
        'servant_whoami',
        'servant_server_info',
        'servant_health_check',
        'servant_list_plugins',
        'servant_invoke_plugin',
        'servant_plugin_validate',
        'servant_tail_logs',
      ]
    );
    const whoamiTool = toolsBody.result.tools.find((t) => t.name === 'servant_whoami');
    assert.equal(whoamiTool.annotations.readOnlyHint, true);
    const invokeTool = toolsBody.result.tools.find((t) => t.name === 'servant_invoke_plugin');
    assert.equal(invokeTool.annotations.readOnlyHint, false);

    const resList = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${mcpToken}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 'rl1', method: 'resources/list' }),
    });
    const resListBody = await resList.json();
    assert.deepEqual(
      resListBody.result.resources.map((r) => r.uri),
      ['servant://server/info', 'servant://plugins/registry', 'servant://server/metrics']
    );

    const resRead = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${mcpToken}`,
        'mcp-name': 'servant://server/info',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'r1',
        method: 'resources/read',
        params: { uri: 'servant://server/info' },
      }),
    });
    const resReadBody = await resRead.json();
    const info = JSON.parse(resReadBody.result.contents[0].text);
    assert.equal(info.runtime, 'node-26-lts');
    assert.equal(info.mcpVersion, '2.5.0');
    assert.equal(info.protocolVersion, MCP_PROTOCOL_REVISION);

    const metricsRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${mcpToken}` },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'rm1',
        method: 'resources/read',
        params: { uri: 'servant://server/metrics' },
      }),
    });
    const metrics = JSON.parse((await metricsRes.json()).result.contents[0].text);
    assert.equal(metrics.mcpVersion, '2.5.0');
    assert.ok(metrics.totalMcpRequests >= 1);
    assert.ok(metrics.rssBytes > 0);

    // 9. Admin mutation denied via MCP
    const adminRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${mcpToken}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 'a1', method: 'admin/plugins/upload' }),
    });
    assert.equal((await adminRes.json()).error.code, -32601);

    // 10. Auto-exposed plugin tool lifecycle + credential header stripping
    const pluginZip = buildZipPlugin(
      'echo-tool',
      '1.0.0',
      [{ method: 'POST', path: '/echo' }],
      `export default async function handle(req) {
        return {
          status: 200,
          body: {
            ok: true,
            echo: req.body,
            hasAuth: 'authorization' in (req.headers || {}),
            hasCookie: 'cookie' in (req.headers || {}),
          },
        };
      }`
    );
    await app.pluginManager.uploadPlugin('application/zip', pluginZip);
    await app.pluginManager.activatePlugin('echo-tool', '1.0.0');

    const dynamicListRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${mcpToken}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 't2', method: 'tools/list' }),
    });
    const dynamicTools = (await dynamicListRes.json()).result.tools.map((t) => t.name);
    assert.ok(dynamicTools.includes('plugin_echo_tool_echo'));

    const callRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${mcpToken}`,
        cookie: 'session=secret',
        'mcp-name': 'plugin_echo_tool_echo',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'c1',
        method: 'tools/call',
        params: {
          name: 'plugin_echo_tool_echo',
          arguments: { body: { hello: 'mcp' } },
        },
      }),
    });
    const callBody = await callRes.json();
    assert.equal(callBody.result.isError, false);
    assert.deepEqual(callBody.result.structuredContent.body, {
      ok: true,
      echo: { hello: 'mcp' },
      hasAuth: false,
      hasCookie: false,
    });

    await app.pluginManager.deactivatePlugin('echo-tool');
    const afterDeactRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${mcpToken}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 't3', method: 'tools/list' }),
    });
    const afterDeactTools = (await afterDeactRes.json()).result.tools.map((t) => t.name);
    assert.ok(!afterDeactTools.includes('plugin_echo_tool_echo'));
  } finally {
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});
