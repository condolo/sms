/* ============================================================
   Putting fee money right (v5.329.0): reversals, refunds, unmatched M-Pesa,
   opening balances, and who may see or do what. Real routes and real
   permission checks on an in-memory MongoDB. School B must never change.
   ============================================================ */
'use strict';

let mockUser;
jest.mock('../../middleware/auth', () => ({ ...jest.requireActual('../../middleware/auth'), authMiddleware: (req, _res, next) => { req.jwtUser = { ...mockUser }; next(); } }));
jest.mock('../../middleware/plan', () => ({ ...jest.requireActual('../../middleware/plan'), planGate: () => (_q, _s, n) => n() }));
jest.mock('../../middleware/module-gate', () => ({ ...jest.requireActual('../../middleware/module-gate'), moduleGate: () => (_q, _s, n) => n() }));
jest.mock('../../services/audit', () => ({ log: jest.fn(async () => {}) }));
jest.mock('../../utils/notify-students', () => ({ ...jest.requireActual('../../utils/notify-students'), notifyGuardiansForStudents: jest.fn(async () => {}) }));

const { MongoMemoryReplSet } = require('mongodb-memory-server');
const mongoose = require('mongoose');
const express = require('express');
const supertest = require('supertest');
const { invalidatePermCache } = require('../../middleware/rbac');
const AuditService = require('../../services/audit');

const S = 'sch_a', B = 'sch_b';
let mongo, api, otherBefore;
const col = c => mongoose.connection.db.collection(c);
const rows = (c, q = {}) => col(c).find({ schoolId: S, ...q }).toArray();
const inv = (id = 'i1') => col('invoices').findOne({ schoolId: S, id });
const as = (role, extra = {}) => { mockUser = { userId: `u_${role}`, schoolId: S, role, roles: [role], ...extra }; };
const post = (p, body) => api.post(`/api/finance${p}`).send(body);
const good = r => { if (r.status >= 300) throw new Error(`${r.status} ${JSON.stringify(r.body)}`); return r.body.data; };
const other = async () => JSON.stringify(await Promise.all(['invoices', 'payments', 'mpesa_transactions'].map(c => col(c).find({ schoolId: B }).toArray())));
const pay = async (amount, extra = {}) => good(await post('/payments', { invoiceId: 'i1', amount, method: 'cash', ...extra })).payment;
const reverse = (id, body) => post(`/payments/${id}/reverse`, body);
const mistake = id => reverse(id, { kind: 'mistake', reason: 'Wrong family' });
const refund = (id, amount, stillOwed, extra = {}) => reverse(id, { kind: 'refund', reason: 'Left the school', amount, stillOwed, method: 'cash', ...extra });
const collected = async () => good(await api.get('/api/finance/summary')).periodCollected;

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(mongo.getUri(), { dbName: 'corrections' });
  const app = express().use(express.json());
  app.use('/api/finance', require('../../routes/finance'));
  app.use('/api/finance', require('../../routes/finance-corrections'));
  app.use('/api/collections', require('../../routes/collections'));
  app.use('/api/mpesa', require('../../routes/mpesa'));
  api = supertest(app);
}, 180000);
afterAll(async () => { await mongoose.disconnect(); if (mongo) await mongo.stop(); });

beforeEach(async () => {
  as('admin');
  AuditService.log.mockClear();
  for (const { name } of await mongoose.connection.db.listCollections().toArray()) await col(name).deleteMany({});
  for (const s of [S, B]) {
    const k = s === S ? '' : 'b';
    await col('schools').insertOne({ id: s, name: s, plan: 'enterprise', currency: 'KES' });
    await col('invoices').insertMany([['i1', 1000], ['i2', 500]].map(([id, total], n) => ({ id: id + k, schoolId: s, invoiceNumber: `INV-${n + 1}`, studentId: `s${n + 1}`, studentName: `Child ${n + 1}`, lineItems: [{ description: 'Fees', quantity: 1, unitPrice: total }], subtotal: total, total, discountPct: 0, taxPct: 0, amountPaid: 0, balance: total, status: 'unpaid' })));
    await col('mpesa_transactions').insertMany([
      { id: 't1' + k, schoolId: s, type: 'c2b', status: 'completed', mpesaReceiptNumber: 'QWE1234567', amount: 1200, phone: '254700000001', accountRef: 'JOHN', createdAt: '2026-10-05T08:00:00.000Z' },
      { id: 't2' + k, schoolId: s, type: 'subscription', status: 'completed', mpesaReceiptNumber: 'SUB1234567', amount: 9000, createdAt: '2026-10-05T08:00:00.000Z' },
      { id: 't3' + k, schoolId: s, type: 'stk_push', status: 'pending', amount: 50, createdAt: '2026-10-05T08:00:00.000Z' },
    ]);
  }
  const all = ['read', 'create', 'update', 'delete'];
  const role = (roleKey, permissions) => ({ schoolId: S, roleKey, permissions });
  await col('role_permissions').insertMany([
    role('parent', { finance: ['read'], finance__invoices: ['read'], finance__payments: ['read'], students: ['read'] }),
    role('finance', { finance: all, finance__invoices: all, finance__create_invoice: all, finance__void_invoice: all, finance__payments: all, finance__record_payment: all, finance__fee_structure: all }),
    role('clerk', { finance: ['read', 'create'], finance__invoices: ['read'], finance__create_invoice: [], finance__void_invoice: [], finance__payments: ['read'], finance__record_payment: ['create'], finance__fee_structure: [] }),
    role('unsaved', { finance: all }),
    role('admin', { finance: all, finance__invoices: all, finance__create_invoice: all, finance__void_invoice: all, finance__payments: all, finance__record_payment: all, finance__fee_structure: all }),
  ]);
  invalidatePermCache(S);
  otherBefore = await other();
});
afterEach(async () => { expect(await other()).toBe(otherBefore); });

test('a mistake: the invoice owes it again, both entries stay, and the wrong day is put right', async () => {
  const p = await pay(1000, { paidAt: '2026-10-03', reference: 'slip 9' });
  const r = good(await mistake(p.id));
  expect(await inv()).toMatchObject({ amountPaid: 0, balance: 1000, status: 'unpaid' });
  expect(r.reversal).toMatchObject({ amount: -1000, reversesPaymentId: p.id, reason: 'Wrong family', recordedBy: 'u_admin', paidAt: '2026-10-03T12:00:00.000Z' });
  expect(r.reversal.receiptNumber).toMatch(/^REV-/);
  expect(await rows('payments')).toHaveLength(2);
  expect(good(await api.get('/api/finance/summary?dateFrom=2026-10-01&dateTo=2026-10-31')).periodCollected).toBe(0);
  expect((await mistake(p.id)).status).toBe(400);
  expect((await mistake(r.reversal.id)).status).toBe(400);
  expect(AuditService.log).toHaveBeenCalledWith(expect.objectContaining({ action: 'finance.payment_reversed', details: expect.objectContaining({ amount: 1000, reason: 'Wrong family' }) }));
  good(await post('/payments', { invoiceId: 'i1', amount: 1000, method: 'cash', seenBalance: 1000 })); // can be paid again
});

test('a refund put back on the invoice, in parts, never more than was paid', async () => {
  const p = await pay(1000);
  good(await refund(p.id, 300, true));
  expect(await inv()).toMatchObject({ amountPaid: 700, balance: 300, status: 'partial' });
  expect((await refund(p.id, 701, true)).status).toBe(400);
  expect((await mistake(p.id)).status).toBe(400); // part already went back
  good(await refund(p.id, 700, true));
  expect(await inv()).toMatchObject({ amountPaid: 0, balance: 1000, status: 'unpaid' });
  expect((await refund(p.id, 1, true)).status).toBe(400);
  expect(await collected()).toBe(0);
});

test('a deposit handed back leaves the invoice settled, and is dated when it was given back', async () => {
  const p = await pay(1000, { paidAt: '2026-01-10' });
  const { reversal } = good(await refund(p.id, 400, false, { paidAt: '2026-11-20' }));
  expect(await inv()).toMatchObject({ amountPaid: 1000, balance: 0, status: 'paid' });
  expect(reversal).toMatchObject({ amount: -400, relatedInvoiceId: 'i1', paidAt: '2026-11-20T12:00:00.000Z' });
  expect(reversal.invoiceId).toBeUndefined();
  expect(await collected()).toBe(600);
});

test('nothing is assumed: a refund must say if it is still owed, how it was paid and why', async () => {
  const p = await pay(1000);
  for (const bad of [{ kind: 'refund', reason: 'xyz', amount: 5, method: 'cash' }, { kind: 'refund', reason: 'xyz', amount: 5, stillOwed: true }, { kind: 'refund', amount: 5, stillOwed: true, method: 'cash' }, { kind: 'mistake', reason: ' ' }, { kind: 'refund', reason: 'xyz', amount: -5, stillOwed: true, method: 'cash' }, { kind: 'refund', reason: 'xyz', amount: 5, stillOwed: true, method: 'cash', paidAt: '2099-01-01' }, {}]) {
    expect((await reverse(p.id, bad)).status).toBe(422);
  }
  expect((await mistake('nope')).status).toBe(404);
  expect((await mistake('p_b')).status).toBe(404);
  expect(await rows('payments')).toHaveLength(1);
});

test('two people undoing the same payment at once: exactly one succeeds', async () => {
  for (const send of [mistake, id => refund(id, 200, false), id => refund(id, 200, true)]) {
    await col('payments').deleteMany({ schoolId: S });
    await col('invoices').updateOne({ schoolId: S, id: 'i1' }, { $set: { amountPaid: 0, balance: 1000, status: 'unpaid' } });
    const p = await pay(200);
    const r = await Promise.all([send(p.id), send(p.id), send(p.id)]);
    expect(r.filter(x => x.status === 201)).toHaveLength(1);
    expect((await rows('payments')).reduce((s, x) => s + x.amount, 0)).toBe(0);
  }
});

test('a voided invoice stays voided, and its payment can still be put right', async () => {
  const p = await pay(200);
  await col('invoices').updateOne({ schoolId: S, id: 'i1' }, { $set: { status: 'voided' } });
  good(await mistake(p.id));
  expect(await inv()).toMatchObject({ status: 'voided', amountPaid: 0 });
});

test('unmatched M-Pesa: listed, split over two invoices, and gone when all is placed', async () => {
  const list = async () => good(await api.get('/api/finance/mpesa-unmatched')).rows;
  expect((await list()).map(t => [t.id, t.left, t.accountRef])).toEqual([['t1', 1200, 'JOHN']]); // not the subscription, not the pending one
  expect((await post('/mpesa-unmatched/t1/match', { invoiceId: 'i1', amount: 1200 })).status).toBe(400); // more than it owes
  const first = good(await post('/mpesa-unmatched/t1/match', { invoiceId: 'i1', amount: 1000, seenBalance: 1000 }));
  expect(first).toMatchObject({ left: 200, invoiceBalance: 0 });
  expect(first.payment).toMatchObject({ mpesaCode: 'QWE1234567', method: 'mpesa', studentId: 's1', studentName: 'Child 1', paidAt: '2026-10-05T08:00:00.000Z' });
  expect(await inv()).toMatchObject({ status: 'paid', amountPaid: 1000 });
  good(await post('/mpesa-unmatched/t1/match', { invoiceId: 'i2', amount: 200 }));
  expect(await list()).toEqual([]);
  expect((await post('/mpesa-unmatched/t1/match', { invoiceId: 'i2', amount: 1 })).status).toBe(409);
  good(await mistake(first.payment.id)); // wrong child: the money is free to match again
  expect((await list())[0]).toMatchObject({ id: 't1', left: 1000 });
  expect((await post('/mpesa-unmatched/t2/match', { invoiceId: 'i2', amount: 1 })).status).toBe(404);
  expect((await post('/mpesa-unmatched/t1b/match', { invoiceId: 'i2', amount: 1 })).status).toBe(404);
  expect((await post('/mpesa-unmatched/t1/match', { invoiceId: 'i2b', amount: 1 })).status).toBe(404);
});

test('money already typed in by hand with its code is not offered twice; refunded money is not either', async () => {
  const p = await pay(1000, { method: 'mpesa', notes: 'mpesa code qwe1234567 from John' });
  expect(good(await api.get('/api/finance/mpesa-unmatched')).rows[0].left).toBe(200);
  await col('payments').deleteMany({ schoolId: S, id: p.id });
  await col('invoices').updateOne({ schoolId: S, id: 'i1' }, { $set: { amountPaid: 0, balance: 1000, status: 'unpaid' } });
  const m = good(await post('/mpesa-unmatched/t1/match', { invoiceId: 'i1', amount: 1000 }));
  good(await refund(m.payment.id, 1000, false));
  expect(good(await api.get('/api/finance/mpesa-unmatched')).rows[0].left).toBe(200);
});

test('two people matching the same M-Pesa payment at once: it is placed once', async () => {
  const r = await Promise.all([1, 2, 3].map(n => post('/mpesa-unmatched/t1/match', { invoiceId: n === 2 ? 'i2' : 'i1', amount: 500 })));
  expect(r.filter(x => x.status === 201)).toHaveLength(1);
  expect(await rows('payments')).toHaveLength(1);
});

test('setting aside needs a reason and can be undone', async () => {
  expect((await post('/mpesa-unmatched/t1/set-aside', {})).status).toBe(422);
  good(await post('/mpesa-unmatched/t1/set-aside', { reason: 'Sent to us by mistake' }));
  expect(good(await api.get('/api/finance/mpesa-unmatched')).rows).toEqual([]);
  expect(good(await api.get('/api/finance/mpesa-unmatched?setAside=1')).rows[0]).toMatchObject({ id: 't1', setAsideReason: 'Sent to us by mistake' });
  expect((await post('/mpesa-unmatched/t1/match', { invoiceId: 'i1', amount: 10 })).status).toBe(400);
  good(await post('/mpesa-unmatched/t1/bring-back', {}));
  expect(good(await api.get('/api/finance/mpesa-unmatched')).rows).toHaveLength(1);
});

test('an early-payment discount is earned by the day the M-Pesa money came in', async () => {
  await col('invoices').updateOne({ schoolId: S, id: 'i1' }, { $set: { earlyPaymentPct: 10, earlyPaymentDeadline: '2026-10-05' } });
  const m = good(await post('/mpesa-unmatched/t1/match', { invoiceId: 'i1', amount: 900 }));
  expect(await inv()).toMatchObject({ total: 900, balance: 0, status: 'paid', earlyPaymentApplied: true });
  expect(good(await mistake(m.payment.id)).discountStays).toBe(true); // said, not silently changed
});

test('opening balances are not this period\'s collection; the invoice still counts them', async () => {
  await col('payments').insertMany([
    { id: 'o1', schoolId: S, invoiceId: 'i1', amount: 700, method: 'other', reference: 'Opening balance import', paidAt: new Date().toISOString() }, // imported before v5.329.0
    { id: 'o2', schoolId: S, invoiceId: 'i1', amount: 50, method: 'other', openingBalance: true, paidAt: new Date().toISOString() },
  ]);
  await pay(100);
  const day = new Date().toISOString().slice(0, 10);
  expect(good(await api.get(`/api/finance/summary?dateFrom=2026-01-01&dateTo=${day}`)).periodCollected).toBe(100);
  expect(await inv()).toMatchObject({ amountPaid: 850, balance: 150 });
});

describe('who may do what', () => {
  const lists = ['/api/finance/invoices', '/api/finance/invoices/i1', '/api/finance/payments', '/api/finance/summary', '/api/finance/fee-structures', '/api/finance/mpesa-unmatched', '/api/collections/invoices', '/api/collections/payments', '/api/mpesa/transactions'];

  test('parents and students cannot open the school\'s finance lists, whatever is ticked for them', async () => {
    await col('role_permissions').insertOne({ schoolId: S, userId: 'u_parent', permissions: { finance: ['read'], finance__payments: ['read'] } });
    for (const role of ['parent', 'student', 'guardian']) {
      as(role);
      for (const url of lists) expect([role, url, (await api.get(url)).status]).toEqual([role, url, 403]);
    }
  });

  const staffLists = lists.filter(u => !u.includes('/collections/')); // that route is for Admin only

  test('a bursar who is also a parent keeps the bursar\'s rights', async () => {
    as('finance', { roles: ['finance', 'parent'] });
    for (const url of staffLists) expect([url, (await api.get(url)).status]).toEqual([url, 200]);
  });

  test('each tick is checked on its own row', async () => {
    as('clerk');
    expect((await api.get('/api/finance/invoices')).status).toBe(200);
    expect((await post('/payments', { invoiceId: 'i1', amount: 10, method: 'cash' })).status).toBe(201);
    expect((await post('/invoices', { studentId: 's1', lineItems: [{ description: 'x', unitPrice: 1 }] })).status).toBe(403);
    expect((await api.delete('/api/finance/invoices/i1')).status).toBe(403);
    expect((await api.get('/api/finance/fee-structures')).status).toBe(403);
    expect((await api.get('/api/collections/fee_structures')).status).toBe(403);
  });

  test('a role saved before the rows existed works as before', async () => {
    as('unsaved');
    for (const url of staffLists) expect([url, (await api.get(url)).status]).toEqual([url, 200]);
  });

  test('reversing is for Admin, or whoever has it ticked; a general Finance right is not enough', async () => {
    const p = await pay(100);
    as('finance');
    expect((await mistake(p.id)).status).toBe(403);
    await col('role_permissions').updateOne({ schoolId: S, roleKey: 'finance' }, { $set: { 'permissions.finance__reverse_payment': ['create'] } });
    invalidatePermCache(S);
    good(await mistake(p.id));
  });

  test('nobody edits or deletes money through the general data route', async () => {
    const p = await pay(100);
    for (const c of ['payments', 'invoices']) {
      expect((await api.delete(`/api/collections/${c}/${p.id}`)).status).toBe(403);
      expect((await api.put(`/api/collections/${c}/${p.id}`).send({ amount: 1 })).status).toBe(403);
      expect((await api.post(`/api/collections/${c}`).send({ amount: 1 })).status).toBe(403);
    }
    expect((await rows('payments'))[0].amount).toBe(100);
  });
});
