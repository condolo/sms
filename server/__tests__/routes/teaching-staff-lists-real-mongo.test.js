/* Staff who are not teachers are not treated as teachers (v5.353.0). Real routes, in-memory MongoDB. */
'use strict';

let mockUser;
jest.mock('../../middleware/auth', () => ({ authMiddleware: (req, _res, next) => { req.jwtUser = { ...mockUser }; next(); } }));
jest.mock('../../middleware/plan', () => ({ ...jest.requireActual('../../middleware/plan'), planGate: () => (_req, _res, next) => next() }));
jest.mock('../../middleware/module-gate', () => ({ ...jest.requireActual('../../middleware/module-gate'), moduleGate: () => (_req, _res, next) => next() }));

const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoose = require('mongoose');
const express = require('express');
const supertest = require('supertest');

const S = 'sch_a', OTHER = 'sch_b';
let mongo, app;
const col = c => mongoose.connection.db.collection(c);

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri(), { dbName: 'teaching_staff' });
  app = express(); app.use(express.json());
  app.use('/api/timetable', require('../../routes/timetable'));
  app.use('/api/teachers', require('../../routes/teachers'));
}, 180000);
afterAll(async () => { await mongoose.disconnect(); if (mongo) await mongo.stop(); });

beforeEach(async () => {
  mockUser = { userId: 'u_admin', schoolId: S, role: 'superadmin', roles: ['superadmin'] };
  for (const { name } of await mongoose.connection.db.listCollections().toArray()) await col(name).deleteMany({});
  await col('schools').insertOne({ id: S, name: 'A' });
  const t = (id, over = {}) => ({ id, userId: `u_${id}`, schoolId: S, firstName: id, lastName: 'X', status: 'active', ...over });
  await col('teachers').insertMany([t('hr', { staffType: 'hr' }), t('fin'), t('dep', { staffType: 'deputy' }), t('tea'), t('away')]);
  const u = (id, role, schoolId = S) => ({ id: `u_${id}`, schoolId, role, roles: [role], isActive: true, email: `${id}.${schoolId}@x.test` });
  // The other school's row shares an id and says "teacher": it must never be read.
  await col('users').insertMany([u('hr', 'hr'), u('fin', 'finance'), u('dep', 'deputy'), u('tea', 'teacher'), u('away', 'teacher')]);
  await col('teaching_assignments').insertOne({ id: 'x', schoolId: OTHER, teacherId: 'fin', classId: 'c', subjectId: 's' });
});

const teachingOf = rows => Object.fromEntries(rows.map(r => [r.teacherId || String(r.id).replace(/^u_/, ''), r.teaching]));
const WANT = { hr: false, fin: false, dep: false, tea: true, away: true };

test('allocation: only teachers are counted, and another school\'s assignment does not matter', async () => {
  const r = await supertest(app).get('/api/timetable/allocation');
  expect(r.status).toBe(200);
  expect(teachingOf(r.body.data.teachers)).toEqual(WANT);
  expect(r.body.data.summary).toMatchObject({ teachers: 2, teachersWithNoClasses: 2 });
});

test('a deputy given a class counts as a teacher', async () => {
  await col('teaching_assignments').insertOne({ id: 'y', schoolId: S, teacherId: 'u_dep', classId: 'c', subjectId: 's' });
  const r = await supertest(app).get('/api/timetable/allocation');
  expect(teachingOf(r.body.data.teachers)).toMatchObject({ dep: true });
});

test('staff list marks teachers only when asked, and never adds role details', async () => {
  const plain = await supertest(app).get('/api/teachers?limit=50');
  expect(plain.body.data.every(t => !('teaching' in t))).toBe(true);
  const r = await supertest(app).get('/api/teachers?limit=50&withTeaching=true');
  expect(teachingOf(r.body.data)).toEqual(WANT);
  expect(r.body.data.every(t => !('roles' in t))).toBe(true);
});

test('lesson cover: other staff can be picked by hand but are never suggested or auto-assigned', async () => {
  const sub = { id: 'sub1', schoolId: S, date: '2027-01-04', period: '1', status: 'uncovered', originalTeacherId: 'u_away', subject: 'Maths' };
  await col('substitutions').insertOne(sub);
  const av = (await supertest(app).get('/api/timetable/available-teachers?date=2027-01-04&period=1&subject=Maths')).body.data.available;
  expect(av.find(a => a.suggested).id).toBe('u_tea');
  expect(teachingOf(av)).toEqual({ hr: false, fin: false, dep: false, tea: true });

  await col('teachers').updateOne({ id: 'tea' }, { $set: { status: 'inactive' } });
  const none = (await supertest(app).get('/api/timetable/available-teachers?date=2027-01-04&period=1&subject=Maths')).body.data.available;
  expect(none.some(a => a.suggested)).toBe(false);
  expect((await supertest(app).post('/api/timetable/substitutions/auto-assign').send({ date: '2027-01-04' })).body.data.assigned).toBe(0);

  await col('teachers').updateOne({ id: 'tea' }, { $set: { status: 'active' } });
  expect((await supertest(app).post('/api/timetable/substitutions/auto-assign').send({ date: '2027-01-04' })).body.data.assigned).toBe(1);
  expect((await col('substitutions').findOne({ id: 'sub1' })).substituteTeacherId).toBe('u_tea');
});
