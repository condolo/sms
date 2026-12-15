/* ============================================================
   POST /auth/reset-password — a non-string newPassword must be
   a 400, not a server fault

   The route's length guard used to read `newPassword.length < 8`.
   A non-string newPassword (a number, an object) has
   `length === undefined`, so `undefined < 8` is false and the guard
   passed it through to bcrypt.hash, which rejects non-strings
   ("Illegal arguments") — the route catch turned that into a 500
   ("Could not reset the password"). That is a client-input 500, not a
   server fault, and 5xx alerting should never fire on it.

   These tests pin: non-string newPassword -> the same 400 (same
   VALIDATION_ERROR envelope) as a short string, with no bcrypt.hash
   call and no password write. bcryptjs is mocked so "hash was never
   reached" is directly observable.

   Setup mirrors auth-reset-password-portal.test.js: the school is
   resolved by the real tenant middleware over the mocked models, and
   the reset limiter does not skip in tests, so every request comes
   from its own client IP.
   ============================================================ */

jest.mock('bcryptjs', () => ({
  // Faithful to the real library: bcryptjs REJECTS a non-string data
  // argument ("Illegal arguments") instead of resolving, so the pre-fix
  // failure mode (hash reached, rejection → catch → 500) is what these
  // tests actually observe rather than a permissive mock's happy path.
  hash:    jest.fn(async (data) => {
    if (typeof data !== 'string') throw new Error(`Illegal arguments: ${typeof data}, number`);
    return '$2a$04$mockedmockresettype';
  }),
  compare: jest.fn(async (data) => {
    if (typeof data !== 'string') throw new Error(`Illegal arguments: ${typeof data}, string`);
    return true;
  }),
}));

const bcrypt = require('bcryptjs');

jest.mock('../../utils/email', () => ({
  sendPasswordReset:   jest.fn().mockResolvedValue(true),
  sendPasswordChanged: jest.fn().mockResolvedValue(true),
}));
jest.mock('../../services/audit', () => ({ log: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../../utils/token-version', () => ({
  revokeUserTokens:     jest.fn().mockResolvedValue(undefined),
  revokeIdentityTokens: jest.fn().mockResolvedValue(undefined),
  getIdentityTokenVersion: jest.fn().mockResolvedValue(0),
}));
jest.mock('../../utils/provision-identities', () => ({ provisionIdentityForUser: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../../utils/identity-cutover', () => ({ isIdentityCutoverEnabled: () => false }));
jest.mock('../../middleware/rbac', () => ({ _mergeUserOverrides: jest.fn() }));
jest.mock('../../utils/csrf', () => ({ issueCsrfCookie: jest.fn(), clearCsrfCookie: jest.fn() }));
jest.mock('../../services/sessionService', () => ({
  createSession: jest.fn().mockResolvedValue({ sessionId: 'sess_1', absoluteExpiry: new Date(Date.now() + 86_400_000).toISOString() }),
  refreshSession: jest.fn(),
  terminateCurrentSession: jest.fn(),
}));
jest.mock('../../services/securityService', () => ({
  checkAccountLock: jest.fn().mockResolvedValue(null),
  recordFail: jest.fn(), clearFail: jest.fn(),
}));

let mockSchools = [];
let mockUsers = [];
let mockIdentities = [];
const mockWrites = [];

jest.mock('../../utils/model', () => {
  const matches = (doc, filter) => Object.entries(filter || {}).every(([k, v]) => {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      if ('$gt' in v) return doc[k] > v.$gt;          // ISO strings compare lexicographically
      if ('$in' in v) return v.$in.includes(doc[k]);
      if ('$ne' in v) return doc[k] !== v.$ne;
      return true;
    }
    return doc[k] === v;
  });
  const query = (value) => {
    const q = { select: () => q, sort: () => q, limit: () => q, lean: () => Promise.resolve(value) };
    return q;
  };
  const model = (docs, collection) => ({
    findOne: jest.fn((filter) => query(docs.find(d => matches(d, filter)) || null)),
    find:    jest.fn((filter) => query(docs.filter(d => matches(d, filter)))),
    updateOne: jest.fn((filter, update) => {
      mockWrites.push({ collection, filter, update });
      const doc = docs.find(d => matches(d, filter));
      if (doc) {
        if (update.$set) Object.assign(doc, update.$set);
        else Object.assign(doc, update);
      }
      return Promise.resolve({});
    }),
  });
  return {
    _model: jest.fn((collection) => {
      if (collection === 'schools')     return model(mockSchools, 'schools');
      if (collection === 'users')       return model(mockUsers, 'users');
      if (collection === 'identities')  return model(mockIdentities, 'identities');
      return model([], collection);
    }),
  };
});

const ticket = require('../../utils/password-ticket');
const express = require('express');
const supertest = require('supertest');
const authRouter = require('../../routes/auth');

function app() {
  const a = express();
  a.use(express.json());
  a.use('/api/auth', authRouter);
  return a;
}

/* Fixture parity with auth-reset-password-portal.test.js: the school carries
   its organizationId and the user its identityId, so the reset exercises the
   same dual-write branch a real tenant user takes. */
const SCHOOL = { id: 'sch_tis_a', slug: 'tis-primary', name: 'TIS Primary', organizationId: 'org_tis', systemEmail: 'primary@tis.test', isActive: true };
const IDENTITY = { id: 'idn_1', orgId: 'org_tis', email: 'parent@example.com', status: 'active', passwordHash: 'old-hash' };

function userWithResetTicket(opts = {}) {
  const { token, set } = ticket.issueTicket('reset', opts);
  return {
    token,
    doc: {
      _id: 'oid_parent_a', id: 'usr_parent_a', schoolId: 'sch_tis_a',
      identityId: 'idn_1', email: 'parent@example.com', name: 'Henry',
      role: 'parent', primaryRole: 'parent', isActive: true,
      ...set,
    },
  };
}

let clientSeq = 0;
function reset(body) {
  clientSeq += 1;
  return supertest(app())
    .post('/api/auth/reset-password')
    .set('X-School-Slug', 'tis-primary')
    .set('CF-Connecting-IP', `198.51.100.${clientSeq}`)
    .send(body);
}

function passwordWrites() {
  return mockWrites.filter(w => w.collection === 'users' && w.update && w.update.password);
}

beforeEach(() => {
  jest.clearAllMocks();
  mockWrites.length = 0;
  mockSchools = [SCHOOL];
  mockUsers = [];
  mockIdentities = [{ ...IDENTITY }];
});

describe('POST /auth/reset-password — a non-string newPassword is a 400, never a 500', () => {
  test('a NUMBER newPassword (12345678) is rejected by the length guard with the existing 400 envelope', async () => {
    const res = await reset({ ticket: 'x', newPassword: 12345678 });

    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(res.body.error.message).toBe('Password must be at least 8 characters');

    // Rejected before the ticket lookup, before bcrypt, before any write.
    expect(bcrypt.hash).not.toHaveBeenCalled();
    expect(passwordWrites()).toHaveLength(0);
  });

  test('a NUMBER newPassword with a LIVE ticket still answers 400 — this used to reach bcrypt.hash and 500', async () => {
    const { token, doc } = userWithResetTicket();
    mockUsers.push(doc);

    const res = await reset({ ticket: token, newPassword: 12345678 });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(res.body.error.message).toBe('Password must be at least 8 characters');

    // The defect: `undefined < 8` passed, the ticket matched, the user
    // was found, and bcrypt.hash(12345678, 12) rejected -> catch ->
    // 500 'Could not reset the password'.
    expect(bcrypt.hash).not.toHaveBeenCalled();
    expect(passwordWrites()).toHaveLength(0);
  });

  test('an OBJECT newPassword is rejected the same way', async () => {
    const res = await reset({ ticket: 'x', newPassword: { password: 'longenough123' } });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(res.body.error.message).toBe('Password must be at least 8 characters');
    expect(bcrypt.hash).not.toHaveBeenCalled();
    expect(passwordWrites()).toHaveLength(0);
  });

  test('a SHORT string newPassword still returns the existing 400 envelope', async () => {
    const { token, doc } = userWithResetTicket();
    mockUsers.push(doc);

    const res = await reset({ ticket: token, newPassword: 'short' });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(res.body.error.message).toBe('Password must be at least 8 characters');
    expect(bcrypt.hash).not.toHaveBeenCalled();
    expect(passwordWrites()).toHaveLength(0);
  });

  test('a VALID string newPassword still reaches bcrypt.hash and the normal success path (no over-blocking)', async () => {
    const { token, doc } = userWithResetTicket();
    mockUsers.push(doc);

    const res = await reset({ ticket: token, newPassword: 'BrandNewPass1!' });

    expect(res.status).toBe(200);
    expect(res.body.data.reset).toBe(true);

    expect(bcrypt.hash).toHaveBeenCalledTimes(1);
    expect(bcrypt.hash).toHaveBeenCalledWith('BrandNewPass1!', 12);

    const writes = passwordWrites();
    expect(writes).toHaveLength(1);
    expect(writes[0].update.password).toBe('$2a$04$mockedmockresettype');
  });
});