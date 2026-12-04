/* ============================================================
   Sibling non-string input on the remaining auth doors — every one
   must be a 400, never a 500.

   Two live client-input 500s used to survive in these handlers because
   the guards only covered the PASSWORD field:

   • /login (`_handleLogin`) called `((identifier || userEmail) || '')
     .toLowerCase()` before any type check — `{"identifier": 5}`
     has no .toLowerCase, so a TypeError escaped into the catch and
     returned 500.
   • /org-login did the same to `rawEmail` and then to `orgSlug`
     inside `Org.findOne({ slug: orgSlug.toLowerCase() })`.
   • /change-password's own `typeof currentPassword !== 'string'`
     check was dead code (never reachable for a truthy value) and its
     message mapping was wrong for a non-string newPassword.

   These tests pin 400 (never 500), the correct 400 message for each
   shape, and that neither bcrypt nor any DB write ran. bcryptjs is
   mocked to REJECT non-strings exactly like the real library, so the
   pre-fix failure mode is faithful: without the guard the request
   would have reached a rejecting bcrypt call and returned a 500.

   All DB calls are mocked — no MongoDB required.
   ============================================================ */

const mockHashRejects = jest.fn(async (data) => {
  if (typeof data !== 'string') throw new Error(`Illegal arguments: ${typeof data}, number`);
  return '$2a$04$mockedmockauthpasswordtype';
});
const mockCompareRejects = jest.fn(async (data) => {
  if (typeof data !== 'string') throw new Error(`Illegal arguments: ${typeof data}, string`);
  return true;
});

jest.mock('bcryptjs', () => ({
  hash: mockHashRejects,
  compare: mockCompareRejects,
}));

const bcrypt = {
  hash: mockHashRejects,
  compare: mockCompareRejects,
};

jest.mock('../../middleware/tenant', () => ({
  tenantMiddleware: (req, _res, next) => {
    req.school = { id: 'sch_demo', slug: 'demo', name: 'Demo', systemEmail: 'demo@demo.school' };
    next();
  },
  _findSchool: jest.fn().mockResolvedValue(null),
  _rejectExpiredDemo: jest.fn((_res) => false),
  _mapSchoolDoc: jest.fn(),
  CURRENCY_SYMBOLS: {},
}));
jest.mock('../../utils/email', () => ({
  sendPasswordChanged: jest.fn().mockResolvedValue(undefined),
  sendLoginOTP:        jest.fn().mockResolvedValue(true),
  sendPasswordReset:   jest.fn().mockResolvedValue(true),
  sendTrialReminder:   jest.fn().mockResolvedValue(true),
}));
jest.mock('../../services/sessionService', () => ({
  createSession: jest.fn().mockResolvedValue({ sessionId: 'sess_1', absoluteExpiry: new Date(Date.now() + 86_400_000).toISOString() }),
}));
jest.mock('../../services/securityService', () => ({
  checkAccountLock: jest.fn().mockResolvedValue(null),
  recordFail: jest.fn().mockResolvedValue(undefined),
  clearFail:  jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../../services/audit', () => ({ log: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../../utils/token-version', () => ({
  revokeUserTokens:     jest.fn().mockResolvedValue(undefined),
  revokeIdentityTokens: jest.fn().mockResolvedValue(undefined),
  getIdentityTokenVersion: jest.fn().mockResolvedValue(0),
  getTokenVersion: jest.fn().mockResolvedValue(0),
}));
jest.mock('../../utils/provision-identities', () => ({ provisionIdentityForUser: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../../utils/identity-cutover', () => ({ isIdentityCutoverEnabled: () => false }));
jest.mock('../../middleware/rbac', () => ({ _mergeUserOverrides: jest.fn() }));
jest.mock('../../utils/csrf', () => ({
  issueCsrfCookie: jest.fn(),
  clearCsrfCookie: jest.fn(),
  csrfOk: () => true,
  PLATFORM_CSRF_COOKIE_NAME: 'platform_csrf',
}));
jest.mock('../../utils/school-url', () => ({ schoolLoginUrl: jest.fn().mockResolvedValue('https://demo.msingi.io') }));
jest.mock('../../services/passwordHash', () => ({
  comparePassword: jest.fn(async (data) => {
    if (typeof data !== 'string') throw new Error(`Illegal arguments: ${typeof data}, string`);
    return false; // no string password matches — the "wrong password" branch
  }),
  PasswordHashInfrastructureError: class PasswordHashInfrastructureError extends Error {},
}));

/* ── Model doubles ─────────────────────────────────────────────
   A live school + a real user exist behind every one of these, so a
   guard that lost its `typeof` would proceed past the lookup and reach
   bcrypt. The mock records every updateOne so "no write happened" is
   directly observable. */
let mockUserDoc = null;

jest.mock('../../utils/model', () => {
  const query = (value) => {
    const q = { select: () => q, sort: () => q, limit: () => q, lean: () => Promise.resolve(value) };
    return q;
  };
  return {
    _model: jest.fn((collection) => {
      if (collection === 'schools') {
        return {
          findOne: jest.fn(() => query({ id: 'sch_demo', slug: 'demo', name: 'Demo', systemEmail: 'demo@demo.school', status: 'active' })),
          updateOne: jest.fn(),
        };
      }
      if (collection === 'organizations') {
        return { findOne: jest.fn(() => query(null)), updateOne: jest.fn() };
      }
      if (collection === 'identities') {
        return { findOne: jest.fn(() => query(null)), updateOne: jest.fn() };
      }
      // Every other collection gets the full chain surface, so an unrelated
      // lookup (role_permissions.find, user_photos.findOne().select().lean(),
      // sessions.updateOne, sessions.findOne().lean()) cannot turn a genuinely
      // valid request into a mock artefact 500.
      const anyChain = { select: () => anyChain, sort: () => anyChain, limit: () => anyChain, lean: () => Promise.resolve(null) };
      return {
        findOne: jest.fn(() => anyChain),
        find: jest.fn(() => anyChain),
        findOneAndUpdate: jest.fn(() => anyChain),
        updateOne: jest.fn().mockResolvedValue({ modifiedCount: 1 }),
        countDocuments: jest.fn(() => Promise.resolve(0)),
      };
    }),
  };
});

const mockUsersUpdateOne = jest.fn().mockResolvedValue({});
const mockUsersFindOne = jest.fn(() => {
  const q = {
    select: () => q,
    sort: () => q,
    limit: () => q,
    lean: jest.fn().mockImplementation(() => Promise.resolve(mockUserDoc ? { ...mockUserDoc } : null)),
  };
  return q;
});

jest.mock('../../utils/tenant-model', () => ({
  tenantContext: () => ({ schoolId: 'sch_demo' }),
  tenantModel: jest.fn((collection) => {
    if (collection === 'users') return { findOne: mockUsersFindOne, updateOne: mockUsersUpdateOne };
    // find() must resolve an ARRAY (role_permissions merges iterate it);
    // findOne() must resolve null when nothing matches.
    const findChain = { select: () => findChain, sort: () => findChain, limit: () => findChain, lean: () => Promise.resolve([]) };
    const oneChain = { select: () => oneChain, lean: () => Promise.resolve(null) };
    return {
      findOne: jest.fn(() => oneChain),
      find: jest.fn(() => findChain),
      updateOne: jest.fn().mockResolvedValue({}),
    };
  }),
}));

const express    = require('express');
const supertest  = require('supertest');
const authRouter = require('../../routes/auth');

const app = express();
app.use(express.json());
app.use(require('cookie-parser')());
app.use('/api/auth', authRouter);

function makeUser(overrides = {}) {
  return {
    _id: '507f1f77bcf86cd799439011',
    id: 'usr_demo_001',
    email: 'admin@demo.school',
    password: '$2a$04$notarealhashnotarealhashnotarea',
    role: 'admin', primaryRole: 'admin', roles: ['admin'],
    isActive: true, schoolId: 'sch_demo',
    tokenVersion: 0, name: 'Demo Admin',
    ...overrides,
  };
}

/* The bcrypt mock's compare resolves true for STRING data, so a valid
   string pairing drives the normal failure/success path correctly. */
beforeEach(() => {
  jest.clearAllMocks();
  mockUserDoc = makeUser();
  delete process.env.IDENTITY_CUTOVER_ENABLED;
  mockUsersUpdateOne.mockResolvedValue({});
});

/* ══════════════════════════════════════════════════════════════
   POST /auth/login — non-string identifier / email
   ══════════════════════════════════════════════════════════════ */
describe('POST /auth/login — a non-string identifier or email is a 400, never a 500', () => {
  test('a NUMBER identifier with a valid string password is rejected with the existing 400', async () => {
    const res = await supertest(app)
      .post('/api/auth/login')
      .set('X-School-Slug', 'demo')
      .send({ identifier: 5, password: 'ValidPassword1!' });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Email or admission number and password required');

    // Rejected before any lookup, before bcrypt, before any write.
    expect(bcrypt.hash).not.toHaveBeenCalled();
    expect(bcrypt.compare).not.toHaveBeenCalled();
    expect(mockUsersUpdateOne).not.toHaveBeenCalled();
  });

  test('an OBJECT email with a valid string password is rejected with the same 400', async () => {
    const res = await supertest(app)
      .post('/api/auth/login')
      .set('X-School-Slug', 'demo')
      .send({ email: { email: 'admin@demo.school' }, password: 'ValidPassword1!' });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Email or admission number and password required');
    expect(bcrypt.hash).not.toHaveBeenCalled();
    expect(mockUsersUpdateOne).not.toHaveBeenCalled();
  });

  test('a NUMBER identifier over a LIVE user doc still answers 400 (no silent fallback to a real account)', async () => {
    mockUserDoc = makeUser({ username: '12345678' });

    const res = await supertest(app)
      .post('/api/auth/login')
      .set('X-School-Slug', 'demo')
      .send({ identifier: 12345678, password: 'ValidPassword1!' });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Email or admission number and password required');
    expect(bcrypt.hash).not.toHaveBeenCalled();
    expect(mockUsersUpdateOne).not.toHaveBeenCalled();
  });

  test('an empty-string identifier is still a 400 (not treated as a type error)', async () => {
    const res = await supertest(app)
      .post('/api/auth/login')
      .set('X-School-Slug', 'demo')
      .send({ identifier: '', password: 'ValidPassword1!' });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Email or admission number and password required');
  });

  test('a valid string identifier and a valid password still proceed past the guard (no over-blocking)', async () => {
    const res = await supertest(app)
      .post('/api/auth/login')
      .set('X-School-Slug', 'demo')
      .send({ identifier: 'admin@demo.school', password: 'ValidPassword1!' });

    // Guard cleared, lookup ran, and the real failure came from the mock's
    // hash mismatch — not a 400 from the type guard.
    expect(res.status).not.toBe(400);
    expect(res.status).toBe(401);
  });
});

/* ══════════════════════════════════════════════════════════════
   POST /auth/org-login — non-string orgSlug / email
   ══════════════════════════════════════════════════════════════ */
describe('POST /auth/org-login — a non-string email or orgSlug is a 400, never a 500', () => {
  test('a NUMBER email is rejected with the existing 400', async () => {
    const res = await supertest(app)
      .post('/api/auth/org-login')
      .send({ orgSlug: 'green-valley', email: 5, password: 'ValidPassword1!' });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('orgSlug, email, and password are required');

    expect(bcrypt.hash).not.toHaveBeenCalled();
    expect(bcrypt.compare).not.toHaveBeenCalled();
    expect(mockUsersUpdateOne).not.toHaveBeenCalled();
  });

  test('an OBJECT email is rejected with the same 400', async () => {
    const res = await supertest(app)
      .post('/api/auth/org-login')
      .send({ orgSlug: 'green-valley', email: { email: 'a@b.com' }, password: 'ValidPassword1!' });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('orgSlug, email, and password are required');
    expect(bcrypt.hash).not.toHaveBeenCalled();
    expect(mockUsersUpdateOne).not.toHaveBeenCalled();
  });

  test('a NUMBER orgSlug is rejected with the same 400 — .toLowerCase() used to throw here', async () => {
    const res = await supertest(app)
      .post('/api/auth/org-login')
      .send({ orgSlug: 5, email: 'admin@demo.school', password: 'ValidPassword1!' });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('orgSlug, email, and password are required');
    expect(bcrypt.hash).not.toHaveBeenCalled();
    expect(mockUsersUpdateOne).not.toHaveBeenCalled();
  });

  test('an OBJECT orgSlug is rejected with the same 400', async () => {
    const res = await supertest(app)
      .post('/api/auth/org-login')
      .send({ orgSlug: { slug: 'green-valley' }, email: 'admin@demo.school', password: 'ValidPassword1!' });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('orgSlug, email, and password are required');
    expect(mockUsersUpdateOne).not.toHaveBeenCalled();
  });

  test('valid strings still pass the guard (no over-blocking) — a missing org answers the same 404', async () => {
    const res = await supertest(app)
      .post('/api/auth/org-login')
      .send({ orgSlug: 'green-valley', email: 'admin@demo.school', password: 'ValidPassword1!' });

    expect(res.status).toBe(404);
    expect(res.body.error).toBe("Portal 'green-valley' not found");
  });
});

/* ══════════════════════════════════════════════════════════════
   POST /auth/change-password — non-string current/new password
   ══════════════════════════════════════════════════════════════ */
describe('POST /auth/change-password — a non-string password is a 400, never a 500', () => {
  const { sign } = require('../../utils/jwt');
  function authCookie(payload) {
    return `token=${sign(payload)}`;
  }
  function change(body) {
    return supertest(app)
      .post('/api/auth/change-password')
      .set('Cookie', authCookie({ userId: 'usr_demo_001', schoolId: 'sch_demo', tv: 0 }))
      .send(body);
  }

  test('a NUMBER currentPassword hits the FIRST guard: "Both passwords required"', async () => {
    const res = await change({ currentPassword: 5, newPassword: 'NewPassword123!' });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Both passwords required');

    // Rejected before the user lookup, before bcrypt, before any write.
    expect(bcrypt.hash).not.toHaveBeenCalled();
    expect(bcrypt.compare).not.toHaveBeenCalled();
    expect(mockUsersUpdateOne).not.toHaveBeenCalled();
  });

  test('an OBJECT currentPassword hits the first guard too', async () => {
    const res = await change({ currentPassword: { currentPassword: 'x' }, newPassword: 'NewPassword123!' });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Both passwords required');
    expect(bcrypt.hash).not.toHaveBeenCalled();
    expect(bcrypt.compare).not.toHaveBeenCalled();
    expect(mockUsersUpdateOne).not.toHaveBeenCalled();
  });

  test('a NUMBER newPassword with a valid currentPassword is mapped to the LENGTH message, not "Both passwords required"', async () => {
    const res = await change({ currentPassword: 'OldPassword123!', newPassword: 12345678 });

    expect(res.status).toBe(400);
    // Semantically correct mapping: a well-formed currentPassword and a
    // non-string newPassword is a newPassword problem, not "both".
    expect(res.body.error).toBe('New password must be at least 8 characters');

    expect(bcrypt.hash).not.toHaveBeenCalled();
    expect(bcrypt.compare).not.toHaveBeenCalled();
    expect(mockUsersUpdateOne).not.toHaveBeenCalled();
  });

  test('an OBJECT newPassword is mapped the same way', async () => {
    const res = await change({ currentPassword: 'OldPassword123!', newPassword: { password: 'longenough123' } });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('New password must be at least 8 characters');
    expect(bcrypt.hash).not.toHaveBeenCalled();
    expect(bcrypt.compare).not.toHaveBeenCalled();
    expect(mockUsersUpdateOne).not.toHaveBeenCalled();
  });

  test('a SHORT string newPassword still returns the existing length message', async () => {
    const res = await change({ currentPassword: 'OldPassword123!', newPassword: 'short' });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('New password must be at least 8 characters');
    expect(bcrypt.hash).not.toHaveBeenCalled();
    expect(mockUsersUpdateOne).not.toHaveBeenCalled();
  });

  test('a missing password is still the "Both passwords required" 400', async () => {
    const res = await change({ newPassword: 'NewPassword123!' });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Both passwords required');
    expect(bcrypt.hash).not.toHaveBeenCalled();
    expect(mockUsersUpdateOne).not.toHaveBeenCalled();
  });

  test('a VALID string pair still reaches the user lookup and the normal flow (no over-blocking)', async () => {
    const res = await change({ currentPassword: 'OldPassword123!', newPassword: 'NewPassword123!' });

    // findOne ran and the password compared; the hash mismatch comes from the
    // mock's bcrypt.hash output, so the 401 is the normal "current password
    // incorrect" — the type guard was cleared.
    expect(res.status).toBe(401);
    expect(res.body.error).toBe('Current password incorrect');
  });
});