/* ============================================================
   POST /api/mpesa/c2b/confirmation — TransID idempotency,
   IP allowlist fail-closed, PUBLIC_URL startup warning

   Security audit 2026-12 (P0-4, P0-5, P0-6):

   P0-4 — Safaricom RETRIES a C2B confirmation (documented
   behaviour; the same reason the STK path claims its
   checkoutRequestId atomically). The handler created
   Transactions + Payments unconditionally on every delivery:
   a retry made a second Payments row, _reconcileInvoice
   re-summed all payments, amountPaid inflated, the invoice
   flipped to 'paid' wrongly, and the ledger double-counted.

   P0-5 — _assertSafaricomIP failed OPEN on NODE_ENV: unset,
   misspelled, or 'staging' accepted callbacks from ANY IP, so
   a fabricated stkCallback could mark an invoice paid with no
   money moving. Same bug class corsOrigin.js documents having
   fixed. Only an explicit non-production env may bypass now.

   P0-6 — PUBLIC_URL unset in production makes every CallbackURL
   and Google redirect_uri a relative path: Daraja accepts the
   payment, the callback never arrives, the invoice stays
   pending forever. Loud at startup, not at first payment.

   All DB calls are mocked — no MongoDB required.
   ============================================================ */
'use strict';

jest.mock('../../middleware/auth', () => ({
  authMiddleware: (req, _res, next) => {
    req.jwtUser = { userId: 'usr_test', schoolId: 'school_c2b', role: 'admin' };
    next();
  },
}));
jest.mock('../../middleware/rbac', () => ({ rbac: () => (_q, _s, n) => n(), hasExplicitSubGrant: async () => true }));
jest.mock('../../middleware/tenant', () => ({
  tenantMiddleware: (req, _res, next) => next(),
  _mapSchoolDoc: jest.fn(),
  CURRENCY_SYMBOLS: { KES: 'KSh' },
}));
jest.mock('../../services/audit', () => ({ log: jest.fn() }));
jest.mock('../../services/referralService', () => ({ recordConversion: jest.fn() }));

/* counters.js talks to REAL mongoose: its lazy Counter model is
   unconnected in tests, so findOneAndUpdate buffers ~10s before
   rejecting — enough to outlast any settle window. The receipt-number
   utility is not what these tests exercise; stub it so the handler's
   chain is pure microtasks. */
jest.mock('../../utils/counters', () => ({
  nextReceiptNumber: jest.fn(async () => 'RCP-2026-000001'),
}));

/* ── Fixtures ── */
const mockSchool  = { id: 'school_c2b', name: 'C2B School', mpesa: { shortCode: '999999' } };
const mockInvoice = { id: 'inv_c2b_1', schoolId: 'school_c2b', studentId: 'stu_c2b_1', invoiceNumber: 'INV-2001', total: 5000 };
const BODY = {
  TransID: 'RQ4123ABC', TransAmount: '5000', BusinessShortCode: '999999',
  BillRefNumber: 'INV-2001', MSISDN: '254712345678',
};

/* ── Mutable mock state ── */
let mockTxnStore = [];        // mpesa_transactions rows (the mini "DB")
let mockTxnCreate = jest.fn();
let mockPayments = [];        // payments rows
let mockPaymentCreate = jest.fn();
let mockReconcileUpdate = jest.fn();   // Invoices.findOneAndUpdate — one call per _reconcileInvoice

/* Dotted-path-aware filter matcher ('mpesa.shortCode' etc.), same
   semantics as the other route tests' mockMatches plus $ne/$in/$gte. */
const _get = (doc, k) => k.split('.').reduce((o, p) => (o == null ? o : o[p]), doc);
function mockMatches(doc, filter) {
  return Object.entries(filter || {}).every(([k, v]) => {
    const dv = _get(doc, k);
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      if ('$ne' in v) return dv !== v.$ne;
      if ('$in' in v) return v.$in.includes(dv);
      if ('$gte' in v) return dv >= v.$gte;
      return true;
    }
    if (Array.isArray(dv)) return dv.includes(v);
    return dv === v;
  });
}

jest.mock('../../utils/model', () => ({
  _model: jest.fn((collection) => {
    if (collection === 'schools') {
      return { findOne: (filter) => ({ lean: async () => (mockMatches(mockSchool, filter) ? mockSchool : null) }) };
    }
    return {};
  }),
}));

jest.mock('../../utils/tenant-model', () => ({
  tenantContext: (req) => ({ schoolId: req?.jwtUser?.schoolId ?? null }),
  tenantModel: jest.fn((collection) => {
    if (collection === 'mpesa_transactions') {
      return {
        findOne: (filter) => ({ lean: async () => mockTxnStore.find(d => mockMatches(d, filter)) || null }),
        create:  (doc) => mockTxnCreate(doc),
        findOneAndUpdate: (filter, update) => ({ lean: async () => {
          const doc = mockTxnStore.find(d => d._id === filter._id);
          if (!doc || !update?.$set?.paymentClaimed) return doc || null;
          const stale = doc.paymentClaimedAt && filter.$or?.[1]?.paymentClaimedAt?.$lt && doc.paymentClaimedAt < filter.$or[1].paymentClaimedAt.$lt;
          if (doc.paymentClaimed === true && !stale) return null;
          Object.assign(doc, update.$set);
          return doc;
        }}),
        updateOne: async (filter, update) => {
          const doc = mockTxnStore.find(d => d._id === filter._id);
          if (doc) Object.assign(doc, update.$set);
          return {};
        },
      };
    }
    if (collection === 'invoices') {
      return {
        findOne:   (filter) => ({ lean: async () => (mockMatches(mockInvoice, filter) ? mockInvoice : null) }),
        findOneAndUpdate: (...a) => ({ lean: () => mockReconcileUpdate(...a) }),
      };
    }
    if (collection === 'payments') {
      return {
        create: (doc) => mockPaymentCreate(doc),
        // F3 recovery checks this: it must reflect the payments store, not a constant null
      exists: (filter) => Promise.resolve(mockPayments.find(d => mockMatches(d, filter)) || null),
        find:   () => ({ lean: async () => mockPayments }),
      };
    }
    if (collection === 'students') {
      return { findOne: () => ({ select: () => ({ lean: async () => ({ firstName: 'Grace', lastName: 'Maina' }) }) }) };
    }
    return { findOne: () => ({ lean: async () => null }), find: () => ({ lean: async () => [] }) };
  }),
}));

const express   = require('express');
const supertest = require('supertest');

/* The route answers 200 'Accepted' BEFORE processing (Safaricom only
   needs the ack) — assertions must wait for the handler's chain to
   finish. Poll a predicate across event-loop rounds (each setImmediate
   yield also lets timers and I/O run) until the handler's terminal log
   line appears, with a deadline so a stuck chain fails the assertion
   instead of hanging the suite. */
const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
const sawLog = (re) => logSpy.mock.calls.some(c => re.test(String(c[0] ?? '')));
async function until(predicate, ms = 3000) {
  const deadline = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > deadline) return false;
    await new Promise(r => setImmediate(r));
  }
  return true;
}

function buildApp(ip) {
  const app = express();
  app.use(express.json());
  /* Express defines req.ip as a getter-only property — shadow it. */
  if (ip) app.use((req, _res, next) => { Object.defineProperty(req, 'ip', { value: ip, configurable: true, writable: true }); next(); });
  app.use('/api/mpesa', require('../../routes/mpesa'));
  return app;
}

const post = (app, body = BODY) => supertest(app).post('/api/mpesa/c2b/confirmation').send(body);

const SAFARICOM_IP = '196.201.214.200';
const STRANGER_IP  = '203.0.113.7';

let savedEnv;
beforeEach(() => {
  savedEnv = { NODE_ENV: process.env.NODE_ENV, SKIP: process.env.MPESA_SKIP_IP_CHECK, PUB: process.env.PUBLIC_URL };
  process.env.NODE_ENV = 'test';              // jest default; IP check bypassed unless a test says otherwise
  delete process.env.MPESA_SKIP_IP_CHECK;
  jest.clearAllMocks();
  logSpy.mockClear();
  errSpy.mockClear();
  mockTxnStore = [];
  mockTxnCreate = jest.fn(async (doc) => { mockTxnStore.push(doc); return doc; });
  mockPayments = [];
  mockPaymentCreate = jest.fn(async (doc) => { mockPayments.push(doc); return doc; });
  mockReconcileUpdate = jest.fn(async () => ({}));
});
afterEach(() => {
  process.env.NODE_ENV = savedEnv.NODE_ENV;
  if (savedEnv.SKIP !== undefined) process.env.MPESA_SKIP_IP_CHECK = savedEnv.SKIP; else delete process.env.MPESA_SKIP_IP_CHECK;
  if (savedEnv.PUB !== undefined) process.env.PUBLIC_URL = savedEnv.PUB;
});

describe('POST /api/mpesa/c2b/confirmation — TransID idempotency (P0-4)', () => {
  test('first delivery records the transaction, the payment, and reconciles once', async () => {
    const app = buildApp();
    const res = await post(app);
    await until(() => sawLog(/C2B reconciled/));   // wait for the full chain
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ResultCode: 0 });
    expect(mockTxnStore.length).toBe(1);
    expect(mockTxnStore[0]).toMatchObject({ mpesaReceiptNumber: 'RQ4123ABC', type: 'c2b', status: 'completed' });
    expect(mockPaymentCreate).toHaveBeenCalledTimes(1);
    expect(mockReconcileUpdate).toHaveBeenCalledTimes(1);
  });

  test('a retried delivery (same TransID) is skipped — no second row, no second payment, no re-reconcile', async () => {
    const app = buildApp();
    await post(app);
    await until(() => sawLog(/C2B reconciled/));
    const second = await post(app);      // Safaricom's retry
    await until(() => sawLog(/already processed/));   // the duplicate-skip branch
    expect(second.status).toBe(200);     // still 'Accepted' — the ack is not the processing
    expect(mockTxnStore.length).toBe(1);
    expect(mockPaymentCreate).toHaveBeenCalledTimes(1);
    expect(mockReconcileUpdate).toHaveBeenCalledTimes(1);
  });

  test('payment loss: transaction exists but the payment row never landed -> recover it', async () => {
    // F3: a delivery that inserted the transaction then died before the
    // Payments row must not be skipped forever - the retry recovers the
    // missing half instead of leaving a paid invoice unpaid.
    const app = buildApp();
    await post(app);
    await until(() => sawLog(/C2B reconciled/));
    mockPayments.length = 0;                    // simulate the lost payment row

    const second = await post(app);
    await until(() => sawLog(/recovering/));
    expect(second.status).toBe(200);
    expect(mockTxnStore.length).toBe(1);            // no second transaction
    expect(mockPaymentCreate).toHaveBeenCalledTimes(2); // first + recovery
    expect(mockReconcileUpdate).toHaveBeenCalledTimes(2);
  });

  test('a recovery that fails while another payment is handled lets go of its own claim (v5.324.0)', async () => {
    const app = buildApp();
    await post(app);
    await until(() => sawLog(/C2B reconciled/));
    mockPayments.length = 0;
    mockTxnStore[0]._id = 'txn_1'; // real rows always have one
    const working = mockPaymentCreate;
    let fail;
    mockPaymentCreate = jest.fn(() => new Promise((_r, reject) => { fail = () => reject(new Error('database busy')); }));
    await post(app);
    await until(() => !!fail);
    // Another payment arrives and finishes before the first one fails.
    mockPaymentCreate = working;
    logSpy.mockClear();
    await supertest(app).post('/api/mpesa/c2b/confirmation').send({ ...BODY, TransID: 'RQ4123XYZ' });
    await until(() => sawLog(/C2B reconciled/));
    fail();
    await until(() => errSpy.mock.calls.some(c => /processing error/.test(String(c[0]))));
    expect(mockTxnStore[0].paymentClaimed).toBe(false);
    await post(app);
    await until(() => mockPayments.length === 2);
    expect(mockPayments.map(p => p.mpesaCode).sort()).toEqual(['RQ4123ABC', 'RQ4123XYZ']);
  });

  test('two overlapping payment-loss recoveries create exactly one payment (PR59 review F1)', async () => {
    const app = buildApp();
    await post(app);
    await until(() => sawLog(/C2B reconciled/));
    mockPayments.length = 0; // first delivery: txn exists, payment row lost
    await Promise.all([post(app), post(app)]);
    await until(() => mockPayments.length === 1);
    for (let i = 0; i < 25; i++) await new Promise(r => setImmediate(r));
    expect(mockTxnStore.length).toBe(1);
    expect(mockPayments.length).toBe(1);
    expect(mockPaymentCreate).toHaveBeenCalledTimes(2); // first delivery + exactly one recovery
  });

  test('the insert race loser (E11000 from the unique index) skips without a payment', async () => {
    mockTxnCreate = jest.fn(async () => {
      const err = new Error('E11000 duplicate key error');
      err.code = 11000;
      throw err;
    });
    const app = buildApp();
    await post(app);
    await until(() => sawLog(/lost the insert race/));
    expect(mockPaymentCreate).not.toHaveBeenCalled();
    expect(mockReconcileUpdate).not.toHaveBeenCalled();
  });

  test('a delivery for an unknown invoice still records the raw transaction (no payment)', async () => {
    const app = buildApp();
    await post(app, { ...BODY, BillRefNumber: 'INV-UNKNOWN' });
    await until(() => sawLog(/no matching invoice/));
    expect(mockTxnStore.length).toBe(1);
    expect(mockPaymentCreate).not.toHaveBeenCalled();
    expect(mockReconcileUpdate).not.toHaveBeenCalled();
  });
});

describe('_assertSafaricomIP — fails closed (P0-5)', () => {
  test('NODE_ENV=staging (unexpected value) + unknown IP → 403, nothing processed', async () => {
    process.env.NODE_ENV = 'staging';
    const app = buildApp(STRANGER_IP);
    const res = await post(app);
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ ResultCode: 1 });
    expect(mockTxnStore.length).toBe(0);
  });

  test('NODE_ENV unset + unknown IP → 403 (the old code accepted ANY ip here)', async () => {
    delete process.env.NODE_ENV;
    const app = buildApp(STRANGER_IP);
    const res = await post(app);
    expect(res.status).toBe(403);
    expect(mockTxnStore.length).toBe(0);
  });

  test('NODE_ENV=staging + a published Safaricom IP → processed', async () => {
    process.env.NODE_ENV = 'staging';
    const app = buildApp(SAFARICOM_IP);
    await post(app);
    await until(() => sawLog(/C2B reconciled/));
    expect(mockTxnStore.length).toBe(1);
  });

  test('NODE_ENV=production + unknown IP → 403 (unchanged behaviour)', async () => {
    process.env.NODE_ENV = 'production';
    const app = buildApp(STRANGER_IP);
    const res = await post(app);
    expect(res.status).toBe(403);
  });

  test('MPESA_SKIP_IP_CHECK=true is the documented kill-switch — bypasses even production with an unknown IP', async () => {
    process.env.NODE_ENV = 'production';
    process.env.MPESA_SKIP_IP_CHECK = 'true';
    const app = buildApp(STRANGER_IP);
    await post(app);
    await until(() => sawLog(/C2B reconciled/));
    expect(mockTxnStore.length).toBe(1);
  });
});

describe('PUBLIC_URL startup warning (P0-6)', () => {
  const loadFresh = (env) => {
    const saved = { NODE_ENV: process.env.NODE_ENV, PUB: process.env.PUBLIC_URL };
    Object.assign(process.env, env.NODE_ENV !== undefined ? { NODE_ENV: env.NODE_ENV } : {});
    if (env.PUB !== undefined) process.env.PUBLIC_URL = env.PUB; else delete process.env.PUBLIC_URL;
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.resetModules();                 // fresh registry → mpesa.js re-evaluates, its module-level check runs
    require('../../routes/mpesa');
    // mockRestore() resets the mock — calls included — so take the log first.
    const calls = warn.mock.calls.slice();
    warn.mockRestore();
    process.env.NODE_ENV = saved.NODE_ENV;
    if (saved.PUB !== undefined) process.env.PUBLIC_URL = saved.PUB;
    return { calls };
  };

  const warnedAboutPublicUrl = (calls) => calls.some(c => /PUBLIC_URL/.test(String(c[0] ?? '')));

  test('production without PUBLIC_URL warns at require time', () => {
    const { calls } = loadFresh({ NODE_ENV: 'production' });
    expect(warnedAboutPublicUrl(calls)).toBe(true);
  });

  test('production with PUBLIC_URL set does not warn', () => {
    const { calls } = loadFresh({ NODE_ENV: 'production', PUB: 'https://msingi.io' });
    expect(warnedAboutPublicUrl(calls)).toBe(false);
  });

  test('non-production without PUBLIC_URL does not warn (callbackBaseUrl can carry it per school)', () => {
    const { calls } = loadFresh({ NODE_ENV: 'test' });
    expect(warnedAboutPublicUrl(calls)).toBe(false);
  });
});
