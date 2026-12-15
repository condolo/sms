/* ============================================================
   POST /api/auth/force-change — a non-string newPassword must be
   a 400, not a server fault

   The route's length guard used to read `newPassword.length < 8`.
   A non-string newPassword (a number, an object) has
   `length === undefined`, so `undefined < 8` is false and the guard
   passed it through to bcrypt.hash, which rejects non-strings
   ("Illegal arguments") — the route catch turned that into a 500
   ("Password change failed"). That is a client-input 500, not a
   server fault, and 5xx alerting should never fire on it.

   These tests pin: non-string newPassword -> the same 400 as a short
   string, with no bcrypt.hash call and no password write. bcryptjs is
   mocked so "hash was never reached" is directly observable.
   ============================================================ */

jest.mock('bcryptjs', () => ({
  // Faithful to the real library: bcryptjs REJECTS a non-string data
  // argument ("Illegal arguments") instead of resolving, so the pre-fix
  // failure mode (hash reached, rejection → catch → 500) is what these
  // tests actually observe rather than a permissive mock's happy path.
  hash:    jest.fn(async (data) => {
    if (typeof data !== 'string') throw new Error(`Illegal arguments: ${typeof data}, number`);
    return '$2a$04$mockedmockforcetype';
  }),
  compare: jest.fn(async (data) => {
    if (typeof data !== 'string') throw new Error(`Illegal arguments: ${typeof data}, string`);
    return true;
  }),
}));

const bcrypt = require('bcryptjs');

jest.mock('../../middleware/tenant', () => ({
  tenantMiddleware: (req, _res, next) => { req.school = { id: 'sch_1', slug: 'demo', name: 'Demo', systemEmail: 'demo@demo.school' }; next(); },
  _mapSchoolDoc: jest.fn(),
  CURRENCY_SYMBOLS: {},
}));
jest.mock('../../utils/email', () => ({
  sendPasswordChanged: jest.fn().mockResolvedValue(true),
  sendLoginOTP:        jest.fn().mockResolvedValue(true),
  sendPasswordReset:   jest.fn().mockResolvedValue(true),
}));
jest.mock('../../services/sessionService', () => ({
  createSession: jest.fn().mockResolvedValue({ sessionId: 'sess_1', absoluteExpiry: new Date(Date.now() + 86_400_000).toISOString() }),
}));
jest.mock('../../services/securityService', () => ({
  checkAccountLock: jest.fn().mockResolvedValue(null),
  recordFail: jest.fn(), clearFail: jest.fn(),
}));
jest.mock('../../services/audit', () => ({ log: jest.fn() }));
jest.mock('../../utils/token-version', () => ({
  revokeUserTokens: jest.fn().mockResolvedValue(undefined),
  revokeIdentityTokens: jest.fn().mockResolvedValue(undefined),
  getIdentityTokenVersion: jest.fn().mockResolvedValue(0),
}));
jest.mock('../../utils/provision-identities', () => ({ provisionIdentityForUser: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../../utils/identity-cutover', () => ({ isIdentityCutoverEnabled: () => false }));
jest.mock('../../middleware/rbac', () => ({ _mergeUserOverrides: jest.fn() }));
jest.mock('../../utils/csrf', () => ({ issueCsrfCookie: jest.fn(), clearCsrfCookie: jest.fn() }));
jest.mock('../../utils/school-url', () => ({ schoolLoginUrl: jest.fn().mockResolvedValue('https://demo.msingi.io') }));

const ticket = require('../../utils/password-ticket');

/* Filter-aware model double — HONOURS the query filter, because a
   password write must only ever follow a live, matched ticket. */
let mockUserDoc = null;

function mockMatchesFilter(doc, filter) {
  if (!doc) return false;
  return Object.entries(filter || {}).every(([k, v]) => {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      if ('$gt' in v) return doc[k] > v.$gt;          // ISO strings compare lexicographically
      if ('$in' in v) return v.$in.includes(doc[k]);
      if ('$exists' in v) return v.$exists ? doc[k] !== undefined : doc[k] === undefined;
      return true;
    }
    return doc[k] === v;
  });
}
function mockChain(value) {
  const q = { select: () => q, sort: () => q, limit: () => q, lean: () => Promise.resolve(value), catch: (fn) => Promise.resolve(value).catch(fn) };
  return q;
}
const mockModel = (getDoc) => ({
  findOne: jest.fn((filter) => mockChain(mockMatchesFilter(getDoc(), filter) ? getDoc() : null)),
  updateOne: jest.fn(() => Promise.resolve({})),
  find: jest.fn(() => mockChain([])),
  countDocuments: jest.fn(() => Promise.resolve(0)),
});

jest.mock('../../utils/model', () => ({
  _model: jest.fn((c) => (c === 'schools'
    ? {
        findOne: jest.fn(() => {
          const doc = { id: 'sch_1', name: 'Demo', slug: 'demo', systemEmail: 'demo@demo.school' };
          const q = { select: () => q, lean: () => Promise.resolve(doc) };
          return q;
        }),
        updateOne: jest.fn(),
      }
    : mockModel(() => null))),
}));
/* One instance per collection, so a test can inspect what the route wrote. */
let mockUsersModel = null;

jest.mock('../../utils/tenant-model', () => ({
  tenantContext: () => ({ schoolId: 'sch_1' }),
  tenantModel: (c) => {
    if (c !== 'users') return mockModel(() => null);
    if (!mockUsersModel) mockUsersModel = mockModel(() => mockUserDoc);
    return mockUsersModel;
  },
}));

const express = require('express');
const supertest = require('supertest');
const authRouter = require('../../routes/auth');

const app = express();
app.use(express.json());
app.use('/api/auth', authRouter);

function forceChange(body) {
  return supertest(app).post('/api/auth/force-change').set('X-School-Slug', 'demo').send(body);
}

function userWithTicket(purpose = 'forceChange', ttlMs = 60_000) {
  const { token, set } = ticket.issueTicket(purpose, { ttlMs });
  return {
    token,
    doc: {
      _id: '507f1f77bcf86cd799439011', id: 'usr_1', schoolId: 'sch_1',
      name: 'Demo Admin', email: 'admin@demo.school', role: 'admin', primaryRole: 'admin',
      roles: ['admin'], isActive: true, ...set,
    },
  };
}

function passwordWrites() {
  const users = require('../../utils/tenant-model').tenantModel('users', { schoolId: 'sch_1' });
  return users.updateOne.mock.calls.filter(([, u]) => u && u.password);
}

/* And nothing else either — a ticket clear (passwordTicket.clearTicketSet)
   carries no `password` key, so the filter above alone would not see it. A
   rejected non-string password must leave the user document untouched. */
function anyUserWrite() {
  const users = require('../../utils/tenant-model').tenantModel('users', { schoolId: 'sch_1' });
  return users.updateOne.mock.calls;
}

beforeEach(() => { jest.clearAllMocks(); mockUserDoc = null; });

describe('POST /auth/force-change — a non-string newPassword is a 400, never a 500', () => {
  test('a NUMBER newPassword (12345678) is rejected by the length guard with the existing 400', async () => {
    const res = await forceChange({ newPassword: 12345678, ticket: 'x' });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Password must be at least 8 characters');

    // Rejected before the ticket lookup, before bcrypt, before any write.
    expect(bcrypt.hash).not.toHaveBeenCalled();
    expect(passwordWrites()).toHaveLength(0);
    expect(anyUserWrite()).toHaveLength(0); // no ticket clear either
  });

  test('a NUMBER newPassword with a LIVE ticket still answers 400 — this used to reach bcrypt.hash and 500', async () => {
    const { token, doc } = userWithTicket();
    mockUserDoc = doc;

    const res = await forceChange({ ticket: token, newPassword: 12345678 });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Password must be at least 8 characters');

    // The defect: `undefined < 8` passed, the ticket matched, and
    // bcrypt.hash(12345678, 12) rejected -> catch -> 500 'Password change failed'.
    expect(bcrypt.hash).not.toHaveBeenCalled();
    expect(passwordWrites()).toHaveLength(0);
    expect(anyUserWrite()).toHaveLength(0); // the ticket is still live, not cleared
  });

  test('an OBJECT newPassword is rejected the same way', async () => {
    const res = await forceChange({ newPassword: { password: 'longenough123' }, ticket: 'x' });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Password must be at least 8 characters');
    expect(bcrypt.hash).not.toHaveBeenCalled();
    expect(passwordWrites()).toHaveLength(0);
    expect(anyUserWrite()).toHaveLength(0);
  });

  test('a SHORT string newPassword still returns the existing 400 message', async () => {
    const res = await forceChange({ ticket: 'x', newPassword: 'short' });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Password must be at least 8 characters');
    expect(bcrypt.hash).not.toHaveBeenCalled();
    expect(passwordWrites()).toHaveLength(0);
    expect(anyUserWrite()).toHaveLength(0);
  });

  test('a VALID string newPassword still reaches bcrypt.hash and the normal success path (no over-blocking)', async () => {
    const { token, doc } = userWithTicket();
    mockUserDoc = doc;

    const res = await forceChange({ ticket: token, newPassword: 'BrandNewPass1!' });

    expect(res.status).toBe(200);
    expect(res.body.user).toBeDefined();

    expect(bcrypt.hash).toHaveBeenCalledTimes(1);
    expect(bcrypt.hash).toHaveBeenCalledWith('BrandNewPass1!', 12);

    const writes = passwordWrites();
    expect(writes).toHaveLength(1);
    expect(writes[0][1].password).toBe('$2a$04$mockedmockforcetype');
  });
});