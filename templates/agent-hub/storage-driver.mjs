import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { isBlockedWebhookIp } from './state-store.mjs';

const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const BLOCKED_S3_HOSTNAMES = new Set([
  'localhost',
  'metadata',
  'metadata.goog',
  'metadata.google.internal',
]);
const BLOCKED_S3_SUFFIXES = ['.localhost', '.local', '.internal'];

export class StorageDriverError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = 'StorageDriverError';
    this.code = code;
    this.status = status;
  }
}

function encodeRfc3986(value) {
  return encodeURIComponent(String(value)).replace(/[!'()*]/g, (c) =>
    `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

function encodeS3Path(key) {
  return String(key || '')
    .split('/')
    .map((segment) => encodeRfc3986(segment))
    .join('/');
}

function sha256Hex(input) {
  return crypto.createHash('sha256').update(input).digest('hex');
}

function hmacSha256(key, data) {
  return crypto.createHmac('sha256', key).update(data).digest();
}

export function formatAmzDate(date = new Date()) {
  const iso = date.toISOString();
  const compact = iso.replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  return {
    amzDate: compact,
    dateStamp: compact.slice(0, 8),
  };
}

export function deriveSigV4SigningKey(secretAccessKey, dateStamp, region, service = 's3') {
  const kDate = hmacSha256(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, service);
  return hmacSha256(kService, 'aws4_request');
}

function resolveConfinedPath(baseDir, targetPath) {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  if (resolvedTarget === resolvedBase || !resolvedTarget.startsWith(`${resolvedBase}${path.sep}`)) {
    throw new StorageDriverError('INVALID_BLOB_HASH', 'Resolved path escapes storage directory', 400);
  }
  return resolvedTarget;
}

export function validateS3Endpoint(rawEndpoint, { allowPrivate = false } = {}) {
  let parsed;
  try {
    parsed = new URL(String(rawEndpoint || '').trim());
  } catch {
    throw new StorageDriverError('INVALID_S3_ENDPOINT', 'S3_ENDPOINT must be a valid URL', 400);
  }
  if (parsed.username || parsed.password) {
    throw new StorageDriverError('INVALID_S3_ENDPOINT', 'S3_ENDPOINT must not contain embedded credentials', 400);
  }
  if (parsed.protocol !== 'https:' && !(allowPrivate && parsed.protocol === 'http:')) {
    throw new StorageDriverError(
      'INVALID_S3_ENDPOINT',
      'S3_ENDPOINT must use https:// (set S3_ALLOW_PRIVATE_ENDPOINT=true for local http MinIO)',
      400
    );
  }
  const hostname = parsed.hostname.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!hostname) {
    throw new StorageDriverError('INVALID_S3_ENDPOINT', 'S3_ENDPOINT hostname is missing', 400);
  }
  if (!allowPrivate) {
    if (BLOCKED_S3_HOSTNAMES.has(hostname) || BLOCKED_S3_SUFFIXES.some((s) => hostname.endsWith(s))) {
      throw new StorageDriverError('S3_ENDPOINT_BLOCKED', `S3_ENDPOINT host "${hostname}" is blocked`, 403);
    }
    if (net.isIP(hostname) !== 0 && isBlockedWebhookIp(hostname)) {
      throw new StorageDriverError('S3_ENDPOINT_BLOCKED', `S3_ENDPOINT IP "${hostname}" is in a blocked range`, 403);
    }
  }
  return parsed;
}

export class LocalCasDriver {
  constructor({ blobsDir }) {
    this.kind = 'local-cas';
    this.blobsDir = blobsDir || '';
  }

  getInfo() {
    return {
      driver: 'local-cas',
      presignSupported: false,
      directUploadEndpoint: '/vfs/upload',
      contentAddressed: true,
    };
  }

  blobPathForHash(hash) {
    if (!this.blobsDir) {
      throw new StorageDriverError('STORAGE_MISCONFIGURED', 'LocalCasDriver blobsDir is not configured', 500);
    }
    if (!SHA256_HEX_RE.test(hash)) {
      throw new StorageDriverError('INVALID_BLOB_HASH', 'Invalid SHA-256 blob hash', 400);
    }
    const candidate = path.join(this.blobsDir, hash.slice(0, 2), hash.slice(2, 4), hash);
    return resolveConfinedPath(this.blobsDir, candidate);
  }

  exists(hash) {
    return fs.existsSync(this.blobPathForHash(hash));
  }

  stat(hash) {
    const p = this.blobPathForHash(hash);
    if (!fs.existsSync(p)) return null;
    const st = fs.statSync(p);
    return { size: st.size, mtimeMs: st.mtimeMs, path: p };
  }

  delete(hash) {
    const p = this.blobPathForHash(hash);
    if (!fs.existsSync(p)) return false;
    fs.unlinkSync(p);
    return true;
  }
}

export class S3CompatibleDriver {
  constructor({
    endpoint,
    bucket,
    region = 'auto',
    accessKeyId,
    secretAccessKey,
    forcePathStyle = true,
    allowPrivateEndpoint = false,
  }) {
    this.kind = 's3';
    this.allowPrivateEndpoint = Boolean(allowPrivateEndpoint);
    this.endpointUrl = validateS3Endpoint(endpoint, { allowPrivate: this.allowPrivateEndpoint });
    this.bucket = String(bucket || '').trim();
    if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(this.bucket)) {
      throw new StorageDriverError('INVALID_S3_BUCKET', 'S3_BUCKET name is invalid', 400);
    }
    this.region = String(region || 'auto').trim() || 'auto';
    this.accessKeyId = String(accessKeyId || '').trim();
    this.secretAccessKey = String(secretAccessKey || '').trim();
    if (!this.accessKeyId || !this.secretAccessKey) {
      throw new StorageDriverError('S3_CREDENTIALS_MISSING', 'S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY are required', 400);
    }
    this.forcePathStyle = Boolean(forcePathStyle);
  }

  getInfo() {
    return {
      driver: 's3',
      presignSupported: true,
      endpointOrigin: this.endpointUrl.origin,
      bucket: this.bucket,
      region: this.region,
      forcePathStyle: this.forcePathStyle,
      contentAddressed: true,
    };
  }

  objectKeyForHash(hash) {
    if (!SHA256_HEX_RE.test(hash)) {
      throw new StorageDriverError('INVALID_BLOB_HASH', 'Invalid SHA-256 blob hash', 400);
    }
    return `blobs/${hash.slice(0, 2)}/${hash.slice(2, 4)}/${hash}`;
  }

  buildObjectLocation(rawKey) {
    const cleanKey = String(rawKey || '').replace(/^\/+/, '');
    if (!cleanKey || cleanKey.includes('..')) {
      throw new StorageDriverError('INVALID_OBJECT_KEY', 'Invalid S3 object key', 400);
    }
    const basePath = this.endpointUrl.pathname.replace(/\/+$/, '');
    const encodedKey = encodeS3Path(cleanKey);

    if (this.forcePathStyle) {
      const canonicalUri = `${basePath}/${encodeRfc3986(this.bucket)}/${encodedKey}`;
      return {
        origin: this.endpointUrl.origin,
        host: this.endpointUrl.host,
        canonicalUri,
        key: cleanKey,
      };
    }

    const host = `${this.bucket}.${this.endpointUrl.host}`;
    const canonicalUri = `${basePath}/${encodedKey}`;
    return {
      origin: `${this.endpointUrl.protocol}//${host}`,
      host,
      canonicalUri,
      key: cleanKey,
    };
  }

  presignUrl({
    method = 'PUT',
    key,
    expiresSeconds = 300,
    extraQuery = {},
    now = new Date(),
  }) {
    const upperMethod = String(method || 'GET').toUpperCase();
    const boundedTtl = Math.max(10, Math.min(604800, Number(expiresSeconds) || 300));
    const { amzDate, dateStamp } = formatAmzDate(now);
    const credentialScope = `${dateStamp}/${this.region}/s3/aws4_request`;
    const loc = this.buildObjectLocation(key);

    const queryParams = {
      ...extraQuery,
      'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
      'X-Amz-Credential': `${this.accessKeyId}/${credentialScope}`,
      'X-Amz-Date': amzDate,
      'X-Amz-Expires': String(boundedTtl),
      'X-Amz-SignedHeaders': 'host',
    };

    const canonicalQueryString = Object.keys(queryParams)
      .sort()
      .map((k) => `${encodeRfc3986(k)}=${encodeRfc3986(queryParams[k])}`)
      .join('&');

    const canonicalHeaders = `host:${loc.host}\n`;
    const canonicalRequest = [
      upperMethod,
      loc.canonicalUri,
      canonicalQueryString,
      canonicalHeaders,
      'host',
      'UNSIGNED-PAYLOAD',
    ].join('\n');

    const stringToSign = [
      'AWS4-HMAC-SHA256',
      amzDate,
      credentialScope,
      sha256Hex(canonicalRequest),
    ].join('\n');

    const signingKey = deriveSigV4SigningKey(this.secretAccessKey, dateStamp, this.region, 's3');
    const signature = hmacSha256(signingKey, stringToSign).toString('hex');
    const finalUrl = `${loc.origin}${loc.canonicalUri}?${canonicalQueryString}&X-Amz-Signature=${signature}`;

    return {
      url: finalUrl,
      method: upperMethod,
      key: loc.key,
      bucket: this.bucket,
      expiresAt: new Date(now.getTime() + boundedTtl * 1000).toISOString(),
      expiresInSeconds: boundedTtl,
      signedHeaders: ['host'],
    };
  }

  presignPutUrl({ blobHash, key, expiresSeconds = 300, now = new Date() }) {
    const objectKey = key || this.objectKeyForHash(blobHash);
    return this.presignUrl({ method: 'PUT', key: objectKey, expiresSeconds, now });
  }

  presignGetUrl({
    blobHash,
    key,
    fileName = '',
    responseContentType = '',
    expiresSeconds = 300,
    now = new Date(),
  }) {
    const objectKey = key || this.objectKeyForHash(blobHash);
    const extraQuery = {};
    if (fileName) {
      const safeName = path.posix.basename(String(fileName)).replace(/[^a-zA-Z0-9._-]/g, '_');
      extraQuery['response-content-disposition'] = `attachment; filename="${safeName}"`;
    }
    if (responseContentType) {
      extraQuery['response-content-type'] = String(responseContentType);
    }
    return this.presignUrl({ method: 'GET', key: objectKey, expiresSeconds, extraQuery, now });
  }

  buildSignedHeaders({ method, key, payloadHash, contentType = '', now = new Date() }) {
    const upperMethod = String(method || 'GET').toUpperCase();
    const { amzDate, dateStamp } = formatAmzDate(now);
    const credentialScope = `${dateStamp}/${this.region}/s3/aws4_request`;
    const loc = this.buildObjectLocation(key);

    const headers = {
      host: loc.host,
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': amzDate,
    };
    if (contentType) {
      headers['content-type'] = contentType;
    }

    const sortedKeys = Object.keys(headers).sort();
    const canonicalHeaders = sortedKeys.map((k) => `${k}:${String(headers[k]).trim()}\n`).join('');
    const signedHeaders = sortedKeys.join(';');
    const canonicalRequest = [
      upperMethod,
      loc.canonicalUri,
      '',
      canonicalHeaders,
      signedHeaders,
      payloadHash,
    ].join('\n');

    const stringToSign = [
      'AWS4-HMAC-SHA256',
      amzDate,
      credentialScope,
      sha256Hex(canonicalRequest),
    ].join('\n');

    const signingKey = deriveSigV4SigningKey(this.secretAccessKey, dateStamp, this.region, 's3');
    const signature = hmacSha256(signingKey, stringToSign).toString('hex');

    const outHeaders = {
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': amzDate,
      Authorization: `AWS4-HMAC-SHA256 Credential=${this.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    };
    if (contentType) {
      outHeaders['content-type'] = contentType;
    }
    return { url: `${loc.origin}${loc.canonicalUri}`, headers: outHeaders };
  }

  async putObject(key, body, contentType = 'application/octet-stream', { fetchImpl = fetch } = {}) {
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(body ?? '');
    const payloadHash = sha256Hex(buf);
    const signed = this.buildSignedHeaders({ method: 'PUT', key, payloadHash, contentType });
    const resp = await fetchImpl(signed.url, {
      method: 'PUT',
      headers: signed.headers,
      body: buf,
      redirect: 'error',
    });
    return { ok: resp.ok, status: resp.status, etag: resp.headers.get('etag') || null, sha256: payloadHash };
  }

  async headObject(key, { fetchImpl = fetch } = {}) {
    const payloadHash = sha256Hex(Buffer.alloc(0));
    const signed = this.buildSignedHeaders({ method: 'HEAD', key, payloadHash });
    const resp = await fetchImpl(signed.url, {
      method: 'HEAD',
      headers: signed.headers,
      redirect: 'error',
    });
    if (resp.status === 404) {
      return null;
    }
    return {
      ok: resp.ok,
      status: resp.status,
      contentLength: Number(resp.headers.get('content-length') || 0),
      contentType: resp.headers.get('content-type') || '',
      etag: resp.headers.get('etag') || null,
    };
  }

  async deleteObject(key, { fetchImpl = fetch } = {}) {
    const payloadHash = sha256Hex(Buffer.alloc(0));
    const signed = this.buildSignedHeaders({ method: 'DELETE', key, payloadHash });
    const resp = await fetchImpl(signed.url, {
      method: 'DELETE',
      headers: signed.headers,
      redirect: 'error',
    });
    return { ok: resp.ok || resp.status === 404, status: resp.status };
  }
}

export function resolveStorageDriver(env = process.env, { blobsDir = '' } = {}) {
  const endpoint = String(env.S3_ENDPOINT || '').trim();
  const bucket = String(env.S3_BUCKET || '').trim();
  const accessKeyId = String(env.S3_ACCESS_KEY_ID || '').trim();
  const secretAccessKey = String(env.S3_SECRET_ACCESS_KEY || '').trim();
  const anySet = Boolean(endpoint || bucket || accessKeyId || secretAccessKey);

  if (!anySet) {
    return new LocalCasDriver({ blobsDir });
  }
  if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) {
    throw new StorageDriverError(
      'S3_PARTIAL_CONFIG',
      'S3 configuration is incomplete: set S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY_ID, and S3_SECRET_ACCESS_KEY together',
      500
    );
  }
  const region = String(env.S3_REGION || 'auto').trim() || 'auto';
  const forcePathStyle = String(env.S3_FORCE_PATH_STYLE ?? 'true').trim().toLowerCase() !== 'false';
  const allowPrivateEndpoint = String(env.S3_ALLOW_PRIVATE_ENDPOINT ?? 'false').trim().toLowerCase() === 'true';

  return new S3CompatibleDriver({
    endpoint,
    bucket,
    region,
    accessKeyId,
    secretAccessKey,
    forcePathStyle,
    allowPrivateEndpoint,
  });
}
