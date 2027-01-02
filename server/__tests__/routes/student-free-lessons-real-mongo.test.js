/* ============================================================
   Students' free lessons (v5.356.0). Real routes, in-memory MongoDB.
   Year 12: three periods a day, Monday and Tuesday. Options: bio, che, his.
   English is compulsory. Ann takes bio+che, Ben takes his only.
   ============================================================ */
'use strict';

let mockUser;
let mockSeesStudents = true;
jest.mock('../../middleware/auth', () => ({ authMiddleware: (req, _res, next) => { req.jwtUser = { ...mockUser }; next(); } }));
jest.mock('../../middleware/plan', () => ({ ...jest.requireActual('../../middleware/plan'), planGate: () => (_req, _res, next) => next() }));
jest.mock('../../middleware/module-gate', () => ({ ...jest.requireActual('../../middleware/module-gate'), moduleGate: () => (_req, _res, next) => next() }));
jest.mock('../../middleware/rbac', () => ({ ...jest.requireActual('../../middleware/rbac'), hasPermission: async () => mockSeesStudents }));

const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoose = require('mongoose');
const express = require('express');
const supertest = require('supertest');
const { buildProblem } = require('../../utils/timetable-generator/prepare');
const { solve } = require('../../utils/timetable-generator/solver');

const S = 'sch_a', OTHER = 'sch_b';
let mongo, app;
const col = c => mongoose.connection.db.collection(c);
const TIMES = [['1', '08:00', '09:00'], ['2', '09:00', '10:00'], ['B', '10:30', '11:30']];
const lesson = (id, subjectId, day, period, over = {}) => {
  const t = TIMES.find(x => x[0] === period);
  return { id, schoolId: S, classId: 'y12', streamId: null, subjectId, subject: subjectId, teacherId: 't1', day, period, startTime: t[1], endTime: t[2], academicYearId: 'yr', isActive: true, type: 'lesson', ...over };
};
const ta = (id, subjectId, teacherId, n, over = {}) => ({ id, schoolId: S, classId: 'y12', className: 'Year 12', subjectId, subjectName: subjectId, teacherId, teacherName: teacherId, periodsPerWeek: n, ...over });
const rule = (on, value = 1) => col('schools').updateOne({ id: S }, { $set: { 'timetableSettings.rules': { maxStudentFreePerDay: { on, value }, maxSubjectPerDay: { on: false, value: 1 } } } });
const days = async () => (await supertest(app).get('/api/timetable/student-days')).body.data;
const byName = (r, n) => r.students.find(s => s.name.startsWith(n));

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri(), { dbName: 'student_free' });
  app = express(); app.use(express.json());
  app.use('/api/timetable/generate', require('../../routes/timetable-generate'));
  app.use('/api/timetable', require('../../routes/timetable'));
  app.use('/api/student-portal', require('../../routes/student-portal'));
  app.use('/api/parent-portal', require('../../routes/parent-portal'));
}, 180000);
afterAll(async () => { await mongoose.disconnect(); if (mongo) await mongo.stop(); });

beforeEach(async () => {
  mockUser = { userId: 'u1', schoolId: S, role: 'superadmin', roles: ['superadmin'] };
  mockSeesStudents = true;
  for (const { name } of await mongoose.connection.db.listCollections().toArray()) await col(name).deleteMany({});
  await col('schools').insertOne({ id: S, name: 'A', timetableSettings: { workingDays: ['monday', 'tuesday'] }, admissionConfig: { learnerTypes: { enabled: true } } });
  await col('academic_years').insertOne({ id: 'yr', schoolId: S, name: 'Y', isCurrent: true, startDate: '2026-01-01', endDate: '2027-12-31', terms: [] });
  await col('classes').insertOne({ id: 'y12', schoolId: S, name: 'Year 12', sectionKey: 'sec', order: 1 });
  await col('subjects').insertMany(['eng', 'bio', 'che', 'his', 'sta'].map(id => ({ id, schoolId: S, name: id, isActive: true })));
  await col('class_subjects').insertMany([
    ...['bio', 'che', 'his'].map(s => ({ id: `l_${s}`, schoolId: S, classId: 'y12', subjectId: s, isCompulsoryForClass: false, isActive: true })),
    { id: 'l_eng', schoolId: S, classId: 'y12', subjectId: 'eng', isCompulsoryForClass: true, isActive: true }]);
  await col('students').insertMany([['ann'], ['ben'], ['pat', { learnerType: 'part_time' }], ['hal', { learningMode: 'homeschool' }], ['old', { status: 'transferred' }]]
    .map(([id, o]) => ({ id, schoolId: S, firstName: id, lastName: 'K', classId: 'y12', status: 'active', ...o })));
  await col('students').insertOne({ id: 'spy', schoolId: OTHER, firstName: 'Spy', classId: 'y12', status: 'active' });
  await col('student_subjects').insertMany([['ann', 'bio'], ['ann', 'che'], ['ben', 'his'], ['ben', 'sta']].map(([studentId, subjectId]) => ({ id: studentId + subjectId, schoolId: S, studentId, subjectId })));
  await col('teachers').insertMany(['t1', 't2', 't3'].map(id => ({ id, schoolId: S, firstName: id, status: 'active' })));
  await col('bell_schedules').insertOne({ id: 'bs', schoolId: S, section: 'sec', isDefault: true, classIds: [],
    periods: [...TIMES.slice(0, 2), ['X', '10:00', '10:30', true], TIMES[2]].map(([p, start, end, b]) => ({ p, label: p, start, end, isBreak: !!b })) });
}, 60000);

describe('the check on the draft', () => {
  beforeEach(async () => {
    await col('teaching_assignments').insertMany([ta('a1', 'bio', 't1', 2), ta('a2', 'che', 't2', 2), ta('a3', 'his', 't3', 1)]);
    await col('timetable').insertMany([
      lesson('l1', 'bio', 'monday', '1'), lesson('l2', 'che', 'monday', '2'), lesson('l3', 'his', 'monday', '2', { teacherId: 't3' }), lesson('l4', 'bio', 'tuesday', 'B'),
      lesson('l5', null, 'tuesday', '1', { subject: 'Lunch club', type: 'free' }),
      { ...lesson('x1', 'bio', 'tuesday', '2'), schoolId: OTHER }, lesson('y1', 'bio', 'tuesday', '2', { academicYearId: 'older' }), lesson('z1', 'bio', 'tuesday', '2', { isActive: false })]);
  });

  test('counts only lessons the student attends, and says why there are too few', async () => {
    const r = await days();
    expect(r.ruleOn).toBe(false);
    expect(r.students.map(s => s.name).sort()).toEqual(['ann K', 'ben K']);   // no part-timer, homeschooler, leaver or other school
    expect(r.notCounted).toEqual({ partTime: 1, atHome: 1 });
    const ann = byName(r, 'ann'), ben = byName(r, 'ben');
    expect(ann.days).toEqual({ monday: { lessons: 2, free: 1 }, tuesday: { lessons: 1, free: 2 } });
    expect(ben.days).toEqual({ monday: { lessons: 1, free: 2 }, tuesday: { lessons: 0, free: 3 } });
    expect([ann.week, ann.need, ann.over]).toEqual([3, 4, true]);
    expect(ann.reasons).toEqual(['No teacher yet: eng', 'Not all placed: che 1 of 2']);
    expect(ben.reasons).toEqual(expect.arrayContaining(['Their subjects add up to 1 lesson a week; 4 are needed', 'No teacher yet: eng', 'Enrolled, but Year 12 does not take it: sta']));
  });

  test('who is free when, by clock time', async () => {
    const r = await days();
    const at = (day, start) => r.study.find(x => x.day === day && x.start === start)?.students.map(s => s.id) ?? [];
    expect(at('monday', '08:00')).toEqual(['ben']);
    expect(at('monday', '09:00')).toEqual([]);
    expect(at('tuesday', '10:30')).toEqual(['ben']);
  });

  test('names stay hidden from a role that cannot view students', async () => {
    mockSeesStudents = false;
    const r = await days();
    expect(r.namesHidden).toBe(true);
    expect(JSON.stringify(r)).not.toMatch(/ann|ben/);
  });

  test('a school without learner types counts everyone', async () => {
    await col('schools').updateOne({ id: S }, { $set: { 'admissionConfig.learnerTypes.enabled': false } });
    const r = await days();
    expect(r.students).toHaveLength(4);
    expect(r.notCounted).toEqual({ partTime: 0, atHome: 0 });
  });

  test('a lesson for another stream is not theirs', async () => {
    await col('streams').insertMany([{ id: 'sa', schoolId: S, classId: 'y12', name: 'A', status: 'active' }, { id: 'sb', schoolId: S, classId: 'y12', name: 'B', status: 'active' }]);
    await col('students').updateOne({ id: 'ann' }, { $set: { streamId: 'sa' } });
    await col('timetable').updateOne({ id: 'l1' }, { $set: { streamId: 'sb' } });
    await col('timetable').updateOne({ id: 'l4' }, { $set: { streamIds: ['sa', 'sb'] } });
    const r = await days();
    expect(byName(r, 'ann').days).toEqual({ monday: { lessons: 1, free: 2 }, tuesday: { lessons: 1, free: 2 } });
    expect(byName(r, 'ben').reasons).toContain('Not in a stream, so they miss its lessons');
  });

  test('the publish screen warns only when the rule is on', async () => {
    const warn = async () => (await supertest(app).get('/api/timetable/status')).body.data.ruleWarnings.filter(w => /free lesson/.test(w));
    expect(await warn()).toEqual([]);
    await rule(true);
    expect(await warn()).toEqual(['2 of 2 students have more than 1 free lesson on some days: see Timetable → Student days']);
  });
});

test('the publish bar: options nobody takes together are not a double booking; a real one is', async () => {
  const status = async () => (await supertest(app).get('/api/timetable/status')).body.data;
  await col('timetable').insertMany([lesson('o1', 'bio', 'monday', '1'), lesson('o2', 'his', 'monday', '1', { teacherId: 't3' })]);
  expect((await status()).doubleBookings).toBe(0);                       // Ann takes bio, Ben takes his
  await col('student_subjects').insertOne({ id: 'both', schoolId: S, studentId: 'ben', subjectId: 'bio' });
  expect((await status()).warnings).toEqual(['monday 08:00–09:00: the same class is in two lessons (bio and his)']);
  await col('student_subjects').deleteOne({ id: 'both' });
  await col('timetable').insertOne(lesson('o3', 'eng', 'monday', '1', { teacherId: 't2' }));   // compulsory beside options
  expect((await status()).doubleBookings).toBe(2);
});

describe('the generator', () => {
  const plan = [ta('a1', 'bio', 't1', 2), ta('a2', 'che', 't2', 2), ta('a3', 'his', 't3', 2), ta('a4', 'eng', 't3', 2)];

  test('off: nothing about students reaches the solver, and no warning', async () => {
    await col('teaching_assignments').insertMany(plan);
    const { problem, precheck } = await buildProblem(S, { schoolId: S }, { classIds: ['y12'] });
    expect(problem.students).toBeUndefined();
    expect(precheck.some(p => p.code === 'students_short')).toBe(false);
    expect(solve(problem, { budgetMs: 200, seed: 1 }).violations.studentFree).toBeUndefined();
  });

  test('on: every student ends with at most one free lesson a day, whichever shuffle', async () => {
    await rule(true);
    await col('teaching_assignments').insertMany(plan);
    const { problem, precheck } = await buildProblem(S, { schoolId: S }, { classIds: ['y12'] });
    expect(problem.students.reduce((n, s) => n + s.n, 0)).toBe(2);
    expect(precheck.some(p => p.code === 'students_short')).toBe(false);
    for (const seed of [1, 2, 3]) {
      const r = solve(problem, { maxRuns: 20, seed });
      expect(r.unplaced).toEqual([]);
      expect(r.violations.studentFree).toBe(0);
    }
  });

  test('on: a run shows its own check; the count agrees with the solver; applying moves it to the draft', async () => {
    await rule(true);
    await col('teaching_assignments').insertMany(plan.slice(0, 3));
    await col('timetable').insertOne(lesson('keep', null, 'monday', '1', { subject: 'Assembly', type: 'assembly', teacherId: null }));
    const pre = await supertest(app).post('/api/timetable/generate/precheck').send({ scope: { classIds: ['y12'] } });
    const short = pre.body.data.precheck.find(p => p.code === 'students_short');
    expect(short.message).toMatch(/^Year 12: 1 of 2 students will have more than 1 free lesson on some days\. Their subjects add up to 3 lessons a week, and 4 are needed\./);
    expect(short.message).not.toMatch(/ann|ben/);
    const run = (await supertest(app).post('/api/timetable/generate').send({ scope: { classIds: ['y12'] }, budgetSeconds: 2 })).body.data;
    const r = (await supertest(app).get(`/api/timetable/generate/runs/${run.id}/students`)).body.data;
    const tooMany = r.students.reduce((n, s) => n + Object.values(s.days).reduce((m, d) => m + Math.max(0, d.free - 1), 0), 0);
    expect(run.stats.violations.studentFree).toBe(tooMany);
    expect(byName(r, 'ann').over).toBe(false);
    expect((await days()).students.find(s => s.name === 'ann K').week).toBe(1);   // the draft still has only Assembly
    expect((await supertest(app).post(`/api/timetable/generate/runs/${run.id}/apply`)).status).toBe(200);
    expect((await days()).students.find(s => s.name === 'ann K').week).toBe(5);
    expect((await supertest(app).get(`/api/timetable/generate/runs/${run.id}/students`)).body.data.students.find(s => s.name === 'ann K').week).toBe(5);
  });

  test('another school cannot read the run', async () => {
    await col('teaching_assignments').insertMany(plan);
    const run = (await supertest(app).post('/api/timetable/generate').send({ scope: { classIds: ['y12'] }, budgetSeconds: 2 })).body.data;
    mockUser = { ...mockUser, schoolId: OTHER };
    expect((await supertest(app).get(`/api/timetable/generate/runs/${run.id}/students`)).status).toBe(404);
  });
});

describe('private study', () => {
  beforeEach(async () => {
    await col('schools').updateOne({ id: S }, { $set: { timetableStatus: { published: true, publishedVersionId: 'v1' } } });
    const rows = [lesson('l1', 'bio', 'monday', '1'), lesson('l2', 'his', 'monday', 'B')];
    await col('timetable').insertMany(rows.map(r => ({ ...r })));
    await col('timetable_published').insertMany(rows.map(r => ({ ...r, versionId: 'v1' })));
  });
  const week = async (studentId) => {
    mockUser = { userId: 'us', schoolId: S, role: 'student', roles: ['student'], studentId };
    const d = (await supertest(app).get('/api/student-portal/timetable')).body.data;
    return d.days.flatMap(x => x.slots.map(s => `${x.day} ${s.startTime} ${s.subjectName}`));
  };

  test('off: the portal shows lessons only', async () => {
    expect(await week('ann')).toEqual(['monday 08:00 bio']);
  });
  test('on: free periods show on days the class is taught, in clock order', async () => {
    await rule(true);
    expect(await week('ann')).toEqual(['monday 08:00 bio', 'monday 09:00 Private study', 'monday 10:30 Private study']);
    expect(await week('ben')).toEqual(['monday 08:00 Private study', 'monday 09:00 Private study', 'monday 10:30 his']);
  });
  test('on: never for part-time or home students', async () => {
    await rule(true);
    await col('student_subjects').insertMany(['pat', 'hal'].map(studentId => ({ id: studentId, schoolId: S, studentId, subjectId: 'bio' })));
    expect(await week('pat')).toEqual(['monday 08:00 bio']);
    expect(await week('hal')).toEqual(['monday 08:00 bio']);
  });
  test('a parent and the student profile see the same', async () => {
    await rule(true);
    const profile = (await supertest(app).get('/api/timetable/student/ann')).body.data.slots;
    expect(profile.map(s => s.subject)).toEqual(['bio', 'Private study', 'Private study']);
    mockUser = { userId: 'up', schoolId: S, role: 'parent', roles: ['parent'], guardianOf: ['ann'] };
    const r = await supertest(app).get('/api/parent-portal/timetable/ann');
    expect(r.body.data.slots.map(s => s.subjectName)).toEqual(['bio', 'Private study', 'Private study']);
  });
});

test('the setting saves, and is off until a school turns it on', async () => {
  const get = async () => (await supertest(app).get('/api/timetable/settings')).body.data.rules.maxStudentFreePerDay;
  expect(await get()).toEqual({ on: false, value: 1 });
  await supertest(app).put('/api/timetable/settings').send({ rules: { maxStudentFreePerDay: { on: true, value: 2 } } });
  expect(await get()).toEqual({ on: true, value: 2 });
  await supertest(app).put('/api/timetable/settings').send({ rules: { avoidTeacherGaps: { on: false } } });
  expect(await get()).toEqual({ on: true, value: 2 });
});
