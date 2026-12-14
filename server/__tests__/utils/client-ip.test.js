/* clientIp — one trustworthy IP for every limiter + audit trail
   (security audit 2026-12, finding 7). Topology: CF is DNS-only
   (grey cloud), so req.ip is trusted by default; CLOUDFLARE_PROXYING=true
   flips the order to cf-connecting-ip-first. */
'use strict';

const { clientIp } = require('../../utils/client-ip');

const ORIG = process.env.CLOUDFLARE_PROXYING;
afterEach(() => {
  if (ORIG === undefined) delete process.env.CLOUDFLARE_PROXYING;
  else process.env.CLOUDFLARE_PROXYING = ORIG;
});

test('req.ip wins by default (CF is DNS-only, not proxying)', () => {
  delete process.env.CLOUDFLARE_PROXYING;
  const req = { headers: { 'cf-connecting-ip': '203.0.113.7' }, ip: '198.51.100.1' };
  expect(clientIp(req)).toBe('198.51.100.1');
});

test('cf-connecting-ip wins when CLOUDFLARE_PROXYING=true', () => {
  process.env.CLOUDFLARE_PROXYING = 'true';
  const req = { headers: { 'cf-connecting-ip': '203.0.113.7' }, ip: '198.51.100.1' };
  expect(clientIp(req)).toBe('203.0.113.7');
});

test('a spoofed cf header never outranks req.ip in default mode', () => {
  delete process.env.CLOUDFLARE_PROXYING;
  expect(clientIp({ headers: { 'cf-connecting-ip': '1.2.3.4' }, ip: '198.51.100.1' }))
    .toBe('198.51.100.1');
});

test('falls back to the cf header when req.ip is absent', () => {
  expect(clientIp({ headers: { 'cf-connecting-ip': '203.0.113.7' } })).toBe('203.0.113.7');
});

test('null when neither is present (never throws)', () => {
  expect(clientIp({ headers: {} })).toBeNull();
  expect(clientIp(undefined)).toBeNull();
});
