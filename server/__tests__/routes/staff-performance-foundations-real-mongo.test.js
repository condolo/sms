/* ============================================================
   Staff Performance & Development, foundations (v5.357.0).
   Real routes, real permission checks, in-memory MongoDB.
     - off: nothing answers, nothing is recorded, nothing is listed
     - only its own ticked row opens it, never a general HR tick or a family account
     - line managers: no loops, no self, no silent overwrite, never another school
     - role history survives a deleted staff record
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

const S = 'sch_a', B = 'sch_b', P = '/api/staff-performance';
const ALL = ['read', 'create', 'update', 'delete'], ROW = 'staff_performance__structure';
let mongo, api, oldId;
const col = c => mongoose.connection.db.collection(c);
const as = (role, userId = `u_${role}`, schoolId = S, roles = [role]) => { mockUser = { userId, schoolId, role, roles }; };
const turn = enabled => col('schools').updateOne({ id: S }, { $set: { staffPerformance: { enabled } } });
const person = id => col('teachers').findOne({ schoolId: S, id });
const history = (q = {}) => col('staff_role_history').find({ schoolId: S, ...q }).toArray();
const manage = (ids, lineManagerId, was = null, extra = {}) => api.put(`${P}/line-manager`).send({ staff: ids.map(id => ({ id, was })), lineManagerId, ...extra });
const ROUTES = [['get', '/structure'], ['get', '/staff/t_ann'], ['put', '/line-manager', { staff: [{ id: 't_ann', was: null }], lineManagerId: 't_head' }], ['put', '/staff/t_ann/job-description', { jobDescription: 'x', was: '' }]];
const statuses = async () => { const out = []; for (const [m, u, b] of ROUTES) out.push((await (m === 'get' ? api.get(P + u) : api[m](P + u).send(b))).status); return out; };

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(mongo.getUri(), { dbName: 'staff_perf' });
  const app = express().use(express.json({ limit: '2mb' }));
  app.use(P, require('../../routes/staff-performance'));
  app.use('/api/teachers', require('../../routes/teachers'));
  app.use('/api/settings', require('../../routes/settings'));
  api = supertest(app);
}, 180000);
afterAll(async () => { await mongoose.disconnect(); if (mongo) await mongo.stop(); });
beforeEach(async () => {
  for (const { name } of await mongoose.connection.db.listCollections().toArray()) await col(name).deleteMany({});
  mockLog.mockClear();
  await col('schools').insertMany([{ id: S, name: 'A', staffPerformance: { enabled: true } }, { id: B, name: 'B', staffPerformance: { enabled: true } }]);
  await col('departments').insertMany([{ id: 'd_sci', schoolId: S, name: 'Science' }, { id: 'd_art', schoolId: S, name: 'Arts' }, { id: 'd_sci', schoolId: B, name: 'Other school' }]);
  const t = (id, x = {}, schoolId = S) => ({ id, schoolId, firstName: id.slice(2), lastName: 'X', email: `${id}@a.test`, status: 'active', staffType: 'teacher', ...x });
  await col('teachers').insertMany([t('t_head'), t('t_ann', { departmentId: 'd_sci', userId: 'u_teacher' }), t('t_bob'), t('t_hr', { userId: 'u_hr' }), t('t_left', { status: 'inactive' }), t('t_other', {}, B), t('t_head', { firstName: 'foreign' }, B)]);
  oldId = (await col('teachers').insertOne({ schoolId: S, firstName: 'Old', lastName: 'Record', email: 'old@a.test', status: 'active' })).insertedId;
  await col('users').insertMany([['u_admin', 'admin'], ['u_hr', 'hr'], ['u_teacher', 'teacher'], ['u_parent', 'parent']].map(([id, role]) => ({ id, schoolId: S, name: `${role} name`, email: `${id}@a.test`, role, roles: [role], isActive: true })));
  await col('role_permissions').insertMany([['admin', { teachers: ALL, settings: ALL, hr: ALL }], ['hr', { hr: ALL, teachers: ALL }], ['teacher', { teachers: ['read'] }], ['parent', { [ROW]: ALL }]].map(([roleKey, permissions]) => ({ schoolId: S, roleKey, permissions })));
  [S, B].forEach(s => { invalidatePermCache(s); invalidateModuleConfigCache(s); });
  as('admin');
});

describe('switched off', () => {
  beforeEach(() => turn(false));
  test('no route answers, even for an Admin, and nothing is written', async () => {
    expect(await statuses()).toEqual([403, 403, 403, 403]);
    expect((await person('t_ann')).lineManagerId).toBeUndefined();
  });
  test('a school that never heard of it is off', async () => {
    await col('schools').updateOne({ id: S }, { $unset: { staffPerformance: 1 } });
    expect(await statuses()).toEqual([403, 403, 403, 403]);
  });
  test('HR edits save as before and no history is kept; deleting staff still deletes', async () => {
    expect((await api.put('/api/teachers/t_ann').send({ departmentId: 'd_art' })).status).toBe(200);
    expect((await person('t_ann')).departmentId).toBe('d_art');
    expect(await history()).toEqual([]);
    const r = await api.delete('/api/teachers/bulk').send({ ids: ['t_bob'] });
    expect(r.body.data).toMatchObject({ deleted: 1, archived: 0, skipped: [] });
    expect(await person('t_bob')).toBeNull();
  });
  test('Settings does not list its permission row', async () => {
    const keys = async q => (await api.get(`/api/settings/modules${q}`)).body.data.map(m => m.key);
    expect(await keys('?strict=1')).not.toContain('staff_performance');
    await turn(true);
    expect(await keys('?strict=1')).toContain('staff_performance');
    expect(await keys('')).not.toContain('staff_performance'); // an app loaded before this version
  });
});

describe('the switch', () => {
  test('only an Admin can use it, and everyone\'s settings then say so', async () => {
    await turn(false);
    as('hr'); expect((await api.put(`${P}/switch`).send({ enabled: true })).status).toBe(403);
    as('admin'); expect((await api.put(`${P}/switch`).send({ enabled: 'yes' })).status).toBe(422);
    expect((await api.put(`${P}/switch`).send({ enabled: true })).status).toBe(200);
    for (const r of ['admin', 'teacher']) { as(r); expect((await api.get('/api/settings/school')).body.data.staffPerformanceEnabled).toBe(true); }
    expect((await col('schools').findOne({ id: B })).staffPerformance).toEqual({ enabled: true });
  });
  test('switching off keeps what was recorded', async () => {
    await manage(['t_ann'], 't_head');
    await api.put(`${P}/switch`).send({ enabled: false });
    expect((await person('t_ann')).lineManagerId).toBe('t_head');
    expect(await history()).toHaveLength(1);
  });
});

describe('who may open it', () => {
  const grant = (roleKey, set) => col('role_permissions').updateOne({ schoolId: S, roleKey }, { $set: Object.fromEntries(Object.entries(set).map(([k, v]) => [`permissions.${k}`, v])) }).then(() => invalidatePermCache(S));
  test('full HR and Teachers rights do not open it; its own row does, and seeing is not changing', async () => {
    as('hr'); expect(await statuses()).toEqual([403, 403, 403, 403]);
    await grant('hr', { staff_performance: ALL }); // the module as a whole counts for nothing
    expect(await statuses()).toEqual([403, 403, 403, 403]);
    await grant('hr', { [ROW]: ['read'] });
    expect(await statuses()).toEqual([200, 200, 403, 403]);
    await grant('hr', { [ROW]: ['read', 'create', 'update'] });
    expect(await statuses()).toEqual([200, 200, 200, 200]);
  });
  test('a parent never gets in, whatever is ticked', async () => {
    as('parent'); expect(await statuses()).toEqual([403, 403, 403, 403]);
  });
  test('ticking the row in Settings gives exactly that row', async () => {
    const r = await api.put('/api/settings/school').send({ modulePermissions: { byRole: { hr: { [ROW]: { v: true, e: true, d: true } } } } });
    expect(r.status).toBe(200);
    const p = (await col('role_permissions').findOne({ schoolId: S, roleKey: 'hr' })).permissions;
    expect(p[ROW]).toEqual(['read', 'create', 'update']);
    expect(p.staff_performance).toEqual([]);
  });
  test('the HR module switched off closes it too', async () => {
    await col('schools').updateOne({ id: S }, { $set: { moduleConfig: [{ key: 'hr', enabled: false }] } });
    invalidateModuleConfigCache(S);
    expect(await statuses()).toEqual([403, 403, 403, 403]);
  });
});

describe('line managers', () => {
  test('saving sets them, keeps the history with names and dates, and the list shows them', async () => {
    const r = await manage(['t_ann', String(oldId)], 't_head', null, { effectiveDate: '2026-09-01' });
    expect(r.body.data).toEqual({ changed: 2 });
    const list = (await api.get(`${P}/structure`)).body.data;
    expect(list.find(x => x.id === 't_ann')).toMatchObject({ lineManagerName: 'head X', departmentName: 'Science', managerLeft: false });
    expect(list.find(x => x.id === String(oldId)).lineManagerId).toBe('t_head'); // an old record without an id
    expect(list.map(x => x.id)).not.toContain('t_left');
    const one = (await api.get(`${P}/staff/u_teacher`)).body.data; // found by the login id too
    expect(one.history).toHaveLength(1);
    expect(one.history[0]).toMatchObject({ field: 'lineManagerId', from: null, to: 't_head', toLabel: 'head X', effectiveDate: '2026-09-01', changedByName: 'admin name' });
    expect(mockLog).toHaveBeenCalledWith(expect.objectContaining({ action: 'staff_performance.history_viewed', target: expect.objectContaining({ id: 't_ann' }) }));
  });
  test('nobody manages themselves, directly or in a circle', async () => {
    expect((await manage(['t_ann'], 't_ann')).status).toBe(400);
    await manage(['t_bob'], 't_ann'); await manage(['t_hr'], 't_bob');
    expect((await manage(['t_ann'], 't_hr')).status).toBe(400);
    expect((await person('t_ann')).lineManagerId).toBeUndefined();
    expect((await manage(['t_ann'], 't_head')).status).toBe(200);
  });
  test('someone who left, or works at another school, cannot be chosen', async () => {
    for (const m of ['t_left', 't_other', 'nobody']) expect((await manage(['t_ann'], m)).status).toBe(400);
    for (const id of ['t_left', 't_other']) expect((await manage([id], 't_head')).status).toBe(404);
    expect((await api.get(`${P}/staff/t_other`)).status).toBe(404);
    expect(await history()).toEqual([]);
  });
  test('a change made meanwhile is never overwritten, and one clash saves nobody', async () => {
    await manage(['t_ann'], 't_head');
    const r = await manage(['t_bob', 't_ann'], 't_hr', null);
    expect([r.status, r.body.error.code]).toEqual([409, 'CHANGED']);
    expect((await person('t_bob')).lineManagerId).toBeUndefined();
    expect(await history()).toHaveLength(1);
  });
  test('HR cannot choose their own line manager; an Admin can for them', async () => {
    await col('role_permissions').updateOne({ schoolId: S, roleKey: 'hr' }, { $set: { [`permissions.${ROW}`]: ALL } }); invalidatePermCache(S);
    as('hr'); expect((await manage(['t_hr'], 't_bob')).status).toBe(403);
    as('admin'); expect((await manage(['t_hr'], 't_bob')).status).toBe(200);
  });
  test('the staff form cannot set a line manager or job description', async () => {
    await api.put('/api/teachers/t_ann').send({ phone: '1', lineManagerId: 't_bob', jobDescription: 'x' });
    expect(await person('t_ann')).not.toHaveProperty('lineManagerId');
    expect(await person('t_ann')).not.toHaveProperty('jobDescription');
  });
  test('a future date is refused', async () => {
    expect((await manage(['t_ann'], 't_head', null, { effectiveDate: '2999-01-01' })).status).toBe(422);
  });
});

test('job description: saved, and a second editor is told instead of overwriting', async () => {
  const put = (jobDescription, was) => api.put(`${P}/staff/t_ann/job-description`).send({ jobDescription, was });
  expect((await put('Teaches science', '')).status).toBe(200);
  expect((await put('Something else', '')).status).toBe(409);
  expect((await put('Leads science', 'Teaches science')).status).toBe(200);
  expect((await api.get(`${P}/staff/t_ann`)).body.data.jobDescription).toBe('Leads science');
});

describe('history of changes made elsewhere', () => {
  test('the staff form records role, department and contract, and nothing personal', async () => {
    await api.put('/api/teachers/t_ann').send({ departmentId: 'd_art', contractType: 'part_time', extraRoles: ['hod'], phone: '0700', status: 'on_leave' });
    const rows = await history({ staffId: 't_ann' });
    expect(rows.map(r => r.field).sort()).toEqual(['contractType', 'departmentId', 'extraRoles']);
    expect(rows.find(r => r.field === 'departmentId')).toMatchObject({ from: 'd_sci', fromLabel: 'Science', toLabel: 'Arts', source: 'staff_form', changedBy: 'u_admin' });
  });
  test('saving the form without a role change records nothing', async () => {
    await api.put('/api/teachers/t_ann').send({ departmentId: 'd_sci', extraRoles: [], phone: '0700' });
    expect(await history()).toEqual([]);
  });
  test('a login given another role in Settings is recorded', async () => {
    expect((await api.put('/api/settings/users/u_teacher').send({ role: 'hr' })).status).toBe(200);
    expect(await history({ staffId: 't_ann' })).toEqual([expect.objectContaining({ field: 'staffType', from: 'teacher', to: 'hr', source: 'login_role' })]);
  });
});

describe('removing staff', () => {
  const bulk = ids => api.delete('/api/teachers/bulk').send({ ids });
  test('someone with history is kept as inactive and their login ends; others are deleted', async () => {
    await manage(['t_ann'], 't_head');
    const r = await bulk(['t_ann', 't_bob']);
    expect(r.body.data).toMatchObject({ deleted: 1, archived: 1, usersDeleted: 1, skipped: [] });
    expect(await person('t_ann')).toMatchObject({ status: 'inactive', deletedBy: 'u_admin' });
    expect((await col('users').findOne({ id: 'u_teacher' })).isActive).toBe(false);
    expect(await person('t_bob')).toBeNull();
  });
  test('a line manager is refused until their people are moved, by both delete buttons', async () => {
    await manage(['t_ann'], 't_head');
    expect((await bulk(['t_head'])).body.data.skipped[0].reason).toMatch(/line manager of 1 staff member\./);
    expect((await api.delete('/api/teachers/t_head')).status).toBe(409);
    await manage(['t_ann'], 't_bob', 't_head');
    expect((await api.delete('/api/teachers/t_head')).status).toBe(200);
  });
  test('with the school switched off a former manager can go, but the record is kept', async () => {
    await manage(['t_ann'], 't_head'); await turn(false);
    expect((await bulk(['t_head'])).body.data).toMatchObject({ deleted: 0, archived: 1 });
    await turn(true);
    expect((await api.get(`${P}/structure`)).body.data.find(x => x.id === 't_ann')).toMatchObject({ managerLeft: true, lineManagerName: 'head X' });
  });
});
