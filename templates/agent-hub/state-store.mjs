import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export class StoreError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = 'StoreError';
    this.code = code;
    this.status = status;
  }
}

const VALID_TASK_STATUSES = new Set(['todo', 'in_progress', 'blocked', 'review', 'done']);
const VALID_PROJECT_STATUSES = new Set(['active', 'paused', 'archived']);
const VALID_APPROVAL_DECISIONS = new Set(['approved', 'rejected']);

function nowIso() {
  return new Date().toISOString();
}

function makeId(prefix) {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

function parseJsonSafe(raw, fallback) {
  if (!raw || typeof raw !== 'string') {
    return fallback;
  }
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function sanitizeFtsQuery(raw) {
  const tokens = String(raw || '')
    .replace(/[^\p{L}\p{N}_-]+/gu, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 12);
  if (tokens.length === 0) {
    return '';
  }
  return tokens.map((tok) => `"${tok}"*`).join(' OR ');
}

const BLOCKED_WEBHOOK_HOSTNAMES = new Set([
  'localhost',
  'metadata',
  'metadata.goog',
  'metadata.google.internal',
]);

const BLOCKED_WEBHOOK_SUFFIXES = ['.localhost', '.local', '.internal'];

const BLOCKED_IPV4_CIDRS = [
  ['0.0.0.0', 8],       // RFC 1122 "this network" / unspecified
  ['10.0.0.0', 8],      // RFC 1918 private
  ['100.64.0.0', 10],   // RFC 6598 shared address space (CGNAT)
  ['127.0.0.0', 8],     // RFC 1122 loopback
  ['169.254.0.0', 16],  // RFC 3927 link-local & cloud metadata (169.254.169.254)
  ['172.16.0.0', 12],   // RFC 1918 private
  ['192.0.0.0', 24],    // RFC 6890 IETF protocol assignments
  ['192.0.2.0', 24],    // RFC 5737 TEST-NET-1
  ['192.168.0.0', 16],  // RFC 1918 private
  ['198.18.0.0', 15],   // RFC 2544 benchmarking
  ['198.51.100.0', 24], // RFC 5737 TEST-NET-2
  ['203.0.113.0', 24],  // RFC 5737 TEST-NET-3
  ['224.0.0.0', 4],     // RFC 5771 multicast
  ['240.0.0.0', 4],     // RFC 1112 reserved & broadcast
];

function ipv4ToInt(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) {
    return null;
  }
  let out = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) {
      return null;
    }
    const n = Number(part);
    if (n < 0 || n > 255) {
      return null;
    }
    out = ((out << 8) | n) >>> 0;
  }
  return out;
}

function expandIpv6(raw) {
  let addr = raw.toLowerCase();
  if (addr.includes('.')) {
    const lastColon = addr.lastIndexOf(':');
    if (lastColon === -1) {
      return null;
    }
    const v4Int = ipv4ToInt(addr.slice(lastColon + 1));
    if (v4Int === null) {
      return null;
    }
    const hi = ((v4Int >>> 16) & 0xffff).toString(16);
    const lo = (v4Int & 0xffff).toString(16);
    addr = `${addr.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = addr.split('::');
  if (halves.length > 2) {
    return null;
  }
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - left.length - right.length;
  if (halves.length === 1 ? missing !== 0 : missing < 0) {
    return null;
  }
  const groups = halves.length === 2
    ? [...left, ...new Array(missing).fill('0'), ...right]
    : left;
  if (groups.length !== 8) {
    return null;
  }
  const nums = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) {
      return null;
    }
    nums.push(Number.parseInt(g, 16));
  }
  return nums;
}

export function parseWebhookAllowedHosts(raw) {
  if (Array.isArray(raw)) {
    return raw
      .map((s) => String(s || '').trim().toLowerCase().replace(/\.+$/, ''))
      .filter(Boolean);
  }
  return String(raw || '')
    .split(',')
    .map((s) => s.trim().toLowerCase().replace(/\.+$/, ''))
    .filter(Boolean);
}

export function isBlockedWebhookIp(rawIp) {
  const cleaned = String(rawIp || '')
    .trim()
    .replace(/^\[|\]$/g, '')
    .split('%')[0];
  const family = net.isIP(cleaned);
  if (family === 4) {
    const ipInt = ipv4ToInt(cleaned);
    if (ipInt === null) {
      return true;
    }
    for (const [base, prefix] of BLOCKED_IPV4_CIDRS) {
      const baseInt = ipv4ToInt(base);
      const mask = prefix === 0 ? 0 : ((0xffffffff << (32 - prefix)) >>> 0);
      if ((ipInt & mask) === (baseInt & mask)) {
        return true;
      }
    }
    return false;
  }
  if (family === 6) {
    const g = expandIpv6(cleaned);
    if (!g) {
      return true;
    }
    const isAllZero = g.every((n) => n === 0);
    if (isAllZero) {
      return true; // ::
    }
    if (g.slice(0, 7).every((n) => n === 0) && g[7] === 1) {
      return true; // ::1 loopback
    }
    if (g.slice(0, 6).every((n) => n === 0)) {
      return true; // ::/96 deprecated IPv4-compatible
    }
    if (g.slice(0, 5).every((n) => n === 0) && g[5] === 0xffff) {
      // ::ffff:0:0/96 IPv4-mapped IPv6
      const v4 = `${(g[6] >>> 8) & 0xff}.${g[6] & 0xff}.${(g[7] >>> 8) & 0xff}.${g[7] & 0xff}`;
      return isBlockedWebhookIp(v4);
    }
    if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
      return true; // 64:ff9b::/96 NAT64 well-known prefix
    }
    if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0x0001) {
      return true; // 64:ff9b:1::/48 NAT64 local-use
    }
    if ((g[0] & 0xfe00) === 0xfc00) {
      return true; // fc00::/7 ULA
    }
    if ((g[0] & 0xffc0) === 0xfe80) {
      return true; // fe80::/10 link-local
    }
    if ((g[0] & 0xffc0) === 0xfec0) {
      return true; // fec0::/10 deprecated site-local
    }
    if ((g[0] & 0xff00) === 0xff00) {
      return true; // ff00::/8 multicast
    }
    if (g[0] === 0x2001 && g[1] === 0x0db8) {
      return true; // 2001:db8::/32 documentation
    }
    if (g[0] === 0x2002) {
      return true; // 2002::/16 6to4
    }
    return false;
  }
  return true;
}

function normalizeWebhookHostname(rawHostname) {
  return String(rawHostname || '')
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');
}

function isBlockedWebhookHostname(hostname) {
  if (!hostname) {
    return true;
  }
  if (BLOCKED_WEBHOOK_HOSTNAMES.has(hostname)) {
    return true;
  }
  return BLOCKED_WEBHOOK_SUFFIXES.some((suffix) => hostname.endsWith(suffix));
}

export function validateWebhookUrl(target, { allowedHosts = [] } = {}) {
  let parsed;
  try {
    parsed = new URL(String(target || ''));
  } catch {
    throw new StoreError('INVALID_JOB_TARGET', 'Webhook target must be a valid http:// or https:// URL', 400);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new StoreError('INVALID_JOB_TARGET', 'Webhook target protocol must be http: or https:', 400);
  }
  if (parsed.username || parsed.password) {
    throw new StoreError('INVALID_JOB_TARGET', 'Webhook target must not contain embedded credentials', 400);
  }
  const hostname = normalizeWebhookHostname(parsed.hostname);
  if (isBlockedWebhookHostname(hostname)) {
    throw new StoreError('WEBHOOK_TARGET_BLOCKED', `Webhook target host "${hostname}" is blocked`, 403);
  }
  const normalizedAllowed = parseWebhookAllowedHosts(allowedHosts);
  if (normalizedAllowed.length > 0 && !normalizedAllowed.includes(hostname)) {
    throw new StoreError('WEBHOOK_HOST_NOT_ALLOWED', `Webhook host "${hostname}" is not in WEBHOOK_ALLOWED_HOSTS`, 403);
  }
  if (net.isIP(hostname) !== 0 && isBlockedWebhookIp(hostname)) {
    throw new StoreError('WEBHOOK_TARGET_BLOCKED', `Webhook target IP "${hostname}" is in a blocked range`, 403);
  }
  return { url: parsed.toString(), hostname, isLiteralIp: net.isIP(hostname) !== 0 };
}

export async function resolvePinnedWebhookTarget(target, { allowedHosts = [], dnsLookup = null } = {}) {
  const checked = validateWebhookUrl(target, { allowedHosts });
  const parsed = new URL(checked.url);
  if (checked.isLiteralIp) {
    const family = net.isIP(checked.hostname);
    if (family === 0 || isBlockedWebhookIp(checked.hostname)) {
      throw new StoreError('WEBHOOK_TARGET_BLOCKED', `Webhook target IP "${checked.hostname}" is in a blocked range`, 403);
    }
    return {
      url: checked.url,
      parsed,
      hostname: checked.hostname,
      hostHeader: parsed.host,
      isLiteralIp: true,
      pinnedAddress: checked.hostname,
      pinnedFamily: family,
      addresses: [{ address: checked.hostname, family }],
    };
  }
  const lookupFn = dnsLookup || ((host, opts) => dns.lookup(host, opts));
  let records;
  try {
    records = await lookupFn(checked.hostname, { all: true, verbatim: true });
  } catch (err) {
    throw new StoreError(
      'WEBHOOK_DNS_FAILED',
      `Failed to resolve webhook host "${checked.hostname}": ${err?.message || 'DNS error'}`,
      403
    );
  }
  const list = Array.isArray(records) ? records : records ? [records] : [];
  if (list.length === 0) {
    throw new StoreError('WEBHOOK_DNS_FAILED', `Webhook host "${checked.hostname}" returned no DNS addresses`, 403);
  }
  const addresses = [];
  for (const entry of list) {
    const rawAddr = typeof entry === 'string' ? entry : entry?.address;
    const cleaned = String(rawAddr || '').trim().replace(/^\[|\]$/g, '');
    if (!cleaned || cleaned.includes('%')) {
      throw new StoreError(
        'WEBHOOK_TARGET_BLOCKED',
        `Webhook host "${checked.hostname}" resolves to a blocked IP address`,
        403
      );
    }
    const family = net.isIP(cleaned);
    if (family === 0 || isBlockedWebhookIp(cleaned)) {
      throw new StoreError(
        'WEBHOOK_TARGET_BLOCKED',
        `Webhook host "${checked.hostname}" resolves to a blocked IP address`,
        403
      );
    }
    addresses.push({ address: cleaned, family });
  }
  const pinned = addresses[0];
  return {
    url: checked.url,
    parsed,
    hostname: checked.hostname,
    hostHeader: parsed.host,
    isLiteralIp: false,
    pinnedAddress: pinned.address,
    pinnedFamily: pinned.family,
    addresses,
  };
}

export async function assertSafeWebhookTarget(target, { allowedHosts = [], dnsLookup = null } = {}) {
  const resolved = await resolvePinnedWebhookTarget(target, { allowedHosts, dnsLookup });
  return resolved.url;
}

function createPinnedLookup(pinnedAddress, pinnedFamily, originalHostname) {
  return (_hostname, opts, callback) => {
    const cb = typeof opts === 'function' ? opts : callback;
    const options = typeof opts === 'function' ? {} : (opts || {});
    const requestedFamily = Number(options?.family || 0);
    if (requestedFamily && requestedFamily !== pinnedFamily) {
      const err = new Error(
        `Pinned address family mismatch for "${originalHostname}": expected IPv${requestedFamily}, pinned IPv${pinnedFamily}`
      );
      err.code = 'ENOTFOUND';
      process.nextTick(() => cb(err));
      return;
    }
    if (options?.all) {
      process.nextTick(() => cb(null, [{ address: pinnedAddress, family: pinnedFamily }]));
      return;
    }
    process.nextTick(() => cb(null, pinnedAddress, pinnedFamily));
  };
}

function normalizeOutboundHeaders(headers, hostHeader, bodyBuf) {
  const out = {};
  for (const [k, v] of Object.entries(headers || {})) {
    if (v === undefined || v === null) {
      continue;
    }
    const lower = k.toLowerCase();
    if (lower === 'host' || lower === 'content-length') {
      continue;
    }
    out[k] = v;
  }
  out.Host = hostHeader;
  if (bodyBuf.length > 0) {
    out['Content-Length'] = String(bodyBuf.length);
  }
  return out;
}

export async function sendPinnedWebhookRequest(
  pinned,
  {
    method = 'POST',
    headers = {},
    body = '',
    timeoutMs = 10_000,
    requestImpl = null,
  } = {}
) {
  const parsed = pinned?.parsed instanceof URL ? pinned.parsed : new URL(String(pinned?.url || ''));
  const isHttps = parsed.protocol === 'https:';
  if (!isHttps && parsed.protocol !== 'http:') {
    throw new StoreError('INVALID_JOB_TARGET', 'Webhook target protocol must be http: or https:', 400);
  }
  const pinnedAddress = String(pinned?.pinnedAddress || '').trim().replace(/^\[|\]$/g, '');
  const pinnedFamily = net.isIP(pinnedAddress);
  if (pinnedFamily === 0) {
    throw new StoreError('WEBHOOK_TARGET_BLOCKED', 'Webhook pinned IP address is invalid', 403);
  }
  const hostname = String(pinned?.hostname || normalizeWebhookHostname(parsed.hostname));
  const hostHeader = String(pinned?.hostHeader || parsed.host);
  const isLiteralIp = Boolean(pinned?.isLiteralIp ?? (net.isIP(hostname) !== 0));
  const port = parsed.port ? Number(parsed.port) : (isHttps ? 443 : 80);
  const requestPath = `${parsed.pathname}${parsed.search}`;
  const bodyBuf = Buffer.isBuffer(body) ? body : Buffer.from(String(body ?? ''), 'utf8');
  const outHeaders = normalizeOutboundHeaders(headers, hostHeader, bodyBuf);
  const lookup = createPinnedLookup(pinnedAddress, pinnedFamily, hostname);

  const reqOptions = {
    protocol: parsed.protocol,
    hostname: pinnedAddress,
    port,
    path: requestPath,
    method,
    headers: outHeaders,
    family: pinnedFamily,
    agent: false,
    lookup,
    ...(isHttps && !isLiteralIp ? { servername: hostname } : {}),
  };

  const makeRequest = requestImpl || (isHttps ? https.request : http.request);
  const boundedTimeoutMs = Math.max(100, Math.min(60_000, Number(timeoutMs) || 10_000));

  return new Promise((resolve, reject) => {
    let settled = false;
    const finishResolve = (value) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve(value);
      }
    };
    const finishReject = (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    };

    let req;
    try {
      req = makeRequest(reqOptions, (res) => {
        const status = Number(res.statusCode || 0);
        // Enforce redirect: 'error' — never follow 3xx responses.
        if (status >= 300 && status < 400) {
          res.resume();
          finishReject(
            new StoreError('WEBHOOK_REDIRECT_BLOCKED', `Webhook redirect blocked (HTTP ${status})`, 403)
          );
          return;
        }
        res.resume();
        res.on('error', finishReject);
        res.on('aborted', () => {
          finishReject(new StoreError('WEBHOOK_ABORTED', 'Webhook response stream aborted', 502));
        });
        res.on('end', () => {
          finishResolve({
            status,
            ok: status >= 200 && status < 300,
            redirect: 'error',
            pinnedAddress,
            pinnedFamily,
            hostHeader,
            servername: isHttps && !isLiteralIp ? hostname : undefined,
          });
        });
      });
    } catch (err) {
      finishReject(err);
      return;
    }

    const timer = setTimeout(() => {
      const err = new StoreError(
        'WEBHOOK_TIMEOUT',
        `Webhook request timed out after ${boundedTimeoutMs}ms`,
        504
      );
      req.destroy(err);
      finishReject(err);
    }, boundedTimeoutMs);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }

    req.on('error', finishReject);
    if (bodyBuf.length > 0) {
      req.write(bodyBuf);
    }
    req.end();
  });
}

export async function dispatchPinnedWebhook(
  target,
  {
    allowedHosts = [],
    dnsLookup = null,
    method = 'POST',
    headers = {},
    body = '',
    timeoutMs = 10_000,
    requestImpl = null,
  } = {}
) {
  const pinned = await resolvePinnedWebhookTarget(target, { allowedHosts, dnsLookup });
  return sendPinnedWebhookRequest(pinned, { method, headers, body, timeoutMs, requestImpl });
}

/**
 * Inspect database backend selection.
 * Default is embedded SQLite (node:sqlite) with journal_mode=DELETE, synchronous=NORMAL & busy_timeout=5000.
 * PostgreSQL is supported as an external scale adapter contract via DATABASE_URL.
 */
export function resolveStorageBackend(env = process.env) {
  const dbUrl = String(env.DATABASE_URL || '').trim();
  if (dbUrl) {
    if (!/^postgres(ql)?:\/\//i.test(dbUrl)) {
      throw new StoreError('INVALID_DATABASE_URL', 'DATABASE_URL must start with postgres:// or postgresql://');
    }
    return {
      backend: 'postgres',
      configured: true,
      note: 'External PostgreSQL configured. Install optional `pg` adapter in production or use default SQLite.',
    };
  }
  return {
    backend: 'sqlite',
    configured: true,
    note: 'Embedded SQLite (DELETE journal mode, synchronous=NORMAL, busy_timeout=5000, FTS5 enabled).',
  };
}

export class AgentStateStore {
  constructor({ dataDir, dbPath, webhookSecret = '', webhookAllowedHosts = [], dnsLookup = null, webhookRequestImpl = null }) {
    this.dataDir = dataDir;
    this.dbPath = dbPath || path.join(this.dataDir, 'agent-hub.sqlite');
    this.webhookSecret = String(webhookSecret || '').trim();
    this.webhookAllowedHosts = parseWebhookAllowedHosts(webhookAllowedHosts);
    this.dnsLookup = typeof dnsLookup === 'function' ? dnsLookup : null;
    this.webhookRequestImpl = typeof webhookRequestImpl === 'function' ? webhookRequestImpl : null;
    if (this.dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(this.dbPath);
    this.initSchema();
  }

  initSchema() {
    // Verified PapiHost Hub standard: DELETE journal mode + synchronous=NORMAL + busy_timeout=5000
    // avoids stale -wal/-shm corruption across restarts and networked volumes.
    this.db.exec(`
      PRAGMA journal_mode = DELETE;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS memories (
        id TEXT PRIMARY KEY,
        workspace TEXT NOT NULL,
        mem_key TEXT NOT NULL,
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        tags_json TEXT NOT NULL DEFAULT '[]',
        pinned INTEGER NOT NULL DEFAULT 0,
        version INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(workspace, mem_key)
      );

      CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
        mem_id UNINDEXED,
        workspace UNINDEXED,
        title,
        content,
        tags
      );

      CREATE TABLE IF NOT EXISTS vfs_files (
        workspace TEXT NOT NULL,
        path TEXT NOT NULL,
        blob_hash TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        mime_type TEXT NOT NULL,
        tags_json TEXT NOT NULL DEFAULT '[]',
        owner TEXT NOT NULL DEFAULT 'agent',
        version INTEGER NOT NULL DEFAULT 1,
        deleted_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY(workspace, path)
      );

      CREATE TABLE IF NOT EXISTS vfs_packs (
        workspace TEXT NOT NULL,
        pack_id TEXT NOT NULL,
        zip_filename TEXT NOT NULL,
        entry_count INTEGER NOT NULL,
        total_bytes INTEGER NOT NULL,
        archive_bytes INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        mounted_at TEXT NOT NULL,
        PRIMARY KEY(workspace, pack_id)
      );

      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY,
        workspace TEXT NOT NULL,
        idempotency_key TEXT UNIQUE,
        kind TEXT NOT NULL,
        target TEXT NOT NULL,
        payload_json TEXT NOT NULL DEFAULT '{}',
        run_at TEXT NOT NULL,
        interval_seconds INTEGER,
        status TEXT NOT NULL DEFAULT 'pending',
        lease_until TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 3,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS job_runs (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL,
        attempt INTEGER NOT NULL,
        status TEXT NOT NULL,
        response_status INTEGER,
        error_message TEXT,
        duration_ms INTEGER NOT NULL DEFAULT 0,
        ran_at TEXT NOT NULL,
        FOREIGN KEY(job_id) REFERENCES jobs(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS cms_projects (
        id TEXT PRIMARY KEY,
        workspace TEXT NOT NULL,
        slug TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        goal TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'active',
        version INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(workspace, slug)
      );

      CREATE TABLE IF NOT EXISTS cms_tasks (
        id TEXT PRIMARY KEY,
        workspace TEXT NOT NULL,
        project_id TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'todo',
        priority INTEGER NOT NULL DEFAULT 2,
        version INTEGER NOT NULL DEFAULT 1,
        claimed_by TEXT,
        lease_expires_at TEXT,
        artifact_paths_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY(project_id) REFERENCES cms_projects(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS cms_comments (
        id TEXT PRIMARY KEY,
        workspace TEXT NOT NULL,
        task_id TEXT NOT NULL,
        author TEXT NOT NULL,
        body TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY(task_id) REFERENCES cms_tasks(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS cms_approvals (
        id TEXT PRIMARY KEY,
        workspace TEXT NOT NULL,
        action_kind TEXT NOT NULL,
        summary TEXT NOT NULL,
        payload_json TEXT NOT NULL DEFAULT '{}',
        status TEXT NOT NULL DEFAULT 'pending',
        requested_by TEXT NOT NULL,
        resolved_by TEXT,
        resolution_reason TEXT,
        created_at TEXT NOT NULL,
        resolved_at TEXT
      );

      CREATE TABLE IF NOT EXISTS activity_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        workspace TEXT NOT NULL,
        actor TEXT NOT NULL,
        action TEXT NOT NULL,
        target TEXT,
        summary TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS vfs_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS vfs_shares (
        id TEXT PRIMARY KEY,
        workspace TEXT NOT NULL,
        path TEXT NOT NULL,
        blob_hash TEXT NOT NULL,
        file_name TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        disposition TEXT NOT NULL DEFAULT 'attachment',
        max_downloads INTEGER,
        download_count INTEGER NOT NULL DEFAULT 0,
        label TEXT NOT NULL DEFAULT '',
        created_by TEXT NOT NULL DEFAULT 'agent',
        expires_at TEXT NOT NULL,
        revoked_at TEXT,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_vfs_shares_ws_created ON vfs_shares(workspace, created_at);
    `);

    // Idempotent schema migration for image dimensions & delta change_seq on existing SQLite DBs.
    const vfsCols = new Set(
      this.db.prepare('PRAGMA table_info(vfs_files)').all().map((c) => c.name)
    );
    if (!vfsCols.has('width')) {
      this.db.exec('ALTER TABLE vfs_files ADD COLUMN width INTEGER');
    }
    if (!vfsCols.has('height')) {
      this.db.exec('ALTER TABLE vfs_files ADD COLUMN height INTEGER');
    }
    if (!vfsCols.has('change_seq')) {
      this.db.exec('ALTER TABLE vfs_files ADD COLUMN change_seq INTEGER NOT NULL DEFAULT 0');
    }
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_vfs_files_ws_seq ON vfs_files(workspace, change_seq)');

    // Seed monotonic vfs_change_seq counter and backfill any pre-existing rows missing change_seq.
    const metaRow = this.db.prepare("SELECT value FROM vfs_meta WHERE key = 'vfs_change_seq'").get();
    let currentSeq = Number.parseInt(String(metaRow?.value ?? '0'), 10);
    if (!Number.isFinite(currentSeq) || currentSeq < 0) {
      currentSeq = 0;
    }
    const maxRow = this.db.prepare('SELECT COALESCE(MAX(change_seq), 0) AS maxSeq FROM vfs_files').get();
    currentSeq = Math.max(currentSeq, Number(maxRow?.maxSeq || 0));

    const unsequenced = this.db
      .prepare('SELECT workspace, path FROM vfs_files WHERE change_seq = 0 ORDER BY updated_at ASC, rowid ASC')
      .all();
    if (unsequenced.length > 0) {
      const updateSeq = this.db.prepare('UPDATE vfs_files SET change_seq = ? WHERE workspace = ? AND path = ?');
      for (const r of unsequenced) {
        currentSeq += 1;
        updateSeq.run(currentSeq, r.workspace, r.path);
      }
    }
    this.db
      .prepare("INSERT INTO vfs_meta (key, value) VALUES ('vfs_change_seq', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(String(currentSeq));
  }

  close() {
    this.db.close();
  }

  recordActivity({ workspace = 'default', actor = 'agent', action, target = null, summary }) {
    this.db
      .prepare('INSERT INTO activity_log (workspace, actor, action, target, summary, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(workspace, actor.slice(0, 64), action.slice(0, 64), target, String(summary || '').slice(0, 300), nowIso());
  }

  listActivity(workspace = 'default', limit = 30) {
    const cap = Math.max(1, Math.min(200, Number(limit) || 30));
    return this.db
      .prepare('SELECT id, workspace, actor, action, target, summary, created_at AS createdAt FROM activity_log WHERE workspace = ? ORDER BY id DESC LIMIT ?')
      .all(workspace, cap);
  }

  // ---- Persistent Memory + FTS5 ----

  saveMemory({ workspace = 'default', key, title, content, tags = [], pinned = false, actor = 'agent' }) {
    const cleanKey = String(key || '').trim();
    if (!cleanKey || cleanKey.length > 120) {
      throw new StoreError('INVALID_MEMORY_KEY', 'key must be a non-empty string (max 120 chars)');
    }
    const cleanTitle = String(title || cleanKey).trim().slice(0, 200);
    const cleanContent = String(content ?? '').slice(0, 100000);
    const cleanTags = Array.isArray(tags)
      ? tags.filter((t) => typeof t === 'string' && t.trim()).map((t) => t.trim().slice(0, 40)).slice(0, 20)
      : [];
    const ts = nowIso();
    const existing = this.db
      .prepare('SELECT id, version FROM memories WHERE workspace = ? AND mem_key = ?')
      .get(workspace, cleanKey);

    let id;
    let version;
    if (existing) {
      id = existing.id;
      version = existing.version + 1;
      this.db
        .prepare(
          'UPDATE memories SET title = ?, content = ?, tags_json = ?, pinned = ?, version = ?, updated_at = ? WHERE id = ?'
        )
        .run(cleanTitle, cleanContent, JSON.stringify(cleanTags), pinned ? 1 : 0, version, ts, id);
      this.db.prepare('DELETE FROM memories_fts WHERE mem_id = ?').run(id);
    } else {
      id = makeId('mem');
      version = 1;
      this.db
        .prepare(
          'INSERT INTO memories (id, workspace, mem_key, title, content, tags_json, pinned, version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
        )
        .run(id, workspace, cleanKey, cleanTitle, cleanContent, JSON.stringify(cleanTags), pinned ? 1 : 0, version, ts, ts);
    }

    this.db
      .prepare('INSERT INTO memories_fts (mem_id, workspace, title, content, tags) VALUES (?, ?, ?, ?, ?)')
      .run(id, workspace, cleanTitle, cleanContent, cleanTags.join(' '));

    this.recordActivity({
      workspace,
      actor,
      action: existing ? 'memory.update' : 'memory.create',
      target: cleanKey,
      summary: `${cleanTitle} (v${version})`,
    });

    return this.getMemory(workspace, cleanKey);
  }

  getMemory(workspace = 'default', key) {
    const row = this.db
      .prepare('SELECT * FROM memories WHERE workspace = ? AND mem_key = ?')
      .get(workspace, String(key || '').trim());
    if (!row) {
      return null;
    }
    return {
      id: row.id,
      workspace: row.workspace,
      key: row.mem_key,
      title: row.title,
      content: row.content,
      tags: parseJsonSafe(row.tags_json, []),
      pinned: row.pinned === 1,
      version: row.version,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  searchMemories({ workspace = 'default', query = '', limit = 20 }) {
    const cap = Math.max(1, Math.min(100, Number(limit) || 20));
    const ftsQuery = sanitizeFtsQuery(query);
    if (!ftsQuery) {
      const rows = this.db
        .prepare('SELECT * FROM memories WHERE workspace = ? ORDER BY pinned DESC, updated_at DESC LIMIT ?')
        .all(workspace, cap);
      return rows.map((row) => ({
        id: row.id,
        workspace: row.workspace,
        key: row.mem_key,
        title: row.title,
        content: row.content,
        tags: parseJsonSafe(row.tags_json, []),
        pinned: row.pinned === 1,
        version: row.version,
        updatedAt: row.updated_at,
      }));
    }

    const rows = this.db
      .prepare(
        `SELECT m.*, bm25(memories_fts) AS rank
         FROM memories_fts
         JOIN memories m ON m.id = memories_fts.mem_id
         WHERE memories_fts MATCH ? AND m.workspace = ?
         ORDER BY m.pinned DESC, rank ASC
         LIMIT ?`
      )
      .all(ftsQuery, workspace, cap);
    return rows.map((row) => ({
      id: row.id,
      workspace: row.workspace,
      key: row.mem_key,
      title: row.title,
      content: row.content,
      tags: parseJsonSafe(row.tags_json, []),
      pinned: row.pinned === 1,
      version: row.version,
      updatedAt: row.updated_at,
    }));
  }

  deleteMemory(workspace = 'default', key, actor = 'agent') {
    const existing = this.db
      .prepare('SELECT id, mem_key FROM memories WHERE workspace = ? AND mem_key = ?')
      .get(workspace, String(key || '').trim());
    if (!existing) {
      return false;
    }
    this.db.prepare('DELETE FROM memories_fts WHERE mem_id = ?').run(existing.id);
    this.db.prepare('DELETE FROM memories WHERE id = ?').run(existing.id);
    this.recordActivity({
      workspace,
      actor,
      action: 'memory.delete',
      target: existing.mem_key,
      summary: `Deleted memory ${existing.mem_key}`,
    });
    return true;
  }

  // ---- VFS Metadata Helpers ----

  nextVfsChangeSeq() {
    const row = this.db.prepare("SELECT value FROM vfs_meta WHERE key = 'vfs_change_seq'").get();
    const prev = Number.parseInt(String(row?.value ?? '0'), 10);
    const next = (Number.isFinite(prev) && prev >= 0 ? prev : 0) + 1;
    this.db
      .prepare("INSERT INTO vfs_meta (key, value) VALUES ('vfs_change_seq', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(String(next));
    return next;
  }

  getLatestVfsChangeSeq() {
    const row = this.db.prepare("SELECT value FROM vfs_meta WHERE key = 'vfs_change_seq'").get();
    const val = Number.parseInt(String(row?.value ?? '0'), 10);
    return Number.isFinite(val) && val >= 0 ? val : 0;
  }

  upsertVfsFile({ workspace, filePath, blobHash, sizeBytes, mimeType, tags, owner, width = null, height = null }) {
    const ts = nowIso();
    const seq = this.nextVfsChangeSeq();
    const safeWidth = Number.isInteger(width) && width > 0 ? width : null;
    const safeHeight = Number.isInteger(height) && height > 0 ? height : null;
    const existing = this.db
      .prepare('SELECT version FROM vfs_files WHERE workspace = ? AND path = ?')
      .get(workspace, filePath);
    if (existing) {
      const nextVersion = existing.version + 1;
      this.db
        .prepare(
          'UPDATE vfs_files SET blob_hash = ?, size_bytes = ?, mime_type = ?, tags_json = ?, owner = ?, width = ?, height = ?, version = ?, change_seq = ?, deleted_at = NULL, updated_at = ? WHERE workspace = ? AND path = ?'
        )
        .run(blobHash, sizeBytes, mimeType, JSON.stringify(tags || []), owner, safeWidth, safeHeight, nextVersion, seq, ts, workspace, filePath);
    } else {
      this.db
        .prepare(
          'INSERT INTO vfs_files (workspace, path, blob_hash, size_bytes, mime_type, tags_json, owner, width, height, version, change_seq, deleted_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, NULL, ?, ?)'
        )
        .run(workspace, filePath, blobHash, sizeBytes, mimeType, JSON.stringify(tags || []), owner, safeWidth, safeHeight, seq, ts, ts);
    }
    return this.getVfsFile(workspace, filePath);
  }

  getVfsFile(workspace, filePath) {
    const row = this.db
      .prepare('SELECT * FROM vfs_files WHERE workspace = ? AND path = ? AND deleted_at IS NULL')
      .get(workspace, filePath);
    if (!row) {
      return null;
    }
    return {
      workspace: row.workspace,
      path: row.path,
      blobHash: row.blob_hash,
      sha256: row.blob_hash,
      etag: `"sha256-${row.blob_hash}"`,
      sizeBytes: row.size_bytes,
      size_bytes: row.size_bytes,
      mimeType: row.mime_type,
      tags: parseJsonSafe(row.tags_json, []),
      owner: row.owner,
      width: row.width ?? null,
      height: row.height ?? null,
      version: row.version,
      changeSeq: Number(row.change_seq || 0),
      updatedAt: row.updated_at,
    };
  }

  listVfsFiles(workspace, prefix = '', limit = 100) {
    const likePattern = `${String(prefix || '').replace(/[\\%_]/g, '\\$&')}%`;
    const rows = this.db
      .prepare(
        "SELECT * FROM vfs_files WHERE workspace = ? AND deleted_at IS NULL AND path LIKE ? ESCAPE '\\' ORDER BY path ASC LIMIT ?"
      )
      .all(workspace, likePattern, limit);
    return rows.map((row) => ({
      workspace: row.workspace,
      path: row.path,
      blobHash: row.blob_hash,
      sha256: row.blob_hash,
      etag: `"sha256-${row.blob_hash}"`,
      sizeBytes: row.size_bytes,
      mimeType: row.mime_type,
      tags: parseJsonSafe(row.tags_json, []),
      owner: row.owner,
      width: row.width ?? null,
      height: row.height ?? null,
      version: row.version,
      changeSeq: Number(row.change_seq || 0),
      updatedAt: row.updated_at,
    }));
  }

  listVfsChanges({ workspace, prefix = '', sinceSeq = 0, includeDeleted = true, limit = 100 }) {
    const cap = Math.max(1, Math.min(500, Number(limit) || 100));
    const safeSince = Math.max(0, Number.isFinite(Number(sinceSeq)) ? Math.floor(Number(sinceSeq)) : 0);
    const likePattern = `${String(prefix || '').replace(/[\\%_]/g, '\\$&')}%`;
    const deletedClause = includeDeleted ? '' : 'AND deleted_at IS NULL';
    const rows = this.db
      .prepare(
        `SELECT * FROM vfs_files
         WHERE workspace = ?
           AND change_seq > ?
           AND path LIKE ? ESCAPE '\\'
           ${deletedClause}
         ORDER BY change_seq ASC
         LIMIT ?`
      )
      .all(workspace, safeSince, likePattern, cap + 1);

    const hasMore = rows.length > cap;
    const slice = hasMore ? rows.slice(0, cap) : rows;
    const changes = slice.map((row) => ({
      seq: Number(row.change_seq || 0),
      op: row.deleted_at ? 'delete' : 'upsert',
      workspace: row.workspace,
      path: row.path,
      blobHash: row.deleted_at ? null : row.blob_hash,
      sha256: row.deleted_at ? null : row.blob_hash,
      etag: row.deleted_at ? null : `"sha256-${row.blob_hash}"`,
      sizeBytes: row.deleted_at ? 0 : row.size_bytes,
      mimeType: row.mime_type,
      tags: parseJsonSafe(row.tags_json, []),
      width: row.deleted_at ? null : (row.width ?? null),
      height: row.deleted_at ? null : (row.height ?? null),
      version: row.version,
      updatedAt: row.updated_at,
      deletedAt: row.deleted_at || null,
    }));

    const nextSeq = changes.length > 0 ? changes[changes.length - 1].seq : Math.max(safeSince, this.getLatestVfsChangeSeq());
    return {
      workspace,
      sinceCursor: `seq:${safeSince}`,
      nextCursor: `seq:${nextSeq}`,
      hasMore,
      changes,
    };
  }

  softDeleteVfsFile(workspace, filePath) {
    const ts = nowIso();
    const seq = this.nextVfsChangeSeq();
    const info = this.db
      .prepare('UPDATE vfs_files SET deleted_at = ?, updated_at = ?, change_seq = ? WHERE workspace = ? AND path = ? AND deleted_at IS NULL')
      .run(ts, ts, seq, workspace, filePath);
    return info.changes > 0;
  }

  // ---- Revocable VFS Shares Registry ----

  formatShareRow(row) {
    if (!row) {
      return null;
    }
    return {
      id: row.id,
      workspace: row.workspace,
      path: row.path,
      blobHash: row.blob_hash,
      sha256: row.blob_hash,
      fileName: row.file_name,
      mimeType: row.mime_type,
      disposition: row.disposition,
      maxDownloads: row.max_downloads === null || row.max_downloads === undefined ? null : Number(row.max_downloads),
      downloadCount: Number(row.download_count || 0),
      label: row.label || '',
      createdBy: row.created_by,
      expiresAt: row.expires_at,
      revokedAt: row.revoked_at || null,
      active: !row.revoked_at && new Date(row.expires_at).getTime() > Date.now() && (row.max_downloads === null || Number(row.download_count || 0) < Number(row.max_downloads)),
      createdAt: row.created_at,
    };
  }

  createVfsShare({ workspace, filePath, blobHash, fileName, mimeType, disposition = 'attachment', maxDownloads = null, label = '', createdBy = 'agent', expiresAt }) {
    const id = makeId('shr');
    const ts = nowIso();
    const safeMax = Number.isInteger(maxDownloads) && maxDownloads > 0 ? maxDownloads : null;
    this.db
      .prepare(
        `INSERT INTO vfs_shares (id, workspace, path, blob_hash, file_name, mime_type, disposition, max_downloads, download_count, label, created_by, expires_at, revoked_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, NULL, ?)`
      )
      .run(
        id,
        workspace,
        filePath,
        blobHash,
        String(fileName || 'file').slice(0, 120),
        String(mimeType || 'application/octet-stream').slice(0, 120),
        disposition === 'inline' ? 'inline' : 'attachment',
        safeMax,
        String(label || '').slice(0, 120),
        String(createdBy || 'agent').slice(0, 64),
        expiresAt,
        ts
      );
    return this.getVfsShare(id);
  }

  getVfsShare(shareId) {
    const row = this.db
      .prepare('SELECT * FROM vfs_shares WHERE id = ?')
      .get(String(shareId || '').trim());
    return this.formatShareRow(row);
  }

  listVfsShares(workspace, { includeRevoked = false, limit = 100 } = {}) {
    const cap = Math.max(1, Math.min(200, Number(limit) || 100));
    const rows = includeRevoked
      ? this.db
          .prepare('SELECT * FROM vfs_shares WHERE workspace = ? ORDER BY created_at DESC LIMIT ?')
          .all(workspace, cap)
      : this.db
          .prepare('SELECT * FROM vfs_shares WHERE workspace = ? AND revoked_at IS NULL ORDER BY created_at DESC LIMIT ?')
          .all(workspace, cap);
    return rows.map((row) => this.formatShareRow(row));
  }

  revokeVfsShare(workspace, shareId) {
    const info = this.db
      .prepare('UPDATE vfs_shares SET revoked_at = ? WHERE workspace = ? AND id = ? AND revoked_at IS NULL')
      .run(nowIso(), workspace, String(shareId || '').trim());
    return info.changes > 0;
  }

  consumeVfsShareDownload(shareId, nowStr = nowIso()) {
    const id = String(shareId || '').trim();
    const info = this.db
      .prepare(
        `UPDATE vfs_shares
         SET download_count = download_count + 1
         WHERE id = ?
           AND revoked_at IS NULL
           AND expires_at > ?
           AND (max_downloads IS NULL OR download_count < max_downloads)`
      )
      .run(id, nowStr);
    if (info.changes === 0) {
      return { ok: false, share: this.getVfsShare(id) };
    }
    return { ok: true, share: this.getVfsShare(id) };
  }

  listActiveBlobHashes() {
    const rows = this.db
      .prepare('SELECT DISTINCT blob_hash AS blobHash FROM vfs_files WHERE deleted_at IS NULL')
      .all();
    return new Set(rows.map((r) => r.blobHash));
  }

  listRecentDeletedBlobHashes(graceCutoffIso) {
    const rows = this.db
      .prepare('SELECT DISTINCT blob_hash AS blobHash FROM vfs_files WHERE deleted_at IS NOT NULL AND deleted_at > ?')
      .all(graceCutoffIso);
    return new Set(rows.map((r) => r.blobHash));
  }

  listUnreferencedBlobHashes(graceCutoffIso) {
    const rows = this.db
      .prepare(
        `SELECT blob_hash AS blobHash,
                COUNT(*) AS deletedCount,
                MAX(deleted_at) AS latestDeletedAt
         FROM vfs_files
         GROUP BY blob_hash
         HAVING SUM(CASE WHEN deleted_at IS NULL THEN 1 ELSE 0 END) = 0
            AND MAX(deleted_at) IS NOT NULL
            AND MAX(deleted_at) <= ?`
      )
      .all(graceCutoffIso);
    return rows.map((r) => ({
      blobHash: r.blobHash,
      deletedCount: Number(r.deletedCount || 0),
      latestDeletedAt: r.latestDeletedAt,
    }));
  }

  purgeSoftDeletedVfsRows(graceCutoffIso, blobHashes = null) {
    if (Array.isArray(blobHashes)) {
      if (blobHashes.length === 0) {
        return 0;
      }
      let total = 0;
      const stmt = this.db.prepare(
        'DELETE FROM vfs_files WHERE blob_hash = ? AND deleted_at IS NOT NULL AND deleted_at <= ?'
      );
      for (const hash of blobHashes) {
        const info = stmt.run(hash, graceCutoffIso);
        total += Number(info.changes || 0);
      }
      return total;
    }
    const info = this.db
      .prepare('DELETE FROM vfs_files WHERE deleted_at IS NOT NULL AND deleted_at <= ?')
      .run(graceCutoffIso);
    return Number(info.changes || 0);
  }

  getWorkspaceVfsUsage(workspace) {
    const row = this.db
      .prepare('SELECT COALESCE(SUM(size_bytes), 0) AS total FROM vfs_files WHERE workspace = ? AND deleted_at IS NULL')
      .get(workspace);
    return Number(row?.total || 0);
  }

  upsertVfsPack({ workspace, packId, zipFilename, entryCount, totalBytes, archiveBytes, sha256 }) {
    const ts = nowIso();
    this.db
      .prepare(
        `INSERT INTO vfs_packs (workspace, pack_id, zip_filename, entry_count, total_bytes, archive_bytes, sha256, mounted_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(workspace, pack_id) DO UPDATE SET
           zip_filename = excluded.zip_filename,
           entry_count = excluded.entry_count,
           total_bytes = excluded.total_bytes,
           archive_bytes = excluded.archive_bytes,
           sha256 = excluded.sha256,
           mounted_at = excluded.mounted_at`
      )
      .run(workspace, packId, zipFilename, entryCount, totalBytes, archiveBytes, sha256, ts);
    return this.getVfsPack(workspace, packId);
  }

  getVfsPack(workspace, packId) {
    return this.db
      .prepare('SELECT * FROM vfs_packs WHERE workspace = ? AND pack_id = ?')
      .get(workspace, packId) || null;
  }

  listVfsPacks(workspace) {
    return this.db
      .prepare('SELECT * FROM vfs_packs WHERE workspace = ? ORDER BY pack_id ASC')
      .all(workspace);
  }

  deleteVfsPack(workspace, packId) {
    const info = this.db
      .prepare('DELETE FROM vfs_packs WHERE workspace = ? AND pack_id = ?')
      .run(workspace, packId);
    return info.changes > 0;
  }

  // ---- Durable Leased Task Scheduler & Signed Webhook Outbox ----

  enqueueJob({
    workspace = 'default',
    idempotencyKey = null,
    kind = 'webhook',
    target,
    payload = {},
    runAt = null,
    intervalSeconds = null,
    maxAttempts = 3,
    actor = 'agent',
  }) {
    if (!target || typeof target !== 'string') {
      throw new StoreError('INVALID_JOB_TARGET', 'target is required');
    }
    if (kind !== 'webhook' && kind !== 'internal_note') {
      throw new StoreError('INVALID_JOB_KIND', 'kind must be webhook or internal_note');
    }
    const normalizedTarget = kind === 'webhook'
      ? validateWebhookUrl(target, { allowedHosts: this.webhookAllowedHosts }).url
      : target;
    if (idempotencyKey) {
      const existing = this.db
        .prepare('SELECT * FROM jobs WHERE idempotency_key = ?')
        .get(String(idempotencyKey));
      if (existing) {
        return { ...this.formatJob(existing), deduplicated: true };
      }
    }
    const id = makeId('job');
    const ts = nowIso();
    const scheduledAt = runAt ? new Date(runAt).toISOString() : ts;
    const boundedMax = Math.max(1, Math.min(10, Number(maxAttempts) || 3));
    const boundedInterval = intervalSeconds ? Math.max(10, Number(intervalSeconds)) : null;

    this.db
      .prepare(
        `INSERT INTO jobs (id, workspace, idempotency_key, kind, target, payload_json, run_at, interval_seconds, status, lease_until, attempts, max_attempts, last_error, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, 0, ?, NULL, ?, ?)`
      )
      .run(id, workspace, idempotencyKey || null, kind, normalizedTarget, JSON.stringify(payload || {}), scheduledAt, boundedInterval, boundedMax, ts, ts);

    this.recordActivity({
      workspace,
      actor,
      action: 'scheduler.enqueue',
      target: id,
      summary: `Scheduled ${kind} -> ${normalizedTarget}`,
    });

    return this.formatJob(this.db.prepare('SELECT * FROM jobs WHERE id = ?').get(id));
  }

  formatJob(row) {
    if (!row) {
      return null;
    }
    return {
      id: row.id,
      workspace: row.workspace,
      idempotencyKey: row.idempotency_key,
      kind: row.kind,
      target: row.target,
      payload: parseJsonSafe(row.payload_json, {}),
      runAt: row.run_at,
      intervalSeconds: row.interval_seconds,
      status: row.status,
      leaseUntil: row.lease_until,
      attempts: row.attempts,
      maxAttempts: row.max_attempts,
      lastError: row.last_error,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  listJobs(workspace = 'default', status = null, limit = 50) {
    const cap = Math.max(1, Math.min(200, Number(limit) || 50));
    const rows = status
      ? this.db
          .prepare('SELECT * FROM jobs WHERE workspace = ? AND status = ? ORDER BY run_at ASC LIMIT ?')
          .all(workspace, status, cap)
      : this.db
          .prepare('SELECT * FROM jobs WHERE workspace = ? ORDER BY run_at ASC LIMIT ?')
          .all(workspace, cap);
    return rows.map((r) => this.formatJob(r));
  }

  cancelJob(workspace = 'default', jobId, actor = 'agent') {
    const info = this.db
      .prepare("UPDATE jobs SET status = 'cancelled', updated_at = ? WHERE workspace = ? AND id = ? AND status IN ('pending', 'leased')")
      .run(nowIso(), workspace, jobId);
    if (info.changes > 0) {
      this.recordActivity({
        workspace,
        actor,
        action: 'scheduler.cancel',
        target: jobId,
        summary: `Cancelled job ${jobId}`,
      });
    }
    return info.changes > 0;
  }

  getJob(workspace = 'default', jobId) {
    const row = this.db
      .prepare('SELECT * FROM jobs WHERE workspace = ? AND id = ?')
      .get(workspace, jobId);
    return this.formatJob(row);
  }

  listJobRuns(jobId, limit = 20) {
    const cap = Math.max(1, Math.min(100, Number(limit) || 20));
    return this.db
      .prepare(
        'SELECT id, job_id AS jobId, attempt, status, response_status AS responseStatus, error_message AS errorMessage, duration_ms AS durationMs, ran_at AS ranAt FROM job_runs WHERE job_id = ? ORDER BY ran_at DESC LIMIT ?'
      )
      .all(jobId, cap);
  }

  replayJob(workspace = 'default', jobId, actor = 'agent') {
    const existing = this.db
      .prepare('SELECT * FROM jobs WHERE workspace = ? AND id = ?')
      .get(workspace, jobId);
    if (!existing) {
      throw new StoreError('JOB_NOT_FOUND', `Job not found: ${jobId}`, 404);
    }
    if (existing.status !== 'dead_letter' && existing.status !== 'cancelled') {
      throw new StoreError(
        'JOB_NOT_REPLAYABLE',
        `Only dead_letter or cancelled jobs can be replayed (current status: ${existing.status})`,
        409
      );
    }
    const ts = nowIso();
    this.db
      .prepare(
        "UPDATE jobs SET status = 'pending', attempts = 0, lease_until = NULL, last_error = NULL, run_at = ?, updated_at = ? WHERE workspace = ? AND id = ?"
      )
      .run(ts, ts, workspace, jobId);
    this.recordActivity({
      workspace,
      actor,
      action: 'scheduler.replay',
      target: jobId,
      summary: `Replayed ${existing.status} job ${jobId}`,
    });
    const replayed = this.getJob(workspace, jobId);
    const runs = this.listJobRuns(jobId, 20);
    return {
      ...replayed,
      replayedFrom: existing.status,
      previousRunCount: runs.length,
    };
  }

  signWebhookPayload(rawBody) {
    if (!this.webhookSecret) {
      return '';
    }
    const sig = crypto.createHmac('sha256', this.webhookSecret).update(rawBody).digest('hex');
    return `sha256=${sig}`;
  }

  async tickDueJobs({ maxJobs = 10, executor = null, now = new Date() } = {}) {
    const nowStr = now.toISOString();
    const leaseStr = new Date(now.getTime() + 60_000).toISOString();
    const due = this.db
      .prepare(
        `SELECT * FROM jobs
         WHERE (status = 'pending' AND run_at <= ?)
            OR (status = 'leased' AND lease_until <= ?)
         ORDER BY run_at ASC
         LIMIT ?`
      )
      .all(nowStr, nowStr, Math.max(1, Math.min(50, maxJobs)));

    const results = [];
    for (const row of due) {
      const claim = this.db
        .prepare("UPDATE jobs SET status = 'leased', lease_until = ?, attempts = attempts + 1, updated_at = ? WHERE id = ? AND ((status = 'pending') OR (status = 'leased' AND lease_until <= ?))")
        .run(leaseStr, nowStr, row.id, nowStr);
      if (claim.changes === 0) {
        continue;
      }
      const attempt = row.attempts + 1;
      const startMs = Date.now();
      let ok = false;
      let respStatus = null;
      let errMsg = null;

      try {
        const payload = parseJsonSafe(row.payload_json, {});
        if (row.kind === 'internal_note') {
          this.recordActivity({
            workspace: row.workspace,
            actor: 'scheduler',
            action: 'scheduler.note',
            target: row.target,
            summary: payload.message || `Scheduled note for ${row.target}`,
          });
          ok = true;
          respStatus = 200;
        } else if (executor) {
          const out = await executor(this.formatJob({ ...row, attempts: attempt }));
          ok = Boolean(out?.ok);
          respStatus = out?.status ?? (ok ? 200 : 500);
          errMsg = ok ? null : String(out?.error || 'Executor failed');
        } else {
          const bodyStr = JSON.stringify({ jobId: row.id, workspace: row.workspace, attempt, payload });
          const headers = { 'Content-Type': 'application/json' };
          const sig = this.signWebhookPayload(bodyStr);
          if (sig) {
            headers['X-Servant-Signature'] = sig;
          }
          const resp = await dispatchPinnedWebhook(row.target, {
            allowedHosts: this.webhookAllowedHosts,
            dnsLookup: this.dnsLookup,
            method: 'POST',
            headers,
            body: bodyStr,
            timeoutMs: 10_000,
            requestImpl: this.webhookRequestImpl,
          });
          respStatus = resp.status;
          ok = resp.ok;
          if (!ok) {
            errMsg = `HTTP ${resp.status}`;
          }
        }
      } catch (err) {
        ok = false;
        errMsg = err?.message || 'Execution error';
      }

      const durationMs = Date.now() - startMs;
      this.db
        .prepare('INSERT INTO job_runs (id, job_id, attempt, status, response_status, error_message, duration_ms, ran_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(makeId('run'), row.id, attempt, ok ? 'ok' : 'failed', respStatus, errMsg, durationMs, nowIso());

      if (ok) {
        if (row.interval_seconds) {
          const nextRun = new Date(now.getTime() + row.interval_seconds * 1000).toISOString();
          this.db
            .prepare("UPDATE jobs SET status = 'pending', run_at = ?, lease_until = NULL, attempts = 0, last_error = NULL, updated_at = ? WHERE id = ?")
            .run(nextRun, nowIso(), row.id);
        } else {
          this.db
            .prepare("UPDATE jobs SET status = 'completed', lease_until = NULL, last_error = NULL, updated_at = ? WHERE id = ?")
            .run(nowIso(), row.id);
        }
      } else if (attempt >= row.max_attempts) {
        this.db
          .prepare("UPDATE jobs SET status = 'dead_letter', lease_until = NULL, last_error = ?, updated_at = ? WHERE id = ?")
          .run(errMsg, nowIso(), row.id);
      } else {
        const backoffSec = Math.min(3600, 15 * 2 ** (attempt - 1));
        const retryAt = new Date(now.getTime() + backoffSec * 1000).toISOString();
        this.db
          .prepare("UPDATE jobs SET status = 'pending', run_at = ?, lease_until = NULL, last_error = ?, updated_at = ? WHERE id = ?")
          .run(retryAt, errMsg, nowIso(), row.id);
      }

      results.push({ jobId: row.id, ok, attempt, status: ok ? (row.interval_seconds ? 'rescheduled' : 'completed') : (attempt >= row.max_attempts ? 'dead_letter' : 'retry_scheduled'), error: errMsg });
    }

    return { processed: results.length, results };
  }

  // ---- Agent-Native Project Management CMS ----

  upsertProject({ workspace = 'default', slug, title, description = '', goal = '', status = 'active', actor = 'agent' }) {
    const cleanSlug = String(slug || '').trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-');
    if (!cleanSlug) {
      throw new StoreError('INVALID_PROJECT_SLUG', 'slug is required');
    }
    if (!VALID_PROJECT_STATUSES.has(status)) {
      throw new StoreError('INVALID_STATUS', 'status must be active, paused, or archived');
    }
    const ts = nowIso();
    const existing = this.db
      .prepare('SELECT id, version FROM cms_projects WHERE workspace = ? AND slug = ?')
      .get(workspace, cleanSlug);
    if (existing) {
      this.db
        .prepare('UPDATE cms_projects SET title = ?, description = ?, goal = ?, status = ?, version = ?, updated_at = ? WHERE id = ?')
        .run(String(title || cleanSlug), String(description || ''), String(goal || ''), status, existing.version + 1, ts, existing.id);
    } else {
      this.db
        .prepare('INSERT INTO cms_projects (id, workspace, slug, title, description, goal, status, version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)')
        .run(makeId('prj'), workspace, cleanSlug, String(title || cleanSlug), String(description || ''), String(goal || ''), status, ts, ts);
    }
    this.recordActivity({
      workspace,
      actor,
      action: existing ? 'cms.project.update' : 'cms.project.create',
      target: cleanSlug,
      summary: String(title || cleanSlug),
    });
    return this.db.prepare('SELECT * FROM cms_projects WHERE workspace = ? AND slug = ?').get(workspace, cleanSlug);
  }

  listProjects(workspace = 'default') {
    return this.db
      .prepare('SELECT * FROM cms_projects WHERE workspace = ? ORDER BY updated_at DESC')
      .all(workspace);
  }

  createTask({ workspace = 'default', projectSlug, title, body = '', priority = 2, artifactPaths = [], actor = 'agent' }) {
    const proj = this.db
      .prepare('SELECT id FROM cms_projects WHERE workspace = ? AND slug = ?')
      .get(workspace, String(projectSlug || '').trim().toLowerCase());
    if (!proj) {
      throw new StoreError('PROJECT_NOT_FOUND', `Project not found: ${projectSlug}`, 404);
    }
    const id = makeId('tsk');
    const ts = nowIso();
    const paths = Array.isArray(artifactPaths) ? artifactPaths.filter((p) => typeof p === 'string').slice(0, 20) : [];
    this.db
      .prepare(
        `INSERT INTO cms_tasks (id, workspace, project_id, title, body, status, priority, version, claimed_by, lease_expires_at, artifact_paths_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'todo', ?, 1, NULL, NULL, ?, ?, ?)`
      )
      .run(id, workspace, proj.id, String(title || '').slice(0, 200), String(body || ''), Math.max(0, Math.min(4, Number(priority) || 2)), JSON.stringify(paths), ts, ts);

    this.recordActivity({ workspace, actor, action: 'cms.task.create', target: id, summary: String(title || '').slice(0, 120) });
    return this.getTask(workspace, id);
  }

  formatTask(row) {
    if (!row) {
      return null;
    }
    return {
      id: row.id,
      workspace: row.workspace,
      projectId: row.project_id,
      title: row.title,
      body: row.body,
      status: row.status,
      priority: row.priority,
      version: row.version,
      claimedBy: row.claimed_by,
      leaseExpiresAt: row.lease_expires_at,
      artifactPaths: parseJsonSafe(row.artifact_paths_json, []),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  getTask(workspace, taskId) {
    return this.formatTask(this.db.prepare('SELECT * FROM cms_tasks WHERE workspace = ? AND id = ?').get(workspace, taskId));
  }

  claimTask({ workspace = 'default', taskId, agentId, leaseSeconds = 300 }) {
    const task = this.db.prepare('SELECT * FROM cms_tasks WHERE workspace = ? AND id = ?').get(workspace, taskId);
    if (!task) {
      throw new StoreError('TASK_NOT_FOUND', `Task not found: ${taskId}`, 404);
    }
    const nowMs = Date.now();
    const activeLease = task.claimed_by && task.lease_expires_at && Date.parse(task.lease_expires_at) > nowMs;
    if (activeLease && task.claimed_by !== agentId) {
      throw new StoreError('TASK_LEASED', `Task is currently claimed by ${task.claimed_by} until ${task.lease_expires_at}`, 409);
    }
    const leaseUntil = new Date(nowMs + Math.max(30, Math.min(3600, Number(leaseSeconds) || 300)) * 1000).toISOString();
    this.db
      .prepare("UPDATE cms_tasks SET claimed_by = ?, lease_expires_at = ?, status = CASE WHEN status = 'todo' THEN 'in_progress' ELSE status END, version = version + 1, updated_at = ? WHERE id = ?")
      .run(String(agentId || 'agent'), leaseUntil, nowIso(), taskId);
    this.recordActivity({ workspace, actor: String(agentId || 'agent'), action: 'cms.task.claim', target: taskId, summary: `Claimed until ${leaseUntil}` });
    return this.getTask(workspace, taskId);
  }

  updateTask({ workspace = 'default', taskId, expectedVersion, status, title, body, artifactPaths, releaseLease = false, actor = 'agent' }) {
    const task = this.db.prepare('SELECT * FROM cms_tasks WHERE workspace = ? AND id = ?').get(workspace, taskId);
    if (!task) {
      throw new StoreError('TASK_NOT_FOUND', `Task not found: ${taskId}`, 404);
    }
    if (typeof expectedVersion === 'number' && expectedVersion !== task.version) {
      throw new StoreError('VERSION_CONFLICT', `Expected version ${expectedVersion}, current version is ${task.version}`, 409);
    }
    const nextStatus = status ?? task.status;
    if (!VALID_TASK_STATUSES.has(nextStatus)) {
      throw new StoreError('INVALID_STATUS', `Invalid task status: ${nextStatus}`);
    }
    const nextPaths = Array.isArray(artifactPaths) ? JSON.stringify(artifactPaths.filter((p) => typeof p === 'string').slice(0, 20)) : task.artifact_paths_json;
    const claimedBy = releaseLease || nextStatus === 'done' ? null : task.claimed_by;
    const leaseExp = releaseLease || nextStatus === 'done' ? null : task.lease_expires_at;
    this.db
      .prepare('UPDATE cms_tasks SET title = ?, body = ?, status = ?, artifact_paths_json = ?, claimed_by = ?, lease_expires_at = ?, version = version + 1, updated_at = ? WHERE id = ?')
      .run(
        title !== undefined ? String(title).slice(0, 200) : task.title,
        body !== undefined ? String(body) : task.body,
        nextStatus,
        nextPaths,
        claimedBy,
        leaseExp,
        nowIso(),
        taskId
      );
    this.recordActivity({ workspace, actor, action: 'cms.task.update', target: taskId, summary: `Status -> ${nextStatus} (v${task.version + 1})` });
    return this.getTask(workspace, taskId);
  }

  listTasks(workspace = 'default', status = null, limit = 50) {
    const cap = Math.max(1, Math.min(200, Number(limit) || 50));
    const rows = status
      ? this.db.prepare('SELECT * FROM cms_tasks WHERE workspace = ? AND status = ? ORDER BY priority ASC, updated_at DESC LIMIT ?').all(workspace, status, cap)
      : this.db.prepare('SELECT * FROM cms_tasks WHERE workspace = ? ORDER BY priority ASC, updated_at DESC LIMIT ?').all(workspace, cap);
    return rows.map((r) => this.formatTask(r));
  }

  addComment({ workspace = 'default', taskId, author = 'agent', body }) {
    const task = this.db.prepare('SELECT id FROM cms_tasks WHERE workspace = ? AND id = ?').get(workspace, taskId);
    if (!task) {
      throw new StoreError('TASK_NOT_FOUND', `Task not found: ${taskId}`, 404);
    }
    const id = makeId('cmt');
    const ts = nowIso();
    this.db
      .prepare('INSERT INTO cms_comments (id, workspace, task_id, author, body, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, workspace, taskId, String(author).slice(0, 64), String(body || '').slice(0, 4000), ts);
    this.recordActivity({ workspace, actor: author, action: 'cms.comment.add', target: taskId, summary: String(body || '').slice(0, 120) });
    return { id, workspace, taskId, author, body: String(body || ''), createdAt: ts };
  }

  requestApproval({ workspace = 'default', actionKind, summary, payload = {}, requestedBy = 'agent' }) {
    const id = makeId('apr');
    const ts = nowIso();
    this.db
      .prepare(
        "INSERT INTO cms_approvals (id, workspace, action_kind, summary, payload_json, status, requested_by, created_at) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)"
      )
      .run(id, workspace, String(actionKind || 'action').slice(0, 80), String(summary || '').slice(0, 300), JSON.stringify(payload || {}), String(requestedBy).slice(0, 64), ts);
    this.recordActivity({ workspace, actor: requestedBy, action: 'approval.request', target: id, summary: String(summary || '').slice(0, 120) });
    return { id, workspace, actionKind, summary, status: 'pending', requestedBy, createdAt: ts };
  }

  resolveApproval({ workspace = 'default', approvalId, decision, resolvedBy = 'operator', reason = '' }) {
    if (!VALID_APPROVAL_DECISIONS.has(decision)) {
      throw new StoreError('INVALID_DECISION', 'decision must be approved or rejected');
    }
    const ts = nowIso();
    const info = this.db
      .prepare("UPDATE cms_approvals SET status = ?, resolved_by = ?, resolution_reason = ?, resolved_at = ? WHERE workspace = ? AND id = ? AND status = 'pending'")
      .run(decision, String(resolvedBy).slice(0, 64), String(reason || '').slice(0, 300), ts, workspace, approvalId);
    if (info.changes === 0) {
      throw new StoreError('APPROVAL_NOT_PENDING', `Approval ${approvalId} not found or already resolved`, 404);
    }
    this.recordActivity({ workspace, actor: resolvedBy, action: `approval.${decision}`, target: approvalId, summary: String(reason || decision) });
    return this.db.prepare('SELECT * FROM cms_approvals WHERE id = ?').get(approvalId);
  }

  getWorkspaceBrief(workspace = 'default') {
    const nowStr = nowIso();
    const projects = this.listProjects(workspace).slice(0, 10).map((p) => ({
      slug: p.slug,
      title: p.title,
      goal: p.goal,
      status: p.status,
    }));
    const blockers = this.listTasks(workspace, 'blocked', 10).map((t) => ({ id: t.id, title: t.title, priority: t.priority }));
    const leased = this.db
      .prepare('SELECT id, title, claimed_by AS claimedBy, lease_expires_at AS leaseExpiresAt FROM cms_tasks WHERE workspace = ? AND lease_expires_at > ? ORDER BY lease_expires_at ASC LIMIT 10')
      .all(workspace, nowStr);
    const pendingApprovals = this.db
      .prepare("SELECT id, action_kind AS actionKind, summary, requested_by AS requestedBy FROM cms_approvals WHERE workspace = ? AND status = 'pending' ORDER BY created_at DESC LIMIT 10")
      .all(workspace);
    const pinnedMemories = this.db
      .prepare('SELECT mem_key AS key, title, version, updated_at AS updatedAt FROM memories WHERE workspace = ? AND pinned = 1 ORDER BY updated_at DESC LIMIT 10')
      .all(workspace);
    const recentFiles = this.listVfsFiles(workspace, '', 10).map((f) => ({
      path: f.path,
      sizeBytes: f.sizeBytes,
      mimeType: f.mimeType,
      version: f.version,
    }));
    const packs = this.listVfsPacks(workspace).map((p) => ({
      packId: p.pack_id,
      mountPath: `/packs/${p.pack_id}/`,
      entryCount: p.entry_count,
    }));
    const dueJobs = this.db
      .prepare("SELECT COUNT(*) AS count FROM jobs WHERE workspace = ? AND status = 'pending'")
      .get(workspace);

    return {
      workspace,
      generatedAt: nowStr,
      storageBackend: 'sqlite',
      projects,
      openBlockers: blockers,
      activeLeasedTasks: leased,
      pendingApprovals,
      pinnedMemories,
      recentArtifacts: recentFiles,
      mountedZipPacks: packs,
      pendingJobCount: Number(dueJobs?.count || 0),
      recentActivity: this.listActivity(workspace, 10),
    };
  }
}
