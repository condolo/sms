'use strict';
/* Requisitions, stock and Finance (v5.332.0) against a real MongoDB. The second
   school has the same ids where it can, and must stay byte for byte the same. */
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
const MINE = ['finance_config', 'finance_items', 'expenses', 'expense_payments', 'budgets', 'inventory_requisitions', 'inventory_items', 'inventory_categories', 'inventory_transactions'];
let mongo, api, otherBefore;
const col = c => mongoose.connection.db.collection(c);
const as = id => { mockUser = { userId: `u_${id}`, schoolId: S, role: id, roles: [id] }; };
const good = r => { if (r.status >= 300) throw new Error(`${r.status} ${JSON.stringify(r.body)}`); return r.body.data; };
const call = (m, p, b) => api[m](`/api${p}`).send(b);
const get = async p => good(await api.get(`/api${p}`));
const other = async () => JSON.stringify(await Promise.all([...MINE, 'academic_years'].map(c => col(c).find({ schoolId: B }).sort({ _id: 1 }).toArray())));

const ask = (extra = {}) => call('post', '/inventory/requisitions', { itemId: 'ball', description: 'For the games', quantity: 10, estimatedCost: 3000, budgetId: 'day', ...extra });
const decide = (id, status = 'approved') => call('patch', `/inventory/requisitions/${id}/advance`, { status, notes: 'x' });
const buy = (requisitionId, amount = 2800, extra = {}) => call('post', '/finance/expenses/bills', { payeeName: 'Shop', title: 'Balls', date: '2026-10-05', budgetId: 'day', requisitionId, lineItems: [{ categoryId: 'activities', amount }], ...extra });
/** Asked for by the teacher and approved by the head. */
const approved = async extra => { as('teacher'); const r = good(await ask(extra)); as('head'); good(await decide(r.id)); as('admin'); return r; };
const day = async () => get('/finance/budgets/day');
const toBuy = async () => (await get('/finance/expenses/requests')).map(r => r.id);

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(mongo.getUri(), { dbName: 'requisitions' });
  for (const { col: c, indexes } of INDEXES.filter(i => MINE.includes(i.col))) for (const { key, ...o } of indexes) await col(c).createIndex(key, o);
  const app = express().use(express.json());
  for (const f of ['finance-income', 'finance-expenses', 'finance-budgets', 'finance-reports']) app.use('/api/finance', require(`../../routes/${f}`));
  app.use('/api/inventory', require('../../routes/inventory'));
  api = supertest(app);
}, 180000);
afterAll(async () => { await mongoose.disconnect(); if (mongo) await mongo.stop(); });

beforeEach(async () => {
  as('admin');
  for (const { name } of await mongoose.connection.db.listCollections().toArray()) await col(name).deleteMany({});
  const all = ['read', 'create', 'update', 'delete'];
  await col('schools').insertMany([S, B].map(id => ({ id, name: id, plan: 'enterprise', currency: 'KES', fullFinance: { enabled: true } })));
  const perms = { admin: { finance: all, inventory: all }, teacher: { inventory__requisition: ['read', 'create', 'update'] }, head: { inventory: ['read'] }, keeper: { inventory__view: ['read'], inventory__transact: ['create'] }, clerk: { finance: ['read'], finance__expenses: ['read'] } };
  await col('role_permissions').insertMany(Object.entries(perms).map(([roleKey, permissions]) => ({ schoolId: S, roleKey, permissions })));
  await col('users').insertMany(Object.keys(perms).map(r => ({ id: `u_${r}`, schoolId: S, name: r, email: `${r}@x.io`, role: r, roles: [r], isActive: true })));
  invalidatePermCache(S);
  await col('workflow_configs').insertOne({ schoolId: S, workflowKey: 'inventory_requisition', steps: [{ order: 1, assigneeType: 'user', assigneeValue: 'u_head' }], notifyOnly: [] });
  const both = (c, rows) => col(c).insertMany([S, B].flatMap(schoolId => rows.map(r => ({ ...r, schoolId }))));
  for (const schoolId of [S, B]) {
    const x = schoolId === S ? '' : 'b_';
    await col('budgets').insertMany([{ id: `${x}day`, schoolId, name: 'Sports Day', kind: 'activity', dateFrom: '2026-10-01', dateTo: '2026-10-31', lines: [{ categoryId: 'activities', amount: 5000 }], active: true, _v: 1 }, { id: `${x}old`, schoolId, name: 'Old', kind: 'activity', dateFrom: '2026-01-01', dateTo: '2026-01-31', lines: [{ categoryId: 'food', amount: 1 }], active: false, _v: 1 }]);
    await col('inventory_categories').insertMany([{ id: `${x}sports`, schoolId, name: 'Sports', isActive: true }, { id: `${x}kitchen`, schoolId, name: 'Kitchen', isActive: true }]);
    await col('inventory_items').insertMany([{ id: `${x}ball`, schoolId, itemCode: 'S1', name: 'Football', categoryId: `${x}sports`, categoryName: 'Sports', quantity: 2, unit: 'pcs', status: 'active' }]);
    await col('inventory_requisitions').insertOne({ id: `${x}legacy`, schoolId, itemId: `${x}ball`, itemName: 'Football', description: 'from before', quantity: 1, unit: 'pcs', status: 'approved', requesterId: 'u_teacher' });
  }
  await both('academic_years', [{ id: 'y', name: '2027', startDate: '2027-01-04', endDate: '2027-11-30', terms: [{ id: 't', name: 'Term 1', startDate: '2027-01-04', endDate: '2027-04-02' }, { id: 'u', name: 'Term 2' }] }]);
  otherBefore = await other();
});
afterEach(async () => { expect(await other()).toBe(otherBefore); });

test('a school without full finance: requisitions as before, no costs or budgets', async () => {
  await col('schools').updateOne({ id: S }, { $set: { fullFinance: null } });
  as('teacher');
  expect(await get('/inventory/requisitions/finance-options')).toEqual({ on: false, budgets: [] });
  expect((await ask()).status).toBe(400);
  const r = good(await ask({ estimatedCost: undefined, budgetId: undefined }));
  expect(Object.keys(r)).not.toEqual(expect.arrayContaining(['inFinance']));
  expect(r).not.toHaveProperty('estimatedCost');
});

test('asked for, approved with the budget in view, bought, received', async () => {
  as('teacher');
  expect(await get('/inventory/requisitions/finance-options')).toEqual({ on: true, budgets: [{ id: 'day', name: 'Sports Day' }] });
  for (const budgetId of ['old', 'b_day', 'nope']) expect((await ask({ budgetId })).status).toBe(400);
  const one = good(await ask()), two = good(await ask({ estimatedCost: 4000 }));
  const mine = (await get('/inventory/requisitions')).find(r => r.id === one.id);
  expect(mine.budgetName).toBe('Sports Day');
  expect(mine.money).toBeUndefined(); // amounts are for whoever decides
  as('head');
  const seen = await get('/inventory/requisitions');
  expect(seen.find(r => r.id === one.id).money).toEqual({ planned: 5000, free: 1000, over: 2000 }); // the other asks for 4000
  expect(seen.find(r => r.id === two.id).money).toEqual({ planned: 5000, free: 2000, over: 2000 });
  good(await decide(two.id, 'rejected'));
  expect((await get('/inventory/requisitions')).find(r => r.id === one.id).money).toEqual({ planned: 5000, free: 5000, over: 0 });

  as('admin');
  expect((await buy(one.id)).status).toBe(409); // not approved yet
  expect(await toBuy()).toEqual([]);
  as('head'); good(await decide(one.id)); as('admin');
  expect(await toBuy()).toEqual([one.id]); // not the one from before
  expect((await get('/finance/expenses/overview')).toBuy).toBe(1);
  expect(await day()).toMatchObject({ requested: 3000, totals: { left: 5000 } }); // an estimate is not spending

  const e = good(await buy(one.id));
  expect(await day()).toMatchObject({ requested: 0, totals: { toPay: 2800, left: 2200 } });
  expect(await toBuy()).toEqual([]);
  expect((await get(`/finance/expenses/bills/${e.id}`)).request).toMatchObject({ itemName: 'Football', quantity: 10, requesterName: 'teacher', estimatedCost: 3000, status: 'approved' });
  good(await call('post', `/inventory/requisitions/${one.id}/fulfill`, {}));
  expect((await col('inventory_items').findOne({ id: 'ball' })).quantity).toBe(12);
  expect(await col('expenses').countDocuments({ schoolId: S })).toBe(1);
});

test('one request, one expense: two people at once, void frees it, and closing it', async () => {
  const r = await approved();
  const both = await Promise.all([buy(r.id), buy(r.id)]);
  expect(both.map(x => x.status).sort()).toEqual([201, 409]);
  expect(await col('expenses').countDocuments({ schoolId: S })).toBe(1);
  for (const id of ['b_legacy', 'legacy', 'nope']) expect((await buy(id)).status).toBe(409);
  const e = both.find(x => x.status === 201).body.data;
  good(await call('post', `/finance/expenses/bills/${e.id}/void`, { reason: 'wrong shop' }));
  expect(await toBuy()).toEqual([r.id]);
  as('clerk');
  expect(await toBuy()).toEqual([r.id]);
  expect((await call('post', `/finance/expenses/requests/${r.id}/close`, { reason: 'was a gift' })).status).toBe(403);
  as('admin');
  good(await call('post', `/finance/expenses/requests/${r.id}/close`, { reason: 'was a gift' }));
  expect(await toBuy()).toEqual([]);
  expect((await day()).requested).toBe(0);
  expect((await buy(r.id)).status).toBe(409);
  expect((await call('post', '/finance/expenses/requests/b_legacy/close', { reason: 'not mine' })).status).toBe(409);
});

test('Inventory categories: linked or brought over once, and filled in on what is bought', async () => {
  const r = await approved();
  const cat = async () => (await get('/finance/expenses/requests'))[0].categoryId;
  expect(await cat()).toBeNull();
  const s = await get('/finance/expenses/stock-categories');
  expect(s.links).toEqual([{ stockCategoryId: 'kitchen', name: 'Kitchen', categoryId: null }, { stockCategoryId: 'sports', name: 'Sports', categoryId: null }]);
  const save = (links, version) => call('put', '/finance/expenses/stock-categories', { links, version });
  expect((await save([{ stockCategoryId: 'b_sports', categoryId: 'food' }], s.version)).status).toBe(409);
  expect((await save([{ stockCategoryId: 'sports', categoryId: 'nope' }], s.version)).status).toBe(422);
  const saved = good(await save([{ stockCategoryId: 'sports', categoryId: 'activities' }, { stockCategoryId: 'kitchen', asNew: true }], s.version));
  expect((await save([], s.version)).status).toBe(409); // an old copy
  expect(await cat()).toBe('activities');
  const kinds = async () => (await get('/finance/expenses/settings')).categories.filter(c => c.name === 'Kitchen');
  expect(await kinds()).toHaveLength(1);
  expect(saved.links[0].categoryId).toBe((await kinds())[0].id);
  good(await save([{ stockCategoryId: 'kitchen', asNew: true }], saved.version)); // again: not a second one
  expect(await kinds()).toHaveLength(1);
  // A new item takes the category it was asked for under; one switched off is not used.
  const { version, categories } = await get('/finance/expenses/settings');
  good(await save([{ stockCategoryId: 'sports', categoryId: 'activities' }], version));
  good(await call('put', '/finance/expenses/settings', { version: version + 1, categories: categories.map(c => ({ ...c, active: c.id !== 'activities' })) }));
  expect(await cat()).toBeNull();
  expect(r.id).toBeTruthy();
});

test('something new becomes a stock item when it arrives, once', async () => {
  const fresh = extra => approved({ itemId: undefined, itemName: 'Cones', categoryId: 'sports', ...extra });
  const a = await fresh();
  const receive = (id, newItem) => call('post', `/inventory/requisitions/${id}/fulfill`, { newItem });
  as('keeper');
  expect((await receive(a.id, { itemCode: 'C1' })).status).toBe(403);
  as('admin');
  expect((await receive(a.id, { itemCode: 'S1' })).status).toBe(409);
  expect((await receive(a.id, { itemCode: 'C1', categoryId: 'b_sports' })).status).toBe(400);
  const both = await Promise.all([receive(a.id, { itemCode: 'C1' }), receive(a.id, { itemCode: 'C2' })]);
  expect(both.filter(r => r.status < 300)).toHaveLength(1);
  const cones = await col('inventory_items').find({ schoolId: S, name: 'Cones' }).toArray();
  expect(cones).toEqual([expect.objectContaining({ quantity: 10, categoryId: 'sports', categoryName: 'Sports' })]);
  const b = await fresh({ itemName: 'cones' });
  expect((await receive(b.id, { itemCode: 'C9' })).status).toBe(409); // already kept: choose it
  good(await call('post', `/inventory/requisitions/${b.id}/fulfill`, { itemId: cones[0].id }));
  expect((await col('inventory_items').findOne({ id: cones[0].id })).quantity).toBe(20);
});

test('an item to charge for can be a stock item, once', async () => {
  expect(await get('/finance/income/stock-items?search=foot')).toEqual([{ id: 'ball', name: 'Football', categoryName: 'Sports' }]);
  const item = (stockItemId, extra = {}) => ({ name: 'Football', unitPrice: 500, stockItemId, ...extra });
  expect((await call('post', '/finance/income/items', item('b_ball'))).status).toBe(422);
  const made = good(await call('post', '/finance/income/items', item('ball')));
  expect(await get('/finance/income/stock-items?search=foot')).toEqual([]);
  expect((await call('post', '/finance/income/items', item('ball'))).status).toBe(422);
  good(await call('put', `/finance/income/items/${made.id}`, item('ball', { unitPrice: 600, version: 1 })));
  as('clerk');
  expect((await call('get', '/finance/income/stock-items?search=foot')).status).toBe(403);
});

test('a customer can be a parent already on a student record', async () => {
  const kid = (id, extra, schoolId = S) => ({ id, schoolId, firstName: id, lastName: 'Otieno', admissionNumber: `A-${id}`, className: 'Grade 4', status: 'active', ...extra });
  const grace = { motherName: 'Grace Otieno', motherEmail: 'Grace@x.io', motherPhone: '0712 000 111' };
  await col('students').insertMany([
    kid('Amy', { ...grace, parentName: 'Grace Otieno', parentEmail: 'grace@x.io', fatherName: 'Peter Otieno', fatherPhone: '0722', medicalNotes: 'private' }),
    kid('Ben', grace), kid('Cal', { parentName: 'Grace Left' , status: 'transferred' }), kid('Dan', { motherName: 'Grace Elsewhere' }, B),
  ]);
  otherBefore = await other();
  const find = q => get(`/finance/income/parents?search=${encodeURIComponent(q)}`);
  const g = { name: 'Grace Otieno', email: 'grace@x.io', phone: '0712 000 111', children: [{ id: 'Amy', name: 'Amy Otieno', className: 'Grade 4' }, { id: 'Ben', name: 'Ben Otieno', className: 'Grade 4' }], customer: null };
  expect(await find('grace')).toEqual([g]);                    // once, with both children
  expect((await find('amy otieno')).map(p => p.name)).toEqual(['Grace Otieno', 'Peter Otieno']);
  expect((await find('amy'))[0]).toEqual(g);                  // Ben too, though only Amy was searched for
  expect((await find('A-Ben')).map(p => p.name)).toEqual(['Grace Otieno']);
  for (const q of ['', '.*', 'private', 'left', 'elsewhere']) expect([q, await find(q)]).toEqual([q, []]);
  const login = (id, name, email, studentIds, extra) => ({ id, schoolId: S, role: 'parent', name, email, studentIds, isActive: true, passwordHash: 'x', ...extra });
  await col('users').insertMany([login('p1', 'G. Otieno', 'GRACE@x.io', ['Amy']), login('p2', 'Ruth Aunt', 'ruth@x.io', ['Ben']), login('p3', 'Ruth Off', 'r3@x.io', ['Ben'], { isActive: false }), login('p4', 'Ruth Gone', 'r4@x.io', ['Cal']), login('p5', 'Ruth Other', 'r5@x.io', ['Dan'])]);
  expect(await find('ruth')).toEqual([{ name: 'Ruth Aunt', email: 'ruth@x.io', phone: '', children: [g.children[1]], customer: null }]);
  expect((await find('ben')).map(p => p.name)).toEqual(['Grace Otieno', 'Ruth Aunt']); // Grace's login is Grace
  const c = good(await call('post', '/finance/income/customers', { name: 'GRACE OTIENO', phone: '+254712000111' }));
  expect((await find('grace'))[0].customer).toEqual({ id: c.id, name: 'GRACE OTIENO', studentName: null, active: true });
  good(await call('post', '/finance/income/customers', { name: 'Peter Otieno', phone: '0799 999 999' })); // same name, someone else
  expect((await find('peter'))[0].customer).toBeNull();
  as('clerk');
  expect((await api.get('/api/finance/income/parents?search=grace')).status).toBe(403);
});

test('budget dates from the school\'s terms, and what was used month by month', async () => {
  expect(await get('/finance/budgets/periods')).toEqual([{ id: 'year:y', label: 'Year 2027', dateFrom: '2027-01-04', dateTo: '2027-11-30' }, { id: 'term:y:t', label: 'Term 1, 2027', dateFrom: '2027-01-04', dateTo: '2027-04-02' }]);
  const plain = (date, amount) => call('post', '/finance/expenses/bills', { payeeName: 'Shop', title: 'x', date, budgetId: 'day', lineItems: [{ categoryId: 'activities', amount: amount - 1 }, { categoryId: 'food', amount: 1 }] });
  for (const [d, n] of [['2026-11-02', 40], ['2026-10-05', 100], ['2026-10-30', 20]]) good(await plain(d, n));
  expect((await day()).months).toEqual([{ month: '2026-10', spent: 0, toPay: 120 }, { month: '2026-11', spent: 0, toPay: 40 }]);
});
