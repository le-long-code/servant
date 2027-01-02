import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { StoreError } from './errors.mjs';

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
