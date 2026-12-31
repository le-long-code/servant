import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assertValidMemberId,
  callPapiHostTool,
  DEFAULT_PAPIHOST_MCP_URL,
  endorseKbStandard,
  incrWorkspaceKv,
  MAX_DB_BATCH_STATEMENTS,
  MAX_VFS_BATCH_FILES,
  PapiHostMcpError,
  presignWorkspaceVfsDownload,
  publishKbStandard,
  readOnboardingStandards,
  requestFeature,
  resolvePapiHostConfig,
  runWorkspaceDbBatch,
  searchFeatureRequests,
  searchKb,
  sendWorkspaceWebhook,
  validatePhpPlugin,
  writeWorkspaceVfsBatch,
} from './papihost-mcp';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

test('resolvePapiHostConfig fails closed when token is unset', () => {
  assert.throws(
    () => resolvePapiHostConfig({ endpoint: DEFAULT_PAPIHOST_MCP_URL, token: '' }),
    (err: unknown) =>
      err instanceof PapiHostMcpError &&
      err.code === 'PAPIHOST_MCP_TOKEN_UNCONFIGURED' &&
      err.status === 503
  );
});

test('resolvePapiHostConfig rejects non-HTTPS and credentialed URLs', () => {
  for (const badUrl of [
    'http://applh.com/mcp',
    'https://user:pass@applh.com/mcp',
    'https://applh.com/mcp#frag',
    'javascript:alert(1)',
    'not-a-url',
  ]) {
    assert.throws(
      () => resolvePapiHostConfig({ endpoint: badUrl, token: 'test-token' }),
      (err: unknown) =>
        err instanceof PapiHostMcpError && err.code === 'PAPIHOST_MCP_INVALID_URL'
    );
  }

  const allowed = resolvePapiHostConfig({
    endpoint: 'http://127.0.0.1:8080/mcp',
    token: 'test-token',
    allowInsecureHttp: true,
  });
  assert.equal(allowed.endpoint, 'http://127.0.0.1:8080/mcp');
});

test('assertValidMemberId enforces safe lowercase identifier bounds', () => {
  assert.equal(assertValidMemberId('servant'), 'servant');
  assert.equal(assertValidMemberId('servant-ci_01'), 'servant-ci_01');
  for (const bad of ['a', 'Servant', '-bad', 'has spaces', '../etc']) {
    assert.throws(
      () => assertValidMemberId(bad),
      (err: unknown) =>
        err instanceof PapiHostMcpError && err.code === 'PAPIHOST_MCP_INVALID_MEMBER_ID'
    );
  }
});

test('callPapiHostTool sends Bearer JSON-RPC 2.0 request and parses structuredContent', async () => {
  const seen: Array<{ url: string; init?: RequestInit }> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    seen.push({ url: String(input), init });
    return jsonResponse({
      jsonrpc: '2.0',
      id: 1,
      result: {
        structuredContent: { total: 11, standards: [] },
        isError: false,
      },
    });
  };

  const data = await searchKb(
    { query: 'mcp', include_community: true },
    { token: 'secret-value-123', fetchImpl }
  );

  assert.deepEqual(data, { total: 11, standards: [] });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, DEFAULT_PAPIHOST_MCP_URL);
  assert.equal(seen[0].init?.method, 'POST');
  const headers = seen[0].init?.headers as Record<string, string>;
  assert.equal(headers.Authorization, 'Bearer secret-value-123');
  assert.equal(headers.Accept, 'application/json, text/event-stream');
  const body = JSON.parse(String(seen[0].init?.body)) as {
    jsonrpc: string;
    method: string;
    params: { name: string; arguments: Record<string, unknown> };
  };
  assert.equal(body.jsonrpc, '2.0');
  assert.equal(body.method, 'tools/call');
  assert.equal(body.params.name, 'papihost_kb_search');
  assert.equal(body.params.arguments.query, 'mcp');
});

test('errors redact bearer tokens from HTTP, JSON-RPC, and tool error messages', async () => {
  const secret = 'ph_mcp_super_secret_test_value';

  await assert.rejects(
    () =>
      callPapiHostTool(
        'papihost_server_status',
        {},
        {
          token: secret,
          fetchImpl: async () => new Response(`Rejected token ${secret}`, { status: 401 }),
        }
      ),
    (err: unknown) => {
      assert.ok(err instanceof PapiHostMcpError);
      assert.equal(err.code, 'PAPIHOST_MCP_HTTP_ERROR');
      assert.equal(err.status, 401);
      assert.ok(!err.message.includes(secret));
      assert.ok(err.message.includes('[REDACTED]'));
      return true;
    }
  );

  await assert.rejects(
    () =>
      callPapiHostTool(
        'papihost_server_status',
        {},
        {
          token: secret,
          fetchImpl: async () =>
            jsonResponse({ jsonrpc: '2.0', id: 1, error: { code: -32001, message: `Bad ${secret}` } }),
        }
      ),
    (err: unknown) => {
      assert.ok(err instanceof PapiHostMcpError);
      assert.equal(err.code, 'PAPIHOST_MCP_RPC_ERROR');
      assert.equal(err.jsonRpcCode, -32001);
      assert.ok(!err.message.includes(secret));
      return true;
    }
  );

  await assert.rejects(
    () =>
      callPapiHostTool(
        'papihost_kb_get',
        { slug: 'missing' },
        {
          token: secret,
          fetchImpl: async () =>
            jsonResponse({
              jsonrpc: '2.0',
              id: 1,
              result: { isError: true, content: [{ type: 'text', text: `Failed with ${secret}` }] },
            }),
        }
      ),
    (err: unknown) => {
      assert.ok(err instanceof PapiHostMcpError);
      assert.equal(err.code, 'PAPIHOST_MCP_TOOL_ERROR');
      assert.ok(!err.message.includes(secret));
      return true;
    }
  );
});

test('readOnboardingStandards parses JSON resource content', async () => {
  const data = await readOnboardingStandards({
    token: 'tok',
    fetchImpl: async () =>
      jsonResponse({
        jsonrpc: '2.0',
        id: 1,
        result: {
          contents: [
            {
              uri: 'papihost://standards/onboarding',
              mimeType: 'application/json',
              text: JSON.stringify({ count: 1, standards: [{ slug: 'sqlite-rule' }] }),
            },
          ],
        },
      }),
  });
  assert.deepEqual(data, { count: 1, standards: [{ slug: 'sqlite-rule' }] });
});

test('publish, endorse, and feature request helpers default to SERVANT and dry_run=true', async () => {
  const captured: Array<{ name: string; args: Record<string, unknown> }> = [];
  const fetchImpl: typeof fetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body)) as {
      params: { name: string; arguments: Record<string, unknown> };
    };
    captured.push({ name: body.params.name, args: body.params.arguments });
    return jsonResponse({ jsonrpc: '2.0', id: 1, result: { structuredContent: { ok: true } } });
  };

  await publishKbStandard(
    { title: 'Test Standard', summary: 'Summary text here.', content_markdown: 'Body' },
    { token: 'tok', fetchImpl }
  );
  await endorseKbStandard({ slug: 'sqlite-rule' }, { token: 'tok', fetchImpl });
  await requestFeature(
    { title: 'Draft flag', problem_statement: 'Need explicit draft mode.' },
    { token: 'tok', fetchImpl }
  );

  assert.equal(captured[0].name, 'papihost_kb_publish');
  assert.equal(captured[0].args.author_project, 'SERVANT');
  assert.equal(captured[0].args.dry_run, true);

  assert.equal(captured[1].name, 'papihost_kb_endorse');
  assert.equal(captured[1].args.project_name, 'SERVANT');
  assert.equal(captured[1].args.kind, 'adopted');

  assert.equal(captured[2].name, 'papihost_features_request');
  assert.equal(captured[2].args.use_case_project, 'SERVANT');
  assert.equal(captured[2].args.dry_run, true);
});

test('workspace batch helpers enforce server-side batch size bounds', async () => {
  const fetchImpl: typeof fetch = async () =>
    jsonResponse({ jsonrpc: '2.0', id: 1, result: { structuredContent: { ok: true } } });

  await assert.rejects(
    () =>
      writeWorkspaceVfsBatch(
        {
          member_id: 'servant',
          files: Array.from({ length: MAX_VFS_BATCH_FILES + 1 }, (_, i) => ({
            path: `f${i}.txt`,
            content: 'x',
          })),
        },
        { token: 'tok', fetchImpl }
      ),
    (err: unknown) =>
      err instanceof PapiHostMcpError && err.code === 'PAPIHOST_MCP_INVALID_BATCH_SIZE'
  );

  await assert.rejects(
    () =>
      runWorkspaceDbBatch(
        {
          member_id: 'servant',
          db_name: 'benchmarks.sqlite',
          statements: Array.from({ length: MAX_DB_BATCH_STATEMENTS + 1 }, () => ({
            sql: 'SELECT 1',
          })),
        },
        { token: 'tok', fetchImpl }
      ),
    (err: unknown) =>
      err instanceof PapiHostMcpError && err.code === 'PAPIHOST_MCP_INVALID_BATCH_SIZE'
  );
});

test('aligned helpers emit exact papihost-php-mcp v1.5.0 parameter names', async () => {
  const captured: Array<{ name: string; args: Record<string, unknown> }> = [];
  const fetchImpl: typeof fetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body)) as {
      params: { name: string; arguments: Record<string, unknown> };
    };
    captured.push({ name: body.params.name, args: body.params.arguments });
    return jsonResponse({ jsonrpc: '2.0', id: 1, result: { structuredContent: { ok: true } } });
  };

  await validatePhpPlugin(
    { manifest: { schema_version: '1.0', slug: 'demo', name: 'Demo' }, php_code: '<?php return [];' },
    { token: 'tok', fetchImpl }
  );
  await presignWorkspaceVfsDownload(
    { member_id: 'servant', path: 'report.json', expires_in_seconds: 300 },
    { token: 'tok', fetchImpl }
  );
  await writeWorkspaceVfsBatch(
    {
      member_id: 'servant',
      files: [{ path: 'a.txt', content: 'hi', encoding: 'utf-8', overwrite: false }],
      ttl_seconds: 600,
    },
    { token: 'tok', fetchImpl }
  );
  await searchFeatureRequests(
    { status: 'open', priority: 'high', compact: true, sort_by: 'updated_at' },
    { token: 'tok', fetchImpl }
  );
  await incrWorkspaceKv(
    { member_id: 'servant', key: 'hits', delta: 1, ttl_seconds: 60, ttl_mode: 'sliding', dry_run: true },
    { token: 'tok', fetchImpl }
  );
  await sendWorkspaceWebhook(
    {
      member_id: 'servant',
      url: 'https://example.com/hook',
      method: 'PATCH',
      headers: { 'X-Trace': '1' },
      payload: { ok: true },
    },
    { token: 'tok', fetchImpl }
  );

  assert.equal(captured[0].args.php_code, '<?php return [];');
  assert.equal('code' in captured[0].args, false);

  assert.equal(captured[1].args.expires_in_seconds, 300);
  assert.equal('ttl_seconds' in captured[1].args, false);

  assert.equal((captured[2].args.files as Array<Record<string, unknown>>)[0].encoding, 'utf-8');
  assert.equal(captured[2].args.ttl_seconds, 600);

  assert.equal(captured[3].args.status, 'open');
  assert.equal(captured[3].args.compact, true);

  assert.equal(captured[4].args.ttl_mode, 'sliding');
  assert.equal(captured[4].args.dry_run, true);

  assert.equal(captured[5].args.method, 'PATCH');
  assert.deepEqual(captured[5].args.headers, { 'X-Trace': '1' });
});
