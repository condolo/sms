/* ============================================================
   Options that can run together (v5.351.0). Real route, real rule,
   in-memory MongoDB. The list must agree with the generator.
   ============================================================ */
'use strict';

let mockUser;
jest.mock('../../middleware/auth', () => ({ authMiddleware: (req, _res, next) => { req.jwtUser = { ...mockUser }; next(); } }));
jest.mock('../../middleware/plan', () => ({ ...jest.requireActual('../../middleware/plan'), planGate: () => (_req, _res, next) => next() }));
jest.mock('../../middleware/module-gate', () => ({ ...jest.requireActual('../../middleware/module-gate'), moduleGate: () => (_req, _res, next) => next() }));

const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoose = require('mongoose');
const express = require('express');
const supertest = require('supertest');
const { invalidatePermCache } = require('../../middleware/rbac');
const { buildProblem } = require('../../utils/timetable-generator/prepare');

const S = 'sch_a', OTHER = 'sch_b';
const OID = new mongoose.Types.ObjectId();   // a class whose links use its _id, not its id
let mongo, app;
const col = c => mongoose.connection.db.collection(c);
const kid = (id, classId, over = {}) => ({ id, schoolId: S, firstName: id, lastName: 'K', classId, status: 'active', ...over });
const link = (classId, subjectId, comp = false, over = {}) => ({ id: `${classId}_${subjectId}_${over.schoolId || S}`, schoolId: S, classId, subjectId, isCompulsoryForClass: comp, isActive: true, ...over });
const enrol = (studentId, subjectId, schoolId = S) => ({ id: `${schoolId}_${studentId}_${subjectId}`, schoolId, studentId, subjectId, classId: 'y10' });
const teach = (subjectId, teacherId, n = 3, over = {}) => ({ id: `${over.classId || 'y10'}_${subjectId}_${teacherId}`, schoolId: S, classId: 'y10', className: 'Year 10', subjectId, subjectName: subjectId, teacherId, teacherName: `T ${teacherId}`, periodsPerWeek: n, streamId: null, ...over });
const get = () => supertest(app).get('/api/timetable/option-pairs');
const year10 = async () => (await get().expect(200)).body.data.find(c => c.classId === 'y10');
const opt = (c, id) => c.options.find(o => o.subjectId === id);
const ids = l => l.map(x => x.subjectId).sort();

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri(), { dbName: 'option_pairs' });
  app = express(); app.use(express.json());
  app.use('/api/timetable', require('../../routes/timetable'));
}, 180000);
afterAll(async () => { await mongoose.disconnect(); if (mongo) await mongo.stop(); });

beforeEach(async () => {
  mockUser = { userId: 'u1', schoolId: S, role: 'superadmin', roles: ['superadmin'] };
  invalidatePermCache(S);
  for (const { name } of await mongoose.connection.db.listCollections().toArray()) await col(name).deleteMany({});
  await col('schools').insertOne({ id: S, name: 'A' });
  await col('academic_years').insertOne({ id: 'yr', schoolId: S, name: 'Y', isCurrent: true, startDate: '2026-01-01', endDate: '2027-12-31', terms: [] });
  await col('classes').insertMany([{ id: 'y10', schoolId: S, name: 'Year 10', sectionKey: 'sec', order: 1 }, { _id: OID, id: 'y11', schoolId: S, name: 'Year 11', sectionKey: 'sec', order: 2 }, { id: 'y9', schoolId: S, name: 'Year 9', sectionKey: 'sec', order: 0 }]);
  await col('subjects').insertMany(['bio', 'geo', 'phy', 'art', 'his', 'mat'].map(id => ({ id, schoolId: S, name: id, isActive: true })));
  await col('class_subjects').insertMany([...['bio', 'geo', 'phy', 'art', 'his'].map(s => link('y10', s)), link('y10', 'mat', true), link('y9', 'mat', true), link(String(OID), 'bio'), link(String(OID), 'geo')]);
  await col('students').insertMany([kid('ana', 'y10'), kid('ben', 'y10'), kid('cy', 'y10'), kid('gone', 'y10', { status: 'transferred' }), kid('dan', String(OID)), kid('eve', 'y11')]);
  // ana: bio + phy. ben: geo + phy. cy: art. `gone` took bio + geo and has left.
  await col('student_subjects').insertMany([enrol('ana', 'bio'), enrol('ana', 'phy'), enrol('ben', 'geo'), enrol('ben', 'phy'), enrol('cy', 'art'), enrol('gone', 'bio'), enrol('gone', 'geo'), enrol('dan', 'bio'), enrol('eve', 'geo')]);
  await col('teachers').insertMany(['t1', 't2', 't3', 't4'].map(id => ({ id, userId: `login_${id}`, schoolId: S, firstName: id, lastName: 'T', status: 'active' })));
  await col('teaching_assignments').insertMany([teach('bio', 't1'), teach('geo', 't2'), teach('phy', 't3'), teach('art', 't1'), teach('his', 't4', 2), teach('mat', 't4', 5)]);
  await col('bell_schedules').insertOne({ id: 'b', schoolId: S, section: 'sec', name: 'B', isDefault: true, classIds: [], periods: [8, 9, 10, 11, 12, 13].map((h, i) => ({ p: String(i + 1), label: `P${i + 1}`, start: `${String(h).padStart(2, '0')}:00`, end: `${String(h + 1).padStart(2, '0')}:00`, isBreak: false })) });
}, 60000);

test('two options run together when no current student takes both; one who left does not count', async () => {
  const c = await year10();
  expect(ids(opt(c, 'bio').together)).toEqual(['geo']);
  expect(ids(opt(c, 'geo').together)).toEqual(['art', 'bio']);
  expect(opt(c, 'bio').apart).toEqual([{ subjectId: 'phy', subjectName: 'phy', count: 1, students: ['ana K'] }]);
  expect(c.pairs).toBe(3);   // bio+geo, geo+art, phy+art
});

test('the same teacher blocks a pair, also when one row holds their login id', async () => {
  expect(ids(opt(await year10(), 'bio').sameTeacher)).toEqual(['art']);
  await col('teaching_assignments').updateOne({ id: 'y10_art_t1' }, { $set: { teacherId: 'login_t1' } });
  const c = await year10();
  expect(ids(opt(c, 'bio').sameTeacher)).toEqual(['art']);
  // A second teacher with their own set of Art lessons makes it possible.
  await col('teaching_assignments').insertOne(teach('art', 't4'));
  expect(ids(opt(await year10(), 'bio').together)).toEqual(['art', 'geo']);
});

test('linked co-teachers are one set of lessons: both must be free', async () => {
  await col('teaching_assignments').updateOne({ id: 'y10_art_t1' }, { $set: { lessonGroupId: 'L1' } });
  await col('teaching_assignments').insertOne(teach('art', 't4', 3, { lessonGroupId: 'L1' }));
  const art = opt(await year10(), 'art');
  expect(ids(art.sameTeacher)).toEqual(['bio']);
  expect(art.lessons).toBe(3);
});

test('an option with lessons and nobody enrolled is pointed out; compulsory subjects are not options', async () => {
  const data = (await get().expect(200)).body.data;
  const c = data.find(x => x.classId === 'y10');
  expect(c.notTaken).toEqual([{ subjectId: 'his', subjectName: 'his', lessons: 2 }]);
  expect(c.options.some(o => o.subjectId === 'mat')).toBe(false);
  expect(data.map(x => x.className)).toEqual(['Year 10', 'Year 11']);   // Year 9 has no options
});

test('a switched-off subject, or one no longer on the curriculum, is left out', async () => {
  await col('subjects').updateOne({ id: 'geo', schoolId: S }, { $set: { isActive: false } });
  await col('class_subjects').updateOne({ id: `y10_art_${S}` }, { $set: { isActive: false } });
  expect((await year10()).options.map(o => o.subjectId)).toEqual(['bio', 'phy']);
});

test('a class linked by its other id works the same', async () => {
  const c = (await get()).body.data.find(x => x.classId === 'y11');
  expect(ids(opt(c, 'bio').together)).toEqual(['geo']);
});

test('the list and the generator agree on every pair', async () => {
  const { problem } = await buildProblem(S, { schoolId: S }, { classIds: ['y10'] });
  const c = await year10();
  const sub = gid => gid.split('|')[1].slice(2);
  const gen = Object.entries(problem.groups).flatMap(([g, v]) => v.shareWith.map(x => [sub(g), sub(x)].sort().join('+')));
  const list = c.options.flatMap(o => [...o.together, ...o.sameTeacher].map(x => [o.subjectId, x.subjectId].sort().join('+')));
  expect([...new Set(list)].sort()).toEqual([...new Set(gen)].sort());
  expect(list.length).toBeGreaterThan(0);
});

test('another school sees none of it, and its records change nothing', async () => {
  await col('student_subjects').insertMany([enrol('ana', 'geo', OTHER)]);
  expect(ids(opt(await year10(), 'bio').together)).toEqual(['geo']);
  mockUser.schoolId = OTHER;
  expect((await get().expect(200)).body.data).toEqual([]);
});

test('names only for someone who can see students; others get the number', async () => {
  const role = (permissions) => col('role_permissions').updateOne({ schoolId: S, roleKey: 'scheduler' }, { $set: { schoolId: S, roleKey: 'scheduler', permissions } }, { upsert: true }).then(() => invalidatePermCache(S));
  mockUser = { userId: 'u2', schoolId: S, role: 'scheduler', roles: ['scheduler'] };
  await role({ timetable: ['read'] });
  await get().expect(403);
  await role({ timetable: ['read'], timetable__manage: ['read'] });
  const res = await get().expect(200);
  expect(JSON.stringify(res.body)).not.toMatch(/ana K/);
  expect(opt(res.body.data.find(x => x.classId === 'y10'), 'bio').apart[0]).toEqual({ subjectId: 'phy', subjectName: 'phy', count: 1 });
  await role({ timetable: ['read'], timetable__manage: ['read'], students: ['read'] });
  expect(opt(await year10(), 'bio').apart[0].students).toEqual(['ana K']);
});

test('looking changes nothing', async () => {
  const snap = async () => JSON.stringify(await Promise.all(['student_subjects', 'class_subjects', 'teaching_assignments', 'timetable'].map(c => col(c).find({}).toArray())));
  const before = await snap();
  await get().expect(200);
  expect(await snap()).toBe(before);
});
