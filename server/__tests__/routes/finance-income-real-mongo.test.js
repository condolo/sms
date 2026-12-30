/* ============================================================
   Income and Accounts (v5.329.0): real routes, real permission checks and
   real indexes on an in-memory MongoDB. School B has the same names and
   numbers, and must never be seen or changed.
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
const { INDEXES } = require('../../utils/indexes');

const S = 'sch_a', B = 'sch_b';
const NEW = ['finance_config', 'finance_items', 'finance_customers', 'finance_accounts', 'finance_transfers', 'income_invoices', 'income_receipts'];
let mongo, api, otherBefore;
const col = c => mongoose.connection.db.collection(c);
const as = (role, extra = {}) => { mockUser = { userId: `u_${role}`, schoolId: S, role, roles: [role], ...extra }; };
const send = (m, p, body) => api[m](`/api/finance${p}`).send(body);
const post = (p, body = {}) => send('post', p, body);
const put = (p, body) => send('put', p, body);
const good = r => { if (r.status >= 300) throw new Error(`${r.status} ${JSON.stringify(r.body)}`); return r.body.data; };
const get = async p => good(await api.get(`/api/finance${p}`));
const other = async () => JSON.stringify(await Promise.all([...NEW, 'payments', 'invoices', 'schools', 'mpesa_transactions'].map(c => col(c).find(c === 'schools' ? { id: B } : { schoolId: B }).sort({ _id: 1 }).toArray())));

const customer = async (extra = {}) => good(await post('/income/customers', { name: 'Kampala Club', ...extra }));
const line = (unitPrice, quantity = 1) => ({ description: 'Hall hire', quantity, unitPrice });
const bill = async (customerId, extra = {}) => good(await post('/income/invoices', { customerId, title: 'Hall hire', invoiceDate: '2026-10-01', lineItems: [line(1000)], issue: true, ...extra }));
const receive = (id, amount, seenBalance, extra = {}) => post(`/income/invoices/${id}/payments`, { amount, seenBalance, method: 'cash', ...extra });
const otherIncome = (amount, extra = {}) => post('/income/other', { amount, method: 'cash', categoryId: 'donations', receivedFrom: 'Old Boys', ...extra });

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(mongo.getUri(), { dbName: 'income' });
  for (const { col: c, indexes } of INDEXES.filter(i => [...NEW, 'mpesa_transactions'].includes(i.col))) for (const { key, ...o } of indexes) if (o.name !== 'mpesatxn_id') await col(c).createIndex(key, o); // that one mongoose already made
  const app = express().use(express.json());
  for (const f of ['finance', 'finance-corrections', 'finance-income']) app.use('/api/finance', require(`../../routes/${f}`));
  app.use('/api/mpesa', require('../../routes/mpesa'));
  api = supertest(app);
}, 180000);
afterAll(async () => { await mongoose.disconnect(); if (mongo) await mongo.stop(); });

beforeEach(async () => {
  as('admin');
  for (const { name } of await mongoose.connection.db.listCollections().toArray()) await col(name).deleteMany({});
  const all = ['read', 'create', 'update', 'delete'];
  await col('schools').insertMany([S, B].map(id => ({ id, name: id, plan: 'enterprise', currency: 'KES', fullFinance: { enabled: true }, mpesa: { shortCode: id === S ? '111' : '222' } })));
  await col('role_permissions').insertMany([
    { schoolId: S, roleKey: 'admin', permissions: { finance: all } },
    { schoolId: S, roleKey: 'finance', permissions: { finance: all } },
    { schoolId: S, roleKey: 'viewer', permissions: { finance: ['read'], finance__income: ['read'] } },
  ]);
  invalidatePermCache(S);
  await col('income_invoices').insertOne({ id: 'xb', schoolId: B, invoiceNumber: 'EXT-2026-000001', customerId: 'cb', customerName: 'B', total: 10, balance: 10, amountPaid: 0, status: 'unpaid', _v: 1 });
  await col('income_receipts').insertOne({ id: 'rb', schoolId: B, receiptNumber: 'OIN-2026-000001', amount: 77, method: 'cash', kind: 'other', paidAt: '2026-10-01T12:00:00.000Z' });
  await col('finance_customers').insertOne({ id: 'cb', schoolId: B, name: 'Kampala Club', _v: 1 });
  await col('finance_accounts').insertOne({ id: 'ab', schoolId: B, name: 'Bank', type: 'bank', openingBalance: 5, openingDate: '2026-01-01', active: true, _v: 1 });
  await col('payments').insertOne({ id: 'pb', schoolId: B, invoiceId: 'q', amount: 88, method: 'cash', paidAt: '2026-10-01T12:00:00.000Z' });
  otherBefore = await other();
});
afterEach(async () => { expect(await other()).toBe(otherBefore); });

test('off until an Admin switches it on; then only Admin or a ticked role gets in', async () => {
  await col('schools').updateOne({ id: S }, { $set: { fullFinance: null } });
  expect((await api.get('/api/finance/income')).body.error.code).toBe('FULL_FINANCE_OFF');
  expect(await get('/accounts/options')).toEqual([]);
  as('finance');
  expect((await put('/full-finance', { enabled: true })).status).toBe(403);
  as('admin');
  good(await put('/full-finance', { enabled: true }));
  await get('/income');
  as('finance'); // holds every general Finance right, but nobody ticked Income or Accounts
  for (const p of ['/income', '/income/overview', '/income/invoices', '/income/items', '/income/customers', '/income/settings', '/accounts', '/transfers']) expect([p, (await api.get(`/api/finance${p}`)).status]).toEqual([p, 403]);
  expect((await otherIncome(5)).status).toBe(403);
  as('viewer');
  await get('/income');
  expect((await otherIncome(5)).status).toBe(403);
  expect((await api.get('/api/finance/accounts')).status).toBe(403);
  as('parent');
  expect((await api.get('/api/finance/income')).status).toBe(403);
});

test('an extra invoice: made, part paid, paid, and never on the fee invoices', async () => {
  const c = await customer({ phone: '0700' });
  const i = await bill(c.id, { lineItems: [line(400, 2), line(200)], discountPct: 10, total: 1, balance: 1, invoiceNumber: 'HACK' });
  expect(i).toMatchObject({ total: 900, balance: 900, status: 'unpaid', customerName: 'Kampala Club', currency: 'KES' });
  expect(i.invoiceNumber).toMatch(/^EXT-\d{4}-000001$/);
  expect((await receive(i.id, 901, 900)).status).toBe(400);
  good(await receive(i.id, 300, 900));
  expect((await receive(i.id, 300, 900)).body.error.code).toBe('CHANGED'); // the second person saw the old balance
  const r = good(await receive(i.id, 600, 600));
  expect(r.invoice).toMatchObject({ status: 'paid', balance: 0, amountPaid: 900 });
  expect(r.receipt).toMatchObject({ kind: 'invoice', receivedFrom: 'Kampala Club', invoiceNumber: i.invoiceNumber });
  expect((await get(`/income/invoices/${i.id}`)).receipts).toHaveLength(2);
  expect(await col('invoices').countDocuments({ schoolId: S })).toBe(0);
  expect((await get('/income?source=invoice')).totals).toMatchObject({ invoices: 900, total: 900 });
});

test('entered at the same moment: one receipt, and the balance agrees', async () => {
  const i = await bill((await customer()).id);
  const r = await Promise.all([1, 2, 3].map(() => receive(i.id, 400, 1000)));
  expect(r.map(x => x.status).sort()).toEqual([201, 409, 409]);
  expect(await get(`/income/invoices/${i.id}`)).toMatchObject({ balance: 600, amountPaid: 400 });
});

test('drafts, changes and voiding', async () => {
  const c = await customer();
  const body = { customerId: c.id, title: 'Bus', invoiceDate: '2026-10-01', dueDate: '2026-10-05', lineItems: [line(500)] };
  const d = await bill(c.id, { issue: false });
  expect(d.status).toBe('draft');
  expect((await receive(d.id, 10, 1000)).status).toBe(400);
  const e = good(await put(`/income/invoices/${d.id}`, { ...body, version: 1 }));
  expect(e).toMatchObject({ total: 500, balance: 500, status: 'draft', title: 'Bus' });
  expect((await put(`/income/invoices/${d.id}`, { ...body, version: 1 })).status).toBe(409); // someone with the old one open
  good(await post(`/income/invoices/${d.id}/issue`));
  good(await receive(d.id, 300, 500));
  expect((await put(`/income/invoices/${d.id}`, { ...body, lineItems: [line(200)], version: 4 })).status).toBe(400); // less than was received
  expect((await post(`/income/invoices/${d.id}/void`, { reason: 'Cancelled event' })).status).toBe(400);
  expect((await get('/income/invoices?status=overdue')).map(x => x.id)).toEqual([d.id]);
  const r = (await get(`/income/invoices/${d.id}`)).receipts[0];
  good(await post(`/income/receipts/${r.id}/reverse`, { kind: 'mistake', reason: 'Wrong customer' }));
  expect((await post(`/income/invoices/${d.id}/void`, {})).status).toBe(422);
  expect(good(await post(`/income/invoices/${d.id}/void`, { reason: 'Cancelled event' }))).toMatchObject({ status: 'voided', voidReason: 'Cancelled event' });
  expect((await get('/income')).totals.total).toBe(0);
});

test('bad input is refused, and nothing is saved', async () => {
  const c = await customer();
  const base = { customerId: c.id, title: 'x', invoiceDate: '2026-10-01', lineItems: [line(5)] };
  for (const bad of [{ customerId: 'cb' }, { lineItems: [] }, { lineItems: [line(0)] }, { lineItems: [line(-5)] }, { dueDate: '2026-09-01' }, { invoiceDate: '2026-02-31' }, { title: ' ' }, { lineItems: [{ ...line(5), categoryId: 'nope' }] }]) expect([bad, (await post('/income/invoices', { ...base, ...bad })).status]).toEqual([bad, 422]);
  for (const bad of [{ amount: 0 }, { amount: 1.234 }, { amount: '5' }, { method: 'gold' }, { categoryId: 'nope' }, { receivedFrom: '' }, { paidAt: '2099-01-01' }, { accountId: 'ab' }]) expect([bad, (await otherIncome(5, bad)).status]).toEqual([bad, 422]);
  expect(await col('income_receipts').countDocuments({ schoolId: S })).toBe(0);
  expect((await receive('xb', 1, 10)).status).toBe(404); // the other school's invoice
  expect((await post('/income/receipts/rb/reverse', { kind: 'mistake', reason: 'xxx' })).status).toBe(404);
});

describe('all income', () => {
  const feeInvoice = (id, lineItems, total) => col('invoices').insertOne({ id, schoolId: S, invoiceNumber: id, studentId: 's1', studentName: 'Ada', lineItems, total, amountPaid: 0, balance: total, status: 'unpaid', discountPct: 0, taxPct: 0 });
  const payFee = async (invoiceId, amount, extra = {}) => good(await post('/payments', { invoiceId, amount, method: 'cash', paidAt: '2026-10-10', ...extra })).payment;

  test('fees are read, not copied; opening balances and deposits are shown apart', async () => {
    await feeInvoice('f1', [{ description: 'Tuition', quantity: 1, unitPrice: 800 }, { description: 'Caution', quantity: 1, unitPrice: 200, refundable: true }], 1000);
    const p = await payFee('f1', 1000);
    await col('payments').insertOne({ id: 'o', schoolId: S, invoiceId: 'zz', amount: 5000, method: 'other', openingBalance: true, paidAt: '2026-10-11T00:00:00.000Z' });
    good(await otherIncome(50, { paidAt: '2026-10-12' }));
    let r = await get('/income?dateFrom=2026-10-01&dateTo=2026-10-31');
    expect(r.totals).toEqual({ fees: 800, invoices: 0, other: 50, total: 850, deposits: 200, openingBalances: 5000 });
    expect(r.rows.map(x => [x.source, x.amount, x.deposit])).toEqual([['other', 50, 0], ['fees', 1000, 200]]);
    // the deposit goes back when the child leaves: income does not drop, the deposit does
    good(await post(`/payments/${p.id}/reverse`, { kind: 'refund', reason: 'Left', amount: 200, stillOwed: false, method: 'cash', paidAt: '2026-11-03' }));
    r = await get('/income');
    expect(r.totals).toMatchObject({ fees: 800, deposits: 0, total: 850 });
    // giving back more than the deposit is income going back
    good(await post(`/payments/${p.id}/reverse`, { kind: 'refund', reason: 'Goodwill', amount: 100, stillOwed: false, method: 'cash' }));
    expect((await get('/income')).totals).toMatchObject({ fees: 700, deposits: 0 });
    expect((await get('/income?dateFrom=2026-10-01&dateTo=2026-10-31')).totals).toMatchObject({ fees: 800, deposits: 200 });
  });

  test('pages run through both kinds in date order, with nothing twice or missing', async () => {
    await feeInvoice('f1', [{ description: 'T', quantity: 1, unitPrice: 9000 }], 9000);
    for (let d = 1; d <= 7; d++) { await payFee('f1', d, { paidAt: `2026-10-0${d}` }); good(await otherIncome(d * 100, { paidAt: `2026-10-0${d}` })); }
    const pages = [];
    for (let n = 1; n <= 3; n++) pages.push(...(await get(`/income?limit=5&page=${n}`)).rows);
    expect(pages).toHaveLength(14);
    expect(new Set(pages.map(p => p.id)).size).toBe(14);
    expect(pages.map(p => p.paidAt)).toEqual([...pages.map(p => p.paidAt)].sort().reverse());
    expect((await get('/income?source=other&search=old boys')).rows).toHaveLength(7);
    expect((await get('/income?source=fees&search=ada')).rows).toHaveLength(7);
  });
});

test('M-Pesa typed with an extra invoice number is placed by itself, once; anything else waits', async () => {
  const i = await bill((await customer()).id);
  const paybill = (TransID, ref, TransAmount) => api.post('/api/mpesa/c2b/confirmation').send({ TransID, TransAmount, BusinessShortCode: '111', BillRefNumber: ref, MSISDN: '2547' });
  const settle = async fn => { for (let n = 0; n < 60; n++) { if (await fn()) return; await new Promise(r => setTimeout(r, 50)); } throw new Error('nothing happened'); };
  await paybill('AAA1111111', ` ${i.invoiceNumber.toLowerCase()} `, 400);
  await settle(async () => (await get(`/income/invoices/${i.id}`)).amountPaid === 400);
  await paybill('AAA1111111', i.invoiceNumber, 400); // Safaricom sends it again
  await paybill('BBB2222222', i.invoiceNumber, 5000); // more than is owed
  await paybill('CCC3333333', 'Hall', 90);
  await settle(async () => (await get('/mpesa-unmatched')).rows.length === 2);
  expect(await get(`/income/invoices/${i.id}`)).toMatchObject({ amountPaid: 400, balance: 600 });
  const [hall, big] = ['CCC3333333', 'BBB2222222'].map(c => ({ c }));
  for (const t of (await get('/mpesa-unmatched')).rows) (t.mpesaReceiptNumber === hall.c ? hall : big).id = t.id;
  good(await post(`/mpesa-unmatched/${big.id}/match-income`, { amount: 600, invoiceId: i.id, seenBalance: 600 }));
  good(await post(`/mpesa-unmatched/${hall.id}/match-income`, { amount: 90, categoryId: 'hire', receivedFrom: 'Scouts' }));
  expect((await post(`/mpesa-unmatched/${hall.id}/match-income`, { amount: 90, categoryId: 'hire', receivedFrom: 'Scouts' })).status).toBe(409);
  expect((await get('/mpesa-unmatched')).rows.map(t => t.left)).toEqual([4400]);
  expect((await get('/income')).totals).toMatchObject({ invoices: 1000, other: 90 });
});

describe('accounts', () => {
  const account = async (name, extra = {}) => good(await post('/accounts', { name, type: 'bank', openingBalance: 100, openingDate: '2026-10-01', ...extra }));
  const rule = async (method, accountId, from) => put('/accounts/method-rule', { method, accountId, from, version: (await get('/accounts')).version });
  const balances = async () => Object.fromEntries((await get('/accounts')).accounts.map(a => [a.name, a.balance]));

  test('a balance is the opening amount, plus what came in since, plus and minus transfers', async () => {
    const bank = await account('Bank'), cash = await account('Cash box', { type: 'cash', openingBalance: 0 });
    good(await rule('cash', cash.id, '2026-10-01'));
    await col('payments').insertMany([
      { id: 'a', schoolId: S, amount: 70, method: 'cash', paidAt: '2026-09-30T12:00:00.000Z' }, // before: already in the opening balance
      { id: 'b', schoolId: S, amount: 50, method: 'cash', paidAt: '2026-10-02T12:00:00.000Z' },
      { id: 'c', schoolId: S, amount: 9, method: 'cash', openingBalance: true, paidAt: '2026-10-02T12:00:00.000Z' },
      { id: 'd', schoolId: S, amount: 20, method: 'cheque', paidAt: '2026-10-02T12:00:00.000Z' }, // no rule
    ]);
    good(await otherIncome(30, { paidAt: '2026-10-03' }));
    good(await otherIncome(500, { paidAt: '2026-10-03', accountId: bank.id })); // said to go to the bank, though cash
    expect(await balances()).toEqual({ Bank: 600, 'Cash box': 80 });
    expect((await get('/accounts')).notInAccount).toMatchObject({ amount: 20, count: 1, byMethod: { cheque: 20 } });
    const t = good(await post('/transfers', { fromAccountId: cash.id, toAccountId: bank.id, amount: 60, date: '2026-10-04' }));
    expect(await balances()).toEqual({ Bank: 660, 'Cash box': 20 });
    good(await post(`/transfers/${t.id}/cancel`, { reason: 'Never banked' }));
    expect((await post(`/transfers/${t.id}/cancel`, { reason: 'Never banked' })).status).toBe(400);
    expect(await balances()).toEqual({ Bank: 600, 'Cash box': 80 });
    expect(await get('/transfers')).toHaveLength(1); // still on record
  });

  test('sending a method to another account from a day leaves earlier money where it was', async () => {
    const a = await account('Old bank', { openingBalance: 0 }), b = await account('New bank', { openingBalance: 0 });
    good(await rule('mpesa', a.id, '2026-10-01'));
    good(await otherIncome(10, { method: 'mpesa', paidAt: '2026-10-05' }));
    good(await otherIncome(5, { method: 'mpesa', paidAt: '2026-10-20' }));
    good(await rule('mpesa', b.id, '2026-10-15'));
    expect(await balances()).toEqual({ 'Old bank': 10, 'New bank': 5 });
    const now = await get('/accounts');
    const again = [1, 2].map(() => put('/accounts/method-rule', { method: 'card', accountId: a.id, from: '2026-10-01', version: now.version }));
    expect((await Promise.all(again)).map(r => r.status).sort()).toEqual([200, 409]);
    expect((await put(`/accounts/${b.id}`, { name: 'New bank', type: 'bank', openingBalance: 0, openingDate: '2026-10-01', active: false, version: 1 })).status).toBe(400); // still receives M-Pesa
  });

  test('a refund leaves the account it was paid from', async () => {
    const bank = await account('Bank', { openingBalance: 0 });
    const r = good(await otherIncome(300, { paidAt: '2026-10-05', accountId: bank.id })).receipt;
    good(await post(`/income/receipts/${r.id}/reverse`, { kind: 'refund', reason: 'Event off', amount: 100, stillOwed: false, method: 'cash', paidAt: '2026-10-06', accountId: bank.id }));
    expect(await balances()).toEqual({ Bank: 200 });
    good(await post('/accounts', { name: 'Second', type: 'bank', openingBalance: 0, openingDate: '2026-10-01' }));
    expect((await post('/accounts', { name: 'bank', type: 'bank', openingBalance: 0, openingDate: '2026-10-01' })).status).toBe(409);
    expect((await post('/transfers', { fromAccountId: bank.id, toAccountId: 'ab', amount: 5, date: '2026-10-06' })).status).toBe(400); // the other school's account
    expect((await post('/transfers', { fromAccountId: bank.id, toAccountId: bank.id, amount: 5, date: '2026-10-06' })).status).toBe(400);
  });
});

test('settings: a category in use is switched off, never dropped, and two people do not overwrite each other', async () => {
  const s = await get('/income/settings');
  expect(s.version).toBeNull();
  const cats = [...s.categories, { name: 'Canteen' }];
  const both = await Promise.all([1, 2].map(() => put('/income/settings', { categories: cats, version: null })));
  expect(both.map(r => r.status).sort()).toEqual([200, 409]);
  const now = await get('/income/settings');
  expect(now.categories.map(c => c.name)).toContain('Canteen');
  expect((await put('/income/settings', { categories: now.categories.slice(1), version: now.version })).status).toBe(400);
  good(await put('/income/settings', { categories: now.categories.map((c, n) => (n === 0 ? { ...c, active: false } : c)), version: now.version }));
  expect((await otherIncome(5, { categoryId: now.categories[0].id })).status).toBe(422);
});

test('customers and items: edited over the version seen, switched off rather than deleted', async () => {
  await col('students').insertOne({ id: 's1', schoolId: S, firstName: 'Ada', lastName: 'K' });
  const c = await customer({ studentId: 's1' });
  expect(c.studentName).toBe('Ada K');
  expect((await post('/income/customers', { name: 'x', studentId: 'nope' })).status).toBe(422);
  const edits = await Promise.all([1, 2].map(n => put(`/income/customers/${c.id}`, { name: `Club ${n}`, active: false, version: 1 })));
  expect(edits.map(r => r.status).sort()).toEqual([200, 409]);
  expect(await get('/income/customers')).toEqual([]);
  expect(await get('/income/customers?all=1')).toHaveLength(1);
  const item = good(await post('/income/items', { name: 'Hall', unitPrice: 500, categoryId: 'hire' }));
  expect(await get('/income/items?search=hal')).toMatchObject([{ id: item.id, unitPrice: 500 }]);
  expect((await put('/income/customers/cb', { name: 'x', version: 1 })).status).toBe(404);
});
