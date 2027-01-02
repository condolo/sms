/* ============================================================
   Expectations and growth (v5.358.0). Real routes, permission checks and in-memory MongoDB.
   Who may open whose record is the heart of it: yourself, your CURRENT line manager,
   and HR or an Admin with a reason. Never anyone else, and never another school.
   ============================================================ */
'use strict';

let mockUser;
jest.mock('../../middleware/auth', () => ({ ...jest.requireActual('../../middleware/auth'), authMiddleware: (req, _res, next) => { req.jwtUser = { ...mockUser }; next(); } }));
jest.mock('../../middleware/plan', () => ({ ...jest.requireActual('../../middleware/plan'), planGate: () => (_q, _s, n) => n() }));
const mockLog = jest.fn(async () => {});
jest.mock('../../services/audit', () => ({ log: (...a) => mockLog(...a) }));

const { MongoMemoryReplSet } = require('mongodb-memory-server');
const mongoose = require('mongoose');
const express = require('express');
const supertest = require('supertest');
const { invalidatePermCache } = require('../../middleware/rbac');
const { invalidateModuleConfigCache } = require('../../middleware/module-gate');

const S = 'sch_a', B = 'sch_b', G = '/api/staff-growth', ROW = r => `staff_performance__${r}`;
let mongo, api;
const col = c => mongoose.connection.db.collection(c);
const as = (id, role = 'teacher', schoolId = S, roles = [role]) => { mockUser = { userId: `u_${id}`, schoolId, role, roles }; };
const call = (m, u, b) => (m === 'get' ? api.get(G + u) : m === 'delete' ? api.delete(G + u) : api[m](G + u).send(b));
const post = (u, b) => call('post', u, b), put = (u, b) => call('put', u, b), get = u => call('get', u);
const data = async p => { const r = await p; if (r.status !== 200) throw new Error(`${r.status} ${JSON.stringify(r.body)}`); return r.body.data; };
const grant = async (roleKey, permissions) => { await col('role_permissions').updateOne({ schoolId: S, roleKey }, { $set: { permissions } }, { upsert: true }); invalidatePermCache(S); };
const DAY = n => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(mongo.getUri(), { dbName: 'staff_growth' });
  const app = express().use(express.json({ limit: '2mb' }));
  app.use(G, require('../../routes/staff-growth'));
  app.use('/api/teachers', require('../../routes/teachers'));
  api = supertest(app);
}, 180000);
afterAll(async () => { await mongoose.disconnect(); if (mongo) await mongo.stop(); });
beforeEach(async () => {
  for (const { name } of await mongoose.connection.db.listCollections().toArray()) await col(name).deleteMany({});
  mockLog.mockClear();
  await col('schools').insertMany([S, B].map(id => ({ id, name: id, staffPerformance: { enabled: true } })));
  const t = (id, x = {}, schoolId = S) => ({ id: `t_${id}`, schoolId, userId: `u_${id}`, firstName: id, lastName: 'X', email: `${id}@a.test`, status: 'active', staffType: 'teacher', ...x });
  // boss manages ann and dan (a driver with no login); cat is a colleague; the other school reuses the same ids.
  await col('teachers').insertMany([t('boss'), t('ann', { lineManagerId: 't_boss' }), t('cat'), t('dan', { userId: undefined, staffType: 'driver', lineManagerId: 't_boss' }), t('ann', { firstName: 'foreign', lineManagerId: 't_boss' }, B), t('boss', {}, B), t('hr', { staffType: 'hr' })]);
  const u = (id, role = 'teacher', schoolId = S) => ({ id: `u_${id}`, schoolId, name: `${id} name`, email: `${id}@a.test`, role, roles: [role], isActive: true });
  await col('users').insertMany([u('boss'), u('ann'), u('cat'), u('hr', 'hr'), u('root', 'superadmin'), u('mum', 'parent'), { ...u('boss', 'teacher', B), _id: new mongoose.Types.ObjectId() }]);
  const ALL = ['read', 'create', 'update', 'delete'];
  await col('role_permissions').insertMany([['hr', { hr: ALL, teachers: ALL, staff_performance: ALL }], ['teacher', { teachers: ['read'] }], ['parent', { [ROW('people')]: ALL, [ROW('recognition')]: ALL }]].map(([roleKey, permissions]) => ({ schoolId: S, roleKey, permissions })));
  [S, B].forEach(s => { invalidatePermCache(s); invalidateModuleConfigCache(s); });
});

/* Every route, so a new one without a check is caught by the sweeps below. */
const EVERY = [['get', '/me'], ['get', '/mine'], ['get', '/team'], ['get', '/people/t_ann'], ['post', '/people/t_ann/objectives', {}], ['put', '/people/t_ann/objectives/x', {}], ['post', '/people/t_ann/objectives/x/agree', {}], ['post', '/people/t_ann/objectives/x/progress', {}],
  ['post', '/people/t_ann/goals', {}], ['put', '/people/t_ann/goals/x', {}], ['post', '/people/t_ann/goals/x/progress', {}], ['post', '/people/t_ann/goals/x/support', {}], ['post', '/people/t_ann/goals/x/support/y', {}],
  ['post', '/people/t_ann/checkins', {}], ['put', '/people/t_ann/checkins/x', {}], ['delete', '/people/t_ann/checkins/x'], ['post', '/people/t_ann/checkins/x/view', {}], ['post', '/people/t_ann/checkins/x/actions/y', {}],
  ['post', '/people/t_ann/recognition', { kind: 'thanks', text: 'Well done', date: DAY(-1) }], ['delete', '/recognition/x'], ['get', '/recognition'], ['get', '/frameworks'], ['post', '/frameworks', {}], ['put', '/frameworks/x', {}], ['post', '/frameworks/x/publish', {}], ['post', '/frameworks/x/revise', {}], ['delete', '/frameworks/x?v=1'], ['get', '/people/t_ann/records'], ['post', '/people/t_ann/open/records', { reason: 'A good reason' }], ['get', '/records-setup'], ['put', '/records-setup/starts/marks', { start: null }], ['put', '/records-setup/drivers/x', { staffId: null }], ['get', '/overview'], ['post', '/people/t_ann/open', { reason: 'A good reason' }]];

test('the sweep below covers every route there is', () => {
  const real = require('../../routes/staff-growth').stack.filter(l => l.route).length;
  expect(EVERY.length).toBe(real);
});

test('switched off: every route answers 403, even for a super admin', async () => {
  await col('schools').updateOne({ id: S }, { $unset: { staffPerformance: 1 } });
  as('root', 'superadmin');
  for (const r of EVERY) expect([r[1], (await call(...r)).status]).toEqual([r[1], 403]);
});

describe('who may open a record', () => {
  const ALWAYS = new Set(['/me', '/mine', '/team']); // these answer only about the person asking
  test.each([['a colleague', 'cat', 'teacher'], ['HR with full HR rights but no row', 'hr', 'hr']])('%s gets nothing about ann', async (_n, id, role) => {
    as(id, role);
    for (const r of EVERY) if (!ALWAYS.has(r[1])) expect([r[0], r[1], [403, 404].includes((await call(...r)).status)]).toEqual([r[0], r[1], true]);
  });
  test('a family account gets nothing at all, even with the rows ticked', async () => {
    await col('teachers').updateOne({ schoolId: S, id: 't_cat' }, { $set: { userId: 'u_mum' } });
    as('mum', 'parent');
    expect(await data(get('/me'))).toEqual({ staffId: null, reports: 0 });
    expect(await data(get('/team'))).toEqual([]);
    for (const r of EVERY) if (!['/me', '/team'].includes(r[1])) expect([r[1], [403, 404].includes((await call(...r)).status)]).toEqual([r[1], true]);
  });
  test('the line manager opens it and that is logged; a new manager replaces them at once', async () => {
    as('boss');
    expect((await data(get('/people/t_ann'))).person.name).toBe('ann X');
    expect(mockLog).toHaveBeenCalledWith(expect.objectContaining({ action: 'staff_performance.record_opened', target: expect.objectContaining({ id: 't_ann' }) }));
    await col('teachers').updateOne({ schoolId: S, id: 't_ann' }, { $set: { lineManagerId: 't_cat' } });
    expect((await get('/people/t_ann')).status).toBe(404);
    as('cat'); expect((await get('/people/t_ann')).status).toBe(200);
  });
  test('a manager who has left is no manager', async () => {
    await col('teachers').updateOne({ schoolId: S, id: 't_boss' }, { $set: { status: 'inactive' } });
    as('boss'); expect((await get('/people/t_ann')).status).toBe(404);
    expect(await data(get('/team'))).toEqual([]);
  });
  test('HR with its row needs a reason, may look, and may not write', async () => {
    await grant('hr', { [ROW('people')]: ['read'] }); as('hr', 'hr');
    expect((await get('/people/t_ann')).status).toBe(404);
    expect((await post('/people/t_ann/open', { reason: '' })).status).toBe(422);
    expect((await data(post('/people/t_ann/open', { reason: 'Ann asked for help' }))).person.id).toBe('t_ann');
    expect(mockLog).toHaveBeenCalledWith(expect.objectContaining({ details: expect.objectContaining({ reason: 'Ann asked for help' }) }));
    expect((await post('/people/t_ann/goals', { title: 'Learn', kind: 'skill' })).status).toBe(404);
    expect((await get('/frameworks')).status).toBe(403); // each row opens only its own part
    expect((await get('/recognition')).status).toBe(403);
  });
  test('two schools with the same ids never meet', async () => {
    as('boss'); await data(post('/people/t_ann/goals', { title: 'Only in school A', kind: 'skill' }));
    as('boss', 'teacher', B);
    const r = await data(get('/people/t_ann'));
    expect([r.person.name, r.goals]).toEqual(['foreign X', []]);
    const g = await col('staff_plans').findOne({});
    expect((await put(`/people/t_ann/goals/${g.id}`, { title: 'Changed', kind: 'skill', v: 1 })).status).toBe(404);
    expect((await col('staff_plans').findOne({})).title).toBe('Only in school A');
  });
});

describe('objectives', () => {
  const O = { title: 'Mark within a week', measure: 'Every class', dueDate: DAY(30) };
  test('one side proposes and only the other agrees; a change needs agreeing again', async () => {
    as('boss'); let o = (await data(post('/people/t_ann/objectives', O))).objectives[0];
    expect(o).toMatchObject({ status: 'proposed', proposedBy: 'manager' });
    expect((await post(`/people/t_ann/objectives/${o.id}/agree`, { v: o._v })).status).toBe(403);
    expect((await post(`/people/t_ann/objectives/${o.id}/agree`, { v: o._v, inPerson: true })).status).toBe(403); // ann has a login
    expect((await post(`/people/t_ann/objectives/${o.id}/progress`, { v: o._v, text: 'Going well' })).status).toBe(409); // not agreed yet
    as('ann'); o = (await data(post(`/people/t_ann/objectives/${o.id}/agree`, { v: o._v }))).objectives[0];
    expect(o.status).toBe('agreed');
    o = (await data(put(`/people/t_ann/objectives/${o.id}`, { ...O, title: 'Mark within two weeks', v: o._v }))).objectives[0];
    expect(o).toMatchObject({ status: 'proposed', proposedBy: 'employee', agreed: null });
    as('boss'); expect((await data(get('/team'))).find(p => p.id === 't_ann').toAgree).toBe(1);
    o = (await data(post(`/people/t_ann/objectives/${o.id}/agree`, { v: o._v }))).objectives[0];
    o = (await data(post(`/people/t_ann/objectives/${o.id}/progress`, { v: o._v, text: 'All marked', status: 'done' }))).objectives[0];
    expect(o).toMatchObject({ status: 'done', progress: [{ text: 'All marked', byName: 'boss X' }] });
  });
  test('someone without a login agrees in person, recorded by the manager', async () => {
    as('boss'); let o = (await data(post('/people/t_dan/objectives', O))).objectives[0];
    o = (await data(post(`/people/t_dan/objectives/${o.id}/agree`, { v: o._v, inPerson: true }))).objectives[0];
    expect(o).toMatchObject({ status: 'agreed', agreed: { inPerson: true, as: 'manager' } });
  });
  test('two people at once: the second is told, nothing is overwritten', async () => {
    as('boss'); const o = (await data(post('/people/t_ann/objectives', O))).objectives[0];
    await data(put(`/people/t_ann/objectives/${o.id}`, { ...O, title: 'First', v: o._v }));
    const r = await put(`/people/t_ann/objectives/${o.id}`, { ...O, title: 'Second', v: o._v });
    expect([r.status, r.body.error.code]).toEqual([409, 'CHANGED']);
    expect((await col('perf_objectives').findOne({})).title).toBe('First');
  });
});

test('goals and promised support: only the manager promises, and it waits on My Team until given', async () => {
  as('ann'); let g = (await data(post('/people/t_ann/goals', { title: 'Learn robotics', kind: 'skill' }))).goals[0];
  expect((await post(`/people/t_ann/goals/${g.id}/support`, { what: 'A course', kind: 'training', v: g._v })).status).toBe(403);
  as('boss'); g = (await data(post(`/people/t_ann/goals/${g.id}/support`, { what: 'A course', kind: 'training', v: g._v }))).goals[0];
  g = (await data(post(`/people/t_ann/goals/${g.id}/support`, { what: 'Two hours a week', kind: 'time', v: g._v }))).goals[0];
  expect((await data(get('/team'))).find(p => p.id === 't_ann').support).toHaveLength(2);
  g = (await data(post(`/people/t_ann/goals/${g.id}/support/${g.support[1].id}`, { delivered: true, v: g._v }))).goals[0];
  expect(g.support.map(s => !!s.deliveredAt)).toEqual([false, true]);
  expect((await data(get('/team'))).find(p => p.id === 't_ann').support.map(s => s.what)).toEqual(['A course']);
});

test('check-ins: planned, written up, rewording kept, the employee adds a view', async () => {
  as('boss');
  expect((await post('/people/t_ann/checkins', { status: 'planned', date: DAY(-3) })).status).toBe(400);
  expect((await post('/people/t_ann/checkins', { status: 'held', date: DAY(3), notes: 'Not yet happened' })).status).toBe(422);
  let c = (await data(post('/people/t_ann/checkins', { status: 'planned', date: DAY(3) }))).checkins[0];
  c = (await data(put(`/people/t_ann/checkins/${c.id}`, { status: 'held', date: DAY(0), notes: 'Good term', actions: [{ text: 'Share plans', who: 'employee' }], v: c._v }))).checkins[0];
  c = (await data(put(`/people/t_ann/checkins/${c.id}`, { status: 'held', date: DAY(0), notes: 'Very good term', actions: c.actions, v: c._v }))).checkins[0];
  expect(c.earlier.map(e => e.notes)).toEqual(['Good term']);
  expect((await call('delete', `/people/t_ann/checkins/${c.id}`)).status).toBe(400); // what was said stays
  expect((await post(`/people/t_ann/checkins/${c.id}/view`, { text: 'x', v: c._v })).status).toBe(403);
  as('ann');
  expect((await put(`/people/t_ann/checkins/${c.id}`, { status: 'held', date: DAY(0), notes: 'Mine', v: c._v })).status).toBe(403);
  c = (await data(post(`/people/t_ann/checkins/${c.id}/view`, { text: 'I agree', v: c._v }))).checkins[0];
  c = (await data(post(`/people/t_ann/checkins/${c.id}/actions/${c.actions[0].id}`, { done: true, v: c._v }))).checkins[0];
  expect(c).toMatchObject({ employeeView: { text: 'I agree' }, actions: [{ text: 'Share plans', done: true }] });
});

test('recognition: own, manager, or the ticked row; removed only by its writer or an Admin', async () => {
  const R = { kind: 'contribution', text: 'Ran the science fair', date: DAY(-1) };
  as('ann'); expect((await post('/people/t_ann/recognition', { ...R, kind: 'thanks' })).status).toBe(400);
  await data(post('/people/t_ann/recognition', R));
  await grant('hr', { [ROW('recognition')]: ['read', 'create', 'update'] }); as('hr', 'hr');
  expect(await data(post('/people/t_ann/recognition', R))).toEqual({ saved: true }); // not shown the rest of her record
  const { items } = await data(get('/recognition'));
  expect(items.map(i => i.own).sort()).toEqual([false, true]);
  const hers = items.find(i => i.own);
  expect((await call('delete', `/recognition/${hers.id}`)).status).toBe(404);
  as('root', 'superadmin'); expect((await call('delete', `/recognition/${hers.id}`)).status).toBe(200);
});

describe('role expectations', () => {
  const F = { name: 'Teaching', checkInWeeks: 6, staffTypes: ['teacher'], responsibilities: [], areas: [{ name: 'Planning', items: [{ title: 'Plans lessons', kind: 'described', outcome: 'Ready' }] }] };
  const make = async (x = {}) => data(post('/frameworks', { ...F, ...x }));
  beforeEach(() => as('root', 'superadmin'));
  test('a draft is never seen by staff; publishing shows it, and only to its group', async () => {
    const f = await make();
    as('ann'); expect((await data(get('/mine'))).expectations).toEqual([]);
    as('root', 'superadmin'); await data(post(`/frameworks/${f.id}/publish`, { v: f._v }));
    as('ann'); const e = (await data(get('/mine'))).expectations;
    expect(e[0].areas[0].items[0].title).toBe('Plans lessons');
    const o = (await data(post('/people/t_ann/objectives', { title: 'Plan', expectation: { frameworkId: e[0].id, itemId: e[0].areas[0].items[0].id } }))).objectives[0];
    expect(o.expectation).toMatchObject({ version: 1, title: 'Plans lessons' });
    as('boss'); expect((await data(get('/people/t_dan'))).expectations).toEqual([]);
    expect((await data(get('/team'))).map(p => [p.id, p.due])).toEqual([['t_ann', true], ['t_dan', false]]);
  });
  test('changing a published set makes a new version; the old one stays until it is published', async () => {
    const f = await make(); await data(post(`/frameworks/${f.id}/publish`, { v: f._v }));
    expect((await put(`/frameworks/${f.id}`, { ...F, v: f._v + 1 })).status).toBe(400);
    const d = await data(post(`/frameworks/${f.id}/revise`, { v: f._v + 1 }));
    expect([d.version, d.status]).toEqual([2, 'draft']);
    expect((await data(post(`/frameworks/${f.id}/revise`, { v: f._v + 1 }))).id).toBe(d.id); // not a second draft
    await data(put(`/frameworks/${d.id}`, { ...F, name: 'Teaching 2', v: d._v }));
    as('ann'); expect((await data(get('/mine'))).expectations[0].name).toBe('Teaching');
    as('root', 'superadmin'); await data(post(`/frameworks/${d.id}/publish`, { v: d._v + 1 }));
    as('ann'); expect((await data(get('/mine'))).expectations.map(x => x.name)).toEqual(['Teaching 2']);
    expect((await col('perf_frameworks').findOne({ id: f.id })).status).toBe('retired');
  });
  test('two sets cannot both be published for one group, and one for nobody cannot be', async () => {
    const a = await make(), b = await make({ name: 'Other' }), c = await make({ staffTypes: [] });
    await data(post(`/frameworks/${a.id}/publish`, { v: 1 }));
    expect((await post(`/frameworks/${b.id}/publish`, { v: 1 })).status).toBe(400);
    expect((await post(`/frameworks/${c.id}/publish`, { v: 1 })).status).toBe(400);
  });
  test('every starter idea can be saved as it is', async () => {
    const { starters } = await data(get('/frameworks'));
    expect(starters).toHaveLength(10);
    for (const s of starters) expect((await post('/frameworks', s)).status).toBe(200);
  });
});

test('progress: groups of fewer than five show no figure; gaps are listed by name', async () => {
  await col('teachers').insertMany([1, 2, 3].map(n => ({ id: `t_n${n}`, schoolId: S, firstName: `n${n}`, lastName: 'X', status: 'active', staffType: 'teacher' })));
  as('boss'); await data(post('/people/t_ann/checkins', { status: 'held', date: DAY(-1), notes: 'Fine' }));
  await data(post('/people/t_dan/checkins', { status: 'held', date: DAY(-1), notes: 'Fine' }));
  as('root', 'superadmin');
  const o = await data(get('/overview'));
  expect(o.groups.find(g => g.staffType === 'teacher')).toEqual({ staffType: 'teacher', people: 6, spoken: 1 });
  expect(o.groups.find(g => g.staffType === 'driver').spoken).toBeNull();
  expect(o.missing.login).toEqual(['dan X', 'n1 X', 'n2 X', 'n3 X']);
  expect(JSON.stringify(o)).not.toContain('Fine');
});

test('a person with any of these records is kept when deleted', async () => {
  as('cat'); await data(post('/people/t_cat/goals', { title: 'Learn', kind: 'skill' }));
  as('root', 'superadmin');
  const r = await api.delete('/api/teachers/bulk').send({ ids: ['t_cat'] });
  expect(r.body.data).toMatchObject({ deleted: 0, archived: 1 });
  expect(await col('staff_plans').countDocuments({})).toBe(1);
});
