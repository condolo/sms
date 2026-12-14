/* clientIp — one trustworthy IP for every limiter + audit trail
   (security audit 2026-12, finding 7). */
'use strict';

const { clientIp } = require('../../utils/client-ip');

test('cf-connecting-ip wins when Cloudflare is proxying', () => {
  const req = { headers: { 'cf-connecting-ip': '203.0.113.7' }, ip: '198.51.100.1' };
  expect(clientIp(req)).toBe('203.0.113.7');
});

test('falls back to req.ip when there is no cf header', () => {
  expect(clientIp({ headers: {}, ip: '198.51.100.9' })).toBe('198.51.100.9');
});

test('null when neither is present (never throws)', () => {
  expect(clientIp({ headers: {} })).toBeNull();
  expect(clientIp(undefined)).toBeNull();
});
