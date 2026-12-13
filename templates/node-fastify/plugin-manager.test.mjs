import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { zipSync } from 'fflate';
import { createFastifyApp } from './server.mjs';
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
  const dir = dataDir || mkdtempSync(path.join(os.tmpdir(), 'servant-fastify-test-'));
  const { app, pluginManager } = await createFastifyApp({
    dataDir: dir,
    getAdminToken: () => adminToken,
  });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const address = app.server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;

  t.after(async () => {
    await app.close();
    if (!dataDir) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  return { app, pluginManager, baseUrl, dataDir: dir };
}

test('Fastify health and root endpoints respond cleanly', async (t) => {
  const { baseUrl } = await startTestServer(t);
  const healthRes = await fetch(`${baseUrl}/health`);
  assert.equal(healthRes.status, 200);
  assert.deepEqual(await healthRes.json(), { status: 'healthy', runtime: 'node-26-fastify' });

  const rootRes = await fetch(`${baseUrl}/`);
  assert.equal(rootRes.status, 200);
  const rootJson = await rootRes.json();
  assert.equal(rootJson.service, 'servant');
  assert.equal(rootJson.runtime, 'node-26-fastify');
});

test('Fastify fail-closed Bearer ADMIN_TOKEN auth enforces 503 when unset and 401 when invalid', async (t) => {
  {
    const { baseUrl } = await startTestServer(t, { adminToken: '' });
    const res = await fetch(`${baseUrl}/admin/plugins`, {
      headers: { Authorization: 'Bearer anything' },
    });
    assert.equal(res.status, 503);
    assert.equal((await res.json()).code, 'ADMIN_TOKEN_UNCONFIGURED');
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
    assert.deepEqual(await okRes.json(), { revision: 0, plugins: [] });
  }
});

test('Fastify upload rejects all malicious Zip Slip, symlink, size-bomb, and invalid manifest fixtures', async (t) => {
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

  assert.equal(existsSync(path.join(dataDir, 'plugins', 'audit-webhook')), false);
});

test('Fastify full plugin lifecycle: upload, 409 duplicate, activate worker, /p/:pluginId/* dispatch, deactivate, uninstall', async (t) => {
  const { pluginManager, baseUrl, dataDir } = await startTestServer(t);
  const validZip = readFileSync(path.join(FIXTURES_ZIPS_DIR, 'valid-node-audit-webhook-1.0.0.zip'));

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
  assert.equal(uploadJson.plugin.status, 'inactive');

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

  const preActivateRes = await fetch(`${baseUrl}/p/audit-webhook/status`);
  assert.equal(preActivateRes.status, 404);
  assert.equal((await preActivateRes.json()).code, 'PLUGIN_INACTIVE');

  const actRes = await fetch(`${baseUrl}/admin/plugins/audit-webhook/activate`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${ADMIN_SECRET}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ version: '1.0.0' }),
  });
  assert.equal(actRes.status, 200);
  assert.equal((await actRes.json()).plugin.status, 'active');
  assert.equal(pluginManager.getActiveWorkerCount(), 1);

  const statusRes = await fetch(`${baseUrl}/p/audit-webhook/status`, {
    headers: { Authorization: `Bearer ${ADMIN_SECRET}` },
  });
  assert.equal(statusRes.status, 200);
  assert.deepEqual(await statusRes.json(), { plugin: 'audit-webhook', ok: true });

  const ingestRes = await fetch(`${baseUrl}/p/audit-webhook/ingest`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ event: 'deploy.succeeded' }),
  });
  assert.equal(ingestRes.status, 200);
  assert.deepEqual(await ingestRes.json(), { accepted: true, event: 'deploy.succeeded' });

  const deactRes = await fetch(`${baseUrl}/admin/plugins/audit-webhook/deactivate`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${ADMIN_SECRET}` },
  });
  assert.equal(deactRes.status, 200);
  assert.equal((await deactRes.json()).plugin.status, 'inactive');
  assert.equal(pluginManager.getActiveWorkerCount(), 0);

  const postDeactRes = await fetch(`${baseUrl}/p/audit-webhook/status`);
  assert.equal(postDeactRes.status, 404);
  assert.equal((await postDeactRes.json()).code, 'PLUGIN_INACTIVE');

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

test('Fastify multipart upload, credential stripping, and hot version upgrade without avvio route mutation', async (t) => {
  const sharedDataDir = mkdtempSync(path.join(os.tmpdir(), 'servant-fastify-hydrate-'));
  t.after(() => rmSync(sharedDataDir, { recursive: true, force: true }));

  const v1Zip = buildCustomPluginZip({
    id: 'fastify-probe',
    version: '1.0.0',
    routes: [{ method: 'GET', path: '/check' }],
    code: `
      export async function handle(req) {
        return {
          status: 200,
          body: {
            ver: '1.0.0',
            authStripped: req.headers.authorization === undefined,
          },
        };
      }
    `,
  });

  const v2Zip = buildCustomPluginZip({
    id: 'fastify-probe',
    version: '2.0.0',
    routes: [{ method: 'GET', path: '/check' }],
    code: `
      export async function handle() {
        return { status: 200, body: { ver: '2.0.0' } };
      }
    `,
  });

  const { baseUrl, pluginManager, app } = await startTestServer(t, { dataDir: sharedDataDir });
  const form = new FormData();
  form.append('file', new Blob([v1Zip], { type: 'application/zip' }), 'fastify-probe-1.0.0.zip');

  const up1 = await fetch(`${baseUrl}/admin/plugins/upload`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${ADMIN_SECRET}` },
    body: form,
  });
  assert.equal(up1.status, 201);

  const act1 = await fetch(`${baseUrl}/admin/plugins/fastify-probe/activate`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${ADMIN_SECRET}` },
  });
  assert.equal(act1.status, 200);

  const check1 = await fetch(`${baseUrl}/p/fastify-probe/check`, {
    headers: { Authorization: `Bearer ${ADMIN_SECRET}` },
  });
  assert.equal(check1.status, 200);
  assert.deepEqual(await check1.json(), { ver: '1.0.0', authStripped: true });

  const up2 = await fetch(`${baseUrl}/admin/plugins/upload`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${ADMIN_SECRET}`,
      'Content-Type': 'application/zip',
    },
    body: v2Zip,
  });
  assert.equal(up2.status, 201);

  const act2 = await fetch(`${baseUrl}/admin/plugins/fastify-probe/activate`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${ADMIN_SECRET}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ version: '2.0.0' }),
  });
  assert.equal(act2.status, 200);
  assert.equal(pluginManager.getActiveWorkerCount(), 1);

  const check2 = await fetch(`${baseUrl}/p/fastify-probe/check`);
  assert.equal(check2.status, 200);
  assert.deepEqual(await check2.json(), { ver: '2.0.0' });

  // Verify boot hydration in a second Fastify instance after listen()
  await app.close();
  const { baseUrl: url2, pluginManager: pm2 } = await startTestServer(t, { dataDir: sharedDataDir });
  assert.equal(pm2.getActiveWorkerCount(), 1);
  const checkHydrated = await fetch(`${url2}/p/fastify-probe/check`);
  assert.equal(checkHydrated.status, 200);
  assert.deepEqual(await checkHydrated.json(), { ver: '2.0.0' });
});
