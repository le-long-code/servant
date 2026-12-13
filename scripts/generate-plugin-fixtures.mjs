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

// 4. Valid Go 1.27 WASM plugin module implementing SERVANT WASM ABI v1
// Exports: memory, alloc(size)->ptr, dealloc(ptr,size), register()->i32, teardown(), handle(ptr,len)->i64
function buildAuditWebhookWasm() {
  const uleb128 = (n) => {
    const out = [];
    do {
      let b = n & 0x7f;
      n >>>= 7;
      if (n !== 0) b |= 0x80;
      out.push(b);
    } while (n !== 0);
    return out;
  };
  const sleb128 = (n) => {
    const out = [];
    let more = true;
    while (more) {
      let b = n & 0x7f;
      n >>= 7;
      if ((n === 0 && (b & 0x40) === 0) || (n === -1 && (b & 0x40) !== 0)) {
        more = false;
      } else {
        b |= 0x80;
      }
      out.push(b);
    }
    return out;
  };
  const str = (s) => {
    const b = Buffer.from(s, 'utf8');
    return [...uleb128(b.length), ...b];
  };
  const section = (id, body) => [id, ...uleb128(body.length), ...body];
  const vec = (items) => [ ...uleb128(items.length), ...items.flat() ];

  const OP = {
    block: 0x02, loop: 0x03, if: 0x04, else: 0x05, end: 0x0b,
    br: 0x0c, br_if: 0x0d, return: 0x0f, call: 0x10,
    local_get: 0x20, local_set: 0x21, local_tee: 0x22,
    global_get: 0x23, global_set: 0x24,
    i32_load8_u: 0x2d, i32_store8: 0x3a,
    memory_size: 0x3f, memory_grow: 0x40,
    i32_const: 0x41, i64_const: 0x42,
    i32_eqz: 0x45, i32_eq: 0x46, i32_ne: 0x47, i32_lt_s: 0x48, i32_lt_u: 0x49,
    i32_gt_u: 0x4b, i32_ge_s: 0x4e, i32_ge_u: 0x4f,
    i32_add: 0x6a, i32_sub: 0x6b, i32_mul: 0x6c, i32_div_u: 0x6e,
    i64_extend_i32_u: 0xad, i64_or: 0x84, i64_shl: 0x86,
  };
  const T = { i32: 0x7f, i64: 0x7e, void: 0x40 };

  const strings = [
    { key: 'PATH_STATUS', val: '"path":"/status"' },
    { key: 'PATH_INGEST', val: '"path":"/ingest"' },
    { key: 'METHOD_POST', val: '"method":"POST"' },
    { key: 'BODY_OBJ', val: '"body":{' },
    { key: 'RESP_STATUS', val: '{"status":200,"body":{"plugin":"audit-webhook","ok":true}}' },
    { key: 'RESP_EMPTY', val: '{"status":200,"body":{"accepted":true}}' },
    { key: 'RESP_PREFIX', val: '{"status":200,"body":{"accepted":true,' },
    { key: 'RESP_SUFFIX', val: '}}' },
    { key: 'RESP_404', val: '{"status":404,"body":{"error":true,"code":"ROUTE_NOT_FOUND","message":"Not found"}}' },
  ];
  const off = {};
  const len = {};
  const dataChunks = [];
  let cursor = 0;
  for (const s of strings) {
    const buf = Buffer.from(s.val, 'utf8');
    off[s.key] = cursor;
    len[s.key] = buf.length;
    dataChunks.push(buf);
    cursor += buf.length;
  }
  const dataBlob = Buffer.concat(dataChunks);

  const types = [
    [0x60, 1, T.i32, 1, T.i32],
    [0x60, 2, T.i32, T.i32, 0],
    [0x60, 0, 1, T.i32],
    [0x60, 0, 0],
    [0x60, 2, T.i32, T.i32, 1, T.i64],
    [0x60, 4, T.i32, T.i32, T.i32, T.i32, 1, T.i32],
    [0x60, 3, T.i32, T.i32, T.i32, 0],
  ];
  const funcTypeIdxs = [0, 1, 2, 3, 4, 5, 6];
  const globals = [
    [T.i32, 0x01, OP.i32_const, ...sleb128(4096), OP.end],
    [T.i32, 0x01, OP.i32_const, ...sleb128(0), OP.end],
  ];

  const allocBody = [
    ...vec([[2, T.i32]]),
    OP.global_get, 0,
    OP.local_tee, 1,
    OP.local_get, 0,
    OP.i32_add,
    OP.local_tee, 2,
    OP.memory_size, 0,
    OP.i32_const, ...sleb128(65536),
    OP.i32_mul,
    OP.i32_gt_u,
    OP.if, T.void,
      OP.local_get, 2,
      OP.memory_size, 0,
      OP.i32_const, ...sleb128(65536),
      OP.i32_mul,
      OP.i32_sub,
      OP.i32_const, ...sleb128(65535),
      OP.i32_add,
      OP.i32_const, ...sleb128(65536),
      OP.i32_div_u,
      OP.memory_grow, 0,
      OP.i32_const, ...sleb128(-1),
      OP.i32_eq,
      OP.if, T.void,
        OP.i32_const, 0,
        OP.return,
      OP.end,
    OP.end,
    OP.local_get, 2,
    OP.global_set, 0,
    OP.local_get, 1,
    OP.end,
  ];
  const deallocBody = [...vec([]), OP.end];
  const registerBody = [...vec([]), OP.i32_const, 1, OP.global_set, 1, OP.i32_const, 0, OP.end];
  const teardownBody = [...vec([]), OP.i32_const, 0, OP.global_set, 1, OP.end];

  const findSubBody = [
    ...vec([[3, T.i32]]),
    OP.local_get, 3, OP.i32_eqz,
    OP.if, T.void, OP.local_get, 0, OP.return, OP.end,
    OP.local_get, 1, OP.local_get, 3, OP.i32_lt_u,
    OP.if, T.void, OP.i32_const, ...sleb128(-1), OP.return, OP.end,
    OP.local_get, 1, OP.local_get, 3, OP.i32_sub, OP.local_set, 6,
    OP.i32_const, 0, OP.local_set, 4,
    OP.block, T.void,
      OP.loop, T.void,
        OP.local_get, 4, OP.local_get, 6, OP.i32_gt_u, OP.br_if, 1,
        OP.i32_const, 0, OP.local_set, 5,
        OP.block, T.void,
          OP.loop, T.void,
            OP.local_get, 5, OP.local_get, 3, OP.i32_ge_u,
            OP.if, T.void, OP.local_get, 0, OP.local_get, 4, OP.i32_add, OP.return, OP.end,
            OP.local_get, 0, OP.local_get, 4, OP.i32_add, OP.local_get, 5, OP.i32_add, OP.i32_load8_u, 0, 0,
            OP.local_get, 2, OP.local_get, 5, OP.i32_add, OP.i32_load8_u, 0, 0,
            OP.i32_ne, OP.br_if, 1,
            OP.local_get, 5, OP.i32_const, 1, OP.i32_add, OP.local_set, 5,
            OP.br, 0,
          OP.end,
        OP.end,
        OP.local_get, 4, OP.i32_const, 1, OP.i32_add, OP.local_set, 4,
        OP.br, 0,
      OP.end,
    OP.end,
    OP.i32_const, ...sleb128(-1),
    OP.end,
  ];

  const memcpyBody = [
    ...vec([[1, T.i32]]),
    OP.i32_const, 0, OP.local_set, 3,
    OP.block, T.void,
      OP.loop, T.void,
        OP.local_get, 3, OP.local_get, 2, OP.i32_ge_u, OP.br_if, 1,
        OP.local_get, 0, OP.local_get, 3, OP.i32_add,
        OP.local_get, 1, OP.local_get, 3, OP.i32_add, OP.i32_load8_u, 0, 0,
        OP.i32_store8, 0, 0,
        OP.local_get, 3, OP.i32_const, 1, OP.i32_add, OP.local_set, 3,
        OP.br, 0,
      OP.end,
    OP.end,
    OP.end,
  ];

  const packRet = (ptrExpr, lenExpr) => [
    ...ptrExpr, OP.i64_extend_i32_u, OP.i64_const, ...sleb128(32), OP.i64_shl,
    ...lenExpr, OP.i64_extend_i32_u, OP.i64_or,
  ];

  const handleBody = [
    ...vec([[11, T.i32]]),
    OP.local_get, 0, OP.local_get, 1,
    OP.i32_const, ...sleb128(off.PATH_STATUS), OP.i32_const, ...sleb128(len.PATH_STATUS),
    OP.call, 5, OP.i32_const, 0, OP.i32_ge_s,
    OP.if, T.void,
      ...packRet([OP.i32_const, ...sleb128(off.RESP_STATUS)], [OP.i32_const, ...sleb128(len.RESP_STATUS)]),
      OP.return,
    OP.end,

    OP.local_get, 0, OP.local_get, 1,
    OP.i32_const, ...sleb128(off.PATH_INGEST), OP.i32_const, ...sleb128(len.PATH_INGEST),
    OP.call, 5, OP.i32_const, 0, OP.i32_ge_s,
    OP.if, T.void,
      OP.local_get, 0, OP.local_get, 1,
      OP.i32_const, ...sleb128(off.METHOD_POST), OP.i32_const, ...sleb128(len.METHOD_POST),
      OP.call, 5, OP.i32_const, 0, OP.i32_ge_s,
      OP.if, T.void,
        OP.local_get, 0, OP.local_get, 1,
        OP.i32_const, ...sleb128(off.BODY_OBJ), OP.i32_const, ...sleb128(len.BODY_OBJ),
        OP.call, 5, OP.local_tee, 2, OP.i32_const, 0, OP.i32_lt_s,
        OP.if, T.void,
          ...packRet([OP.i32_const, ...sleb128(off.RESP_EMPTY)], [OP.i32_const, ...sleb128(len.RESP_EMPTY)]),
          OP.return,
        OP.end,
        OP.local_get, 2, OP.i32_const, ...sleb128(len.BODY_OBJ), OP.i32_add, OP.local_tee, 3,
        OP.i32_load8_u, 0, 0, OP.i32_const, ...sleb128(125), OP.i32_eq,
        OP.if, T.void,
          ...packRet([OP.i32_const, ...sleb128(off.RESP_EMPTY)], [OP.i32_const, ...sleb128(len.RESP_EMPTY)]),
          OP.return,
        OP.end,
        OP.local_get, 3, OP.local_set, 4,
        OP.local_get, 0, OP.local_get, 1, OP.i32_add, OP.local_set, 5,
        OP.i32_const, 1, OP.local_set, 6,
        OP.i32_const, 0, OP.local_set, 7,
        OP.i32_const, 0, OP.local_set, 8,
        OP.block, T.void,
          OP.loop, T.void,
            OP.local_get, 4, OP.local_get, 5, OP.i32_ge_u, OP.br_if, 1,
            OP.local_get, 4, OP.i32_load8_u, 0, 0, OP.local_set, 9,
            OP.local_get, 7,
            OP.if, T.void,
              OP.local_get, 8,
              OP.if, T.void, OP.i32_const, 0, OP.local_set, 8,
              OP.else,
                OP.local_get, 9, OP.i32_const, ...sleb128(92), OP.i32_eq,
                OP.if, T.void, OP.i32_const, 1, OP.local_set, 8,
                OP.else,
                  OP.local_get, 9, OP.i32_const, ...sleb128(34), OP.i32_eq,
                  OP.if, T.void, OP.i32_const, 0, OP.local_set, 7, OP.end,
                OP.end,
              OP.end,
            OP.else,
              OP.local_get, 9, OP.i32_const, ...sleb128(34), OP.i32_eq,
              OP.if, T.void, OP.i32_const, 1, OP.local_set, 7,
              OP.else,
                OP.local_get, 9, OP.i32_const, ...sleb128(123), OP.i32_eq,
                OP.if, T.void, OP.local_get, 6, OP.i32_const, 1, OP.i32_add, OP.local_set, 6,
                OP.else,
                  OP.local_get, 9, OP.i32_const, ...sleb128(125), OP.i32_eq,
                  OP.if, T.void,
                    OP.local_get, 6, OP.i32_const, 1, OP.i32_sub, OP.local_tee, 6, OP.i32_eqz,
                    OP.if, T.void,
                      OP.local_get, 4, OP.local_get, 3, OP.i32_sub, OP.local_tee, 10,
                      OP.i32_const, ...sleb128(len.RESP_PREFIX + len.RESP_SUFFIX), OP.i32_add, OP.local_tee, 12,
                      OP.call, 0, OP.local_tee, 11, OP.i32_eqz,
                      OP.if, T.void,
                        ...packRet([OP.i32_const, ...sleb128(off.RESP_EMPTY)], [OP.i32_const, ...sleb128(len.RESP_EMPTY)]),
                        OP.return,
                      OP.end,
                      OP.local_get, 11, OP.i32_const, ...sleb128(off.RESP_PREFIX), OP.i32_const, ...sleb128(len.RESP_PREFIX), OP.call, 6,
                      OP.local_get, 11, OP.i32_const, ...sleb128(len.RESP_PREFIX), OP.i32_add, OP.local_get, 3, OP.local_get, 10, OP.call, 6,
                      OP.local_get, 11, OP.i32_const, ...sleb128(len.RESP_PREFIX), OP.i32_add, OP.local_get, 10, OP.i32_add, OP.i32_const, ...sleb128(off.RESP_SUFFIX), OP.i32_const, ...sleb128(len.RESP_SUFFIX), OP.call, 6,
                      ...packRet([OP.local_get, 11], [OP.local_get, 12]),
                      OP.return,
                    OP.end,
                  OP.end,
                OP.end,
              OP.end,
            OP.end,
            OP.local_get, 4, OP.i32_const, 1, OP.i32_add, OP.local_set, 4,
            OP.br, 0,
          OP.end,
        OP.end,
        ...packRet([OP.i32_const, ...sleb128(off.RESP_EMPTY)], [OP.i32_const, ...sleb128(len.RESP_EMPTY)]),
        OP.return,
      OP.end,
    OP.end,

    ...packRet([OP.i32_const, ...sleb128(off.RESP_404)], [OP.i32_const, ...sleb128(len.RESP_404)]),
    OP.end,
  ];

  const bodies = [allocBody, deallocBody, registerBody, teardownBody, handleBody, findSubBody, memcpyBody];
  return Buffer.from([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    ...section(1, vec(types)),
    ...section(3, vec(funcTypeIdxs.map((idx) => [...uleb128(idx)]))),
    ...section(5, vec([[0x01, ...uleb128(1), ...uleb128(64)]])),
    ...section(6, vec(globals)),
    ...section(7, vec([
      [...str('memory'), 0x02, 0x00],
      [...str('alloc'), 0x00, 0x00],
      [...str('dealloc'), 0x00, 0x01],
      [...str('register'), 0x00, 0x02],
      [...str('teardown'), 0x00, 0x03],
      [...str('handle'), 0x00, 0x04],
    ])),
    ...section(10, vec(bodies.map((b) => [...uleb128(b.length), ...b]))),
    ...section(11, vec([[0x00, OP.i32_const, 0, OP.end, ...uleb128(dataBlob.length), ...dataBlob]])),
  ]);
}

const goWasmEntry = buildAuditWebhookWasm();
if (!WebAssembly.validate(goWasmEntry)) {
  throw new Error('Generated audit-webhook WASM module failed WebAssembly.validate');
}
writeFileSync(path.join(process.cwd(), 'docs', 'plugin-contract', 'fixtures', 'sample-audit-webhook.wasm'), goWasmEntry);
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
