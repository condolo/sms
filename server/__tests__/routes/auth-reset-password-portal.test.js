/* ============================================================
   POST /auth/reset-password — the link, the portal, and the ticket

   A reset link is built from the school's sign-in host. For a school in an
   organisation that host is the ORGANISATION portal (e.g. tis.msingi.io),
   but the browser then sends X-School-Slug: tis — the organisation's slug,
   which tenantMiddleware cannot resolve as a school. The link already
   carries school=<school-slug>; this file pins that the request must use it,
   and that the ticket (not a missing filter) is always the authorization.

   All DB calls are mocked — no MongoDB required.
   ============================================================ */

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

const SCHOOL_A = { id: 'sch_tis_a', slug: 'tis-primary',   name: 'TIS Primary',   organizationId: 'org_tis', systemEmail: 'primary@tis.test',   isActive: true };
const SCHOOL_B = { id: 'sch_tis_b', slug: 'tis-secondary', name: 'TIS Secondary', organizationId: 'org_tis', systemEmail: 'secondary@tis.test', isActive: true };
const SCHOOL_CLOSED = { id: 'sch_tis_closed', slug: 'tis-closed', name: 'TIS Closed', organizationId: 'org_tis', systemEmail: 'closed@tis.test', isActive: false };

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

/* The reset limiter is 10 requests / 15 min per client IP and does not skip
   in tests (unlike the other auth limiters), so every request here comes
   from its own client - these tests are about the link, not the rate limit.
   The per-client key is the CF-Connecting-IP header, so the suite opts into
   CLOUDFLARE_PROXYING=true (clientIp() then keys on that header); in the
   default req.ip-first topology every supertest request would share one
   127.0.0.1 bucket and the limiter would trip mid-suite. */
let prevCfProxying;
beforeAll(() => {
  prevCfProxying = process.env.CLOUDFLARE_PROXYING;
  process.env.CLOUDFLARE_PROXYING = 'true';
});
afterAll(() => {
  if (prevCfProxying === undefined) delete process.env.CLOUDFLARE_PROXYING;
  else process.env.CLOUDFLARE_PROXYING = prevCfProxying;
});
let clientSeq = 0;
function reset(body, slug, query = '') {
  clientSeq += 1;
  return supertest(app())
    .post(`/api/auth/reset-password${query}`)
    .set('X-School-Slug', slug)
    .set('CF-Connecting-IP', `198.51.100.${clientSeq}`)
    .send(body);
}

beforeEach(() => {
  jest.clearAllMocks();
  mockWrites.length = 0;
  mockSchools = [SCHOOL_A, SCHOOL_B, SCHOOL_CLOSED];
  mockUsers = [];
  mockIdentities = [{ id: 'idn_1', orgId: 'org_tis', email: 'parent@example.com', status: 'active', passwordHash: 'old-hash' }];
});

describe('POST /auth/reset-password from a reset link', () => {
  test('the school named by the link wins over the organisation subdomain', async () => {
    const { token, doc } = userWithResetTicket();
    mockUsers.push(doc);

    // A browser on tis.msingi.io automatically sends the ORGANISATION slug.
    // The link's &school=tis-primary is the only thing that identifies the
    // school whose user actually holds this ticket.
    const res = await reset({ ticket: token, newPassword: 'BrandNewPass1!', school: 'tis-primary' }, 'tis');

    expect(res.status).toBe(200);
    expect(res.body.data.reset).toBe(true);

    const userWrite = mockWrites.find(w => w.collection === 'users' && w.update.password);
    expect(userWrite).toBeDefined();
    expect(userWrite.filter.id).toBe('usr_parent_a');
    expect(userWrite.update.pwdTicketHash).toBeNull();
    expect(userWrite.update.pwdTicketPurpose).toBeNull();
    expect(userWrite.update.pwdTicketExpiresAt).toBeNull();
  });

  test('the organisation slug alone is not a school and cannot spend the ticket', async () => {
    const { token, doc } = userWithResetTicket();
    mockUsers.push(doc);

    const res = await reset({ ticket: token, newPassword: 'BrandNewPass1!' }, 'tis');

    expect(res.status).toBe(404);
    expect(mockWrites.some(w => w.collection === 'users' && w.update.password)).toBe(false);
  });

  test('an unknown school named by the link is an invalid link, not an organisation 404', async () => {
    const { token, doc } = userWithResetTicket();
    mockUsers.push(doc);

    const res = await reset({ ticket: token, newPassword: 'BrandNewPass1!', school: 'no-such-school' }, 'tis');

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('RESET_LINK_INVALID');
    expect(mockWrites.some(w => w.collection === 'users' && w.update.password)).toBe(false);
  });

  test('a malformed school value is rejected instead of falling back to the header', async () => {
    const { token, doc } = userWithResetTicket();
    mockUsers.push(doc);

    const res = await reset({ ticket: token, newPassword: 'BrandNewPass1!', school: ['tis-primary'] }, 'tis');

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('RESET_LINK_INVALID');
    expect(mockWrites.some(w => w.collection === 'users' && w.update.password)).toBe(false);
  });

  test('an inactive school is an invalid link, same as an unknown one', async () => {
    const { token, doc } = userWithResetTicket();
    mockUsers.push(doc);

    const res = await reset({ ticket: token, newPassword: 'BrandNewPass1!', school: 'tis-closed' }, 'tis');

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('RESET_LINK_INVALID');
    expect(mockWrites.length).toBe(0);
  });

  test('the link slug is normalised before lookup', async () => {
    const { token, doc } = userWithResetTicket();
    mockUsers.push(doc);

    const res = await reset({ ticket: token, newPassword: 'BrandNewPass1!', school: '  TIS-Primary  ' }, 'tis');

    expect(res.status).toBe(200);
    expect(res.body.data.reset).toBe(true);
  });

  test('school: null is a malformed link, not an absent one', async () => {
    const { token, doc } = userWithResetTicket();
    mockUsers.push(doc);

    const res = await reset({ ticket: token, newPassword: 'BrandNewPass1!', school: null }, 'tis');

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('RESET_LINK_INVALID');
    expect(mockWrites.some(w => w.collection === 'users' && w.update.password)).toBe(false);
  });

  test('a ticket minted for one school cannot be spent at another', async () => {
    const { token, doc } = userWithResetTicket();
    mockUsers.push(doc);

    const res = await reset({ ticket: token, newPassword: 'BrandNewPass1!', school: 'tis-secondary' }, 'tis');

    expect(res.status).toBe(401);
    expect(mockWrites.some(w => w.collection === 'users' && w.update.password)).toBe(false);
  });

  test('the school may travel in the query string instead of the body', async () => {
    const { token, doc } = userWithResetTicket();
    mockUsers.push(doc);

    const res = await reset(
      { ticket: token, newPassword: 'BrandNewPass1!' },
      'tis',
      '?school=tis-primary',
    );

    expect(res.status).toBe(200);
    expect(res.body.data.reset).toBe(true);
  });

  test('a non-string ticket is rejected instead of matching the first user in the school', async () => {
    const { doc } = userWithResetTicket();
    mockUsers.push(doc);

    const res = await reset({ ticket: 123, newPassword: 'BrandNewPass1!', school: 'tis-primary' }, 'tis-primary');

    expect(res.status).toBe(401);
    expect(mockWrites.some(w => w.collection === 'users' && w.update.password)).toBe(false);
  });

  test('an expired ticket is rejected without touching the account', async () => {
    const { token, doc } = userWithResetTicket({ ttlMs: -1_000 });
    mockUsers.push(doc);

    const res = await reset({ ticket: token, newPassword: 'BrandNewPass1!', school: 'tis-primary' }, 'tis-primary');

    expect(res.status).toBe(401);
    expect(mockWrites.some(w => w.collection === 'users' && w.update.password)).toBe(false);
  });
});
