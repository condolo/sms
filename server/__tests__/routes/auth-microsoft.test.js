/* ============================================================
   server/routes/auth.js - school-side Microsoft OAuth flow
   (mirror of auth-google.test.js; reviewer F7 coverage)

   GET /api/auth/microsoft/callback -> exchange code, resolve school
   from state slug, find or auto-provision user, mint a REAL session
   (R3#4: sessionId + absoluteExpiry claims), redirect with code.

   All DB + fetch calls mocked - no real Microsoft round-trip in CI.
   ============================================================ */
'use strict';

jest.mock('../../middleware/tenant', () => ({
  tenantMiddleware: (req, _res, next) => { next(); },
  _mapSchoolDoc: jest.fn(),
  CURRENCY_SYMBOLS: {},
}));

jest.mock('../../services/sessionService', () => ({
  isSessionAlive: jest.fn().mockResolvedValue(true),
  createSession: jest.fn().mockResolvedValue({
    sessionId: 'sess_ms_test', absoluteExpiry: new Date(Date.now() + 8 * 3600_000).toISOString(),
  }),
}));

jest.mock('../../services/securityService', () => ({
  checkAccountLock: jest.fn().mockResolvedValue(null),
  recordFail: jest.fn(), clearFail: jest.fn(),
}));

jest.mock('../../services/audit', () => ({ log: jest.fn() }));

jest.mock('../../utils/email', () => ({
  sendLoginOTP: jest.fn().mockResolvedValue(undefined),
  sendPasswordChanged: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../../utils/token-version', () => ({
  getTokenVersion: jest.fn().mockResolvedValue(1),
  getIdentityTokenVersion: jest.fn().mockResolvedValue(1),
  revokeUserTokens: jest.fn(),
  revokeIdentityTokens: jest.fn(),
}));

jest.mock('../../utils/provision-identities', () => ({
  provisionIdentityForUser: jest.fn().mockResolvedValue(undefined),
}));

let mockSchoolDoc;
let mockUserDocs;
let msTokenResponse;
let msProfileResponse;

function mockChain(result) {
  const c = {
    select: () => c, sort: () => c, limit: () => c,
    lean: () => Promise.resolve(result),
    catch: (fn) => Promise.resolve(result).catch(fn),
  };
  return c;
}

jest.mock('../../utils/model', () => ({
  _model: jest.fn((c) => {
    if (c === 'schools') return {
      findOne: jest.fn(() => mockChain(mockSchoolDoc)),
    };
    if (c === 'users') return {
      findOne: jest.fn((filter) => {
        const match = (mockUserDocs || []).find(d =>
          d.email?.toLowerCase() === filter?.email?.toLowerCase() &&
          (!filter?.schoolId || d.schoolId === filter.schoolId)
        );
        return mockChain(match || null);
      }),
      create: jest.fn((doc) => { mockUserDocs.push(doc); return Promise.resolve(doc); }),
      updateOne: jest.fn(),
    };
    return mockChain([]);
  }),
}));

jest.mock('../../utils/tenant-model', () => ({
  tenantContext: (req) => ({ schoolId: req?.jwtUser?.schoolId ?? null }),
  tenantModel: (collection, ctx) => {
    if (collection === 'users') {
      return {
        findOne: jest.fn((filter) => {
          const match = (mockUserDocs || []).find(d => {
            if (filter?.id) return d.id === filter.id && d.schoolId === (ctx?.schoolId || filter.schoolId);
            return d.email?.toLowerCase() === filter?.email?.toLowerCase() &&
                   d.schoolId === (ctx?.schoolId || filter?.schoolId);
          });
          return mockChain(match || null);
        }),
        create: jest.fn((doc) => { mockUserDocs.push(doc); return Promise.resolve(doc); }),
        updateOne: jest.fn(() => Promise.resolve({})),
      };
    }
    return {
      findOne: jest.fn(() => mockChain(null)),
      find:    jest.fn(() => mockChain([])),
      updateOne: jest.fn(() => Promise.resolve({})),
      countDocuments: jest.fn(() => Promise.resolve(0)),
    };
  },
}));

function mockFetch(url) {
  const u = String(url);
  if (u.includes('login.microsoftonline.com/common/oauth2/v2.0/token')) {
    return Promise.resolve({ json: () => Promise.resolve(msTokenResponse) });
  }
  if (u.includes('graph.microsoft.com/v1.0/me')) {
    return Promise.resolve({ json: () => Promise.resolve(msProfileResponse) });
  }
  return Promise.resolve({ json: () => Promise.resolve({}) });
}
global.fetch = jest.fn(mockFetch);

const express   = require('express');
const supertest = require('supertest');
const authRouter = require('../../routes/auth');
const SessionService = require('../../services/sessionService');

const SCHOOL_SLUG = 'demo';
const SCHOOL_ID   = 'sch_demo';
const USER_EMAIL  = 'teacher@school.io';
const MS_ID       = 'ms-uid-12345';

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/auth', authRouter);
  return app;
}

function makeState(slug) {
  return Buffer.from(JSON.stringify({ slug })).toString('base64url');
}

beforeEach(() => {
  jest.clearAllMocks();
  global.fetch.mockImplementation(mockFetch);
  process.env.MICROSOFT_CLIENT_ID     = 'test-ms-client';
  process.env.MICROSOFT_CLIENT_SECRET = 'test-ms-secret';
  process.env.PUBLIC_URL              = 'https://app.msingi.io';
  process.env.JWT_SECRET              = 'test-secret';

  mockSchoolDoc = {
    id: SCHOOL_ID, slug: SCHOOL_SLUG, name: 'Demo School',
    isActive: true, systemEmail: 'admin@demo.school',
  };
  mockUserDocs = [
    {
      id: 'usr_t1', schoolId: SCHOOL_ID, name: 'Test Teacher',
      email: USER_EMAIL, role: 'teacher', roles: ['teacher'],
      isActive: true, microsoftId: null, authProvider: 'password',
      lastLogin: null, createdAt: '2024-01-01', updatedAt: '2024-01-01',
    },
  ];
  msTokenResponse = { access_token: 'ms-access', id_token: 'ms-id' };
  msProfileResponse = { id: MS_ID, mail: USER_EMAIL, displayName: 'Test Teacher', userPrincipalName: USER_EMAIL };
});

describe('GET /api/auth/microsoft/callback', () => {
  test('existing active user -> 302 with code, and a REAL session is minted (R3#4)', async () => {
    const res = await supertest(buildApp()).get(
      `/api/auth/microsoft/callback?code=ms-auth-code&state=${makeState(SCHOOL_SLUG)}`
    );
    expect(res.status).toBe(302);
    const loc = res.headers.location;
    expect(loc).toContain('/login?code=');
    expect(loc).toContain(`school=${SCHOOL_SLUG}`);
    expect(loc).toContain('provider=microsoft');
    expect(SessionService.createSession).toHaveBeenCalledWith(
      'usr_t1', SCHOOL_ID, 'teacher', expect.any(String), expect.any(String)
    );
  });

  test('unknown email -> auto-provisioned INACTIVE teacher, no session minted', async () => {
    msProfileResponse.mail = 'New-Teacher@School.IO';
    msProfileResponse.userPrincipalName = 'New-Teacher@School.IO';
    const res = await supertest(buildApp()).get(
      `/api/auth/microsoft/callback?code=ms-auth-code&state=${makeState(SCHOOL_SLUG)}`
    );
    expect(res.status).toBe(302);
    expect(res.headers.location).toContain('account_inactive');
    const created = mockUserDocs.find(u => u.email === 'new-teacher@school.io');
    expect(created).toBeDefined();
    expect(created.isActive).toBe(false);
    expect(created.microsoftId).toBe(MS_ID);
    expect(created.authProvider).toBe('microsoft');
    expect(SessionService.createSession).not.toHaveBeenCalled();
  });

  test('inactive existing user -> account_inactive, no session minted', async () => {
    mockUserDocs[0].isActive = false;
    const res = await supertest(buildApp()).get(
      `/api/auth/microsoft/callback?code=ms-auth-code&state=${makeState(SCHOOL_SLUG)}`
    );
    expect(res.status).toBe(302);
    expect(res.headers.location).toContain('account_inactive');
    expect(SessionService.createSession).not.toHaveBeenCalled();
  });

  test('session creation failure -> microsoft_failed, no exchange code handed out', async () => {
    SessionService.createSession.mockRejectedValueOnce(new Error('db down'));
    const res = await supertest(buildApp()).get(
      `/api/auth/microsoft/callback?code=ms-auth-code&state=${makeState(SCHOOL_SLUG)}`
    );
    expect(res.status).toBe(302);
    expect(res.headers.location).toContain('error=microsoft_failed');
    expect(res.headers.location).not.toContain('code=');
  });

  test('unconfigured (no MICROSOFT_CLIENT_ID) -> microsoft_not_configured', async () => {
    delete process.env.MICROSOFT_CLIENT_ID;
    const res = await supertest(buildApp()).get(
      `/api/auth/microsoft/callback?code=ms-auth-code&state=${makeState(SCHOOL_SLUG)}`
    );
    expect(res.status).toBe(302);
    expect(res.headers.location).toContain('microsoft_not_configured');
    expect(SessionService.createSession).not.toHaveBeenCalled();
  });
});

describe('POST /api/auth/exchange after Microsoft callback (PR59 review F3)', () => {
  async function callbackCode() {
    const res = await supertest(buildApp()).get(`/api/auth/microsoft/callback?code=ms-auth-code&state=${makeState(SCHOOL_SLUG)}`);
    const m = /code=([0-9a-f]+)/.exec(res.headers.location || '');
    return m && m[1];
  }

  test('deactivated between callback and exchange -> 401', async () => {
    const code = await callbackCode();
    expect(code).toBeTruthy();
    mockUserDocs[0].isActive = false;
    const res = await supertest(buildApp()).post('/api/auth/exchange').send({ code });
    expect(res.status).toBe(401);
  });

  test('revoked session -> 401', async () => {
    const code = await callbackCode();
    expect(code).toBeTruthy();
    SessionService.isSessionAlive.mockResolvedValueOnce(false);
    const res = await supertest(buildApp()).post('/api/auth/exchange').send({ code });
    expect(res.status).toBe(401);
  });
});
