/* ============================================================
   Integration tests — server/routes/auth.js  (login session shape)

   Verifies that the POST /api/auth/login response includes the
   full school object as produced by _mapSchoolDoc — not a subset.

   Key regression this guards against: if someone adds a school
   field but forgets to add it to _mapSchoolDoc, the login
   response (and therefore every frontend session) will silently
   omit it, causing module-specific fallback bugs.

   Run: npm test
   ============================================================ */

const bcrypt = require('bcryptjs');

/* ── The school shape the tenant middleware would inject ────── */
// Build a full _mapSchoolDoc-shaped object to inject as req.school.
// This matches exactly what _findSchool returns after our refactor.
const MOCK_SCHOOL = {
  id:             'sch_demo_001',
  slug:           'demo',
  name:           'Demo School',
  shortName:      'Demo',
  logoUrl:        null,
  systemEmail:    'demo@demo.school',
  adminEmail:     null,
  plan:           'standard',
  addOns:         [],
  isActive:       true,
  planExpiresAt:  null,
  primaryColor:   '#4f46e5',
  accentColor:    '#7c3aed',
  themePreset:    null,
  currency:       'KES',
  currencySymbol: 'KSh',
  timezone:       'Africa/Nairobi',
  country:        'KE',
  academicYear:   '2025/2026',
  termsPerYear:   3,
};

/* ── Mock tenant middleware — inject the full school shape ──── */
jest.mock('../../middleware/tenant', () => ({
  tenantMiddleware: (req, _res, next) => {
    req.school = require('./../routes/auth-session.test.js').__MOCK_SCHOOL__ || MOCK_SCHOOL;
    next();
  },
  _mapSchoolDoc:    jest.fn(),
  CURRENCY_SYMBOLS: {},
}));

// Expose MOCK_SCHOOL for the jest.mock factory above
// (jest.mock is hoisted above require, so we export it separately)
// This pattern works because the mock factory re-evaluates MOCK_SCHOOL at call time.

/* ── Re-declare mock school so middleware closure captures it ── */
// (Node module cache means the mock factory captures the real MOCK_SCHOOL defined above)

/* ── Mock email utility — prevents real SMTP calls ─────────── */
jest.mock('../../utils/email', () => ({
  /* Returns TRUE = delivered. The real sendLoginOTP resolves a BOOLEAN, and
     /login's MFA step now refuses the challenge when it is false (rather than
     claiming a code was sent), so a mock resolving `undefined` would silently
     be read as a delivery failure. */
  sendLoginOTP:           jest.fn().mockResolvedValue(true),
  sendPasswordExpirySoon: jest.fn().mockResolvedValue(true),
  sendTrialExpirySoon:    jest.fn().mockResolvedValue(true),
}));

/* ── Mock SessionService — prevents real DB session writes ──── */
jest.mock('../../services/sessionService', () => ({
  createSession:    jest.fn().mockResolvedValue({
    sessionId:       'sess_test_001',
    absoluteExpiry:  new Date(Date.now() + 86_400_000).toISOString(),
  }),
  terminateSession: jest.fn().mockResolvedValue(true),
}));

/* ── Mock SecurityService — prevents real rate-limit DB calls ─ */
jest.mock('../../services/securityService', () => ({
  checkAccountLock: jest.fn().mockResolvedValue(null),   // null = not locked
  recordFail:       jest.fn().mockResolvedValue(undefined),
  clearFail:        jest.fn().mockResolvedValue(undefined),
}));

/* ── Mock AuditService — prevents noise from non-fatal logging ─ */
jest.mock('../../services/audit', () => ({
  log: jest.fn().mockResolvedValue(undefined),
}));

/* ── Mock _model — returns test doubles for users + schools ─── */
let mockUserDoc = null;         // set per test
let mockIdentityDoc = null;     // C8/MR-001 Phase 3 — set per cutover test, null otherwise
let mockSchoolDoc = { isActive: true }; // C9 — override organizationId per test, null otherwise
let mockOrgDoc = null;          // C9 — set per multi-school test, null otherwise
let mockMembershipDoc = null;   // C9 — set per multi-school test, null otherwise (still used by _buildTokenPayload's own orgId/membershipId enrichment)
let mockOtherSchoolDocs = [];   // C9 — .find({organizationId}) results: the org's schools, used by _resolveIdentitySchools' join
let mockEligibleUserDocs = [];  // C9 — .find({identityId,...}) results: which schools an identity has a real account at, used by _resolveIdentitySchools
let mockOrgReadError = null;    // C9 — when set, the organizations findOne query rejects (DB blip simulation)

// Supports both .lean() directly and .select(...).lean() — the two chain
// shapes real Mongoose query builders (and this codebase's call sites)
// actually use.
function mockChain(resolveFn) {
  const lean = jest.fn().mockImplementation(() => Promise.resolve(resolveFn()));
  return { lean, select: jest.fn().mockReturnValue({ lean }) };
}

jest.mock('../../utils/model', () => {
  const mockUpdateOne = jest.fn().mockResolvedValue({});
  return {
    _model: jest.fn((collection) => {
      if (collection === 'users') {
        return {
          findOne:  jest.fn().mockReturnValue({
            lean: jest.fn().mockImplementation(() => Promise.resolve(mockUserDoc)),
          }),
          // _resolveIdentitySchools' reverse-direction lookup (C9 availableSchools/switch-school).
          find: jest.fn((filter) => mockChain(() => mockEligibleUserDocs.filter(u =>
            u.identityId === filter.identityId &&
            (filter.schoolId?.$in || []).includes(u.schoolId) &&
            u.isActive !== false
          ))),
          updateOne: mockUpdateOne,
        };
      }
      if (collection === 'schools') {
        return {
          findOne:  jest.fn(() => mockChain(() => mockSchoolDoc)),
          // Emulates isActive:{$ne:false} for real — a school doc with
          // isActive:false in the fixture is excluded, same as the real
          // query would exclude it at the DB level.
          find:     jest.fn((filter) => mockChain(() => mockOtherSchoolDocs.filter(s =>
            filter?.isActive?.$ne === false ? s.isActive !== false : true
          ))),
          updateOne: mockUpdateOne,
        };
      }
      if (collection === 'identities') {
        return {
          findOne: jest.fn().mockReturnValue({
            lean: jest.fn().mockImplementation(() => Promise.resolve(mockIdentityDoc)),
          }),
          updateOne: mockUpdateOne,
        };
      }
      if (collection === 'organizations') {
        return {
          findOne: jest.fn(() => mockOrgReadError
            ? { select: jest.fn().mockReturnThis(), lean: jest.fn().mockRejectedValue(mockOrgReadError) }
            : mockChain(() => mockOrgDoc)),
        };
      }
      if (collection === 'memberships') {
        return {
          findOne: jest.fn(() => mockChain(() => mockMembershipDoc)),
          find:    jest.fn(() => mockChain(() => mockMembershipDocs)),
        };
      }
      return {
        findOne:   jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue(null) }),
        find:      jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([]) }),
        create:    jest.fn().mockResolvedValue({ _id: 'mock_id' }),
        updateOne: mockUpdateOne,
      };
    }),
  };
});

const express   = require('express');
const supertest = require('supertest');
const authRouter = require('../../routes/auth');

/* ── Minimal Express app ────────────────────────────────────── */
function buildApp() {
  const app = express();
  app.use(express.json());
  // Disable express-rate-limit in tests by not mounting it at root level;
  // the router mounts its own loginIpLimiter internally, but its `skip` for
  // NODE_ENV==='test' means it never triggers in unit tests regardless.
  app.use('/api/auth', authRouter);
  return app;
}

/* ── Helper: create a bcrypt hash synchronously for test users ─ */
let HASHED_PASSWORD;
beforeAll(async () => {
  HASHED_PASSWORD = await bcrypt.hash('Password123!', 10);
});

/* ── Factory: valid active user doc ─────────────────────────── */
function makeUser(overrides = {}) {
  return {
    _id:             '507f1f77bcf86cd799439011',
    id:              'usr_demo_001',
    email:           'admin@demo.school',
    password:        HASHED_PASSWORD,
    role:            'admin',
    primaryRole:     'admin',
    roles:           ['admin'],
    isActive:        true,
    schoolId:        'sch_demo_001',
    mustChangePassword: false,
    mfaEnabled:      false,
    passwordChangedAt: new Date().toISOString(), // fresh password (not expired)
    // Credential and one-time-code material that must never reach a client.
    passwordHash:      'legacy-bcrypt-hash',
    pinHash:           'pin-bcrypt-hash',
    tempPassword:      'TempPass123!',
    twoFactorSecret:   'totp-secret',
    mfaOtp:            'a'.repeat(64),
    mfaExpiry:         new Date().toISOString(),
    loginOtp:          'b'.repeat(64),
    loginOtpExpiry:    new Date().toISOString(),
    loginOtpAttempts:  2,
    loginOtpSentAt:    new Date().toISOString(),
    loginOtpSends:     [new Date().toISOString()],
    resetToken:        'reset-token',
    resetTokenExpiry:  new Date().toISOString(),
    ...overrides,
  };
}

beforeEach(() => {
  mockUserDoc = makeUser();
  mockIdentityDoc = null;
  mockSchoolDoc = { isActive: true }; // C9 — no organizationId by default
  mockOrgDoc = null;
  mockMembershipDoc = null;
  mockOtherSchoolDocs = [];
  mockEligibleUserDocs = [];
  mockOrgReadError = null;
  jest.clearAllMocks();
  // C8/MR-001 Phase 3 — guarantee a deterministic "cutover disabled"
  // baseline regardless of any other test file's env state (defense
  // against cross-file process.env leakage within a shared jest worker).
  delete process.env.IDENTITY_CUTOVER_ENABLED;
});

/* ══════════════════════════════════════════════════════════════
   POST /api/auth/login — school shape in response
══════════════════════════════════════════════════════════════ */
describe('POST /api/auth/login — school shape', () => {
  test('returns 200 on valid credentials', async () => {
    const app = buildApp();
    const res = await supertest(app)
      .post('/api/auth/login')
      .set('X-School-Slug', 'demo')
      .send({ email: 'admin@demo.school', password: 'Password123!' });

    expect(res.status).toBe(200);
  });

  test('response includes school object', async () => {
    const app = buildApp();
    const res = await supertest(app)
      .post('/api/auth/login')
      .set('X-School-Slug', 'demo')
      .send({ email: 'admin@demo.school', password: 'Password123!' });

    expect(res.body).toHaveProperty('school');
    expect(typeof res.body.school).toBe('object');
  });

  test('school.currency is KES — not silently stripped to USD default', async () => {
    // This is the exact regression that was reported: currency showing USD
    // when the school is configured for KES. The root cause was that
    // _findSchool only returned 10 hardcoded fields and stripped currency.
    const app = buildApp();
    const res = await supertest(app)
      .post('/api/auth/login')
      .set('X-School-Slug', 'demo')
      .send({ email: 'admin@demo.school', password: 'Password123!' });

    expect(res.body.school.currency).toBe('KES');
    expect(res.body.school.currency).not.toBe('USD');
  });

  test('school.currencySymbol is KSh for a KES school', async () => {
    const app = buildApp();
    const res = await supertest(app)
      .post('/api/auth/login')
      .set('X-School-Slug', 'demo')
      .send({ email: 'admin@demo.school', password: 'Password123!' });

    expect(res.body.school.currencySymbol).toBe('KSh');
  });

  test('school object contains all required client session fields', async () => {
    const REQUIRED = [
      'id', 'slug', 'name', 'shortName',
      'plan', 'addOns', 'isActive',
      'primaryColor', 'accentColor',
      'currency', 'currencySymbol', 'timezone',
      'academicYear',
    ];

    const app = buildApp();
    const res = await supertest(app)
      .post('/api/auth/login')
      .set('X-School-Slug', 'demo')
      .send({ email: 'admin@demo.school', password: 'Password123!' });

    for (const field of REQUIRED) {
      expect(res.body.school).toHaveProperty(field);
      expect(res.body.school[field]).not.toBeUndefined();
    }
  });

  test('issues the session token as an HttpOnly cookie (not in the JSON body) and includes user', async () => {
    // The JWT is deliberately never returned in the response body — only as
    // an HttpOnly, SameSite=Strict cookie (_setAuthCookie in auth.js), so
    // client-side JS (and therefore XSS) can never read it. The frontend
    // (client/src/pages/Login.jsx) already only reads res.user/res.school —
    // it never reads res.token.
    const app = buildApp();
    const res = await supertest(app)
      .post('/api/auth/login')
      .set('X-School-Slug', 'demo')
      .send({ email: 'admin@demo.school', password: 'Password123!' });

    expect(res.body).not.toHaveProperty('token');

    const cookies = [].concat(res.headers['set-cookie'] || []);
    const tokenCookie = cookies.find(c => c.startsWith('token='));
    expect(tokenCookie).toBeDefined();
    expect(tokenCookie).toMatch(/HttpOnly/i);
    expect(tokenCookie).toMatch(/^token=[^;]+/); // non-empty value

    expect(res.body).toHaveProperty('user');
  });

  test('user.password is not present in response (stripped)', async () => {
    const app = buildApp();
    const res = await supertest(app)
      .post('/api/auth/login')
      .set('X-School-Slug', 'demo')
      .send({ email: 'admin@demo.school', password: 'Password123!' });

    // Critical security: password hash must never be returned
    expect(res.body.user?.password).toBeUndefined();
  });

  test('user OTP hashes and other credential fields are never serialized', async () => {
    const app = buildApp();
    const res = await supertest(app)
      .post('/api/auth/login')
      .set('X-School-Slug', 'demo')
      .send({ email: 'admin@demo.school', password: 'Password123!' });

    const user = res.body.user ?? {};
    for (const field of [
      'password', 'passwordHash', 'pinHash', 'tempPassword',
      'twoFactorSecret', 'mfaOtp', 'mfaExpiry',
      'loginOtp', 'loginOtpExpiry', 'loginOtpAttempts', 'loginOtpSentAt', 'loginOtpSends',
      'resetToken', 'resetTokenExpiry',
    ]) {
      expect(user).not.toHaveProperty(field);
    }
    expect(user).toHaveProperty('email', 'admin@demo.school');
  });
});

/* ══════════════════════════════════════════════════════════════
   POST /api/auth/login — mobile clients
══════════════════════════════════════════════════════════════ */
describe('POST /api/auth/login — mobile clients', () => {
  test('returns the token in the body and sets no cookie', async () => {
    const res = await supertest(buildApp())
      .post('/api/auth/login')
      .set('X-School-Slug', 'demo')
      .send({ identifier: 'demo-student', password: 'Password123!', platform: 'mobile' });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(typeof res.body.data.token).toBe('string');
    expect(res.body.data.user.password).toBeUndefined();
    expect(res.body.data.school).toHaveProperty('currency', 'KES');

    const cookies = [].concat(res.headers['set-cookie'] || []);
    expect(cookies.find((c) => c.startsWith('token='))).toBeUndefined();
  });

  test('accepts an admission number via identifier (students have no email)', async () => {
    mockUserDoc = makeUser({ email: undefined, username: 'adm-2026-00002', role: 'student', primaryRole: 'student', roles: ['student'] });

    const res = await supertest(buildApp())
      .post('/api/auth/login')
      .set('X-School-Slug', 'demo')
      .send({ identifier: 'adm-2026-00002', password: 'Password123!', platform: 'mobile' });

    expect(res.status).toBe(200);
    expect(typeof res.body.data.token).toBe('string');
    expect(res.body.data.user.username).toBe('adm-2026-00002');
  });

  test('web clients keep the HttpOnly cookie and no body token', async () => {
    const res = await supertest(buildApp())
      .post('/api/auth/login')
      .set('X-School-Slug', 'demo')
      .send({ email: 'admin@demo.school', password: 'Password123!' });

    expect(res.body).not.toHaveProperty('token');
    expect(res.body).not.toHaveProperty('data');
  });
});

/* ══════════════════════════════════════════════════════════════
   POST /api/auth/login — error paths
══════════════════════════════════════════════════════════════ */
describe('POST /api/auth/login — error paths', () => {
  test('returns 401 on wrong password', async () => {
    const app = buildApp();
    const res = await supertest(app)
      .post('/api/auth/login')
      .set('X-School-Slug', 'demo')
      .send({ email: 'admin@demo.school', password: 'WrongPassword!' });

    expect(res.status).toBe(401);
  });

  test('returns 401 when user not found', async () => {
    mockUserDoc = null;   // simulate missing user

    const app = buildApp();
    const res = await supertest(app)
      .post('/api/auth/login')
      .set('X-School-Slug', 'demo')
      .send({ email: 'nobody@demo.school', password: 'Password123!' });

    expect(res.status).toBe(401);
  });

  test('returns 400 when email is missing', async () => {
    const app = buildApp();
    const res = await supertest(app)
      .post('/api/auth/login')
      .set('X-School-Slug', 'demo')
      .send({ password: 'Password123!' });

    expect(res.status).toBe(400);
  });

  test('returns 400 when password is missing', async () => {
    const app = buildApp();
    const res = await supertest(app)
      .post('/api/auth/login')
      .set('X-School-Slug', 'demo')
      .send({ email: 'admin@demo.school' });

    expect(res.status).toBe(400);
  });

  test('returns 403 for inactive user (not pending school)', async () => {
    // Inactive user at an active school → 403 (not 401 — distinct error)
    mockUserDoc = makeUser({ isActive: false });

    // Override just the next two _model() calls (users, then schools — the
    // exact order /login makes them in) so this test's `status: 'active'`
    // schools shape doesn't leak into later tests. `.mockImplementation()`
    // (no "Once") would persist for the rest of the file, since
    // jest.clearAllMocks() in beforeEach clears call history but does NOT
    // reset a custom implementation back to the base factory — a real bug
    // this exact test caused, caught while adding the C8/MR-001 Phase 3
    // cutover tests below, which need the original `identities`-aware mock.
    const { _model } = require('../../utils/model');
    _model.mockImplementationOnce((collection) => ({
      findOne: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue(mockUserDoc) }),
      updateOne: jest.fn().mockResolvedValue({}),
    })).mockImplementationOnce((collection) => ({
      findOne: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue({ isActive: true, status: 'active' }) }),
      updateOne: jest.fn().mockResolvedValue({}),
    }));

    const app = buildApp();
    const res = await supertest(app)
      .post('/api/auth/login')
      .set('X-School-Slug', 'demo')
      .send({ email: 'admin@demo.school', password: 'Password123!' });

    expect(res.status).toBe(403);
  });

  test('mustChangePassword triggers passwordExpired flow (not a token)', async () => {
    mockUserDoc = makeUser({ mustChangePassword: true });

    const app = buildApp();
    const res = await supertest(app)
      .post('/api/auth/login')
      .set('X-School-Slug', 'demo')
      .send({ email: 'admin@demo.school', password: 'Password123!' });

    expect(res.status).toBe(200);
    expect(res.body.passwordExpired).toBe(true);
    expect(res.body.reason).toBe('first_login');
    // The school slug travels with the ticket: /force-change is tenant-gated,
    // and on a group portal detectSchool() resolves the ORGANISATION slug.
    expect(res.body.schoolSlug).toBe('demo');
    // No token should be issued — user must change password first
    expect(res.body.token).toBeUndefined();
  });
});

/* ══════════════════════════════════════════════════════════════
   POST /api/auth/login — C8/MR-001 Phase 3 (ADR-0003, Cutover)
   The credential check switches source of truth from users.password
   to identities.passwordHash when isIdentityCutoverEnabled() and
   user.identityId are both set. Disabled by default — the FIRST test
   below is the specific regression this phase must never break: with
   the flag unset (every real deployment today), behavior must stay
   byte-for-byte identical to before this phase, even for a user whose
   identityId is set and whose linked identity has a totally different
   password.
══════════════════════════════════════════════════════════════ */
describe('POST /api/auth/login — C8/MR-001 Phase 3 cutover', () => {
  let IDENTITY_HASHED_PASSWORD;
  beforeAll(async () => {
    IDENTITY_HASHED_PASSWORD = await bcrypt.hash('IdentityPassword456!', 10);
  });

  test('cutover disabled (default): users.password is authoritative even when identityId is set and the identity has a DIFFERENT password', async () => {
    mockUserDoc = makeUser({ identityId: 'idt_demo_001' }); // password: 'Password123!'
    mockIdentityDoc = { id: 'idt_demo_001', passwordHash: IDENTITY_HASHED_PASSWORD, mfaEnabled: false }; // different password

    const app = buildApp();
    const res = await supertest(app)
      .post('/api/auth/login')
      .set('X-School-Slug', 'demo')
      .send({ email: 'admin@demo.school', password: 'Password123!' }); // the USERS password

    expect(res.status).toBe(200); // succeeds — identity is never consulted while disabled
  });

  test('cutover enabled, no identityId: unchanged fallback to users.password', async () => {
    process.env.IDENTITY_CUTOVER_ENABLED = 'true';
    mockUserDoc = makeUser(); // no identityId

    const app = buildApp();
    const res = await supertest(app)
      .post('/api/auth/login')
      .set('X-School-Slug', 'demo')
      .send({ email: 'admin@demo.school', password: 'Password123!' });

    expect(res.status).toBe(200);
  });

  test('cutover enabled, identityId set, identity hash MATCHES the candidate: succeeds via identities.passwordHash', async () => {
    process.env.IDENTITY_CUTOVER_ENABLED = 'true';
    mockUserDoc = makeUser({ identityId: 'idt_demo_001', password: 'not-even-a-valid-bcrypt-hash' }); // users.password deliberately broken
    mockIdentityDoc = { id: 'idt_demo_001', passwordHash: IDENTITY_HASHED_PASSWORD, mfaEnabled: false };

    const app = buildApp();
    const res = await supertest(app)
      .post('/api/auth/login')
      .set('X-School-Slug', 'demo')
      .send({ email: 'admin@demo.school', password: 'IdentityPassword456!' }); // the IDENTITY's password

    expect(res.status).toBe(200); // proves identities.passwordHash is what was actually checked
  });

  test('cutover enabled, identityId set, identity hash does NOT match — 401 even though users.password WOULD have matched', async () => {
    process.env.IDENTITY_CUTOVER_ENABLED = 'true';
    mockUserDoc = makeUser({ identityId: 'idt_demo_001' }); // password: 'Password123!' — would succeed under the old check
    mockIdentityDoc = { id: 'idt_demo_001', passwordHash: IDENTITY_HASHED_PASSWORD, mfaEnabled: false }; // a different password

    const app = buildApp();
    const res = await supertest(app)
      .post('/api/auth/login')
      .set('X-School-Slug', 'demo')
      .send({ email: 'admin@demo.school', password: 'Password123!' }); // matches users.password, NOT identities.passwordHash

    expect(res.status).toBe(401); // identities.passwordHash is now authoritative once cutover is live
  });

  test('cutover enabled, identityId set, no matching identity doc (dangling FK): treated as a mismatch, not a silent fallback', async () => {
    process.env.IDENTITY_CUTOVER_ENABLED = 'true';
    mockUserDoc = makeUser({ identityId: 'idt_missing' });
    mockIdentityDoc = null; // dangling FK — findOne resolves null

    const app = buildApp();
    const res = await supertest(app)
      .post('/api/auth/login')
      .set('X-School-Slug', 'demo')
      .send({ email: 'admin@demo.school', password: 'Password123!' }); // would have matched users.password

    expect(res.status).toBe(401); // fails closed rather than silently falling back
  });

  test('mfaEnabled is read from the identity, not the user, once cutover is live for a linked account', async () => {
    process.env.IDENTITY_CUTOVER_ENABLED = 'true';
    // Non-demo school so the MFA gate's isDemo skip doesn't mask this test.
    module.exports.__MOCK_SCHOOL__ = { ...MOCK_SCHOOL, slug: 'not-demo' };
    try {
      mockUserDoc = makeUser({ identityId: 'idt_demo_001', mfaEnabled: false, role: 'admin' }); // user says MFA off
      mockIdentityDoc = { id: 'idt_demo_001', passwordHash: HASHED_PASSWORD, mfaEnabled: true }; // identity says MFA on

      const app = buildApp();
      const res = await supertest(app)
        .post('/api/auth/login')
        .set('X-School-Slug', 'not-demo')
        .send({ email: 'admin@demo.school', password: 'Password123!' });

      // If mfaEnabled were still read from the user (false), login would
      // succeed directly with a token. Reading it from the identity (true)
      // means MFA triggers instead — proving the source actually switched.
      expect(res.status).toBe(200);
      expect(res.body.mfaRequired).toBe(true);
    } finally {
      delete module.exports.__MOCK_SCHOOL__;
    }
  });

  /* ── 2FA delivery failure ────────────────────────────────────────
     sendLoginOTP resolves a BOOLEAN, and a failed send used to be dropped
     on the floor: the response still said a code had been sent, so the user
     waited for a code that was never coming, with nothing in the log either.
     The password is already verified at that point, so there is no
     enumeration left to protect — say it failed. */
  describe('2FA email delivery failure', () => {
    /* NOTE: makeUser() defaults mfaEnabled:false — with that, MFA is skipped
       and login succeeds directly, so these MUST opt in. */
    test('a failed send refuses the challenge instead of claiming a code was sent', async () => {
      module.exports.__MOCK_SCHOOL__ = { ...MOCK_SCHOOL, slug: 'not-demo' };
      try {
        mockUserDoc = makeUser({ role: 'admin', primaryRole: 'admin', mfaEnabled: true });
        require('../../utils/email').sendLoginOTP.mockResolvedValueOnce(false);

        const res = await supertest(buildApp())
          .post('/api/auth/login')
          .set('X-School-Slug', 'not-demo')
          .send({ email: 'admin@demo.school', password: 'Password123!' });

        expect(res.status).toBe(502);
        expect(res.body.error.code).toBe('MFA_EMAIL_FAILED');
        expect(res.body.mfaRequired).toBeUndefined();   // never claim it was sent
      } finally {
        delete module.exports.__MOCK_SCHOOL__;
      }
    });

    test('a delivered send still answers with mfaRequired (no regression)', async () => {
      module.exports.__MOCK_SCHOOL__ = { ...MOCK_SCHOOL, slug: 'not-demo' };
      try {
        mockUserDoc = makeUser({ role: 'admin', primaryRole: 'admin', mfaEnabled: true });
        require('../../utils/email').sendLoginOTP.mockResolvedValueOnce(true);

        const res = await supertest(buildApp())
          .post('/api/auth/login')
          .set('X-School-Slug', 'not-demo')
          .send({ email: 'admin@demo.school', password: 'Password123!' });

        expect(res.status).toBe(200);
        expect(res.body.mfaRequired).toBe(true);
      } finally {
        delete module.exports.__MOCK_SCHOOL__;
      }
    });

    test('the failed attempt clears the lockout counter (the password WAS right)', async () => {
      module.exports.__MOCK_SCHOOL__ = { ...MOCK_SCHOOL, slug: 'not-demo' };
      try {
        mockUserDoc = makeUser({ role: 'admin', primaryRole: 'admin', mfaEnabled: true });
        require('../../utils/email').sendLoginOTP.mockResolvedValueOnce(false);
        const SecurityService = require('../../services/securityService');

        const res = await supertest(buildApp())
          .post('/api/auth/login')
          .set('X-School-Slug', 'not-demo')
          .send({ email: 'admin@demo.school', password: 'Password123!' });

        expect(res.status).toBe(502);                 // the mail really did fail
        expect(SecurityService.clearFail).toHaveBeenCalled();
      } finally {
        delete module.exports.__MOCK_SCHOOL__;
      }
    });
  });
});

/* ══════════════════════════════════════════════════════════════
   POST /api/auth/login — C9 (D-004, Constitution §10 Stage 4)
   _buildTokenPayload gains orgId/membershipId, but ONLY when the
   school's organization has multiSchoolEnabled: true. Every
   organization is multiSchoolEnabled:false today (confirmed —
   provision-organizations.js always sets it false; no admin route
   accepts it as input), so the FIRST test below is the specific
   regression this addition must never break: with no organizationId
   on the school (the common case) or multiSchoolEnabled false (every
   real org today), the JWT must be byte-for-byte unaffected — decoded
   here via the real verify(), not inferred from a 200 status alone.
══════════════════════════════════════════════════════════════ */
describe('POST /api/auth/login — C9 multi-school JWT fields', () => {
  const { verify } = require('../../utils/jwt');

  function tokenFromResponse(res) {
    const cookies = [].concat(res.headers['set-cookie'] || []);
    const tokenCookie = cookies.find(c => c.startsWith('token='));
    return verify(tokenCookie.split(';')[0].split('=')[1]);
  }

  test('no organizationId on the school: orgId/membershipId absent, rest of payload unaffected', async () => {
    mockSchoolDoc = { isActive: true }; // no organizationId — the common case today

    const app = buildApp();
    const res = await supertest(app)
      .post('/api/auth/login')
      .set('X-School-Slug', 'demo')
      .send({ email: 'admin@demo.school', password: 'Password123!' });

    expect(res.status).toBe(200);
    const payload = tokenFromResponse(res);
    expect(payload.orgId).toBeUndefined();
    expect(payload.membershipId).toBeUndefined();
    expect(payload.schoolId).toBe('sch_demo_001');
    expect(payload.userId).toBe('usr_demo_001');
  });

  test('organization exists but multiSchoolEnabled is false (every real org today): orgId/membershipId still absent', async () => {
    mockSchoolDoc = { isActive: true, organizationId: 'org_demo' };
    mockOrgDoc = { multiSchoolEnabled: false };
    mockMembershipDoc = { id: 'mem_demo_001', orgId: 'org_demo' }; // exists, but must not be consulted

    const app = buildApp();
    const res = await supertest(app)
      .post('/api/auth/login')
      .set('X-School-Slug', 'demo')
      .send({ email: 'admin@demo.school', password: 'Password123!' });

    expect(res.status).toBe(200);
    const payload = tokenFromResponse(res);
    expect(payload.orgId).toBeUndefined();
    expect(payload.membershipId).toBeUndefined();
  });

  test('multiSchoolEnabled true AND an active membership exists: orgId/membershipId are added', async () => {
    mockSchoolDoc = { isActive: true, organizationId: 'org_demo' };
    mockOrgDoc = { multiSchoolEnabled: true };
    mockMembershipDoc = { id: 'mem_demo_001', orgId: 'org_demo' };

    const app = buildApp();
    const res = await supertest(app)
      .post('/api/auth/login')
      .set('X-School-Slug', 'demo')
      .send({ email: 'admin@demo.school', password: 'Password123!' });

    expect(res.status).toBe(200);
    const payload = tokenFromResponse(res);
    expect(payload.orgId).toBe('org_demo');
    expect(payload.membershipId).toBe('mem_demo_001');
    // Untouched fields stay exactly as before.
    expect(payload.schoolId).toBe('sch_demo_001');
    expect(payload.role).toBe('admin');
  });

  test('multiSchoolEnabled true but NO membership doc for this user/school: orgId is set directly from the school, membershipId stays absent, login still succeeds', async () => {
    // Found live (real-DB production validation, not a mock): a freshly-
    // invited user never gets an inline Membership record for their own
    // home school — only the one-time boot backfill creates those — so
    // gating orgId on a membership doc's mere existence silently broke
    // _availableSchools (and the School Switcher UI) for anyone invited
    // after boot, even though they have real, valid multi-school access.
    // orgId must come from the school's own organizationId unconditionally
    // once multiSchoolEnabled is true; membershipId alone stays best-effort.
    mockSchoolDoc = { isActive: true, organizationId: 'org_demo' };
    mockOrgDoc = { multiSchoolEnabled: true };
    mockMembershipDoc = null; // no membership record

    const app = buildApp();
    const res = await supertest(app)
      .post('/api/auth/login')
      .set('X-School-Slug', 'demo')
      .send({ email: 'admin@demo.school', password: 'Password123!' });

    expect(res.status).toBe(200); // never blocks login — additive only
    const payload = tokenFromResponse(res);
    expect(payload.orgId).toBe('org_demo');
    expect(payload.membershipId).toBeUndefined();
  });
});

/* ══════════════════════════════════════════════════════════════
   POST /api/auth/login — C9 availableSchools (School Switcher UI)
══════════════════════════════════════════════════════════════ */
describe('POST /api/auth/login — C9 availableSchools', () => {
  test('multiSchoolEnabled false (every real org today): availableSchools absent from the response', async () => {
    mockUserDoc = makeUser({ identityId: 'idt_demo_001' });
    mockSchoolDoc = { isActive: true, organizationId: 'org_demo' };
    mockOrgDoc = { multiSchoolEnabled: false };
    mockMembershipDoc = { id: 'mem_demo_001', orgId: 'org_demo' };
    // Irrelevant here — payload.orgId is never set when multiSchoolEnabled
    // is false, so _availableSchools short-circuits before ever calling
    // the resolver these mocks would otherwise feed.
    mockOtherSchoolDocs = [{ id: 'sch_other_001', name: 'Other Campus', slug: 'other' }];
    mockEligibleUserDocs = [
      { id: 'usr_demo_001', schoolId: 'sch_demo_001', identityId: 'idt_demo_001', isActive: true },
      { id: 'usr_other_001', schoolId: 'sch_other_001', identityId: 'idt_demo_001', isActive: true },
    ];

    const app = buildApp();
    const res = await supertest(app)
      .post('/api/auth/login')
      .set('X-School-Slug', 'demo')
      .send({ email: 'admin@demo.school', password: 'Password123!' });

    expect(res.status).toBe(200);
    expect(res.body.availableSchools).toBeUndefined();
  });

  test('multiSchoolEnabled true but the identity has no account at any other school: availableSchools absent', async () => {
    mockUserDoc = makeUser({ identityId: 'idt_demo_001' });
    mockSchoolDoc = { isActive: true, organizationId: 'org_demo' };
    mockOrgDoc = { multiSchoolEnabled: true };
    mockMembershipDoc = { id: 'mem_demo_001', orgId: 'org_demo' };
    mockOtherSchoolDocs = [{ id: 'sch_demo_001', name: 'Demo School', slug: 'demo' }];
    mockEligibleUserDocs = [
      { id: 'usr_demo_001', schoolId: 'sch_demo_001', identityId: 'idt_demo_001', isActive: true },
    ];

    const app = buildApp();
    const res = await supertest(app)
      .post('/api/auth/login')
      .set('X-School-Slug', 'demo')
      .send({ email: 'admin@demo.school', password: 'Password123!' });

    expect(res.status).toBe(200);
    expect(res.body.availableSchools).toBeUndefined();
  });

  test('multiSchoolEnabled true AND the identity has a real account at a second school: availableSchools lists it, excluding the current one', async () => {
    mockUserDoc = makeUser({ identityId: 'idt_demo_001' });
    mockSchoolDoc = { isActive: true, organizationId: 'org_demo' };
    mockOrgDoc = { multiSchoolEnabled: true };
    mockMembershipDoc = { id: 'mem_demo_001', orgId: 'org_demo' };
    mockOtherSchoolDocs = [
      { id: 'sch_demo_001',  name: 'Demo School',  slug: 'demo' },
      { id: 'sch_other_001', name: 'Other Campus', slug: 'other' },
    ];
    mockEligibleUserDocs = [
      { id: 'usr_demo_001',  schoolId: 'sch_demo_001',  identityId: 'idt_demo_001', isActive: true },
      { id: 'usr_other_001', schoolId: 'sch_other_001', identityId: 'idt_demo_001', isActive: true },
    ];

    const app = buildApp();
    const res = await supertest(app)
      .post('/api/auth/login')
      .set('X-School-Slug', 'demo')
      .send({ email: 'admin@demo.school', password: 'Password123!' });

    expect(res.status).toBe(200);
    expect(res.body.availableSchools).toEqual([{ id: 'sch_other_001', name: 'Other Campus' }]);
  });

  test('a deactivated account at the other school is excluded (isActive:false filtered at the resolver, not just at the DB)', async () => {
    mockUserDoc = makeUser({ identityId: 'idt_demo_001' });
    mockSchoolDoc = { isActive: true, organizationId: 'org_demo' };
    mockOrgDoc = { multiSchoolEnabled: true };
    mockMembershipDoc = { id: 'mem_demo_001', orgId: 'org_demo' };
    mockOtherSchoolDocs = [
      { id: 'sch_demo_001',  name: 'Demo School',  slug: 'demo' },
      { id: 'sch_other_001', name: 'Other Campus', slug: 'other' },
    ];
    mockEligibleUserDocs = [
      { id: 'usr_demo_001',  schoolId: 'sch_demo_001',  identityId: 'idt_demo_001', isActive: true },
      { id: 'usr_other_001', schoolId: 'sch_other_001', identityId: 'idt_demo_001', isActive: false }, // deactivated
    ];

    const app = buildApp();
    const res = await supertest(app)
      .post('/api/auth/login')
      .set('X-School-Slug', 'demo')
      .send({ email: 'admin@demo.school', password: 'Password123!' });

    expect(res.status).toBe(200);
    expect(res.body.availableSchools).toBeUndefined();
  });

  test('LOAD-BEARING: a real account at a school belonging to a DIFFERENT organization is never listed, even if the identity has one there', async () => {
    mockUserDoc = makeUser({ identityId: 'idt_demo_001' });
    mockSchoolDoc = { isActive: true, organizationId: 'org_demo' };
    mockOrgDoc = { multiSchoolEnabled: true };
    mockMembershipDoc = { id: 'mem_demo_001', orgId: 'org_demo' };
    // Only org_demo's own schools are returned by schools.find({organizationId}) —
    // sch_foreign_001 (a real account, same identityId, but a DIFFERENT
    // organization) is structurally excluded by the resolver's own
    // schoolId:{$in: orgSchoolIds} query, not by an application-level check.
    mockOtherSchoolDocs = [{ id: 'sch_demo_001', name: 'Demo School', slug: 'demo' }];
    mockEligibleUserDocs = [
      { id: 'usr_demo_001',    schoolId: 'sch_demo_001',    identityId: 'idt_demo_001', isActive: true },
      { id: 'usr_foreign_001', schoolId: 'sch_foreign_001', identityId: 'idt_demo_001', isActive: true },
    ];

    const app = buildApp();
    const res = await supertest(app)
      .post('/api/auth/login')
      .set('X-School-Slug', 'demo')
      .send({ email: 'admin@demo.school', password: 'Password123!' });

    expect(res.status).toBe(200);
    expect(res.body.availableSchools).toBeUndefined();
  });

  test('no identityId on the account: availableSchools absent even with multiSchoolEnabled true and a real account elsewhere', async () => {
    mockUserDoc = makeUser(); // no identityId — pre-identity-migration account
    mockSchoolDoc = { isActive: true, organizationId: 'org_demo' };
    mockOrgDoc = { multiSchoolEnabled: true };
    mockMembershipDoc = { id: 'mem_demo_001', orgId: 'org_demo' };
    mockOtherSchoolDocs = [{ id: 'sch_other_001', name: 'Other Campus', slug: 'other' }];
    mockEligibleUserDocs = [
      { id: 'usr_other_001', schoolId: 'sch_other_001', identityId: 'idt_demo_001', isActive: true },
    ];

    const app = buildApp();
    const res = await supertest(app)
      .post('/api/auth/login')
      .set('X-School-Slug', 'demo')
      .send({ email: 'admin@demo.school', password: 'Password123!' });

    expect(res.status).toBe(200);
    expect(res.body.availableSchools).toBeUndefined();
  });

  test('a disabled school (operator PATCH .../schools/:id {isActive:false}) is excluded, even though the identity has a real active account there', async () => {
    // Found live (real-DB production validation, not a mock): before this
    // fix, _resolveIdentitySchools' schools.find() had no isActive filter,
    // so a school an operator had disabled still appeared in both
    // availableSchools and the org-login picker, and was still redeemable —
    // even though direct login at that school's own subdomain was already
    // correctly blocked by tenantMiddleware.
    mockUserDoc = makeUser({ identityId: 'idt_demo_001' });
    mockSchoolDoc = { isActive: true, organizationId: 'org_demo' };
    mockOrgDoc = { multiSchoolEnabled: true };
    mockMembershipDoc = { id: 'mem_demo_001', orgId: 'org_demo' };
    mockOtherSchoolDocs = [
      { id: 'sch_demo_001',  name: 'Demo School',  slug: 'demo' },
      { id: 'sch_other_001', name: 'Other Campus', slug: 'other', isActive: false }, // disabled by an operator
    ];
    mockEligibleUserDocs = [
      { id: 'usr_demo_001',  schoolId: 'sch_demo_001',  identityId: 'idt_demo_001', isActive: true },
      { id: 'usr_other_001', schoolId: 'sch_other_001', identityId: 'idt_demo_001', isActive: true }, // account itself is fine
    ];

    const app = buildApp();
    const res = await supertest(app)
      .post('/api/auth/login')
      .set('X-School-Slug', 'demo')
      .send({ email: 'admin@demo.school', password: 'Password123!' });

    expect(res.status).toBe(200);
    expect(res.body.availableSchools).toBeUndefined();
  });
});

/* ══════════════════════════════════════════════════════════════
   _availableSchools — LIVE multiSchoolEnabled gate

   The JWT orgId claim is minted only while the org is opted in, but a token
   issued before an operator switches multi-school OFF still carries orgId
   until expiry. The switcher must disappear for that stale session too,
   rather than render entries whose clicks 403 at switch-school.
   ══════════════════════════════════════════════════════════════ */
describe('_availableSchools live opt-in gate (stale-token defence)', () => {
  const payload = { orgId: 'org_demo', identityId: 'idt_demo_001', schoolId: 'sch_demo_001' };

  beforeEach(() => {
    mockOtherSchoolDocs = [
      { id: 'sch_demo_001',  name: 'Demo School',  slug: 'demo' },
      { id: 'sch_other_001', name: 'Other Campus', slug: 'other' },
    ];
    mockEligibleUserDocs = [
      { id: 'usr_demo_001',  schoolId: 'sch_demo_001',  identityId: 'idt_demo_001', isActive: true },
      { id: 'usr_other_001', schoolId: 'sch_other_001', identityId: 'idt_demo_001', isActive: true },
    ];
  });

  test('returns [] when the live org flag is false even though the payload carries orgId', async () => {
    mockOrgDoc = { multiSchoolEnabled: false };
    const out = await authRouter._availableSchools(payload);
    expect(out).toEqual([]);
  });

  test('returns [] when the org can no longer be loaded', async () => {
    mockOrgDoc = null;
    const out = await authRouter._availableSchools(payload);
    expect(out).toEqual([]);
  });

  test('lists the other school when the live org flag is true', async () => {
    mockOrgDoc = { multiSchoolEnabled: true };
    const out = await authRouter._availableSchools(payload);
    expect(out).toEqual([{ id: 'sch_other_001', name: 'Other Campus' }]);
  });

  test('an organizations read failure degrades to [] instead of throwing (login must not 500 after side effects)', async () => {
    mockOrgReadError = new Error('database unavailable');
    await expect(authRouter._availableSchools(payload)).resolves.toEqual([]);
  });
});
