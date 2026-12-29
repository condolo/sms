/* ============================================================
   Two people editing the same student (v5.323.0). The real form helper
   (client/src/utils/editChanges.js), the real route, in-memory MongoDB.
   School B holds a student with the same id and must never change.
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
vm.runInNewContext(`${fs.readFileSync(path.join(__dirname, '../../../client/src/utils/editChanges.js'), 'utf8').replace(/^export\s+/gm, '')}\nthis.changedFields = changedFields;`, box);

const S = 'sch_a', B = 'sch_b';
let mongo, api, otherBefore;
const col = c => mongoose.connection.db.collection(c);
const stored = (schoolId = S) => col('students').findOne({ schoolId, id: 's1' });
const open = async () => { const r = await api.get('/api/students/s1'); expect(r.status).toBe(200); return r.body.data; };
const send = payload => api.put('/api/students/s1').send(payload);
/** What the Edit form sends after `opened` has been changed by `patch`. */
const save = (opened, patch) => { const { changes, base } = box.changedFields(opened, { ...opened, ...patch }); return send({ ...changes, _base: base }); };
const saveMedical = (opened, patch) => { const { changes, base } = box.changedFields(opened.medical || {}, { ...opened.medical, ...patch }); return send({ medical: changes, _base: { medical: base } }); };
const clash = r => { expect([r.status, r.body.error?.code]).toEqual([409, 'EDIT_CLASH']); return [...r.body.error.fields].sort(); };
const saved = r => { if (r.status !== 200) throw new Error(`${r.status} ${JSON.stringify(r.body)}`); return r.body.data; };

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(mongo.getUri(), { dbName: 'twoeditors' });
  api = supertest(express().use(express.json()).use('/api/students', (q, _s, n) => { q.jwtUser = { ...mockUser }; n(); }, require('../../routes/students')));
}, 180000);
afterAll(async () => { await mongoose.disconnect(); if (mongo) await mongo.stop(); });

beforeEach(async () => {
  mockUser = { userId: 'u1', schoolId: S, role: 'admin', roles: ['admin'] };
  mockPerms = true;
  for (const c of ['schools', 'students', 'classes', 'streams', 'users', 'learner_rates']) await col(c).deleteMany({});
  for (const schoolId of [S, B]) {
    await col('schools').insertOne({ id: schoolId, name: schoolId, plan: 'enterprise', admissionConfig: { learnerTypes: { enabled: true } } });
    await col('classes').insertMany([{ id: 'c1', schoolId, name: 'Year 8' }, { id: 'c2', schoolId, name: 'Year 9' }]);
    await col('streams').insertMany([{ id: 'x1', schoolId, classId: 'c1', name: 'Red' }, { id: 'x2', schoolId, classId: 'c1', name: 'Blue' }, { id: 'y1', schoolId, classId: 'c2', name: 'Green' }]);
    // className is left out, as on older records: the profile fills it in when read.
    await col('students').insertOne({ id: 's1', schoolId, firstName: 'Ada', lastName: 'Osei', status: 'active', classId: 'c1', streamId: 'x1', address: 'Old road',
      dateOfBirth: new Date('2012-03-01'), motherName: 'Mary', motherPhone: '1', medical: { allergies: 'Nuts', emergencyName: 'Mary', parentConsentGiven: true, parentConsentRecordedAt: 'T0', parentConsentRecordedBy: 'nurse' } });
  }
  otherBefore = JSON.stringify(await stored(B));
});
afterEach(async () => { expect(JSON.stringify(await stored(B))).toBe(otherBefore); });

test('different details: both people\'s work is kept', async () => {
  const [one, two] = [await open(), await open()];
  saved(await save(one, { address: 'New road' }));
  saved(await save(two, { phone: '0700', gender: 'female' }));
  expect(await stored()).toMatchObject({ address: 'New road', phone: '0700', gender: 'female', firstName: 'Ada' });
});

test('the same detail: the second save is stopped, nothing is written, and it can then be kept', async () => {
  const [one, two] = [await open(), await open()];
  saved(await save(one, { address: 'New road' }));
  expect(clash(await save(two, { address: 'Third road', phone: '0700' }))).toEqual(['address']);
  expect(await stored()).toMatchObject({ address: 'New road' });
  expect(await stored()).not.toHaveProperty('phone');
  // "Keep mine": the form now knows the other person's value.
  const { changes, base } = box.changedFields({ ...two, address: 'New road' }, { ...two, address: 'Third road', phone: '0700' });
  saved(await send({ ...changes, _base: base }));
  expect(await stored()).toMatchObject({ address: 'Third road', phone: '0700' });
});

test('both typing the same thing is not a clash; clearing a detail someone changed is', async () => {
  const [one, two, three] = [await open(), await open(), await open()];
  saved(await save(one, { address: 'New road' }));
  saved(await save(two, { address: 'New road' }));
  expect(clash(await save(three, { address: '' }))).toEqual(['address']);
});

test('changed elsewhere, without a version count (import, promotion): still caught', async () => {
  const one = await open();
  await col('students').updateOne({ schoolId: S, id: 's1' }, { $set: { address: 'Imported' } });
  expect(clash(await save(one, { address: 'Mine' }))).toEqual(['address']);
});

test('a stream is not saved onto a class the student has left', async () => {
  const [one, two] = [await open(), await open()];
  saved(await save(one, { classId: 'c2', className: 'Year 9', streamId: 'y1', streamName: 'Green' }));
  expect(clash(await save(two, { streamId: 'x2', streamName: 'Blue' }))).toEqual(['classId', 'streamId']);
  expect(await stored()).toMatchObject({ classId: 'c2', streamId: 'y1' });
});

test('a parent\'s phone is not saved onto a different parent', async () => {
  const [one, two] = [await open(), await open()];
  saved(await save(one, { motherName: 'Grace' }));
  expect(clash(await save(two, { motherPhone: '2' }))).toEqual(['motherName']);
});

test('a date held as a date is not mistaken for a change', async () => {
  saved(await save(await open(), { dateOfBirth: '2012-04-02' }));
  expect((await stored()).dateOfBirth).toBe('2012-04-02');
});

test('medical: different details are both kept, the consent record stays, the same detail clashes', async () => {
  const [one, two, three] = [await open(), await open(), await open()];
  saved(await saveMedical(one, { allergies: 'Nuts, eggs' }));
  saved(await saveMedical(two, { hasAsthma: true }));
  expect((await stored()).medical).toEqual({ allergies: 'Nuts, eggs', hasAsthma: true, emergencyName: 'Mary', parentConsentGiven: true, parentConsentRecordedAt: 'T0', parentConsentRecordedBy: 'nurse' });
  expect(clash(await saveMedical(three, { allergies: 'None' }))).toEqual(['medical.allergies']);
});

test('editing the profile never rewrites medical details, and works without the medical permission', async () => {
  const one = await open();
  saved(await saveMedical(await open(), { allergies: 'Eggs' }));
  mockUser = { ...mockUser, role: 'registrar', roles: ['registrar'] };
  mockPerms = { students: ['read', 'update'] };
  saved(await save(one, { address: 'New road' }));
  expect((await stored()).medical.allergies).toBe('Eggs');
});

test('the check cannot be used to test guesses about hidden details', async () => {
  mockUser = { ...mockUser, role: 'registrar', roles: ['registrar'] };
  mockPerms = { students: ['read', 'update'] };
  const r = saved(await send({ address: 'x', _base: { address: 'Old road', medical: { allergies: 'Guess' }, medicalNotes: 'Guess', updatedBy: 'Guess' } }));
  expect(JSON.stringify(r)).not.toMatch(/Nuts/);
  expect(await stored()).not.toHaveProperty('_base');
});

test('hours clash when someone else changed them; so does the rate', async () => {
  const slot = [{ day: 'monday', startTime: '08:00', endTime: '09:00' }];
  const [one, two] = [await open(), await open()];
  saved(await save(one, { learnerType: 'part_time', partTimeSchedule: slot }));
  expect(clash(await save(two, { learnerType: 'part_time', partTimeSchedule: [{ ...slot[0], endTime: '10:00' }] }))).toEqual(['partTimeSchedule']);
  const now = { basis: 'hour', amount: 500 };
  saved(await send({ partTimeRate: now, _base: { partTimeRate: null } }));
  expect(clash(await send({ partTimeRate: { basis: 'hour', amount: 900 }, _base: { partTimeRate: null } }))).toEqual(['partTimeRate']);
  saved(await send({ partTimeRate: { basis: 'hour', amount: 900 }, _base: { partTimeRate: now } }));
  expect(await col('learner_rates').findOne({ schoolId: S, studentId: 's1' })).toMatchObject({ amount: 900 });
});

test('two saves at the same moment: one wins, the other is told', async () => {
  for (let i = 0; i < 8; i++) {
    const [one, two] = [await open(), await open()];
    const r = await Promise.all([save(one, { address: `one ${i}` }), save(two, { address: `two ${i}` })]);
    expect(r.map(x => x.status).sort()).toEqual([200, 409]);
    expect((await stored()).address).toBe(r[0].status === 200 ? `one ${i}` : `two ${i}`);
  }
});

test('an older open page or a single button, which sends no _base, still saves', async () => {
  saved(await send({ address: 'Plain' }));
  expect(await stored()).toMatchObject({ address: 'Plain' });
});
