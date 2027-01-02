/* ============================================================
   Enrolments in a subject the student's class doesn't offer (v5.350.0).
   Real routes and tenantModel, in-memory MongoDB.

   Mascit, 2027-01: five students were enrolled while in another class, then
   moved, and kept subjects their new class doesn't offer. Nobody was told.
   ============================================================ */
'use strict';

let mockUser, mockScope;
const mockLog = jest.fn(async () => {});
jest.mock('../../middleware/auth', () => ({ authMiddleware: (req, _res, next) => { req.jwtUser = { ...mockUser }; next(); } }));
jest.mock('../../middleware/rbac', () => ({ ...jest.requireActual('../../middleware/rbac'), rbac: () => (_req, _res, next) => next(), hasExplicitSubGrant: jest.fn(async () => false) }));
jest.mock('../../middleware/plan', () => ({ ...jest.requireActual('../../middleware/plan'), planGate: () => (_req, _res, next) => next() }));
jest.mock('../../middleware/module-gate', () => ({ ...jest.requireActual('../../middleware/module-gate'), moduleGate: () => (_req, _res, next) => next() }));
jest.mock('../../middleware/scopeMiddleware', () => ({ scopeMiddleware: (req, _res, next) => { req.scope = mockScope; next(); } }));
jest.mock('../../services/audit', () => ({ log: (...a) => mockLog(...a) }));

const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoose = require('mongoose');
const express = require('express');
const supertest = require('supertest');

const S = 'sch_a', OTHER = 'sch_b';
let mongo, app;
const col = (c) => mongoose.connection.db.collection(c);
const api = () => supertest(app);
const kid = (id, classId, over = {}) => ({ id, schoolId: S, firstName: id, lastName: 'K', classId, status: 'active', _v: 1, ...over });
const link = (classId, subjectId, comp = false, schoolId = S) => ({ id: `${schoolId}_${classId}_${subjectId}`, schoolId, classId, subjectId, isCompulsoryForClass: comp, isActive: true });
const enrol = (studentId, subjectId, classId, schoolId = S) => ({ id: `e_${schoolId}_${studentId}_${subjectId}`, schoolId, studentId, subjectId, classId });
const rows = () => col('student_subjects').find({}).sort({ id: 1 }).toArray();
const list = async (q = '') => (await api().get(`/api/student-subjects/not-offered${q}`).expect(200)).body.data;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri(), { dbName: 'enrolment_fit' });
  app = express();
  app.use(express.json());
  app.use('/api/students', require('../../routes/students'));
  app.use('/api/student-subjects', require('../../routes/student-subjects'));
}, 180000);
afterAll(async () => { await mongoose.disconnect(); if (mongo) await mongo.stop(); });

beforeEach(async () => {
  mockUser = { userId: 'u1', schoolId: S, role: 'admin', roles: ['admin'] };
  mockScope = null;
  mockLog.mockClear();
  for (const { name } of await mongoose.connection.db.listCollections().toArray()) await col(name).deleteMany({});
  await col('classes').insertMany(['y10', 'y11', 'y12', 'y13'].map((id, i) => ({ id, schoolId: S, name: `Year ${10 + i}`, order: i })));
  await col('classes').insertOne({ id: 'y13', schoolId: OTHER, name: 'Other 13' });
  await col('subjects').insertMany(['psy', 'bus', 'mec'].map(id => ({ id, schoolId: S, name: { psy: 'Psychology', bus: 'Business', mec: 'Mechanics' }[id], isActive: true })));
  await col('class_subjects').insertMany([link('y12', 'psy'), link('y12', 'bus'), link('y13', 'bus'), link('y13', 'mec'), link('y11', 'bus'), link('y13', 'psy', false, OTHER)]);
  await col('students').insertMany([kid('ana', 'y12'), kid('ben', 'y13'), kid('cy', 'y13')]);
  await col('students').insertOne({ ...kid('zed', 'y13'), schoolId: OTHER });
  await col('student_subjects').insertMany([enrol('ana', 'psy', 'y12'), enrol('ana', 'bus', 'y12'), enrol('zed', 'mec', 'y13', OTHER)]);
}, 60000);

describe('enrolling', () => {
  test('one student: refused when their class does not offer it, and nothing is saved', async () => {
    const before = await rows();
    const r = await api().post('/api/student-subjects').send({ studentId: 'ben', subjectId: 'psy' });
    expect(r.status).toBe(400);
    expect(JSON.stringify(r.body)).toMatch(/Psychology is not in Year 13's curriculum/);
    expect(await rows()).toEqual(before);
  });
  test('a whole class: refused the same way', async () => {
    const r = await api().post('/api/student-subjects/bulk').send({ classId: 'y13', subjectId: 'psy' });
    expect(r.status).toBe(400);
    expect(await col('student_subjects').countDocuments({ studentId: { $in: ['ben', 'cy'] } })).toBe(0);
  });
  test('a subject the class offers still works, one by one and for the class', async () => {
    await api().post('/api/student-subjects').send({ studentId: 'ben', subjectId: 'mec' }).expect(201);
    const r = await api().post('/api/student-subjects/bulk').send({ classId: 'y13', subjectId: 'mec' }).expect(200);
    expect(r.body.data.enrolled).toBe(1);
  });
  test('a class saved without the standard id is matched by either form', async () => {
    const _id = new mongoose.Types.ObjectId();
    await col('classes').insertOne({ _id, id: 'new-form', schoolId: S, name: 'Year 9' });
    await col('class_subjects').insertOne(link(String(_id), 'psy'));
    await col('students').insertOne(kid('old', 'new-form'));
    await api().post('/api/student-subjects').send({ studentId: 'old', subjectId: 'psy' }).expect(201);
    expect(await list()).toEqual([]);
  });
  test('a student with no class yet can be enrolled, as before', async () => {
    await col('students').insertOne(kid('new', null));
    await api().post('/api/student-subjects').send({ studentId: 'new', subjectId: 'psy' }).expect(201);
  });
});

describe('changing class', () => {
  test('the reply names what the new class does not offer, and no enrolment is touched', async () => {
    const before = await rows();
    const r = await api().put('/api/students/ana').send({ classId: 'y13' }).expect(200);
    expect(r.body.data.classId).toBe('y13');
    expect(r.body.data.subjectsNotOffered).toMatchObject([{ enrolmentId: 'e_sch_a_ana_psy', subjectName: 'Psychology', className: 'Year 13', fromClassName: 'Year 12', subjectActive: true }]);
    expect(await rows()).toEqual(before);
    expect(mockLog.mock.calls.map(c => c[0]).find(x => x.action === 'student.class_changed').details).toMatchObject({ from: 'y12', to: 'y13', subjectsNotOffered: ['Psychology'] });
  });
  test('any other edit, and a move where everything fits, says nothing', async () => {
    const edit = await api().put('/api/students/ana').send({ firstName: 'Anna' }).expect(200);
    expect(edit.body.data).not.toHaveProperty('subjectsNotOffered');
    await col('class_subjects').insertOne(link('y13', 'psy'));
    const move = await api().put('/api/students/ana').send({ classId: 'y13' }).expect(200);
    expect(move.body.data).not.toHaveProperty('subjectsNotOffered');
  });
});

describe('Subjects → Warnings list', () => {
  beforeEach(async () => { await col('students').updateOne({ id: 'ana' }, { $set: { classId: 'y13' } }); });
  test('lists this school only', async () => {
    expect((await list()).map(x => [x.studentId, x.subjectId])).toEqual([['ana', 'psy']]);
    mockUser.schoolId = OTHER;
    expect((await list()).map(x => [x.studentId, x.className])).toEqual([['zed', 'Other 13']]);
  });
  test('leaves out students who have left, and clears once the class offers it', async () => {
    await col('students').updateOne({ id: 'ana' }, { $set: { status: 'transferred' } });
    expect(await list()).toEqual([]);
    await col('students').updateOne({ id: 'ana' }, { $set: { status: 'active' } });
    await col('class_subjects').insertOne(link('y13', 'psy'));
    expect(await list()).toEqual([]);
  });
  test('filters by class, and says when a subject is switched off', async () => {
    await col('subjects').updateOne({ id: 'psy' }, { $set: { isActive: false } });
    expect(await list('?classId=y12')).toEqual([]);
    expect(await list('?classId=y13')).toMatchObject([{ subjectActive: false }]);
  });
});

describe('year-end promotion', () => {
  const promotions = [
    { fromClassId: 'y10', toClassId: 'y11' }, { fromClassId: 'y11', toClassId: 'y12' },
    { fromClassId: 'y12', toClassId: 'y13' }, { fromClassId: 'y13', toClassId: null },
  ];
  beforeEach(async () => { await col('students').insertMany([kid('ten', 'y10'), kid('eleven', 'y11')]); });
  const classes = async () => Object.fromEntries((await col('students').find({ schoolId: S }).toArray()).map(s => [s.id, s.status === 'graduated' ? 'graduated' : s.classId]));

  test.each([['in order', promotions], ['in reverse', [...promotions].reverse()]])('each student moves up one class only (%s)', async (_n, list2) => {
    await api().post('/api/students/promote').send({ promotions: list2 }).expect(200);
    expect(await classes()).toEqual({ ten: 'y11', eleven: 'y12', ana: 'y13', ben: 'graduated', cy: 'graduated' });
    expect((await col('students').findOne({ id: 'zed' })).classId).toBe('y13');
  });
  test('the preview and the run report the same numbers and the same subjects, and remove nothing', async () => {
    const before = await rows();
    const pre = (await api().post('/api/students/promote').send({ dryRun: true, promotions }).expect(200)).body.data;
    const run = (await api().post('/api/students/promote').send({ promotions }).expect(200)).body.data;
    expect(pre.totals).toMatchObject({ promoted: 3, graduated: 2 });
    expect(run.totals).toMatchObject({ promoted: 3, graduated: 2 });
    for (const r of [pre, run]) expect(r.summary[2].subjectsNotOffered).toEqual([{ subjectId: 'psy', subjectName: 'Psychology', students: 1 }]);
    expect(await rows()).toEqual(before);
  });
  test('a class listed twice is moved once', async () => {
    await api().post('/api/students/promote').send({ promotions: [{ fromClassId: 'y12', toClassId: 'y13' }, { fromClassId: 'y12', toClassId: 'y11' }] }).expect(200);
    expect((await classes()).ana).toBe('y13');
  });
});
