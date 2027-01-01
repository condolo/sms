/* ============================================================
   Part-time sessions (v5.338.0). Real routes, real tenantModel,
   in-memory MongoDB.

   School S has Regular and part-time learners ON, school OFF has it off.
   School B holds records with the SAME ids as S: after every test its data
   must be unchanged, and no reply may mention it.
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
}));
jest.mock('../../middleware/plan', () => ({ ...jest.requireActual('../../middleware/plan'), planGate: () => (_q, _s, n) => n() }));
jest.mock('../../middleware/module-gate', () => ({ ...jest.requireActual('../../middleware/module-gate'), moduleGate: () => (_q, _s, n) => n() }));

const { MongoMemoryReplSet } = require('mongodb-memory-server');
const mongoose = require('mongoose');
const express = require('express');
const supertest = require('supertest');
const PTS = require('../../utils/part-time-sessions');

const S = 'sch_pt', OFF = 'sch_off', B = 'sch_other';
const ON = { learnerTypes: { enabled: true } };
const replies = [];
let mongo, api, otherBefore;
const col = c => mongoose.connection.db.collection(c);
const otherSchool = async () => JSON.stringify(await Promise.all(['part_time_sessions', 'students', 'teachers', 'timetable'].map(c => col(c).find({ schoolId: B }).sort({ id: 1 }).toArray())));
const call = async (r, status = 200) => { const x = await r; if (x.status !== status) throw new Error(`${x.status} ${JSON.stringify(x.body)}`); return x.body.data ?? x.body; };
const slot = (day, startTime, endTime) => ({ day, startTime, endTime });
const as = (role, perms, extra = {}) => { mockUser = { ...mockUser, role, roles: [role], ...extra }; mockPerms = perms; };

// Tuesday evenings, from the start of Term 2 (2027-01-04 is a Monday).
const TUE = { subjectId: 'maths', teacherId: 'u_t1', studentIds: ['pt1'], repeat: 'weekly', day: 'tuesday', startDate: '2027-01-04', startTime: '17:00', endTime: '18:00' };
const add = (o = {}, status = 201) => call(api.post('/api/part-time-sessions').send({ ...TUE, ...o }), status);

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(mongo.getUri(), { dbName: 'ptsessions' });
  const app = express();
  app.use(express.json());
  app.use((_q, res, next) => { const j = res.json.bind(res); res.json = b => { replies.push(JSON.stringify(b)); return j(b); }; next(); });
  app.use('/api/part-time-sessions', (req, _res, next) => { req.jwtUser = { ...mockUser }; next(); }, require('../../routes/part-time-sessions'));
  api = supertest(app);
}, 180000);
afterAll(async () => { await mongoose.disconnect(); if (mongo) await mongo.stop(); });

beforeEach(async () => {
  mockUser = { userId: 'u_admin', schoolId: S, role: 'admin', roles: ['admin'], email: 'a@t.test' };
  mockPerms = true;
  for (const { name } of await mongoose.connection.db.listCollections().toArray()) await col(name).deleteMany({});
  await col('schools').insertMany([
    { id: S, name: 'Centre', admissionConfig: ON },
    { id: OFF, name: 'Day School', admissionConfig: {} },
    { id: B, name: 'OTHERSCHOOL', admissionConfig: ON },
  ]);
  for (const schoolId of [S, OFF, B]) {
    const tag = schoolId === B ? 'OTHERSCHOOL' : 'T';
    await col('subjects').insertMany([{ id: 'maths', schoolId, name: `Maths ${tag}` }, { id: 'eng', schoolId, name: `English ${tag}` }]);
    await col('teachers').insertMany([
      { id: 'tch_1', userId: 'u_t1', schoolId, firstName: 'Grace', lastName: tag, email: 'grace@t.test' },
      { id: 'tch_2', userId: 'u_t2', schoolId, firstName: 'Brian', lastName: tag },
    ]);
    await col('rooms').insertOne({ id: 'r1', schoolId, name: `Room 1 ${tag}`, isActive: true });
    await col('students').insertMany([
      { id: 'pt1', schoolId, firstName: 'Pat', lastName: tag, status: 'active', learnerType: 'part_time', partTimeSchedule: [slot('tuesday', '16:00', '19:00')] },
      { id: 'pt2', schoolId, firstName: 'Sam', lastName: tag, status: 'active', learnerType: 'part_time', partTimeSchedule: [slot('saturday', '09:00', '12:00')] },
      { id: 'reg', schoolId, firstName: 'Reg', lastName: tag, status: 'active' },
      { id: 'gone', schoolId, firstName: 'Gone', lastName: tag, status: 'withdrawn', learnerType: 'part_time' },
    ]);
  }
  await col('academic_years').insertOne({ id: 'yr', schoolId: S, name: '2026-2027', isCurrent: true, startDate: '2026-09-01', endDate: '2027-07-31', terms: [] });
  // Grace teaches a timetable lesson on Tuesdays 08:00–09:00 (this year), and Room 1 is used Wednesdays 17:00–18:00.
  await col('timetable').insertMany([
    { id: 'l1', schoolId: S, isActive: true, academicYearId: 'yr', day: 'tuesday', startTime: '08:00', endTime: '09:00', teacherId: 'u_t1', subject: 'Biology', classId: 'c1' },
    { id: 'l2', schoolId: S, isActive: true, academicYearId: 'yr', day: 'wednesday', startTime: '17:00', endTime: '18:00', teacherId: 'u_t2', roomId: 'r1', subject: 'Chemistry', classId: 'c1' },
  ]);
  await col('part_time_sessions').insertOne({ id: 'sB', schoolId: B, ...TUE, subjectName: 'OTHERSCHOOL', teacherId: 'tch_1', isActive: true });
  replies.length = 0;
  otherBefore = await otherSchool();
}, 60000);
afterEach(async () => {
  expect(await otherSchool()).toBe(otherBefore);
  expect(replies.filter(x => x.includes('OTHERSCHOOL'))).toEqual([]);
});

describe('adding sessions', () => {
  test('a weekly evening session is saved with names, under the staff record id', async () => {
    const r = await add();
    expect(r.session).toMatchObject({ subjectName: 'Maths T', teacherId: 'tch_1', teacherName: 'Grace T', day: 'tuesday', repeat: 'weekly', startTime: '17:00', endTime: '18:00' });
    expect(r.session.learners).toEqual([{ id: 'pt1', name: 'Pat T' }]);
    expect(r.warnings).toEqual([]);
  });

  test('a one-off weekend session for several learners; day comes from the date', async () => {
    const r = await add({ repeat: 'once', date: '2027-01-09', day: undefined, startDate: undefined, startTime: '10:00', endTime: '11:30', studentIds: ['pt1', 'pt2'], roomId: 'r1' });
    expect(r.session).toMatchObject({ day: 'saturday', date: '2027-01-09', startDate: null, room: 'Room 1 T' });
    // Pat's own hours don't include Saturday: saved, with a warning.
    expect(r.warnings).toEqual(["Pat T's own hours on Saturday are not set for this day."]);
  });

  test('only current part-timers can be added', async () => {
    await expect(add({ studentIds: ['reg'] }, 400)).resolves.toBeTruthy();
    await expect(add({ studentIds: ['gone'] }, 400)).resolves.toBeTruthy();
    await expect(add({ studentIds: ['nobody'] }, 400)).resolves.toBeTruthy();
  });

  test('bad times and dates are refused', async () => {
    await add({ startTime: '18:00', endTime: '17:00' }, 400);
    await add({ repeat: 'once', date: '2027-02-30', startDate: undefined }, 400);
    await add({ startDate: '2027-02-01', endDate: '2027-01-01' }, 400);
    await add({ startTime: '5pm' }, 422);
  });
});

describe('clash checks', () => {
  test('the same teacher, learner or room twice at once is refused', async () => {
    await add({ roomId: 'r1' });
    let e = await call(api.post('/api/part-time-sessions').send({ ...TUE, studentIds: ['pt2'], startTime: '17:30', endTime: '18:30' }), 409);
    expect(JSON.stringify(e)).toMatch(/The teacher already has a Maths T session/);
    e = await call(api.post('/api/part-time-sessions').send({ ...TUE, teacherId: 'u_t2', subjectId: 'eng' }), 409);
    expect(JSON.stringify(e)).toMatch(/Pat T already has/);
    e = await call(api.post('/api/part-time-sessions').send({ ...TUE, teacherId: 'u_t2', studentIds: ['pt2'], roomId: 'r1' }), 409);
    expect(JSON.stringify(e)).toMatch(/Room 1 T is already booked/);
  });

  test('a teacher with a timetable lesson then, or a room in use for a lesson, is refused', async () => {
    let e = await call(api.post('/api/part-time-sessions').send({ ...TUE, startTime: '08:30', endTime: '09:30' }), 409);
    expect(JSON.stringify(e)).toMatch(/timetable lesson then \(Biology/);
    e = await call(api.post('/api/part-time-sessions').send({ ...TUE, teacherId: 'u_t1', day: 'wednesday', roomId: 'r1' }), 409);
    expect(JSON.stringify(e)).toMatch(/Room 1 T has a timetable lesson/);
  });

  test('sessions that never meet are fine: different weeks, back-to-back, other day', async () => {
    await add({ endDate: '2027-01-31' });
    await add({ startDate: '2027-02-01' });                       // same slot, later weeks
    await add({ startTime: '18:00', endTime: '19:00' });           // straight after
    await add({ day: 'thursday' });
  });

  test('editing a session does not clash with itself, and removing frees the slot', async () => {
    const { session } = await add();
    await call(api.put(`/api/part-time-sessions/${session.id}`).send({ ...TUE, endTime: '18:30' }));
    await call(api.delete(`/api/part-time-sessions/${session.id}`));
    await add();   // the slot is free again
    expect(await col('part_time_sessions').countDocuments({ schoolId: S })).toBe(2);   // the removed one is kept, inactive
  });
});

describe('who sees what', () => {
  test('a teacher sees only their own sessions, and only that date\'s with ?date', async () => {
    await add();
    await add({ teacherId: 'u_t2', studentIds: ['pt2'], day: 'saturday', startTime: '09:00', endTime: '10:00' });
    as('teacher', {}, { userId: 'u_t1', email: 'grace@t.test' });
    const mine = await call(api.get('/api/part-time-sessions/my'));
    expect(mine.map(s => s.teacherName)).toEqual(['Grace T']);
    expect(await call(api.get('/api/part-time-sessions/my?date=2027-01-05'))).toHaveLength(1);   // a Tuesday
    expect(await call(api.get('/api/part-time-sessions/my?date=2027-01-06'))).toHaveLength(0);   // a Wednesday
    expect(await call(api.get('/api/part-time-sessions/my?date=2026-12-29'))).toHaveLength(0);   // before it starts
  });

  test('a teacher cannot list or add school-wide; a learner\'s sessions need student access', async () => {
    await add();
    as('teacher', { students: ['read'] }, { userId: 'u_t1' });
    await call(api.get('/api/part-time-sessions'), 403);
    await call(api.post('/api/part-time-sessions').send(TUE), 403);
    expect(await call(api.get('/api/part-time-sessions/student/pt1'))).toHaveLength(1);
    as('teacher', {}, { userId: 'u_t1' });
    await call(api.get('/api/part-time-sessions/student/pt1'), 403);
  });

  test('a school without part-time learners switched on gets none of it', async () => {
    mockUser = { ...mockUser, schoolId: OFF };
    await call(api.post('/api/part-time-sessions').send(TUE), 403);
    await call(api.get('/api/part-time-sessions'), 403);
  });
});

describe('pure helpers', () => {
  test('onDate picks the sessions of one day, in time order', () => {
    const list = [
      { ...TUE, id: 'b', startTime: '18:00', endTime: '19:00' },
      { ...TUE, id: 'a' },
      { ...TUE, id: 'c', repeat: 'once', date: '2027-01-12', day: 'tuesday' },
      { ...TUE, id: 'gone', isActive: false },
    ];
    expect(PTS.onDate(list, '2027-01-05').map(s => s.id)).toEqual(['a', 'b']);
    expect(PTS.onDate(list, '2027-01-12').map(s => s.id)).toEqual(['a', 'c', 'b']);
  });
});

/* ── Marking sessions (step 2, v5.339.0) ───────────────────────── */
describe('marking sessions', () => {
  // A Tuesday session that started months ago, so recent Tuesdays can be marked.
  const lastTuesday = (() => { const d = new Date(); d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() - 2 + 7) % 7 || 7)); return d.toISOString().slice(0, 10); })();
  const nextTuesday = (() => { const d = new Date(`${lastTuesday}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + 14); return d.toISOString().slice(0, 10); })();
  const PAST = { ...TUE, startDate: '2026-01-06', studentIds: ['pt1', 'pt2'] };
  let sid;
  const mark = (marks, date = lastTuesday, status = 200) => call(api.put(`/api/part-time-sessions/${sid}/marks`).send({ date, marks }), status);

  beforeEach(async () => {
    // pt2's own hours don't matter here; the warning is fine.
    ({ session: { id: sid } } = await add(PAST));
  });

  test('the session\'s teacher marks it; the day view shows the marks', async () => {
    as('teacher', {}, { userId: 'u_t1', email: 'grace@t.test' });
    const out = await mark([{ studentId: 'pt1', status: 'present' }, { studentId: 'pt2', status: 'late' }]);
    expect(out.learners.map(l => [l.id, l.mark.status])).toEqual([['pt1', 'present'], ['pt2', 'late']]);
    const day = await call(api.get(`/api/part-time-sessions/my/day?date=${lastTuesday}`));
    expect(day).toHaveLength(1);
    expect(day[0].learners.find(l => l.id === 'pt1').mark.status).toBe('present');
    const stored = await col('part_time_session_marks').findOne({ schoolId: S, studentId: 'pt1' });
    expect(stored).toMatchObject({ sessionId: sid, date: lastTuesday, subjectId: 'maths', teacherId: 'tch_1', startTime: '17:00', endTime: '18:00', markedBy: 'u_t1' });
  });

  test('marking again changes the mark, never adds a second one', async () => {
    await mark([{ studentId: 'pt1', status: 'present' }]);
    await mark([{ studentId: 'pt1', status: 'absent' }]);
    expect(await col('part_time_session_marks').countDocuments({ schoolId: S, studentId: 'pt1' })).toBe(1);
    expect((await col('part_time_session_marks').findOne({ schoolId: S, studentId: 'pt1' })).status).toBe('absent');
  });

  test('a confirmed Excused stays confirmed only while it stays Excused', async () => {
    await mark([{ studentId: 'pt1', status: 'excused' }]);
    await col('part_time_session_marks').updateOne({ schoolId: S, studentId: 'pt1' }, { $set: { excusedConfirmedBy: 'u_admin', excusedConfirmedAt: '2026-12-01T00:00:00Z' } });
    let out = await mark([{ studentId: 'pt1', status: 'excused' }]);
    expect(out.learners.find(l => l.id === 'pt1').mark.excusedConfirmed).toBe(true);
    out = await mark([{ studentId: 'pt1', status: 'present' }]);
    expect(out.learners.find(l => l.id === 'pt1').mark.excusedConfirmed).toBe(false);
    out = await mark([{ studentId: 'pt1', status: 'excused' }]);
    expect(out.learners.find(l => l.id === 'pt1').mark.excusedConfirmed).toBe(false);   // needs confirming again
  });

  test('another teacher cannot mark it; a timetable manager can', async () => {
    as('teacher', {}, { userId: 'u_t2', email: 'x@t.test' });
    await mark([{ studentId: 'pt1', status: 'present' }], lastTuesday, 403);
    as('admin', true, { userId: 'u_admin' });
    await mark([{ studentId: 'pt1', status: 'present' }]);
  });

  test('wrong dates, ahead of time, outsiders and bad marks are refused', async () => {
    const wednesday = (() => { const d = new Date(`${lastTuesday}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + 1); return d.toISOString().slice(0, 10); })();
    await mark([{ studentId: 'pt1', status: 'present' }], wednesday, 400);       // the session isn't on Wednesdays
    await mark([{ studentId: 'pt1', status: 'present' }], '2025-12-30', 400);    // before it started
    await mark([{ studentId: 'pt1', status: 'present' }], nextTuesday, 400);     // ahead of time
    await mark([{ studentId: 'reg', status: 'present' }], lastTuesday, 400);     // not in this session
    await mark([{ studentId: 'pt1', status: 'sick' }], lastTuesday, 400);
    await mark([], lastTuesday, 400);
    expect(await col('part_time_session_marks').countDocuments({ schoolId: S })).toBe(0);
  });

  test('a learner added part-way: earlier dates are not theirs to mark, list or bill (v5.343.1)', async () => {
    const today = require('../../utils/school-day').nairobiToday();
    const put = studentIds => call(api.put(`/api/part-time-sessions/${sid}`).send({ ...PAST, studentIds }));
    // pt2 is taken out, then added back today.
    await put(['pt1']);
    expect((await col('part_time_sessions').findOne({ schoolId: S, id: sid })).learnerSince).toEqual({});
    await put(['pt1', 'pt2']);
    let doc = await col('part_time_sessions').findOne({ schoolId: S, id: sid });
    expect(doc.learnerSince).toEqual({ pt2: today });            // pt1 was there from the start: no entry
    // Editing again without changing the learners keeps the date.
    await call(api.put(`/api/part-time-sessions/${sid}`).send({ ...PAST, studentIds: ['pt1', 'pt2'], endTime: '18:30' }));
    doc = await col('part_time_sessions').findOne({ schoolId: S, id: sid });
    expect(doc.learnerSince).toEqual({ pt2: today });
    // Last Tuesday (before today): only pt1 is listed, and pt2 can't be marked.
    const day = await call(api.get(`/api/part-time-sessions/day?date=${lastTuesday}`));
    expect(day[0].learners.map(l => l.id)).toEqual(['pt1']);
    await mark([{ studentId: 'pt2', status: 'present' }], lastTuesday, 400);
    await mark([{ studentId: 'pt1', status: 'present' }]);
    // Billing: last Tuesday is not held for pt2; it still is for nobody else.
    const { sessionCountFor } = require('../../utils/part-time-billing');
    const from = lastTuesday, to = lastTuesday;
    expect(sessionCountFor('pt2', [doc], [], from, to, today)).toBeNull();
    const pt1 = sessionCountFor('pt1', [doc], await col('part_time_session_marks').find({ schoolId: S }).toArray(), from, to, today);
    expect(pt1).toMatchObject({ sessions: 1, review: [] });
  });

  test('the joined-date rules, as pure helpers', () => {
    const existing = { studentIds: ['a', 'b'], learnerSince: { b: '2027-02-01' } };
    expect(PTS.learnerSinceFor(null, ['a', 'b'], '2027-03-01')).toEqual({});                       // a new session
    expect(PTS.learnerSinceFor(existing, ['a', 'b', 'c'], '2027-03-01')).toEqual({ b: '2027-02-01', c: '2027-03-01' });
    expect(PTS.learnerSinceFor(existing, ['a'], '2027-03-01')).toEqual({});                       // b removed: entry dropped
    const sess = { learnerSince: { c: '2027-03-01' } };
    expect(PTS.inSessionOn(sess, 'a', '2020-01-01')).toBe(true);
    expect(PTS.inSessionOn(sess, 'c', '2027-02-28')).toBe(false);
    expect(PTS.inSessionOn(sess, 'c', '2027-03-01')).toBe(true);
  });

  test('the school-wide day view is for timetable managers only', async () => {
    await mark([{ studentId: 'pt1', status: 'present' }]);
    const day = await call(api.get(`/api/part-time-sessions/day?date=${lastTuesday}`));
    expect(day[0].learners.find(l => l.id === 'pt1').mark.status).toBe('present');
    as('teacher', {}, { userId: 'u_t1' });
    await call(api.get(`/api/part-time-sessions/day?date=${lastTuesday}`), 403);
  });
});
