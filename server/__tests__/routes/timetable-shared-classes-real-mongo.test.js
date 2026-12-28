/* ============================================================
   One lesson for several classes (v5.321.0, utils/shared-lessons.js).
   Real routes, real tenantModel, real solver, in-memory MongoDB.

   Year 12 and Year 13 run different bell schedules: 09:00 is period 1 for
   Year 12 and period 2 for Year 13, and only Year 13 has 08:00. Gideon
   teaches Pure Maths to both; Raila teaches Chemistry.

   A second school holds records with the SAME ids. After every test its
   data must be exactly as it was, and no reply may mention it.
   ============================================================ */
'use strict';

let mockUser;
const mockAlert = jest.fn(async () => {});
jest.mock('../../middleware/auth', () => ({ ...jest.requireActual('../../middleware/auth'), authMiddleware: (req, _res, next) => { req.jwtUser = { ...mockUser }; next(); } }));
jest.mock('../../middleware/rbac', () => ({ ...jest.requireActual('../../middleware/rbac'), rbac: () => (_q, _s, n) => n(), hasExplicitSubGrant: jest.fn(async () => true), hasPermission: jest.fn(async () => true), effectivePerms: jest.fn(async () => true) }));
jest.mock('../../middleware/plan', () => ({ ...jest.requireActual('../../middleware/plan'), planGate: () => (_q, _s, n) => n() }));
jest.mock('../../middleware/module-gate', () => ({ ...jest.requireActual('../../middleware/module-gate'), moduleGate: () => (_q, _s, n) => n() }));
jest.mock('../../services/audit', () => ({ log: jest.fn(async () => {}) }));
jest.mock('../../utils/change-alerts', () => ({ ...jest.requireActual('../../utils/change-alerts'), notifyTimetableChange: (...a) => mockAlert(...a) }));

const { MongoMemoryReplSet } = require('mongodb-memory-server');
const mongoose = require('mongoose');
const express = require('express');
const supertest = require('supertest');

const S = 'sch_t', B = 'sch_other', YEAR = 'yr_now';
const replies = [];
const otherSchool = async () => {
  const out = {};
  for (const c of ['classes', 'bell_schedules', 'teachers', 'timetable', 'timetable_published', 'teaching_assignments', 'substitutions']) out[c] = await col(c).find({ schoolId: B }).sort({ id: 1 }).toArray();
  return JSON.stringify(out);
};
let otherBefore;
let mongo, api;
const col = (c) => mongoose.connection.db.collection(c);
const iso = (d) => new Date(Date.now() + d * 86400000).toISOString().slice(0, 10);
const T = (h) => `${String(h).padStart(2, '0')}:00`;
const P = (p, h) => ({ p: String(p), label: `P${p}`, start: T(h), end: T(h + 1), isBreak: false });
const BREAK = { p: 'B', label: 'Break', start: '10:00', end: '10:30', isBreak: true };
const Y12 = [P(1, 9), BREAK, P(2, 11), P(3, 12), P(4, 14)];
const Y13 = [P(1, 8), P(2, 9), BREAK, P(3, 11), P(4, 12), P(5, 15)];
const draft = (q = {}) => col('timetable').find({ schoolId: S, ...q }).sort({ classId: 1 }).toArray();
const body = async (r, status = 200) => { const x = await r; if (x.status !== status) throw new Error(`${x.status} ${JSON.stringify(x.body)}`); return x.body.data; };
const maths = (over = {}) => ({ classId: 'c12', day: 'monday', period: '1', subject: 'Pure Maths', subjectId: 'mat', teacherId: 'u_g', teacherName: 'Gideon G', room: 'R1', roomId: 'r1', type: 'lesson', withClasses: [{ classId: 'c13' }], ...over });
const add = async (over, status = 201) => body(api.post('/api/timetable').send(maths(over)), status);
const refused = async (r) => { const x = await r; expect(x.status).toBeGreaterThanOrEqual(400); expect(x.status).toBeLessThan(500); return x.body.error.message; };

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(mongo.getUri(), { dbName: 'shared' });
  const app = express();
  app.use(express.json());
  app.use((_q, res, next) => { const j = res.json.bind(res), x = res.send.bind(res); res.json = b => { replies.push(JSON.stringify(b)); return j(b); }; res.send = b => { replies.push(String(b)); return x(b); }; next(); });
  for (const [path, file] of [['timetable/generate', 'timetable-generate'], ['timetable', 'timetable'], ['teaching-assignments', 'teaching-assignments'], ['bell-schedule', 'bell-schedule'], ['import-export', 'import-export'], ['student-portal', 'student-portal'], ['teacher-portal', 'teacher-portal']]) {
    const r = require(`../../routes/${file}`);
    app.use(`/api/${path}`, (req, _res, next) => { req.jwtUser = { ...mockUser }; next(); }, r.router || r);
  }
  api = supertest(app);
}, 180000);
afterAll(async () => { await mongoose.disconnect(); if (mongo) await mongo.stop(); });

beforeEach(async () => {
  mockAlert.mockClear();
  mockUser = { userId: 'u_admin', schoolId: S, role: 'admin', roles: ['admin'], email: 'a@t.test' };
  for (const { name } of await mongoose.connection.db.listCollections().toArray()) await col(name).deleteMany({});
  await col('schools').insertOne({ id: S, name: 'Test School', plan: 'enterprise' });
  await col('academic_years').insertOne({ id: YEAR, schoolId: S, name: 'Now', isCurrent: true, startDate: iso(-100), endDate: iso(200), terms: [{ id: 't1', name: 'Term 1', startDate: iso(-100), endDate: iso(200) }] });
  await col('classes').insertMany([['c12', 'Year 12'], ['c13', 'Year 13'], ['c11', 'Year 11']].map(([id, name]) => ({ id, schoolId: S, name, sectionKey: 'alevel', status: 'active' })));
  await col('bell_schedules').insertMany([
    { id: 'b12', schoolId: S, section: 'alevel', name: 'Y12', isDefault: true, classIds: [], periods: Y12 },
    { id: 'b13', schoolId: S, section: 'alevel', name: 'Y13', classIds: ['c13'], periods: Y13 },
  ]);
  await col('teachers').insertMany([{ id: 't_g', userId: 'u_g', firstName: 'Gideon', lastName: 'G' }, { id: 't_r', userId: 'u_r', firstName: 'Raila', lastName: 'R' }].map(t => ({ ...t, schoolId: S, status: 'active', email: `${t.id}@t.test` })));
  await col('subjects').insertMany([['mat', 'Pure Maths'], ['che', 'Chemistry']].map(([id, name]) => ({ id, schoolId: S, name })));
  await col('class_subjects').insertMany([['c12', 'mat'], ['c13', 'mat'], ['c12', 'che'], ['c13', 'che'], ['c11', 'che']].map(([classId, subjectId]) => ({ id: `${classId}${subjectId}`, schoolId: S, classId, subjectId, isCompulsoryForClass: true })));
  await col('rooms').insertMany([{ id: 'r1', schoolId: S, name: 'R1', type: 'classroom', capacity: 30 }, { id: 'r2', schoolId: S, name: 'R2', type: 'classroom', capacity: 30 }]);
  await col('sections').insertOne({ id: 'sec', schoolId: S, key: 'alevel', name: 'A level' });
  await col('schools').insertOne({ id: B, name: 'OTHERSCHOOL', plan: 'enterprise' });
  await col('classes').insertMany(['c12', 'c13', 'cB'].map(id => ({ id, schoolId: B, name: `OTHERSCHOOL ${id}`, sectionKey: 'alevel', status: 'active' })));
  await col('class_subjects').insertOne({ id: 'cbm', schoolId: B, classId: 'cB', subjectId: 'mat' });
  await col('teachers').insertOne({ id: 't_g', userId: 'u_g', schoolId: B, firstName: 'OTHERSCHOOL', lastName: 'G', status: 'active' });
  await col('timetable').insertMany([['c12', '1'], ['c13', '2'], ['cB', '1']].map(([classId, period], i) => ({ id: `B${i}`, schoolId: B, classId, period, day: 'monday', startTime: '09:00', endTime: '10:00', subject: 'OTHERSCHOOL Maths', subjectId: 'mat', teacherId: 'u_g', roomId: 'r1', room: 'R1', isActive: true, type: 'lesson', academicYearId: YEAR, sharedLessonId: 'same-id' })));
  await col('teaching_assignments').insertMany(['c12', 'c13', 'cB'].map(classId => ({ id: `a${classId.slice(1)}`, schoolId: B, classId, className: 'OTHERSCHOOL', subjectId: 'mat', subjectName: 'Pure Maths', teacherId: 'u_g', periodsPerWeek: 9, lessonGroupId: 'same-group' })));
  replies.length = 0;
  otherBefore = await otherSchool();
  await col('students').insertMany([['ann', 'c12'], ['ben', 'c13']].map(([id, classId]) => ({ id, schoolId: S, firstName: id, lastName: 'T', classId, status: 'active' })));
}, 60000);

afterEach(async () => {
  expect(await otherSchool()).toBe(otherBefore);
  expect(replies.filter(x => x.includes('OTHERSCHOOL'))).toEqual([]);
});

describe('another school holding the same ids', () => {
  test('editing, removing and linking never reach it, even with an equal shared id', async () => {
    const { id } = await add();
    await col('timetable').updateMany({ schoolId: S }, { $set: { sharedLessonId: 'same-id' } });
    await body(api.put(`/api/timetable/${id}`).send({ period: '2' }));
    expect((await body(api.get('/api/timetable/class/c12')))[0].sharedWith).toHaveLength(1);
    expect(await body(api.delete(`/api/timetable/${id}?scope=all`))).toMatchObject({ removed: 2 });
    expect(await draft()).toHaveLength(0);
  });

  test('its administrator cannot open, change or remove this school\'s lesson, nor add its own class to it', async () => {
    const { id } = await add();
    const before = JSON.stringify(await draft());
    expect(await refused(api.post('/api/timetable').send(maths({ day: 'tuesday', withClasses: [{ classId: 'cB' }] })))).toMatch(/not an active class/);
    mockUser = { ...mockUser, schoolId: B };
    for (const r of [api.get(`/api/timetable/${id}`), api.put(`/api/timetable/${id}`).send({ withClasses: [] }), api.delete(`/api/timetable/${id}?scope=all`)]) expect((await r).status).toBe(404);
    expect(JSON.stringify(await draft())).toBe(before);
  });
});

describe('what is let in and let out', () => {
  test('a shared id sent in the request is ignored', async () => {
    await body(api.post('/api/timetable').send({ ...maths({ day: 'wednesday' }), sharedLessonId: 'forged' }), 201);
    const { id } = await add();
    await api.put(`/api/timetable/${id}`).send({ notes: 'x', sharedLessonId: 'forged' });
    expect(await col('timetable').countDocuments({ sharedLessonId: 'forged' })).toBe(0);
  });

  test('a student sees their own class only: no other class, no link id', async () => {
    await add();
    await body(api.post('/api/timetable/publish').send({ scope: 'all', termLabel: 'Term 1' }));
    mockUser = { userId: 'u_ben', schoolId: S, role: 'student', studentId: 'ben' };
    const res = await api.get('/api/student-portal/timetable');
    expect(res.status).toBe(200);
    const text = JSON.stringify(res.body);
    expect(text).toContain('Pure Maths');
    expect(text).not.toMatch(/Year 12|c12|sharedLessonId|sharedWith/);
  });
});

describe('adding one lesson for two classes', () => {
  test('each class gets its own row at the same clock time, in its own period', async () => {
    const out = await add();
    expect(out.sharedWith.map(o => o.label)).toEqual(['Year 13']);
    const [a, b] = await draft();
    expect([a.classId, a.period, a.startTime]).toEqual(['c12', '1', '09:00']);
    expect([b.classId, b.period, b.startTime]).toEqual(['c13', '2', '09:00']);
    expect(a.sharedLessonId).toBe(b.sharedLessonId);
    expect([b.teacherId, b.room, b.subjectId, b.academicYearId]).toEqual(['u_g', 'R1', 'mat', YEAR]);
    for (const [cls, other] of [['c12', 'Year 13'], ['c13', 'Year 12']]) {
      const rows = await body(api.get(`/api/timetable/class/${cls}`));
      expect(rows).toHaveLength(1);
      expect(rows[0].sharedWith[0]).toMatchObject({ className: other, inStep: true });
    }
  });

  test.each([
    ['a class with no lesson at that time', { period: '4' }, /Year 13 has no lesson period at 14:00–15:00/],
    ['a class without the subject', { withClasses: [{ classId: 'c11' }] }, /Pure Maths is not in Year 11's curriculum/],
    ['the same class twice', { withClasses: [{ classId: 'c12' }] }, /only once/],
    ['a class of another school', { withClasses: [{ classId: 'cB' }] }, /not an active class/],
  ])('refuses %s and saves nothing', async (_n, over, msg) => {
    expect(await refused(api.post('/api/timetable').send(maths(over)))).toMatch(msg);
    expect(await draft()).toHaveLength(0);
  });

  test('the other class being busy refuses the whole lesson', async () => {
    await add({ classId: 'c13', period: '2', subject: 'Chemistry', subjectId: 'che', teacherId: 'u_r', room: 'R2', roomId: 'r2', withClasses: undefined });
    expect(await refused(api.post('/api/timetable').send(maths()))).toMatch(/Year 13/);
    expect(await draft()).toHaveLength(1);
  });

  test('the teacher still cannot teach a separate lesson at that time, in either class', async () => {
    await add();
    await col('class_subjects').insertOne({ id: 'x', schoolId: S, classId: 'c11', subjectId: 'mat' });
    expect(await refused(api.post('/api/timetable').send(maths({ classId: 'c11', room: 'R2', roomId: 'r2', withClasses: undefined })))).toMatch(/teacher|teaching|already/i);
  });
});

describe('it counts as one lesson', () => {
  test('no clash, one lesson of work, two classes', async () => {
    await add();
    expect((await body(api.get('/api/timetable/conflicts'))).conflicts).toEqual([]);
    const w = JSON.stringify(await body(api.get('/api/timetable/workload')));
    expect(w).toMatch(/"total":1[,}]/);
    const place = await body(api.get('/api/timetable/placement'));
    expect(place.teachers.find(t => t.placed)?.placed).toBe(1);
  });

  test('one cover record names both classes, and repeating it adds none', async () => {
    await add();
    await body(api.post('/api/timetable/publish').send({ scope: 'all', termLabel: 'Term 1' }));
    let d = 1; while (new Date(Date.now() + d * 86400000).getUTCDay() !== 1) d++;
    const date = iso(d);
    for (let i = 0; i < 2; i++) await api.post('/api/timetable/substitutions/absent').send({ teacherId: 'u_g', teacherName: 'Gideon G', date, reason: 'sick' });
    const subs = await col('substitutions').find({}).toArray();
    expect(subs).toHaveLength(1);
    expect(subs[0].className).toBe('Year 12 + Year 13');
    expect(subs[0].classPeriods).toEqual([{ classId: 'c12', period: '1' }, { classId: 'c13', period: '2' }]);
    mockUser = { userId: 'u_ben', schoolId: S, role: 'student', studentId: 'ben' };
    const changes = await body(api.get('/api/student-portal/timetable/changes'));
    expect(changes.map(c => c.period)).toEqual(['2']);   // Year 13's own period number for 09:00
  });

  test('the teacher\'s Home counts it once, with a register for each class', async () => {
    await add();
    await col('timetable').updateMany({ schoolId: S }, { $set: { day: new Date().toLocaleDateString('en-US', { weekday: 'long' }).toLowerCase() } });
    await body(api.post('/api/timetable/publish').send({ scope: 'all', termLabel: 'Term 1' }));
    const { staffLinks } = require('../../utils/staff-removal');
    expect((await staffLinks({ schoolId: S }, S, { id: 't_g', userId: 'u_g' })).lessons).toBe(1);
    mockUser = { userId: 'u_g', schoolId: S, role: 'teacher', email: 't_g@t.test' };
    const home = await body(api.get('/api/teacher-portal/dashboard'));
    expect(home.todayLessonsCount).toBe(1);
    expect(home.pendingAttendanceCount).toBe(2);
    expect(home.timetableToday.map(s => s.className).sort()).toEqual(['Year 12', 'Year 13']);
  });

  test('the teacher sees both classes once published', async () => {
    await add();
    await body(api.post('/api/timetable/publish').send({ scope: 'all', termLabel: 'Term 1' }));
    mockUser = { userId: 'u_g', schoolId: S, role: 'teacher', roles: ['teacher'], email: 't_g@t.test' };
    const { slots } = await body(api.get('/api/timetable/my'));
    expect(slots.map(s => [s.className, s.sharedWith[0].label]).sort()).toEqual([['Year 12', 'Year 13'], ['Year 13', 'Year 12']]);
  });
});

describe('changing it', () => {
  test('moving it moves every class, each into its own period; families told per class, teacher once', async () => {
    const { id } = await add();
    await body(api.put(`/api/timetable/${id}`).send({ period: '2', teacherId: 'u_r', teacherName: 'Raila R' }));
    const rows = await draft();
    expect(rows.map(r => [r.classId, r.period, r.startTime, r.teacherId])).toEqual([['c12', '2', '11:00', 'u_r'], ['c13', '3', '11:00', 'u_r']]);
    expect(mockAlert).toHaveBeenCalledTimes(2);
    expect(mockAlert.mock.calls.filter(([a]) => !a.familiesOnly)).toHaveLength(1);
    expect(mockAlert.mock.calls.find(([a]) => !a.familiesOnly)[0].teacherClassLabel).toBe('Year 12 + Year 13');
  });

  test('a move the other class cannot make changes nothing', async () => {
    const { id } = await add();
    expect(await refused(api.put(`/api/timetable/${id}`).send({ period: '4' }))).toMatch(/Year 13 has no lesson period/);
    expect((await draft()).map(r => r.startTime)).toEqual(['09:00', '09:00']);
  });

  test('locking one locks all; a locked one cannot be changed or removed from either class', async () => {
    const { id } = await add();
    await body(api.put(`/api/timetable/${id}`).send({ locked: true }));
    const rows = await draft();
    expect(rows.map(r => r.locked)).toEqual([true, true]);
    for (const r of rows) {
      expect(await refused(api.put(`/api/timetable/${r.id}`).send({ period: '2' }))).toMatch(/locked/);
      expect(await refused(api.delete(`/api/timetable/${r.id}?scope=all`))).toMatch(/locked/);
    }
  });

  test('a class can be added to and taken out of a lesson', async () => {
    const { id } = await add({ withClasses: undefined });
    await body(api.put(`/api/timetable/${id}`).send({ withClasses: [{ classId: 'c13' }] }));
    expect(await draft({ sharedLessonId: { $type: 'string' } })).toHaveLength(2);
    await body(api.put(`/api/timetable/${id}`).send({ withClasses: [] }));
    const rows = await draft();
    expect(rows.map(r => [r.classId, r.sharedLessonId])).toEqual([['c12', null]]);
  });

  test('if saving fails part-way, every class\'s lesson is put back as it was', async () => {
    const { id } = await add();
    const before = JSON.stringify(await draft());
    const raw = require('../../utils/model')._model('timetable');
    const spy = jest.spyOn(raw, 'deleteMany').mockImplementationOnce(() => { throw new Error('connection lost'); });
    expect((await api.put(`/api/timetable/${id}`).send({ period: '2', withClasses: [] })).status).toBe(500);
    spy.mockRestore();
    const rows = await draft();
    expect(rows.map(r => [r.classId, r.period, r.startTime, r.sharedLessonId])).toEqual(JSON.parse(before).map(r => [r.classId, r.period, r.startTime, r.sharedLessonId]));
  });

  test('removing: this class only leaves the other an ordinary lesson; "all" removes both', async () => {
    const one = await add();
    await body(api.delete(`/api/timetable/${one.id}`));
    expect((await draft()).map(r => [r.classId, r.sharedLessonId])).toEqual([['c13', null]]);
    await col('timetable').deleteMany({ schoolId: S });
    const two = await add();
    await body(api.delete(`/api/timetable/${two.id}?scope=all`));
    expect(await draft()).toHaveLength(0);
  });

  test('a bell schedule change that parts the classes is reported, not hidden', async () => {
    await add();
    const moved = await api.put('/api/bell-schedule').send({ id: 'b13', section: 'all', name: 'Y13', classIds: ['c13'], periods: Y13.map(p => (p.p === '2' ? { ...p, start: '09:15', end: '10:00' } : p)) });
    expect(moved.status).toBe(200);
    expect((await draft()).map(r => r.startTime)).toEqual(['09:00', '09:15']);
    const rows = await body(api.get('/api/timetable/class/c12'));
    expect(rows[0].sharedWith[0].inStep).toBe(false);
    expect((await body(api.get('/api/timetable/conflicts'))).conflicts.length).toBeGreaterThan(0);
    expect(JSON.stringify((await api.get('/api/timetable/status')).body)).toMatch(/no longer meet at the same time/);
  });
});

describe('teaching assignments linked across classes', () => {
  const TA = (id, classId, className, over = {}) => ({ id, schoolId: S, classId, className, subjectId: 'mat', subjectName: 'Pure Maths', teacherId: 'u_g', teacherName: 'Gideon G', periodsPerWeek: 3, streamId: null, ...over });
  const seed = () => col('teaching_assignments').insertMany([TA('a12', 'c12', 'Year 12'), TA('a13', 'c13', 'Year 13', { periodsPerWeek: 2 })]);
  const linkUp = async () => { await seed(); await body(api.post('/api/teaching-assignments/a12/link').send({ withId: 'a13' })); };
  const generate = (classIds) => api.post('/api/timetable/generate').send({ scope: { classIds }, budgetSeconds: 2 });

  test('same teacher links; different teachers do not', async () => {
    await linkUp();
    expect((await col('teaching_assignments').find({ schoolId: S }).toArray()).map(a => a.periodsPerWeek)).toEqual([3, 3]);
    const alloc = await body(api.get('/api/timetable/allocation'));
    expect(alloc.rows.flatMap(r => r.assignments.map(a => a.withClasses)).sort()).toEqual([['Year 12'], ['Year 13']]);
    expect(alloc.teachers.find(t => t.userId === 'u_g').needed).toBe(3);
    await col('teaching_assignments').deleteMany({ schoolId: S });
    await col('teaching_assignments').insertMany([TA('a12', 'c12', 'Year 12'), TA('a13', 'c13', 'Year 13', { teacherId: 'u_r', teacherName: 'Raila R' })]);
    expect(await refused(api.post('/api/teaching-assignments/a12/link').send({ withId: 'a13' }))).toMatch(/different teachers/);
  });

  test('the generator places one lesson for both, applies it, and undo restores', async () => {
    await linkUp();
    const run = await body(generate(['c12', 'c13']), 201);
    expect(run.stats).toMatchObject({ lessonsNeeded: 3, lessonsPlaced: 3, unitsUnplaced: 0 });
    expect(await body(api.post(`/api/timetable/generate/runs/${run.id}/apply`))).toMatchObject({ applied: 3 });
    const rows = await draft();
    expect(rows).toHaveLength(6);
    const ids = new Set(rows.map(r => r.sharedLessonId));
    expect(ids.size).toBe(3);
    for (const id of ids) {
      const [a, b] = rows.filter(r => r.sharedLessonId === id);
      expect([a.day, a.startTime]).toEqual([b.day, b.startTime]);
      const bell = { c12: Y12, c13: Y13 };
      for (const r of [a, b]) expect(bell[r.classId].find(p => p.p === r.period).start).toBe(r.startTime);
    }
    expect((await body(api.get('/api/timetable/conflicts'))).conflicts).toEqual([]);
    await body(api.post(`/api/timetable/generate/runs/${run.id}/undo`));
    expect(await draft()).toHaveLength(0);
  });

  test('doubles, options and streams: a shared double is back-to-back in both classes', async () => {
    await col('streams').insertMany(['12A', '12B'].map(id => ({ id, schoolId: S, classId: 'c12', name: id, status: 'active' })));
    await col('class_subjects').updateOne({ schoolId: S, classId: 'c13', subjectId: 'mat' }, { $set: { isCompulsoryForClass: false } });
    await col('student_subjects').insertOne({ id: 'e1', schoolId: S, studentId: 'ben', subjectId: 'mat', classId: 'c13' });
    await col('teaching_assignments').insertMany([TA('a12', 'c12', 'Year 12', { streamId: '12A', streamName: '12A', doubleLessons: 1 }), TA('a13', 'c13', 'Year 13')]);
    await body(api.post('/api/teaching-assignments/a12/link').send({ withId: 'a13' }));
    const run = await body(generate(['c12', 'c13']), 201);
    expect(run.stats).toMatchObject({ lessonsNeeded: 3, lessonsPlaced: 3, unitsUnplaced: 0 });
    await body(api.post(`/api/timetable/generate/runs/${run.id}/apply`));
    const rows = await draft();
    expect(rows).toHaveLength(6);
    expect(rows.filter(r => r.classId === 'c12').every(r => r.streamId === '12A')).toBe(true);
    const dbl = rows.filter(r => r.doubleId);
    expect(dbl.map(r => [r.classId, r.startTime]).sort()).toEqual([['c12', '11:00'], ['c12', '12:00'], ['c13', '11:00'], ['c13', '12:00']]);
    expect(new Set(dbl.map(r => r.sharedLessonId)).size).toBe(2);
  });

  test('generating again replaces whole shared lessons', async () => {
    await linkUp();
    await add();
    const run = await body(generate(['c12', 'c13']), 201);
    expect(await body(api.post(`/api/timetable/generate/runs/${run.id}/apply`))).toMatchObject({ applied: 3, replaced: 1 });
    expect(await draft()).toHaveLength(6);
  });

  test('generating one class alone leaves the shared subject out and says so', async () => {
    await linkUp();
    await add();
    const pre = await body(api.post('/api/timetable/generate/precheck').send({ scope: { classIds: ['c12'] } }));
    expect(pre.precheck.map(p => p.code)).toEqual(expect.arrayContaining(['shared_outside_scope']));
    expect(pre).toMatchObject({ lessonsNeeded: 0, replaceable: 0 });
  });

  test('a shared lesson whose assignments are not linked is kept and counted, never split', async () => {
    await seed();
    await add();
    const pre = await body(api.post('/api/timetable/generate/precheck').send({ scope: { classIds: ['c12', 'c13'] } }));
    expect(pre.precheck.map(p => p.code)).toContain('shared_kept');
    expect(pre).toMatchObject({ lessonsNeeded: 2 + 1, replaceable: 0 });
  });

  test('changing the teacher changes every linked class and moves the shared lessons', async () => {
    await linkUp();
    await add();
    const out = await body(api.put('/api/teaching-assignments/a13/teacher').send({ teacherId: 'u_r', moveLessons: true }));
    expect(out.movedLessons).toBeGreaterThan(0);
    expect((await col('teaching_assignments').find({ schoolId: S }).toArray()).map(a => a.teacherId)).toEqual(['u_r', 'u_r']);
    expect((await draft()).map(r => r.teacherId)).toEqual(['u_r', 'u_r']);
  });

  test('changing the teacher of one unlinked class refuses to split a shared lesson', async () => {
    await seed();
    await add();
    expect(await refused(api.put('/api/teaching-assignments/a13/teacher').send({ teacherId: 'u_r', moveLessons: true }))).toMatch(/shared with Year 12/);
    expect((await draft()).map(r => r.teacherId)).toEqual(['u_g', 'u_g']);
  });
});

describe('import and export', () => {
  const load = (csv) => api.post('/api/import-export/timetable').set('Content-Type', 'text/csv').send(csv);
  test('an exported shared lesson comes back shared', async () => {
    await add();
    const csv = (await api.get('/api/import-export/export/timetable')).text;
    expect(csv).toMatch(/sharedWith/);
    expect(csv).toMatch(/Year 13/);
    await col('timetable').deleteMany({ schoolId: S });
    const out = (await load(csv)).body;
    expect(JSON.stringify(out)).toMatch(/"created":2/);
    const rows = await draft();
    expect(rows).toHaveLength(2);
    expect(rows[0].sharedLessonId).toBeTruthy();
    expect(rows[0].sharedLessonId).toBe(rows[1].sharedLessonId);
    await load(csv);   // again, over itself
    expect(await draft({ sharedLessonId: rows[0].sharedLessonId })).toHaveLength(2);
  });

  test('a partner that never matches is reported', async () => {
    const out = await load('className,streamName,day,period,subject,teacherName,alsoTeaching,room,type,sharedWith\nYear 12,,monday,1,Pure Maths,Gideon G,,R1,lesson,Year 13\n');
    expect(JSON.stringify(out.body)).toMatch(/not as shared with Year 13/);
    expect((await draft()).map(r => r.sharedLessonId)).toEqual([null]);
  });

  test('an older file without sharedWith cannot quietly change one class of a shared lesson', async () => {
    await add();
    const out = await load('className,streamName,day,period,subject,teacherName,alsoTeaching,room,type\nYear 12,,monday,1,Chemistry,Raila R,,R2,lesson\n');
    expect(JSON.stringify(out.body)).toMatch(/shared with another class/);
    expect((await draft()).map(r => r.subject)).toEqual(['Pure Maths', 'Pure Maths']);
  });
});
