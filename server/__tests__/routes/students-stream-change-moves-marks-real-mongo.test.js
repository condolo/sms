/* ============================================================
   A student's marks follow a stream change in the same class (v5.315.4).
   Real students route, real tenantModel, in-memory MongoDB.

   Reported live (Mascit, 2026-12-17): Maluak Madhieu had no stream, was
   then put in 8A, and his earlier Physics End-Term stayed filed under
   streamId "" — so it dropped out of the 8A class teacher's view.
   ============================================================ */
'use strict';

let mockUser;
jest.mock('../../middleware/auth', () => ({ authMiddleware: (req, _res, next) => { req.jwtUser = { ...mockUser }; next(); } }));
jest.mock('../../middleware/rbac', () => ({ ...jest.requireActual('../../middleware/rbac'), rbac: () => (_req, _res, next) => next(), hasExplicitSubGrant: jest.fn(async () => false) }));
jest.mock('../../middleware/plan', () => ({ ...jest.requireActual('../../middleware/plan'), planGate: () => (_req, _res, next) => next() }));
jest.mock('../../middleware/module-gate', () => ({ ...jest.requireActual('../../middleware/module-gate'), moduleGate: () => (_req, _res, next) => next() }));
jest.mock('../../services/audit', () => ({ log: jest.fn(async () => {}) }));

const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoose = require('mongoose');
const express = require('express');
const supertest = require('supertest');

const S = 'sch_mla_test';
const Y8 = 'cls_y8';
const Y9 = 'cls_y9';
const S8A = 'strm_8a';
const S8B = 'strm_8b';
const S9A = 'strm_9a';
let mongo, app;
const col = (c) => mongoose.connection.db.collection(c);
const mark = (id, over) => ({ id, schoolId: S, studentId: 'stu_m', classId: Y8, subjectId: 'subj_phy', termNumber: 1, assessmentType: 'ET', instance: 1, rawScore: 63, isPublished: true, isLocked: true, createdBy: 'usr_t', ...over });
const streamOf = async (id) => (await col('assessment_marks').findOne({ id })).streamId;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri(), { dbName: 'marks_follow' });
  app = express();
  app.use(express.json());
  app.use('/api/students', require('../../routes/students'));
}, 180000);
afterAll(async () => { await mongoose.disconnect(); if (mongo) await mongo.stop(); });

beforeEach(async () => {
  mockUser = { userId: 'usr_admin', schoolId: S, role: 'admin', roles: ['admin'] };
  for (const { name } of await mongoose.connection.db.listCollections().toArray()) await col(name).deleteMany({});
  await col('classes').insertMany([{ id: Y8, schoolId: S, name: 'Year 8' }, { id: Y9, schoolId: S, name: 'Year 9' }]);
  await col('streams').insertMany([
    { id: S8A, schoolId: S, classId: Y8, name: '8A' },
    { id: S8B, schoolId: S, classId: Y8, name: '8B' },
    { id: S9A, schoolId: S, classId: Y9, name: '9A' },
  ]);
  await col('students').insertOne({ id: 'stu_m', schoolId: S, firstName: 'Maluak', lastName: 'M', classId: Y8, streamId: '', status: 'active', _v: 1 });
  await col('assessment_marks').insertMany([
    mark('m_empty', { streamId: '' }),
    mark('m_null', { streamId: null, subjectId: 'subj_eng' }),
    mark('m_missing', { subjectId: 'subj_bio' }),
    mark('m_other_class', { classId: 'cls_y7', streamId: '' }),
    mark('m_other_student', { studentId: 'stu_x', streamId: '' }),
  ]);
  // Another school with the same ids must never be touched.
  await col('assessment_marks').insertOne({ ...mark('m_foreign', { streamId: '' }), schoolId: 'sch_other' });
}, 60000);

const put = (body) => supertest(app).put('/api/students/stu_m').send(body);

test('given a stream for the first time: marks with no stream in that class follow, nothing else moves', async () => {
  const res = await put({ streamId: S8A });
  expect(res.status).toBe(200);
  expect(await streamOf('m_empty')).toBe(S8A);
  expect(await streamOf('m_null')).toBe(S8A);
  expect(await streamOf('m_missing')).toBe(S8A);
  expect(await streamOf('m_other_class')).toBe('');
  expect(await streamOf('m_other_student')).toBe('');
  expect((await col('assessment_marks').findOne({ id: 'm_foreign' })).streamId).toBe('');
  const m = await col('assessment_marks').findOne({ id: 'm_empty' });
  expect(m).toMatchObject({ rawScore: 63, isLocked: true, isPublished: true, createdBy: 'usr_t' });
});

test('moved from 8A to 8B: the 8A marks follow; a mark under some third stream is left alone', async () => {
  await col('students').updateOne({ id: 'stu_m' }, { $set: { streamId: S8A } });
  await col('assessment_marks').updateMany({ id: { $in: ['m_empty', 'm_null'] } }, { $set: { streamId: S8A } });
  await col('assessment_marks').insertOne(mark('m_third', { streamId: 'strm_8c', subjectId: 'subj_art' }));
  const res = await put({ streamId: S8B });
  expect(res.status).toBe(200);
  expect(await streamOf('m_empty')).toBe(S8B);
  expect(await streamOf('m_null')).toBe(S8B);
  expect(await streamOf('m_third')).toBe('strm_8c');
});

test('a profile edit that keeps the stream moves nothing', async () => {
  await col('students').updateOne({ id: 'stu_m' }, { $set: { streamId: S8A } });
  const res = await put({ firstName: 'MALUAK' });
  expect(res.status).toBe(200);
  expect(await streamOf('m_empty')).toBe('');
});

test('a class change does not move marks: they stay with the class they were earned in', async () => {
  const res = await put({ classId: Y9, streamId: S9A });
  expect(res.status).toBe(200);
  expect(await streamOf('m_empty')).toBe('');
  expect(await streamOf('m_null')).toBe(null);
});
