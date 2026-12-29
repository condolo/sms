/* ============================================================
   Two people on the same invoice (v5.324.0). Real routes, in-memory MongoDB.
   School B holds an invoice and payment with the same ids and must never change.
   ============================================================ */
'use strict';

let mockUser;
jest.mock('../../middleware/auth', () => ({ ...jest.requireActual('../../middleware/auth'), authMiddleware: (req, _res, next) => { req.jwtUser = { ...mockUser }; next(); } }));
jest.mock('../../middleware/rbac', () => ({ ...jest.requireActual('../../middleware/rbac'), rbac: () => (_q, _s, n) => n(), hasExplicitSubGrant: async () => true, hasPermission: async () => true, effectivePerms: async () => true }));
jest.mock('../../middleware/plan', () => ({ ...jest.requireActual('../../middleware/plan'), planGate: () => (_q, _s, n) => n() }));
jest.mock('../../middleware/module-gate', () => ({ ...jest.requireActual('../../middleware/module-gate'), moduleGate: () => (_q, _s, n) => n() }));
jest.mock('../../services/audit', () => ({ log: jest.fn(async () => {}) }));
jest.mock('../../utils/notify-students', () => ({ ...jest.requireActual('../../utils/notify-students'), notifyGuardiansForStudents: jest.fn(async () => {}) }));

const { MongoMemoryReplSet } = require('mongodb-memory-server');
const mongoose = require('mongoose');
const express = require('express');
const supertest = require('supertest');
const { settleInvoice } = require('../../utils/invoice-settle');
const { tenantModel } = require('../../utils/tenant-model');

const S = 'sch_a', B = 'sch_b';
let mongo, api, otherBefore;
const col = c => mongoose.connection.db.collection(c);
const inv = (schoolId = S) => col('invoices').findOne({ schoolId, invoiceNumber: 'INV-1' });
const pays = (schoolId = S) => col('payments').find({ schoolId }).toArray();
const other = async () => JSON.stringify([await inv(B), await pays(B)]);
const pay = (amount, extra = {}) => api.post('/api/finance/payments').send({ invoiceId: 'i1', amount, method: 'cash', ...extra });
const voidIt = body => api.delete('/api/finance/invoices/i1').send(body);
const changed = r => expect([r.status, r.body.error?.code]).toEqual([409, 'INVOICE_CHANGED']);
const good = r => { if (r.status >= 300) throw new Error(`${r.status} ${JSON.stringify(r.body)}`); return r.body.data; };
/** What the invoice says is paid must be what the payments add up to. */
const agrees = async () => {
  const i = await inv(), paid = (await pays()).reduce((s, p) => s + p.amount, 0);
  expect([i.amountPaid, i.balance]).toEqual([paid, i.total - paid]);
  return i;
};

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(mongo.getUri(), { dbName: 'twobursars' });
  const r = require('../../routes/finance');
  api = supertest(express().use(express.json()).use('/api/finance', (q, _s, n) => { q.jwtUser = { ...mockUser }; n(); }, r.router || r));
}, 180000);
afterAll(async () => { await mongoose.disconnect(); if (mongo) await mongo.stop(); });

beforeEach(async () => {
  mockUser = { userId: 'u1', schoolId: S, role: 'admin', roles: ['admin'] };
  for (const { name } of await mongoose.connection.db.listCollections().toArray()) await col(name).deleteMany({});
  for (const schoolId of [S, B]) {
    await col('schools').insertOne({ id: schoolId, name: schoolId, plan: 'enterprise', currency: 'KES' });
    // The `id` index is unique across schools, so B's copy shares only the number.
    await col('invoices').insertOne({ id: schoolId === S ? 'i1' : 'i1b', schoolId, invoiceNumber: 'INV-1', studentId: 's1', studentName: 'Ada', lineItems: [{ description: 'Fees', quantity: 1, unitPrice: 1000 }], subtotal: 1000, total: 1000, discountPct: 0, taxPct: 0, amountPaid: 0, balance: 1000, status: 'unpaid' });
    if (schoolId === B) await col('payments').insertOne({ id: 'p_b', schoolId, invoiceId: 'i1', amount: 77 });
  }
  otherBefore = await other();
});
afterEach(async () => { expect(await other()).toBe(otherBefore); });

test('the same part-payment entered by two people is recorded once; the second is told', async () => {
  good(await pay(400, { seenBalance: 1000 }));
  changed(await pay(400, { seenBalance: 1000 }));
  expect(await pays()).toHaveLength(1);
  good(await pay(400, { seenBalance: 600 })); // looked again: it really is a second payment
  expect(await agrees()).toMatchObject({ balance: 200, status: 'partial' });
  expect((await pays()).some(p => 'seenBalance' in p)).toBe(false);
});

test('entered at the same moment: exactly one is recorded, and the balance agrees', async () => {
  for (let i = 0; i < 5; i++) {
    const seen = (await inv()).balance;
    const r = await Promise.all([1, 2, 3].map(() => pay(100, { seenBalance: seen })));
    expect(r.map(x => x.status).sort()).toEqual([201, 409, 409]);
    expect((await agrees()).balance).toBe(seen - 100);
  }
});

test('voiding at the moment a payment is entered: one happens, and a voided invoice never comes back', async () => {
  const seen = new Set();
  for (let i = 0; i < 8; i++) {
    await col('payments').deleteMany({ schoolId: S });
    await col('invoices').updateOne({ schoolId: S, id: 'i1' }, { $set: { amountPaid: 0, balance: 1000, status: 'unpaid' } });
    const [p, v] = await Promise.all([pay(100, { seenBalance: 1000 }), voidIt({ seenPaid: 0 })]);
    const now = await inv();
    expect([p.status === 201, v.status === 200].filter(Boolean)).toHaveLength(1);
    expect(now.status).toBe(p.status === 201 ? 'partial' : 'voided');
    expect(await pays()).toHaveLength(p.status === 201 ? 1 : 0);
    seen.add(now.status);
  }
  expect(seen.size).toBeGreaterThan(0);
});

test('voiding from a list opened before a payment is refused; from an up-to-date one it works, once', async () => {
  good(await pay(100));
  changed(await voidIt({ seenPaid: 0 }));
  expect((await inv()).status).toBe('partial');
  good(await voidIt({ seenPaid: 100 }));
  expect((await voidIt({})).status).toBe(400);
});

test('the payment date chosen is the one saved; without one it is now', async () => {
  good(await pay(100, { paidAt: '2026-12-01' }));
  good(await pay(100));
  const at = (await pays()).map(p => p.paidAt);
  expect(at[0]).toBe('2026-12-01T12:00:00.000Z'); // a full time, so reports that start on this day count it
  expect(Math.abs(Date.now() - new Date(at[1]))).toBeLessThan(60000);
});

test('a date that is not real, or is still to come, is refused', async () => {
  const nextWeek = new Date(Date.now() + 7 * 864e5).toISOString().slice(0, 10);
  for (const paidAt of ['2026-02-30', 'yesterday', '', nextWeek, '2026-12-01Tnonsense']) expect((await pay(10, { paidAt })).status).toBe(422);
  expect(await pays()).toHaveLength(0);
});

test('the list of payments up to a day includes that whole day', async () => {
  good(await pay(10, { paidAt: '2026-12-01' }));
  const upTo = async d => good(await api.get(`/api/finance/payments?dateFrom=2026-12-01&dateTo=${d}`)).length;
  expect(await upTo('2026-12-01')).toBe(1);
});

test('the early-payment discount is saved with the payment, and not at all if the payment is refused', async () => {
  const early = { earlyPaymentPct: 10, earlyPaymentDeadline: '2026-12-31', earlyPaymentApplied: false };
  await col('invoices').updateOne({ schoolId: S, id: 'i1' }, { $set: early });
  expect((await pay(1000, { paidAt: '2026-12-01', seenBalance: 1000 })).status).toBe(400); // only 900 is due
  expect(await inv()).toMatchObject({ total: 1000, balance: 1000, discountPct: 0, earlyPaymentApplied: false });
  good(await pay(900, { paidAt: '2026-12-01', seenBalance: 1000 }));
  expect(await agrees()).toMatchObject({ total: 900, balance: 0, status: 'paid', discountPct: 10, earlyPaymentApplied: true });
});

test('an edit does not undo a payment made meanwhile, revive a voided invoice or issue a draft', async () => {
  const put = b => api.put('/api/finance/invoices/i1').send(b);
  const before = good(await put({ notes: 'one' }));
  good(await pay(100));
  changed(await put({ notes: 'two', _v: before._v }));
  expect(await agrees()).toMatchObject({ notes: 'one', status: 'partial' });
  good(await put({ notes: 'three' }));
  expect(await agrees()).toMatchObject({ notes: 'three', amountPaid: 100, status: 'partial' });
  await col('payments').deleteMany({ schoolId: S });
  await col('invoices').updateOne({ schoolId: S, id: 'i1' }, { $set: { status: 'draft', amountPaid: 0, balance: 1000 } });
  expect(good(await put({ notes: 'four' })).status).toBe('draft');
  good(await voidIt({}));
  expect((await put({ notes: 'five' })).status).toBe(400);
  expect((await inv()).status).toBe('voided');
});

test('a draft issued by two people at once is issued once', async () => {
  await col('invoices').updateOne({ schoolId: S, id: 'i1' }, { $set: { status: 'draft' } });
  const r = await Promise.all([1, 2].map(() => api.patch('/api/finance/invoices/i1/issue').send({})));
  expect(r.filter(x => x.status === 200)).toHaveLength(1);
});

test('the pay-by date: the second person is told it was already changed', async () => {
  await col('invoices').updateOne({ schoolId: S, id: 'i1' }, { $set: { earlyPaymentManual: true, earlyPaymentPct: 10, earlyPaymentDeadline: '2026-12-31' } });
  const set = (deadline, seenDeadline) => api.put('/api/finance/invoices/i1/early-payment').send({ deadline, seenDeadline });
  good(await set('2027-01-05', '2026-12-31'));
  changed(await set('2027-01-09', '2026-12-31'));
  expect((await inv()).earlyPaymentDeadline).toBe('2027-01-05');
  good(await pay(900, { paidAt: '2026-12-20' }));
  expect(good(await api.post('/api/finance/invoices/i1/early-payment/confirm').send({}))).toMatchObject({ total: 900, balance: 0, status: 'paid' });
});

test('M-Pesa money arriving while the desk records cash: both are counted', async () => {
  const ctx = { schoolId: S }, Invoices = tenantModel('invoices', ctx), Payments = tenantModel('payments', ctx);
  for (let i = 0; i < 5; i++) {
    const mpesa = async () => {
      await Payments.create({ id: `m${i}`, schoolId: S, invoiceId: 'i1', amount: 50, method: 'mpesa' });
      await settleInvoice(Invoices, Payments, { schoolId: S, invoiceId: 'i1', floorAtZero: true, reopenVoided: true });
    };
    await Promise.all([mpesa(), pay(50)]);
    await agrees();
  }
});

test('if the payment cannot be filed, the invoice is not touched at all', async () => {
  await col('payments').createIndex({ reference: 1 }, { name: 'tmp_ref', unique: true, sparse: true });
  good(await pay(100, { reference: 'X' }));
  const before = await inv();
  expect((await pay(100, { reference: 'X' })).status).toBe(500);
  expect(await inv()).toEqual(before);
  await col('payments').dropIndex('tmp_ref');
  expect((await agrees()).balance).toBe(900);
});
