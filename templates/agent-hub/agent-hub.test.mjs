import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import { createAgentHubServer, PROTOCOL_VERSION, SERVER_VERSION } from './server.mjs';
import {
  AgentStateStore,
  assertSafeWebhookTarget,
  isBlockedWebhookIp,
  StoreError,
} from './state-store.mjs';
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

