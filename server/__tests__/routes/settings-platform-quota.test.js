/* ============================================================
   GET /api/settings/school — the admin-facing truth about the
   platform sender's daily allowance (v5.297.3)

   WHAT THIS PINS
   --------------
   1. The response exposes `platformQuota` with the shape the SMTP
      panel renders: { day, limit, used, remaining, transactional,
      global }. The admin has to be able to SEE the notification
      allowance, not infer it from a silently undelivered message.
   2. The encrypted SMTP password is NEVER in the response, and the
      safe `smtpPassSaved` boolean is.
   3. A failure to read the counter must NOT break the settings page:
      the quota is an ENRICHMENT of the payload, so a read error
      degrades it to `null` and the page still renders.
   4. The pre-existing fields are untouched by the enrichment.

   Real authMiddleware + a signed JWT cookie, supertest against the real
   router; only model/tenant-model/email/rbac are mocked. No MongoDB.
   ============================================================ */
'use strict';

jest.mock('../../middleware/rbac', () => ({
  rbac: () => (_req, _res, next) => next(),
  invalidatePermCache: jest.fn(),
}));
jest.mock('../../middleware/module-gate', () => ({ invalidateModuleConfigCache: jest.fn() }));
jest.mock('../../utils/provision-identities', () => ({ provisionIdentityForUser: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../../utils/token-version', () => ({
  revokeUserTokens: jest.fn().mockResolvedValue(undefined),
  revokeIdentityTokens: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../../middleware/scopeMiddleware', () => ({
  invalidateScopeCache: jest.fn(),
  invalidateScopeCacheForRole: jest.fn(),
}));
jest.mock('../../services/audit', () => ({ log: jest.fn().mockResolvedValue(undefined) }));

const mockPlatformQuotaState = jest.fn();

jest.mock('../../utils/email', () => ({
  sendWelcomeCredentials: jest.fn().mockResolvedValue(undefined),
  platformQuotaState: (...args) => mockPlatformQuotaState(...args),
}));

const SCHOOL = {
  id: 'sch_trinitas-tis_mrrikecu',
  name: 'Trinitas International School',
  shortName: 'Trinitas',
  email: 'office@trinitas.example',
  timezone: 'Africa/Nairobi',
  currency: 'KES',
  smtpEnabled: true,
  smtpHost: 'smtp.example.com',
  smtpPort: 587,
  smtpSecure: false,
  smtpUser: 'school@trinitas.example',
  smtpPassEnc: 'iv:tag:ciphertext-DO-NOT-LEAK',
  smtpFromName: 'Trinitas',
  smtpFromEmail: 'school@trinitas.example',
};

jest.mock('../../utils/model', () => ({
  _model: jest.fn((collection) => {
    if (collection === 'schools') {
      return {
        findOne: jest.fn((filter) => ({
          lean: jest.fn(() => Promise.resolve(
            filter.id === 'sch_trinitas-tis_mrrikecu' ? { ...SCHOOL } : null,
          )),
        })),
        updateOne: jest.fn(() => Promise.resolve({ matchedCount: 1 })),
      };
    }
    return {
      findOne: jest.fn(() => ({ lean: jest.fn(() => Promise.resolve(null)) })),
      updateOne: jest.fn(() => Promise.resolve({ matchedCount: 1 })),
    };
  }),
}));
jest.mock('../../utils/tenant-model', () => ({
  tenantContext: (req) => ({ schoolId: req.jwtUser.schoolId }),
  tenantModel: () => ({
    findOne: jest.fn(() => ({ lean: jest.fn(() => Promise.resolve(null)) })),
    updateOne: jest.fn(() => Promise.resolve({ matchedCount: 1 })),
  }),
}));

const express   = require('express');
const supertest = require('supertest');
const { sign }  = require('../../utils/jwt');

function buildApp() {
  const settingsRouter = require('../../routes/settings');
  const app = express();
  app.use(express.json());
  app.use(require('cookie-parser')());
  app.use('/api/settings', settingsRouter);
  return app;
}

const cookieOf = (schoolId, role = 'admin') => `token=${sign({ userId: 'u1', schoolId, role })}`;

beforeEach(() => {
  jest.clearAllMocks();
  mockPlatformQuotaState.mockResolvedValue({
    day: '2026-12-04', limit: 10, used: 3, remaining: 7,
    transactional: { used: 2 },
    global: { limit: 250, used: 4, remaining: 246 },
  });
});

describe('GET /api/settings/school — the platform allowance', () => {
  test('exposes the allowance with the shape the panel renders', async () => {
    const res = await supertest(buildApp()).get('/api/settings/school')
      .set('Cookie', cookieOf(SCHOOL.id));

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.platformQuota).toEqual({
      day: '2026-12-04', limit: 10, used: 3, remaining: 7,
      transactional: { used: 2 },
      global: { limit: 250, used: 4, remaining: 246 },
    });
    expect(mockPlatformQuotaState).toHaveBeenCalledWith(SCHOOL.id);
  });

  test('never leaks the encrypted SMTP password', async () => {
    const res = await supertest(buildApp()).get('/api/settings/school')
      .set('Cookie', cookieOf(SCHOOL.id));

    expect(res.body.data.smtpPassEnc).toBeUndefined();
    expect(JSON.stringify(res.body)).not.toMatch(/DO-NOT-LEAK/);
    /* But the admin can still tell that a password IS saved. */
    expect(res.body.data.smtpPassSaved).toBe(true);
  });

  test('the pre-existing fields are untouched by the enrichment', async () => {
    const res = await supertest(buildApp()).get('/api/settings/school')
      .set('Cookie', cookieOf(SCHOOL.id));

    expect(res.body.data.id).toBe(SCHOOL.id);
    expect(res.body.data.name).toBe(SCHOOL.name);
    expect(res.body.data.email).toBe(SCHOOL.email);
    expect(res.body.data.timezone).toBe(SCHOOL.timezone);
    expect(res.body.data.smtpEnabled).toBe(true);
    expect(res.body.data.smtpHost).toBe(SCHOOL.smtpHost);
    expect(res.body.data.smtpUser).toBe(SCHOOL.smtpUser);
  });

  test('a counter read failure degrades the quota to null and does NOT break the page', async () => {
    mockPlatformQuotaState.mockRejectedValue(new Error('connection reset'));

    const res = await supertest(buildApp()).get('/api/settings/school')
      .set('Cookie', cookieOf(SCHOOL.id));

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.platformQuota).toBeNull();
    /* And the page still has everything else. */
    expect(res.body.data.name).toBe(SCHOOL.name);
  });

  test('an unknown counter (used: null) is reported as unknown, never as a full allowance', async () => {
    mockPlatformQuotaState.mockResolvedValue({
      day: '2026-12-04', limit: 10, used: null, remaining: null,
      transactional: { used: null },
      global: { limit: 250, used: null, remaining: null },
    });

    const res = await supertest(buildApp()).get('/api/settings/school')
      .set('Cookie', cookieOf(SCHOOL.id));

    expect(res.body.data.platformQuota.used).toBeNull();
    expect(res.body.data.platformQuota.remaining).toBeNull();
  });

  test('a non-admin does not receive the allowance or the SMTP configuration', async () => {
    const res = await supertest(buildApp()).get('/api/settings/school')
      .set('Cookie', cookieOf(SCHOOL.id, 'teacher'));

    expect(res.status).toBe(200);
    expect(res.body.data.platformQuota).toBeUndefined();
    expect(res.body.data.smtpHost).toBeUndefined();
    expect(res.body.data.name).toBe(SCHOOL.name);
  });

  test('an unknown school is a 404, not an empty page', async () => {
    const res = await supertest(buildApp()).get('/api/settings/school')
      .set('Cookie', cookieOf('sch_does_not_exist'));

    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
  });
});