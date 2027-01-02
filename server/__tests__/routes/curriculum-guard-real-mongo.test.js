/* ============================================================
   Only subjects a class takes can be taught or timetabled in it
   (v5.326.0, utils/curriculum-guard.js). Real routes, in-memory MongoDB.

   Year 11 takes Chemistry only; Years 12 and 13 take Pure Maths too. A
   second school holds the SAME ids and must stay exactly as it was.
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
  for (const c of ['classes', 'bell_schedules', 'teachers', 'timetable', 'timetable_published', 'teaching_assignments', 'substitutions', 'class_subjects']) out[c] = await col(c).find({ schoolId: B }).sort({ id: 1 }).toArray();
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
  await mongoose.connect(mongo.getUri(), { dbName: 'curric' });
  const app = express();
  app.use(express.json());
  app.use((_q, res, next) => { const j = res.json.bind(res), x = res.send.bind(res); res.json = b => { replies.push(JSON.stringify(b)); return j(b); }; res.send = b => { replies.push(String(b)); return x(b); }; next(); });
  for (const [path, file] of [['class-subjects', 'class-subjects'], ['collections', 'collections'], ['timetable/generate', 'timetable-generate'], ['timetable', 'timetable'], ['teaching-assignments', 'teaching-assignments'], ['bell-schedule', 'bell-schedule'], ['import-export', 'import-export'], ['student-portal', 'student-portal'], ['teacher-portal', 'teacher-portal']]) {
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


const Y11 = { classId: 'c11', withClasses: undefined };
const assign = (over) => col('teaching_assignments').insertOne({ id: 'ta', schoolId: S, classId: 'c12', className: 'Year 12', subjectId: 'mat', subjectName: 'Pure Maths', teacherId: 'u_g', teacherName: 'Gideon G', periodsPerWeek: 2, ...over });
const lesson = (over) => col('timetable').insertOne({ id: 'l1', schoolId: S, classId: 'c12', day: 'monday', period: '1', startTime: '09:00', endTime: '10:00', subject: 'Pure Maths', subjectId: 'mat', teacherId: 'u_g', isActive: true, type: 'lesson', academicYearId: YEAR, ...over });
const linked = () => col('class_subjects').countDocuments({ schoolId: S, id: 'c12mat' });
const removeMaths = () => api.delete('/api/class-subjects/c12mat');
const NOT_TAKEN = /Pure Maths is not in Year 11's curriculum/;

describe('removing a subject from a class', () => {
  test('is refused while a teacher is assigned, and names them', async () => {
    await assign();
    expect(await refused(removeMaths())).toMatch(/Cannot remove Pure Maths from Year 12: Gideon G is assigned/);
    expect(await linked()).toBe(1);
  });
  test.each([
    ['a lesson', {}, 1],
    ['an imported lesson with only the name', { subjectId: undefined, subject: ' pure maths ' }, 1],
    ['a lesson of an earlier year', { academicYearId: 'yr_old' }, 0],
    ['a lesson of another class', { classId: 'c13' }, 0],
    ['a lesson taken off the timetable', { isActive: false }, 0],
  ])('%s on the timetable', async (_n, over, stays) => {
    await lesson(over);
    const r = await removeMaths();
    expect(r.status).toBe(stays ? 400 : 200);
    if (stays) expect(r.body.error.message).toMatch(/it has 1 lesson on the timetable/);
    expect(await linked()).toBe(stays);
  });
  const enrol = (studentId, classId) => col('student_subjects').insertOne({ id: `e_${studentId}`, schoolId: S, studentId, subjectId: 'mat', classId });
  test('is refused while a student in the class is enrolled, and says how to go on', async () => {
    await enrol('ann', 'c12');
    expect(await refused(removeMaths())).toMatch(/1 student in this class is enrolled in it. Make it optional in Subjects → Curriculum/);
    await col('class_subjects').updateOne({ id: 'c12mat', schoolId: S }, { $set: { isCompulsoryForClass: false } });
    expect(await refused(removeMaths())).toMatch(/Unenroll them first/);
    expect(await linked()).toBe(1);
  });
  test('is not blocked by a student who has moved to another class', async () => {
    await enrol('ben', 'c12');
    await body(removeMaths());
    expect(await linked()).toBe(0);
  });
  test.each([['assessment_marks'], ['indicator_marks']])('is refused while it has %s this year', async (c) => {
    await col(c).insertOne({ id: 'old', schoolId: S, classId: 'c12', subjectId: 'mat', studentId: 'ann', academicYearId: 'yr_old' });
    await col(c).insertOne({ id: 'now', schoolId: S, classId: 'c12', subjectId: 'mat', studentId: 'ann', academicYearId: YEAR });
    expect(await refused(removeMaths())).toMatch(/it has 1 mark this year/);
    expect(await linked()).toBe(1);
  });
  test('works when nothing uses it, whatever the other school has', async () => {
    await body(removeMaths());
    expect(await linked()).toBe(0);
  });
  test('cannot be done round the back through the general data route', async () => {
    expect((await api.delete('/api/collections/class_subjects/c12mat')).status).toBe(403);
    for (const c of ['teaching_assignments', 'timetable']) {
      const row = { id: 'back', classId: 'c11', subjectId: 'mat' };
      expect((await api.post(`/api/collections/${c}`).send(row)).status).toBe(403);
      expect((await api.post(`/api/collections/${c}/bulk`).send([row])).status).toBe(403);
      expect(await col(c).countDocuments({ id: 'back' })).toBe(0);
    }
    expect(await linked()).toBe(1);
  });
});

describe('a lesson for a subject the class does not take', () => {
  test('cannot be added, by id or by name, one at a time or in bulk', async () => {
    const { withClasses, ...slot } = maths(Y11);
    expect(await refused(api.post('/api/timetable').send(slot))).toMatch(NOT_TAKEN);
    expect(await refused(api.post('/api/timetable').send({ ...slot, subjectId: undefined }))).toMatch(NOT_TAKEN);
    expect(await refused(api.post('/api/timetable/bulk').send({ slots: [slot] }))).toMatch(NOT_TAKEN);
    expect(await draft()).toHaveLength(0);
  });
  test('an activity that is not a subject is still allowed', async () => {
    await add({ ...Y11, subject: 'Supervision', subjectId: undefined });
    expect(await draft()).toHaveLength(1);
  });
  test('a lesson cannot be changed to it, but an older one can still be moved', async () => {
    await lesson({ classId: 'c11', subject: 'Chemistry', subjectId: 'che' });
    expect(await refused(api.put('/api/timetable/l1').send({ subject: 'Pure Maths', subjectId: 'mat' }))).toMatch(NOT_TAKEN);
    await col('timetable').updateOne({ schoolId: S, id: 'l1' }, { $set: { subject: 'Pure Maths', subjectId: 'mat' } });
    await body(api.put('/api/timetable/l1').send({ subject: 'Pure Maths', subjectId: 'mat', day: 'tuesday' }));
    expect((await draft())[0].day).toBe('tuesday');
  });
  test('an import skips that row, says why, and brings in the rest', async () => {
    const load = (csv) => api.post('/api/import-export/timetable').set('Content-Type', 'text/csv').send(csv);
    const r = await load('className,day,period,subject,teacherName\nYear 11,monday,1,Pure Maths,\nYear 11,tuesday,1,Chemistry,\nYear 11,wednesday,1,Supervision,');
    expect(JSON.stringify(r.body)).toMatch(NOT_TAKEN);
    expect((await draft()).map(l => l.subject).sort()).toEqual(['Chemistry', 'Supervision']);
    // An older lesson already in the timetable can still be updated by re-importing it.
    await lesson({ classId: 'c11', subjectId: undefined, day: 'thursday', streamId: null });
    const again = await load('className,day,period,subject,teacherName,room\nYear 11,thursday,1,Pure Maths,,R1');
    expect(JSON.stringify(again.body)).not.toMatch(NOT_TAKEN);
    expect((await draft({ day: 'thursday' })).map(l => l.room)).toEqual(['R1']);
  });
  test('restoring an old version leaves it out and says so', async () => {
    await lesson();
    await lesson({ id: 'l2', subject: 'Chemistry', subjectId: 'che', day: 'tuesday', teacherId: 'u_r' });
    await body(api.post('/api/timetable/publish').send({ scope: 'all', termLabel: 'T' }));
    const v = await col('timetable_versions').findOne({ schoolId: S });
    await col('timetable').deleteMany({ schoolId: S });
    await body(removeMaths());
    expect(await body(api.post(`/api/timetable/versions/${v.id}/restore`))).toMatchObject({ restored: 1, leftOut: 1 });
    expect((await draft()).map(l => l.subject)).toEqual(['Chemistry']);
  });
});

describe('a teacher left on a subject the class does not take', () => {
  beforeEach(() => assign({ classId: 'c11', className: 'Year 11' }));
  test('is not offered in Subject allocation or Lessons to place, only listed for removal', async () => {
    const a = await body(api.get('/api/timetable/allocation'));
    expect(a.rows.filter(r => r.classId === 'c11').map(r => r.subjectName)).toEqual(['Chemistry']);
    expect(a.outside).toEqual([expect.objectContaining({ id: 'ta', subjectName: 'Pure Maths', className: 'Year 11', teacherName: 'Gideon G' })]);
    expect((await body(api.get('/api/timetable/placement'))).classes).toEqual([]);
    await body(api.delete('/api/teaching-assignments/ta'));
    expect((await body(api.get('/api/timetable/allocation'))).outside).toEqual([]);
  });
  test('gets no lessons from the generator', async () => {
    const r = await api.post('/api/timetable/generate/precheck').send({ scope: { classIds: ['c11'] } });
    expect(JSON.stringify(r.body)).toMatch(/Nothing to place/);
    expect(JSON.stringify(r.body)).toMatch(/1 old teaching assignment is for a subject the class no longer takes.*Pure Maths/);
  });
  test('cannot be assigned in the first place', async () => {
    await col('teaching_assignments').deleteMany({ schoolId: S });
    expect(await refused(api.post('/api/teaching-assignments').send({ teacherId: 'u_g', subjectId: 'mat', classId: 'c11' }))).toMatch(/not part of this class's curriculum/);
  });
});

test('a subject switched off in the Catalog shows its name, not its code', async () => {
  await col('subjects').updateOne({ schoolId: S, id: 'mat' }, { $set: { isActive: false } });
  const row = (await body(api.get('/api/timetable/allocation'))).rows.find(r => r.subjectId === 'mat');
  expect(row).toMatchObject({ subjectName: 'Pure Maths', subjectOff: true });
});
