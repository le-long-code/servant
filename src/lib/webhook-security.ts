import dns from 'node:dns/promises';
import net from 'node:net';
import { validateWebhookUrl } from '../../lib/servant-regression.ts';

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

export async function resolveAndValidateWebhookUrl(rawUrl: string): Promise<{
  valid: boolean;
  normalizedUrl?: string;
  error?: string;
}> {
  const staticCheck = validateWebhookUrl(rawUrl);
  if (!staticCheck.valid || !staticCheck.normalizedUrl) {
    return staticCheck;
  }

  const parsed = new URL(staticCheck.normalizedUrl);
  const hostname = parsed.hostname.replace(/^\[|\]$/g, '');

  if (net.isIP(hostname) !== 0) {
    if (isBlockedResolvedIp(hostname)) {
      return {
        valid: false,
        error: 'Private, loopback, and link-local addresses are not allowed for webhook targets.',
      };
    }
    return staticCheck;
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
    return staticCheck;
  } catch {
    return { valid: false, error: 'Unable to resolve webhook hostname.' };
  }
}
