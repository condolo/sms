'use strict';
/* Budgets, reports and bank matching (v5.331.0) against a real MongoDB. The second
   school must stay byte for byte the same through every test. */
let mockUser = null;
jest.mock('../../middleware/auth', () => ({ authMiddleware: (req, _res, next) => { req.jwtUser = { ...mockUser }; next(); } }));
jest.mock('../../middleware/plan', () => ({ planGate: () => (_q, _s, next) => next() }));
jest.mock('../../middleware/module-gate', () => ({ moduleGate: () => (_q, _s, next) => next() }));
jest.mock('../../services/audit', () => ({ log: jest.fn() }));
jest.mock('../../utils/notify-dispatch', () => ({ createSystemMessage: jest.fn(async () => {}), dispatchNotification: jest.fn(async () => {}) }));

const { MongoMemoryReplSet } = require('mongodb-memory-server');
const mongoose = require('mongoose');
const express = require('express');
const supertest = require('supertest');
const { invalidatePermCache } = require('../../middleware/rbac');
const { INDEXES } = require('../../utils/indexes');

const S = 'sch_a', B = 'sch_b';
const MINE = ['finance_config', 'finance_accounts', 'finance_transfers', 'finance_suppliers', 'expenses', 'expense_payments', 'budgets', 'finance_ticks'];
let mongo, api, otherBefore;
const col = c => mongoose.connection.db.collection(c);
const as = id => { mockUser = { userId: `u_${id}`, schoolId: S, role: id, roles: [id] }; };
const send = (m, p, body) => api[m](`/api/finance${p}`).send(body);
const post = (p, body = {}) => send('post', p, body), put = (p, body) => send('put', p, body), raw = p => api.get(`/api/finance${p}`);
const good = r => { if (r.status >= 300) throw new Error(`${r.status} ${JSON.stringify(r.body)}`); return r.body.data; };
const get = async p => good(await raw(p));
const other = async () => JSON.stringify(await Promise.all([...MINE, 'schools', 'payroll', 'payments', 'invoices', 'income_receipts', 'income_invoices', 'students'].map(c => col(c).find(c === 'schools' ? { id: B } : { schoolId: B }).sort({ _id: 1 }).toArray())));

const line = (amount, categoryId = 'office') => ({ amount, categoryId });
const spend = async (total, extra = {}) => good(await post('/expenses/bills', { payeeName: 'Kamau', title: 'Paper', date: '2026-10-05', lineItems: [line(total)], ...extra }));
const paidNow = (accountId, paidAt = '2026-10-05') => ({ payment: { method: 'cash', paidAt, ...(accountId ? { accountId } : {}) } });
const plan = (extra = {}) => ({ name: 'Term 3', kind: 'school', dateFrom: '2026-09-15', dateTo: '2026-12-15', lines: [{ categoryId: 'office', amount: 1000 }], ...extra });
const budget = async extra => good(await post('/budgets', plan(extra)));
const rowOf = (b, id) => b.rows.find(r => r.categoryId === id);
const salary = (id, payPeriod, status, extra = {}) => ({ id, schoolId: S, staffId: id, payPeriod, status, grossSalary: 1000, netSalary: 800, statutoryDeductions: { country: 'KE', nssf: 60, shif: 30, housingLevy: 15, paye: 95, total: 200 }, ...extra });

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(mongo.getUri(), { dbName: 'budgets' });
  for (const { col: c, indexes } of INDEXES.filter(i => MINE.includes(i.col))) for (const { key, ...o } of indexes) await col(c).createIndex(key, o);
  const app = express().use(express.json());
  for (const f of ['finance-income', 'finance-expenses', 'finance-budgets', 'finance-reports']) app.use('/api/finance', require(`../../routes/${f}`));
  api = supertest(app);
}, 180000);
afterAll(async () => { await mongoose.disconnect(); if (mongo) await mongo.stop(); });

beforeEach(async () => {
  as('admin');
  for (const { name } of await mongoose.connection.db.listCollections().toArray()) await col(name).deleteMany({});
  const all = ['read', 'create', 'update', 'delete'];
  await col('schools').insertMany([S, B].map(id => ({ id, name: id, plan: 'enterprise', currency: 'KES', country: 'KE', fullFinance: { enabled: true } })));
  const perms = { admin: { finance: all }, bursar: { finance: all }, clerk: { finance: ['read'], finance__expenses: all }, planner: { finance: ['read'], finance__budgets: ['read', 'create'] }, head: { finance: ['read'], finance__reports: ['read'] } };
  await col('role_permissions').insertMany(Object.entries(perms).map(([roleKey, permissions]) => ({ schoolId: S, roleKey, permissions })));
  await col('users').insertMany(Object.keys(perms).map(r => ({ id: `u_${r}`, schoolId: S, name: r, email: `${r}@x.io`, role: r, roles: [r], isActive: true })));
  invalidatePermCache(S);
  // The other school: money in every book, on the same days and with the same ids where ids are guessable.
  await col('budgets').insertOne({ id: 'bb', schoolId: B, name: 'Term 3', kind: 'activity', dateFrom: '2026-01-01', dateTo: '2026-12-31', lines: [line(5)], active: true, _v: 1 });
  await col('expenses').insertOne({ id: 'xb', schoolId: B, expenseNumber: 'EXP-1', payeeName: 'B', title: 'b', date: '2026-10-05', lineItems: [line(9000)], total: 9000, balance: 9000, amountPaid: 0, status: 'unpaid', _v: 1 });
  await col('expense_payments').insertOne({ id: 'pb', schoolId: B, receiptNumber: 'PV-1', invoiceId: 'xb', payeeName: 'B', amount: 77, method: 'cash', paidAt: '2026-10-05T12:00:00.000Z', accountId: 'ab' });
  await col('finance_accounts').insertOne({ id: 'ab', schoolId: B, name: 'Bank', openingBalance: 5, openingDate: '2026-01-01', active: true, _v: 1 });
  await col('payroll').insertOne({ ...salary('pyb', '2026-10', 'paid'), schoolId: B, paidAt: '2026-10-28T12:00:00.000Z' });
  await col('payments').insertOne({ id: 'fb', schoolId: B, amount: 5555, method: 'cash', paidAt: '2026-10-05T12:00:00.000Z' });
  await col('invoices').insertOne({ id: 'ib', schoolId: B, studentId: 's1', studentName: 'B', balance: 4444, total: 4444, status: 'unpaid', dueDate: '2026-01-01' });
  otherBefore = await other();
});
afterEach(async () => { expect(await other()).toBe(otherBefore); });

test('off until switched on; each row opens its own part and nothing else', async () => {
  const pages = { budgets: ['/budgets'], reports: ['/reports/periods', '/reports/money', '/reports/owed-to-school', '/reports/owed-by-school', '/reports/paid-to'], accounts: ['/accounts/ab/statement'] };
  await col('schools').updateOne({ id: S }, { $set: { fullFinance: null } });
  for (const p of Object.values(pages).flat()) expect([p, (await raw(p)).body.error.code]).toEqual([p, 'FULL_FINANCE_OFF']);
  await col('schools').updateOne({ id: S }, { $set: { fullFinance: { enabled: true } } });
  as('bursar'); // every general Finance right, none of the rows
  for (const p of Object.values(pages).flat()) expect([p, (await raw(p)).status]).toEqual([p, 403]);
  as('planner');
  await get('/budgets');
  for (const p of [...pages.reports, ...pages.accounts]) expect([p, (await raw(p)).status]).toEqual([p, 403]);
  const b = await budget();
  expect((await put(`/budgets/${b.id}`, { ...plan(), version: 1 })).status).toBe(403);
  as('head');
  for (const p of pages.reports) await get(p);
  expect((await raw('/budgets')).status).toBe(403);
  as('admin');
  expect((await raw('/budgets/bb')).status).toBe(404); // the other school's
  expect((await raw('/accounts/ab/statement')).status).toBe(404);
  expect((await put('/accounts/ab/ticks', { on: true, lines: [{ key: 'expense:pb', amount: -77 }] })).status).toBe(404);
});

test('what a budget may hold, and two people changing it at once', async () => {
  for (const bad of [{ name: ' ' }, { dateTo: '2026-09-01' }, { dateFrom: '2026-02-31' }, { lines: [] }, { lines: [line(0)] }, { lines: [line(5, 'nope')] }, { lines: [line(5), line(6)] }, { kind: 'activity', lines: [line(5, 'salaries')] }, { kind: 'x' }]) expect([bad, (await post('/budgets', plan(bad))).status]).toEqual([bad, 422]);
  const b = await budget();
  expect((await post('/budgets', plan({ name: 'TERM 3' }))).status).toBe(422);
  const { kind: _k, ...body } = plan({ name: 'Term three' });
  const both = await Promise.all([1, 2].map(() => put(`/budgets/${b.id}`, { ...body, version: 1 })));
  expect(both.map(r => r.status).sort()).toEqual([200, 409]);
  good(await put(`/budgets/${b.id}`, { ...body, active: false, version: 2 }));
  expect(await get('/budgets')).toEqual([]);
  expect(await get('/budgets?all=1')).toHaveLength(1);
});

test('whole school: counted by bill date and category; part paid, waiting, refunds, void, salaries', async () => {
  const b = await budget({ lines: [line(1000), line(2000, 'salaries')] });
  const part = await spend(300, { lineItems: [line(200), line(100, 'food')], ...paidNow() });
  const owing = await spend(150);
  good(await post(`/expenses/bills/${owing.id}/payments`, { amount: 50, method: 'cash', seenBalance: 150 }));
  await spend(500, { date: '2026-09-14' }); await spend(500, { date: '2026-12-16' }); // a day outside, each side
  const gone = await spend(70); good(await post(`/expenses/bills/${gone.id}/void`, { reason: 'mistake' }));
  await col('payroll').insertMany([salary('a', '2026-08', 'paid'), salary('b', '2026-09', 'paid'), salary('c', '2026-10', 'confirmed'), salary('d', '2026-10', 'draft'), salary('e', '2026-12', 'paid')]); // 31 December is past the end
  let u = await get(`/budgets/${b.id}`);
  expect(rowOf(u, 'office')).toMatchObject({ planned: 1000, spent: 250, toPay: 100, waiting: 0, left: 650 });
  expect(rowOf(u, 'food')).toMatchObject({ planned: null, spent: 100, left: -100 });
  expect(rowOf(u, 'salaries')).toMatchObject({ planned: 2000, spent: 800, toPay: 800, left: 400 });
  expect(u.totals).toMatchObject({ planned: 3000, spent: 1150, toPay: 900, left: 950 });
  expect(u.over).toBe(0);
  // 30 came back and the expense stays settled: the cost is 270, split 2 to 1.
  const p = (await get(`/expenses/bills/${part.id}`)).payments[0];
  good(await post(`/expenses/payments/${p.id}/reverse`, { kind: 'refund', amount: 30, method: 'cash', reason: 'returned', stillOwed: false }));
  u = await get(`/budgets/${b.id}`);
  expect([rowOf(u, 'office').spent, rowOf(u, 'food').spent]).toEqual([230, 90]);
  await spend(700);
  expect((await get('/budgets'))[0]).toMatchObject({ over: 1, totals: { toPay: 1600 } });
});

test('an activity counts only what is put in it; a warning never blocks', async () => {
  const school = await budget(), day = await budget({ name: 'Sports Day', kind: 'activity', lines: [line(100, 'food')] });
  as('clerk');
  expect(await get('/expenses/budget-choices')).toEqual([{ id: day.id, name: 'Sports Day' }]);
  const check = async (lineItems, extra = {}) => good(await post('/expenses/budget-check', { date: '2026-10-05', lineItems, ...extra }));
  expect(await check([line(1000)])).toEqual([]);
  expect(await check([line(600), line(401)])).toEqual([expect.objectContaining({ budgetId: school.id, planned: 1000, after: 1001, over: 1 })]);
  expect(await check([line(50, 'food')], { budgetId: day.id })).toEqual([expect.objectContaining({ budgetId: school.id, planned: null })]);
  expect(await check([line(5000)], { date: '2027-05-01' })).toEqual([]);
  for (const budgetId of ['bb', school.id, 'nope']) expect((await post('/expenses/bills', { payeeName: 'K', title: 'x', date: '2026-10-05', lineItems: [line(1)], budgetId })).status).toBe(422);
  const e = await spend(150, { budgetId: day.id, lineItems: [line(150, 'food')], date: '2027-03-01' }); // over, and outside its dates: still counted
  expect(e.status).toBe('unpaid');
  await spend(40, { lineItems: [line(40, 'food')] });
  as('admin');
  const u = await get(`/budgets/${day.id}`);
  expect(u).toMatchObject({ over: 1, totals: { planned: 100, toPay: 150, left: -50 } });
  // Left out of the change, the budget stays; the expense itself is not counted twice when it is checked.
  const { id, _v } = e, body = { payeeName: 'Kamau', title: 'Paper', date: '2027-03-01', lineItems: [line(150, 'food')] };
  expect(good(await put(`/expenses/bills/${id}`, { ...body, version: _v })).budgetId).toBe(day.id);
  expect(await check([line(100, 'food')], { budgetId: day.id, exceptId: id, date: '2027-03-01' })).toEqual([]);
  expect(good(await put(`/expenses/bills/${id}`, { ...body, budgetId: null, version: _v + 1 })).budgetId).toBeNull();
  expect((await get(`/budgets/${day.id}`)).totals.toPay).toBe(0);
});

test('the approver is warned, counting what else is waiting', async () => {
  await budget({ lines: [line(100)] });
  await col('users').insertOne({ id: 'u_admin2', schoolId: S, name: 'Second', role: 'admin', roles: ['admin'], isActive: true });
  good(await put('/expenses/approval-rules', { version: null, steps: [{ assigneeType: 'role', assigneeValue: 'admin', minAmount: 0 }] }));
  const a = await spend(60), b = await spend(60);
  for (const x of [a, b]) expect((await get(`/expenses/bills/${x.id}`)).overBudget).toEqual([expect.objectContaining({ after: 120, over: 20 })]);
  const u = (await get('/budgets'))[0];
  expect(u.totals).toMatchObject({ waiting: 120, left: 100 });
});

test('reports: income less expenses, the months add up, and match Overview', async () => {
  await col('payments').insertMany([{ id: 'f1', amount: 1000, paidAt: '2026-09-30T12:00:00.000Z' }, { id: 'f2', amount: 500.55, paidAt: '2026-10-01T12:00:00.000Z' }, { id: 'f3', amount: 9, paidAt: '2026-10-02T12:00:00.000Z', openingBalance: true }].map(p => ({ schoolId: S, method: 'cash', ...p })));
  good(await post('/income/other', { amount: 40, method: 'cash', categoryId: 'donations', receivedFrom: 'PTA', paidAt: '2026-10-10' }));
  await spend(300, paidNow(null, '2026-10-05'));
  await col('payroll').insertOne(salary('a', '2026-09', 'paid', { paidAt: '2026-10-01T12:00:00.000Z' }));
  const q = '?dateFrom=2026-09-10&dateTo=2026-10-31', r = await get(`/reports/money${q}`);
  expect(r.income).toMatchObject({ fees: 1500.55, other: 40, total: 1540.55, otherByCategory: [{ categoryId: 'donations', amount: 40 }] });
  expect(r).toMatchObject({ expenses: { payroll: 800, expenses: 300, total: 1100 }, left: 440.55, names: { income: { donations: 'Donations and grants' } } });
  expect(r.months).toEqual([{ month: '2026-09', in: 1000, out: 0, left: 1000 }, { month: '2026-10', in: 540.55, out: 1100, left: -559.45 }]);
  expect((await get(`/expenses/overview${q}`)).totals.total).toBe(r.expenses.total);
  expect((await get('/reports/money')).months).toBeNull();
  expect((await get('/reports/money?dateFrom=2020-01-01&dateTo=2026-10-31')).months).toBeNull(); // too long to show by month
  expect(await get(`/reports/paid-to${q}`)).toEqual({ rows: [{ name: 'Kamau', saved: false, amount: 300, payments: 1 }], total: 300 });
  await col('academic_years').insertMany([{ id: 'y', schoolId: S, name: '2026', startDate: '2026-01-05', endDate: '2026-11-30', terms: [{ id: 't1', name: 'Term 1', startDate: '2026-01-05', endDate: '2026-04-01' }, { id: 't2', name: 'Term 2' }] }, { id: 'yb', schoolId: B, name: 'B', startDate: '2026-01-05', endDate: '2026-11-30' }]);
  expect((await get('/reports/periods')).map(p => p.label)).toEqual(['Year 2026', 'Term 1, 2026']);
});

test('who owes the school, by how late; who the school owes', async () => {
  const today = new Date().toISOString().slice(0, 10), ago = n => new Date(Date.now() - n * 864e5).toISOString().slice(0, 10);
  await col('students').insertMany([{ id: 's1', schoolId: S, firstName: 'Amina', lastName: 'Ali', classId: 'c', status: 'active' }, { id: 's2', schoolId: S, firstName: 'Ben', lastName: 'Bo', className: 'Year 5', status: 'transferred' }]);
  await col('classes').insertOne({ id: 'c', schoolId: S, name: 'Year 4' });
  const inv = (id, studentId, balance, dueDate, status = 'unpaid') => ({ id, schoolId: S, studentId, studentName: 'old name', balance, dueDate, status });
  await col('invoices').insertMany([inv('1', 's1', 100, today), inv('2', 's1', 200, ago(30)), inv('3', 's1', 50, ago(31)), inv('4', 's2', 500, new Date(Date.now() - 91 * 864e5)), inv('5', 's2', 999, ago(5), 'voided'), inv('6', 's2', 999, ago(5), 'draft'), inv('7', 's2', 0, ago(5), 'paid')]);
  await col('income_invoices').insertOne({ id: 'e', schoolId: S, customerId: 'k', customerName: 'Church', balance: 70, dueDate: null, status: 'partial' });
  const us = await get(`/reports/owed-to-school?today=${today}`);
  expect(us.rows).toEqual([
    expect.objectContaining({ kind: 'fees', name: 'Ben Bo', className: 'Year 5', studentStatus: 'transferred', older: 500, total: 500 }),
    expect.objectContaining({ name: 'Amina Ali', className: 'Year 4', notDue: 100, d30: 200, d60: 50, total: 350, count: 3 }),
    expect.objectContaining({ kind: 'extra', name: 'Church', notDue: 70 }),
  ]);
  expect(us.totals).toMatchObject({ total: 920, count: 5 });

  await spend(90, { dueDate: '2026-10-06' }); await spend(10); await spend(33, { payeeName: 'Other', ...paidNow() });
  await col('payroll').insertMany([salary('a', '2026-10', 'confirmed'), salary('b', '2026-10', 'draft')]);
  const we = await get('/reports/owed-by-school');
  expect(we.rows).toEqual([expect.objectContaining({ name: 'Kamau', total: 100, notDue: 10, count: 2 })]);
  expect(we.salaries).toEqual({ amount: 800, staff: 1 });
  expect(we.deductions).toEqual([{ payPeriod: '2026-10', amount: 275 }]); // 200 held back, and the school's own NSSF 60 and levy 15
  expect(we.total).toBe(1175);
});

describe('bank matching', () => {
  let bank, cash;
  const statement = (q = '') => get(`/accounts/${bank.id}/statement?dateTo=2026-10-31${q}`);
  beforeEach(async () => {
    [bank, cash] = [good(await post('/accounts', { name: 'Bank', type: 'bank', openingBalance: 1000, openingDate: '2026-09-20' })), good(await post('/accounts', { name: 'Cash', type: 'cash', openingBalance: 100, openingDate: '2026-09-20' }))];
    const { version } = await get('/accounts');
    good(await put('/accounts/method-rule', { method: 'bank_transfer', accountId: bank.id, from: '2026-10-01', version }));
    await col('payments').insertMany([{ id: 'early', amount: 1, method: 'bank_transfer', paidAt: '2026-09-25T12:00:00.000Z' }, { id: 'f1', amount: 500, method: 'bank_transfer', paidAt: '2026-10-02T12:00:00.000Z', studentName: 'Amina' }, { id: 'f2', amount: 60, method: 'bank_transfer', accountId: cash.id, paidAt: '2026-10-02T12:00:00.000Z' }, { id: 'f3', amount: 30, method: 'cash', accountId: bank.id, paidAt: '2026-09-28T12:00:00.000Z' }].map(p => ({ schoolId: S, ...p })));
    await spend(200, paidNow(bank.id));
    good(await post('/transfers', { fromAccountId: bank.id, toAccountId: cash.id, amount: 70, date: '2026-10-08' }));
    await col('payroll').insertOne(salary('a', '2026-09', 'paid', { paidAt: '2026-10-03T12:00:00.000Z', paidAccountId: bank.id }));
  });

  test('every line, with a running balance that ends on the account\'s balance', async () => {
    const s = await statement();
    expect(s.rows.map(r => [r.kind, r.amount, r.balance])).toEqual([['fees', 30, 1030], ['fees', 500, 1530], ['payroll', -800, 730], ['expense', -200, 530], ['transferOut', -70, 460]]);
    expect(s.closing).toBe((await get('/accounts')).accounts.find(a => a.id === bank.id).balance);
    const c = await get(`/accounts/${cash.id}/statement?dateTo=2026-10-31`);
    expect(c.closing).toBe((await get('/accounts')).accounts.find(a => a.id === cash.id).balance);
  });

  test('ticks: kept, undone, refused when the line changed, and dropped if it changes later', async () => {
    const tick = (lines, on = true) => put(`/accounts/${bank.id}/ticks`, { on, lines });
    let { rows } = await statement();
    const fee = rows.find(r => r.key === 'fee:f1'), early = rows.find(r => r.key === 'fee:f3');
    expect((await tick([{ key: fee.key, amount: 499 }])).status).toBe(409);
    expect((await tick([{ key: 'fee:f2', amount: 60 }])).status).toBe(409); // in the other account
    good(await tick([fee])); good(await tick([fee]));
    expect(await col('finance_ticks').countDocuments({ schoolId: S })).toBe(1);
    let s = await statement('&dateFrom=2026-10-01');
    expect(s).toMatchObject({ opening: 1030, closing: 460, statementShouldSay: 1500, notTicked: 4 });
    expect(s.rows[0]).toMatchObject({ key: early.key, earlier: true }); // still unticked from before the period
    await col('payments').updateOne({ id: 'f1' }, { $set: { amount: 501 } });
    expect((await statement()).rows.find(r => r.key === 'fee:f1').ticked).toBe(false);
    await col('payments').updateOne({ id: 'f1' }, { $set: { amount: 500 } });
    good(await tick([fee], false));
    ({ rows } = await statement());
    expect(rows.every(r => !r.ticked)).toBe(true);
    good(await tick(rows));
    s = await statement();
    expect(s.statementShouldSay).toBe(s.closing);
  });
});
