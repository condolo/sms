/* ============================================================
   Uploaded bank and M-Pesa statements (v5.333.0): reading a CSV, the draft,
   and confirming its lines. Real routes and real permission checks on an
   in-memory MongoDB. School B must never change.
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
const { notifyGuardiansForStudents } = require('../../utils/notify-students');
const { INDEXES } = require('../../utils/indexes');

const S = 'sch_a', B = 'sch_b';
let mongo, api, before;
const col = c => mongoose.connection.db.collection(c);
const as = (role, extra = {}) => { mockUser = { userId: `u_${role}`, schoolId: S, role, roles: [role], ...extra }; };
const post = (p, body = {}) => api.post(`/api/finance${p}`).send(body);
const good = r => { if (r.status >= 300) throw new Error(`${r.status} ${JSON.stringify(r.body)}`); return r.body.data; };
const msg = r => JSON.stringify(r.body.error);
const MINE = ['finance_accounts', 'finance_statements', 'finance_statement_lines', 'finance_ticks', 'finance_transfers', 'invoices', 'payments', 'income_receipts', 'expenses', 'expense_payments', 'mpesa_transactions'];
const other = async () => JSON.stringify(await Promise.all(MINE.map(c => col(c).find({ schoolId: B }).toArray())));
const upload = async (csv, extra = {}, acc = 'bank') => good(await post(`/accounts/${acc}/statements`, { fileName: 'march.csv', csv, ...extra }));
const open = async id => good(await api.get(`/api/finance/statements/${id}`));
const lineOf = (v, text) => v.lines.find(l => l.text === text);
const confirm = (l, plan = l.plan, more = {}) => { const { text: _t, ...p } = plan; return post(`/statement-lines/${l.id}/confirm`, { v: l.v, plan: p, ...more }); };
const balance = async (id = 'bank') => good(await api.get('/api/finance/accounts')).accounts.find(a => a.id === id).balance;
const HEAD = 'Date,Details,Reference,Money in,Money out,Balance,Admission or invoice number,Category';
const inv = (id, over = {}) => ({ schoolId: S, id, invoiceNumber: `INV-${id}`, studentId: 's1', studentName: 'Amina Yusuf', total: 1000, amountPaid: 0, balance: 1000, status: 'unpaid', currency: 'KES', _v: 1, ...over });

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(mongo.getUri());
  const app = express();
  app.use(express.json({ limit: '10mb' }));
  for (const r of ['finance', 'finance-corrections', 'finance-income', 'finance-expenses', 'finance-budgets', 'finance-reports', 'finance-statements']) app.use('/api/finance', require(`../../routes/${r}`));
  api = supertest(app);
}, 120000);
afterAll(async () => { await mongoose.disconnect(); await mongo.stop(); });

beforeEach(async () => {
  await mongoose.connection.db.dropDatabase();
  for (const c of [...MINE, 'counters', 'finance_config']) { await col(c).insertOne({ _id: 'x' }).catch(() => {}); await col(c).deleteOne({ _id: 'x' }); }
  for (const { col: c, indexes } of INDEXES.filter(i => /^finance_statement|^finance_ticks/.test(i.col))) for (const { key, ...o } of indexes) await col(c).createIndex(key, o);
  invalidatePermCache(S); notifyGuardiansForStudents.mockClear();
  as('admin');
  await col('schools').insertMany([S, B].map(id => ({ id, name: id, fullFinance: { enabled: true } })));
  await col('users').insertMany([{ schoolId: S, id: 'u_admin', name: 'Demo Admin', role: 'admin' }, { schoolId: S, id: 'u_bursar', name: 'Demo Bursar', role: 'bursar' }]);
  await col('role_permissions').insertOne({ schoolId: S, roleKey: 'admin', permissions: { finance: ['read', 'create', 'update', 'delete'] } });
  await col('students').insertMany([{ schoolId: S, id: 's1', firstName: 'Amina', lastName: 'Yusuf', admissionNumber: 'ADM-001' }, { schoolId: S, id: 's2', firstName: 'Ben', lastName: 'Yusuf', admissionNumber: 'ADM-002' }]);
  for (const schoolId of [S, B]) await col('finance_accounts').insertMany([{ schoolId, id: 'bank', name: 'Equity Bank', type: 'bank', openingBalance: 100, openingDate: '2026-03-01', active: true, _v: 1 }, { schoolId, id: 'cash', name: 'Petty cash', type: 'cash', openingBalance: 0, openingDate: '2026-03-01', active: true, _v: 1 }]);
  await col('invoices').insertMany([inv('i1'), inv('i2', { studentId: 's2', studentName: 'Ben Yusuf', total: 500, balance: 500 }), { ...inv('i1'), schoolId: B }]);
  await good(await api.put('/api/finance/full-finance').send({ enabled: true }));
  before = await other();
});
afterEach(async () => { expect(await other()).toBe(before); });

const FILE = `${HEAD}
2026-03-02,Fees Amina,FT1,1000,,1100,ADM-001,
2026-03-03,Bank charge,CH1,,50,1050,,Bank and M-Pesa charges
2026-03-04,Hall hire,FT2,300,,1350,,Hire of hall, bus or grounds
2026-03-05,Unknown,FT3,,70,1280,,
2026-02-20,Old,FT0,9,,,,`.replace('Hire of hall, bus or grounds', '"Hire of hall, bus or grounds"');

test('a draft changes no balance, says what each line could be, and never settles a fee by itself', async () => {
  const check = good(await post('/accounts/bank/statements/check', { csv: FILE }));
  expect(check.summary).toMatchObject({ fresh: 4, early: 1, gaps: [], moneyIn: 1300, moneyOut: 120 });
  expect(await col('finance_statement_lines').countDocuments({})).toBe(0);
  const u = await upload(FILE), v = await open(u.id);
  expect(await balance()).toBe(100);
  expect(await col('payments').countDocuments({})).toBe(0);
  expect(lineOf(v, 'Fees Amina')).toMatchObject({ ready: false, plan: { do: 'fee', invoiceId: 'i1', amount: 1000 } });
  expect(lineOf(v, 'Bank charge')).toMatchObject({ ready: true, plan: { do: 'expense', categoryId: 'bank' } });
  expect(lineOf(v, 'Hall hire')).toMatchObject({ ready: true, plan: { do: 'other', categoryId: 'hire' } });
  expect(lineOf(v, 'Unknown')).toMatchObject({ ready: false, plan: null });
});

test('confirming adds each line once, on its own day, in this account, and ticks it', async () => {
  const u = await upload(FILE), v = await open(u.id);
  for (const t of ['Fees Amina', 'Bank charge', 'Hall hire']) good(await confirm(lineOf(v, t)));
  expect(await balance()).toBe(100 + 1000 - 50 + 300);
  expect(await col('invoices').findOne({ schoolId: S, id: 'i1' })).toMatchObject({ balance: 0, status: 'paid', amountPaid: 1000 });
  expect(await col('payments').findOne({ schoolId: S })).toMatchObject({ amount: 1000, accountId: 'bank', method: 'bank_transfer', reference: 'FT1', paidAt: '2026-03-02T12:00:00.000Z' });
  expect(notifyGuardiansForStudents).toHaveBeenCalledTimes(1);
  const st = good(await api.get('/api/finance/accounts/bank/statement?dateFrom=2026-03-01'));
  expect(st).toMatchObject({ closing: 1350, statementShouldSay: 1350, notTicked: 0 });
  // Sent twice, or by a second person whose screen is old: refused.
  expect((await confirm(lineOf(v, 'Fees Amina'))).status).toBe(409);
  expect(await balance()).toBe(1350);
  // It cannot be unticked behind the upload's back.
  const l = st.rows[0];
  expect((await api.put('/api/finance/accounts/bank/ticks').send({ on: false, lines: [{ key: l.key, amount: l.amount }] })).status).toBe(400);
});

test('two people confirming the same line at the same moment: it is added once', async () => {
  const v = await open((await upload(FILE)).id), l = lineOf(v, 'Hall hire');
  const rs = await Promise.all([confirm(l), confirm(l), confirm(l)]);
  expect(rs.filter(r => r.status === 201)).toHaveLength(1);
  expect(await col('income_receipts').countDocuments({ schoolId: S })).toBe(1);
});

test('the same file again, or one that overlaps, adds nothing twice', async () => {
  await upload(FILE);
  expect(msg(await post('/accounts/bank/statements', { csv: FILE }))).toMatch(/uploaded before/);
  const two = await upload(`${HEAD}\n2026-03-05,Unknown,FT3,,70,1280,,\n2026-03-06,New one,FT9,20,,1300,,`);
  expect(two).toMatchObject({ lines: 1, repeated: 1 });
  // Two real payments that look alike in one file are both kept.
  expect((await upload(`${HEAD}\n2026-03-07,Tuck shop,,10,,,,\n2026-03-07,Tuck shop,,10,,,,`)).lines).toBe(2);
});

test('what is recorded already is matched by reference, not added again', async () => {
  good(await post('/payments', { invoiceId: 'i1', amount: 1000, method: 'bank_transfer', paidAt: '2026-03-02', reference: 'ft1', accountId: 'bank' }));
  const u = await upload(FILE), l = lineOf(await open(u.id), 'Fees Amina');
  expect(l).toMatchObject({ ready: true, plan: { do: 'match' } });
  // Someone who insists it is new is stopped.
  const again = await confirm(l, { do: 'fee', invoiceId: 'i2', amount: 500, seenBalance: 500 });
  expect(again.body.error.code).toBe('MAYBE_RECORDED');
  good(await post(`/statements/${u.id}/match`, { lines: [{ id: l.id, v: l.v, keys: l.plan.keys }] }));
  expect(await balance()).toBe(1100);
  const now = lineOf(await open(u.id), 'Fees Amina');
  expect(now).toMatchObject({ status: 'done', left: 0 });
  // Undo the match: the payment stays, the line is to sort again.
  good(await post(`/statement-lines/${l.id}/reopen`, { v: now.v }));
  expect(lineOf(await open(u.id), 'Fees Amina')).toMatchObject({ status: 'draft', left: 1000, ready: true });
  expect(await balance()).toBe(1100);
});

test('a reference many people type settles nothing', async () => {
  await col('invoices').insertMany(Array.from({ length: 5 }, (_, i) => inv(`t${i}`, { studentId: `t${i}` })));
  for (let i = 0; i < 5; i++) good(await post('/payments', { invoiceId: `t${i}`, amount: 100 + i, method: 'bank_transfer', paidAt: '2026-03-20', reference: 'School fees TERM1 2026', accountId: 'bank' }));
  const v = await open((await upload(`${HEAD}\n2026-03-02,Parent,TERM1 2026,100,,,,`)).id);
  expect(v.lines[0]).toMatchObject({ ready: false, plan: null, warn: null });
});

test('one entry can stand for one line only', async () => {
  good(await post('/payments', { invoiceId: 'i1', amount: 200, method: 'bank_transfer', paidAt: '2026-03-02', accountId: 'bank' }));
  const u = await upload(`${HEAD}\n2026-03-02,One,A111,200,,,,\n2026-03-02,Two,A222,200,,,,`), v = await open(u.id);
  const key = lineOf(v, 'One').plan.keys;
  expect(lineOf(v, 'One').ready).toBe(false); // the amount alone settles nothing
  good(await confirm(lineOf(v, 'One')));
  expect((await confirm(lineOf(v, 'Two'), { do: 'match', keys: key })).status).toBe(409);
  expect(lineOf(await open(u.id), 'Two')).toMatchObject({ plan: null, left: 200 });
});

test('money recorded in no account is pointed out, not added again', async () => {
  good(await post('/payments', { invoiceId: 'i1', amount: 1000, method: 'cash', paidAt: '2026-03-02', reference: 'FT1' }));
  const l = lineOf(await open((await upload(FILE)).id), 'Fees Amina');
  expect(l).toMatchObject({ plan: null, elsewhere: true });
  expect(l.warn).toMatch(/not in Equity Bank/);
});

test('the same amount a day apart, with no reference and in no account, is asked about before it is added', async () => {
  good(await post('/payments', { invoiceId: 'i1', amount: 1000, method: 'cash', paidAt: '2026-03-01' }));
  const u = await upload(FILE), l = lineOf(await open(u.id), 'Fees Amina');
  expect(l).toMatchObject({ plan: null, elsewhere: true });
  expect(l.warn).toMatch(/in no account/);
  const plan = { do: 'other', categoryId: 'other', amount: 1000 };
  expect((await confirm(l, plan)).body.error.code).toBe('MAYBE_RECORDED');
  expect(await balance()).toBe(100);
  good(await confirm(l, plan, { anyway: true })); // the person checked: it is different money
  expect(await balance()).toBe(1100);
});

test('a line paid for two children is confirmed in parts; reversing one puts that part back', async () => {
  const u = await upload(`${HEAD}\n2026-03-02,Both children,FT8,1500,,,,`);
  let l = lineOf(await open(u.id), 'Both children');
  expect((await confirm(l, { do: 'fee', invoiceId: 'i1', amount: 1600, seenBalance: 1000 })).status).toBe(400);
  good(await confirm(l, { do: 'fee', invoiceId: 'i1', amount: 1000, seenBalance: 1000 }));
  l = lineOf(await open(u.id), 'Both children');
  expect(l).toMatchObject({ status: 'draft', left: 500 });
  good(await confirm(l, { do: 'fee', invoiceId: 'i2', amount: 500, seenBalance: 500 }));
  expect(lineOf(await open(u.id), 'Both children')).toMatchObject({ status: 'done', left: 0 });
  const p = await col('payments').findOne({ schoolId: S, invoiceId: 'i2' });
  good(await post(`/payments/${p.id}/reverse`, { kind: 'mistake', reason: 'Wrong child' }));
  expect(lineOf(await open(u.id), 'Both children')).toMatchObject({ status: 'draft', left: 500 });
  expect(good(await api.get('/api/finance/accounts/bank/statement'))).toMatchObject({ closing: 1100, statementShouldSay: 1100 });
  expect(await balance()).toBe(1100);
});

test('an M-Pesa payment waiting to be matched is used, so it is not waiting any more', async () => {
  await col('mpesa_transactions').insertOne({ schoolId: S, id: 't1', type: 'c2b', status: 'completed', mpesaReceiptNumber: 'TCB4XY12ZQ', amount: 1000, accountRef: 'ADM-001', phone: '254700000001', createdAt: '2026-03-02T08:00:00.000Z' });
  const u = await upload('Receipt No.,Completion Time,Details,Transaction Status,Paid In,Withdrawn,Balance\nTCB4XY12ZQ,2026-03-02 11:00:00,Pay Bill from 2547*****001,Completed,1000.00,,1100.00\nTCB4XY12ZR,2026-03-02 11:05:00,Bad,Failed,70.00,,1100.00');
  const [l] = (await open(u.id)).lines;
  expect(l.plan).toMatchObject({ do: 'fee', invoiceId: 'i1' });
  good(await confirm(l));
  expect(await col('payments').findOne({ schoolId: S })).toMatchObject({ mpesaCode: 'TCB4XY12ZQ', matchedFromTxn: 't1', accountId: 'bank' });
  expect(good(await api.get('/api/finance/mpesa-unmatched')).rows).toHaveLength(0);
});

test('moving money between accounts: both statements match one transfer, and cancelling frees both', async () => {
  const a = await upload(`${HEAD}\n2026-03-06,To petty cash,TR77,,40,,,`), l = lineOf(await open(a.id), 'To petty cash');
  good(await confirm(l, { do: 'transfer', otherAccountId: 'cash', amount: 40 }));
  expect([await balance(), await balance('cash')]).toEqual([60, 40]);
  const b = await upload(`${HEAD}\n2026-03-06,From bank,TR77,40,,,,`, {}, 'cash'), m = lineOf(await open(b.id), 'From bank');
  expect(m).toMatchObject({ ready: true, plan: { do: 'match' } });
  good(await confirm(m));
  expect(await col('finance_transfers').countDocuments({ schoolId: S })).toBe(1);
  const t = await col('finance_transfers').findOne({ schoolId: S });
  good(await post(`/transfers/${t.id}/cancel`, { reason: 'Not so' }));
  expect((await open(a.id)).lines[0]).toMatchObject({ status: 'draft', left: 40 });
  expect((await open(b.id)).lines[0]).toMatchObject({ status: 'draft', left: 40 });
});

test('an expense that needs approval waits, counts nothing, and is paid from the same line once approved', async () => {
  await col('users').insertOne({ schoolId: S, id: 'u_head', name: 'Demo Head', role: 'admin' });
  const { version } = good(await api.get('/api/finance/expenses/approval-rules'));
  good(await api.put('/api/finance/expenses/approval-rules').send({ version, steps: [{ assigneeType: 'user', assigneeValue: 'u_head', minAmount: 0 }] }));
  const u = await upload(FILE);
  expect(good(await confirm(lineOf(await open(u.id), 'Bank charge'))).kind).toBe('waiting');
  expect(await balance()).toBe(100);
  let l = lineOf(await open(u.id), 'Bank charge');
  expect(l.waiting).toMatch(/waiting for approval/);
  expect((await confirm(l, { do: 'expense', categoryId: 'bank', amount: 50 })).status).toBe(400);
  const e = await col('expenses').findOne({ schoolId: S });
  mockUser = { userId: 'u_head', schoolId: S, role: 'admin', roles: ['admin'] };
  good(await post(`/expenses/bills/${e.id}/decide`, { decision: 'approve', version: e._v }));
  l = lineOf(await open(u.id), 'Bank charge');
  expect(l).toMatchObject({ ready: true, plan: { do: 'bill', expenseId: e.id } });
  good(await confirm(l));
  expect(await balance()).toBe(50);
  expect(await col('expenses').countDocuments({ schoolId: S })).toBe(1);
});

test('each kind of entry needs its own permission', async () => {
  const u = await upload(FILE), v = await open(u.id);
  await col('role_permissions').insertOne({ schoolId: S, roleKey: 'bursar', permissions: { finance: ['read'], finance__accounts: ['read', 'update'], finance__record_payment: [] } });
  invalidatePermCache(S); as('bursar');
  expect((await post('/accounts/bank/statements', { csv: FILE })).status).toBe(403);
  for (const t of ['Fees Amina', 'Bank charge', 'Hall hire']) expect((await confirm(lineOf(v, t))).status).toBe(403);
  expect((await open(u.id)).may).toMatchObject({ match: true, fee: false, income: false, expense: false, pay: false, transfer: false });
  as('teacher');
  expect((await api.get(`/api/finance/statements/${u.id}`)).status).toBe(403);
  expect(await col('payments').countDocuments({})).toBe(0);
  // Another school cannot reach it at all.
  mockUser = { userId: 'b', schoolId: B, role: 'admin', roles: ['admin'] };
  expect((await api.get(`/api/finance/statements/${u.id}`)).status).toBeGreaterThanOrEqual(403);
  expect((await confirm(lineOf(v, 'Hall hire'))).status).toBeGreaterThanOrEqual(403);
});

test('leaving out, bringing back, saving for later, and removing a wrong file', async () => {
  const u = await upload(FILE), pick = l => ({ id: l.id, v: l.v });
  let v = await open(u.id);
  good(await post(`/statements/${u.id}/plan`, { lines: [pick(lineOf(v, 'Unknown'))], plan: { do: 'expense', categoryId: 'other', payeeName: 'Kiosk' } }));
  v = await open(u.id);
  expect(lineOf(v, 'Unknown')).toMatchObject({ ready: true, plan: { do: 'expense', payeeName: 'Kiosk', amount: 70 } });
  good(await post(`/statements/${u.id}/leave-out`, { lines: [pick(lineOf(v, 'Hall hire'))], reason: 'Bank reversed it' }));
  expect((await post(`/statements/${u.id}/remove`, { reason: 'Wrong file' })).status).toBe(400);
  v = await open(u.id);
  expect((await confirm(lineOf(v, 'Hall hire'), { do: 'other', categoryId: 'hire', amount: 300 })).status).toBe(409);
  good(await post(`/statement-lines/${lineOf(v, 'Hall hire').id}/reopen`, { v: lineOf(v, 'Hall hire').v }));
  good(await post(`/statements/${u.id}/remove`, { reason: 'Wrong file' }));
  expect(await balance()).toBe(100);
  expect((await upload(FILE)).lines).toBe(4); // and it can be uploaded again
});

test('it asks, or says so, when a file is unclear', async () => {
  const check = async (csv, more = {}) => good(await post('/accounts/bank/statements/check', { csv, ...more }));
  expect((await check('Date,Details,Amount\n03/04/2026,X,5')).askOrder).toBe('03/04/2026');
  expect((await check('Date,Details,Amount\n03/04/2026,X,5', { order: 'mdy' })).summary.dateFrom).toBe('2026-03-04');
  const gap = await check('Bank of Demo,,,\nDate,Details,Amount,Balance\n5 Mar 2026,A,10,110\n6 Mar 2026,B,-5,105\n8 Mar 2026,C,1,120\n9 Mar 2026,D,two,1');
  expect(gap.summary).toMatchObject({ gaps: [5], fresh: 3 });
  expect(gap.summary.unread).toEqual([expect.objectContaining({ row: 6, why: 'The amount could not be read' })]);
  expect((await check('5 Mar 2026,Hello,10\n6 Mar 2026,There,11')).needs).toMatch(/date/);
  // A person matches the columns once; the next file laid out the same way needs no help.
  const odd = d => `When,Words,Value\n${d} Mar 2026,Gift,10`;
  const first = await check(odd(5));
  expect(first).toMatchObject({ layout: { headerRow: 0, names: ['When', 'Words', 'Value'] } });
  expect(first.needs).toMatch(/date/);
  await upload(odd(5), { columns: { date: 0, text: 1, amount: 2 } });
  expect(await check(odd(6))).toMatchObject({ layout: { remembered: true }, summary: { fresh: 1 } });
  expect((await post('/accounts/bank/statements/check', { csv: 'PK\u0003\u0004zip' })).status).toBe(400);
});

test('nothing works until the school has full finance', async () => {
  good(await api.put('/api/finance/full-finance').send({ enabled: false }));
  expect((await post('/accounts/bank/statements', { csv: FILE })).status).toBe(403);
});
