import assert from 'node:assert/strict';
import test from 'node:test';
import { isBlockedResolvedIp } from './webhook-security.ts';

test('isBlockedResolvedIp blocks loopback, private, link-local, metadata, and IPv4-mapped IPv6 addresses', () => {
  for (const blocked of [
    '127.0.0.1',
    '10.0.0.5',
    '172.16.0.1',
    '172.31.255.254',
    '192.168.1.10',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '::1',
    '::',
    'fe80::1',
    'fc00::1',
    'fd12:3456::1',
    '::ffff:127.0.0.1',
    '::ffff:169.254.169.254',
    'not-an-ip',
  ]) {
    assert.equal(isBlockedResolvedIp(blocked), true, `expected blocked: ${blocked}`);
  }
});

test('isBlockedResolvedIp allows public IPv4 and IPv6 addresses', () => {
  for (const allowed of ['1.1.1.1', '8.8.8.8', '93.184.216.34', '2606:2800:220:1:248:1893:25c8:1946']) {
    assert.equal(isBlockedResolvedIp(allowed), false, `expected allowed: ${allowed}`);
  }
});
