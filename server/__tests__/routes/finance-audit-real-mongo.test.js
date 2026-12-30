/* ============================================================
   Finance as a whole (v5.334.0): every route of the module, two schools with
   full books, on an in-memory MongoDB with the real routes and permission checks.
     - no route reads, names or changes anything of the other school, whatever
       id is asked for or sent. New routes are covered by themselves: the list
       comes from the routers, and one with no body here fails the first test
     - families and staff without the row are refused everywhere
     - the overview, the reports and the account balances agree with each other
     - undoing a refund, deleting learners who paid, and a Paybill two schools claim
   ============================================================ */
'use strict';

let mockUser;
jest.mock('../../middleware/auth', () => ({ ...jest.requireActual('../../middleware/auth'), authMiddleware: (req, _res, next) => { req.jwtUser = { ...mockUser }; next(); } }));
jest.mock('../../middleware/plan', () => ({ ...jest.requireActual('../../middleware/plan'), planGate: () => (_q, _s, n) => n() }));
jest.mock('../../middleware/module-gate', () => ({ ...jest.requireActual('../../middleware/module-gate'), moduleGate: () => (_q, _s, n) => n() }));
jest.mock('../../services/audit', () => ({ log: jest.fn(async () => {}) }));
jest.mock('../../utils/notify-students', () => ({ ...jest.requireActual('../../utils/notify-students'), notifyGuardiansForStudents: jest.fn(async () => {}) }));
jest.mock('../../utils/notify-dispatch', () => ({ ...jest.requireActual('../../utils/notify-dispatch'), createSystemMessage: jest.fn(async () => {}), dispatchNotification: jest.fn(async () => {}) }));

const fs = require('fs');
const path = require('path');
const { MongoMemoryReplSet } = require('mongodb-memory-server');
const mongoose = require('mongoose');
const express = require('express');
const supertest = require('supertest');
const { invalidatePermCache } = require('../../middleware/rbac');

const S = 'sch_a', B = 'sch_b', D = '2026-10-01', AT = `${D}T12:00:00.000Z`, SECRET = 'ZSECRET';
const FILES = ['finance', 'finance-corrections', 'finance-income', 'finance-expenses', 'finance-budgets', 'finance-reports', 'finance-statements'];
const ROUTERS = FILES.map(f => require(`../../routes/${f}`));
const ROUTES = ROUTERS.flatMap(r => r.stack.filter(l => l.route).flatMap(l => Object.keys(l.route.methods).map(m => [m, l.route.path])));
let mongo, api, before;
const col = c => mongoose.connection.db.collection(c);
const as = (role, extra = {}) => { mockUser = { userId: `u_${role}`, schoolId: S, role, roles: [role], ...extra }; };
const call = (m, p, body) => (m === 'get' ? api.get(`/api/finance${p}`) : api[m](`/api/finance${p}`).send(body || {}));
const good = r => { if (r.status >= 300) throw new Error(`${r.status} ${JSON.stringify(r.body)}`); return r.body.data; };
const get = async p => good(await call('get', p));
const post = async (p, b) => good(await call('post', p, b));
const everything = async schoolId => {
  const names = (await mongoose.connection.db.listCollections().toArray()).map(c => c.name).sort();
  return JSON.stringify((await Promise.all(names.filter(c => c !== 'counters').map(async c => [c, await col(c).find(c === 'schools' ? { id: schoolId } : { schoolId }).sort({ _id: 1 }).toArray()]))).filter(([, rows]) => rows.length));
};

/** Full books of one school. Ids start with `k`; every name is `n`. */
const books = (schoolId, k, n) => {
  const d = (id, more) => ({ schoolId, id: `${k}${id}`, name: n, _v: 1, createdAt: AT, ...more });
  return {
    students: [d('stu', { firstName: n, lastName: 'Child', admissionNumber: `${k}ADM1`, status: 'active', parentName: n, parentPhone: '0700000009' })],
    invoices: [d('inv', { invoiceNumber: 'INV-1', studentId: `${k}stu`, studentName: n, title: n, lineItems: [{ description: n, quantity: 1, unitPrice: 1000 }], total: 1000, subtotal: 1000, amountPaid: 400, balance: 600, status: 'partial', dueDate: D, currency: 'KES' })],
    payments: [d('pay', { invoiceId: `${k}inv`, studentId: `${k}stu`, studentName: n, receiptNumber: 'RCP-1', amount: 400, method: 'cash', paidAt: AT })],
    mpesa_transactions: [d('txn', { type: 'c2b', status: 'completed', mpesaReceiptNumber: 'QWE1234567', amount: 90, phone: '0700000009', accountRef: n })],
    fee_structures: [d('fs', { items: [] })], discount_policies: [d('dp', { tiers: [] })],
    finance_items: [d('item', { unitPrice: 5, active: true })], finance_customers: [d('cus', { phone: '0700000009', active: true })], finance_suppliers: [d('sup', { active: true })],
    finance_accounts: [d('acc', { type: 'bank', openingBalance: 0, openingDate: '2026-01-01', active: true }), d('acc2', { name: `${n}2`, type: 'cash', openingBalance: 0, openingDate: '2026-01-01', active: true })],
    finance_transfers: [d('tr', { fromAccountId: `${k}acc`, toAccountId: `${k}acc2`, fromName: n, toName: n, amount: 7, date: D })],
    income_invoices: [d('xi', { invoiceNumber: 'EXT-1', customerId: `${k}cus`, customerName: n, title: n, lineItems: [{ description: n, quantity: 1, unitPrice: 50 }], total: 50, amountPaid: 20, balance: 30, status: 'partial', invoiceDate: D, dueDate: D })],
    income_receipts: [d('ir', { kind: 'invoice', invoiceId: `${k}xi`, receiptNumber: 'OR-1', receivedFrom: n, amount: 20, method: 'cash', paidAt: AT })],
    expenses: [d('exp', { expenseNumber: 'EXP-1', payeeName: n, title: n, date: D, lineItems: [{ categoryId: 'office', amount: 60 }], total: 60, amountPaid: 10, balance: 50, status: 'partial' }), d('wait', { expenseNumber: 'EXP-2', payeeName: n, title: n, date: D, lineItems: [{ categoryId: 'office', amount: 5 }], total: 5, amountPaid: 0, balance: 5, status: 'pending', approval: { steps: [], at: 0, log: [] } })],
    expense_payments: [d('ep', { invoiceId: `${k}exp`, expenseNumber: 'EXP-1', payeeName: n, title: n, receiptNumber: 'PV-1', amount: 10, method: 'cash', paidAt: AT, accountId: `${k}acc2` })],
    budgets: [d('bud', { kind: 'activity', dateFrom: '2026-01-01', dateTo: '2026-12-31', active: true, lines: [{ categoryId: 'office', amount: 500 }] })],
    finance_statements: [d('st', { accountId: `${k}acc`, fileName: n, uploadedBy: `${k}usr`, dateFrom: D, dateTo: D, lines: 1, removedAt: null, unread: [] })],
    finance_statement_lines: [d('sl', { statementId: `${k}st`, accountId: `${k}acc`, row: 1, date: D, amount: 90, left: 90, text: n, reference: 'QWE1234567', mark: `${k}m`, status: 'draft' })],
    finance_ticks: [d('tick', { accountId: `${k}acc`, key: `fee:${k}pay`, amount: 400 })],
    inventory_items: [d('stock', { itemCode: n })], inventory_requisitions: [d('req', { itemName: n, status: 'approved', inFinance: true, expenseId: null, quantity: 1, requesterName: n })],
    payroll: [d('sal', { staffId: 's', staffName: n, payPeriod: '2026-09', status: 'paid', paidAt: AT, paidAccountId: `${k}acc`, netSalary: 30, grossSalary: 40 })],
    users: [d('usr', { email: `${k}@x.io`, role: 'admin', roles: ['admin'], isActive: true })],
  };
};

const why = { reason: 'Wrong entry' }, money = { amount: 5, method: 'cash', paidAt: D };
const inv = { customerName: 'X', title: 'T', invoiceDate: D, lineItems: [{ description: 'x', quantity: 1, unitPrice: 5 }] };
const bill = { payeeName: 'P', title: 'T', date: D, lineItems: [{ description: '', categoryId: 'office', amount: 5 }] };
const V = { version: 1 };
/** For every route with an id in its address: the ids of the other school to try, and a body that is right in itself. */
const BY_ID = {
  'delete /discount-policies/:id': ['dp'], 'delete /fee-structures/:id': ['fs'], 'delete /invoices/:id': ['inv'],
  'put /discount-policies/:id': ['dp', { name: 'Two children', tiers: [{ nthChild: 2, discountPct: 5 }] }], 'put /fee-structures/:id': ['fs', { name: 'Term fees', items: [{ description: 'x', name: 'x', amount: 5 }] }],
  'put /invoices/:id': ['inv', { title: 'T', lineItems: [{ description: 'x', quantity: 1, unitPrice: 5 }] }], 'put /invoices/:id/early-payment': ['inv', { deadline: '2026-12-31', pct: 5 }],
  'post /fee-structures/:id/generate': ['fs', { classIds: ['c'], studentIds: ['zzstu'] }], 'post /invoices/:id/early-payment/confirm': ['inv', {}], 'get /invoices/:id': ['inv'], 'patch /invoices/:id/issue': ['inv'],
  'post /payments/:id/reverse': ['pay', { kind: 'mistake', ...why }], 'post /mpesa-unmatched/:id/match': ['txn', { invoiceId: 'ainv', amount: 5 }], 'post /mpesa-unmatched/:id/match-income': ['txn', { amount: 5, categoryId: 'other', receivedFrom: 'X' }],
  'post /mpesa-unmatched/:id/set-aside': ['txn', why], 'post /mpesa-unmatched/:id/bring-back': ['txn'],
  'put /income/items/:id': ['item', { name: 'I', unitPrice: 1, ...V }], 'put /income/customers/:id': ['cus', { name: 'C', ...V }],
  'get /income/invoices/:id': ['xi'], 'put /income/invoices/:id': ['xi', { ...inv, customerId: 'acus', ...V }], 'post /income/invoices/:id/issue': ['xi', V], 'post /income/invoices/:id/void': ['xi', why],
  'post /income/invoices/:id/payments': ['xi', { ...money, seenBalance: 30 }], 'post /income/receipts/:id/reverse': ['ir', { kind: 'mistake', ...why }],
  'put /accounts/:id': ['acc', { name: 'A', type: 'bank', openingBalance: 0, openingDate: D, ...V }], 'post /transfers/:id/cancel': ['tr', why],
  'get /accounts/:id/statement': ['acc'], 'put /accounts/:id/ticks': ['acc', { on: true, lines: [{ key: 'fee:zzpay', amount: 400 }] }],
  'get /expenses/bills/:id': ['exp'], 'put /expenses/bills/:id': ['exp', { ...bill, ...V }], 'post /expenses/bills/:id/void': ['exp', why], 'post /expenses/bills/:id/payments': ['exp', { ...money, seenBalance: 50 }],
  'post /expenses/bills/:id/decide': ['wait', { decision: 'approve', note: '', ...V }], 'post /expenses/payments/:id/reverse': ['ep', { kind: 'mistake', ...why }],
  'put /expenses/suppliers/:id': ['sup', { name: 'S', ...V }], 'post /expenses/requests/:id/close': ['req', why],
  'get /budgets/:id': ['bud'], 'put /budgets/:id': ['bud', { name: 'B', dateFrom: D, dateTo: D, lines: [{ categoryId: 'office', amount: 5 }], ...V }],
  'get /accounts/:id/statements': ['acc'], 'post /accounts/:id/statements': ['acc', { csv: `Date,Details,Reference,Money in,Money out\n${D},x,R1,5,` }], 'post /accounts/:id/statements/check': ['acc', { csv: `Date,Details,Reference,Money in,Money out\n${D},x,R1,5,` }],
  'get /statements/:id': ['st'], 'post /statements/:id/remove': ['st', why], 'post /statements/:id/match': ['st', { lines: [{ id: 'zzsl', v: 1, keys: ['fee:zzpay'] }] }], 'post /statements/:id/plan': ['st', { lines: [{ id: 'zzsl', v: 1 }], plan: null }], 'post /statements/:id/leave-out': ['st', { lines: [{ id: 'zzsl', v: 1 }], ...why }],
  'post /statement-lines/:id/confirm': ['sl', { v: 1, plan: { do: 'other', categoryId: 'other', amount: 5, receivedFrom: 'x' } }], 'post /statement-lines/:id/reopen': ['sl', { v: 1 }],
};

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(mongo.getUri(), { dbName: 'finance_audit' });
  const app = express().use(express.json());
  for (const r of ROUTERS) app.use('/api/finance', r);
  for (const f of ['students', 'settings', 'mpesa', 'parent-portal', 'student-portal', 'analytics']) app.use(`/api/${f}`, require(`../../routes/${f}`));
  api = supertest(app);
}, 180000);
afterAll(async () => { await mongoose.disconnect(); if (mongo) await mongo.stop(); });

beforeEach(async () => {
  as('admin');
  for (const { name } of await mongoose.connection.db.listCollections().toArray()) await col(name).deleteMany({});
  for (const [id, k, n] of [[S, 'a', 'Alpha'], [B, 'zz', SECRET]]) {
    for (const [c, docs] of Object.entries(books(id, k, n))) await col(c).insertMany(docs);
    await col('finance_config').insertOne({ id: `${k}cfg`, schoolId: id, _v: 1, methodRules: [{ method: 'cash', accountId: `${k}acc2`, from: '2026-01-01' }], ...(id === B ? { invoiceNotes: SECRET, paymentDetails: SECRET } : {}) });
  }
  await col('schools').insertMany([S, B].map(id => ({ id, name: id === B ? SECRET : id, plan: 'enterprise', currency: 'KES', country: 'KE', fullFinance: { enabled: true } })));
  const all = ['read', 'create', 'update', 'delete'];
  await col('role_permissions').insertOne({ schoolId: B, roleKey: 'admin', permissions: { settings: all } });
  await col('role_permissions').insertMany([['admin', { finance: all, finance__early_payment: all, students: all, settings: all, analytics: ['read'] }], ['teacher', { students: ['read'] }], ['bursar', { finance: all }],
    ...['parent', 'guardian', 'student'].map(r => [r, { finance: all, finance__income: all, finance__accounts: all, finance__expenses: all, finance__reports: all }])].map(([roleKey, permissions]) => ({ schoolId: S, roleKey, permissions })));
  await col('custom_roles').insertOne({ schoolId: S, key: 'bursar', label: 'Bursar' });
  invalidatePermCache(S); invalidatePermCache(B);
  before = await everything(B);
});
afterEach(async () => { expect(await everything(B)).toBe(before); });

test('every route with an id has a case here', () => {
  expect(ROUTES.length).toBeGreaterThan(100);
  expect(ROUTES.filter(([, p]) => p.includes(':')).map(([m, p]) => `${m} ${p}`).filter(r => !BY_ID[r])).toEqual([]);
});

test('an Admin asking for a record of another school by its id gets nothing, on every route', async () => {
  const seen = [];
  for (const [route, [id, body]] of Object.entries(BY_ID)) {
    const [m, p] = route.split(' ');
    const r = await call(m, p.replace(':id', `zz${id}`), body);
    expect([route, JSON.stringify(r.body).includes(SECRET)]).toEqual([route, false]);
    if (r.status !== 404) seen.push([route, r.status, JSON.stringify(r.body).slice(0, 160)]);
  }
  // One write that finds nothing of theirs to change, and the list of an account that is not theirs: empty.
  expect(seen).toEqual([['post /income/invoices/:id/issue', 400, expect.any(String)], ['post /transfers/:id/cancel', 400, expect.any(String)], ['post /expenses/requests/:id/close', 409, expect.any(String)], ['get /accounts/:id/statements', 200, expect.stringContaining('"data":[]')]]);
});

test('the same routes do find the school\'s own record, so the case above proves something', async () => {
  const lost = [];
  for (const [route, [id, body]] of Object.entries(BY_ID)) {
    const [m, p] = route.split(' ');
    const sent = body && JSON.parse(JSON.stringify(body).replace(/zz/g, 'a'));
    for (const [c, docs] of Object.entries(books(S, 'a', 'Alpha'))) { await col(c).deleteMany({ schoolId: S }); await col(c).insertMany(docs); } // an earlier route may have removed it
    const r = await call(m, p.replace(':id', `a${id}`), sent);
    if ([404, 422, 500].includes(r.status)) lost.push([route, r.status, JSON.stringify(r.body).slice(0, 200)]);
  }
  expect(lost).toEqual([]);
});

test('no list, total, report or search shows the other school', async () => {
  const q = `?search=${SECRET}&dateFrom=2026-01-01&dateTo=2026-12-31&all=1`;
  for (const [, p] of ROUTES.filter(([m, p]) => m === 'get' && !p.includes(':'))) for (const more of ['', q]) {
    const r = await call('get', p + more);
    expect([p, r.status, JSON.stringify(r.body).includes(SECRET), /zz(stu|inv|acc|exp|bud|cus|sup)/.test(JSON.stringify(r.body))]).toEqual([p, expect.any(Number), false, false]);
    expect([p, r.status < 500]).toEqual([p, true]);
  }
});

test('ids of the other school inside a request are refused, and nothing is saved', async () => {
  const mine = await everything(S);
  const tries = [
    ['post', '/payments', { invoiceId: 'zzinv', amount: 5, method: 'cash' }], ['post', '/payments', { invoiceId: 'ainv', amount: 5, method: 'cash', accountId: 'zzacc' }],
    ['post', '/payments/apay/reverse', { kind: 'refund', ...why, ...money, stillOwed: true, accountId: 'zzacc' }],
    ['post', '/mpesa-unmatched/atxn/match', { invoiceId: 'zzinv', amount: 5 }], ['post', '/mpesa-unmatched/atxn/match-income', { invoiceId: 'zzxi', amount: 5, seenBalance: 30 }],
    ['post', '/income/items', { name: 'I', unitPrice: 1, stockItemId: 'zzstock' }], ['post', '/income/customers', { name: 'C', studentId: 'zzstu' }],
    ['post', '/income/invoices', { ...inv, customerId: 'zzcus' }], ['post', '/income/other', { ...money, categoryId: 'other', receivedFrom: 'x', accountId: 'zzacc' }],
    ['put', '/accounts/method-rule', { method: 'cash', accountId: 'zzacc', from: D, ...V }], ['post', '/transfers', { fromAccountId: 'aacc', toAccountId: 'zzacc', amount: 5, date: D }], ['post', '/transfers', { fromAccountId: 'zzacc', toAccountId: 'aacc', amount: 5, date: D }],
    ['post', '/expenses/bills', { ...bill, supplierId: 'zzsup' }], ['post', '/expenses/bills', { ...bill, budgetId: 'zzbud' }], ['post', '/expenses/bills', { ...bill, requisitionId: 'zzreq' }], ['post', '/expenses/bills', { ...bill, payment: { method: 'cash', accountId: 'zzacc' } }],
    ['put', '/expenses/approval-rules', { steps: [{ assigneeType: 'user', assigneeValue: 'zzusr', minAmount: 0 }], ...V }],
    ['post', '/statements/ast/match', { lines: [{ id: 'asl', v: 1, keys: ['fee:zzpay'] }] }], ['post', '/statements/ast/match', { lines: [{ id: 'zzsl', v: 1, keys: ['fee:apay'] }] }],
    ...[{ do: 'fee', invoiceId: 'zzinv', seenBalance: 600 }, { do: 'invoice', invoiceId: 'zzxi', seenBalance: 30 }, { do: 'transfer', otherAccountId: 'zzacc' }].map(plan => ['post', '/statement-lines/asl/confirm', { v: 1, anyway: true, plan: { ...plan, amount: 5 } }]),
    ['put', '/accounts/aacc/ticks', { on: true, lines: [{ key: 'fee:zzpay', amount: 400 }] }],
  ];
  const taken = [];
  for (const [m, p, body] of tries) { const r = await call(m, p, body); if (r.status < 400 || r.status >= 500 || JSON.stringify(r.body).includes(SECRET)) taken.push([p, body, r.status, r.body]); }
  expect(taken).toEqual([]);
  expect((await everything(S))).toBe(mine);
});

test('families are refused everywhere, even with the boxes ticked; staff without the row too', async () => {
  const strict = ROUTES.filter(([, p]) => !['/income', '/accounts', '/transfers', '/expenses', '/budgets', '/reports', '/statements', '/statement-lines', '/mpesa-unmatched', '/full-finance'].every(x => !p.startsWith(x)));
  for (const role of ['parent', 'guardian', 'student', 'teacher']) {
    as(role);
    for (const [m, p] of ROUTES) expect([role, m, p, (await call(m, p.replace(':id', 'x'), {})).status]).toEqual([role, m, p, 403]);
  }
  as('bursar'); // every general Finance right, none of the new rows
  const open = [];
  for (const [m, p] of strict) if ((await call(m, p.replace(':id', 'x'), {})).status !== 403) open.push(`${m} ${p}`);
  // Names only, the bills a person is asked to approve, and M-Pesa payments for whoever records fees.
  expect(open.sort()).toEqual(['get /accounts/options', 'get /expenses/approvals', 'get /expenses/approvals/mine', 'get /expenses/bills/:id', 'get /expenses/settings', 'get /mpesa-unmatched',
    'post /expenses/bills/:id/decide', 'post /mpesa-unmatched/:id/bring-back', 'post /mpesa-unmatched/:id/match', 'post /mpesa-unmatched/:id/set-aside'].sort());
});

test('fees, income, expenses, salaries and transfers add up the same everywhere', async () => {
  const agree = async (income, spent) => {
    const range = '?dateFrom=2026-01-01&dateTo=2026-12-31';
    const [inc, exp, acc, rep] = await Promise.all([get(`/income${range}`), get(`/expenses${range}`), get('/accounts'), get(`/reports/money${range}`)]);
    expect([inc.totals.total, exp.totals.total]).toEqual([income, spent]);
    expect(acc.total).toBe(income - spent - (acc.notInAccount.amount - acc.spentNotInAccount.amount));
    expect(JSON.stringify(rep)).toContain(String(income));
    let lines = 0;
    for (const a of acc.accounts) { const st = await get(`/accounts/${a.id}/statement`); expect([a.id, st.closing]).toEqual([a.id, a.balance]); lines += st.closing; }
    expect(lines).toBe(acc.total);
    return acc;
  };
  await agree(420, 40); // 400 fees + 20 extra; 10 expense + 30 salaries
  await post('/payments', { invoiceId: 'ainv', amount: 100, method: 'mpesa', paidAt: D, accountId: 'aacc' });
  await post('/income/other', { amount: 50, method: 'cash', paidAt: D, categoryId: 'other', receivedFrom: 'Hall' });
  const spent = await post('/expenses/bills', { ...bill, payment: { method: 'cash', paidAt: D, accountId: 'aacc2' } });
  await post('/transfers', { fromAccountId: 'aacc2', toAccountId: 'aacc', amount: 200, date: D });
  await agree(570, 45);
  const { payments: [p] } = await get(`/expenses/bills/${spent.id}`);
  await post(`/expenses/payments/${p.id}/reverse`, { kind: 'mistake', ...why });
  await post('/payments/apay/reverse', { kind: 'refund', ...why, amount: 150, method: 'cash', paidAt: D, stillOwed: false, accountId: 'aacc2' });
  await agree(420, 40);
});

describe('a refund entered by mistake', () => {
  const undo = (p, id) => call('post', `${p}/${id}/reverse`, { kind: 'mistake', reason: 'Never given back' });
  const refund = (p, id, amount, stillOwed) => post(`${p}/${id}/reverse`, { kind: 'refund', reason: 'Left', amount, stillOwed, method: 'cash', paidAt: D, accountId: 'aacc2' });
  test.each([['/payments', 'pay', 'payments', 'invoices', 'inv', 400], ['/income/receipts', 'ir', 'income_receipts', 'income_invoices', 'xi', 20], ['/expenses/payments', 'ep', 'expense_payments', 'expenses', 'exp', 10]])('%s: undone once, and everything is as before', async (p, id, c, owner, ownerId, amount) => {
    const parts = async () => [(await get('/accounts')).total, (await get('/income')).totals, (await get('/expenses')).totals, ...['amountPaid', 'balance', 'status'].map((o => k => o[k])(await col(owner).findOne({ id: `a${ownerId}` })))];
    const start = await parts();
    for (const stillOwed of [true, false]) {
      const { reversal } = await refund(p, `a${id}`, amount / 2, stillOwed);
      expect(await parts()).not.toEqual(start);
      const rs = await Promise.all([undo(p, reversal.id), undo(p, reversal.id)]);
      expect(rs.map(r => r.status).sort()[0]).toBe(201);
      expect(rs.filter(r => r.status === 201)).toHaveLength(1);
      expect(await parts()).toEqual(start);
      expect((await undo(p, reversal.id)).status).toBe(400);
    }
    // The payment counts in full again, so all of it can be refunded or reversed.
    good(await undo(p, `a${id}`));
    expect((await col(c).find({ schoolId: S }).toArray()).reduce((s, r) => s + r.amount, 0)).toBe(0);
  });
  test('a deposit goes back to being held, and a payment made since is never counted on top', async () => {
    await col('invoices').updateOne({ id: 'ainv' }, { $set: { lineItems: [{ description: 'Deposit', quantity: 1, unitPrice: 1000, refundable: true }] } });
    const { reversal } = await refund('/payments', 'apay', 100, false);
    expect((await get('/income')).totals.deposits).toBe(300);
    good(await undo('/payments', reversal.id));
    expect((await get('/income')).totals).toMatchObject({ deposits: 400, fees: 0 });
    const again = await refund('/payments', 'apay', 400, true);
    await post('/payments', { invoiceId: 'ainv', amount: 1000, method: 'cash', paidAt: D });
    const r = await undo('/payments', again.reversal.id);
    expect([r.status, r.body.error.message]).toEqual([400, expect.stringContaining('paid again')]);
  });
});

test('parents, students and leadership charts show what still stands, for their own school only', async () => {
  const child = more => ({ ...books(S, 'a', 'Alpha').invoices[0], _id: undefined, ...more });
  await col('invoices').insertMany([child({ id: 'void', invoiceNumber: 'V', status: 'voided', balance: 7777, total: 7777 }), child({ id: 'draft', invoiceNumber: 'DR', status: 'draft', balance: 8888, total: 8888 })].map(({ _id, ...d }) => d));
  const { reversal } = await post('/payments/apay/reverse', { kind: 'refund', ...why, amount: 100, method: 'cash', paidAt: D, stillOwed: true });
  const parent = async p => { as('parent', { studentIds: ['astu'] }); const r = await api.get(`/api/parent-portal${p}`); as('admin'); return r; };
  const fees = async () => good(await parent('/fees/astu'));
  expect(await fees()).toMatchObject({ balance: 700, totalBilled: 1000, invoices: [{ id: 'ainv' }], receipts: [{ id: 'apay', amount: 400, refundedAmount: 100 }] });
  await post(`/payments/${reversal.id}/reverse`, { kind: 'mistake', ...why });
  const after = await fees();
  expect(after).toMatchObject({ balance: 600, receipts: [{ id: 'apay', amount: 400, refundedAmount: 0 }] });
  expect(after.receipts).toHaveLength(1);
  for (const p of ['/fees/zzstu', '/dashboard/zzstu', '/receipts/zzpay', `/receipts/${reversal.id}`]) expect([p, (await parent(p)).status >= 403]).toEqual([p, true]);
  expect(good(await parent('/receipts/apay')).receipt).toMatchObject({ amount: 400, refundedAmount: 0 });
  // Even a login that somehow names a learner of another school reads nothing of theirs.
  as('parent', { studentIds: ['zzstu'] });
  for (const p of ['/fees/zzstu', '/receipts/zzpay']) expect(JSON.stringify((await api.get(`/api/parent-portal${p}`)).body)).not.toContain('RCP-1');
  as('student', { studentId: 'astu' });
  const own = JSON.stringify(good(await api.get('/api/student-portal/dashboard')));
  expect(own).toContain('600');
  expect(own).not.toMatch(/7777|8888|ZSECRET/);
  as('admin');
  const series = JSON.stringify(good(await api.get('/api/analytics/series?dateFrom=2026-09-01&dateTo=2026-10-31&since=2026-09-01&until=2026-10-31')));
  expect(series).not.toMatch(/7777|8888|800/);
});

test('learners who paid cannot be deleted while the school keeps its accounts here', async () => {
  await col('students').insertOne({ schoolId: S, id: 'free', firstName: 'No', lastName: 'Fees' });
  const purge = ids => api.delete('/api/students/purge').send({ ids });
  const r = await purge(['astu', 'free']);
  expect([r.status, r.body.error.message]).toEqual([400, expect.stringContaining('Alpha Child paid school fees')]);
  expect(await col('students').countDocuments({ schoolId: S })).toBe(2);
  good(await purge(['free']));
  expect((await purge(['zzstu'])).status).toBe(404);
  await col('schools').updateOne({ id: S }, { $set: { fullFinance: null } }); // as before for every other school
  good(await purge(['astu']));
  expect(await col('payments').countDocuments({ schoolId: S })).toBe(0);
});

test('one Paybill, one school', async () => {
  const save = shortCode => api.put('/api/settings/school').send({ mpesa: { shortCode } });
  const paid = TransID => api.post('/api/mpesa/c2b/confirmation').send({ TransID, TransAmount: '600', BusinessShortCode: '555111', BillRefNumber: 'INV-1', MSISDN: '254700000001' });
  const landed = async id => { for (let i = 0; i < 40; i++) { if (await col('payments').findOne({ mpesaCode: id })) return true; await new Promise(r => setTimeout(r, 50)); } return false; };
  await col('schools').insertOne({ id: 'sch_demo_1', isDemo: true, mpesa: { shortCode: '555111' } }); // a trial neither blocks nor receives
  good(await save(' 555111 '));
  await paid('AAA1111111');
  expect(await landed('AAA1111111')).toBe(true);
  expect(await col('payments').findOne({ mpesaCode: 'AAA1111111' })).toMatchObject({ schoolId: S, invoiceId: 'ainv', amount: 600 });
  // The other school cannot take the number…
  as('admin', { schoolId: B });
  expect((await save('555111')).body.error.code).toBe('PAYBILL_IN_USE');
  // …and if both already have it, the money is given to neither.
  await col('schools').updateOne({ id: B }, { $set: { mpesa: { shortCode: '555111' } } });
  before = await everything(B);
  await paid('BBB1111111');
  await new Promise(r => setTimeout(r, 600));
  expect(await col('payments').countDocuments({ mpesaCode: 'BBB1111111' })).toBe(0);
  expect(await col('mpesa_transactions').countDocuments({ mpesaReceiptNumber: 'BBB1111111' })).toBe(0);
});

test('deleting a school takes every record Finance, payroll and stock keep', () => {
  const read = f => fs.readFileSync(path.join(__dirname, '../..', f), 'utf8');
  const platform = read('routes/platform.js'), list = platform.slice(platform.indexOf('const TENANT_COLS'), platform.indexOf('function _tenantQuery'));
  const files = [...FILES.map(f => `routes/${f}.js`), 'routes/mpesa.js', 'routes/hr.js', 'routes/inventory.js', ...fs.readdirSync(path.join(__dirname, '../../utils')).filter(f => /^(finance|income|expense|budget|money|account|statement|payment|invoice|fee|mpesa|transfers|purchase|learner)/.test(f)).map(f => `utils/${f}`)];
  const used = new Set(files.flatMap(f => [...read(f).matchAll(/(?:tenantModel|_model)\(\s*'([a-z_]+)'/g)].map(m => m[1])));
  // Not Finance's own: shared settings of the school, listed apart as a follow-up.
  const shared = ['schools', 'streams', 'custom_roles', 'workflow_configs', 'counters', 'billing_snapshots', 'staff_documents', 'memberships', 'past_result_imports', 'app_migrations'];
  expect([...used].filter(c => !shared.includes(c) && !list.includes(`'${c}'`))).toEqual([]);
});
