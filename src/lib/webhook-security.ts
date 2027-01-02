import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { validateWebhookUrl } from '../../lib/servant-regression.ts';

export interface PinnedWebhookTarget {
  valid: boolean;
  normalizedUrl?: string;
  pinnedAddress?: string;
  pinnedFamily?: 4 | 6;
  error?: string;
}

export interface PinnedWebhookResponse {
  status: number;
  statusText: string;
  ok: boolean;
  bodyText: string;
  truncated: boolean;
}

export function isBlockedResolvedIp(rawIp: string): boolean {
  const ip = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, '');
  const version = net.isIP(ip);
  if (version === 4) {
    const parts = ip.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return true;
    }
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true; // Multicast & reserved
    return false;
  }
  if (version === 6) {
    if (ip === '::' || ip === '::1') return true;
    if (ip.startsWith('fe80:') || ip.startsWith('fe8') || ip.startsWith('fe9') || ip.startsWith('fea') || ip.startsWith('feb')) {
      return true;
    }
    if (ip.startsWith('fc') || ip.startsWith('fd')) return true;
    if (ip.startsWith('ff')) return true;
    if (ip.startsWith('::ffff:')) {
      const mapped = ip.slice('::ffff:'.length);
      return net.isIP(mapped) === 4 ? isBlockedResolvedIp(mapped) : true;
    }
    return false;
  }
  return true;
}

export async function resolveAndValidateWebhookUrl(rawUrl: string): Promise<PinnedWebhookTarget> {
  const staticCheck = validateWebhookUrl(rawUrl);
  if (!staticCheck.valid || !staticCheck.normalizedUrl) {
    return staticCheck;
  }

  const parsed = new URL(staticCheck.normalizedUrl);
  const hostname = parsed.hostname.replace(/^\[|\]$/g, '');

  const ipVersion = net.isIP(hostname);
  if (ipVersion !== 0) {
    if (isBlockedResolvedIp(hostname)) {
      return {
        valid: false,
        error: 'Private, loopback, and link-local addresses are not allowed for webhook targets.',
      };
    }
    return {
      valid: true,
      normalizedUrl: staticCheck.normalizedUrl,
      pinnedAddress: hostname,
      pinnedFamily: ipVersion === 6 ? 6 : 4,
    };
  }

  try {
    const records = await dns.lookup(hostname, { all: true, verbatim: true });
    if (!Array.isArray(records) || records.length === 0) {
      return { valid: false, error: 'Webhook hostname did not resolve to any IP address.' };
    }
    for (const record of records) {
      if (isBlockedResolvedIp(record.address)) {
        return {
          valid: false,
          error: 'Webhook hostname resolves to a private, loopback, or link-local address.',
        };
      }
    }
    const chosen = records[0];
    return {
      valid: true,
      normalizedUrl: staticCheck.normalizedUrl,
      pinnedAddress: chosen.address,
      pinnedFamily: chosen.family === 6 ? 6 : 4,
    };
  } catch {
    return { valid: false, error: 'Unable to resolve webhook hostname.' };
  }
}

export function sendPinnedWebhookPost(
  target: PinnedWebhookTarget,
  options: {
    headers: Record<string, string>;
    body: string;
    timeoutMs?: number;
    maxResponseBytes?: number;
  }
): Promise<PinnedWebhookResponse> {
  if (!target.valid || !target.normalizedUrl || !target.pinnedAddress || !target.pinnedFamily) {
    return Promise.reject(new Error(target.error ?? 'Webhook target is not resolved and validated.'));
  }

  const parsed = new URL(target.normalizedUrl);
  const isHttps = parsed.protocol === 'https:';
  const hostname = parsed.hostname.replace(/^\[|\]$/g, '');
  const pinnedAddress = target.pinnedAddress;
  const pinnedFamily = target.pinnedFamily;
  const bodyBuf = Buffer.from(options.body, 'utf8');
  const timeoutMs = Math.max(500, Math.min(30_000, options.timeoutMs ?? 8000));
  const maxResponseBytes = Math.max(256, Math.min(256 * 1024, options.maxResponseBytes ?? 16 * 1024));

  return new Promise((resolve, reject) => {
    const transport = isHttps ? https : http;
    let settled = false;

    const finish = (fn: () => void) => {
      if (!settled) {
        settled = true;
        fn();
      }
    };

    const req = transport.request(
      {
        protocol: parsed.protocol,
        hostname,
        port: parsed.port ? Number(parsed.port) : isHttps ? 443 : 80,
        path: `${parsed.pathname}${parsed.search}`,
        method: 'POST',
        headers: {
          ...options.headers,
          Host: parsed.host,
          'Content-Length': String(bodyBuf.length),
        },
        // Pin socket connection to the already-validated IP to prevent DNS rebinding (TOCTOU).
        lookup: (_host, opts, callback) => {
          const all = typeof opts === 'object' && opts !== null && opts.all === true;
          if (all) {
            callback(null, [{ address: pinnedAddress, family: pinnedFamily }]);
          } else {
            callback(null, pinnedAddress, pinnedFamily);
          }
        },
        ...(isHttps && net.isIP(hostname) === 0 ? { servername: hostname } : {}),
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const statusText = res.statusMessage ?? '';
        const chunks: Buffer[] = [];
        let received = 0;
        let truncated = false;

        res.on('data', (chunk: Buffer) => {
          if (received >= maxResponseBytes) {
            truncated = true;
            res.destroy();
            return;
          }
          const remaining = maxResponseBytes - received;
          if (chunk.length > remaining) {
            chunks.push(chunk.subarray(0, remaining));
            received += remaining;
            truncated = true;
            res.destroy();
          } else {
            chunks.push(chunk);
            received += chunk.length;
          }
        });

        const finalize = () => {
          finish(() => {
            resolve({
              status,
              statusText,
              ok: status >= 200 && status < 300,
              bodyText: Buffer.concat(chunks).toString('utf8'),
              truncated,
            });
          });
        };

        res.on('end', finalize);
        res.on('close', finalize);
        res.on('error', (err) => {
          if (truncated && chunks.length > 0) {
            finalize();
          } else {
            finish(() => reject(err));
          }
        });
      }
    );

    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`Webhook dispatch timed out after ${timeoutMs}ms`));
    });
    req.on('error', (err) => {
      finish(() => reject(err));
    });
    req.end(bodyBuf);
  });
}
