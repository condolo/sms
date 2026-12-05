/* ============================================================
   Demo-expiry enforcement — the three gates that must agree, and
   the shared demo template that must never be locked out.

   THE DEFECTS THIS PINS
   ---------------------
   D1  middleware/auth.js answers 403 DEMO_EXPIRED / passes a request
       through based on `isDemoStateExpired` alone. That helper reads
       only `state.isDemo`, so the `known:false` tri-state — "we could
       not find out" — collapses back into "not a demo" and the gate
       FAILS OPEN: an EXPIRED demo tenant whose `schools` row cannot
       be read keeps full access to every authenticated route.

   D2  middleware/tenant.js's _rejectExpiredDemo re-implements the
       expiry comparison instead of calling `demo.isExpired` (which
       exists precisely for this and explicitly refuses the shared
       template). A `sch_demo` carrying an `expiresAt` in the past —
       restored from a bad backup, or written by an operator — is
       therefore refused 403 DEMO_EXPIRED at /login, /verify-otp,
       /otp/request, /otp/verify, /force-change, /forgot-password and
       /reset-password, bricking the shared demo school.

   D3  routes/auth.js mints tokens from _buildTokenPayload in two
       places without the school doc, so no `demo` claim is set, so
       middleware/auth.js's `if (payload.demo)` gate never runs at
       all: an expired demo tenant keeps full access after
       /force-change and /switch-school.

   D4  _buildTokenPayload silently produces an unmarked token when
       the school doc cannot be resolved — the same fail-open as D1,
       one layer down, at mint time.

   No MongoDB in this file: the model layer is faked with a small
   in-memory store. The REAL middleware/auth.js, the REAL
   middleware/tenant.js and the REAL routes/auth.js are exercised —
   not reimplementations of them.
   ============================================================ */
'use strict';

const express   = require('express');
const supertest = require('supertest');

const PAST   = new Date(Date.now() - 3 * 86400000).toISOString();
const FUTURE = new Date(Date.now() + 3 * 86400000).toISOString();

/* -- the fake model layer ------------------------------------
   `mockSchoolsRead` simulates a `schools` READ FAILURE (connection loss,
   timeout), which is the exact case the tri-state exists for. */
let mockSchoolsRead = 'ok';          // 'ok' | 'reject'

const mockStores = Object.create(null);

function mockMatches(doc, filter) {
  return Object.entries(filter).every(([k, v]) => {
    if (k === '$or') return v.some((sub) => mockMatches(doc, sub));
    if (v && typeof v === 'object') {
      if ('$ne' in v) return doc[k] !== v.$ne;
      if ('$in' in v) return v.$in.includes(doc[k]);
      if ('$gt' in v) return String(doc[k]) > String(v.$gt);
      if ('$lt' in v) return String(doc[k]) < String(v.$lt);
      return doc[k] === v;
    }
    return doc[k] === v;
  });
}

function mockChainFor(value) {
  const c = {
    select: () => c,
    sort:   () => c,
    limit:  () => c,
    lean:   () => value,
  };
  return c;
}

function mockModelFor(col) {
  const docs = () => (mockStores[col] = mockStores[col] || []);
  return {
    findOne: (filter = {}) => mockChainFor(
      col === 'schools' && mockSchoolsRead === 'reject'
        ? Promise.reject(new Error('schools read failed'))
        : Promise.resolve(docs().find((d) => mockMatches(d, filter)) || null)
    ),
    find: (filter = {}) => mockChainFor(Promise.resolve(docs().filter((d) => mockMatches(d, filter)))),
    updateOne: (filter = {}, update = {}) => {
      const d = docs().find((x) => mockMatches(x, filter));
      if (d) {
        if (update.$set) Object.assign(d, update.$set);
        else if (update.$inc) Object.entries(update.$inc).forEach(([k, v]) => { d[k] = (d[k] || 0) + v; });
        else Object.assign(d, update);
      }
      return Promise.resolve({ modifiedCount: d ? 1 : 0 });
    },
    create: (doc) => { const d = { ...doc }; docs().push(d); return Promise.resolve(d); },
  };
}

function mockSeed(col, docs) { mockStores[col] = docs.map((d) => ({ ...d })); }

/* -- module mocks ------------------------------------------- */
jest.mock('../utils/model',      () => ({ _model: jest.fn((col) => mockModelFor(col)) }));
jest.mock('../utils/tenant-model', () => ({
  tenantContext: (ctx) => ctx,
  tenantModel: jest.fn((col) => mockModelFor(col)),
}));
jest.mock('../utils/jwt',         () => ({ sign: jest.fn((p) => 'JWT::' + JSON.stringify(p)), verify: jest.fn() }));
jest.mock('bcryptjs',             () => ({ hash: jest.fn().mockResolvedValue('$2b$12$hashed'), compare: jest.fn().mockResolvedValue(false) }));
jest.mock('../utils/email',       () => ({ sendPasswordChanged: jest.fn(() => Promise.resolve()) }));
jest.mock('../services/sessionService', () => ({
  createSession: jest.fn().mockResolvedValue({
    sessionId: 'sess_test_0001',
    absoluteExpiry: new Date(Date.now() + 8 * 3600000).toISOString(),
  }),
  getImpersonationSession: jest.fn().mockResolvedValue({ status: 'active' }),
}));
jest.mock('../utils/token-version', () => ({
  revokeUserTokens: jest.fn(), revokeIdentityTokens: jest.fn(),
  getTokenVersion: jest.fn().mockResolvedValue(0),
  getIdentityTokenVersion: jest.fn().mockResolvedValue(0),
}));
jest.mock('../services/audit',   () => ({ log: jest.fn() }));
jest.mock('../utils/provision-identities', () => ({ provisionIdentityForUser: jest.fn() }));
jest.mock('../utils/identity-cutover',     () => ({ isIdentityCutoverEnabled: jest.fn().mockResolvedValue(false) }));
jest.mock('../config/moduleRegistry', () => ({ MODULE_REGISTRY: [] }));
jest.mock('express-rate-limit', () => () => (req, res, next) => next());

/* middleware/auth.js stays REAL for the D1 subject under test; only
   the route-mount behaviour is stubbed, the same split
   plat01-impersonation-e2e.test.js uses. */
let mockJwtUser = null;
jest.mock('../middleware/auth', () => {
  const actual = jest.requireActual('../middleware/auth');
  return {
    ...actual,
    authMiddleware: (req, _res, next) => { if (mockJwtUser) req.jwtUser = mockJwtUser; next(); },
  };
});

/* the REAL middleware under test in D1 — fetched through the actual
   module, not the stub above. */
const realAuth = jest.requireActual('../middleware/auth').authMiddleware;
const { _rejectExpiredDemo } = require('../middleware/tenant');
const demo           = require('../utils/demo');
const authRouter     = require('../routes/auth');
const { sign, verify } = require('../utils/jwt');
const { _model }      = require('../utils/model');
const passwordTicket  = require('../utils/password-ticket');

/* -- fixture schools --------------------------------------- */
const SCHOOLS = [
  /* the permanent shared TEMPLATE — slug demo, and someone has put
     isDemo + a past expiresAt on it (restored backup / operator write) */
  { id: 'sch_demo', slug: 'demo', name: 'Msingi Demo School', isActive: true, status: 'active',
    isDemo: true, expiresAt: PAST, adminEmail: 'admin@demo.msingi.io' },
  /* a live demo tenant */
  { id: 'sch_demo_live', slug: 'demo-acme-1a2b', name: 'Acme (Demo)', isActive: true, status: 'active',
    isDemo: true, expiresAt: FUTURE, organizationId: 'org_1', adminEmail: 'admin@acme.example' },
  /* an EXPIRED demo tenant */
  { id: 'sch_demo_dead', slug: 'demo-acme-9z9z', name: 'Acme (Demo, ended)', isActive: true, status: 'active',
    isDemo: true, expiresAt: PAST, adminEmail: 'admin@dead.example' },
  /* an ordinary school */
  { id: 'sch_tis', slug: 'tis', name: 'Trinitas', isActive: true, status: 'active',
    isDemo: false, organizationId: 'org_1', adminEmail: 'admin@tis.example' },
];

const USERS = [
  { id: 'usr_live',  schoolId: 'sch_demo_live', role: 'admin', roles: ['admin'], email: 'admin@acme.example',   isActive: true },
  { id: 'usr_dead',  schoolId: 'sch_demo_dead', role: 'admin', roles: ['admin'], email: 'admin@dead.example',    isActive: true },
  { id: 'usr_tmpl',  schoolId: 'sch_demo',      role: 'admin', roles: ['admin'], email: 'admin@demo.msingi.io',  isActive: true },
  { id: 'usr_tis',   schoolId: 'sch_tis',       role: 'admin', roles: ['admin'], email: 'admin@tis.example',      isActive: true },
  /* switch-school: one shared identity holding accounts at two schools */
  { id: 'usr_src',   schoolId: 'sch_tis',       identityId: 'idn_1', role: 'admin', roles: ['admin'], email: 'shared@example.com', isActive: true },
  { id: 'usr_tgt_live', schoolId: 'sch_demo_live', identityId: 'idn_1', role: 'admin', roles: ['admin'], email: 'shared@example.com', isActive: true },
  { id: 'usr_tgt_tis',  schoolId: 'sch_tis',       identityId: 'idn_1', role: 'admin', roles: ['admin'], email: 'shared@example.com', isActive: true },
];

function resetStores() {
  mockSeed('schools',      SCHOOLS);
  mockSeed('users',        USERS);
  mockSeed('organizations', [{ id: 'org_1', multiSchoolEnabled: true }]);
  mockStores.memberships  = [];
  mockStores.teachers     = [];
  mockStores.user_photos  = [];
  mockStores.identities   = [];
}

beforeEach(() => {
  resetStores();
  mockSchoolsRead = 'ok';
  mockJwtUser = null;
  jest.clearAllMocks();
  demo.invalidateDemoCache();
});

/* Source with comments removed — used only for the drift pins. */
function codeOnly(src) {
  const TICK = String.fromCharCode(96);
  let out = '';
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    const d = src[i + 1];
    if (c === '/' && d === '*') {
      i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i += 1;
      i += 2; out += ' '; continue;
    }
    if (c === '/' && d === '/') {
      while (i < src.length && src[i] !== '\n') i += 1;
      continue;
    }
    if (c === "'" || c === '"' || c === TICK) {
      const quote = c; const start = i; i += 1;
      while (i < src.length && src[i] !== quote) {
        if (src[i] === '\\') i += 1;
        i += 1;
      }
      i += 1; out += src.slice(start, i); continue;
    }
    out += c; i += 1;
  }
  return out;
}
const fs   = require('fs');
const path = require('path');
const AUTH_SRC   = codeOnly(fs.readFileSync(path.join(__dirname, '..', 'routes', 'auth.js'), 'utf8'));
const TENANT_SRC = codeOnly(fs.readFileSync(path.join(__dirname, '..', 'middleware', 'tenant.js'), 'utf8'));
const AUTHMW_SRC = codeOnly(fs.readFileSync(path.join(__dirname, '..', 'middleware', 'auth.js'), 'utf8'));

function mockReq(extra = {}) {
  return { method: 'GET', cookies: { token: 'T' }, headers: {}, ...extra };
}
function mockRes() {
  const res = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json   = jest.fn().mockReturnValue(res);
  return res;
}
/* the payload the (mocked) sign() was last handed */
function lastSignedPayload() {
  return sign.mock.calls[sign.mock.calls.length - 1][0];
}

/* ============================================================
   D1 — middleware/auth.js must FAIL CLOSED on an unverifiable
   demo state, and stay silent for ordinary schools
   ============================================================ */
describe('D1 — the demo-expiry gate fails CLOSED', () => {
  const DEMO_PAYLOAD = { userId: 'usr_live', schoolId: 'sch_demo_live', role: 'admin', roles: ['admin'], tv: 0, demo: true };

  test('a schools read REJECTION on a demo token REFUSES the request (503, not pass-through)', async () => {
    mockSchoolsRead = 'reject';        // the DB read inside getDemoState fails
    verify.mockReturnValue(DEMO_PAYLOAD);

    const req = mockReq(); const res = mockRes(); const next = jest.fn();
    await realAuth(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(503);
    const body = res.json.mock.calls[0][0];
    expect(body.success).toBe(false);
    expect(body.error.code).toBe('DEMO_STATE_UNAVAILABLE');
  });

  test('the 503 does NOT claim the demo ended (503 is retryable; "your demo ended" is a lie)', async () => {
    mockSchoolsRead = 'reject';
    verify.mockReturnValue(DEMO_PAYLOAD);
    const res = mockRes();
    await realAuth(mockReq(), res, jest.fn());

    const message = String(res.json.mock.calls[0][0].error.message).toLowerCase();
    expect(message).not.toContain('demo has ended');
    expect(message).not.toContain('your data is kept');
    expect(message).not.toContain('ended');
  });

  test('an EXPIRED demo still answers 403 DEMO_EXPIRED', async () => {
    verify.mockReturnValue({ ...DEMO_PAYLOAD, schoolId: 'sch_demo_dead' });
    const res = mockRes(); const next = jest.fn();
    await realAuth(mockReq(), res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json.mock.calls[0][0].error.code).toBe('DEMO_EXPIRED');
  });

  test('a LIVE demo passes through', async () => {
    verify.mockReturnValue(DEMO_PAYLOAD);
    const req = mockReq(); const res = mockRes(); const next = jest.fn();
    await realAuth(req, res, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(req.jwtUser).toEqual(DEMO_PAYLOAD);
  });

  test('an ordinary (non-demo) school is completely unaffected — no schools read at all', async () => {
    const ORDINARY = { userId: 'usr_tis', schoolId: 'sch_tis', role: 'admin', roles: ['admin'], tv: 0 };
    verify.mockReturnValue(ORDINARY);
    const req = mockReq(); const res = mockRes(); const next = jest.fn();
    await realAuth(req, res, next);

    expect(next).toHaveBeenCalledTimes(1);
    /* The whole point of the `demo` claim: ordinary traffic pays
       nothing. A schools read here would be a per-request cost. */
    expect(_model.mock.calls.filter((c) => c[0] === 'schools')).toEqual([]);
  });

  test('an ordinary school is unaffected even when the schools read is broken', async () => {
    mockSchoolsRead = 'reject';
    verify.mockReturnValue({ userId: 'usr_tis', schoolId: 'sch_tis', role: 'admin', roles: ['admin'], tv: 0 });
    const next = jest.fn();
    await realAuth(mockReq(), mockRes(), next);

    /* Non-demo traffic never consults the demo state, so a broken
       demo lookup cannot take an ordinary school down. */
    expect(next).toHaveBeenCalledTimes(1);
  });

  test('a demoUnverified token (the D4 marker) is gated exactly like a demo token', async () => {
    /* sch_demo_dead is an ENDED demo tenant: if the marker is honoured the
       gate runs and answers 403; if it is ignored the request sails through. */
    verify.mockReturnValue({ ...DEMO_PAYLOAD, schoolId: 'sch_demo_dead', demo: undefined, demoUnverified: true });
    const res = mockRes(); const next = jest.fn();
    await realAuth(mockReq(), res, next);
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json.mock.calls[0][0].error.code).toBe('DEMO_EXPIRED');
  });

  test('a demoUnverified token passes when the school resolves to a live demo', async () => {
    verify.mockReturnValue({ ...DEMO_PAYLOAD, demo: undefined, demoUnverified: true });
    const next = jest.fn();
    await realAuth(mockReq(), mockRes(), next);
    expect(next).toHaveBeenCalledTimes(1);
  });

  test('a demoUnverified token is refused when the state still cannot be read', async () => {
    verify.mockReturnValue({ ...DEMO_PAYLOAD, demo: undefined, demoUnverified: true });
    mockSchoolsRead = 'reject';
    const res = mockRes(); const next = jest.fn();
    await realAuth(mockReq(), res, next);
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(503);
    expect(res.json.mock.calls[0][0].error.code).toBe('DEMO_STATE_UNAVAILABLE');
  });

  test('the shared TEMPLATE carrying a past expiresAt is NOT refused by the token gate', async () => {
    /* Pinned against utils/demo.js: isDemoStateExpired must refuse the
       shared template (isExpired / isPurgeDue already do). Depends on
       that change landing, not on anything in middleware/. */
    verify.mockReturnValue({ ...DEMO_PAYLOAD, schoolId: 'sch_demo' });
    const req = mockReq(); const res = mockRes(); const next = jest.fn();
    await realAuth(req, res, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(res.status).not.toHaveBeenCalled();
  });
});

/* ============================================================
   D2 — _rejectExpiredDemo must delegate to the canonical helper,
   so the shared TEMPLATE is never refused
   ============================================================ */
describe('D2 — _rejectExpiredDemo asks demo.isExpired', () => {
  test('the shared TEMPLATE (slug demo, isDemo, past expiresAt) is NOT refused', () => {
    const template = { id: 'sch_demo', slug: 'demo', name: 'Msingi Demo School', isDemo: true,
      isActive: true, expiresAt: PAST };

    const res = mockRes();
    expect(_rejectExpiredDemo(res, template)).toBe(false);
    expect(res.status).not.toHaveBeenCalled();
    expect(res.json).not.toHaveBeenCalled();
  });

  test('an expired demo CLONE is still refused with 403 DEMO_EXPIRED', () => {
    const res = mockRes();
    expect(_rejectExpiredDemo(res, { id: 'sch_demo_dead', slug: 'demo-acme-9z9z', isDemo: true, expiresAt: PAST })).toBe(true);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json.mock.calls[0][0].error.code).toBe('DEMO_EXPIRED');
  });

  test('an ordinary school is never refused', () => {
    const res = mockRes();
    expect(_rejectExpiredDemo(res, { id: 'sch_tis', slug: 'tis', expiresAt: PAST })).toBe(false);
    expect(res.status).not.toHaveBeenCalled();
  });

  test('a live demo (future expiresAt) is never refused', () => {
    const res = mockRes();
    expect(_rejectExpiredDemo(res, { id: 'sch_demo_live', slug: 'demo-acme-1a2b', isDemo: true, expiresAt: FUTURE })).toBe(false);
    expect(res.status).not.toHaveBeenCalled();
  });

  test('drift pin — the decision is delegated to demo.isExpired, never re-implemented', () => {
    expect(TENANT_SRC).toMatch(/demo\.isExpired\(/);
    /* the re-implementation this replaces: an inline expiry comparison */
    expect(TENANT_SRC).not.toMatch(/doc\.expiresAt\)\s*<\s*new Date\(\)/);
  });
});

/* ============================================================
   D2 (end to end) — the real tenant middleware, on the real router
   ============================================================ */
describe('D2 end-to-end — the shared template can still sign in', () => {
  function buildApp() {
    const app = express();
    app.use(express.json());
    app.use('/api/auth', authRouter);
    return app;
  }

  test('POST /force-change on the TEMPLATE school is not 403 DEMO_EXPIRED', async () => {
    const { token, set } = passwordTicket.issueTicket('forceChange');
    Object.assign(mockStores.users.find((u) => u.id === 'usr_tmpl'), set);

    const res = await supertest(buildApp())
      .post('/api/auth/force-change')
      .set('X-School-Slug', 'demo')
      .send({ ticket: token, newPassword: 'NewStr0ngPass!' });

    expect(res.status).not.toBe(403);
    expect(res.status).toBe(200);
  });

  test('POST /force-change on an EXPIRED demo tenant still answers 403 DEMO_EXPIRED', async () => {
    const { token, set } = passwordTicket.issueTicket('forceChange');
    Object.assign(mockStores.users.find((u) => u.id === 'usr_dead'), set);

    const res = await supertest(buildApp())
      .post('/api/auth/force-change')
      .set('X-School-Slug', 'demo-acme-9z9z')
      .send({ ticket: token, newPassword: 'NewStr0ngPass!' });

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('DEMO_EXPIRED');
  });
});

/* ============================================================
   D3 — every token-mint path passes the school doc
   ============================================================ */
describe('D3 — /force-change and /switch-school mint the demo claim', () => {
  function buildApp() {
    const app = express();
    app.use(express.json());
    app.use('/api/auth', authRouter);
    return app;
  }

  async function forceChange(slug, userId) {
    const { token, set } = passwordTicket.issueTicket('forceChange');
    Object.assign(mockStores.users.find((u) => u.id === userId), set);
    return supertest(buildApp())
      .post('/api/auth/force-change')
      .set('X-School-Slug', slug)
      .send({ ticket: token, newPassword: 'NewStr0ngPass!' });
  }

  test('/force-change for a demo school mints demo:true and demoExpiresAt', async () => {
    const res = await forceChange('demo-acme-1a2b', 'usr_live');
    expect(res.status).toBe(200);

    const payload = lastSignedPayload();
    expect(payload.demo).toBe(true);
    expect(payload.demoExpiresAt).toBe(FUTURE);
    expect(payload.demoUnverified).toBeUndefined();
  });

  test('/switch-school into a demo school mints demo:true', async () => {
    mockJwtUser = { userId: 'usr_src', schoolId: 'sch_tis', role: 'admin', roles: ['admin'],
      email: 'shared@example.com', identityId: 'idn_1', tv: 0 };

    const res = await supertest(buildApp())
      .post('/api/auth/switch-school')
      .send({ schoolId: 'sch_demo_live' });

    expect(res.status).toBe(200);
    expect(typeof res.body.code).toBe('string');

    const payload = lastSignedPayload();
    expect(payload.schoolId).toBe('sch_demo_live');
    expect(payload.demo).toBe(true);
    expect(payload.demoUnverified).toBeUndefined();
  });

  test('/switch-school into an ordinary school mints no demo claim', async () => {
    mockJwtUser = { userId: 'usr_tgt_live', schoolId: 'sch_demo_live', role: 'admin', roles: ['admin'],
      email: 'shared@example.com', identityId: 'idn_1', tv: 0 };

    const res = await supertest(buildApp())
      .post('/api/auth/switch-school')
      .send({ schoolId: 'sch_tis' });

    expect(res.status).toBe(200);
    const payload = lastSignedPayload();
    expect(payload.demo).toBeUndefined();
    expect(payload.demoUnverified).toBeUndefined();
  });

  test('drift pin — EVERY _buildTokenPayload call site passes a resolved school doc', () => {
    /* Count the top-level commas of each CALL (not the definition,
       not router._buildTokenPayload, not comments — codeOnly). */
    const argCount = (src, startIdx) => {
      let depth = 0; let commas = 0;
      for (let i = startIdx; i < src.length; i += 1) {
        const c = src[i];
        if (c === '(') { depth += 1; continue; }
        if (c === ')') { depth -= 1; if (depth === 0) return commas; continue; }
        if (depth === 1 && c === ',') commas += 1;
      }
      return commas;
    };
    const calls = [];
    [...AUTH_SRC.matchAll(/_buildTokenPayload\(/g)].forEach((m) => {
      const before = AUTH_SRC.slice(Math.max(0, m.index - 20), m.index);
      if (/function\s+$/.test(before)) return;           // the definition
      if (/\.\s*$/.test(before)) return;               // router._buildTokenPayload
      calls.push({ line: AUTH_SRC.slice(0, m.index).split('\n').length, args: argCount(AUTH_SRC, m.index) });
    });

    expect(calls.length).toBeGreaterThanOrEqual(8);
    calls.forEach((c) => expect(c.args).toBeGreaterThanOrEqual(2));
  });

  test('drift pin — auth.js still names the canonical predicate, with no inline demo rule', () => {
    expect(AUTH_SRC).toMatch(/demo\.isDemoSchoolDoc\(/);
    expect(AUTH_SRC).not.toMatch(/slug\s*===\s*'demo'/);
    expect(AUTH_SRC).not.toMatch(/!!\s*\w+\.isDemo/);
    /* no line of auth.js may make a demo decision without the shared predicate */
    AUTH_SRC.split(/\r?\n/)
      .filter((l) => /isDemo/.test(l))
      .filter((l) => /isDemoSchoolDoc|isDemo\s*=|isDemo\s*\)/.test(l))
      .forEach((l) => expect(l).toMatch(/demo\.isDemoSchoolDoc/));
  });
});

/* ============================================================
   D4 — an unresolvable school doc must not mint an unmarked token
   ============================================================ */
describe('D4 — _buildTokenPayload never mints a silently un-gated token', () => {
  test('no school doc + schools read FAILS -> demoUnverified marker (fail-closed)', async () => {
    mockSchoolsRead = 'reject';
    const payload = await authRouter._buildTokenPayload(
      { id: 'u_x', email: 'x@example.com', role: 'teacher' }, 'sch_unread');

    expect(payload.demoUnverified).toBe(true);
    expect(payload.demo).toBeUndefined();
  });

  test('no school doc + school NOT FOUND -> demoUnverified marker', async () => {
    const payload = await authRouter._buildTokenPayload(
      { id: 'u_x', email: 'x@example.com', role: 'teacher' }, 'sch_does_not_exist');

    expect(payload.demoUnverified).toBe(true);
  });

  test('no school doc + school resolves to a DEMO -> the demo claim is minted (no marker needed)', async () => {
    const payload = await authRouter._buildTokenPayload(
      { id: 'u_y', email: 'y@example.com', role: 'teacher' }, 'sch_demo_dead');

    expect(payload.demo).toBe(true);
    expect(payload.demoExpiresAt).toBe(PAST);
    expect(payload.demoUnverified).toBeUndefined();
  });

  test('no school doc + school resolves to an ORDINARY school -> no demo claim, no marker', async () => {
    const payload = await authRouter._buildTokenPayload(
      { id: 'u_z', email: 'z@example.com', role: 'teacher' }, 'sch_tis');

    /* Ordinary traffic costs no extra query and carries no marker. */
    expect(payload.demo).toBeUndefined();
    expect(payload.demoUnverified).toBeUndefined();
  });

  test('a school doc passed by the caller is authoritative — no marker even if another read would fail', async () => {
    mockSchoolsRead = 'reject';        // the internal fallback read cannot succeed
    const payload = await authRouter._buildTokenPayload(
      { id: 'u_w', email: 'w@example.com', role: 'teacher' }, 'sch_demo_live',
      { id: 'sch_demo_live', slug: 'demo-acme-1a2b', isDemo: true, expiresAt: FUTURE, organizationId: 'org_1' });

    expect(payload.demo).toBe(true);
    expect(payload.demoUnverified).toBeUndefined();
  });
});