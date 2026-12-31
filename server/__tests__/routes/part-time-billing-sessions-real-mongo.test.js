/* ============================================================
   Part-time billing from session marks (v5.341.0, step 3 of the part-time plan).
   Real routes, real tenantModel, in-memory MongoDB.

   The school's rules: Present and Late are billed (Late in full), Absent is
   not, Excused is not once Finance confirms it (held until then), and a
   session nobody marked is held for the teacher to mark. A learner with held
   sessions isn't invoiced for the period when the rate is per hour, day or week.

   School B holds records with the SAME ids as S: after every test its data
   must be exactly as it was, and no reply may mention it.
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
  effectivePerms: async () => mockPerms,
}));
jest.mock('../../middleware/plan', () => ({ ...jest.requireActual('../../middleware/plan'), planGate: () => (_q, _s, n) => n() }));
jest.mock('../../middleware/module-gate', () => ({ ...jest.requireActual('../../middleware/module-gate'), moduleGate: () => (_q, _s, n) => n() }));
jest.mock('../../services/audit', () => ({ log: jest.fn(async () => {}) }));

const { MongoMemoryReplSet } = require('mongodb-memory-server');
const mongoose = require('mongoose');
const express = require('express');
const supertest = require('supertest');

const S = 'sch_pt', B = 'sch_other';
const ON = { learnerTypes: { enabled: true } };
const replies = [];
let mongo, api, otherBefore;
const col = c => mongoose.connection.db.collection(c);
const otherSchool = async () => JSON.stringify(await Promise.all(['students', 'learner_rates', 'invoices', 'attendance', 'part_time_sessions', 'part_time_session_marks'].map(c => col(c).find({ schoolId: B }).sort({ id: 1 }).toArray())));
const body = async (r, status = 200) => { const x = await r; if (x.status !== status) throw new Error(`${x.status} ${JSON.stringify(x.body)}`); return x.body.data ?? x.body; };
// 2026-11-02 is a Monday. Past dates, so the real marking route accepts them.
const FROM = '2026-11-02', TO = '2026-11-15';
const bill = (path, extra = {}) => api.post(`/api/finance/part-time-billing/${path}`).send({ from: FROM, to: TO, ...extra });
const row = async extra => (await body(bill('preview', extra))).rows.find(r => r.studentId === 'pt');
const setRate = (basis, amount) => col('learner_rates').insertOne({ id: `r_${basis}`, schoolId: S, studentId: 'pt', basis, amount });
const mark = (sessionId, date, status, extra = {}) => col('part_time_session_marks').insertOne({ id: `m_${sessionId}_${date}`, schoolId: S, sessionId, studentId: 'pt', date, status, excusedConfirmedAt: null, ...extra });
const markVia = (sessionId, date, status) => body(api.put(`/api/part-time-sessions/${sessionId}/marks`).send({ date, marks: [{ studentId: 'pt', status }] }));

// Monday evening Biology 17:00–18:30 and Wednesday morning Maths 08:00–09:00, weekly.
const session = (id, day, startTime, endTime, subjectName, schoolId = S, extra = {}) => ({
  id, schoolId, studentIds: ['pt'], repeat: 'weekly', day, startDate: '2026-09-07', endDate: null, startTime, endTime,
  subjectName, teacherId: 't1', teacherName: schoolId === B ? 'OTHERSCHOOL' : 'Ms Joyce', isActive: true, ...extra,
});

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(mongo.getUri(), { dbName: 'ptbilling' });
  const app = express();
  app.use(express.json());
  app.use((_q, res, next) => { const j = res.json.bind(res); res.json = b => { replies.push(JSON.stringify(b)); return j(b); }; next(); });
  for (const [path, f] of [['finance', 'finance'], ['part-time-sessions', 'part-time-sessions']]) {
    const r = require(`../../routes/${f}`);
    app.use(`/api/${path}`, (req, _res, next) => { req.jwtUser = { ...mockUser }; next(); }, r.router || r);
  }
  api = supertest(app);
}, 180000);
afterAll(async () => { await mongoose.disconnect(); if (mongo) await mongo.stop(); });

beforeEach(async () => {
  mockUser = { userId: 'u_admin', schoolId: S, role: 'admin', roles: ['admin'], email: 'a@t.test' };
  mockPerms = true;
  for (const { name } of await mongoose.connection.db.listCollections().toArray()) await col(name).deleteMany({});
  await col('schools').insertMany([
    { id: S, name: 'Centre', plan: 'enterprise', currency: 'KES', admissionConfig: ON },
    { id: B, name: 'OTHERSCHOOL', plan: 'enterprise', admissionConfig: ON },
  ]);
  for (const schoolId of [S, B]) {
    await col('students').insertMany([
      { id: 'pt', schoolId, firstName: 'Pat', lastName: schoolId === B ? 'OTHERSCHOOL' : 'T', status: 'active', learnerType: 'part_time',
        partTimeSchedule: [{ day: 'monday', startTime: '17:00', endTime: '18:30' }, { day: 'wednesday', startTime: '08:00', endTime: '09:00' }] },
      { id: 'pt2', schoolId, firstName: 'Reg', lastName: schoolId === B ? 'OTHERSCHOOL' : 'Ister', status: 'active', learnerType: 'part_time',
        partTimeSchedule: [{ day: 'monday', startTime: '08:00', endTime: '10:00' }] },
    ]);
  }
  await col('part_time_sessions').insertMany([
    session('bio', 'monday', '17:00', '18:30', 'Biology'),
    session('maths', 'wednesday', '08:00', '09:00', 'Maths'),
    session('bio', 'monday', '17:00', '18:30', 'OTHERSCHOOL', B),
  ]);
  // School B: the same ids, all unconfirmed Excused — must never be confirmed from S.
  await col('part_time_session_marks').insertMany(['2026-11-02', '2026-11-09'].map(date => ({ id: `m_bio_${date}`, schoolId: B, sessionId: 'bio', studentId: 'pt', date, status: 'excused', excusedConfirmedAt: null, subjectName: 'OTHERSCHOOL' })));
  await col('learner_rates').insertOne({ id: 'rB', schoolId: B, studentId: 'pt', basis: 'hour', amount: 9 });
  await col('invoices').createIndex({ schoolId: 1, studentId: 1, partTimeKey: 1 }, { unique: true, partialFilterExpression: { partTimeKey: { $exists: true } }, name: 'inv_part_time_unique' });
  replies.length = 0;
  otherBefore = await otherSchool();
}, 60000);
afterEach(async () => {
  expect(await otherSchool()).toBe(otherBefore);
  expect(replies.filter(x => x.includes('OTHERSCHOOL'))).toEqual([]);
});

const markAllFour = async () => {
  await mark('bio', '2026-11-02', 'present');
  await mark('maths', '2026-11-04', 'late');
  await mark('bio', '2026-11-09', 'absent');
  await mark('maths', '2026-11-11', 'excused', { excusedConfirmedAt: '2026-11-12T08:00:00.000Z', excusedConfirmedBy: 'u_fin' });
};

describe('counting from session marks', () => {
  test('Present and Late are billed (Late in full); Absent and a confirmed Excused are not', async () => {
    await setRate('hour', 1000);
    await markAllFour();
    const r = await row();
    expect(r.attended).toMatchObject({ source: 'sessions', sessions: 2, hours: 2.5, days: 2, weeks: 1, notBilled: { absent: 1, excused: 1 }, review: [] });
    expect(r.suggested.attended).toBe(2.5);
    expect(r.held).toBe(false);
    expect(await body(bill('generate', { items: [{ studentId: 'pt', quantity: 2.5 }] }))).toMatchObject({ created: 1, skipped: [] });
  });

  test('the hours are the ones copied onto the mark, not the session as it is now', async () => {
    await setRate('hour', 1000);
    await markAllFour();
    await col('part_time_sessions').updateOne({ schoolId: S, id: 'bio' }, { $set: { startTime: '16:00' } });   // edited later
    expect((await row()).attended.hours).toBe(3.5);   // a mark with no copied times falls back to the session: 16:00–18:30
    await col('part_time_session_marks').updateOne({ schoolId: S, id: 'm_bio_2026-11-02' }, { $set: { startTime: '17:00', endTime: '18:30' } });
    expect((await row()).attended.hours).toBe(2.5);
  });

  test('a learner with no sessions in the period is still counted from the register', async () => {
    await col('attendance').insertOne({ id: 'a1', schoolId: S, studentId: 'pt2', date: '2026-11-02', status: 'present', subjectId: null });
    const r = (await body(bill('preview'))).rows.find(x => x.studentId === 'pt2');
    expect(r.attended).toMatchObject({ source: 'register', days: 1, hours: 2 });
    expect(r.held).toBe(false);
  });

  test('a removed session counts on the dates before it was removed, not after', async () => {
    await setRate('hour', 1000);
    await col('part_time_sessions').updateOne({ schoolId: S, id: 'maths' }, { $set: { isActive: false, removedAt: '2026-11-05T09:00:00.000Z' } });
    await mark('bio', '2026-11-02', 'present'); await mark('bio', '2026-11-09', 'present');
    await mark('maths', '2026-11-04', 'present');
    const r = await row();
    expect(r.attended).toMatchObject({ sessions: 3, hours: 4, review: [] });   // Wed 11 Nov came after the removal
  });
});

describe('held for review', () => {
  test('an unmarked session and an unconfirmed Excused hold the learner, and generate refuses them', async () => {
    await setRate('hour', 1000);
    await mark('bio', '2026-11-02', 'present');
    await mark('maths', '2026-11-04', 'excused');
    await mark('bio', '2026-11-09', 'present');
    const r = await row();
    expect(r.held).toBe(true);
    expect(r.attended.review).toEqual([
      expect.objectContaining({ date: '2026-11-04', reason: 'excused', subjectName: 'Maths', teacherName: 'Ms Joyce', markId: 'm_maths_2026-11-04' }),
      expect.objectContaining({ date: '2026-11-11', reason: 'unmarked', subjectName: 'Maths', startTime: '08:00', upcoming: false }),
    ]);
    const g = await body(bill('generate', { items: [{ studentId: 'pt', quantity: 3 }] }));
    expect(g).toMatchObject({ created: 0, skipped: [{ studentId: 'pt', reason: '2 sessions to review first' }] });
    expect(await col('invoices').countDocuments({ schoolId: S })).toBe(0);
  });

  test('confirming the Excused and the teacher marking the other clears the hold', async () => {
    await setRate('hour', 1000);
    await mark('bio', '2026-11-02', 'present');
    await mark('maths', '2026-11-04', 'excused');
    await mark('bio', '2026-11-09', 'present');
    expect(await body(bill('confirm-excused', { markIds: ['m_maths_2026-11-04'] }))).toEqual({ confirmed: 1, unchanged: 0 });
    expect(await col('part_time_session_marks').findOne({ schoolId: S, id: 'm_maths_2026-11-04' })).toMatchObject({ excusedConfirmedBy: 'u_admin', excusedConfirmedAt: expect.any(String) });
    expect((await row()).attended.review.map(x => x.reason)).toEqual(['unmarked']);
    await markVia('maths', '2026-11-11', 'late');
    const r = await row();
    expect(r).toMatchObject({ held: false, attended: { sessions: 3, hours: 4, notBilled: { excused: 1 } } });
    expect(await body(bill('generate', { items: [{ studentId: 'pt', quantity: 4 }] }))).toMatchObject({ created: 1 });
  });

  test('a confirmed Excused the teacher changes away and back is held again', async () => {
    await setRate('hour', 1000);
    await markAllFour();
    await markVia('maths', '2026-11-11', 'present');
    await markVia('maths', '2026-11-11', 'excused');
    expect((await row()).attended.review).toEqual([expect.objectContaining({ date: '2026-11-11', reason: 'excused' })]);
  });

  test('a monthly or termly rate is not held, but the sessions to review are still listed', async () => {
    await setRate('month', 20000);
    await mark('bio', '2026-11-02', 'present');
    const r = await row({ from: '2026-11-01', to: '2026-11-30' });
    expect(r.held).toBe(false);
    expect(r.attended.review.length).toBeGreaterThan(0);
    expect(r.suggested.attended).toBe(1);
  });

  test('sessions after today are flagged as not yet taken place', async () => {
    await setRate('hour', 1000);
    const later = new Date(Date.now() + 14 * 86_400_000).toISOString().slice(0, 10);
    const r = await row({ from: FROM, to: later });
    expect(r.attended.review.some(x => x.upcoming)).toBe(true);
    expect(r.attended.review.filter(x => x.date <= new Date().toISOString().slice(0, 10)).every(x => !x.upcoming)).toBe(true);
  });
});

describe('confirming Excused', () => {
  test('changes only Excused marks not yet confirmed, and never another school\'s', async () => {
    await markAllFour();
    await mark('bio', '2026-11-16', 'excused');
    const r = await body(bill('confirm-excused', { markIds: ['m_bio_2026-11-02', 'm_maths_2026-11-11', 'm_bio_2026-11-16', 'm_bio_2026-11-09', 'nope'] }));
    expect(r).toEqual({ confirmed: 1, unchanged: 4 });
    expect(await col('part_time_session_marks').findOne({ schoolId: S, id: 'm_bio_2026-11-02' })).toMatchObject({ status: 'present', excusedConfirmedAt: null });
    expect(await col('part_time_session_marks').findOne({ schoolId: S, id: 'm_maths_2026-11-11' })).toMatchObject({ excusedConfirmedBy: 'u_fin' });
  });

  test('needs the term billing permission; a teacher cannot confirm', async () => {
    await mark('maths', '2026-11-04', 'excused');
    mockUser = { ...mockUser, role: 'teacher', roles: ['teacher'] };
    mockPerms = { finance: ['read', 'create'], timetable: ['read', 'update'] };
    expect((await bill('confirm-excused', { markIds: ['m_maths_2026-11-04'] })).status).toBe(403);
    expect(await col('part_time_session_marks').findOne({ schoolId: S, id: 'm_maths_2026-11-04' })).toMatchObject({ excusedConfirmedAt: null });
  });

  test.each([[{}], [{ markIds: [] }], [{ markIds: [{ $ne: null }] }]])('refuses a request that names no marks %j', async b => {
    expect((await api.post('/api/finance/part-time-billing/confirm-excused').send(b)).status).toBe(422);
  });

  test('is refused while part-time learners are switched off', async () => {
    await col('schools').updateOne({ id: S }, { $set: { admissionConfig: {} } });
    expect((await bill('confirm-excused', { markIds: ['x'] })).status).toBe(400);
  });
});
