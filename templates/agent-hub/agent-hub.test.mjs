import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import { createAgentHubServer, PROTOCOL_VERSION, SERVER_VERSION } from './server.mjs';
import {
  AgentStateStore,
  assertSafeWebhookTarget,
  dispatchPinnedWebhook,
  isBlockedWebhookIp,
  resolvePinnedWebhookTarget,
  sendPinnedWebhookRequest,
  StoreError,
} from './state-store.mjs';
import {
  detectMimeFromMagicBytes,
  parseImageDimensions,
} from './vfs-store.mjs';
import {
  S3CompatibleDriver,
  StorageDriverError,
  resolveStorageDriver,
} from './storage-driver.mjs';
import { ServantClient, verifyServantWebhook } from './servant-client.mjs';
import {
  ZipSecurityError,
  buildZipBuffer,
  crc32,
  inspectZipBuffer,
  readSingleZipEntryFromFile,
} from './zip-vfs.mjs';

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'servant-hub-test-'));
}

async function rpc(baseUrl, method, params = undefined, { token = '', headers = {}, id = 1, omitId = false } = {}) {
  const reqHeaders = {
    'Content-Type': 'application/json',
    ...headers,
  };
  if (token) {
    reqHeaders.Authorization = `Bearer ${token}`;
  }
  const payload = omitId ? { jsonrpc: '2.0', method, params } : { jsonrpc: '2.0', id, method, params };
  const resp = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: reqHeaders,
    body: JSON.stringify(payload),
  });
  const text = await resp.text();
  return {
    status: resp.status,
    headers: resp.headers,
    json: text ? JSON.parse(text) : null,
    text,
  };
}

async function callTool(baseUrl, name, args = {}, token = 'op-current') {
  const res = await rpc(baseUrl, 'tools/call', { name, arguments: args }, { token });
  assert.equal(res.status, 200);
  return res.json;
}

/**
 * Craft a raw single-entry ZIP archive to exercise security validators
 * (Zip Slip, symlink mode bits, encrypted bit, duplicate/case-colliding names, bombs).
 */
function craftRawZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;

  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8');
    const raw = Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data || '', 'utf8');
    const method = e.method ?? 0;
    const payload = method === 8 ? zlib.deflateRawSync(raw) : raw;
    const gpFlag = e.gpFlag ?? 0;
    const externalAttr = e.externalAttr ?? ((0o100644 << 16) >>> 0);
    const madeBy = e.madeBy ?? ((3 << 8) | 20);
    const checksum = e.crc32 ?? crc32(raw);
    const uncompSize = e.uncompressedSize ?? raw.length;
    const compSize = e.compressedSize ?? payload.length;

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(gpFlag, 6);
    lh.writeUInt16LE(method, 8);
    lh.writeUInt32LE(checksum, 14);
    lh.writeUInt32LE(compSize, 18);
    lh.writeUInt32LE(uncompSize, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    locals.push(lh, nameBuf, payload);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(madeBy, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(gpFlag, 8);
    ch.writeUInt16LE(method, 10);
    ch.writeUInt32LE(checksum, 16);
    ch.writeUInt32LE(compSize, 20);
    ch.writeUInt32LE(uncompSize, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt32LE(externalAttr, 38);
    ch.writeUInt32LE(offset, 42);
    centrals.push(ch, nameBuf);

    offset += lh.length + nameBuf.length + payload.length;
  }

  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

test('fail-closed 503 when MCP tokens are unset', async (t) => {
  const dir = makeTempDir();
  const hub = createAgentHubServer({ dataDir: dir, port: 0, mcpToken: '', mcpReadonlyToken: '' });
  const addr = await hub.start();
  t.after(async () => {
    await hub.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const res = await rpc(baseUrl, 'initialize');
  assert.equal(res.status, 503);
  assert.equal(res.json.error.code, -32003);
  assert.equal(res.json.error.data.code, 'MCP_TOKEN_UNCONFIGURED');
});

test('SQLite pragmas honor DELETE journal mode, synchronous=NORMAL, and busy_timeout=5000', (t) => {
  const dir = makeTempDir();
  const store = new AgentStateStore({ dataDir: dir });
  t.after(() => {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const jm = store.db.prepare('PRAGMA journal_mode').get();
  const sync = store.db.prepare('PRAGMA synchronous').get();
  const bt = store.db.prepare('PRAGMA busy_timeout').get();
  const fk = store.db.prepare('PRAGMA foreign_keys').get();
  assert.equal(String(jm.journal_mode).toLowerCase(), 'delete');
  assert.equal(Number(sync.synchronous), 1); // 1 = NORMAL
  assert.equal(Number(bt.timeout), 5000);
  assert.equal(Number(fk.foreign_keys), 1);
});

test('ZIP VFS enforces STORE for media, DEFLATE for text, and rejects malicious archives', () => {
  const zip = buildZipBuffer([
    { path: 'media/hero.png', data: Buffer.from('fake-png-bytes-123456') },
    { path: 'media/clip.mp4', data: Buffer.from('fake-mp4-bytes-123456') },
    { path: 'docs/notes.md', data: 'hello world '.repeat(50) },
    { path: 'meta.json', data: JSON.stringify({ ok: true, repeated: 'aaaa'.repeat(20) }) },
  ]);
  const info = inspectZipBuffer(zip);
  const byPath = new Map(info.entries.map((e) => [e.path, e]));
  assert.equal(byPath.get('media/hero.png').method, 0);
  assert.equal(byPath.get('media/clip.mp4').method, 0);
  assert.equal(byPath.get('docs/notes.md').method, 8);
  assert.equal(byPath.get('meta.json').method, 8);

  // Zip Slip
  const slipZip = craftRawZip([{ name: '../escape.txt', data: 'nope' }]);
  assert.throws(() => inspectZipBuffer(slipZip), (err) => err instanceof ZipSecurityError && err.code === 'ZIP_PATH_TRAVERSAL');

  // Symlink
  const symlinkZip = craftRawZip([
    { name: 'link', data: '/etc/passwd', externalAttr: ((0o120777 << 16) >>> 0), madeBy: (3 << 8) | 20 },
  ]);
  assert.throws(() => inspectZipBuffer(symlinkZip), (err) => err instanceof ZipSecurityError && err.code === 'ZIP_SYMLINK_REJECTED');

  // Encrypted flag
  const encZip = craftRawZip([{ name: 'secret.txt', data: 'abc', gpFlag: 0x0001 }]);
  assert.throws(() => inspectZipBuffer(encZip), (err) => err instanceof ZipSecurityError && err.code === 'ZIP_ENCRYPTED_ENTRY');

  // Case-colliding duplicate entries
  const dupZip = craftRawZip([
    { name: 'Docs/A.txt', data: 'one' },
    { name: 'docs/a.txt', data: 'two' },
  ]);
  assert.throws(() => inspectZipBuffer(dupZip), (err) => err instanceof ZipSecurityError && err.code === 'ZIP_DUPLICATE_ENTRY');

  // Compression bomb (> 100x ratio)
  const bombData = Buffer.alloc(200_000, 0x41);
  const bombZip = craftRawZip([{ name: 'bomb.txt', data: bombData, method: 8 }]);
  assert.throws(() => inspectZipBuffer(bombZip), (err) => err instanceof ZipSecurityError && err.code === 'ZIP_ARCHIVE_BOMB');

  // Central-directory single-entry random-access read from disk
  const tmpDir = makeTempDir();
  try {
    const zipPath = path.join(tmpDir, 'pack.zip');
    fs.writeFileSync(zipPath, zip);
    const single = readSingleZipEntryFromFile(zipPath, 'docs/notes.md');
    assert.ok(single);
    assert.equal(single.data.toString('utf8'), 'hello world '.repeat(50));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Agent Hub MCP auth, rotation, readonly guard, headers, and contract parity', async (t) => {
  const dir = makeTempDir();
  const hub = createAgentHubServer({
    dataDir: dir,
    port: 0,
    mcpToken: 'op-current',
    mcpTokenPrevious: 'op-previous',
    mcpReadonlyToken: 'ro-token',
    allowedOrigins: ['https://studio.example'],
    signingSecret: 'test-signing-secret',
    webhookSecret: 'test-webhook-secret',
  });
  const addr = await hub.start();
  t.after(async () => {
    await hub.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  // Health
  const health = await fetch(`${baseUrl}/health`);
  assert.equal(health.status, 200);
  const healthJson = await health.json();
  assert.equal(healthJson.status, 'healthy');
  assert.equal(healthJson.backend, 'sqlite');
  assert.equal(healthJson.version, SERVER_VERSION);

  // Method not allowed
  const getMcp = await fetch(`${baseUrl}/mcp`);
  assert.equal(getMcp.status, 405);
  assert.equal(getMcp.headers.get('allow'), 'POST');

  // Bad origin
  const badOrigin = await rpc(baseUrl, 'ping', undefined, {
    token: 'op-current',
    headers: { Origin: 'https://evil.example' },
  });
  assert.equal(badOrigin.status, 403);
  assert.equal(badOrigin.json.error.data.code, 'ORIGIN_NOT_ALLOWED');

  // Invalid token
  const badAuth = await rpc(baseUrl, 'ping', undefined, { token: 'wrong' });
  assert.equal(badAuth.status, 401);

  // Initialize & protocol headers
  const init = await rpc(baseUrl, 'initialize', undefined, {
    token: 'op-current',
    headers: { Origin: 'https://studio.example' },
  });
  assert.equal(init.status, 200);
  assert.equal(init.headers.get('mcp-protocol-version'), PROTOCOL_VERSION);
  assert.equal(init.json.result.protocolVersion, PROTOCOL_VERSION);
  assert.equal(init.json.result.serverInfo.version, SERVER_VERSION);

  // Notification returns 202
  const notif = await rpc(baseUrl, 'notifications/initialized', undefined, { token: 'op-current', omitId: true });
  assert.equal(notif.status, 202);
  assert.equal(notif.text, '');

  // Header mismatch rejected
  const mismatch = await rpc(baseUrl, 'tools/call', { name: 'hub_whoami', arguments: {} }, {
    token: 'op-current',
    headers: { 'Mcp-Method': 'ping' },
  });
  assert.equal(mismatch.json.error.code, -32602);

  // Batch array rejected
  const batchResp = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer op-current' },
    body: JSON.stringify([{ jsonrpc: '2.0', id: 1, method: 'ping' }]),
  });
  assert.equal(batchResp.status, 400);

  // Previous rotation token works
  const whoPrev = await callTool(baseUrl, 'hub_whoami', {}, 'op-previous');
  assert.equal(whoPrev.result.structuredContent.role, 'operator');
  assert.equal(whoPrev.result.structuredContent.rotationSlot, 'previous');

  // Readonly token allowed on reads, blocked on writes (-32004)
  const whoRo = await callTool(baseUrl, 'hub_whoami', {}, 'ro-token');
  assert.equal(whoRo.result.structuredContent.role, 'readonly');
  const blockedWrite = await callTool(baseUrl, 'memory_save', { key: 'k', content: 'v' }, 'ro-token');
  assert.equal(blockedWrite.error.code, -32004);
  assert.equal(blockedWrite.error.data.code, 'READ_ONLY_TOKEN');
  const blockedSaveAs = await callTool(baseUrl, 'vfs_export_zip', { saveAs: 'snap.zip' }, 'ro-token');
  assert.equal(blockedSaveAs.error.code, -32004);

  // Verify exact contract parity for tools & resources
  const contract = JSON.parse(fs.readFileSync(path.resolve('docs/agent-hub/agent-hub-contract.json'), 'utf8'));
  const listed = await rpc(baseUrl, 'tools/list', undefined, { token: 'op-current' });
  const toolNames = listed.json.result.tools.map((tool) => tool.name);
  assert.deepEqual(toolNames, contract.tools);
  for (const tool of listed.json.result.tools) {
    assert.ok(tool.annotations && typeof tool.annotations.readOnlyHint === 'boolean');
  }
});

test('Hybrid VFS: dedup, quota, ZIP mounts, snapshots, signed URLs, and HTTP Range', async (t) => {
  const dir = makeTempDir();
  const hub = createAgentHubServer({
    dataDir: dir,
    port: 0,
    mcpToken: 'op-current',
    signingSecret: 'vfs-secret-xyz',
    workspaceQuotaBytes: 1024,
  });
  const addr = await hub.start();
  t.after(async () => {
    await hub.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  // Cross-workspace SHA-256 deduplication
  const first = await callTool(baseUrl, 'vfs_put', { workspace: 'alpha', path: 'notes/a.txt', content: '0123456789ABCDEF' });
  assert.equal(first.result.structuredContent.deduplicated, false);
  const second = await callTool(baseUrl, 'vfs_put', { workspace: 'beta', path: 'copy.txt', content: '0123456789ABCDEF' });
  assert.equal(second.result.structuredContent.deduplicated, true);
  assert.equal(second.result.structuredContent.blobHash, first.result.structuredContent.blobHash);

  // Quota enforcement
  const overQuota = await callTool(baseUrl, 'vfs_put', {
    workspace: 'beta',
    path: 'big.bin',
    contentBase64: Buffer.alloc(1200, 0x42).toString('base64'),
  });
  assert.equal(overQuota.result.isError, true);
  assert.equal(overQuota.result.structuredContent.error.code, 'QUOTA_EXCEEDED');

  // Signed download URL + HTTP Range 206 + 416 + nosniff
  const signed = await callTool(baseUrl, 'vfs_sign_url', { workspace: 'alpha', path: 'notes/a.txt', ttlSeconds: 60 });
  const dlUrl = `${baseUrl}${signed.result.structuredContent.url}`;
  const fullResp = await fetch(dlUrl);
  assert.equal(fullResp.status, 200);
  assert.equal(fullResp.headers.get('x-content-type-options'), 'nosniff');
  assert.match(fullResp.headers.get('content-disposition') || '', /^attachment;/);
  assert.equal(await fullResp.text(), '0123456789ABCDEF');

  const rangeResp = await fetch(dlUrl, { headers: { Range: 'bytes=0-4' } });
  assert.equal(rangeResp.status, 206);
  assert.equal(rangeResp.headers.get('content-range'), 'bytes 0-4/16');
  assert.equal(await rangeResp.text(), '01234');

  const badRange = await fetch(dlUrl, { headers: { Range: 'bytes=99-200' } });
  assert.equal(badRange.status, 416);

  // Tampered signature -> 403
  const tamperedUrl = new URL(dlUrl);
  const origSig = tamperedUrl.searchParams.get('sig') || '';
  tamperedUrl.searchParams.set('sig', `${origSig.slice(0, -1)}${origSig.endsWith('0') ? '1' : '0'}`);
  const tampered = await fetch(tamperedUrl);
  assert.equal(tampered.status, 403);

  // Expired signature -> 403
  const expiredUrl = new URL(dlUrl);
  expiredUrl.searchParams.set('exp', String(Math.floor(Date.now() / 1000) - 60));
  const expiredResp = await fetch(expiredUrl);
  assert.equal(expiredResp.status, 403);

  // Read-only ZIP pack mount (no extraction) + write/delete rejection
  const packBuf = buildZipBuffer([
    { path: 'guide.md', data: '# Hello from mounted ZIP pack' },
    { path: 'img/logo.png', data: Buffer.from('PNG_BYTES') },
  ]);
  const mounted = await callTool(baseUrl, 'vfs_mount_zip', {
    workspace: 'alpha',
    packId: 'docs-v1',
    archiveBase64: packBuf.toString('base64'),
  });
  assert.equal(mounted.result.structuredContent.mountPath, '/packs/docs-v1/');
  const packRead = await callTool(baseUrl, 'vfs_read_text', { workspace: 'alpha', path: 'packs/docs-v1/guide.md' });
  assert.equal(packRead.result.structuredContent.content, '# Hello from mounted ZIP pack');
  assert.equal(packRead.result.structuredContent.readOnly, true);

  const roWrite = await callTool(baseUrl, 'vfs_put', { workspace: 'alpha', path: 'packs/docs-v1/hack.txt', content: 'no' });
  assert.equal(roWrite.result.isError, true);
  assert.equal(roWrite.result.structuredContent.error.code, 'READ_ONLY_MOUNT');

  const roDel = await callTool(baseUrl, 'vfs_delete', { workspace: 'alpha', path: 'packs/docs-v1/guide.md' });
  assert.equal(roDel.result.isError, true);
  assert.equal(roDel.result.structuredContent.error.code, 'READ_ONLY_MOUNT');

  // Snapshot export + import round-trip + checksum mismatch rejection
  const exported = await callTool(baseUrl, 'vfs_export_zip', { workspace: 'alpha' });
  assert.equal(exported.result.structuredContent.fileCount, 1);
  const imported = await callTool(baseUrl, 'vfs_import_zip', {
    workspace: 'gamma',
    archiveBase64: exported.result.structuredContent.archiveBase64,
  });
  assert.equal(imported.result.structuredContent.importedCount, 1);
  const verifyRead = await callTool(baseUrl, 'vfs_read_text', { workspace: 'gamma', path: 'notes/a.txt' });
  assert.equal(verifyRead.result.structuredContent.content, '0123456789ABCDEF');

  // Corrupt manifest checksum rejected
  const badSnap = buildZipBuffer([
    { path: 'bad.txt', data: 'real-data' },
    {
      path: 'manifest.json',
      data: JSON.stringify({
        format: 'servant-vfs-snapshot-v1',
        files: [{ path: 'bad.txt', sha256: '0'.repeat(64) }],
      }),
    },
  ]);
  const badImport = await callTool(baseUrl, 'vfs_import_zip', {
    workspace: 'gamma',
    archiveBase64: badSnap.toString('base64'),
  });
  assert.equal(badImport.result.isError, true);
  assert.equal(badImport.result.structuredContent.error.code, 'CHECKSUM_MISMATCH');

  // Soft-delete hides file
  const del = await callTool(baseUrl, 'vfs_delete', { workspace: 'alpha', path: 'notes/a.txt' });
  assert.equal(del.result.structuredContent.deleted, true);
  const statAfter = await callTool(baseUrl, 'vfs_stat', { workspace: 'alpha', path: 'notes/a.txt' });
  assert.equal(statAfter.result.isError, true);
});

test('Memory FTS5, durable scheduler with HMAC/backoff/dead_letter, CMS leasing & brief resource', async (t) => {
  const dir = makeTempDir();
  const seenSignatures = [];
  const webhookSecret = 'whsec_test_123';
  const hub = createAgentHubServer({
    dataDir: dir,
    port: 0,
    mcpToken: 'op-current',
    webhookSecret,
    webhookAllowedHosts: ['hooks.example'],
    dnsLookup: async (host) => {
      if (host === 'hooks.example') {
        return [{ address: '93.184.216.34', family: 4 }];
      }
      throw new Error(`ENOTFOUND ${host}`);
    },
    jobExecutor: async (job) => {
      if (job.payload?.alwaysFail) {
        return { ok: false, status: 500, error: 'boom' };
      }
      const bodyStr = JSON.stringify({ jobId: job.id, workspace: job.workspace, attempt: job.attempts, payload: job.payload });
      const sig = hub.stateStore.signWebhookPayload(bodyStr);
      seenSignatures.push({ bodyStr, sig });
      return { ok: true, status: 200 };
    },
  });
  const addr = await hub.start();
  t.after(async () => {
    await hub.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  // Memory save/upsert + FTS5 pinned ranking + delete
  const m1 = await callTool(baseUrl, 'memory_save', {
    key: 'arch',
    title: 'Architecture Notes',
    content: 'Hybrid VFS uses SHA-256 content-addressed blobs plus SQLite FTS5.',
    tags: ['vfs', 'sqlite'],
    pinned: true,
  });
  assert.equal(m1.result.structuredContent.version, 1);
  const m1v2 = await callTool(baseUrl, 'memory_save', {
    key: 'arch',
    title: 'Architecture Notes v2',
    content: 'Hybrid VFS uses SHA-256 blobs and ZIP packs plus SQLite FTS5.',
    tags: ['vfs', 'zip'],
    pinned: true,
  });
  assert.equal(m1v2.result.structuredContent.version, 2);
  await callTool(baseUrl, 'memory_save', {
    key: 'other',
    title: 'Unpinned Note',
    content: 'Also mentions SQLite search briefly.',
    pinned: false,
  });
  const search = await callTool(baseUrl, 'memory_search', { query: 'sqlite' });
  assert.equal(search.result.structuredContent.count, 2);
  assert.equal(search.result.structuredContent.items[0].key, 'arch');
  await callTool(baseUrl, 'memory_delete', { key: 'other' });
  const searchAfter = await callTool(baseUrl, 'memory_search', { query: 'sqlite' });
  assert.equal(searchAfter.result.structuredContent.count, 1);

  // Scheduler: reject disallowed scheme & host
  const badScheme = await callTool(baseUrl, 'scheduler_enqueue', { target: 'file:///etc/passwd' });
  assert.equal(badScheme.result.isError, true);
  assert.equal(badScheme.result.structuredContent.error.code, 'INVALID_JOB_TARGET');
  const badHost = await callTool(baseUrl, 'scheduler_enqueue', { target: 'https://evil.example/hook' });
  assert.equal(badHost.result.isError, true);
  assert.equal(badHost.result.structuredContent.error.code, 'WEBHOOK_HOST_NOT_ALLOWED');

  // Idempotency key deduplication
  const j1 = await callTool(baseUrl, 'scheduler_enqueue', {
    idempotencyKey: 'deploy-1',
    target: 'https://hooks.example/deploy',
    payload: { env: 'prod' },
    intervalSeconds: 60,
  });
  const j1Dup = await callTool(baseUrl, 'scheduler_enqueue', {
    idempotencyKey: 'deploy-1',
    target: 'https://hooks.example/deploy',
  });
  assert.equal(j1Dup.result.structuredContent.id, j1.result.structuredContent.id);
  assert.equal(j1Dup.result.structuredContent.deduplicated, true);

  // Recurring job tick verifies HMAC signature and reschedules
  const tick1 = await callTool(baseUrl, 'scheduler_tick');
  assert.equal(tick1.result.structuredContent.processed, 1);
  assert.equal(tick1.result.structuredContent.results[0].status, 'rescheduled');
  assert.equal(seenSignatures.length, 1);
  const expectedSig = `sha256=${crypto.createHmac('sha256', webhookSecret).update(seenSignatures[0].bodyStr).digest('hex')}`;
  assert.equal(seenSignatures[0].sig, expectedSig);

  // Cancel recurring job
  const cancelled = await callTool(baseUrl, 'scheduler_cancel', { jobId: j1.result.structuredContent.id });
  assert.equal(cancelled.result.structuredContent.cancelled, true);

  // Failing job backs off then reaches dead_letter
  const failJob = await callTool(baseUrl, 'scheduler_enqueue', {
    target: 'https://hooks.example/fail',
    payload: { alwaysFail: true },
    maxAttempts: 2,
  });
  const attempt1 = await hub.stateStore.tickDueJobs({
    now: new Date(Date.now() + 1000),
    executor: async () => ({ ok: false, status: 500, error: 'boom' }),
  });
  assert.equal(attempt1.results[0].status, 'retry_scheduled');
  const attempt2 = await hub.stateStore.tickDueJobs({
    now: new Date(Date.now() + 60_000),
    executor: async () => ({ ok: false, status: 500, error: 'boom' }),
  });
  assert.equal(attempt2.results[0].status, 'dead_letter');
  const failList = await callTool(baseUrl, 'scheduler_list', { status: 'dead_letter' });
  assert.equal(failList.result.structuredContent.jobs[0].id, failJob.result.structuredContent.id);

  // CMS: project, task leasing conflict, optimistic locking, comment, approval, activity log, brief resource
  const proj = await callTool(baseUrl, 'cms_project_upsert', {
    slug: 'servant-v3',
    title: 'SERVANT V3 Rollout',
    goal: 'Ship companion hub',
  });
  assert.equal(proj.result.structuredContent.slug, 'servant-v3');
  const task = await callTool(baseUrl, 'cms_task_create', {
    projectSlug: 'servant-v3',
    title: 'Verify ZIP mounts',
    priority: 1,
  });
  const taskId = task.result.structuredContent.id;
  const claimed = await callTool(baseUrl, 'cms_task_claim', { taskId, agentId: 'agent-a', leaseSeconds: 120 });
  assert.equal(claimed.result.structuredContent.claimedBy, 'agent-a');
  const leaseConflict = await callTool(baseUrl, 'cms_task_claim', { taskId, agentId: 'agent-b', leaseSeconds: 120 });
  assert.equal(leaseConflict.result.isError, true);
  assert.equal(leaseConflict.result.structuredContent.error.code, 'TASK_LEASED');

  const verConflict = await callTool(baseUrl, 'cms_task_update', { taskId, expectedVersion: 1, status: 'blocked' });
  assert.equal(verConflict.result.isError, true);
  assert.equal(verConflict.result.structuredContent.error.code, 'VERSION_CONFLICT');

  const updated = await callTool(baseUrl, 'cms_task_update', {
    taskId,
    expectedVersion: claimed.result.structuredContent.version,
    status: 'blocked',
  });
  assert.equal(updated.result.structuredContent.status, 'blocked');

  await callTool(baseUrl, 'cms_comment_add', { taskId, author: 'agent-a', body: 'Waiting on review.' });
  const appr = await callTool(baseUrl, 'cms_approval_request', { actionKind: 'deploy', summary: 'Promote V3 container' });
  const briefRes = await rpc(baseUrl, 'resources/read', { uri: 'servant://workspace/default/brief' }, { token: 'op-current' });
  assert.equal(briefRes.status, 200);
  const brief = JSON.parse(briefRes.json.result.contents[0].text);
  assert.equal(brief.projects[0].slug, 'servant-v3');
  assert.equal(brief.openBlockers.length, 1);
  assert.equal(brief.pendingApprovals.length, 1);
  assert.equal(brief.pinnedMemories.length, 1);

  const resolved = await callTool(baseUrl, 'cms_approval_resolve', {
    approvalId: appr.result.structuredContent.id,
    decision: 'approved',
    reason: 'LGTM',
  });
  assert.equal(resolved.result.structuredContent.status, 'approved');

  const activity = await callTool(baseUrl, 'cms_activity_tail', { limit: 5 });
  assert.ok(activity.result.structuredContent.count > 0);
});

test('SSRF guard blocks private, loopback, metadata, IPv6-mapped IPs, credentials, and DNS rebinding', async (t) => {
  // IP classifier coverage
  const blockedIps = [
    '0.0.0.0',
    '10.0.0.1',
    '100.64.0.10',
    '127.0.0.1',
    '127.255.255.254',
    '169.254.169.254',
    '172.16.0.1',
    '172.31.255.254',
    '192.168.1.10',
    '192.0.2.1',
    '224.0.0.1',
    '255.255.255.255',
    '::',
    '::1',
    '[::1]',
    'fc00::1',
    'fd12:3456::1',
    'fe80::1%eth0',
    'ff02::1',
    '::ffff:127.0.0.1',
    '::ffff:169.254.169.254',
    '::ffff:10.0.0.5',
    '64:ff9b::127.0.0.1',
    '2002:7f00:0001::',
  ];
  for (const ip of blockedIps) {
    assert.equal(isBlockedWebhookIp(ip), true, `expected ${ip} to be blocked`);
  }
  const publicIps = ['93.184.216.34', '8.8.8.8', '1.1.1.1', '::ffff:93.184.216.34', '2606:2800:220:1:248:1893:25c8:1946'];
  for (const ip of publicIps) {
    assert.equal(isBlockedWebhookIp(ip), false, `expected ${ip} to be allowed`);
  }

  // Even when allowlisted, private/loopback/metadata/rebound targets are rejected
  const dnsMap = {
    'public.example': [{ address: '93.184.216.34', family: 4 }],
    'private.example': [{ address: '10.0.0.5', family: 4 }],
    'meta.example': [{ address: '169.254.169.254', family: 4 }],
    'v6map.example': [{ address: '::ffff:127.0.0.1', family: 6 }],
    'mixed.example': [
      { address: '93.184.216.34', family: 4 },
      { address: '192.168.1.5', family: 4 },
    ],
  };
  let rebindIp = '93.184.216.34';
  const lookup = async (host) => {
    if (host === 'rebind.example') {
      return [{ address: rebindIp, family: 4 }];
    }
    if (dnsMap[host]) {
      return dnsMap[host];
    }
    throw new Error(`ENOTFOUND ${host}`);
  };

  const allowedHosts = ['public.example', 'private.example', 'meta.example', 'v6map.example', 'mixed.example', 'rebind.example', 'localhost', 'metadata.google.internal', '127.0.0.1', '169.254.169.254', '::1', 'missing.example'];

  await assert.equal(
    await assertSafeWebhookTarget('https://public.example/hook', { allowedHosts, dnsLookup: lookup }),
    'https://public.example/hook'
  );

  for (const blockedUrl of [
    'http://127.0.0.1/hook',
    'http://0x7f000001/hook',
    'http://2130706433/hook',
    'http://169.254.169.254/latest/meta-data/',
    'http://[::1]:8080/hook',
    'http://localhost/hook',
    'http://metadata.google.internal/computeMetadata/v1/',
    'https://user:pass@public.example/hook',
    'https://private.example/hook',
    'https://meta.example/hook',
    'https://v6map.example/hook',
    'https://mixed.example/hook',
  ]) {
    await assert.rejects(
      () => assertSafeWebhookTarget(blockedUrl, { allowedHosts, dnsLookup: lookup }),
      (err) => err instanceof StoreError && ['WEBHOOK_TARGET_BLOCKED', 'INVALID_JOB_TARGET'].includes(err.code),
      `expected ${blockedUrl} to be rejected`
    );
  }

  await assert.rejects(
    () => assertSafeWebhookTarget('https://missing.example/hook', { allowedHosts, dnsLookup: lookup }),
    (err) => err instanceof StoreError && err.code === 'WEBHOOK_DNS_FAILED'
  );

  // Direct store enqueue rejects literal private IP; DNS rebinding is caught at tickDueJobs time
  const dir = makeTempDir();
  const store = new AgentStateStore({
    dataDir: dir,
    webhookAllowedHosts: allowedHosts,
    dnsLookup: lookup,
  });
  t.after(() => {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  assert.throws(
    () => store.enqueueJob({ target: 'http://169.254.169.254/latest/meta-data/' }),
    (err) => err instanceof StoreError && err.code === 'WEBHOOK_TARGET_BLOCKED'
  );

  // Enqueue while host resolves to public IP, then simulate DNS rebinding to loopback before tick
  rebindIp = '93.184.216.34';
  const job = store.enqueueJob({
    target: 'https://rebind.example/hook',
    payload: { hello: 'world' },
    maxAttempts: 1,
  });
  assert.equal(job.status, 'pending');

  rebindIp = '127.0.0.1';
  const tickOut = await store.tickDueJobs({ now: new Date(Date.now() + 1000) });
  assert.equal(tickOut.processed, 1);
  assert.equal(tickOut.results[0].ok, false);
  assert.equal(tickOut.results[0].status, 'dead_letter');
  assert.match(tickOut.results[0].error || '', /blocked IP/i);
});

function createMockRequestImpl({ statusCode = 200, headers = {}, onRequest = null } = {}) {
  return (options, callback) => {
    const req = new EventEmitter();
    const chunks = [];
    req.write = (chunk) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      return true;
    };
    req.destroy = (err) => {
      if (err) {
        process.nextTick(() => req.emit('error', err));
      }
    };
    req.end = () => {
      const body = Buffer.concat(chunks).toString('utf8');
      if (typeof onRequest === 'function') {
        onRequest(options, body);
      }
      const res = new EventEmitter();
      res.statusCode = statusCode;
      res.headers = headers;
      res.resume = () => {
        process.nextTick(() => res.emit('end'));
      };
      process.nextTick(() => callback(res));
    };
    return req;
  };
}

test('outbound webhook dispatch pins resolved IP, preserves Host header and TLS SNI, blocks redirects, and enforces allowlist', async (t) => {
  // 1. resolvePinnedWebhookTarget validates DNS, rejects zone IDs, and skips DNS for public literal IPs
  let dnsCalls = 0;
  const flippingLookup = async (host) => {
    dnsCalls += 1;
    if (host === 'zone.example') {
      return [{ address: '93.184.216.34%eth0', family: 4 }];
    }
    if (host === 'badip.example') {
      return [{ address: 'not-an-ip', family: 4 }];
    }
    // First call returns public IP; any subsequent call simulates mid-flight DNS rebinding to loopback
    return [{ address: dnsCalls === 1 ? '93.184.216.34' : '127.0.0.1', family: 4 }];
  };

  await assert.rejects(
    () => resolvePinnedWebhookTarget('https://zone.example/hook', { allowedHosts: ['zone.example'], dnsLookup: flippingLookup }),
    (err) => err instanceof StoreError && err.code === 'WEBHOOK_TARGET_BLOCKED'
  );
  await assert.rejects(
    () => resolvePinnedWebhookTarget('https://badip.example/hook', { allowedHosts: ['badip.example'], dnsLookup: flippingLookup }),
    (err) => err instanceof StoreError && err.code === 'WEBHOOK_TARGET_BLOCKED'
  );

  // Disallowed host fails before DNS or request execution
  let requestInvoked = false;
  dnsCalls = 0;
  await assert.rejects(
    () => dispatchPinnedWebhook('https://evil.example/hook', {
      allowedHosts: ['hooks.example'],
      dnsLookup: flippingLookup,
      requestImpl: createMockRequestImpl({
        onRequest: () => { requestInvoked = true; },
      }),
    }),
    (err) => err instanceof StoreError && err.code === 'WEBHOOK_HOST_NOT_ALLOWED'
  );
  assert.equal(dnsCalls, 0);
  assert.equal(requestInvoked, false);

  // 2. DNS resolves exactly once; connect options pin validated IP while preserving Host and TLS SNI
  let capturedOpts = null;
  let capturedBody = '';
  dnsCalls = 0;
  const dispatchRes = await dispatchPinnedWebhook('https://hooks.example:8443/deploy?v=1', {
    allowedHosts: ['hooks.example'],
    dnsLookup: flippingLookup,
    headers: {
      'Content-Type': 'application/json',
      host: 'spoofed.example', // Must be overridden by original parsed.host
      'X-Custom': 'ok',
    },
    body: JSON.stringify({ event: 'release' }),
    requestImpl: createMockRequestImpl({
      statusCode: 204,
      onRequest: (opts, body) => {
        capturedOpts = opts;
        capturedBody = body;
      },
    }),
  });
  assert.equal(dispatchRes.ok, true);
  assert.equal(dispatchRes.status, 204);
  assert.equal(dispatchRes.redirect, 'error');
  assert.equal(dnsCalls, 1, 'DNS must only be resolved once to eliminate rebinding window');
  assert.equal(capturedOpts.hostname, '93.184.216.34');
  assert.equal(capturedOpts.family, 4);
  assert.equal(capturedOpts.port, 8443);
  assert.equal(capturedOpts.path, '/deploy?v=1');
  assert.equal(capturedOpts.agent, false);
  assert.equal(capturedOpts.headers.Host, 'hooks.example:8443');
  assert.equal(capturedOpts.headers.host, undefined);
  assert.equal(capturedOpts.headers['X-Custom'], 'ok');
  assert.equal(capturedOpts.servername, 'hooks.example');
  assert.equal(capturedBody, '{"event":"release"}');

  // Verify pinned lookup callback never falls back to system DNS and handles single/all/family mismatch
  const singleLookup = await new Promise((resolve, reject) => {
    capturedOpts.lookup('hooks.example', {}, (err, address, family) => (err ? reject(err) : resolve({ address, family })));
  });
  assert.deepEqual(singleLookup, { address: '93.184.216.34', family: 4 });

  const allLookup = await new Promise((resolve, reject) => {
    capturedOpts.lookup('hooks.example', { all: true }, (err, records) => (err ? reject(err) : resolve(records)));
  });
  assert.deepEqual(allLookup, [{ address: '93.184.216.34', family: 4 }]);

  await assert.rejects(
    () => new Promise((resolve, reject) => {
      capturedOpts.lookup('hooks.example', { family: 6 }, (err, addr) => (err ? reject(err) : resolve(addr)));
    }),
    (err) => err?.code === 'ENOTFOUND'
  );

  // 3. Literal IPv6 HTTPS skips DNS and omits TLS SNI per RFC 6066 while preserving bracketed Host
  let v6Opts = null;
  let v6DnsCalled = false;
  await dispatchPinnedWebhook('https://[2606:2800:220:1:248:1893:25c8:1946]:8443/hook', {
    allowedHosts: ['2606:2800:220:1:248:1893:25c8:1946'],
    dnsLookup: async () => {
      v6DnsCalled = true;
      return [{ address: '93.184.216.34', family: 4 }];
    },
    body: '{}',
    requestImpl: createMockRequestImpl({
      statusCode: 200,
      onRequest: (opts) => { v6Opts = opts; },
    }),
  });
  assert.equal(v6DnsCalled, false);
  assert.equal(v6Opts.hostname, '2606:2800:220:1:248:1893:25c8:1946');
  assert.equal(v6Opts.family, 6);
  assert.equal(v6Opts.headers.Host, '[2606:2800:220:1:248:1893:25c8:1946]:8443');
  assert.equal('servername' in v6Opts, false);

  // 4. Real local HTTP server test verifies TCP connect pinning, Host header preservation, and redirect rejection
  const received = [];
  let redirectTargetHit = false;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      received.push({
        method: req.method,
        url: req.url,
        host: req.headers.host,
        sig: req.headers['x-servant-signature'],
        body: Buffer.concat(chunks).toString('utf8'),
      });
      if (req.url === '/redirect-source') {
        res.writeHead(302, { Location: `http://127.0.0.1:${server.address().port}/redirect-target` });
        res.end();
        return;
      }
      if (req.url === '/redirect-target') {
        redirectTargetHit = true;
        res.writeHead(200);
        res.end('should-not-hit');
        return;
      }
      if (req.url === '/fail') {
        res.writeHead(500);
        res.end('err');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"received":true}');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const port = server.address().port;

  const okResp = await sendPinnedWebhookRequest(
    {
      url: `http://hooks.example:${port}/webhook`,
      parsed: new URL(`http://hooks.example:${port}/webhook`),
      hostname: 'hooks.example',
      hostHeader: `hooks.example:${port}`,
      isLiteralIp: false,
      pinnedAddress: '127.0.0.1',
      pinnedFamily: 4,
    },
    {
      headers: { 'Content-Type': 'application/json', 'X-Servant-Signature': 'sha256=abc' },
      body: '{"ok":1}',
    }
  );
  assert.equal(okResp.ok, true);
  assert.equal(okResp.status, 200);
  assert.equal(received[0].host, `hooks.example:${port}`);
  assert.equal(received[0].sig, 'sha256=abc');
  assert.equal(received[0].body, '{"ok":1}');

  await assert.rejects(
    () => sendPinnedWebhookRequest(
      {
        url: `http://hooks.example:${port}/redirect-source`,
        parsed: new URL(`http://hooks.example:${port}/redirect-source`),
        hostname: 'hooks.example',
        hostHeader: `hooks.example:${port}`,
        isLiteralIp: false,
        pinnedAddress: '127.0.0.1',
        pinnedFamily: 4,
      },
      { body: '{}' }
    ),
    (err) => err instanceof StoreError && err.code === 'WEBHOOK_REDIRECT_BLOCKED'
  );
  assert.equal(redirectTargetHit, false, 'redirect target must never be requested');

  const failResp = await sendPinnedWebhookRequest(
    {
      url: `http://hooks.example:${port}/fail`,
      parsed: new URL(`http://hooks.example:${port}/fail`),
      hostname: 'hooks.example',
      hostHeader: `hooks.example:${port}`,
      isLiteralIp: false,
      pinnedAddress: '127.0.0.1',
      pinnedFamily: 4,
    },
    { body: '{}' }
  );
  assert.equal(failResp.ok, false);
  assert.equal(failResp.status, 500);

  // 5. AgentStateStore.tickDueJobs end-to-end uses pinned dispatch with HMAC signature and blocks 3xx
  const dir = makeTempDir();
  const webhookSecret = 'whsec_pin_test_456';
  let storeDnsCalls = 0;
  let storeReqOpts = null;
  let storeReqBody = '';
  let mockStatus = 200;
  const store = new AgentStateStore({
    dataDir: dir,
    webhookSecret,
    webhookAllowedHosts: ['hooks.example'],
    dnsLookup: async () => {
      storeDnsCalls += 1;
      return [{ address: storeDnsCalls === 1 ? '93.184.216.34' : '127.0.0.1', family: 4 }];
    },
    webhookRequestImpl: (opts, cb) => createMockRequestImpl({
      statusCode: mockStatus,
      onRequest: (o, b) => {
        storeReqOpts = o;
        storeReqBody = b;
      },
    })(opts, cb),
  });
  t.after(() => {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  store.enqueueJob({ target: 'https://hooks.example/events', payload: { ping: true }, maxAttempts: 1 });
  const tickOk = await store.tickDueJobs({ now: new Date(Date.now() + 1000) });
  assert.equal(tickOk.processed, 1);
  assert.equal(tickOk.results[0].ok, true);
  assert.equal(tickOk.results[0].status, 'completed');
  assert.equal(storeDnsCalls, 1);
  assert.equal(storeReqOpts.hostname, '93.184.216.34');
  assert.equal(storeReqOpts.headers.Host, 'hooks.example');
  assert.equal(storeReqOpts.servername, 'hooks.example');
  const expectedSig = `sha256=${crypto.createHmac('sha256', webhookSecret).update(storeReqBody).digest('hex')}`;
  assert.equal(storeReqOpts.headers['X-Servant-Signature'], expectedSig);

  // Redirect returned during tickDueJobs fails job as dead_letter
  storeDnsCalls = 0;
  mockStatus = 301;
  store.enqueueJob({ target: 'https://hooks.example/moved', payload: { ping: true }, maxAttempts: 1 });
  const tickRedir = await store.tickDueJobs({ now: new Date(Date.now() + 2000) });
  assert.equal(tickRedir.processed, 1);
  assert.equal(tickRedir.results[0].ok, false);
  assert.equal(tickRedir.results[0].status, 'dead_letter');
  assert.match(tickRedir.results[0].error || '', /redirect blocked/i);
});

test('magic-byte detector identifies multimedia, active web markup, and executable signatures', () => {
  assert.equal(detectMimeFromMagicBytes(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13])), 'image/png');
  assert.equal(detectMimeFromMagicBytes(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10])), 'image/jpeg');
  assert.equal(detectMimeFromMagicBytes(Buffer.from('GIF89a\x01\x00\x01\x00')), 'image/gif');
  assert.equal(detectMimeFromMagicBytes(Buffer.from('RIFF\x00\x00\x00\x00WEBP')), 'image/webp');
  assert.equal(detectMimeFromMagicBytes(Buffer.from('RIFF\x00\x00\x00\x00WAVE')), 'audio/wav');
  assert.equal(detectMimeFromMagicBytes(Buffer.from('%PDF-1.7\n')), 'application/pdf');
  assert.equal(detectMimeFromMagicBytes(Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00])), 'application/zip');
  assert.equal(detectMimeFromMagicBytes(Buffer.from([0x1f, 0x8b, 0x08, 0x00])), 'application/gzip');
  assert.equal(detectMimeFromMagicBytes(Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f])), 'video/webm');
  assert.equal(detectMimeFromMagicBytes(Buffer.from('OggS\x00\x02')), 'audio/ogg');
  assert.equal(detectMimeFromMagicBytes(Buffer.from('fLaC\x00\x00')), 'audio/flac');
  assert.equal(detectMimeFromMagicBytes(Buffer.from('ID3\x04\x00')), 'audio/mpeg');
  assert.equal(detectMimeFromMagicBytes(Buffer.from([0, 0, 0, 24, ...Buffer.from('ftypisom')])), 'video/mp4');
  assert.equal(detectMimeFromMagicBytes(Buffer.from([0, 0, 0, 24, ...Buffer.from('ftypavif')])), 'image/avif');
  assert.equal(detectMimeFromMagicBytes(Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02])), 'application/x-elf');
  assert.equal(detectMimeFromMagicBytes(Buffer.from([0x4d, 0x5a, 0x90, 0x00])), 'application/x-msdownload');
  assert.equal(detectMimeFromMagicBytes(Buffer.from('<!doctype html><html></html>')), 'text/html');
  assert.equal(detectMimeFromMagicBytes(Buffer.from('\uFEFF  <svg xmlns="http://www.w3.org/2000/svg"></svg>')), 'image/svg+xml');
  assert.equal(detectMimeFromMagicBytes(Buffer.from('plain markdown text')), null);
});

test('streaming /vfs/upload enforces auth, magic bytes, checksums, quotas, and cleans staging temp files', async (t) => {
  const dir = makeTempDir();
  const hub = createAgentHubServer({
    dataDir: dir,
    port: 0,
    mcpToken: 'op-current',
    mcpReadonlyToken: 'ro-token',
    signingSecret: 'media-sign-secret',
    workspaceQuotaBytes: 4096,
    maxFileBytes: 2048,
  });
  const addr = await hub.start();
  t.after(async () => {
    await hub.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const stagingDir = path.join(dir, 'vfs', 'staging');

  const pngBytes = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.alloc(64, 0x22),
  ]);
  const pngSha = crypto.createHash('sha256').update(pngBytes).digest('hex');

  // Auth: missing token -> 401; readonly token -> 403
  const unauth = await fetch(`${baseUrl}/vfs/upload?path=images/a.png`, { method: 'POST', body: pngBytes });
  assert.equal(unauth.status, 401);
  const roUpload = await fetch(`${baseUrl}/vfs/upload?path=images/a.png`, {
    method: 'POST',
    headers: { Authorization: 'Bearer ro-token', 'Content-Type': 'image/png' },
    body: pngBytes,
  });
  assert.equal(roUpload.status, 403);
  assert.equal((await roUpload.json()).error.code, 'READ_ONLY_TOKEN');

  // Valid streaming PNG upload with expected SHA-256 verification
  const okResp = await fetch(`${baseUrl}/vfs/upload?workspace=proj1&path=images/hero.png&tags=hero,banner&sha256=${pngSha}`, {
    method: 'POST',
    headers: { Authorization: 'Bearer op-current', 'Content-Type': 'image/png' },
    body: pngBytes,
  });
  assert.equal(okResp.status, 201);
  const okBody = await okResp.json();
  assert.equal(okBody.blobHash, pngSha);
  assert.equal(okBody.detectedMime, 'image/png');
  assert.equal(okBody.magicVerified, true);
  assert.equal(okBody.deduplicated, false);
  assert.ok(okBody.downloadUrl);

  // Auto-signed download delivers immutable cache, ETag, nosniff, attachment, and Range 206
  const dlResp = await fetch(`${baseUrl}${okBody.downloadUrl}`, { headers: { Range: 'bytes=0-7' } });
  assert.equal(dlResp.status, 206);
  assert.equal(dlResp.headers.get('cache-control'), 'private, max-age=31536000, immutable');
  assert.equal(dlResp.headers.get('etag'), `"sha256-${pngSha}"`);
  assert.equal(dlResp.headers.get('x-content-type-options'), 'nosniff');
  assert.match(dlResp.headers.get('content-disposition') || '', /^attachment;/);
  assert.deepEqual(Buffer.from(await dlResp.arrayBuffer()), pngBytes.subarray(0, 8));

  // Signed download with spoofed active MIME param downgrades to application/octet-stream
  const svgSigned = hub.vfsStore.signDownloadUrl({
    workspace: 'proj1',
    blobHash: pngSha,
    mimeType: 'image/svg+xml',
    fileName: 'evil.svg',
    ttlSeconds: 60,
  });
  const downgradedResp = await fetch(`${baseUrl}${svgSigned.url}`);
  assert.equal(downgradedResp.status, 200);
  assert.equal(downgradedResp.headers.get('content-type'), 'application/octet-stream');

  // Deduplicated second upload returns 200 with deduplicated=true
  const dupResp = await fetch(`${baseUrl}/vfs/upload?workspace=proj2&path=images/copy.png`, {
    method: 'PUT',
    headers: { Authorization: 'Bearer op-current', 'Content-Type': 'application/octet-stream' },
    body: pngBytes,
  });
  assert.equal(dupResp.status, 200);
  assert.equal((await dupResp.json()).deduplicated, true);

  // Bad SHA-256 rejected with CHECKSUM_MISMATCH
  const badHashResp = await fetch(`${baseUrl}/vfs/upload?workspace=proj1&path=images/bad.png&sha256=${'0'.repeat(64)}`, {
    method: 'POST',
    headers: { Authorization: 'Bearer op-current', 'Content-Type': 'image/png' },
    body: pngBytes,
  });
  assert.equal(badHashResp.status, 400);
  assert.equal((await badHashResp.json()).error.code, 'CHECKSUM_MISMATCH');

  // Spoofed MIME (JPEG bytes claiming image/png) rejected with 415 MIME_MISMATCH
  const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
  const spoofResp = await fetch(`${baseUrl}/vfs/upload?workspace=proj1&path=images/spoof.png`, {
    method: 'POST',
    headers: { Authorization: 'Bearer op-current', 'Content-Type': 'image/png' },
    body: jpegBytes,
  });
  assert.equal(spoofResp.status, 415);
  assert.equal((await spoofResp.json()).error.code, 'MIME_MISMATCH');

  // Active HTML/SVG & executable uploads blocked with 415
  const svgResp = await fetch(`${baseUrl}/vfs/upload?workspace=proj1&path=docs/xss.svg`, {
    method: 'POST',
    headers: { Authorization: 'Bearer op-current', 'Content-Type': 'image/svg+xml' },
    body: Buffer.from('<svg onload="alert(1)"></svg>'),
  });
  assert.equal(svgResp.status, 415);
  assert.equal((await svgResp.json()).error.code, 'ACTIVE_CONTENT_BLOCKED');

  const htmlDisguised = await fetch(`${baseUrl}/vfs/upload?workspace=proj1&path=docs/note.txt`, {
    method: 'POST',
    headers: { Authorization: 'Bearer op-current', 'Content-Type': 'text/plain' },
    body: Buffer.from('<!doctype html><script>alert(1)</script>'),
  });
  assert.equal(htmlDisguised.status, 415);
  assert.equal((await htmlDisguised.json()).error.code, 'ACTIVE_CONTENT_BLOCKED');

  const elfResp = await fetch(`${baseUrl}/vfs/upload?workspace=proj1&path=bin/tool.bin`, {
    method: 'POST',
    headers: { Authorization: 'Bearer op-current', 'Content-Type': 'application/octet-stream' },
    body: Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]),
  });
  assert.equal(elfResp.status, 415);
  assert.equal((await elfResp.json()).error.code, 'EXECUTABLE_REJECTED');

  // Oversized streaming upload rejected with 413 FILE_TOO_LARGE
  const tooBig = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(2500, 0x41)]);
  const bigResp = await fetch(`${baseUrl}/vfs/upload?workspace=proj1&path=docs/huge.pdf`, {
    method: 'POST',
    headers: { Authorization: 'Bearer op-current', 'Content-Type': 'application/pdf' },
    body: tooBig,
  });
  assert.equal(bigResp.status, 413);
  assert.equal((await bigResp.json()).error.code, 'FILE_TOO_LARGE');

  // Staging directory must have zero leaked .tmp files after rejections
  assert.deepEqual(fs.readdirSync(stagingDir), []);
});

test('parseImageDimensions extracts width and height for PNG, GIF, JPEG, and WebP', () => {
  // PNG 320x240
  const png = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0);
  png.writeUInt32BE(13, 8);
  png.write('IHDR', 12, 'ascii');
  png.writeUInt32BE(320, 16);
  png.writeUInt32BE(240, 20);
  assert.deepEqual(parseImageDimensions(png), { width: 320, height: 240 });

  // GIF 640x480
  const gif = Buffer.alloc(10);
  gif.write('GIF89a', 0, 'ascii');
  gif.writeUInt16LE(640, 6);
  gif.writeUInt16LE(480, 8);
  assert.deepEqual(parseImageDimensions(gif), { width: 640, height: 480 });

  // JPEG SOF0 1280x720 (preceded by an APP0 segment)
  const jpeg = Buffer.from([
    0xff, 0xd8,
    0xff, 0xe0, 0x00, 0x06, 0x4a, 0x46, 0x49, 0x46,
    0xff, 0xc0, 0x00, 0x11, 0x08,
    0x02, 0xd0, // height = 720
    0x05, 0x00, // width = 1280
    0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
  ]);
  assert.deepEqual(parseImageDimensions(jpeg), { width: 1280, height: 720 });

  // WebP VP8X 800x600
  const webpX = Buffer.alloc(30);
  webpX.write('RIFF', 0, 'ascii');
  webpX.write('WEBP', 8, 'ascii');
  webpX.write('VP8X', 12, 'ascii');
  const wMinus = 800 - 1;
  const hMinus = 600 - 1;
  webpX[24] = wMinus & 0xff;
  webpX[25] = (wMinus >> 8) & 0xff;
  webpX[26] = (wMinus >> 16) & 0xff;
  webpX[27] = hMinus & 0xff;
  webpX[28] = (hMinus >> 8) & 0xff;
  webpX[29] = (hMinus >> 16) & 0xff;
  assert.deepEqual(parseImageDimensions(webpX), { width: 800, height: 600 });

  // WebP VP8L 100x50
  const webpL = Buffer.alloc(25);
  webpL.write('RIFF', 0, 'ascii');
  webpL.write('WEBP', 8, 'ascii');
  webpL.write('VP8L', 12, 'ascii');
  webpL[20] = 0x2f;
  const wm = 99;
  const hm = 49;
  webpL[21] = wm & 0xff;
  webpL[22] = ((wm >> 8) & 0x3f) | ((hm & 0x03) << 6);
  webpL[23] = (hm >> 2) & 0xff;
  webpL[24] = (hm >> 10) & 0x0f;
  assert.deepEqual(parseImageDimensions(webpL), { width: 100, height: 50 });

  // Unknown buffer
  assert.equal(parseImageDimensions(Buffer.from('not an image')), null);
});

test('S3CompatibleDriver signs deterministic SigV4 URLs, hides secrets, and blocks unsafe endpoints', () => {
  assert.throws(
    () => resolveStorageDriver({ S3_ENDPOINT: 'https://r2.example.com', S3_BUCKET: 'media' }),
    (err) => err instanceof StorageDriverError && err.code === 'S3_PARTIAL_CONFIG'
  );
  assert.throws(
    () => new S3CompatibleDriver({
      endpoint: 'http://127.0.0.1:9000',
      bucket: 'media',
      accessKeyId: 'key',
      secretAccessKey: 'secret',
    }),
    (err) => err instanceof StorageDriverError && err.code === 'INVALID_S3_ENDPOINT'
  );
  assert.throws(
    () => new S3CompatibleDriver({
      endpoint: 'https://169.254.169.254',
      bucket: 'media',
      accessKeyId: 'key',
      secretAccessKey: 'secret',
    }),
    (err) => err instanceof StorageDriverError && err.code === 'S3_ENDPOINT_BLOCKED'
  );

  const driver = new S3CompatibleDriver({
    endpoint: 'https://s3.us-east-1.amazonaws.com',
    bucket: 'servant-media',
    region: 'us-east-1',
    accessKeyId: 'AKIAEXAMPLE',
    secretAccessKey: 'SECRETEXAMPLEKEY',
    forcePathStyle: true,
  });

  const info = driver.getInfo();
  assert.equal(info.driver, 's3');
  assert.equal(info.presignSupported, true);
  assert.equal('accessKeyId' in info, false);
  assert.equal('secretAccessKey' in info, false);

  const fixedNow = new Date('2026-12-30T12:00:00.000Z');
  const hash = 'a'.repeat(64);
  const put1 = driver.presignPutUrl({ blobHash: hash, expiresSeconds: 300, now: fixedNow });
  const put2 = driver.presignPutUrl({ blobHash: hash, expiresSeconds: 300, now: fixedNow });
  assert.equal(put1.url, put2.url);
  assert.equal(put1.method, 'PUT');
  assert.match(put1.url, /X-Amz-Algorithm=AWS4-HMAC-SHA256/);
  assert.match(put1.url, /X-Amz-Date=20261230T120000Z/);
  assert.match(put1.url, /X-Amz-Signature=[a-f0-9]{64}$/);

  const getUrl = driver.presignGetUrl({
    blobHash: hash,
    fileName: 'hero photo.png',
    responseContentType: 'image/png',
    expiresSeconds: 120,
    now: fixedNow,
  });
  assert.equal(getUrl.method, 'GET');
  assert.match(getUrl.url, /response-content-disposition=attachment/);
  assert.match(getUrl.url, /X-Amz-Signature=[a-f0-9]{64}$/);
});

test('REST media lifecycle, two-phase GC, job replay, and ServantClient SDK work end-to-end', async (t) => {
  const dir = makeTempDir();
  const webhookSecret = 'whsec_sdk_789';
  const hub = createAgentHubServer({
    dataDir: dir,
    port: 0,
    mcpToken: 'op-current',
    mcpReadonlyToken: 'ro-token',
    signingSecret: 'sdk-sign-secret',
    webhookSecret,
    webhookAllowedHosts: ['hooks.example'],
    dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
  });
  const addr = await hub.start();
  t.after(async () => {
    await hub.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const opClient = new ServantClient({ hubUrl: baseUrl, hubToken: 'op-current' });
  const roClient = new ServantClient({ hubUrl: baseUrl, hubToken: 'ro-token' });

  // Root advertises new REST endpoints
  const rootInfo = await (await fetch(`${baseUrl}/`)).json();
  assert.equal(rootInfo.endpoints.vfsGc, '/vfs/gc');
  assert.equal(rootInfo.endpoints.vfsPresignUpload, '/vfs/presign-upload');
  assert.equal(rootInfo.endpoints.schedulerReplay, '/scheduler/jobs/:id/replay');

  // Storage info defaults to local-cas and presign falls back cleanly
  const storageInfo = await roClient.getStorageInfo();
  assert.equal(storageInfo.driver, 'local-cas');
  assert.equal(storageInfo.presignSupported, false);

  const presignFallback = await opClient.presignUpload({
    workspace: 'acme',
    path: 'images/banner.png',
    mimeType: 'image/png',
  });
  assert.equal(presignFallback.driver, 'local-cas');
  assert.equal(presignFallback.presignSupported, false);
  assert.match(presignFallback.uploadUrl, /^\/vfs\/upload\?/);

  // Readonly blocked from mutations
  await assert.rejects(
    () => roClient.collectGarbage({ dryRun: true }),
    (err) => err.status === 403 && err.code === 'READ_ONLY_TOKEN'
  );
  await assert.rejects(
    () => roClient.deleteMedia({ workspace: 'acme', path: 'images/banner.png' }),
    (err) => err.status === 403 && err.code === 'READ_ONLY_TOKEN'
  );

  // Upload a valid PNG with embedded 120x80 dimensions
  const png = Buffer.alloc(32);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0);
  png.writeUInt32BE(13, 8);
  png.write('IHDR', 12, 'ascii');
  png.writeUInt32BE(120, 16);
  png.writeUInt32BE(80, 20);

  const uploaded = await opClient.uploadMedia({
    workspace: 'acme',
    path: 'images/banner.png',
    data: png,
    mimeType: 'image/png',
    tags: ['banner'],
  });
  assert.equal(uploaded.width, 120);
  assert.equal(uploaded.height, 80);

  // Share the same blob in another workspace; deleting only one must preserve the blob under GC
  await opClient.uploadMedia({
    workspace: 'other',
    path: 'images/shared.png',
    data: png,
    mimeType: 'image/png',
  });

  const listed = await roClient.listMedia({ workspace: 'acme' });
  assert.equal(listed.files.length, 1);
  assert.equal(listed.files[0].width, 120);
  assert.equal(listed.files[0].height, 80);

  await opClient.deleteMedia({ workspace: 'acme', path: 'images/banner.png' });
  const gcShared = await opClient.collectGarbage({ graceDays: 0, dryRun: false });
  assert.equal(gcShared.deletedBlobCount, 0);
  assert.equal(fs.existsSync(hub.vfsStore.blobPathForHash(uploaded.blobHash)), true);

  // Delete second reference, backdate deleted_at, verify dryRun preview then actual GC purge
  await opClient.deleteMedia({ workspace: 'other', path: 'images/shared.png' });
  const oldIso = new Date(Date.now() - 10 * 86_400_000).toISOString();
  hub.stateStore.db
    .prepare('UPDATE vfs_files SET deleted_at = ? WHERE blob_hash = ?')
    .run(oldIso, uploaded.blobHash);

  const gcPreview = await opClient.collectGarbage({ graceDays: 7, dryRun: true });
  assert.equal(gcPreview.dryRun, true);
  assert.equal(gcPreview.candidateBlobCount, 1);
  assert.equal(gcPreview.deletedBlobCount, 0);
  assert.equal(fs.existsSync(hub.vfsStore.blobPathForHash(uploaded.blobHash)), true);

  const gcRun = await opClient.collectGarbage({ graceDays: 7, dryRun: false });
  assert.equal(gcRun.deletedBlobCount, 1);
  assert.equal(gcRun.purgedRowCount, 2);
  assert.equal(fs.existsSync(hub.vfsStore.blobPathForHash(uploaded.blobHash)), false);

  // Orphan blob older than grace window is also collected
  const orphanHash = 'b'.repeat(64);
  const orphanPath = hub.vfsStore.blobPathForHash(orphanHash);
  fs.mkdirSync(path.dirname(orphanPath), { recursive: true });
  fs.writeFileSync(orphanPath, Buffer.from('orphan-data'));
  const oldDate = new Date(Date.now() - 10 * 86_400_000);
  fs.utimesSync(orphanPath, oldDate, oldDate);
  const gcOrphan = await opClient.collectGarbage({ graceDays: 7, dryRun: false });
  assert.equal(gcOrphan.deletedBlobCount, 1);
  assert.equal(fs.existsSync(orphanPath), false);

  // Scheduler dead_letter replay preserves job ID and job_runs history
  const job = await opClient.callHubTool('scheduler_enqueue', {
    workspace: 'acme',
    target: 'https://hooks.example/event',
    payload: { evt: 'sync' },
    maxAttempts: 1,
  });
  await hub.stateStore.tickDueJobs({
    now: new Date(Date.now() + 1000),
    executor: async () => ({ ok: false, status: 502, error: 'upstream down' }),
  });

  const deadJobs = await roClient.listJobs({ workspace: 'acme', status: 'dead_letter' });
  assert.equal(deadJobs.count, 1);
  assert.equal(deadJobs.jobs[0].id, job.id);

  await assert.rejects(
    () => roClient.replayJob({ workspace: 'acme', jobId: job.id }),
    (err) => err.status === 403 && err.code === 'READ_ONLY_TOKEN'
  );

  const replayed = await opClient.replayJob({ workspace: 'acme', jobId: job.id });
  assert.equal(replayed.id, job.id);
  assert.equal(replayed.status, 'pending');
  assert.equal(replayed.attempts, 0);
  assert.equal(replayed.replayedFrom, 'dead_letter');
  assert.equal(replayed.previousRunCount, 1);

  // Re-tick succeeds and subsequent replay is rejected with 409 JOB_NOT_REPLAYABLE
  await hub.stateStore.tickDueJobs({
    now: new Date(Date.now() + 2000),
    executor: async () => ({ ok: true, status: 200 }),
  });
  await assert.rejects(
    () => opClient.replayJob({ workspace: 'acme', jobId: job.id }),
    (err) => err.status === 409 && err.code === 'JOB_NOT_REPLAYABLE'
  );

  // verifyServantWebhook constant-time HMAC check
  const rawBody = JSON.stringify({ event: 'ok' });
  const sig = hub.stateStore.signWebhookPayload(rawBody);
  assert.equal(verifyServantWebhook(rawBody, sig, webhookSecret), true);
  assert.equal(verifyServantWebhook(rawBody, `${sig.slice(0, -1)}x`, webhookSecret), false);
  assert.equal(verifyServantWebhook(rawBody, sig, 'wrong-secret'), false);
});

test('POST /vfs/presign-upload returns AWS SigV4 presigned URL when S3CompatibleDriver is active', async (t) => {
  const dir = makeTempDir();
  const s3Driver = new S3CompatibleDriver({
    endpoint: 'https://r2.example.com',
    bucket: 'servant-bucket',
    region: 'auto',
    accessKeyId: 'KEY123',
    secretAccessKey: 'SECRET456',
  });
  const hub = createAgentHubServer({
    dataDir: dir,
    port: 0,
    mcpToken: 'op-current',
    storageDriver: s3Driver,
  });
  const addr = await hub.start();
  t.after(async () => {
    await hub.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const client = new ServantClient({ hubUrl: baseUrl, hubToken: 'op-current' });

  const info = await client.getStorageInfo();
  assert.equal(info.driver, 's3');
  assert.equal(info.bucket, 'servant-bucket');
  assert.equal('secretAccessKey' in info, false);

  const presigned = await client.presignUpload({
    workspace: 'acme',
    path: 'videos/demo.mp4',
    mimeType: 'video/mp4',
    sha256: 'c'.repeat(64),
  });
  assert.equal(presigned.driver, 's3');
  assert.equal(presigned.presignSupported, true);
  assert.equal(presigned.uploadMethod, 'PUT');
  assert.match(presigned.uploadUrl, /X-Amz-Signature=[a-f0-9]{64}$/);
  assert.match(presigned.objectKey, /^staging\/acme\/[0-9a-f-]{36}-demo\.mp4$/);

  // Active web MIME still rejected before presigning
  await assert.rejects(
    () => client.presignUpload({
      workspace: 'acme',
      path: 'docs/xss.svg',
      mimeType: 'image/svg+xml',
    }),
    (err) => err.status === 415 && err.code === 'ACTIVE_CONTENT_BLOCKED'
  );
});

test('MOBANT sync parity: vfs_changes, batch stat/presign, revocable shares, quotas & toolsSchemaHash', async (t) => {
  const dir = makeTempDir();
  const hub = createAgentHubServer({
    dataDir: dir,
    port: 0,
    mcpToken: 'op-current',
    mcpReadonlyToken: 'ro-token',
    signingSecret: 'mobant-share-secret',
    maxFileBytes: 10 * 1024 * 1024,
    workspaceQuotaBytes: 50 * 1024 * 1024,
  });
  const addr = await hub.start();
  t.after(async () => {
    await hub.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  // Quotas resource & consistent toolsSchemaHash
  const health = await (await fetch(`${baseUrl}/health`)).json();
  const quotasRes = await rpc(baseUrl, 'resources/read', { uri: 'servant://hub/quotas' }, { token: 'ro-token' });
  assert.equal(quotasRes.status, 200);
  const quotas = JSON.parse(quotasRes.json.result.contents[0].text);
  assert.equal(quotas.maxSingleFileBytes, 10 * 1024 * 1024);
  assert.equal(quotas.max_single_file_bytes, 10 * 1024 * 1024);
  assert.equal(quotas.workspaceQuotaBytes, 50 * 1024 * 1024);
  assert.ok(Array.isArray(quotas.disallowedExtensions) && quotas.disallowedExtensions.includes('.php'));
  assert.equal(quotas.syncCapabilities.deltaChanges, true);
  assert.equal(quotas.syncCapabilities.revocableShares, true);
  assert.equal(quotas.namespaceConvention, '<app>/workspaces/<workspaceId>/files/<relativePath>');
  assert.match(quotas.toolsSchemaHash, /^[a-f0-9]{64}$/);
  assert.equal(quotas.toolsSchemaHash, health.toolsSchemaHash);

  const who = await callTool(baseUrl, 'hub_whoami', {}, 'op-current');
  assert.equal(who.result.structuredContent.toolsSchemaHash, health.toolsSchemaHash);

  // Readonly token blocked on mutating share/batch presign tools
  for (const [toolName, args] of [
    ['vfs_share_create', { path: 'a.txt' }],
    ['vfs_share_revoke', { shareId: 'shr_000000000000' }],
    ['vfs_presign_upload_batch', { items: [{ path: 'a.txt' }] }],
  ]) {
    const blocked = await callTool(baseUrl, toolName, args, 'ro-token');
    assert.equal(blocked.error.code, -32004);
    assert.equal(blocked.error.data.code, 'READ_ONLY_TOKEN');
  }

  // App-neutral MOBANT namespacing
  const pathA = 'mobant/workspaces/tablet-1/files/notes/alpha.md';
  const pathB = 'mobant/workspaces/tablet-1/files/media/pixel.png';
  const pngBuf = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
    'hex'
  );
  const putA = await callTool(baseUrl, 'vfs_put', { path: pathA, content: 'hello mobant sync', mimeType: 'text/markdown' });
  const putB = await callTool(baseUrl, 'vfs_put', { path: pathB, contentBase64: pngBuf.toString('base64'), mimeType: 'image/png' });
  const shaA = putA.result.structuredContent.sha256;
  const shaB = putB.result.structuredContent.sha256;
  assert.match(shaA, /^[a-f0-9]{64}$/);
  assert.match(shaB, /^[a-f0-9]{64}$/);

  // Initial delta feed
  const ch1 = (await callTool(baseUrl, 'vfs_changes', { prefix: 'mobant/workspaces/tablet-1/files/' }, 'ro-token')).result.structuredContent;
  assert.equal(ch1.changes.length, 2);
  assert.equal(ch1.changes[0].op, 'upsert');
  assert.equal(ch1.changes[0].path, pathA);
  assert.equal(ch1.changes[1].path, pathB);
  assert.match(ch1.nextCursor, /^seq:\d+$/);

  // Soft-delete emits tombstone on next delta cursor
  await callTool(baseUrl, 'vfs_delete', { path: pathA });
  const ch2 = (await callTool(baseUrl, 'vfs_changes', { prefix: 'mobant/workspaces/tablet-1/files/', sinceCursor: ch1.nextCursor }, 'ro-token')).result.structuredContent;
  assert.equal(ch2.changes.length, 1);
  assert.equal(ch2.changes[0].op, 'delete');
  assert.equal(ch2.changes[0].path, pathA);
  assert.equal(ch2.changes[0].sha256, null);

  const chNoDel = (await callTool(baseUrl, 'vfs_changes', { prefix: 'mobant/', sinceCursor: ch1.nextCursor, includeDeleted: false }, 'ro-token')).result.structuredContent;
  assert.equal(chNoDel.changes.length, 0);

  // Invalid cursor rejected cleanly
  const badCur = await callTool(baseUrl, 'vfs_changes', { sinceCursor: 'not-a-cursor' }, 'ro-token');
  assert.equal(badCur.result.isError, true);
  assert.equal(badCur.result.structuredContent.error.code, 'INVALID_CURSOR');

  // Batch stat verifies exact SHA-256 ETag in one round-trip
  const batchStat = (await callTool(baseUrl, 'vfs_stat_batch', { paths: [pathB, pathA, '../escape'] }, 'ro-token')).result.structuredContent;
  assert.equal(batchStat.count, 3);
  assert.equal(batchStat.items[0].exists, true);
  assert.equal(batchStat.items[0].sha256, shaB);
  assert.equal(batchStat.items[0].etag, `"sha256-${shaB}"`);
  assert.equal(batchStat.items[1].exists, false);
  assert.equal(batchStat.items[2].error, 'INVALID_PATH');

  // Batch presign upload & download
  const batchUp = (await callTool(baseUrl, 'vfs_presign_upload_batch', {
    items: [
      { path: 'mobant/workspaces/tablet-1/files/new.txt', mimeType: 'text/plain' },
      { path: 'mobant/workspaces/tablet-1/files/xss.svg', mimeType: 'image/svg+xml' },
    ],
  })).result.structuredContent;
  assert.equal(batchUp.items[0].ok, true);
  assert.equal(batchUp.items[1].ok, false);
  assert.equal(batchUp.items[1].error, 'ACTIVE_CONTENT_BLOCKED');

  const batchDl = (await callTool(baseUrl, 'vfs_presign_download_batch', { paths: [pathB, 'missing.bin'] }, 'ro-token')).result.structuredContent;
  assert.equal(batchDl.items[0].ok, true);
  assert.match(batchDl.items[0].url, /^\/vfs\/download\//);
  assert.equal(batchDl.items[1].ok, false);
  assert.equal(batchDl.items[1].error, 'NOT_FOUND');

  // Revocable share: reject inline for text, allow inline for PNG
  await callTool(baseUrl, 'vfs_put', { path: 'mobant/notes.txt', content: 'plain text', mimeType: 'text/plain' });
  const badInline = await callTool(baseUrl, 'vfs_share_create', { path: 'mobant/notes.txt', disposition: 'inline' });
  assert.equal(badInline.result.isError, true);
  assert.equal(badInline.result.structuredContent.error.code, 'DISPOSITION_NOT_ALLOWED');

  const share = (await callTool(baseUrl, 'vfs_share_create', {
    path: pathB,
    expiresInSeconds: 300,
    maxDownloads: 2,
    disposition: 'inline',
    label: 'MOBANT preview',
  })).result.structuredContent;
  assert.match(share.id, /^shr_[a-f0-9]{12}$/);
  assert.match(share.url, /^\/vfs\/share\/shr_[a-f0-9]{12}\?sig=[a-f0-9]{64}$/);

  // Tampered sig rejected with 403
  const badSig = await fetch(`${baseUrl}${share.url.slice(0, -1)}0`);
  assert.equal(badSig.status, 403);

  // HEAD and invalid Range do not consume download budget
  const headResp = await fetch(`${baseUrl}${share.url}`, { method: 'HEAD' });
  assert.equal(headResp.status, 200);
  assert.match(headResp.headers.get('content-disposition'), /^inline;/);
  assert.equal(headResp.headers.get('x-content-type-options'), 'nosniff');
  assert.match(headResp.headers.get('cache-control'), /no-store/);
  const badRange = await fetch(`${baseUrl}${share.url}`, { headers: { Range: 'bytes=9999-10000' } });
  assert.equal(badRange.status, 416);

  // First GET (Range 206) and second GET consume the 2-download cap; 3rd returns 410
  const r1 = await fetch(`${baseUrl}${share.url}`, { headers: { Range: 'bytes=0-7' } });
  assert.equal(r1.status, 206);
  assert.deepEqual(Buffer.from(await r1.arrayBuffer()), pngBuf.subarray(0, 8));
  const r2 = await fetch(`${baseUrl}${share.url}`);
  assert.equal(r2.status, 200);
  assert.deepEqual(Buffer.from(await r2.arrayBuffer()), pngBuf);
  const r3 = await fetch(`${baseUrl}${share.url}`);
  assert.equal(r3.status, 410);

  // Create another share and revoke it — underlying CAS blob remains intact
  const share2 = (await callTool(baseUrl, 'vfs_share_create', { path: pathB, label: 'revokable' })).result.structuredContent;
  const listedShares = (await callTool(baseUrl, 'vfs_share_list', {}, 'ro-token')).result.structuredContent;
  assert.equal(listedShares.count, 2);

  const revoked = (await callTool(baseUrl, 'vfs_share_revoke', { shareId: share2.id })).result.structuredContent;
  assert.equal(revoked.revoked, true);
  const afterRevoke = await fetch(`${baseUrl}${share2.url}`);
  assert.equal(afterRevoke.status, 410);
  assert.equal(hub.vfsStore.statFile('default', pathB).sha256, shaB);
  assert.equal(fs.existsSync(hub.vfsStore.blobPathForHash(shaB)), true);
});

test('strict MCP tool schema validation sets additionalProperties: false and rejects unknown/missing keys', async (t) => {
  const dir = makeTempDir();
  const hub = createAgentHubServer({
    dataDir: dir,
    port: 0,
    mcpToken: 'op-current',
    mcpReadonlyToken: 'ro-token',
    signingSecret: 'strict-schema-secret-123456',
  });
  const addr = await hub.start();
  t.after(async () => {
    await hub.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  // Every advertised tool schema enforces additionalProperties: false.
  const listRes = await rpc(baseUrl, 'tools/list', {}, { token: 'ro-token' });
  assert.equal(listRes.status, 200);
  const tools = listRes.json.result.tools;
  assert.equal(tools.length, 39);
  for (const tool of tools) {
    assert.equal(tool.inputSchema.type, 'object', `${tool.name} inputSchema.type`);
    assert.equal(tool.inputSchema.additionalProperties, false, `${tool.name} must set additionalProperties: false`);
  }
  const presignBatch = tools.find((tool) => tool.name === 'vfs_presign_upload_batch');
  assert.equal(presignBatch.inputSchema.properties.items.items.additionalProperties, false);

  // Unknown top-level key rejected with -32602 / VALIDATION_ERROR and key diagnostics.
  const unknownKey = await callTool(baseUrl, 'vfs_stat', { path: 'a.txt', bogusFlag: true }, 'ro-token');
  assert.equal(unknownKey.error.code, -32602);
  assert.equal(unknownKey.error.data.code, 'VALIDATION_ERROR');
  assert.equal(unknownKey.error.data.tool, 'vfs_stat');
  assert.deepEqual(unknownKey.error.data.unexpected_keys, ['bogusFlag']);
  assert.ok(unknownKey.error.data.allowed_keys.includes('path'));

  // Missing required key rejected with -32602 / VALIDATION_ERROR.
  const missingKey = await callTool(baseUrl, 'memory_get', {}, 'ro-token');
  assert.equal(missingKey.error.code, -32602);
  assert.equal(missingKey.error.data.code, 'VALIDATION_ERROR');
  assert.deepEqual(missingKey.error.data.missing_keys, ['key']);

  // Nested unknown key inside vfs_presign_upload_batch.items[] rejected.
  const badNested = await callTool(baseUrl, 'vfs_presign_upload_batch', {
    items: [{ path: 'notes/a.txt', extraField: 123 }],
  });
  assert.equal(badNested.error.code, -32602);
  assert.equal(badNested.error.data.code, 'VALIDATION_ERROR');
  assert.equal(badNested.error.data.field, 'items[0]');
  assert.deepEqual(badNested.error.data.unexpected_keys, ['extraField']);

  // Nested missing required key inside vfs_presign_upload_batch.items[] rejected.
  const missingNested = await callTool(baseUrl, 'vfs_presign_upload_batch', {
    items: [{ mimeType: 'text/plain' }],
  });
  assert.equal(missingNested.error.code, -32602);
  assert.equal(missingNested.error.data.code, 'VALIDATION_ERROR');
  assert.equal(missingNested.error.data.field, 'items[0]');
  assert.deepEqual(missingNested.error.data.missing_keys, ['path']);

  // Non-object arguments rejected.
  const badType = await callTool(baseUrl, 'hub_whoami', ['not-an-object'], 'ro-token');
  assert.equal(badType.error.code, -32602);
  assert.equal(badType.error.data.code, 'VALIDATION_ERROR');

  // Read-only token calling mutating tool with unknown key still returns READ_ONLY_TOKEN (no schema probe).
  const roProbe = await callTool(baseUrl, 'vfs_put', { path: 'a.txt', probe: true }, 'ro-token');
  assert.equal(roProbe.error.code, -32004);
  assert.equal(roProbe.error.data.code, 'READ_ONLY_TOKEN');
});


