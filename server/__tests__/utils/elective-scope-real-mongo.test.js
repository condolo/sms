/* ============================================================
   Curriculum checks against a REAL MongoDB (in-memory) — v5.293.0.

   Most route tests use a stand-in query that can be awaited any number of
   times. A real Mongoose Query runs once: awaiting it again throws
   "Query was already executed". On 2026-11-30 that difference let a bad
   per-request cache pass every test and return "Internal server error" to
   every teacher in the Indicator markbook. This test runs the shared checks
   the routes chain together, through the real tenantModel, on a real
   database, so a check that re-runs a query fails here as it would live.
   ============================================================ */
'use strict';

const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoose = require('mongoose');
const { classSubjectRow, isInCurriculum, isElective } = require('../../utils/elective-scope');

const SCHOOL = 'sch_real_mongo_test';
let mongo;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 60000 } });
  await mongoose.connect(mongo.getUri(), { dbName: 'elective_scope_real' });
  await mongoose.connection.collection('class_subjects').insertMany([
    { id: 'cs_fr', schoolId: SCHOOL, classId: 'c9', subjectId: 'french', isCompulsoryForClass: false },
    { id: 'cs_ma', schoolId: SCHOOL, classId: 'c9', subjectId: 'maths',  isCompulsoryForClass: true },
  ]);
}, 120000);

afterAll(async () => {
  await mongoose.disconnect();
  if (mongo) await mongo.stop();
}, 120000);

const req = () => ({ jwtUser: { schoolId: SCHOOL, userId: 't1', role: 'teacher', roles: ['teacher'] } });

test('mark-save order: isInCurriculum then isElective on the same pair, one request', async () => {
  const r = req();
  await expect(isInCurriculum(r, 'c9', 'french')).resolves.toBe(true);
  await expect(isElective(r, 'c9', 'french')).resolves.toBe(true);
  await expect(isInCurriculum(r, 'c9', 'french')).resolves.toBe(true);
});

test('indicator gate run twice in one request (read, then write) and in parallel', async () => {
  const r = req();
  const [a, b] = await Promise.all([classSubjectRow(r, 'c9', 'maths'), classSubjectRow(r, 'c9', 'maths')]);
  expect(a).toMatchObject({ id: 'cs_ma', isCompulsoryForClass: true });
  expect(b).toEqual(a);
  await expect(isElective(r, 'c9', 'maths')).resolves.toBe(false);
});

test('a subject not in the curriculum answers false every time, not an error', async () => {
  const r = req();
  await expect(isInCurriculum(r, 'c9', 'latin')).resolves.toBe(false);
  await expect(isElective(r, 'c9', 'latin')).resolves.toBe(false);
});

test('another school never sees this school\'s curriculum row', async () => {
  const other = { jwtUser: { schoolId: 'sch_other', userId: 't1', role: 'teacher', roles: ['teacher'] } };
  await expect(isInCurriculum(other, 'c9', 'french')).resolves.toBe(false);
});
