/* ============================================================
   Expenses (v5.330.0): real routes, real permission checks and real indexes
   on an in-memory MongoDB. School B has the same names and numbers, and must
   never be seen or changed.
   ============================================================ */
'use strict';

let mockUser;
jest.mock('../../middleware/auth', () => ({ ...jest.requireActual('../../middleware/auth'), authMiddleware: (req, _res, next) => { req.jwtUser = { ...mockUser }; next(); } }));
jest.mock('../../middleware/plan', () => ({ ...jest.requireActual('../../middleware/plan'), planGate: () => (_q, _s, n) => n() }));
jest.mock('../../middleware/module-gate', () => ({ ...jest.requireActual('../../middleware/module-gate'), moduleGate: () => (_q, _s, n) => n() }));
jest.mock('../../services/audit', () => ({ log: jest.fn(async () => {}) }));
const mockTell = jest.fn(async () => {});
jest.mock('../../utils/notify-dispatch', () => ({ ...jest.requireActual('../../utils/notify-dispatch'), createSystemMessage: (...a) => mockTell(...a), dispatchNotification: jest.fn(async () => {}) }));

const { MongoMemoryReplSet } = require('mongodb-memory-server');
const mongoose = require('mongoose');
const express = require('express');
const supertest = require('supertest');
const { invalidatePermCache } = require('../../middleware/rbac');
const { INDEXES } = require('../../utils/indexes');

const S = 'sch_a', B = 'sch_b';
const NEW = ['finance_config', 'finance_accounts', 'finance_transfers', 'finance_suppliers', 'expenses', 'expense_payments'];
let mongo, api, otherBefore;
const col = c => mongoose.connection.db.collection(c);
/* u_admin, u_admin2, u_clerk (expenses), u_payer (expenses + pay), u_bursar and u_head (may only open Finance), u_teacher (may not) */
const as = (id, role = id) => { mockUser = { userId: `u_${id}`, schoolId: S, role, roles: [role] }; };
const send = (m, p, body) => api[m](`/api${p}`).send(body);
const post = (p, body = {}) => send('post', `/finance${p}`, body);
const put = (p, body) => send('put', `/finance${p}`, body);
const raw = p => api.get(`/api/finance${p}`);
const good = r => { if (r.status >= 300) throw new Error(`${r.status} ${JSON.stringify(r.body)}`); return r.body.data; };
const get = async p => good(await raw(p));
const other = async () => JSON.stringify(await Promise.all([...NEW, 'schools', 'payroll', 'payroll_history', 'users'].map(c => col(c).find(c === 'schools' ? { id: B } : { schoolId: B }).sort({ _id: 1 }).toArray())));

const line = (amount, categoryId = 'office', description = '') => ({ amount, categoryId, description });
const body = (total, extra = {}) => ({ payeeName: 'Kamau', title: 'Paper', date: '2026-10-01', lineItems: [line(total)], ...extra });
const spend = (total, extra) => post('/expenses/bills', body(total, extra));
const bill = async (total, extra) => good(await spend(total, extra));
const pay = (id, amount, seenBalance, extra = {}) => post(`/expenses/bills/${id}/payments`, { amount, seenBalance, method: 'cash', ...extra });
const view = id => get(`/expenses/bills/${id}`);
const decide = (id, version, decision = 'approve', note = '') => post(`/expenses/bills/${id}/decide`, { decision, version, note });
const rules = async steps => { as('admin'); return put('/expenses/approval-rules', { steps, version: (await get('/expenses/approval-rules')).version }); };
const role = (assigneeValue, minAmount = 0) => ({ assigneeType: 'role', assigneeValue, minAmount });
const salary = (id, extra = {}) => ({ id, schoolId: S, staffId: `s_${id}`, staffName: id, payPeriod: '2026-09', status: 'confirmed', grossSalary: 1000, netSalary: 800, deductions: 0, statutoryDeductions: { country: 'KE', nssf: 60, shif: 30, housingLevy: 15, paye: 95, total: 200 }, currentStepOrder: null, createdBy: 'u_hr', ...extra });
const setStatus = (id, status, extra = {}) => send('patch', `/hr/payroll/${id}/status`, { status, ...extra });

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(mongo.getUri(), { dbName: 'expenses' });
  for (const { col: c, indexes } of INDEXES.filter(i => NEW.includes(i.col))) for (const { key, ...o } of indexes) await col(c).createIndex(key, o);
  const app = express().use(express.json());
  for (const f of ['finance', 'finance-corrections', 'finance-income', 'finance-expenses']) app.use('/api/finance', require(`../../routes/${f}`));
  app.use('/api/hr', (req, _res, next) => { req.jwtUser = { ...mockUser }; next(); }, require('../../routes/hr'));
  api = supertest(app);
}, 180000);
afterAll(async () => { await mongoose.disconnect(); if (mongo) await mongo.stop(); });

beforeEach(async () => {
  as('admin'); mockTell.mockClear();
  for (const { name } of await mongoose.connection.db.listCollections().toArray()) await col(name).deleteMany({});
  const all = ['read', 'create', 'update', 'delete'];
  await col('schools').insertMany([S, B].map(id => ({ id, name: id, plan: 'enterprise', currency: 'KES', country: 'KE', fullFinance: { enabled: true } })));
  const perms = { admin: { finance: all }, clerk: { finance: ['read'], finance__expenses: all }, payer: { finance: ['read'], finance__expenses: all, finance__pay_expenses: ['create'] }, bursar: { finance: all }, head: { finance: ['read'] }, teacher: { students: ['read'] } };
  await col('role_permissions').insertMany(Object.entries(perms).map(([roleKey, permissions]) => ({ schoolId: S, roleKey, permissions })));
  await col('custom_roles').insertMany(['clerk', 'payer', 'bursar', 'head'].map(key => ({ schoolId: S, key, label: key.toUpperCase() })));
  const user = (id, r = id, schoolId = S) => ({ id: `u_${id}`, schoolId, name: id, email: `${id}@x.io`, role: r, roles: [r], isActive: true });
  await col('users').insertMany([...['admin', 'clerk', 'payer', 'bursar', 'head', 'teacher'].map(r => user(r)), user('admin2', 'admin'), user('spy', 'head', B)]);
  invalidatePermCache(S);
  await col('expenses').insertOne({ id: 'xb', schoolId: B, expenseNumber: 'EXP-2026-000001', payeeName: 'B', title: 'b', lineItems: [line(10)], total: 10, balance: 10, amountPaid: 0, status: 'unpaid', _v: 1 });
  await col('expense_payments').insertOne({ id: 'pb', schoolId: B, receiptNumber: 'PV-2026-000001', invoiceId: 'xb', amount: 77, method: 'cash', paidAt: '2026-10-01T12:00:00.000Z' });
  await col('finance_suppliers').insertOne({ id: 'sb', schoolId: B, name: 'Shop', _v: 1 });
  await col('finance_accounts').insertOne({ id: 'ab', schoolId: B, name: 'Bank', openingBalance: 5, openingDate: '2026-01-01', active: true, _v: 1 });
  await col('payroll').insertOne({ ...salary('pyb'), schoolId: B, status: 'paid', paidAt: '2026-10-01T12:00:00.000Z' });
  otherBefore = await other();
});
afterEach(async () => { expect(await other()).toBe(otherBefore); });

test('off until switched on; then only Admin or a ticked role', async () => {
  await col('schools').updateOne({ id: S }, { $set: { fullFinance: null } });
  expect((await raw('/expenses')).body.error.code).toBe('FULL_FINANCE_OFF');
  await col('schools').updateOne({ id: S }, { $set: { fullFinance: { enabled: true } } });
  const pages = ['/expenses', '/expenses/overview', '/expenses/bills', '/expenses/suppliers', '/expenses/payroll', '/expenses/approval-rules'];
  for (const p of pages) await get(p);
  as('bursar'); // every general Finance right, no Expenses row
  for (const p of pages) expect([p, (await raw(p)).status]).toEqual([p, 403]);
  expect((await spend(5)).status).toBe(403);
  as('teacher');
  for (const p of ['/expenses/approvals', '/expenses/approvals/mine', '/expenses/settings', '/expenses/bills/xb']) expect([p, (await raw(p)).status]).toEqual([p, 403]);
  as('clerk'); // records, but does not pay or set the approvers
  const e = await bill(100);
  expect((await pay(e.id, 100, 100)).status).toBe(403);
  expect((await spend(5, { payment: { method: 'cash' } })).status).toBe(403);
  expect((await put('/expenses/approval-rules', { steps: [], version: null })).status).toBe(403);
  expect((await get('/expenses/approval-rules')).options).toBeUndefined();
});

test('an expense paid later: part, rest, never more than owed', async () => {
  const e = await bill(100, { lineItems: [line(60, 'office'), line(40, 'food')], total: 1, status: 'paid' });
  expect(e).toMatchObject({ total: 100, balance: 100, status: 'unpaid', payeeName: 'Kamau' });
  expect(e.expenseNumber).toMatch(/^EXP-\d{4}-000001$/);
  expect((await pay(e.id, 101, 100)).status).toBe(400);
  expect(good(await pay(e.id, 50, 100)).expense).toMatchObject({ status: 'partial', balance: 50 });
  expect((await pay(e.id, 50, 100)).body.error.code).toBe('CHANGED');
  good(await pay(e.id, 50, 50));
  expect(await view(e.id)).toMatchObject({ status: 'paid', balance: 0, payments: [{ amount: 50 }, { amount: 50 }] });
  expect((await get('/expenses')).totals).toEqual({ expenses: 100, payroll: 0, total: 100, byCategory: [{ categoryId: 'office', amount: 60 }, { categoryId: 'food', amount: 40 }] });
});

test('paid at once: the expense and the payment are saved together', async () => {
  const e = await bill(80, { payment: { method: 'mpesa', reference: 'ABC', paidAt: '2026-10-02' } });
  expect(e).toMatchObject({ status: 'paid', balance: 0 });
  expect((await get('/expenses?dateFrom=2026-10-02&dateTo=2026-10-02')).rows).toMatchObject([{ amount: 80, method: 'mpesa', expenseId: e.id, categoryIds: ['office'] }]);
  expect((await get('/expenses?dateFrom=2026-10-03')).rows).toEqual([]);
});

test('paid by several people at the same moment: only once', async () => {
  const e = await bill(100);
  expect((await Promise.all([1, 2, 3].map(() => pay(e.id, 60, 100)))).map(r => r.status).sort()).toEqual([201, 409, 409]);
  expect(await view(e.id)).toMatchObject({ balance: 40, amountPaid: 60 });
});

test('bad input is refused, and nothing is saved', async () => {
  for (const bad of [{ payeeName: '' }, { title: ' ' }, { date: '2026-02-31' }, { dueDate: '2026-09-01' }, { lineItems: [] }, { lineItems: [line(0)] }, { lineItems: [line(-4)] }, { lineItems: [line(1.234)] }, { lineItems: [line(5, 'nope')] }, { supplierId: 'sb' }, { payment: { method: 'gold' } }, { payment: { method: 'cash', accountId: 'ab' } }, { payment: { method: 'cash', paidAt: '2099-01-01' } }]) expect([bad, (await spend(5, bad)).status]).toEqual([bad, 422]);
  expect((await spend(5, { payment: { method: 'cash', amount: 6 } })).status).toBe(400);
  for (const p of ['/expenses/bills/xb/payments', '/expenses/bills/xb/void', '/expenses/bills/xb/decide', '/expenses/payments/pb/reverse']) expect([p, (await post(p, { amount: 5, seenBalance: 10, method: 'cash', reason: 'wrong', decision: 'approve', note: '', version: 1, kind: 'mistake' })).status]).toEqual([p, 404]);
  expect((await raw('/expenses/bills/xb')).status).toBe(404);
  expect(await col('expenses').countDocuments({ schoolId: S })).toBe(0);
});

test('undoing a payment: mistake, refund, then void', async () => {
  const e = await bill(100, { payment: { method: 'cash', paidAt: '2026-10-01' } });
  expect((await post(`/expenses/bills/${e.id}/void`, { reason: 'Wrong one' })).status).toBe(400); // money first
  expect((await put(`/expenses/bills/${e.id}`, { ...body(90), version: 1 })).status).toBe(400);   // amounts are settled
  expect(good(await put(`/expenses/bills/${e.id}`, { ...body(100, { lineItems: [line(100, 'food')], notes: 'moved' }), version: 1 }))).toMatchObject({ status: 'paid', notes: 'moved' });
  const [p] = (await view(e.id)).payments;
  good(await post(`/expenses/payments/${p.id}/reverse`, { kind: 'refund', reason: 'Returned some paper', amount: 30, method: 'cash', stillOwed: false }));
  expect(await view(e.id)).toMatchObject({ status: 'paid', amountPaid: 100 });
  expect((await get('/expenses')).totals).toMatchObject({ expenses: 70, byCategory: [{ categoryId: 'food', amount: 70 }] });
  const f = await bill(40, { payment: { method: 'cash' } });
  const [q] = (await view(f.id)).payments;
  as('payer');
  expect((await post(`/expenses/payments/${q.id}/reverse`, { kind: 'mistake', reason: 'Never paid' })).status).toBe(403);
  as('admin');
  good(await post(`/expenses/payments/${q.id}/reverse`, { kind: 'mistake', reason: 'Never paid' }));
  expect(await view(f.id)).toMatchObject({ status: 'unpaid', balance: 40 });
  expect(good(await post(`/expenses/bills/${f.id}/void`, { reason: 'Entered twice' }))).toMatchObject({ status: 'voided' });
  expect((await pay(f.id, 40, 40)).status).toBe(400);
  expect((await get('/expenses')).totals.total).toBe(70);
});

test('suppliers: the same bill cannot be recorded twice; switched off, never lost', async () => {
  const s = good(await post('/expenses/suppliers', { name: 'Shop', paymentDetails: 'Till 5' }));
  const e = await bill(10, { supplierId: s.id, payeeName: 'someone else', billNumber: 'A1' });
  expect(e.payeeName).toBe('Shop');
  expect((await spend(10, { supplierId: s.id, billNumber: 'A1' })).status).toBe(422);
  good(await put(`/expenses/suppliers/${s.id}`, { name: 'Shop', active: false, version: 1 }));
  expect((await spend(10, { supplierId: s.id })).status).toBe(422);
  good(await put(`/expenses/bills/${e.id}`, { ...body(12, { supplierId: s.id }), version: 1 })); // it was already on this one
  expect(await get('/expenses/suppliers')).toEqual([]);
});

describe('approval', () => {
  test('two steps by amount: each person once, never the one who recorded it', async () => {
    good(await rules([role('bursar'), role('head', 1000)]));
    as('clerk');
    const small = await bill(500), big = await bill(1000);
    expect(small).toMatchObject({ status: 'pending', waitingFor: ['bursar'], canDecide: false });
    expect(big.approval.steps).toHaveLength(2);
    expect(mockTell.mock.calls.every(([m]) => m.recipientUserId === 'u_bursar' && m.schoolId === S)).toBe(true);
    expect((await decide(small.id, 1)).status).toBe(403);
    as('wages');
    expect((await pay(small.id, 500, 500)).status).toBe(400); // not yet
    as('head');
    expect((await decide(big.id, 1)).status).toBe(403);       // not their turn
    expect((await raw(`/expenses/bills/${big.id}`)).status).toBe(404);
    as('bursar'); // no Expenses row, but asked to approve
    expect(await get('/expenses/approvals/mine')).toEqual({ approver: true, waiting: 2 });
    expect((await get('/expenses/approvals')).mine.map(x => x.id)).toEqual([small.id, big.id]);
    expect(good(await decide(small.id, 1))).toMatchObject({ status: 'unpaid', canDecide: false });
    expect(good(await decide(big.id, 1))).toMatchObject({ status: 'pending', waitingFor: ['head'] });
    expect((await decide(big.id, 2)).status).toBe(403);       // already approved step 1
    as('head');
    expect((await get('/expenses/approvals')).others).toEqual([]);
    expect(good(await decide(big.id, 2, 'approve', 'ok'))).toMatchObject({ status: 'unpaid', approval: { at: 2, log: [{ by: 'u_bursar' }, { by: 'u_head', byName: 'head', note: 'ok' }] } });
    as('wages');
    good(await pay(big.id, 1000, 1000));
  });

  test('the approver who recorded it is passed over: an Admin steps in, but not for their own', async () => {
    good(await rules([role('admin')]));
    const e = await bill(10);
    expect(e).toMatchObject({ waitingFor: ['admin2'], standIn: false });
    expect((await decide(e.id, 1)).status).toBe(403);
    good(await rules([role('payer')]));
    as('wages');
    const f = await bill(10);
    expect(f).toMatchObject({ standIn: true, waitingFor: ['admin', 'admin2'] });
    expect((await decide(f.id, 1)).status).toBe(403);
    as('admin');
    expect(good(await decide(f.id, 1)).status).toBe('unpaid');
  });

  test('refused with a reason, changed and sent again; new amounts need approval again', async () => {
    good(await rules([role('bursar')]));
    as('clerk');
    const e = await bill(500);
    as('bursar');
    expect((await decide(e.id, 1, 'reject')).status).toBe(422);
    good(await decide(e.id, 1, 'reject', 'Too much'));
    expect(mockTell).toHaveBeenLastCalledWith(expect.objectContaining({ recipientUserId: 'u_clerk', body: expect.stringContaining('Too much') }));
    as('admin');
    expect((await pay(e.id, 500, 500)).status).toBe(400);
    expect(good(await put(`/expenses/bills/${e.id}`, { ...body(300), version: 2 }))).toMatchObject({ status: 'pending', balance: 300, approval: { round: 2, at: 0, submittedBy: 'u_admin' } });
    as('bursar');
    good(await decide(e.id, 3));
    as('clerk');
    expect(good(await put(`/expenses/bills/${e.id}`, { ...body(300, { notes: 'n' }), version: 4 })).status).toBe('unpaid'); // a note changes nothing
    expect(good(await put(`/expenses/bills/${e.id}`, { ...body(400), version: 5 })).status).toBe('pending');
    as('bursar');
    expect((await decide(e.id, 5)).status).toBe(409); // what they had open is not what would be approved
  });

  test('two approvers at the same moment: one decision', async () => {
    good(await rules([role('admin')]));
    as('clerk');
    const e = await bill(10);
    const both = await Promise.all(['admin', 'admin2'].map(id => { as(id, 'admin'); return decide(e.id, 1); }));
    expect(both.map(r => r.status).sort()).toEqual([200, 409]);
    expect((await view(e.id)).approval.log).toHaveLength(1);
  });

  test('changing the rules leaves what is waiting alone; only people who can open Finance', async () => {
    good(await rules([role('bursar')]));
    as('clerk');
    const e = await bill(10);
    good(await rules([]));
    expect((await view(e.id)).status).toBe('pending');
    expect((await bill(10)).status).toBe('unpaid');
    const { options } = await get('/expenses/approval-rules');
    expect(options.users.map(u => u.id)).not.toContain('u_teacher');
    expect(options.users.map(u => u.id)).not.toContain('u_spy');
    for (const bad of [role('teacher'), { assigneeType: 'user', assigneeValue: 'u_spy' }, { assigneeType: 'user', assigneeValue: 'u_teacher' }]) expect((await rules([bad])).status).toBe(422);
    expect((await spend(5, { payment: { method: 'cash' } })).status).toBe(201);
    good(await rules([{ assigneeType: 'user', assigneeValue: 'u_head', minAmount: 0 }]));
    expect((await spend(5, { payment: { method: 'cash' } })).body.error.code).toBe('NEEDS_APPROVAL');
  });

  test('categories are kept with the approval rules, and neither wipes the other', async () => {
    good(await rules([role('bursar')]));
    const s = await get('/expenses/settings');
    expect((await put('/expenses/settings', { categories: s.categories.slice(1), version: s.version })).status).toBe(400);
    good(await put('/expenses/settings', { categories: [...s.categories, { name: 'Sports' }], version: s.version }));
    expect((await put('/expenses/settings', { categories: s.categories, version: s.version })).status).toBe(409);
    expect((await get('/expenses/approval-rules')).steps).toMatchObject([{ assigneeValue: 'bursar', label: 'BURSAR' }]);
    expect((await get('/income/settings')).approvalSteps).toBeUndefined();
  });
});

describe('payroll', () => {
  beforeEach(async () => { await col('payroll').insertMany([salary('p1'), salary('p2'), salary('p3', { status: 'draft' })]); });
  const account = async (extra = {}) => good(await post('/accounts', { name: 'Bank', type: 'bank', openingBalance: 5000, openingDate: '2026-09-01', ...extra }));

  test('paid salaries are money out, without names, and come off the account', async () => {
    const a = await account();
    good(await setStatus('p1', 'paid', { paidAt: '2026-10-03', method: 'bank_transfer', accountId: a.id }));
    good(await setStatus('p2', 'paid', { paidAt: '2026-10-03', method: 'bank_transfer', accountId: a.id }));
    good(await spend(100, { payment: { method: 'cash', accountId: a.id, paidAt: '2026-10-01' } }));
    good(await spend(7, { payment: { method: 'cash', paidAt: '2026-10-01' } }));
    const out = await get('/expenses?source=payroll');
    expect(out.rows).toEqual([expect.objectContaining({ source: 'payroll', payPeriod: '2026-09', amount: 1600, staff: 2 })]);
    expect(JSON.stringify(out)).not.toMatch(/staffName|s_p1/);
    expect(out.totals).toMatchObject({ expenses: 107, payroll: 1600, total: 1707 });
    expect(await get('/accounts')).toMatchObject({ accounts: [{ spent: 1700, balance: 3300 }], spentNotInAccount: { amount: 7, count: 1 } });
    good(await setStatus('p1', 'confirmed'));
    expect((await get('/expenses')).totals.payroll).toBe(800);
    expect(await col('payroll').findOne({ id: 'p1' })).toMatchObject({ status: 'confirmed', paidAt: null, paidAccountId: null });
    expect(await col('payroll_history').findOne({ payrollId: 'p1' })).toMatchObject({ reason: 'marked_not_paid', snapshot: { paidAccountId: a.id } });
  });

  test('whoever releases payroll can name the account without Finance rights; others cannot', async () => {
    await col('role_permissions').insertOne({ schoolId: S, roleKey: 'wages', permissions: { hr: ['read', 'update'], hr__payroll_view: ['read', 'create', 'update'], hr__payroll_release: ['read', 'create', 'update', 'delete'] } });
    invalidatePermCache(S);
    as('admin'); const a = good(await post('/accounts', { name: 'Salary bank', type: 'bank', openingBalance: 0, openingDate: '2026-10-01' }));
    const list = () => api.get('/api/hr/payroll/pay-accounts');
    as('wages');
    expect(good(await list())).toEqual([{ id: a.id, name: 'Salary bank', type: 'bank' }]);
    expect((await raw('/accounts/options')).status).toBe(403);
    as('hr'); expect((await list()).status).toBe(403);
    await col('schools').updateOne({ id: S }, { $unset: { fullFinance: 1 } });
    as('admin'); expect(good(await list())).toEqual([]);
  });

  test('a paid salary: paid once, not deleted, not undone by HR alone', async () => {
    for (const bad of [{ paidAt: '2099-01-01' }, { method: 'gold' }, { accountId: 'ab' }, { accountId: { $ne: null } }]) expect([bad, (await setStatus('p1', 'paid', bad)).status]).toEqual([bad, 400]);
    expect((await Promise.all([1, 2].map(() => setStatus('p1', 'paid', { method: 'cash' })))).map(r => r.status).sort()).toEqual([200, expect.any(Number)]);
    expect((await setStatus('p1', 'paid')).status).toBe(400);
    expect((await send('delete', '/hr/payroll/p1')).status).toBe(400);
    as('hr');
    expect((await setStatus('p1', 'draft')).status).toBe(403);
    as('admin');
    good(await send('delete', '/hr/payroll/p2'));
    expect(await col('payroll_history').findOne({ payrollId: 'p2' })).toMatchObject({ reason: 'deleted_while_confirmed' });
  });

  test('what is owed to the authorities, with the employer share, recorded as a bill once', async () => {
    const m = await get('/expenses/payroll?period=2026-09');
    expect(m).toMatchObject({ staff: 3, drafts: 1, gross: 2000, net: 1600, netPaid: 0, owed: 550, recorded: 0, left: 550 });
    expect(m.statutory).toEqual([
      { key: 'paye', label: 'PAYE', staff: 190, employer: 0, total: 190 }, { key: 'nssf', label: 'NSSF', staff: 120, employer: 120, total: 240 },
      { key: 'shif', label: 'SHIF', staff: 60, employer: 0, total: 60 }, { key: 'housingLevy', label: 'Housing Levy', staff: 30, employer: 30, total: 60 },
    ]);
    const owe = (total, seenRecorded) => spend(total, { payrollPeriod: '2026-09', seenRecorded, lineItems: [line(total, 'statutory')] });
    expect((await owe(551, 0)).status).toBe(400);
    good(await owe(550, 0));
    expect((await owe(550, 0)).status).toBe(409);
    expect(await get('/expenses/payroll?period=2026-09')).toMatchObject({ recorded: 550, left: 0, bills: [{ total: 550 }] });
    expect((await raw('/expenses/payroll?period=2026-13')).status).toBe(400);
  });

  test('nobody approves their own salary or a record they entered, and paid does not skip approval', async () => {
    await col('workflow_configs').insertOne({ schoolId: S, workflowKey: 'payroll_approval', steps: [{ order: 1, assigneeType: 'role', assigneeValue: 'head' }] });
    await col('payroll').updateOne({ id: 'p3' }, { $set: { staffId: 'u_head', currentStepOrder: 1 } });
    expect((await setStatus('p3', 'paid')).status).toBe(400);
    const advance = () => send('patch', '/hr/payroll/p3/advance', { status: 'approved' });
    as('head');
    expect((await advance()).status).toBe(403);
    as('admin'); // nobody else at the step, so an Admin may
    good(await advance());
  });
});
