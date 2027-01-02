/* ============================================================
   Options taught per stream (v5.352.0). Real routes, in-memory MongoDB.
   Year 11: every subject optional, streams 11A and 11B, two Maths teachers.
   Before, both were placed for the whole class, one after the other.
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
const { buildProblem } = require('../../utils/timetable-generator/prepare');
const { solve } = require('../../utils/timetable-generator/solver');
const { checkConflicts } = require('../../utils/timetable-conflicts');

const S = 'sch_a', OTHER = 'sch_b';
let mongo, app;
const col = c => mongoose.connection.db.collection(c);
const kid = (id, streamId, over = {}) => ({ id, schoolId: S, firstName: id, lastName: 'K', classId: 'y11', streamId, status: 'active', ...over });
const ta = (id, subjectId, teacherId, n, streamId = null, over = {}) => ({ id, schoolId: S, classId: 'y11', className: 'Year 11', subjectId, subjectName: subjectId, teacherId, teacherName: `T ${teacherId}`, periodsPerWeek: n, streamId, streamName: streamId ? `11${streamId.toUpperCase()}` : null, ...over });
const enrol = (studentId, ...subs) => subs.map(subjectId => ({ id: `${studentId}_${subjectId}`, schoolId: S, studentId, subjectId, classId: 'y11' }));
const slot = (over) => ({ day: 'monday', period: '1', startTime: '08:00', endTime: '09:00', classId: 'y11', academicYearId: 'yr', isActive: true, type: 'lesson', ...over });
const problemOf = () => buildProblem(S, { schoolId: S }, { classIds: ['y11'] });
const codes = p => p.precheck.map(x => x.code);

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri(), { dbName: 'options_per_stream' });
  app = express(); app.use(express.json());
  app.use('/api/timetable/generate', require('../../routes/timetable-generate'));
  app.use('/api/timetable', require('../../routes/timetable'));
  app.use('/api/teaching-assignments', require('../../routes/teaching-assignments'));
}, 180000);
afterAll(async () => { await mongoose.disconnect(); if (mongo) await mongo.stop(); });

beforeEach(async () => {
  mockUser = { userId: 'u1', schoolId: S, role: 'superadmin', roles: ['superadmin'] };
  for (const { name } of await mongoose.connection.db.listCollections().toArray()) await col(name).deleteMany({});
  await col('schools').insertOne({ id: S, name: 'A' });
  await col('academic_years').insertOne({ id: 'yr', schoolId: S, name: 'Y', isCurrent: true, startDate: '2026-01-01', endDate: '2027-12-31', terms: [] });
  await col('classes').insertOne({ id: 'y11', schoolId: S, name: 'Year 11', sectionKey: 'sec', order: 1 });
  await col('streams').insertMany([{ id: 'a', schoolId: S, classId: 'y11', name: '11A', status: 'active' }, { id: 'b', schoolId: S, classId: 'y11', name: '11B', status: 'active' }, { id: 'z', schoolId: OTHER, classId: 'y11', name: 'Other', status: 'active' }]);
  await col('subjects').insertMany(['mat', 'bio', 'his'].map(id => ({ id, schoolId: S, name: id, isActive: true })));
  await col('class_subjects').insertMany(['mat', 'bio', 'his'].map(s => ({ id: `l_${s}`, schoolId: S, classId: 'y11', subjectId: s, isCompulsoryForClass: false, isActive: true })));
  await col('students').insertMany([kid('ana', 'a'), kid('ben', 'a'), kid('cy', 'b')]);
  await col('student_subjects').insertMany([...enrol('ana', 'mat', 'bio'), ...enrol('ben', 'mat', 'his'), ...enrol('cy', 'mat', 'bio')]);
  await col('teachers').insertMany(['t1', 't2', 't3'].map(id => ({ id, userId: id, schoolId: S, firstName: id, lastName: 'T', status: 'active' })));
  // 5 periods a week, one a day.
  await col('bell_schedules').insertOne({ id: 'bs', schoolId: S, section: 'sec', name: 'B', isDefault: true, classIds: [], periods: [{ p: '1', label: 'P1', start: '08:00', end: '09:00', isBreak: false }] });
}, 60000);

test('two teachers, one per stream: both full sets fit, at the same times', async () => {
  await col('teaching_assignments').insertMany([ta('m1', 'mat', 't1', 5), ta('m2', 'mat', 't2', 5)]);
  const before = await problemOf();   // both on the whole class: 10 lessons in 5 periods
  expect(codes(before)).toContain('class_overfull');
  expect(before.precheck.find(p => p.code === 'class_overfull').message).toMatch(/needs 10 lessons a week but has only 5 periods/);

  await col('teaching_assignments').deleteMany({});
  await col('teaching_assignments').insertMany([ta('m1', 'mat', 't1', 5, 'a'), ta('m2', 'mat', 't2', 5, 'b')]);
  const { problem, precheck } = await problemOf();
  expect(precheck.filter(p => p.level === 'error')).toEqual([]);
  const r = solve(problem, { budgetMs: 1500, seed: 1 });
  expect(r.unplaced).toEqual([]);
  expect(r.placements).toHaveLength(10);
});

test('the same teacher with both streams teaches each its own lessons, unless linked as taught together', async () => {
  await col('teaching_assignments').insertMany([ta('m1', 'mat', 't1', 2, 'a'), ta('m2', 'mat', 't1', 2, 'b')]);
  expect((await problemOf()).meta.lessonsNeeded).toBe(4);
  await col('teaching_assignments').updateMany({}, { $set: { lessonGroupId: 'L1' } });
  const linked = await problemOf();
  expect(linked.meta.lessonsNeeded).toBe(2);
  expect(linked.problem.units.every(u => u.streamIds.join() === 'a,b')).toBe(true);
});

test('a teacher already on the whole class: an extra stream row adds no lessons', async () => {
  await col('teaching_assignments').insertMany([ta('m1', 'mat', 't1', 3), ta('m2', 'mat', 't1', 2, 'b')]);
  const p = await problemOf();
  expect(p.meta.lessonsNeeded).toBe(3);
  expect(codes(p)).toContain('elective_rows_differ');
});

test('two options of one stream share only if nobody in that stream takes both', async () => {
  // 11A: bio (ana) and his (ben) — no one takes both. Maths clashes with each.
  await col('teaching_assignments').insertMany([ta('b1', 'bio', 't1', 1, 'a'), ta('h1', 'his', 't2', 1, 'a'), ta('m1', 'mat', 't3', 1, 'a'), ta('b2', 'bio', 't1', 1, 'b')]);
  const { problem } = await problemOf();
  const share = (x, y) => { const g = Object.entries(problem.groups); const id = n => g.find(([k]) => k.includes(n))[0]; return problem.groups[id(x)].shareWith.includes(id(y)); };
  expect(share('g:bio|t1|s:a', 'g:his')).toBe(true);
  expect(share('g:bio|t1|s:a', 'g:mat')).toBe(false);
  expect(share('g:bio|t1|s:b', 'g:mat')).toBe(true);   // different streams
});

test('an enrolled student whose stream nobody teaches is pointed out', async () => {
  await col('teaching_assignments').insertMany([ta('m1', 'mat', 't1', 2, 'a')]);
  expect((await problemOf()).precheck.find(p => p.code === 'option_stream_uncovered').message).toMatch(/Year 11 mat \(1\)/);
  await col('teaching_assignments').insertOne(ta('m2', 'mat', 't2', 2, 'b'));
  expect(codes(await problemOf())).not.toContain('option_stream_uncovered');
});

test('generate and apply: lessons are saved for their stream, and the preview gets only this school\'s streams', async () => {
  await col('teaching_assignments').insertMany([ta('m1', 'mat', 't1', 5, 'a'), ta('m2', 'mat', 't2', 5, 'b')]);
  const run = (await supertest(app).post('/api/timetable/generate').send({ scope: { classIds: ['y11'] }, budgetSeconds: 2 }).expect(201)).body.data;
  const full = (await supertest(app).get(`/api/timetable/generate/runs/${run.id}`).expect(200)).body.data;
  expect(full.streams.map(s => s.name).sort()).toEqual(['11A', '11B']);
  expect(full.streams.every(s => s.classId === 'y11')).toBe(true);
  for (const s of ['a', 'b']) expect(full.lessons.filter(l => l.streamId === s)).toHaveLength(5);
  await supertest(app).post(`/api/timetable/generate/runs/${run.id}/apply`).send({}).expect(200);
  expect(await col('timetable').countDocuments({ schoolId: S, isActive: true })).toBe(10);
  // Generating again replaces them all, rather than stacking on top.
  expect((await problemOf()).meta.replaceableCount).toBe(10);
  mockUser.schoolId = OTHER;
  await supertest(app).get(`/api/timetable/generate/runs/${run.id}`).expect(404);
});

test('whole-class option lessons already on the draft count for each stream', async () => {
  await col('timetable').insertOne(slot({ id: 'w', schoolId: S, subject: 'mat', subjectId: 'mat', teacherId: 't3', streamId: null }));
  await col('teaching_assignments').insertMany([ta('m1', 'mat', 't1', 5, 'a'), ta('m2', 'mat', 't2', 5, 'b')]);
  const p = await problemOf();
  expect(codes(p)).toContain('whole_class_lessons');
  expect(p.problem.units).toHaveLength(8);
});

test('adding by hand follows the same rule', async () => {
  await col('timetable').insertOne(slot({ id: 'x', schoolId: S, subject: 'bio', subjectId: 'bio', teacherId: 't1', streamId: 'a' }));
  const tryAdd = o => checkConflicts(S, slot({ teacherId: 't2', ...o }));
  expect(await tryAdd({ subjectId: 'bio', streamId: 'b' })).toBeNull();          // other stream
  expect(await tryAdd({ subjectId: 'his', streamId: 'a' })).toBeNull();          // nobody in 11A takes both
  expect(await tryAdd({ subjectId: 'mat', streamId: 'a' })).toMatch(/Slot already exists/);
  expect(await tryAdd({ subjectId: 'bio', streamId: null })).toMatch(/Slot already exists/);
  expect(await tryAdd({ subjectId: 'bio', streamId: 'b', teacherId: 't1' })).toMatch(/Teacher is already/);
});

test('allocation: whole class first, then a row per stream once one is chosen', async () => {
  const rows = async () => (await supertest(app).get('/api/timetable/allocation').expect(200)).body.data.rows;
  await col('teaching_assignments').insertOne(ta('m1', 'mat', 't1', 4));
  let mat = (await rows()).filter(r => r.subjectId === 'mat');
  expect(mat).toHaveLength(1);
  expect(mat[0]).toMatchObject({ streamId: null, canSplit: true });
  expect(mat[0].moveTo.map(s => s.name)).toEqual(['11A', '11B']);

  await supertest(app).put('/api/teaching-assignments/m1/streams').send({ streamIds: ['a'] }).expect(200);
  mat = (await rows()).filter(r => r.subjectId === 'mat');
  expect(mat.map(r => [r.streamName, r.status, r.note])).toEqual([['11A', 'short', undefined], ['11B', 'no_teacher', undefined]]);
  expect(mat[0].assignments[0]).toMatchObject({ id: 'm1', periodsPerWeek: 4 });
  // History is taken in 11A only, so 11B isn't asked for a teacher.
  await supertest(app).post('/api/teaching-assignments').send({ teacherId: 't2', subjectId: 'his', classId: 'y11', streamId: 'a' }).expect(201);
  expect((await rows()).filter(r => r.subjectId === 'his').map(r => r.streamName)).toEqual(['11A']);
});

test('the options list names the stream', async () => {
  await col('teaching_assignments').insertMany([ta('b1', 'bio', 't1', 1, 'a'), ta('b2', 'bio', 't2', 1, 'b'), ta('m1', 'mat', 't3', 1)]);
  const [c] = (await supertest(app).get('/api/timetable/option-pairs').expect(200)).body.data;
  expect(c.options.map(o => [o.subjectName, o.students])).toEqual([['bio 11A', 1], ['bio 11B', 1], ['his', 1], ['mat', 3]]);
  expect(c.options[0].together.map(x => x.subjectName)).toEqual(['bio 11B', 'his']);
});
