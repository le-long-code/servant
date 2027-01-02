import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AgentStateStore,
  StoreError,
  assertSafeWebhookTarget,
  parseWebhookAllowedHosts,
  resolveStorageBackend,
} from './state-store.mjs';
import {
  HybridVfsStore,
  SHA256_HEX_RE,
  VfsError,
  isActiveWebMime,
  normalizeBaseMime,
  normalizeVfsPath,
  normalizeWorkspace,
  parseHttpRange,
  validateMimeType,
} from './vfs-store.mjs';
import { StorageDriverError, resolveStorageDriver } from './storage-driver.mjs';
import { ZipSecurityError } from './zip-vfs.mjs';
import {
  buildToolDefinitions,
  computeToolsSchemaHash,
  createToolExecutor,
} from './domains/tool-registry.mjs';

export const PROTOCOL_VERSION = '2026-07-28';
export const SERVER_NAME = 'servant-agent-hub';
export const SERVER_VERSION = '3.0.0';
export const MAX_MCP_BODY_BYTES = 10 * 1024 * 1024; // 10 MiB to support base64 media & ZIP pack imports
const MAX_REST_JSON_BYTES = 64 * 1024;

const WORKSPACE_BRIEF_URI_RE = /^servant:\/\/workspace\/([a-z0-9][a-z0-9_-]{0,48})\/brief$/;
const DOWNLOAD_PATH_RE = /^\/vfs\/download\/([a-f0-9]{64})$/;
const SHARE_PATH_RE = /^\/vfs\/share\/(shr_[a-f0-9]{12})$/;
const JOB_REPLAY_PATH_RE = /^\/scheduler\/jobs\/([a-zA-Z0-9_-]{3,80})\/replay$/;


function constantTimeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) {
    return false;
  }
  const hashA = crypto.createHash('sha256').update(a, 'utf8').digest();
  const hashB = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

function parseOrigins(raw) {
  return String(raw || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseWebhookHosts(raw) {
  return parseWebhookAllowedHosts(raw);
}

function sanitizeDownloadFilename(raw, fallback) {
  const base = path.posix.basename(String(raw || fallback || 'file'));
  const cleaned = base.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120);
  return cleaned || 'file';
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  res.end(body);
}

function jsonRpcSuccess(id, result) {
  return { jsonrpc: '2.0', id: id ?? null, result };
}

function jsonRpcError(id, code, message, data = undefined) {
  const error = { code, message };
  if (data !== undefined) {
    error.data = data;
  }
  return { jsonrpc: '2.0', id: id ?? null, error };
}

function readBodyWithLimit(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let done = false;

    req.on('data', (chunk) => {
      if (done) {
        return;
      }
      total += chunk.length;
      if (total > maxBytes) {
        done = true;
        reject(Object.assign(new Error('Request body too large'), { code: 'PAYLOAD_TOO_LARGE', status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (!done) {
        done = true;
        resolve(Buffer.concat(chunks));
      }
    });

    req.on('error', (err) => {
      if (!done) {
        done = true;
        reject(err);
      }
    });
  });
}


export function createAgentHubServer(options = {}) {
  const env = options.env || process.env;
  const dataDir = options.dataDir || env.DATA_DIR || path.join(process.cwd(), 'data');
  const port = Number(options.port ?? env.PORT ?? 3100);
  const host = options.host || '0.0.0.0';
  const startedAt = Date.now();

  const mcpToken = String(options.mcpToken ?? env.MCP_TOKEN ?? '').trim();
  const mcpTokenPrevious = String(options.mcpTokenPrevious ?? env.MCP_TOKEN_PREVIOUS ?? '').trim();
  const mcpReadonlyToken = String(options.mcpReadonlyToken ?? env.MCP_READONLY_TOKEN ?? '').trim();
  const allowedOrigins = options.allowedOrigins || parseOrigins(env.MCP_ALLOWED_ORIGINS);
  const webhookAllowedHosts = options.webhookAllowedHosts || parseWebhookHosts(env.WEBHOOK_ALLOWED_HOSTS);
  const publicBaseUrl = String(options.publicBaseUrl ?? env.PUBLIC_BASE_URL ?? '').trim();

  // Fail closed when external Postgres is selected without an injected adapter.
  const backendInfo = resolveStorageBackend(env);
  if (backendInfo.backend === 'postgres' && !options.stateStore) {
    throw new StoreError(
      'POSTGRES_ADAPTER_REQUIRED',
      'DATABASE_URL selects PostgreSQL, but this zero-dependency container bundles node:sqlite only. Unset DATABASE_URL or inject a PostgreSQL stateStore adapter.',
      503
    );
  }

  const signingSecret = String(
    options.signingSecret ?? env.VFS_SIGNING_SECRET ?? crypto.randomBytes(32).toString('hex')
  ).trim();
  const webhookSecret = String(options.webhookSecret ?? env.WEBHOOK_SECRET ?? '').trim();

  const dnsLookup = typeof options.dnsLookup === 'function' ? options.dnsLookup : null;
  const stateStore =
    options.stateStore ||
    new AgentStateStore({
      dataDir,
      dbPath: options.dbPath,
      webhookSecret,
      webhookAllowedHosts,
      dnsLookup,
    });
  const ownsStateStore = !options.stateStore;

  const vfsStore =
    options.vfsStore ||
    new HybridVfsStore({
      dataDir,
      stateStore,
      signingSecret,
      maxFileBytes: options.maxFileBytes,
      workspaceQuotaBytes: options.workspaceQuotaBytes,
      zipLimits: options.zipLimits,
    });

  const storageDriver =
    options.storageDriver ||
    resolveStorageDriver(env, { blobsDir: vfsStore.blobsDir });

  const jobExecutor = options.jobExecutor || null;
  const schedulerIntervalSeconds = Number(options.schedulerIntervalSeconds ?? env.SCHEDULER_INTERVAL_SECONDS ?? 0);
  let schedulerTimer = null;

  const tools = buildToolDefinitions();
  const toolMap = new Map(tools.map((t) => [t.name, t]));
  const toolsSchemaHash = computeToolsSchemaHash(tools);

  function buildPresignUploadDescriptor({ workspace, filePath, mimeType, sha256, ttlSeconds = 300 }) {
    const ws = normalizeWorkspace(workspace || 'default');
    const cleanPath = normalizeVfsPath(filePath);
    if (cleanPath.startsWith('packs/')) {
      throw new VfsError('READ_ONLY_MOUNT', 'Cannot upload into read-only /packs mount namespace', 403);
    }
    const resolvedMime = validateMimeType(mimeType, cleanPath);
    if (isActiveWebMime(resolvedMime)) {
      throw new VfsError(
        'ACTIVE_CONTENT_BLOCKED',
        `Active web MIME type is blocked for multimedia upload: ${normalizeBaseMime(resolvedMime)}`,
        415
      );
    }
    const normalizedSha = String(sha256 || '').trim().toLowerCase();
    if (normalizedSha && !SHA256_HEX_RE.test(normalizedSha)) {
      throw new VfsError('INVALID_BLOB_HASH', 'sha256 must be a 64-character lowercase hex digest', 400);
    }
    const boundedTtl = Math.max(30, Math.min(3600, Number(ttlSeconds) || 300));

    if (storageDriver.kind === 's3') {
      // Always stage presigned uploads under a fresh UUID key so clients cannot overwrite verified CAS blobs.
      const safeName = path.posix.basename(cleanPath).replace(/[^a-zA-Z0-9._-]/g, '_');
      const objectKey = `staging/${ws}/${crypto.randomUUID()}-${safeName}`;
      const presigned = storageDriver.presignPutUrl({ key: objectKey, expiresSeconds: boundedTtl });
      return {
        driver: 's3',
        presignSupported: true,
        workspace: ws,
        path: cleanPath,
        mimeType: resolvedMime,
        uploadMethod: 'PUT',
        uploadUrl: presigned.url,
        objectKey: presigned.key,
        bucket: presigned.bucket,
        expiresAt: presigned.expiresAt,
        signedHeaders: presigned.signedHeaders,
      };
    }

    const qs = new URLSearchParams({ workspace: ws, path: cleanPath, mime: resolvedMime });
    if (normalizedSha) qs.set('sha256', normalizedSha);
    const relUrl = `/vfs/upload?${qs.toString()}`;
    return {
      driver: 'local-cas',
      presignSupported: false,
      workspace: ws,
      path: cleanPath,
      mimeType: resolvedMime,
      uploadMethod: 'POST',
      uploadUrl: publicBaseUrl ? `${publicBaseUrl.replace(/\/$/, '')}${relUrl}` : relUrl,
      requiresBearerAuth: true,
      note: 'Configure S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY_ID, and S3_SECRET_ACCESS_KEY for direct S3 SigV4 presigned uploads.',
    };
  }

  function getQuotasPayload() {
    return {
      service: SERVER_NAME,
      version: SERVER_VERSION,
      protocolVersion: PROTOCOL_VERSION,
      toolsCount: tools.length,
      toolsSchemaHash,
      tools_schema_hash: toolsSchemaHash,
      ...vfsStore.getQuotas(),
    };
  }

  function getStatusPayload() {
    return {
      service: SERVER_NAME,
      version: SERVER_VERSION,
      protocolVersion: PROTOCOL_VERSION,
      backend: backendInfo.backend,
      backendNote: backendInfo.note,
      mediaStorageDriver: storageDriver.kind,
      uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
      toolCount: tools.length,
      toolsSchemaHash,
      tools_schema_hash: toolsSchemaHash,
      signingConfigured: Boolean(vfsStore.signingSecret),
      webhookSigningConfigured: Boolean(webhookSecret),
      schedulerIntervalSeconds: schedulerIntervalSeconds > 0 ? schedulerIntervalSeconds : 0,
      timestamp: new Date().toISOString(),
    };
  }

  function authenticate(req) {
    if (!mcpToken && !mcpReadonlyToken) {
      return { ok: false, httpStatus: 503, rpcCode: -32003, code: 'MCP_TOKEN_UNCONFIGURED', message: 'Neither MCP_TOKEN nor MCP_READONLY_TOKEN is configured' };
    }
    const authHeader = String(req.headers.authorization || '').trim();
    const spaceIdx = authHeader.search(/\s/);
    if (spaceIdx === -1 || authHeader.slice(0, spaceIdx).toLowerCase() !== 'bearer') {
      return { ok: false, httpStatus: 401, rpcCode: -32001, code: 'UNAUTHORIZED', message: 'Missing or invalid Bearer token' };
    }
    const provided = authHeader.slice(spaceIdx + 1).trim();
    if (!provided) {
      return { ok: false, httpStatus: 401, rpcCode: -32001, code: 'UNAUTHORIZED', message: 'Missing or invalid Bearer token' };
    }
    if (mcpToken && constantTimeEqual(provided, mcpToken)) {
      return { ok: true, role: 'operator', readOnly: false, rotationSlot: 'current' };
    }
    if (mcpTokenPrevious && constantTimeEqual(provided, mcpTokenPrevious)) {
      return { ok: true, role: 'operator', readOnly: false, rotationSlot: 'previous' };
    }
    if (mcpReadonlyToken && constantTimeEqual(provided, mcpReadonlyToken)) {
      return { ok: true, role: 'readonly', readOnly: true, rotationSlot: 'readonly' };
    }
    return { ok: false, httpStatus: 401, rpcCode: -32001, code: 'UNAUTHORIZED', message: 'Invalid Bearer token' };
  }

  function checkOrigin(req) {
    const origin = String(req.headers.origin || '').trim();
    if (!origin) {
      return true;
    }
    if (allowedOrigins.length === 0) {
      return false;
    }
    return allowedOrigins.includes(origin);
  }

  const callTool = createToolExecutor({
    tools,
    toolMap,
    toolsSchemaHash,
    serverName: SERVER_NAME,
    serverVersion: SERVER_VERSION,
    protocolVersion: PROTOCOL_VERSION,
    backendInfo,
    stateStore,
    vfsStore,
    publicBaseUrl,
    webhookAllowedHosts,
    dnsLookup,
    jobExecutor,
    buildPresignUploadDescriptor,
    getStatusPayload,
  });

  function handleResourceRead(uri) {
    if (uri === 'servant://hub/status') {
      const payload = getStatusPayload();
      return {
        contents: [
          {
            uri,
            mimeType: 'application/json',
            text: JSON.stringify(payload, null, 2),
          },
        ],
      };
    }
    if (uri === 'servant://hub/quotas') {
      const payload = getQuotasPayload();
      return {
        contents: [
          {
            uri,
            mimeType: 'application/json',
            text: JSON.stringify(payload, null, 2),
          },
        ],
      };
    }
    const briefMatch = WORKSPACE_BRIEF_URI_RE.exec(String(uri || ''));
    if (briefMatch) {
      const ws = normalizeWorkspace(briefMatch[1]);
      const payload = stateStore.getWorkspaceBrief(ws);
      payload.storageBackend = backendInfo.backend;
      return {
        contents: [
          {
            uri,
            mimeType: 'application/json',
            text: JSON.stringify(payload, null, 2),
          },
        ],
      };
    }
    return null;
  }

  async function handleMcpRequest(req, res) {
    const mcpHeaders = { 'MCP-Protocol-Version': PROTOCOL_VERSION };
    if (req.method !== 'POST') {
      return sendJson(res, 405, jsonRpcError(null, -32600, 'Method not allowed; use POST', { code: 'METHOD_NOT_ALLOWED' }), {
        ...mcpHeaders,
        Allow: 'POST',
      });
    }

    if (!checkOrigin(req)) {
      return sendJson(res, 403, jsonRpcError(null, -32002, 'Origin not allowed', { code: 'ORIGIN_NOT_ALLOWED' }), mcpHeaders);
    }

    const auth = authenticate(req);
    if (!auth.ok) {
      return sendJson(res, auth.httpStatus, jsonRpcError(null, auth.rpcCode, auth.message, { code: auth.code }), mcpHeaders);
    }

    let rawBuf;
    try {
      rawBuf = await readBodyWithLimit(req, MAX_MCP_BODY_BYTES);
    } catch (err) {
      if (err?.code === 'PAYLOAD_TOO_LARGE') {
        return sendJson(res, 413, jsonRpcError(null, -32600, 'Request body exceeds 10 MiB limit', { code: 'PAYLOAD_TOO_LARGE' }), mcpHeaders);
      }
      return sendJson(res, 400, jsonRpcError(null, -32600, 'Failed reading request body', { code: 'INVALID_REQUEST' }), mcpHeaders);
    }

    let body;
    try {
      body = JSON.parse(rawBuf.toString('utf8'));
    } catch {
      return sendJson(res, 400, jsonRpcError(null, -32700, 'Parse error: invalid JSON', { code: 'PARSE_ERROR' }), mcpHeaders);
    }

    if (Array.isArray(body) || !body || typeof body !== 'object' || body.jsonrpc !== '2.0' || typeof body.method !== 'string') {
      return sendJson(res, 400, jsonRpcError(null, -32600, 'Invalid JSON-RPC 2.0 single request object', { code: 'INVALID_REQUEST' }), mcpHeaders);
    }

    const { id, method, params } = body;
    const mirrorMethod = String(req.headers['mcp-method'] || '').trim();
    if (mirrorMethod && mirrorMethod !== method) {
      return sendJson(res, 200, jsonRpcError(id, -32602, 'Mcp-Method header does not match JSON-RPC method', { code: 'INVALID_PARAMS' }), mcpHeaders);
    }

    const mirrorName = String(req.headers['mcp-name'] || '').trim();
    if (mirrorName && (method === 'tools/call' || method === 'resources/read')) {
      const expectedName = method === 'tools/call' ? String(params?.name || '') : String(params?.uri || '');
      if (mirrorName !== expectedName) {
        return sendJson(res, 200, jsonRpcError(id, -32602, 'Mcp-Name header does not match request target', { code: 'INVALID_PARAMS' }), mcpHeaders);
      }
    }

    if (method.startsWith('notifications/') && id === undefined) {
      res.writeHead(202, { ...mcpHeaders, 'Cache-Control': 'no-store' });
      res.end();
      return;
    }

    if (method === 'initialize') {
      return sendJson(
        res,
        200,
        jsonRpcSuccess(id, {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: {
            tools: { listChanged: false },
            resources: { subscribe: false, listChanged: false },
          },
          serverInfo: {
            name: SERVER_NAME,
            version: SERVER_VERSION,
          },
        }),
        mcpHeaders
      );
    }

    if (method === 'notifications/initialized' || method === 'ping') {
      return sendJson(res, 200, jsonRpcSuccess(id, {}), mcpHeaders);
    }

    if (method === 'tools/list') {
      return sendJson(res, 200, jsonRpcSuccess(id, { tools }), mcpHeaders);
    }

    if (method === 'tools/call') {
      const toolName = String(params?.name || '');
      const toolArgs = params?.arguments || {};
      const outcome = await callTool(toolName, toolArgs, auth);
      if (outcome.rpcError) {
        return sendJson(res, 200, jsonRpcError(id, outcome.rpcError.code, outcome.rpcError.message, outcome.rpcError.data), mcpHeaders);
      }
      return sendJson(res, 200, jsonRpcSuccess(id, outcome.result), mcpHeaders);
    }

    if (method === 'resources/list') {
      return sendJson(
        res,
        200,
        jsonRpcSuccess(id, {
          resources: [
            {
              uri: 'servant://hub/status',
              name: 'Agent Hub Status',
              mimeType: 'application/json',
              description: 'Runtime version, storage backend, uptime, and capability summary.',
            },
            {
              uri: 'servant://hub/quotas',
              name: 'Agent Hub Quotas & Sync Capabilities',
              mimeType: 'application/json',
              description: 'Max file size, workspace quota, disallowed extensions, toolsSchemaHash, and sync capability flags.',
            },
            {
              uri: 'servant://workspace/default/brief',
              name: 'Default Workspace Brief',
              mimeType: 'application/json',
              description: 'Compact one-shot context brief for the default workspace.',
            },
          ],
          resourceTemplates: [
            {
              uriTemplate: 'servant://workspace/{workspace}/brief',
              name: 'Workspace Context Brief',
              mimeType: 'application/json',
              description: 'Compact context brief for any workspace.',
            },
          ],
        }),
        mcpHeaders
      );
    }

    if (method === 'resources/read') {
      const uri = String(params?.uri || '');
      const content = handleResourceRead(uri);
      if (!content) {
        return sendJson(res, 200, jsonRpcError(id, -32602, `Unknown resource URI: ${uri}`, { code: 'INVALID_PARAMS' }), mcpHeaders);
      }
      return sendJson(res, 200, jsonRpcSuccess(id, content), mcpHeaders);
    }

    return sendJson(res, 200, jsonRpcError(id, -32601, `Method not found: ${method}`, { code: 'METHOD_NOT_FOUND' }), mcpHeaders);
  }

  async function handleStreamingUpload(req, res, urlObj) {
    if (req.method !== 'POST' && req.method !== 'PUT') {
      return sendJson(res, 405, { error: { code: 'METHOD_NOT_ALLOWED', message: 'Use POST or PUT for streaming uploads' } }, {
        Allow: 'POST, PUT',
      });
    }

    if (!checkOrigin(req)) {
      return sendJson(res, 403, { error: { code: 'ORIGIN_NOT_ALLOWED', message: 'Origin not allowed' } });
    }

    const auth = authenticate(req);
    if (!auth.ok) {
      return sendJson(res, auth.httpStatus, { error: { code: auth.code, message: auth.message } });
    }
    if (auth.readOnly) {
      return sendJson(res, 403, {
        error: { code: 'READ_ONLY_TOKEN', message: 'Read-only token cannot upload media files' },
      });
    }

    const workspace = urlObj.searchParams.get('workspace') || String(req.headers['x-media-workspace'] || 'default');
    const filePath = urlObj.searchParams.get('path') || String(req.headers['x-media-path'] || '');
    const rawQueryMime = urlObj.searchParams.get('mime') || '';
    const rawHeaderMime = String(req.headers['content-type'] || '');
    const headerBaseMime = normalizeBaseMime(rawHeaderMime);
    const mimeType = rawQueryMime
      || (headerBaseMime && headerBaseMime !== 'application/octet-stream' && headerBaseMime !== 'multipart/form-data'
        ? rawHeaderMime
        : undefined);
    const expectedSha256 = urlObj.searchParams.get('sha256') || String(req.headers['x-media-sha256'] || '');
    const rawTags = urlObj.searchParams.get('tags') || String(req.headers['x-media-tags'] || '');
    const tags = rawTags
      ? rawTags.split(',').map((t) => t.trim()).filter(Boolean)
      : [];

    if (!filePath) {
      return sendJson(res, 400, { error: { code: 'INVALID_PATH', message: 'Query param "path" or header "X-Media-Path" is required' } });
    }

    const actor = `${auth.role}:${auth.rotationSlot}`;
    try {
      const saved = await vfsStore.putFileStream({
        workspace,
        filePath,
        stream: req,
        mimeType,
        tags,
        owner: actor,
        expectedSha256,
      });

      let signedDownload = null;
      if (vfsStore.signingSecret) {
        signedDownload = vfsStore.signDownloadUrl({
          workspace: saved.workspace,
          blobHash: saved.blobHash,
          mimeType: saved.mimeType,
          fileName: path.posix.basename(saved.path),
          ttlSeconds: 300,
          baseUrl: publicBaseUrl,
        });
      }

      const statusCode = saved.updated || saved.deduplicated ? 200 : 201;
      return sendJson(res, statusCode, {
        ...saved,
        downloadUrl: signedDownload?.url || null,
        downloadExpiresAt: signedDownload?.expiresAt || null,
      });
    } catch (err) {
      const status = err instanceof VfsError ? err.status : 500;
      const code = err instanceof VfsError ? err.code : 'UPLOAD_FAILED';
      const message = err?.message || 'Streaming upload failed';
      res.once('finish', () => {
        if (!req.destroyed) {
          req.destroy();
        }
      });
      return sendJson(res, status, { error: { code, message } }, { Connection: 'close' });
    }
  }

  function handleSignedDownload(req, res, urlObj) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return sendJson(res, 405, { error: 'METHOD_NOT_ALLOWED' }, { Allow: 'GET, HEAD' });
    }
    const match = DOWNLOAD_PATH_RE.exec(urlObj.pathname);
    if (!match) {
      return sendJson(res, 404, { error: 'NOT_FOUND' });
    }
    const blobHash = match[1];
    const wsRaw = urlObj.searchParams.get('ws') || 'default';
    let ws;
    try {
      ws = normalizeWorkspace(wsRaw);
    } catch {
      return sendJson(res, 403, { error: 'INVALID_SIGNATURE' });
    }
    const exp = urlObj.searchParams.get('exp') || '';
    const fileName = urlObj.searchParams.get('name') || blobHash;
    const signature = urlObj.searchParams.get('sig') || '';
    const valid = vfsStore.verifyDownloadSignature({
      workspace: ws,
      blobHash,
      expiresAtStr: exp,
      fileName,
      signature,
    });
    if (!valid) {
      return sendJson(res, 403, { error: 'INVALID_OR_EXPIRED_SIGNATURE' });
    }

    let blobPath;
    try {
      blobPath = vfsStore.blobPathForHash(blobHash);
    } catch {
      return sendJson(res, 400, { error: 'INVALID_BLOB_HASH' });
    }
    const resolvedBlobsRoot = path.resolve(vfsStore.blobsDir);
    if (!path.resolve(blobPath).startsWith(`${resolvedBlobsRoot}${path.sep}`)) {
      return sendJson(res, 400, { error: 'INVALID_BLOB_HASH' });
    }
    if (!fs.existsSync(blobPath)) {
      return sendJson(res, 404, { error: 'BLOB_NOT_FOUND' });
    }

    const stat = fs.statSync(blobPath);
    const safeName = sanitizeDownloadFilename(fileName, blobHash);
    let mimeType = 'application/octet-stream';
    const requestedMime = urlObj.searchParams.get('mime');
    if (requestedMime) {
      try {
        const candidate = validateMimeType(requestedMime, safeName);
        // Never emit scriptable/active web MIME types on download origin.
        mimeType = isActiveWebMime(candidate) ? 'application/octet-stream' : normalizeBaseMime(candidate);
      } catch {
        mimeType = 'application/octet-stream';
      }
    }

    const baseHeaders = {
      'Content-Type': mimeType,
      'Content-Disposition': `attachment; filename="${safeName}"`,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, max-age=31536000, immutable',
      'Accept-Ranges': 'bytes',
      ETag: `"sha256-${blobHash}"`,
    };

    const pipeBlob = (options = undefined) => {
      const readStream = fs.createReadStream(blobPath, options);
      const cleanup = () => {
        if (!readStream.destroyed) {
          readStream.destroy();
        }
      };
      res.on('close', cleanup);
      readStream.on('error', () => {
        cleanup();
        if (!res.headersSent) {
          sendJson(res, 500, { error: 'READ_FAILED' });
        } else {
          res.end();
        }
      });
      readStream.pipe(res);
    };

    const range = parseHttpRange(req.headers.range, stat.size);
    if (range?.invalid) {
      res.writeHead(416, {
        ...baseHeaders,
        'Content-Range': `bytes */${stat.size}`,
      });
      res.end();
      return;
    }

    if (range) {
      const length = range.end - range.start + 1;
      res.writeHead(206, {
        ...baseHeaders,
        'Content-Range': `bytes ${range.start}-${range.end}/${stat.size}`,
        'Content-Length': length,
      });
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      pipeBlob({ start: range.start, end: range.end });
      return;
    }

    res.writeHead(200, {
      ...baseHeaders,
      'Content-Length': stat.size,
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    pipeBlob();
  }

  function authorizeRest(req, res, { requireOperator = false, mutationMessage = 'Read-only token cannot perform this action' } = {}) {
    if (!checkOrigin(req)) {
      sendJson(res, 403, { error: { code: 'ORIGIN_NOT_ALLOWED', message: 'Origin not allowed' } });
      return null;
    }
    const auth = authenticate(req);
    if (!auth.ok) {
      sendJson(res, auth.httpStatus, { error: { code: auth.code, message: auth.message } });
      return null;
    }
    if (requireOperator && auth.readOnly) {
      sendJson(res, 403, { error: { code: 'READ_ONLY_TOKEN', message: mutationMessage } });
      return null;
    }
    return auth;
  }

  async function readOptionalJsonBody(req) {
    const raw = await readBodyWithLimit(req, MAX_REST_JSON_BYTES);
    if (raw.length === 0) {
      return {};
    }
    const parsed = JSON.parse(raw.toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new VfsError('INVALID_REQUEST', 'Request body must be a JSON object', 400);
    }
    return parsed;
  }

  function handleDomainError(res, err, fallbackCode = 'INTERNAL_ERROR') {
    if (err instanceof StoreError || err instanceof VfsError || err instanceof StorageDriverError || err instanceof ZipSecurityError) {
      return sendJson(res, err.status || 400, {
        error: { code: err.code || fallbackCode, message: err.message },
      });
    }
    if (err?.code === 'PAYLOAD_TOO_LARGE') {
      return sendJson(res, 413, { error: { code: 'PAYLOAD_TOO_LARGE', message: 'Request body too large' } });
    }
    if (err instanceof SyntaxError) {
      return sendJson(res, 400, { error: { code: 'INVALID_JSON', message: 'Invalid JSON request body' } });
    }
    return sendJson(res, 500, { error: { code: fallbackCode, message: err?.message || 'Unexpected error' } });
  }

  function handleVfsListRest(req, res, urlObj) {
    if (req.method !== 'GET') {
      return sendJson(res, 405, { error: { code: 'METHOD_NOT_ALLOWED', message: 'Use GET' } }, { Allow: 'GET' });
    }
    const auth = authorizeRest(req, res, { requireOperator: false });
    if (!auth) return;
    try {
      const workspace = urlObj.searchParams.get('workspace') || 'default';
      const prefix = urlObj.searchParams.get('prefix') || '';
      const includePacks = urlObj.searchParams.get('includePacks') !== 'false';
      const limit = Number.parseInt(urlObj.searchParams.get('limit') || '100', 10) || 100;
      return sendJson(res, 200, vfsStore.listFiles({ workspace, prefix, includePacks, limit }));
    } catch (err) {
      return handleDomainError(res, err, 'VFS_LIST_FAILED');
    }
  }

  function handleVfsDeleteRest(req, res, urlObj) {
    if (req.method !== 'DELETE') {
      return sendJson(res, 405, { error: { code: 'METHOD_NOT_ALLOWED', message: 'Use DELETE' } }, { Allow: 'DELETE' });
    }
    const auth = authorizeRest(req, res, {
      requireOperator: true,
      mutationMessage: 'Read-only token cannot delete media files',
    });
    if (!auth) return;
    const workspace = urlObj.searchParams.get('workspace') || String(req.headers['x-media-workspace'] || 'default');
    const filePath = urlObj.searchParams.get('path') || String(req.headers['x-media-path'] || '');
    if (!filePath) {
      return sendJson(res, 400, { error: { code: 'INVALID_PATH', message: 'Query param "path" or header "X-Media-Path" is required' } });
    }
    try {
      const actor = `${auth.role}:${auth.rotationSlot}`;
      return sendJson(res, 200, vfsStore.deleteFile(workspace, filePath, actor));
    } catch (err) {
      return handleDomainError(res, err, 'VFS_DELETE_FAILED');
    }
  }

  function handleVfsStorageInfoRest(req, res) {
    if (req.method !== 'GET') {
      return sendJson(res, 405, { error: { code: 'METHOD_NOT_ALLOWED', message: 'Use GET' } }, { Allow: 'GET' });
    }
    const auth = authorizeRest(req, res, { requireOperator: false });
    if (!auth) return;
    return sendJson(res, 200, storageDriver.getInfo());
  }

  async function handleVfsPresignUploadRest(req, res) {
    if (req.method !== 'POST') {
      return sendJson(res, 405, { error: { code: 'METHOD_NOT_ALLOWED', message: 'Use POST' } }, { Allow: 'POST' });
    }
    const auth = authorizeRest(req, res, {
      requireOperator: true,
      mutationMessage: 'Read-only token cannot request upload URLs',
    });
    if (!auth) return;
    try {
      const body = await readOptionalJsonBody(req);
      const descriptor = buildPresignUploadDescriptor({
        workspace: body.workspace || 'default',
        filePath: body.path,
        mimeType: body.mimeType,
        sha256: body.sha256,
        ttlSeconds: body.ttlSeconds ?? 300,
      });
      return sendJson(res, 200, descriptor);
    } catch (err) {
      return handleDomainError(res, err, 'PRESIGN_FAILED');
    }
  }

  function handleRevocableShareDownload(req, res, urlObj) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return sendJson(res, 405, { error: 'METHOD_NOT_ALLOWED' }, { Allow: 'GET, HEAD' });
    }
    const match = SHARE_PATH_RE.exec(urlObj.pathname);
    if (!match) {
      return sendJson(res, 404, { error: 'NOT_FOUND' });
    }
    const shareId = match[1];
    const sig = urlObj.searchParams.get('sig') || '';
    if (!vfsStore.verifyShareSignature({ shareId, signature: sig })) {
      return sendJson(res, 403, { error: 'INVALID_SIGNATURE' });
    }

    const share = stateStore.getVfsShare(shareId);
    if (!share) {
      return sendJson(res, 404, { error: 'SHARE_NOT_FOUND' });
    }
    if (share.revokedAt) {
      return sendJson(res, 410, { error: 'SHARE_REVOKED' });
    }
    if (new Date(share.expiresAt).getTime() <= Date.now()) {
      return sendJson(res, 410, { error: 'SHARE_EXPIRED' });
    }
    if (share.maxDownloads !== null && share.downloadCount >= share.maxDownloads) {
      return sendJson(res, 410, { error: 'SHARE_DOWNLOAD_LIMIT_REACHED' });
    }

    let blobPath;
    try {
      blobPath = vfsStore.blobPathForHash(share.blobHash);
    } catch {
      return sendJson(res, 400, { error: 'INVALID_BLOB_HASH' });
    }
    const resolvedBlobsRoot = path.resolve(vfsStore.blobsDir);
    if (!path.resolve(blobPath).startsWith(`${resolvedBlobsRoot}${path.sep}`)) {
      return sendJson(res, 400, { error: 'INVALID_BLOB_HASH' });
    }
    if (!fs.existsSync(blobPath)) {
      return sendJson(res, 404, { error: 'BLOB_NOT_FOUND' });
    }

    const stat = fs.statSync(blobPath);
    const range = parseHttpRange(req.headers.range, stat.size);
    const safeName = sanitizeDownloadFilename(share.fileName, share.blobHash);
    const safeMime = isActiveWebMime(share.mimeType) ? 'application/octet-stream' : normalizeBaseMime(share.mimeType || 'application/octet-stream');
    const disp = share.disposition === 'inline' ? 'inline' : 'attachment';
    const baseHeaders = {
      'Content-Type': safeMime,
      'Content-Disposition': `${disp}; filename="${safeName}"`,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, no-store, max-age=0',
      'Accept-Ranges': 'bytes',
      ETag: `"sha256-${share.blobHash}"`,
    };

    if (range?.invalid) {
      res.writeHead(416, { ...baseHeaders, 'Content-Range': `bytes */${stat.size}` });
      res.end();
      return;
    }

    if (req.method === 'GET') {
      const consumed = stateStore.consumeVfsShareDownload(shareId);
      if (!consumed.ok) {
        const latest = consumed.share;
        const code = !latest ? 'SHARE_NOT_FOUND' : latest.revokedAt ? 'SHARE_REVOKED' : 'SHARE_DOWNLOAD_LIMIT_REACHED';
        return sendJson(res, latest ? 410 : 404, { error: code });
      }
    }

    const pipeBlob = (options = undefined) => {
      const readStream = fs.createReadStream(blobPath, options);
      const cleanup = () => {
        if (!readStream.destroyed) readStream.destroy();
      };
      res.on('close', cleanup);
      readStream.on('error', () => {
        cleanup();
        if (!res.headersSent) sendJson(res, 500, { error: 'READ_FAILED' });
        else res.end();
      });
      readStream.pipe(res);
    };

    if (range) {
      res.writeHead(206, {
        ...baseHeaders,
        'Content-Range': `bytes ${range.start}-${range.end}/${stat.size}`,
        'Content-Length': range.end - range.start + 1,
      });
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      pipeBlob({ start: range.start, end: range.end });
      return;
    }

    res.writeHead(200, { ...baseHeaders, 'Content-Length': stat.size });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    pipeBlob();
  }

  async function handleVfsGcRest(req, res) {
    if (req.method !== 'POST') {
      return sendJson(res, 405, { error: { code: 'METHOD_NOT_ALLOWED', message: 'Use POST' } }, { Allow: 'POST' });
    }
    const auth = authorizeRest(req, res, {
      requireOperator: true,
      mutationMessage: 'Read-only token cannot run garbage collection',
    });
    if (!auth) return;
    try {
      const body = await readOptionalJsonBody(req);
      const graceDays = body.graceDays === undefined ? 7 : Number(body.graceDays);
      const dryRun = Boolean(body.dryRun);
      const actor = `${auth.role}:${auth.rotationSlot}`;
      const result = vfsStore.collectGarbage({ graceDays, dryRun, actor });
      return sendJson(res, 200, result);
    } catch (err) {
      return handleDomainError(res, err, 'VFS_GC_FAILED');
    }
  }

  function handleSchedulerListRest(req, res, urlObj) {
    if (req.method !== 'GET') {
      return sendJson(res, 405, { error: { code: 'METHOD_NOT_ALLOWED', message: 'Use GET' } }, { Allow: 'GET' });
    }
    const auth = authorizeRest(req, res, { requireOperator: false });
    if (!auth) return;
    try {
      const workspace = normalizeWorkspace(urlObj.searchParams.get('workspace') || 'default');
      const status = urlObj.searchParams.get('status') || null;
      const limit = Number.parseInt(urlObj.searchParams.get('limit') || '50', 10) || 50;
      const jobs = stateStore.listJobs(workspace, status, limit);
      return sendJson(res, 200, { workspace, count: jobs.length, jobs });
    } catch (err) {
      return handleDomainError(res, err, 'SCHEDULER_LIST_FAILED');
    }
  }

  async function handleSchedulerReplayRest(req, res, urlObj, jobId) {
    if (req.method !== 'POST') {
      return sendJson(res, 405, { error: { code: 'METHOD_NOT_ALLOWED', message: 'Use POST' } }, { Allow: 'POST' });
    }
    const auth = authorizeRest(req, res, {
      requireOperator: true,
      mutationMessage: 'Read-only token cannot replay scheduled jobs',
    });
    if (!auth) return;
    try {
      const body = await readOptionalJsonBody(req);
      const workspace = normalizeWorkspace(urlObj.searchParams.get('workspace') || body.workspace || 'default');
      const actor = `${auth.role}:${auth.rotationSlot}`;
      const replayed = stateStore.replayJob(workspace, jobId, actor);
      return sendJson(res, 200, replayed);
    } catch (err) {
      return handleDomainError(res, err, 'SCHEDULER_REPLAY_FAILED');
    }
  }

  const server = http.createServer(async (req, res) => {
    try {
      const urlObj = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);

      if (urlObj.pathname === '/health') {
        return sendJson(res, 200, {
          status: 'healthy',
          ...getStatusPayload(),
        });
      }

      if (urlObj.pathname === '/') {
        return sendJson(res, 200, {
          service: SERVER_NAME,
          version: SERVER_VERSION,
          status: 'ok',
          mcpEndpoint: '/mcp',
          uploadEndpoint: '/vfs/upload',
          endpoints: {
            mcp: '/mcp',
            vfsUpload: '/vfs/upload',
            vfsFiles: '/vfs/files',
            vfsDelete: '/vfs/file',
            vfsStorageInfo: '/vfs/storage-info',
            vfsPresignUpload: '/vfs/presign-upload',
            vfsGc: '/vfs/gc',
            vfsDownload: '/vfs/download/:sha256',
            vfsShare: '/vfs/share/:shareId',
            schedulerJobs: '/scheduler/jobs',
            schedulerReplay: '/scheduler/jobs/:id/replay',
          },
          protocolVersion: PROTOCOL_VERSION,
          backend: backendInfo.backend,
          mediaStorageDriver: storageDriver.kind,
          timestamp: new Date().toISOString(),
        });
      }

      if (urlObj.pathname === '/mcp') {
        return await handleMcpRequest(req, res);
      }

      if (urlObj.pathname === '/vfs/upload') {
        return await handleStreamingUpload(req, res, urlObj);
      }

      if (urlObj.pathname === '/vfs/files') {
        return handleVfsListRest(req, res, urlObj);
      }

      if (urlObj.pathname === '/vfs/file') {
        return handleVfsDeleteRest(req, res, urlObj);
      }

      if (urlObj.pathname === '/vfs/storage-info') {
        return handleVfsStorageInfoRest(req, res);
      }

      if (urlObj.pathname === '/vfs/presign-upload') {
        return await handleVfsPresignUploadRest(req, res);
      }

      if (urlObj.pathname === '/vfs/gc') {
        return await handleVfsGcRest(req, res);
      }

      if (urlObj.pathname.startsWith('/vfs/download/')) {
        return handleSignedDownload(req, res, urlObj);
      }

      if (urlObj.pathname.startsWith('/vfs/share/')) {
        return handleRevocableShareDownload(req, res, urlObj);
      }

      if (urlObj.pathname === '/scheduler/jobs') {
        return handleSchedulerListRest(req, res, urlObj);
      }

      const replayMatch = JOB_REPLAY_PATH_RE.exec(urlObj.pathname);
      if (replayMatch) {
        return await handleSchedulerReplayRest(req, res, urlObj, replayMatch[1]);
      }

      return sendJson(res, 404, { error: 'NOT_FOUND' });
    } catch (err) {
      return sendJson(res, 500, { error: 'INTERNAL_ERROR', message: err?.message || 'Unexpected error' });
    }
  });

  function startScheduler() {
    if (schedulerIntervalSeconds > 0 && !schedulerTimer) {
      schedulerTimer = setInterval(() => {
        stateStore.tickDueJobs({ maxJobs: 10, executor: jobExecutor }).catch(() => {
          // Errors are persisted per job in job_runs/last_error.
        });
      }, schedulerIntervalSeconds * 1000);
      schedulerTimer.unref?.();
    }
  }

  function start() {
    startScheduler();
    return new Promise((resolve) => {
      server.listen(port, host, () => {
        resolve(server.address());
      });
    });
  }

  function stop() {
    if (schedulerTimer) {
      clearInterval(schedulerTimer);
      schedulerTimer = null;
    }
    return new Promise((resolve) => {
      server.close(() => {
        if (ownsStateStore) {
          stateStore.close();
        }
        resolve();
      });
    });
  }

  return { server, stateStore, vfsStore, storageDriver, start, stop };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const hub = createAgentHubServer();
  hub.start().then((addr) => {
    const port = typeof addr === 'object' && addr ? addr.port : process.env.PORT || 3100;
    console.log(`${SERVER_NAME} v${SERVER_VERSION} listening on :${port} (MCP ${PROTOCOL_VERSION})`);
  });
}
