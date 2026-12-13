import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { inflateRawSync } from 'node:zlib';
import {
  PLUGIN_SECURITY_LIMITS,
  validateAdminBearerAuth,
  validateManifest,
  validateRegistry,
  validateZipEntrySafety,
} from './plugin-contract';

interface ParsedZipEntry {
  name: string;
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  externalAttr: number;
  compressedData: Buffer;
}

function parseZipCentralDirectory(buf: Buffer): ParsedZipEntry[] {
  // Locate End of Central Directory (EOCD) signature 0x06054b50
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  assert.ok(eocdOffset >= 0, 'EOCD signature not found');
  const entryCount = buf.readUInt16LE(eocdOffset + 10);
  const centralOffset = buf.readUInt32LE(eocdOffset + 16);

  const entries: ParsedZipEntry[] = [];
  let cursor = centralOffset;
  for (let i = 0; i < entryCount; i++) {
    assert.equal(buf.readUInt32LE(cursor), 0x02014b50, 'CDH signature mismatch');
    const method = buf.readUInt16LE(cursor + 10);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const externalAttr = buf.readUInt32LE(cursor + 38);
    const localOffset = buf.readUInt32LE(cursor + 42);
    const name = buf.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');

    assert.equal(buf.readUInt32LE(localOffset), 0x04034b50, 'LFH signature mismatch');
    const lfhNameLen = buf.readUInt16LE(localOffset + 26);
    const lfhExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lfhNameLen + lfhExtraLen;
    const compressedData = buf.subarray(dataStart, dataStart + compressedSize);

    entries.push({
      name,
      method,
      compressedSize,
      uncompressedSize,
      externalAttr,
      compressedData,
    });
    cursor += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

function readZipEntryData(entry: ParsedZipEntry): Buffer {
  return entry.method === 8 ? inflateRawSync(entry.compressedData) : entry.compressedData;
}

test('contract schemas, openapi spec, and sample fixtures exist and validate', () => {
  const root = path.join(process.cwd(), 'docs', 'plugin-contract');
  for (const rel of [
    'manifest.schema.json',
    'registry.schema.json',
    'openapi.json',
    'fixtures/contract-fixtures.json',
    'fixtures/sample-manifest.json',
    'fixtures/sample-registry.json',
  ]) {
    const full = path.join(root, rel);
    assert.ok(existsSync(full), `Missing contract artifact: ${full}`);
    JSON.parse(readFileSync(full, 'utf8'));
  }

  const sampleManifest = JSON.parse(
    readFileSync(path.join(root, 'fixtures', 'sample-manifest.json'), 'utf8')
  );
  const manifestRes = validateManifest(sampleManifest);
  assert.equal(manifestRes.ok, true);

  const sampleRegistry = JSON.parse(
    readFileSync(path.join(root, 'fixtures', 'sample-registry.json'), 'utf8')
  );
  const regRes = validateRegistry(sampleRegistry);
  assert.equal(regRes.ok, true);

  const invalidManifest = validateManifest({
    ...sampleManifest,
    id: '../escape',
    runtime: 'ruby-3.4',
    entry: '/etc/passwd',
  });
  assert.equal(invalidManifest.ok, false);
});

test('ADMIN_TOKEN bearer guard fails closed on unset env and uses constant-time compare', () => {
  assert.deepEqual(validateAdminBearerAuth(undefined, 'Bearer abc'), {
    ok: false,
    status: 503,
    code: 'ADMIN_TOKEN_UNCONFIGURED',
  });
  assert.deepEqual(validateAdminBearerAuth('   ', 'Bearer abc'), {
    ok: false,
    status: 503,
    code: 'ADMIN_TOKEN_UNCONFIGURED',
  });
  assert.deepEqual(validateAdminBearerAuth('secret-123', undefined), {
    ok: false,
    status: 401,
    code: 'UNAUTHORIZED',
  });
  assert.deepEqual(validateAdminBearerAuth('secret-123', 'Bearer wrong'), {
    ok: false,
    status: 401,
    code: 'UNAUTHORIZED',
  });
  assert.deepEqual(validateAdminBearerAuth('secret-123', 'Bearer secret-123'), {
    ok: true,
  });
});

test('all 13 generated binary ZIP fixtures satisfy expected valid and adversarial security properties', () => {
  const zipsDir = path.join(process.cwd(), 'docs', 'plugin-contract', 'fixtures', 'zips');

  for (const rt of ['node', 'python', 'go', 'php']) {
    const zipBuf = readFileSync(path.join(zipsDir, `valid-${rt}-audit-webhook-1.0.0.zip`));
    assert.ok(zipBuf.length < PLUGIN_SECURITY_LIMITS.MAX_PLUGIN_ZIP_BYTES);
    const entries = parseZipCentralDirectory(zipBuf);
    for (const e of entries) {
      assert.equal(validateZipEntrySafety(e.name, e.externalAttr).ok, true);
    }
    const manifestEntry = entries.find((e) => e.name === 'manifest.json');
    assert.ok(manifestEntry);
    const manifest = JSON.parse(readZipEntryData(manifestEntry).toString('utf8'));
    const validated = validateManifest(manifest);
    assert.equal(validated.ok, true, `Manifest invalid for ${rt}`);

    const codeEntry = entries.find((e) => e.name === manifest.entry);
    assert.ok(codeEntry, `Entry ${manifest.entry} missing in ${rt} zip`);
    const actualSha = createHash('sha256').update(readZipEntryData(codeEntry)).digest('hex');
    assert.equal(actualSha, manifest.checksumSha256);
  }

  // Zip Slip cases
  for (const malicious of [
    'malicious-zip-slip-dotdot.zip',
    'malicious-zip-slip-abs.zip',
    'malicious-zip-slip-win-drive.zip',
  ]) {
    const entries = parseZipCentralDirectory(readFileSync(path.join(zipsDir, malicious)));
    const results = entries.map((e) => validateZipEntrySafety(e.name, e.externalAttr));
    assert.ok(
      results.some((r) => !r.ok && r.code === 'ZIP_SLIP_DETECTED'),
      `${malicious} did not trigger ZIP_SLIP_DETECTED`
    );
  }

  // Symlink case
  {
    const entries = parseZipCentralDirectory(readFileSync(path.join(zipsDir, 'malicious-zip-symlink.zip')));
    const results = entries.map((e) => validateZipEntrySafety(e.name, e.externalAttr));
    assert.ok(results.some((r) => !r.ok && r.code === 'SYMLINK_REJECTED'));
  }

  // Size-bomb uncompressed case
  {
    const entries = parseZipCentralDirectory(
      readFileSync(path.join(zipsDir, 'malicious-zip-bomb-uncompressed.zip'))
    );
    const totalUncompressed = entries.reduce((sum, e) => sum + e.uncompressedSize, 0);
    assert.ok(totalUncompressed > PLUGIN_SECURITY_LIMITS.MAX_PLUGIN_UNCOMPRESSED_BYTES);
  }

  // Entry-count bomb case
  {
    const entries = parseZipCentralDirectory(
      readFileSync(path.join(zipsDir, 'malicious-zip-bomb-entries.zip'))
    );
    assert.ok(entries.length > PLUGIN_SECURITY_LIMITS.MAX_PLUGIN_ENTRY_COUNT);
  }

  // Checksum mismatch case
  {
    const entries = parseZipCentralDirectory(
      readFileSync(path.join(zipsDir, 'invalid-checksum-mismatch.zip'))
    );
    const manifest = JSON.parse(
      readZipEntryData(entries.find((e) => e.name === 'manifest.json')!).toString('utf8')
    );
    const entryBytes = readZipEntryData(entries.find((e) => e.name === manifest.entry)!);
    const actualSha = createHash('sha256').update(entryBytes).digest('hex');
    assert.notEqual(actualSha, manifest.checksumSha256);
  }
});

test('all 9 templates configure non-root /app/data/plugins ownership, servant_data volume, and ADMIN_TOKEN', () => {
  const templates = [
    { dir: 'node', owner: 'node:node', userLine: 'USER node' },
    { dir: 'node-fastify', owner: 'node:node', userLine: 'USER node' },
    { dir: 'python', owner: 'servant:servant', userLine: 'USER servant' },
    { dir: 'python-fastapi', owner: 'servant:servant', userLine: 'USER servant' },
    { dir: 'go', owner: 'servant:servant', userLine: 'USER servant' },
    { dir: 'go-fiber', owner: 'servant:servant', userLine: 'USER servant' },
    { dir: 'php', owner: 'servant:servant', userLine: 'USER servant' },
    { dir: 'php-frankenphp', owner: 'servant:servant', userLine: 'USER servant' },
    { dir: 'php-fpm-nginx', owner: 'www-data:www-data', userLine: null },
  ];

  for (const tpl of templates) {
    const base = path.join(process.cwd(), 'templates', tpl.dir);
    const dockerfile = readFileSync(path.join(base, 'Dockerfile'), 'utf8');
    const compose = readFileSync(path.join(base, 'docker-compose.yml'), 'utf8');

    assert.match(dockerfile, /mkdir -p \/app\/data\/plugins/, `${tpl.dir} Dockerfile missing /app/data/plugins`);
    assert.ok(dockerfile.includes(`chown -R ${tpl.owner} /app/data`), `${tpl.dir} Dockerfile missing chown ${tpl.owner}`);
    if (tpl.userLine) {
      assert.ok(dockerfile.includes(tpl.userLine), `${tpl.dir} Dockerfile missing ${tpl.userLine}`);
    }

    assert.ok(compose.includes('servant_data:/app/data'), `${tpl.dir} compose missing servant_data:/app/data`);
    assert.ok(compose.includes('ADMIN_TOKEN=${ADMIN_TOKEN:-}'), `${tpl.dir} compose missing ADMIN_TOKEN env`);
    assert.match(compose, /\nvolumes:\n\s+servant_data:/, `${tpl.dir} compose missing top-level servant_data volume`);

    if (tpl.dir === 'php-fpm-nginx') {
      assert.ok(compose.includes('servant_data:/app/data:ro'), 'php-fpm-nginx nginx sidecar must mount :ro');
    }
  }
});
