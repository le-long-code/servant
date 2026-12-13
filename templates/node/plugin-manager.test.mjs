import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { zipSync } from 'fflate';
import { createNodeApp } from './server.mjs';
import { PLUGIN_SECURITY_LIMITS } from './plugin-manager.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_ZIPS_DIR = path.resolve(__dirname, '..', '..', 'docs', 'plugin-contract', 'fixtures', 'zips');
const ADMIN_SECRET = 'test-admin-secret-token';

function buildCustomPluginZip({ id, version, code, routes, permissions = [] }) {
  const entryBuf = Buffer.from(code, 'utf8');
  const checksumSha256 = createHash('sha256').update(entryBuf).digest('hex');
  const manifestBuf = Buffer.from(
    JSON.stringify({
      id,
      name: `Plugin ${id}`,
      version,
      runtime: 'node-26',
      entry: 'index.mjs',
      routes,
      permissions,
      limits: { maxMemoryMb: 32, timeoutMs: 3000 },
      checksumSha256,
    }),
    'utf8'
  );
  return Buffer.from(
    zipSync({
      'manifest.json': new Uint8Array(manifestBuf),
      'index.mjs': new Uint8Array(entryBuf),
    })
  );
}

async function startTestServer(t, { adminToken = ADMIN_SECRET, dataDir } = {}) {
  const dir = dataDir || mkdtempSync(path.join(os.tmpdir(), 'servant-node-test-'));
  const app = await createNodeApp({
    dataDir: dir,
    getAdminToken: () => adminToken,
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const address = app.server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;

  t.after(async () => {
    await app.close();
    if (!dataDir) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  return { app, baseUrl, dataDir: dir };
}

test('health and root endpoints respond cleanly', async (t) => {
  const { baseUrl } = await startTestServer(t);
  const healthRes = await fetch(`${baseUrl}/health`);
  assert.equal(healthRes.status, 200);
  assert.deepEqual(await healthRes.json(), { status: 'healthy', runtime: 'node-26-lts' });

  const rootRes = await fetch(`${baseUrl}/`);
  assert.equal(rootRes.status, 200);
  const rootJson = await rootRes.json();
  assert.equal(rootJson.service, 'servant');
  assert.equal(rootJson.runtime, 'node-26-lts');
});

test('fail-closed Bearer ADMIN_TOKEN auth enforces 503 when unset and 401 when invalid', async (t) => {
  {
    const { baseUrl } = await startTestServer(t, { adminToken: '' });
    const res = await fetch(`${baseUrl}/admin/plugins`, {
      headers: { Authorization: 'Bearer anything' },
    });
    assert.equal(res.status, 503);
    const body = await res.json();
    assert.equal(body.error, true);
    assert.equal(body.code, 'ADMIN_TOKEN_UNCONFIGURED');
  }

  {
    const { baseUrl } = await startTestServer(t, { adminToken: ADMIN_SECRET });
    const missingRes = await fetch(`${baseUrl}/admin/plugins`);
    assert.equal(missingRes.status, 401);
    assert.equal((await missingRes.json()).code, 'UNAUTHORIZED');

    const wrongRes = await fetch(`${baseUrl}/admin/plugins/audit-webhook/activate`, {
      method: 'POST',
      headers: { Authorization: 'Bearer wrong-token' },
    });
    assert.equal(wrongRes.status, 401);
    assert.equal((await wrongRes.json()).code, 'UNAUTHORIZED');

    const okRes = await fetch(`${baseUrl}/admin/plugins`, {
      headers: { Authorization: `Bearer ${ADMIN_SECRET}` },
    });
    assert.equal(okRes.status, 200);
    const list = await okRes.json();
    assert.equal(list.revision, 0);
    assert.deepEqual(list.plugins, []);
  }
});

test('upload rejects all malicious Zip Slip, symlink, size-bomb, and invalid manifest fixtures', async (t) => {
  const { baseUrl, dataDir } = await startTestServer(t);

  const cases = [
    ['malicious-zip-slip-dotdot.zip', 400, 'ZIP_SLIP_DETECTED'],
    ['malicious-zip-slip-abs.zip', 400, 'ZIP_SLIP_DETECTED'],
    ['malicious-zip-slip-win-drive.zip', 400, 'ZIP_SLIP_DETECTED'],
    ['malicious-zip-symlink.zip', 400, 'SYMLINK_REJECTED'],
    ['malicious-zip-bomb-uncompressed.zip', 413, 'ZIP_BOMB_DETECTED'],
    ['malicious-zip-bomb-entries.zip', 413, 'ARCHIVE_TOO_LARGE'],
    ['invalid-missing-entry.zip', 422, 'MISSING_ENTRY'],
    ['invalid-runtime-mismatch.zip', 422, 'RUNTIME_MISMATCH'],
    ['invalid-checksum-mismatch.zip', 422, 'CHECKSUM_MISMATCH'],
  ];

  for (const [fixtureName, expectedStatus, expectedCode] of cases) {
    const zipBytes = readFileSync(path.join(FIXTURES_ZIPS_DIR, fixtureName));
    const res = await fetch(`${baseUrl}/admin/plugins/upload`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${ADMIN_SECRET}`,
        'Content-Type': 'application/zip',
      },
      body: zipBytes,
    });
    assert.equal(res.status, expectedStatus, `Unexpected status for ${fixtureName}`);
    const body = await res.json();
    assert.equal(body.error, true);
    assert.equal(body.code, expectedCode, `Unexpected code for ${fixtureName}`);
  }

  // Oversized (> 5 MiB) upload is rejected with 413 ARCHIVE_TOO_LARGE
  const oversized = Buffer.alloc(PLUGIN_SECURITY_LIMITS.MAX_PLUGIN_ZIP_BYTES + 1024, 0x41);
  const bigRes = await fetch(`${baseUrl}/admin/plugins/upload`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${ADMIN_SECRET}`,
      'Content-Type': 'application/zip',
    },
    body: oversized,
  });
  assert.equal(bigRes.status, 413);
  assert.equal((await bigRes.json()).code, 'ARCHIVE_TOO_LARGE');

  // Corrupt archive returns 400 INVALID_ARCHIVE
  const badRes = await fetch(`${baseUrl}/admin/plugins/upload`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${ADMIN_SECRET}`,
      'Content-Type': 'application/zip',
    },
    body: Buffer.from('not-a-zip-archive'),
  });
  assert.equal(badRes.status, 400);
  assert.equal((await badRes.json()).code, 'INVALID_ARCHIVE');

  assert.equal(existsSync(path.join(dataDir, 'plugins', 'audit-webhook')), false);
});

test('full plugin lifecycle: upload, 409 duplicate, activate worker, dispatch, deactivate unload, uninstall', async (t) => {
  const { app, baseUrl, dataDir } = await startTestServer(t);
  const validZip = readFileSync(path.join(FIXTURES_ZIPS_DIR, 'valid-node-audit-webhook-1.0.0.zip'));

  // 1. Upload valid ZIP (application/zip)
  const uploadRes = await fetch(`${baseUrl}/admin/plugins/upload`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${ADMIN_SECRET}`,
      'Content-Type': 'application/zip',
    },
    body: validZip,
  });
  assert.equal(uploadRes.status, 201);
  const uploadJson = await uploadRes.json();
  assert.equal(uploadJson.plugin.id, 'audit-webhook');
  assert.equal(uploadJson.plugin.status, 'inactive');
  assert.deepEqual(uploadJson.plugin.installedVersions, ['1.0.0']);

  // 2. Duplicate (id, version) upload returns 409 Conflict
  const dupRes = await fetch(`${baseUrl}/admin/plugins/upload`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${ADMIN_SECRET}`,
      'Content-Type': 'application/zip',
    },
    body: validZip,
  });
  assert.equal(dupRes.status, 409);
  assert.equal((await dupRes.json()).code, 'DUPLICATE_PLUGIN_VERSION');

  // 3. Dispatch before activation returns 404 PLUGIN_INACTIVE
  const preActivateRes = await fetch(`${baseUrl}/p/audit-webhook/status`);
  assert.equal(preActivateRes.status, 404);
  assert.equal((await preActivateRes.json()).code, 'PLUGIN_INACTIVE');

  // 4. Activate plugin -> spawns Worker thread
  const actRes = await fetch(`${baseUrl}/admin/plugins/audit-webhook/activate`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${ADMIN_SECRET}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ version: '1.0.0' }),
  });
  assert.equal(actRes.status, 200);
  const actJson = await actRes.json();
  assert.equal(actJson.plugin.status, 'active');
  assert.equal(actJson.plugin.version, '1.0.0');
  assert.equal(app.pluginManager.getActiveWorkerCount(), 1);

  // 5. GET /p/audit-webhook/status
  const statusRes = await fetch(`${baseUrl}/p/audit-webhook/status`, {
    headers: { Authorization: `Bearer ${ADMIN_SECRET}` },
  });
  assert.equal(statusRes.status, 200);
  assert.deepEqual(await statusRes.json(), { plugin: 'audit-webhook', ok: true });

  // 6. POST /p/audit-webhook/ingest
  const ingestRes = await fetch(`${baseUrl}/p/audit-webhook/ingest`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ event: 'deploy.succeeded' }),
  });
  assert.equal(ingestRes.status, 200);
  assert.deepEqual(await ingestRes.json(), { accepted: true, event: 'deploy.succeeded' });

  // 7. Undeclared route returns 404 ROUTE_NOT_FOUND
  const unknownRouteRes = await fetch(`${baseUrl}/p/audit-webhook/unknown`);
  assert.equal(unknownRouteRes.status, 404);
  assert.equal((await unknownRouteRes.json()).code, 'ROUTE_NOT_FOUND');

  // 8. Deactivate terminates worker and unmounts /p/audit-webhook/*
  const deactRes = await fetch(`${baseUrl}/admin/plugins/audit-webhook/deactivate`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${ADMIN_SECRET}` },
  });
  assert.equal(deactRes.status, 200);
  assert.equal((await deactRes.json()).plugin.status, 'inactive');
  assert.equal(app.pluginManager.getActiveWorkerCount(), 0);

  // Idempotent deactivate
  const deactAgainRes = await fetch(`${baseUrl}/admin/plugins/audit-webhook/deactivate`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${ADMIN_SECRET}` },
  });
  assert.equal(deactAgainRes.status, 200);

  const postDeactRes = await fetch(`${baseUrl}/p/audit-webhook/status`);
  assert.equal(postDeactRes.status, 404);
  assert.equal((await postDeactRes.json()).code, 'PLUGIN_INACTIVE');

  // 9. DELETE removes files from disk and deletes registry entry
  const delRes = await fetch(`${baseUrl}/admin/plugins/audit-webhook`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${ADMIN_SECRET}` },
  });
  assert.equal(delRes.status, 200);
  assert.equal(existsSync(path.join(dataDir, 'plugins', 'audit-webhook')), false);

  const postDeleteRes = await fetch(`${baseUrl}/p/audit-webhook/status`);
  assert.equal(postDeleteRes.status, 404);
  assert.equal((await postDeleteRes.json()).code, 'PLUGIN_NOT_FOUND');
});

test('multipart upload, header/env isolation, version upgrade unload, and boot hydration', async (t) => {
  const sharedDataDir = mkdtempSync(path.join(os.tmpdir(), 'servant-node-hydrate-'));
  t.after(() => rmSync(sharedDataDir, { recursive: true, force: true }));

  process.env.WEBHOOK_SECRET = 'whsec_test_123';
  process.env.ADMIN_TOKEN = ADMIN_SECRET;
  t.after(() => {
    delete process.env.WEBHOOK_SECRET;
    delete process.env.ADMIN_TOKEN;
  });

  const v1Zip = buildCustomPluginZip({
    id: 'echo-probe',
    version: '1.0.0',
    permissions: ['env:read:WEBHOOK_SECRET'],
    routes: [{ method: 'GET', path: '/info' }],
    code: `
      let state = 0;
      export async function register() { state = 1; }
      export async function handle(req, ctx) {
        return {
          status: 200,
          body: {
            ver: '1.0.0',
            state,
            hasAuthHeader: Boolean(req.headers.authorization),
            hasAdminTokenEnv: Boolean(process.env.ADMIN_TOKEN),
            webhookSecret: ctx.env.WEBHOOK_SECRET || null,
          },
        };
      }
    `,
  });

  const v2Zip = buildCustomPluginZip({
    id: 'echo-probe',
    version: '2.0.0',
    permissions: [],
    routes: [{ method: 'GET', path: '/info' }],
    code: `
      export async function handle() {
        return { status: 200, body: { ver: '2.0.0' } };
      }
    `,
  });

  // Boot instance 1, upload via multipart/form-data, activate v1, upgrade to v2
  const { baseUrl: url1, app: app1 } = await startTestServer(t, { dataDir: sharedDataDir });
  const form = new FormData();
  form.append('file', new Blob([v1Zip], { type: 'application/zip' }), 'echo-probe-1.0.0.zip');

  const up1 = await fetch(`${url1}/admin/plugins/upload`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${ADMIN_SECRET}` },
    body: form,
  });
  assert.equal(up1.status, 201);

  const act1 = await fetch(`${url1}/admin/plugins/echo-probe/activate`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${ADMIN_SECRET}` },
  });
  assert.equal(act1.status, 200);

  const info1 = await fetch(`${url1}/p/echo-probe/info`, {
    headers: { Authorization: `Bearer ${ADMIN_SECRET}` },
  });
  assert.equal(info1.status, 200);
  assert.deepEqual(await info1.json(), {
    ver: '1.0.0',
    state: 1,
    hasAuthHeader: false,
    hasAdminTokenEnv: false,
    webhookSecret: 'whsec_test_123',
  });

  // Upload v2.0.0 and activate -> terminates v1 Worker cleanly and loads v2
  const up2 = await fetch(`${url1}/admin/plugins/upload`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${ADMIN_SECRET}`,
      'Content-Type': 'application/zip',
    },
    body: v2Zip,
  });
  assert.equal(up2.status, 201);

  const act2 = await fetch(`${url1}/admin/plugins/echo-probe/activate`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${ADMIN_SECRET}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ version: '2.0.0' }),
  });
  assert.equal(act2.status, 200);
  assert.equal(app1.pluginManager.getActiveWorkerCount(), 1);

  const info2 = await fetch(`${url1}/p/echo-probe/info`);
  assert.equal(info2.status, 200);
  assert.deepEqual(await info2.json(), { ver: '2.0.0' });

  // Shut down instance 1 and boot instance 2 against same dataDir to verify boot-time hydration
  await app1.close();
  const { baseUrl: url2, app: app2 } = await startTestServer(t, { dataDir: sharedDataDir });
  assert.equal(app2.pluginManager.getActiveWorkerCount(), 1);

  const hydratedInfo = await fetch(`${url2}/p/echo-probe/info`);
  assert.equal(hydratedInfo.status, 200);
  assert.deepEqual(await hydratedInfo.json(), { ver: '2.0.0' });
});
