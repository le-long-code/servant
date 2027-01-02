import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createMcpHandler } from '../../node/mcp-server.mjs';
import { validateManifest } from '../../node/plugin-manager.mjs';
import { handlePgRequest, redactSecrets } from './pg-core.mjs';

function makeMockPools() {
  const calls = [];
  const mk = (roleName) => ({
    async query(sql, params = []) {
      calls.push({ role: roleName, sql, params });
      if (sql.includes('version()')) {
        return { rows: [{ version: 'PostgreSQL 17.0', database: 'servant', active_user: roleName, active_connections: 3 }], rowCount: 1 };
      }
      if (sql.includes('pg_database')) {
        return { rows: [{ name: 'servant', owner: 'postgres', size_bytes: 1024 }], rowCount: 1 };
      }
      if (sql.includes('pg_roles')) {
        return { rows: [{ name: 'servant_ro', is_superuser: false, can_login: true }], rowCount: 1 };
      }
      if (sql.includes('INSERT INTO bench.items')) {
        return { rows: [{ id: 101, slug: params[0] || 'item-1', counter: 1 }], rowCount: 1 };
      }
      if (sql.includes('UPDATE bench.items')) {
        return { rows: [{ id: params[0], counter: 2 }], rowCount: 1 };
      }
      if (sql.includes('SELECT id, slug, title, payload')) {
        return { rows: [{ id: params[0], slug: 'item-1', title: 'Benchmark Item 1', counter: 1 }], rowCount: 1 };
      }
      return { rows: [], rowCount: 1 };
    },
  });
  return {
    calls,
    pools: { readonly: mk('servant_ro'), operator: mk('servant_rw'), 'pg-admin': mk('servant_admin') },
  };
}

test('pg-manager manifest passes upgraded Node validateManifest', () => {
  const manifest = JSON.parse(fs.readFileSync(path.resolve('templates/plugins/pg-manager-node/manifest.json'), 'utf8'));
  const res = validateManifest(manifest);
  assert.equal(res.ok, true, JSON.stringify(res.errors));
  assert.ok(manifest.permissions.includes('db:postgres'));
});

test('pg-core enforces 3-tier roles, protected objects, quoting, confirm, and secret redaction', async () => {
  const { pools, calls } = makeMockPools();

  // readonly status works
  const okStatus = await handlePgRequest({ method: 'GET', path: '/status', headers: { 'x-servant-mcp-role': 'readonly' } }, pools);
  assert.equal(okStatus.status, 200);
  assert.equal(okStatus.body.active_user, 'servant_ro');

  // operator blocked from pg-admin routes
  const opCreateDb = await handlePgRequest(
    { method: 'POST', path: '/dbs', headers: { 'x-servant-mcp-role': 'operator' }, body: { name: 'appdb' } },
    pools
  );
  assert.equal(opCreateDb.status, 403);
  assert.equal(opCreateDb.body.code, 'INSUFFICIENT_ROLE');

  // protected DB rejected even for pg-admin
  const dropSys = await handlePgRequest(
    { method: 'DELETE', path: '/dbs/postgres', headers: { 'x-servant-mcp-role': 'pg-admin', 'x-servant-confirm': 'postgres' } },
    pools
  );
  assert.equal(dropSys.status, 403);
  assert.equal(dropSys.body.code, 'PROTECTED_DATABASE');

  // confirm mismatch rejected
  const badConfirm = await handlePgRequest(
    { method: 'DELETE', path: '/dbs/appdb', headers: { 'x-servant-mcp-role': 'pg-admin', 'x-servant-confirm': 'wrong' } },
    pools
  );
  assert.equal(badConfirm.status, 400);
  assert.equal(badConfirm.body.code, 'CONFIRMATION_MISMATCH');

  // valid drop DB succeeds
  const okDrop = await handlePgRequest(
    { method: 'DELETE', path: '/dbs/appdb', headers: { 'x-servant-mcp-role': 'pg-admin', 'x-servant-confirm': 'appdb' } },
    pools
  );
  assert.equal(okDrop.status, 200);
  assert.equal(okDrop.body.dropped, true);

  // SQL injection in table name rejected
  const badTable = await handlePgRequest(
    { method: 'GET', path: '/rows/users;DROP TABLE x', headers: { 'x-servant-mcp-role': 'readonly' } },
    pools
  );
  assert.equal(badTable.status, 400);
  assert.equal(badTable.body.code, 'INVALID_IDENTIFIER');

  // password never echoed on user create
  const mkUser = await handlePgRequest(
    { method: 'POST', path: '/users', headers: { 'x-servant-mcp-role': 'pg-admin' }, body: { name: 'analytics_ro', password: 'super-long-test-password-99' } },
    pools
  );
  assert.equal(mkUser.status, 201);
  assert.equal(JSON.stringify(mkUser.body).includes('super-long-test-password-99'), false);

  // protected role drop rejected
  const dropProtRole = await handlePgRequest(
    { method: 'DELETE', path: '/users/servant_rw', headers: { 'x-servant-mcp-role': 'pg-admin', 'x-servant-confirm': 'servant_rw' } },
    pools
  );
  assert.equal(dropProtRole.status, 403);
  assert.equal(dropProtRole.body.code, 'PROTECTED_ROLE');

  // SQL escape hatch requires EXECUTE confirm and wraps in statement_timeout
  const badSql = await handlePgRequest(
    { method: 'POST', path: '/sql', headers: { 'x-servant-mcp-role': 'pg-admin', 'x-servant-confirm': 'yes' }, body: { sql: 'SELECT 1' } },
    pools
  );
  assert.equal(badSql.status, 400);
  const okSql = await handlePgRequest(
    { method: 'POST', path: '/sql', headers: { 'x-servant-mcp-role': 'pg-admin', 'x-servant-confirm': 'EXECUTE' }, body: { sql: 'SELECT 1' } },
    pools
  );
  assert.equal(okSql.status, 200);
  assert.ok(calls.some((c) => c.sql.includes('statement_timeout = 2000')));

  // benchmark point-read & tx
  const pr = await handlePgRequest({ method: 'GET', path: '/bench/point-read/1', headers: { 'x-servant-mcp-role': 'readonly' } }, pools);
  assert.equal(pr.status, 200);
  const tx = await handlePgRequest({ method: 'POST', path: '/bench/tx', headers: { 'x-servant-mcp-role': 'operator' }, body: { itemId: 1 } }, pools);
  assert.equal(tx.status, 200);
  assert.equal(tx.body.txOk, true);

  // DSN redaction
  assert.equal(redactSecrets('failed connecting to postgres://alice:secret@db:5432/app'), 'failed connecting to postgres://[REDACTED]');
});

test('Node MCP server enforces 3-tier PG_ADMIN_TOKEN and requiresConfirm guards', async () => {
  const { pools } = makeMockPools();
  const manifest = JSON.parse(fs.readFileSync(path.resolve('templates/plugins/pg-manager-node/manifest.json'), 'utf8'));
  const handler = createMcpHandler({
    pluginManager: {
      listPlugins: () => ({
        revision: 1,
        plugins: [{ id: manifest.id, version: manifest.version, status: 'active', routes: manifest.routes }],
      }),
      dispatch: async (_id, req) => {
        const headers = { ...(req.headers || {}) };
        if (req.trustedHeaders && typeof req.trustedHeaders === 'object') {
          if (typeof req.trustedHeaders['x-servant-mcp-role'] === 'string') {
            headers['x-servant-mcp-role'] = req.trustedHeaders['x-servant-mcp-role'];
          }
          if (typeof req.trustedHeaders['x-servant-confirm'] === 'string') {
            headers['x-servant-confirm'] = req.trustedHeaders['x-servant-confirm'];
          }
        }
        return handlePgRequest({ ...req, headers }, pools);
      },
    },
    getMcpToken: () => 'op-tok',
    getMcpTokenPrevious: () => '',
    getMcpReadonlyToken: () => 'ro-tok',
    getPgAdminToken: () => 'pg-adm-tok',
    getAllowedOrigins: () => '',
  });

  const rpc = (token, method, params) =>
    handler.handleRequest({
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
      rawBody: Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })),
    });

  // whoami reports pg-admin rank 2
  const who = await rpc('pg-adm-tok', 'tools/call', { name: 'servant_whoami', arguments: {} });
  assert.equal(who.body.result.structuredContent.role, 'pg-admin');
  assert.equal(who.body.result.structuredContent.roleRank, 2);

  // operator cannot invoke pg-admin drop database route
  const list = await rpc('op-tok', 'tools/list', {});
  const dropDbTool = list.body.result.tools.find((t) => t.name === 'plugin_pg_manager_dbs_name_delete' || t.name.includes('dbs_name'));
  assert.ok(dropDbTool);
  assert.equal(dropDbTool.annotations.destructiveHint, true);

  const denied = await rpc('op-tok', 'tools/call', {
    name: dropDbTool.name,
    arguments: { pathParams: { name: 'appdb' }, confirm: 'appdb' },
  });
  assert.equal(denied.body.error.code, -32004);
  assert.equal(denied.body.error.data.code, 'INSUFFICIENT_ROLE');

  // pg-admin without confirm -> -32602 CONFIRMATION_REQUIRED
  const noConfirm = await rpc('pg-adm-tok', 'tools/call', {
    name: dropDbTool.name,
    arguments: { pathParams: { name: 'appdb' } },
  });
  assert.equal(noConfirm.body.error.code, -32602);
  assert.equal(noConfirm.body.error.data.code, 'CONFIRMATION_REQUIRED');

  // pg-admin with dry_run bypasses confirm and reports minRole/requiresConfirm
  const dry = await rpc('pg-adm-tok', 'tools/call', {
    name: dropDbTool.name,
    arguments: { pathParams: { name: 'appdb' }, dry_run: true },
  });
  assert.equal(dry.body.result.structuredContent.dryRun, true);
  assert.equal(dry.body.result.structuredContent.minRole, 'pg-admin');
  assert.equal(dry.body.result.structuredContent.requiresConfirm, true);

  // pg-admin with exact confirm succeeds
  const ok = await rpc('pg-adm-tok', 'tools/call', {
    name: dropDbTool.name,
    arguments: { pathParams: { name: 'appdb' }, confirm: 'appdb' },
  });
  assert.equal(ok.body.result.isError, false);
  assert.equal(ok.body.result.structuredContent.body.dropped, true);
});

test('/sql guard blocks comment obfuscation, writable CTEs, stacked queries, SELECT INTO, and enforces readOnly/DDL', async () => {
  const { pools, calls } = makeMockPools();
  const runSql = (body) =>
    handlePgRequest(
      { method: 'POST', path: '/sql', headers: { 'x-servant-mcp-role': 'pg-admin', 'x-servant-confirm': 'EXECUTE' }, body },
      pools
    );

  // Blocked payloads
  const blockedCases = [
    ['SELECT 1; DROP TABLE users', 'STACKED_QUERY_FORBIDDEN'],
    ['SELECT 1; ;', 'STACKED_QUERY_FORBIDDEN'],
    ['/* lead */ CREATE TABLE t (id int); DROP TABLE u', 'STACKED_QUERY_FORBIDDEN'],
    ["SELECT E'it\\'s'; DROP TABLE users", 'STACKED_QUERY_FORBIDDEN'],
    ['SELECT $$ok$$; DROP TABLE users', 'STACKED_QUERY_FORBIDDEN'],
    ['WITH d AS (DELETE FROM items RETURNING *) SELECT * FROM d', 'WRITABLE_CTE_FORBIDDEN'],
    ['/* sneaky */ WITH u AS (UPDATE items SET x = 1 RETURNING *) SELECT * FROM u', 'WRITABLE_CTE_FORBIDDEN'],
    ['-- line comment\n/* /* nested */ */\nWITH i AS (INSERT INTO items VALUES (1) RETURNING *) SELECT * FROM i', 'WRITABLE_CTE_FORBIDDEN'],
    ['/* comment */ SELECT * FROM items INTO backup_items', 'WRITE_SQL_FORBIDDEN'],
    ['SELECT * FROM items FOR UPDATE', 'WRITE_SQL_FORBIDDEN'],
    ['SELECT * FROM items FOR NO KEY UPDATE', 'WRITE_SQL_FORBIDDEN'],
    ['SELECT * FROM items FOR SHARE', 'WRITE_SQL_FORBIDDEN'],
    ['SELECT * FROM items FOR KEY SHARE', 'WRITE_SQL_FORBIDDEN'],
    ['SELECT * FROM items LOCK IN SHARE MODE', 'WRITE_SQL_FORBIDDEN'],
    ['EXPLAIN ANALYZE DELETE FROM items', 'WRITE_SQL_FORBIDDEN'],
    ['/* bypass */ SET statement_timeout = 0', 'SQL_NOT_ALLOWED'],
    ['-- bypass\nALTER SYSTEM SET shared_buffers = \'1GB\'', 'SQL_NOT_ALLOWED'],
    ['DELETE FROM items WHERE id = 1', 'SQL_NOT_ALLOWED'],
    ['/* only a comment */', 'INVALID_SQL'],
    ['/* unterminated comment SELECT 1', 'INVALID_SQL'],
    ['SELECT 1\0', 'INVALID_SQL'],
  ];
  for (const [sql, expectedCode] of blockedCases) {
    const res = await runSql({ sql });
    assert.equal(res.status, 400, `expected 400 for: ${sql}`);
    assert.equal(res.body.code, expectedCode, `expected ${expectedCode} for: ${sql}, got ${res.body.code}`);
  }

  // Row-locking clauses also rejected with READ_ONLY_SQL_VIOLATION in readOnly mode
  const roLock = await runSql({ sql: 'SELECT * FROM items FOR UPDATE', readOnly: true });
  assert.equal(roLock.status, 400);
  assert.equal(roLock.body.code, 'READ_ONLY_SQL_VIOLATION');

  // DDL rejected in readOnly mode
  const roDdl = await runSql({ sql: '/* ok */ CREATE TABLE temp_items (id int)', readOnly: true });
  assert.equal(roDdl.status, 400);
  assert.equal(roDdl.body.code, 'READ_ONLY_SQL_VIOLATION');

  // DDL allowed in admin mode (non-readOnly)
  const okDdl = await runSql({ sql: '/* migration */ CREATE INDEX idx_items ON public.items (id);' });
  assert.equal(okDdl.status, 200);
  assert.equal(okDdl.body.sqlKind, 'ddl');

  // Allowed read-only queries with leading/nested comments, trailing ;, literals containing ; or DML keywords
  const okQueries = [
    "/* lead */ /* /* nested */ */ SELECT 'DELETE; DROP TABLE x' AS \"insert\", created_at FROM items; -- trailing",
    '-- header\nWITH RECURSIVE t AS (SELECT 1 AS n UNION ALL SELECT n + 1 FROM t WHERE n < 3) SELECT * FROM t',
    'EXPLAIN SELECT id FROM items WHERE id = $1',
  ];
  for (const sql of okQueries) {
    calls.length = 0;
    const res = await runSql({ sql, readOnly: true });
    assert.equal(res.status, 200, `expected 200 for: ${sql}, got ${JSON.stringify(res.body)}`);
    assert.equal(res.body.sqlKind, 'readonly');
    assert.ok(calls.some((c) => c.sql === 'SET LOCAL transaction_read_only = on'));
  }
});

