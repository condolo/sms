/* ============================================================
   Two people editing the same class, stream or staff member (v5.325.0). The real
   form helper (client/src/utils/editChanges.js), the real routes, in-memory MongoDB.
   School B holds the same names and must never change.
   ============================================================ */
'use strict';

let mockUser, mockPerms;
const mockCan = (m, a) => mockPerms === true || !!mockPerms[m]?.includes(a);
jest.mock('../../middleware/auth', () => ({ ...jest.requireActual('../../middleware/auth'), authMiddleware: (req, _res, next) => { req.jwtUser = { ...mockUser }; next(); } }));
jest.mock('../../middleware/rbac', () => ({
  ...jest.requireActual('../../middleware/rbac'),
  rbac: (m, a) => (_q, s, n) => (mockCan(m, a) ? n() : s.status(403).json({ success: false, error: { message: 'no permission' } })),
  hasExplicitSubGrant: async (_r, m, k, a) => mockPerms === true || mockCan(`${m}__${k}`, a),
  hasPermission: async () => true,
  effectivePerms: async () => mockPerms,
}));
jest.mock('../../middleware/plan', () => ({ ...jest.requireActual('../../middleware/plan'), planGate: () => (_q, _s, n) => n() }));
jest.mock('../../middleware/module-gate', () => ({ ...jest.requireActual('../../middleware/module-gate'), moduleGate: () => (_q, _s, n) => n() }));
jest.mock('../../services/audit', () => ({ log: jest.fn(async () => {}) }));

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { MongoMemoryReplSet } = require('mongodb-memory-server');
const mongoose = require('mongoose');
const express = require('express');
const supertest = require('supertest');

const box = {};
vm.runInNewContext(`${fs.readFileSync(path.join(__dirname, '../../../client/src/utils/editChanges.js'), 'utf8').replace(/^export\s+/gm, '')}\nthis.editPayload = editPayload;`, box);

const S = 'sch_a', B = 'sch_b';
let mongo, api, otherBefore;
const col = c => mongoose.connection.db.collection(c);
const KINDS = ['classes', 'streams', 'teachers', 'subjects', 'users'];
const id = { classes: 'c1', streams: 'x1', teachers: 't1' };
const stored = kind => col(kind).findOne({ schoolId: S, id: id[kind] });
const other = async () => JSON.stringify(await Promise.all(KINDS.map(c => col(c).find({ schoolId: B }).toArray())));
const open = async kind => { const r = await api.get(`/api/${kind}/${id[kind]}`); expect(r.status).toBe(200); return r.body.data; };
const send = (kind, body) => api.put(`/api/${kind}/${id[kind]}`).send(body);
const keys = { subjects: ['subjectIds', 'subjects'] };
/** What an edit form sends after `opened` has been changed by `patch`. */
const save = (kind, opened, patch) => {
  const toForm = r => Object.fromEntries(Object.keys(patch).map(k => [k, (k === 'subjects' ? r.subjectIds : r[k]) ?? '']));
  return send(kind, box.editPayload({ opened, form: { ...toForm(opened), ...patch }, toForm, keys }));
};
const clash = r => { expect([r.status, r.body.error?.code]).toEqual([409, 'EDIT_CLASH']); return [...r.body.error.fields].sort(); };
const saved = r => { if (r.status !== 200) throw new Error(`${r.status} ${JSON.stringify(r.body)}`); return r.body.data; };

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(mongo.getUri(), { dbName: 'staffclass' });
  const app = express().use(express.json()).use((q, _s, n) => { q.jwtUser = { ...mockUser }; n(); });
  for (const kind of ['classes', 'streams', 'teachers']) { const r = require(`../../routes/${kind}`); app.use(`/api/${kind}`, r.router || r); }
  api = supertest(app);
}, 180000);
afterAll(async () => { await mongoose.disconnect(); if (mongo) await mongo.stop(); });

beforeEach(async () => {
  mockUser = { userId: 'u1', schoolId: S, role: 'admin', roles: ['admin'] };
  mockPerms = true;
  for (const c of [...KINDS, 'schools']) await col(c).deleteMany({});
  for (const schoolId of [S, B]) {
    const x = schoolId === S ? '' : '_b'; // `id` is unique across schools for some of these
    await col('schools').insertOne({ id: schoolId, name: schoolId, plan: 'enterprise' });
    await col('users').insertOne({ id: 'u1' + x, schoolId, email: 'ann@x.test', isActive: true });
    await col('subjects').insertMany([{ id: 'mat' + x, schoolId, name: 'Mathematics' }, { id: 'eng' + x, schoolId, name: 'English' }]);
    await col('classes').insertOne({ id: 'c1' + x, schoolId, name: 'Year 8', order: 3, status: 'active' });
    await col('streams').insertOne({ id: 'x1' + x, schoolId, classId: 'c1' + x, name: 'Red', room: '4', capacity: 30, formTeacherId: 't1' + x, status: 'active' });
    await col('teachers').insertOne({ id: 't1' + x, schoolId, firstName: 'Ann', lastName: 'Osei', email: 'ann@x.test', phone: '1', subjects: ['mat' + x], extraRoles: [], departmentId: 'd1',
      dateOfBirth: '1990-04-02T00:00:00.000Z', gender: 'female', nextOfKin: { name: 'Ben', phone: '9', relationship: 'Spouse' }, status: 'active' });
  }
  otherBefore = await other();
});
afterEach(async () => { expect(await other()).toBe(otherBefore); });

const CASES = [
  ['classes',  { description: 'Upper' }, { order: 4 },             'name', 'Year 8 North', 'Year 8 South'],
  ['streams',  { room: '7' },            { capacity: 25 },         'formTeacherId', 't2', 't3'],
  ['teachers', { phone: '0700' },        { address: 'New road' },  'qualifications', 'BSc', 'BEd'],
];
describe.each(CASES)('%s', (kind, a, b, field, x, y) => {
  test('different details: both are kept', async () => {
    const [one, two] = [await open(kind), await open(kind)];
    saved(await save(kind, one, a));
    saved(await save(kind, two, b));
    expect(await stored(kind)).toMatchObject({ ...a, ...b });
  });

  test('the same detail: the second is stopped, nothing is written, and it can then be kept', async () => {
    const [one, two] = [await open(kind), await open(kind)];
    saved(await save(kind, one, { [field]: x }));
    const before = await stored(kind);
    expect(clash(await save(kind, two, { [field]: y, status: 'inactive' }))).toEqual([field]);
    expect(await stored(kind)).toEqual(before);
    saved(await save(kind, { ...two, [field]: x }, { [field]: y })); // "Keep mine"
    expect((await stored(kind))[field]).toBe(y);
  });

  test('at the same moment: exactly one is saved', async () => {
    for (let i = 0; i < 5; i++) {
      const opened = await open(kind);
      const r = await Promise.all([`p${i}`, `q${i}`].map(v => save(kind, opened, { [field]: v })));
      expect(r.map(q => q.status).sort()).toEqual([200, 409]);
      expect((await stored(kind))[field]).toBe(r[0].status === 200 ? `p${i}` : `q${i}`);
    }
  });

  test('a page opened before the update, and a wrong record, behave as before', async () => {
    saved(await send(kind, { status: 'inactive' }));
    const doc = await stored(kind);
    expect(doc.status).toBe('inactive');
    expect('_base' in doc).toBe(false);
    expect((await api.put(`/api/${kind}/${id[kind]}_b`).send({ status: 'active' })).status).toBe(404); // the other school's
  });
});

test('a class order and a stream capacity can be cleared', async () => {
  saved(await save('classes', await open('classes'), { order: null }));
  saved(await save('streams', await open('streams'), { capacity: null }));
  expect([(await stored('classes')).order, (await stored('streams')).capacity]).toEqual([null, null]);
  expect((await send('classes', { order: 'x' })).status).toBe(422);
});

describe('staff', () => {
  test('subjects come back as names to show and codes to edit, and codes are what is stored', async () => {
    const t = await open('teachers');
    expect([t.subjects, t.subjectIds]).toEqual([['Mathematics'], ['mat']]);
    const after = saved(await save('teachers', t, { subjects: [...t.subjectIds, 'eng'] }));
    expect([after.subjects, after.subjectIds]).toEqual([['Mathematics', 'English'], ['mat', 'eng']]);
    expect((await stored('teachers')).subjects).toEqual(['mat', 'eng']);
    // Someone else, still on the old page, changes the subjects too.
    expect(clash(await save('teachers', t, { subjects: [] }))).toEqual(['subjects']);
  });

  test('a responsibility is not given for a department someone else has just changed', async () => {
    const [one, two] = [await open('teachers'), await open('teachers')];
    saved(await save('teachers', one, { departmentId: 'd2' }));
    expect(clash(await save('teachers', two, { extraRoles: ['hod'] }))).toEqual(['departmentId']);
    expect((await stored('teachers')).extraRoles).toEqual([]);
  });

  test('details can be cleared; a blank gender no longer blocks the save; dates with a time do not clash', async () => {
    const t = await open('teachers');
    saved(await save('teachers', t, { phone: '', gender: '', dateOfBirth: '1991-01-01' }));
    expect(await stored('teachers')).toMatchObject({ phone: '', gender: null, dateOfBirth: '1991-01-01' });
  });

  test('a form default for a detail that was never set is saved', async () => {
    const t = await open('teachers');
    const toForm = r => ({ contractType: r.contractType ?? 'full_time', address: r.address ?? '' });
    saved(await send('teachers', box.editPayload({ opened: t, form: { ...toForm(t), address: 'A' }, toForm })));
    expect((await stored('teachers')).contractType).toBe('full_time');
    expect(box.editPayload({ opened: { address: 'A' }, form: { address: 'A' }, toForm: r => ({ address: r.address }) })).toBeNull();
  });

  test('a blank next of kin is not a change, so it neither clashes nor wipes the one someone else added', async () => {
    await col('teachers').updateOne({ schoolId: S, id: 't1' }, { $unset: { nextOfKin: 1 } });
    const blank = { name: '', phone: '', relationship: '' };
    const page = await open('teachers');
    saved(await save('teachers', await open('teachers'), { nextOfKin: { name: 'Eve', phone: '2', relationship: 'Sister' } }));
    const toForm = r => ({ nextOfKin: r.nextOfKin ?? blank, address: r.address ?? '' });
    saved(await send('teachers', box.editPayload({ opened: page, form: { nextOfKin: blank, address: 'New' }, toForm })));
    expect(await stored('teachers')).toMatchObject({ address: 'New', nextOfKin: { name: 'Eve' } });
  });

  test('made-up field names in the comparison are ignored', async () => {
    saved(await send('teachers', { phone: '8', _base: { phone: '1', constructor: 'x', hasOwnProperty: 'x', $where: 'x', nationalId: 'guess' } }));
    saved(await api.put('/api/teachers/me').send({ phone: '9', _base: { phone: '8', constructor: 'x', $where: 'x' } }));
    expect((await stored('teachers')).phone).toBe('9');
  });

  test('someone changing their own details does not undo HR, and is told about the same one', async () => {
    const mine = async () => (await api.get('/api/teachers/me')).body.data;
    const put = (opened, patch) => { const toForm = r => Object.fromEntries(Object.keys(patch).map(k => [k, r[k] ?? null])); return api.put('/api/teachers/me').send(box.editPayload({ opened, form: patch, toForm })); };
    const page = await mine();
    saved(await save('teachers', await open('teachers'), { address: 'HR road', specialization: 'Algebra' }));
    saved(await put(page, { qualifications: 'BSc' }));
    expect(await stored('teachers')).toMatchObject({ address: 'HR road', qualifications: 'BSc' });
    expect(clash(await put(page, { address: 'My road' }))).toEqual(['address']);
    expect((await stored('teachers')).address).toBe('HR road');
    const r = await api.put('/api/teachers/me').send({ phone: '5', _base: { phone: '1', extraRoles: ['x'], nationalId: 'guess' } });
    expect(saved(r).phone).toBe('5'); // details they cannot see are never compared
    expect('_base' in (await stored('teachers'))).toBe(false);
  });
});
