import crypto from 'node:crypto';

export class ServantClientError extends Error {
  constructor(code, message, status = 500, details = undefined) {
    super(message);
    this.name = 'ServantClientError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

/**
 * Constant-time verifier for outbound SERVANT webhook HMAC signatures (`X-Servant-Signature`).
 */
export function verifyServantWebhook(rawBody, signatureHeader, secret) {
  if (!secret || typeof secret !== 'string' || !signatureHeader || typeof signatureHeader !== 'string') {
    return false;
  }
  const normalized = signatureHeader.trim();
  if (!normalized.startsWith('sha256=')) {
    return false;
  }
  const bodyBuf = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody ?? ''), 'utf8');
  const expected = `sha256=${crypto.createHmac('sha256', secret).update(bodyBuf).digest('hex')}`;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(normalized, 'utf8');
  if (a.length !== b.length) {
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

/**
 * Zero-dependency client for SERVANT servers and the Agent Hub v3 companion service.
 */
export class ServantClient {
  constructor({
    hubUrl = '',
    hubToken = '',
    serverUrl = '',
    serverToken = '',
    fetchImpl = fetch,
  } = {}) {
    this.hubUrl = String(hubUrl || '').replace(/\/+$/, '');
    this.hubToken = String(hubToken || '').trim();
    this.serverUrl = String(serverUrl || '').replace(/\/+$/, '');
    this.serverToken = String(serverToken || '').trim();
    this.fetchImpl = fetchImpl;
  }

  requireHub() {
    if (!this.hubUrl || !this.hubToken) {
      throw new ServantClientError('HUB_UNCONFIGURED', 'hubUrl and hubToken are required', 400);
    }
  }

  requireServer() {
    if (!this.serverUrl || !this.serverToken) {
      throw new ServantClientError('SERVER_UNCONFIGURED', 'serverUrl and serverToken are required', 400);
    }
  }

  async rpcCall(baseUrl, token, method, params = undefined, id = 1) {
    const resp = await this.fetchImpl(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        'Mcp-Method': method,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    });
    const text = await resp.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      throw new ServantClientError('INVALID_JSON', `Non-JSON response from ${baseUrl}/mcp`, resp.status);
    }
    if (!resp.ok) {
      const errObj = json?.error;
      throw new ServantClientError(
        errObj?.data?.code || 'RPC_HTTP_ERROR',
        errObj?.message || `HTTP ${resp.status}`,
        resp.status,
        errObj
      );
    }
    if (json?.error) {
      throw new ServantClientError(
        json.error?.data?.code || 'RPC_ERROR',
        json.error?.message || 'JSON-RPC error',
        400,
        json.error
      );
    }
    return json?.result;
  }

  async callServerTool(name, args = {}) {
    this.requireServer();
    const res = await this.rpcCall(this.serverUrl, this.serverToken, 'tools/call', { name, arguments: args });
    if (res?.isError) {
      const err = res?.structuredContent?.error;
      throw new ServantClientError(err?.code || 'TOOL_ERROR', err?.message || `Tool ${name} failed`, err?.status || 400, res.structuredContent);
    }
    return res?.structuredContent ?? res;
  }

  async callHubTool(name, args = {}) {
    this.requireHub();
    const res = await this.rpcCall(this.hubUrl, this.hubToken, 'tools/call', { name, arguments: args });
    if (res?.isError) {
      const err = res?.structuredContent?.error;
      throw new ServantClientError(err?.code || 'TOOL_ERROR', err?.message || `Tool ${name} failed`, err?.status || 400, res.structuredContent);
    }
    return res?.structuredContent ?? res;
  }

  async readWorkspaceBrief(workspace = 'default') {
    this.requireHub();
    const uri = `servant://workspace/${encodeURIComponent(workspace)}/brief`;
    const res = await this.rpcCall(this.hubUrl, this.hubToken, 'resources/read', { uri });
    const raw = res?.contents?.[0]?.text;
    return raw ? JSON.parse(raw) : res;
  }

  async hubRest(method, pathname, { query = {}, body = undefined, headers = {} } = {}) {
    this.requireHub();
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null && v !== '') {
        qs.set(k, String(v));
      }
    }
    const url = `${this.hubUrl}${pathname}${qs.toString() ? `?${qs.toString()}` : ''}`;
    const reqHeaders = {
      Authorization: `Bearer ${this.hubToken}`,
      ...headers,
    };
    let reqBody = body;
    if (body !== undefined && !Buffer.isBuffer(body) && typeof body === 'object' && !('getReader' in body) && !reqHeaders['Content-Type']) {
      reqHeaders['Content-Type'] = 'application/json';
      reqBody = JSON.stringify(body);
    }
    const resp = await this.fetchImpl(url, {
      method,
      headers: reqHeaders,
      body: reqBody,
    });
    const text = await resp.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = { raw: text };
    }
    if (!resp.ok) {
      const errObj = json?.error;
      throw new ServantClientError(
        (typeof errObj === 'object' ? errObj?.code : errObj) || 'HTTP_ERROR',
        (typeof errObj === 'object' ? errObj?.message : errObj) || `HTTP ${resp.status}`,
        resp.status,
        json
      );
    }
    return json;
  }

  async uploadMedia({
    workspace = 'default',
    path: filePath,
    data,
    mimeType = 'application/octet-stream',
    tags = [],
    expectedSha256 = '',
  }) {
    this.requireHub();
    const query = {
      workspace,
      path: filePath,
      mime: mimeType,
      tags: Array.isArray(tags) ? tags.join(',') : '',
      sha256: expectedSha256 || '',
    };
    return this.hubRest('POST', '/vfs/upload', {
      query,
      body: data,
      headers: { 'Content-Type': mimeType },
    });
  }

  async listMedia({ workspace = 'default', prefix = '', includePacks = true, limit = 100 } = {}) {
    return this.hubRest('GET', '/vfs/files', {
      query: { workspace, prefix, includePacks: includePacks ? 'true' : 'false', limit },
    });
  }

  async deleteMedia({ workspace = 'default', path: filePath }) {
    return this.hubRest('DELETE', '/vfs/file', {
      query: { workspace, path: filePath },
    });
  }

  async getStorageInfo() {
    return this.hubRest('GET', '/vfs/storage-info');
  }

  async presignUpload({ workspace = 'default', path: filePath, mimeType, sha256 = '', ttlSeconds = 300 }) {
    return this.hubRest('POST', '/vfs/presign-upload', {
      body: { workspace, path: filePath, mimeType, sha256, ttlSeconds },
    });
  }

  async collectGarbage({ graceDays = 7, dryRun = false } = {}) {
    return this.hubRest('POST', '/vfs/gc', {
      body: { graceDays, dryRun },
    });
  }

  async signMediaUrl({ workspace = 'default', path: filePath, ttlSeconds = 300 }) {
    return this.callHubTool('vfs_sign_url', { workspace, path: filePath, ttlSeconds });
  }

  async listJobs({ workspace = 'default', status = '', limit = 50 } = {}) {
    return this.hubRest('GET', '/scheduler/jobs', {
      query: { workspace, status, limit },
    });
  }

  async replayJob({ workspace = 'default', jobId }) {
    return this.hubRest('POST', `/scheduler/jobs/${encodeURIComponent(jobId)}/replay`, {
      query: { workspace },
      body: { workspace },
    });
  }
}
