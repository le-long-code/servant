#!/usr/bin/env node
/**
 * Deterministic generator for SERVANT plugin contract & security ZIP fixtures.
 * Zero external dependencies — builds standard PKZIP archives with exact
 * POSIX external attributes and raw entry names so adversarial cases
 * (Zip Slip, symlinks, decompression bombs) are preserved faithfully.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { deflateRawSync } from 'node:zlib';

const OUT_DIR = path.join(process.cwd(), 'docs', 'plugin-contract', 'fixtures', 'zips');
mkdirSync(OUT_DIR, { recursive: true });

// Standard IEEE 802.3 CRC-32 lookup table
const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[i] = c >>> 0;
}

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

/**
 * Build a deterministic ZIP buffer from entries:
 * [{ name: string, data: Buffer | string, externalAttr?: number, compress?: boolean }]
 */
function buildZip(entries) {
  const localChunks = [];
  const centralChunks = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const rawBuf = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, 'utf8');
    const useDeflate = entry.compress !== false;
    const compressedBuf = useDeflate ? deflateRawSync(rawBuf, { level: 9 }) : rawBuf;
    const method = useDeflate ? 8 : 0;
    const crc = crc32(rawBuf);
    const externalAttr = entry.externalAttr ?? ((0o100644 << 16) >>> 0);

    // Local File Header (30 bytes + filename)
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0); // signature
    lfh.writeUInt16LE(20, 4); // version needed (2.0)
    lfh.writeUInt16LE(0x0800, 6); // UTF-8 flag
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt16LE(0, 10); // mod time
    lfh.writeUInt16LE(0x5421, 12); // fixed mod date (2022-01-01)
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(compressedBuf.length, 18);
    lfh.writeUInt32LE(rawBuf.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28); // extra len

    localChunks.push(lfh, nameBuf, compressedBuf);

    // Central Directory File Header (46 bytes + filename)
    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(0x031e, 4); // version made by: Unix (3) + 3.0
    cdh.writeUInt16LE(20, 6); // version needed
    cdh.writeUInt16LE(0x0800, 8); // UTF-8 flag
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt16LE(0, 12);
    cdh.writeUInt16LE(0x5421, 14);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(compressedBuf.length, 20);
    cdh.writeUInt32LE(rawBuf.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30); // extra len
    cdh.writeUInt16LE(0, 32); // comment len
    cdh.writeUInt16LE(0, 34); // disk start
    cdh.writeUInt16LE(0, 36); // internal attrs
    cdh.writeUInt32LE(externalAttr >>> 0, 38); // external attrs (Unix mode in upper 16 bits)
    cdh.writeUInt32LE(offset, 42); // relative offset of local header

    centralChunks.push(cdh, nameBuf);
    offset += lfh.length + nameBuf.length + compressedBuf.length;
  }

  const centralSize = centralChunks.reduce((acc, b) => acc + b.length, 0);

  // End of Central Directory (22 bytes)
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localChunks, ...centralChunks, eocd]);
}

function makeManifest(overrides, entryBuf) {
  return JSON.stringify(
    {
      id: 'audit-webhook',
      name: 'Audit Webhook',
      version: '1.0.0',
      runtime: 'node-26',
      entry: 'index.mjs',
      description: 'Sample audit webhook plugin for SERVANT contract tests.',
      routes: [
        { method: 'POST', path: '/ingest' },
        { method: 'GET', path: '/status' },
      ],
      permissions: ['http:outbound'],
      limits: { maxMemoryMb: 32, timeoutMs: 5000 },
      checksumSha256: sha256Hex(entryBuf),
      ...overrides,
    },
    null,
    2
  );
}

// 1. Valid Node.js 26 plugin
const nodeEntry = Buffer.from(
  `export async function register() {}\nexport async function teardown() {}\nexport async function handle(req) {\n  if (req.path === '/status') return { status: 200, body: { plugin: 'audit-webhook', ok: true } };\n  if (req.path === '/ingest' && req.method === 'POST') return { status: 200, body: { accepted: true, ...(req.body || {}) } };\n  return { status: 404, body: { error: true, code: 'ROUTE_NOT_FOUND', message: 'Not found' } };\n}\n`,
  'utf8'
);
writeFileSync(
  path.join(OUT_DIR, 'valid-node-audit-webhook-1.0.0.zip'),
  buildZip([
    { name: 'manifest.json', data: makeManifest({ runtime: 'node-26', entry: 'index.mjs' }, nodeEntry) },
    { name: 'index.mjs', data: nodeEntry },
  ])
);

// 2. Valid Python 3.15 plugin
const pyEntry = Buffer.from(
  `def handle(req):\n    if req.get("path") == "/status":\n        return {"status": 200, "body": {"plugin": "audit-webhook", "ok": True}}\n    if req.get("path") == "/ingest" and req.get("method") == "POST":\n        payload = req.get("body") or {}\n        return {"status": 200, "body": {"accepted": True, **payload}}\n    return {"status": 404, "body": {"error": True, "code": "ROUTE_NOT_FOUND", "message": "Not found"}}\n\ndef teardown():\n    pass\n`,
  'utf8'
);
writeFileSync(
  path.join(OUT_DIR, 'valid-python-audit-webhook-1.0.0.zip'),
  buildZip([
    { name: 'manifest.json', data: makeManifest({ runtime: 'python-3.15', entry: 'main.py' }, pyEntry) },
    { name: 'main.py', data: pyEntry },
  ])
);

// 3. Valid PHP 8.6 closure-returning plugin (FrankenPHP worker safe)
const phpEntry = Buffer.from(
  `<?php\nreturn static function (array $req): array {\n    $path = $req['path'] ?? '/';\n    $method = strtoupper($req['method'] ?? 'GET');\n    if ($path === '/status') {\n        return ['status' => 200, 'body' => ['plugin' => 'audit-webhook', 'ok' => true]];\n    }\n    if ($path === '/ingest' && $method === 'POST') {\n        $body = is_array($req['body'] ?? null) ? $req['body'] : [];\n        return ['status' => 200, 'body' => array_merge(['accepted' => true], $body)];\n    }\n    return ['status' => 404, 'body' => ['error' => true, 'code' => 'ROUTE_NOT_FOUND', 'message' => 'Not found']];\n};\n`,
  'utf8'
);
writeFileSync(
  path.join(OUT_DIR, 'valid-php-audit-webhook-1.0.0.zip'),
  buildZip([
    { name: 'manifest.json', data: makeManifest({ runtime: 'php-8.6', entry: 'index.php' }, phpEntry) },
    { name: 'index.php', data: phpEntry },
  ])
);

// 4. Valid Go 1.27 minimal WASM header module placeholder (full ABI compiled in Conversation 4)
// Minimal valid WebAssembly binary: magic (\0asm) + version (1)
const goWasmEntry = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
writeFileSync(
  path.join(OUT_DIR, 'valid-go-audit-webhook-1.0.0.zip'),
  buildZip([
    { name: 'manifest.json', data: makeManifest({ runtime: 'go-1.27', entry: 'plugin.wasm' }, goWasmEntry) },
    { name: 'plugin.wasm', data: goWasmEntry },
  ])
);

// 5. Malicious Zip Slip (dot-dot path traversal)
writeFileSync(
  path.join(OUT_DIR, 'malicious-zip-slip-dotdot.zip'),
  buildZip([
    { name: 'manifest.json', data: makeManifest({}, nodeEntry) },
    { name: 'index.mjs', data: nodeEntry },
    { name: '../../etc/cron.d/pwn', data: '* * * * * root id\n' },
  ])
);

// 6. Malicious Zip Slip (absolute POSIX path)
writeFileSync(
  path.join(OUT_DIR, 'malicious-zip-slip-abs.zip'),
  buildZip([
    { name: 'manifest.json', data: makeManifest({}, nodeEntry) },
    { name: 'index.mjs', data: nodeEntry },
    { name: '/tmp/pwned.txt', data: 'pwned' },
  ])
);

// 7. Malicious Zip Slip (Windows drive prefix)
writeFileSync(
  path.join(OUT_DIR, 'malicious-zip-slip-win-drive.zip'),
  buildZip([
    { name: 'manifest.json', data: makeManifest({}, nodeEntry) },
    { name: 'index.mjs', data: nodeEntry },
    { name: 'C:\\Windows\\System32\\pwn.dll', data: 'MZ' },
  ])
);

// 8. Malicious Symlink entry (POSIX S_IFLNK = 0120000 in upper 16 bits of external attributes)
writeFileSync(
  path.join(OUT_DIR, 'malicious-zip-symlink.zip'),
  buildZip([
    { name: 'manifest.json', data: makeManifest({}, nodeEntry) },
    { name: 'index.mjs', data: nodeEntry },
    {
      name: 'leak',
      data: '/etc/passwd',
      externalAttr: (0o120777 << 16) >>> 0,
    },
  ])
);

// 9. Malicious Zip Bomb (26 MiB uncompressed zeros -> exceeds 25 MiB cap while <40 KB on disk)
const bombPayload = Buffer.alloc(26 * 1024 * 1024, 0);
writeFileSync(
  path.join(OUT_DIR, 'malicious-zip-bomb-uncompressed.zip'),
  buildZip([
    { name: 'manifest.json', data: makeManifest({}, nodeEntry) },
    { name: 'index.mjs', data: nodeEntry },
    { name: 'bomb.bin', data: bombPayload },
  ])
);

// 10. Malicious Entry Count Bomb (203 entries > 200 cap)
const manyEntries = [
  { name: 'manifest.json', data: makeManifest({}, nodeEntry) },
  { name: 'index.mjs', data: nodeEntry },
];
for (let i = 1; i <= 201; i++) {
  manyEntries.push({ name: `pad/file-${String(i).padStart(3, '0')}.txt`, data: 'x' });
}
writeFileSync(path.join(OUT_DIR, 'malicious-zip-bomb-entries.zip'), buildZip(manyEntries));

// 11. Invalid: missing entry declared in manifest
writeFileSync(
  path.join(OUT_DIR, 'invalid-missing-entry.zip'),
  buildZip([
    { name: 'manifest.json', data: makeManifest({ entry: 'missing.mjs' }, nodeEntry) },
  ])
);

// 12. Invalid: runtime mismatch (targets go-1.27 when uploaded to node/python/php)
writeFileSync(
  path.join(OUT_DIR, 'invalid-runtime-mismatch.zip'),
  buildZip([
    { name: 'manifest.json', data: makeManifest({ runtime: 'go-1.27', entry: 'plugin.wasm' }, goWasmEntry) },
    { name: 'plugin.wasm', data: goWasmEntry },
  ])
);

// 13. Invalid: checksum mismatch
writeFileSync(
  path.join(OUT_DIR, 'invalid-checksum-mismatch.zip'),
  buildZip([
    {
      name: 'manifest.json',
      data: makeManifest({ checksumSha256: '0'.repeat(64) }, nodeEntry),
    },
    { name: 'index.mjs', data: nodeEntry },
  ])
);

console.log(`Generated 13 plugin contract ZIP fixtures in ${OUT_DIR}`);
