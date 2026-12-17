/* ============================================================
   /api/ops guards - the route's real gate and its capability mapping.

   The two PR #59 routes shipped with tests that replaced platformSession
   with a pass-through, so deleting the guard would not have failed
   anything. This suite mounts the real router and proves a request with no
   platform_token is answered 401 before any handler runs, and that every
   ops read is mapped to diagnostics.view in the POLICY table.
   ============================================================ */
'use strict';

/* Jest does not load .env; without this the middleware answers 503
   (MISCONFIGURED) instead of reaching the 401 branch under test. */
process.env.PLATFORM_JWT_SECRET = process.env.PLATFORM_JWT_SECRET || 'ops-guards-test-secret';

const express = require('express');
const supertest = require('supertest');
const opsRouter = require('../../routes/ops');
const { requiredCapability } = require('../../config/platformCapabilities');

const app = express();
app.use('/api/ops', opsRouter);

describe('ops reads require a platform session', () => {
  test.each([
    '/api/ops/health',
    '/api/ops/security/stats',
    '/api/ops/backups/latest',
    '/api/ops/certs',
  ])('%s answers 401 without platform_token', async (path) => {
    const res = await supertest(app).get(path);
    expect(res.status).toBe(401);
  });
});

/* The POLICY table is matched against req.path. Inside a router mounted at
   /api/ops that is the route path ("/health"), not "/api/ops/health". Pin
   the assumption so a future Express upgrade or a switch to originalUrl in
   requirePlatformCapability cannot silently turn every ops read back into
   an unguarded legacy GET. */
describe('ops policy path resolution', () => {
  test('a handler inside the /api/ops mount sees the route path', async () => {
    let seen = null;
    const probe = express.Router();
    probe.get(
      '/health',
      (req, _res, next) => { seen = { path: req.path, originalUrl: req.originalUrl }; next(); },
      (_req, res) => res.json({ ok: true }),
    );
    const probeApp = express();
    probeApp.use('/api/ops', probe);

    const res = await supertest(probeApp).get('/api/ops/health');
    expect(res.status).toBe(200);
    expect(seen.path).toBe('/health');
    expect(seen.originalUrl).toBe('/api/ops/health');
    expect(requiredCapability('GET', seen.path)).toBe('diagnostics.view');
  });
});

describe('POST /certs (persist a release certificate)', () => {
  test('answers 401 without platform_token', async () => {
    const res = await supertest(app).post('/api/ops/certs').send({ certId: 'x', seal: 'y' });
    expect(res.status).toBe(401);
  });

  test('requires the owner capability, not merely a session', () => {
    expect(requiredCapability('POST', '/certs')).toBe('*');
  });
});

describe('ops reads require diagnostics.view', () => {
  test.each([
    ['/health'],
    ['/security/stats'],
    ['/backups/latest'],
    ['/certs'],
    ['/certs/cert_123'],
  ])('GET %s', (path) => {
    expect(requiredCapability('GET', path)).toBe('diagnostics.view');
  });
});
