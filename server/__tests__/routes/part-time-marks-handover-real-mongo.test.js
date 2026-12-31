/* ============================================================
   Part-time handover (v5.340.0). Real routes, real tenantModel,
   in-memory MongoDB.

   Year 11 Biology is Mr. Raila's (a teaching assignment). Pat, a
   part-timer in Year 11, takes Biology in a session with Ms. Joyce, who
   has no Year 11 assignment. Ms. Joyce enters Pat's Biology marks and
   comment; Mr. Raila no longer can, but still enters everyone else's.
   School B holds the same ids and must be unchanged after every test.
   ============================================================ */
'use strict';

let mockUser;
jest.mock('../../middleware/auth', () => ({ ...jest.requireActual('../../middleware/auth'), authMiddleware: (req, _res, next) => { req.jwtUser = { ...mockUser }; next(); } }));
jest.mock('../../middleware/rbac', () => ({
  ...jest.requireActual('../../middleware/rbac'),
  rbac: () => (_q, _s, n) => n(),
  hasExplicitSubGrant: async (req) => req.jwtUser.role === 'admin',
  hasPermission: async () => true,
}));
jest.mock('../../middleware/plan', () => ({ ...jest.requireActual('../../middleware/plan'), planGate: () => (_q, _s, n) => n() }));
jest.mock('../../middleware/module-gate', () => ({ ...jest.requireActual('../../middleware/module-gate'), moduleGate: () => (_q, _s, n) => n() }));
jest.mock('../../services/audit', () => ({ log: jest.fn(async () => {}) }));

const { MongoMemoryReplSet } = require('mongodb-memory-server');
const mongoose = require('mongoose');
const express = require('express');
const supertest = require('supertest');
const handover = require('../../utils/session-handover');

const S = 'sch_ho', B = 'sch_other';
const Y11 = 'cls_y11';
let mongo, api;
const col = c => mongoose.connection.db.collection(c);
const iso = d => new Date(Date.now() + d * 86400000).toISOString().slice(0, 10);
const otherSchool = async () => JSON.stringify(await Promise.all(['assessment_marks', 'part_time_sessions', 'report_card_draft_comments'].map(c => col(c).find({ schoolId: B }).sort({ id: 1 }).toArray())));
const RAILA = { userId: 'u_raila', schoolId: S, role: 'teacher', roles: ['teacher'] };
const JOYCE = { userId: 'u_joyce', schoolId: S, role: 'teacher', roles: ['teacher'] };
const ADMIN = { userId: 'u_admin', schoolId: S, role: 'admin', roles: ['admin'] };
const as = u => { mockUser = { ...u }; };
const mark = (studentId, rawScore = 60) => ({ studentId, subjectId: 'bio', classId: Y11, academicYearId: 'yr', termNumber: 2, assessmentType: 'CA', instance: 1, rawScore });
const saveMarks = marks => api.post('/api/assessment/marks/bulk').send({ marks });
const saveComment = (studentId, comment = 'Good progress') => api.put(`/api/report-cards/draft-comments/${studentId}/subject/bio`).send({ termNumber: 2, comment, academicYearId: 'yr' });
const session = (o = {}) => ({ id: `pts_${Math.random().toString(36).slice(2)}`, schoolId: S, subjectId: 'bio', subjectName: 'Biology', teacherId: 'tch_joyce', teacherName: 'Joyce W', studentIds: ['pat'], repeat: 'weekly', day: 'saturday', startDate: iso(-20), endDate: null, startTime: '09:00', endTime: '10:00', isActive: true, updatedAt: new Date().toISOString(), ...o });
let before;

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(mongo.getUri(), { dbName: 'pt_handover' });
  const app = express();
  app.use(express.json());
  app.use('/api/assessment', require('../../routes/assessment'));
  app.use('/api/report-cards', require('../../routes/report-cards'));
  app.use('/api/part-time-sessions', require('../../routes/part-time-sessions'));
  api = supertest(app);
}, 180000);
afterAll(async () => { await mongoose.disconnect(); if (mongo) await mongo.stop(); });

beforeEach(async () => {
  as(ADMIN);
  for (const { name } of await mongoose.connection.db.listCollections().toArray()) await col(name).deleteMany({});
  await col('schools').insertMany([
    { id: S, name: 'Centre', admissionConfig: { learnerTypes: { enabled: true } } },
    { id: B, name: 'OTHERSCHOOL', admissionConfig: { learnerTypes: { enabled: true } } },
  ]);
  for (const schoolId of [S, B]) {
    await col('users').insertMany([
      { id: 'u_raila', schoolId, email: `raila@${schoolId}.test` },
      { id: 'u_joyce', schoolId, email: `joyce@${schoolId}.test` },
    ]);
    await col('teachers').insertMany([
      { id: 'tch_raila', userId: 'u_raila', schoolId, firstName: 'Raila', lastName: 'O' },
      { id: 'tch_joyce', userId: 'u_joyce', schoolId, firstName: 'Joyce', lastName: 'W' },
    ]);
    await col('academic_years').insertOne({ id: 'yr', schoolId, name: '2026-2027', isCurrent: true, startDate: iso(-120), endDate: iso(200),
      terms: [{ id: 't1', name: 'Term 1', startDate: iso(-120), endDate: iso(-31) }, { id: 't2', name: 'Term 2', startDate: iso(-30), endDate: iso(60) }, { id: 't3', name: 'Term 3', startDate: iso(61), endDate: iso(200) }] });
    await col('classes').insertOne({ id: Y11, schoolId, name: 'Year 11' });
    await col('subjects').insertMany([{ id: 'bio', schoolId, name: 'Biology' }, { id: 'chem', schoolId, name: 'Chemistry' }]);
    await col('class_subjects').insertMany([
      { id: 'l_bio', schoolId, classId: Y11, subjectId: 'bio', isCompulsoryForClass: true },
      { id: 'l_chem', schoolId, classId: Y11, subjectId: 'chem', isCompulsoryForClass: true },
    ]);
    await col('teaching_assignments').insertOne({ id: 'ta_bio', schoolId, teacherId: 'u_raila', classId: Y11, subjectId: 'bio', academicYearId: 'yr' });
    await col('students').insertMany([
      { id: 'pat', schoolId, firstName: 'Pat', lastName: 'K', classId: Y11, status: 'active', learnerType: 'part_time' },
      { id: 'reg', schoolId, firstName: 'Reg', lastName: 'M', classId: Y11, status: 'active', learnerType: 'regular' },
    ]);
  }
  await col('part_time_sessions').insertOne(session());
  await col('part_time_sessions').insertOne({ ...session({ id: 'pts_b' }), schoolId: B });
  await col('assessment_marks').insertOne({ id: 'm_b', ...mark('pat', 11), schoolId: B });
  before = await otherSchool();
}, 60000);

afterEach(async () => { expect(await otherSchool()).toBe(before); });

describe('marks', () => {
  test('the session teacher enters the part-timer\'s marks without a class assignment', async () => {
    as(JOYCE);
    const r = await saveMarks([mark('pat', 72)]);
    expect(r.status).toBe(200);
    expect(await col('assessment_marks').findOne({ schoolId: S, studentId: 'pat', subjectId: 'bio' })).toMatchObject({ rawScore: 72 });
  });

  test('the session teacher cannot enter marks for the rest of the class', async () => {
    as(JOYCE);
    expect((await saveMarks([mark('reg')])).status).toBe(403);
    expect((await saveMarks([mark('pat'), mark('reg')])).status).toBe(403);
    expect(await col('assessment_marks').countDocuments({ schoolId: S })).toBe(0);
  });

  test('the class teacher is refused for the part-timer, with the session teacher named, and keeps the rest', async () => {
    as(RAILA);
    const r = await saveMarks([mark('pat'), mark('reg')]);
    expect(r.status).toBe(403);
    expect(JSON.stringify(r.body)).toContain('Joyce W');
    expect((await saveMarks([mark('reg', 55)])).status).toBe(200);
    expect(await col('assessment_marks').countDocuments({ schoolId: S, studentId: 'pat' })).toBe(0);
  });

  test('only the handed-over subject: other subjects stay as they were', async () => {
    as(JOYCE);
    expect((await saveMarks([{ ...mark('pat'), subjectId: 'chem' }])).status).toBe(403);
  });

  test('management can still enter any mark', async () => {
    as(ADMIN);
    expect((await saveMarks([mark('pat'), mark('reg')])).status).toBe(200);
  });

  test('the class teacher still sees the part-timer\'s marks; the session teacher sees only theirs', async () => {
    as(ADMIN);
    await saveMarks([mark('pat', 81), mark('reg', 49)]);
    as(JOYCE);
    const j = await api.get('/api/assessment/marks').query({ classId: Y11, subjectId: 'bio' });
    expect(j.status).toBe(200);
    expect(j.body.data.map(m => m.studentId)).toEqual(['pat']);
    as(RAILA);
    const r = await api.get('/api/assessment/marks').query({ classId: Y11, subjectId: 'bio' });
    expect(r.body.data.map(m => m.studentId).sort()).toEqual(['pat', 'reg']);
  });

  test('deleting a mark follows the same owner', async () => {
    as(ADMIN);
    await saveMarks([mark('pat')]);
    const { id } = await col('assessment_marks').findOne({ schoolId: S, studentId: 'pat' });
    as(RAILA);
    expect((await api.delete(`/api/assessment/marks/${id}`)).status).toBe(403);
    as(JOYCE);
    expect((await api.delete(`/api/assessment/marks/${id}`)).status).toBe(200);
  });
});

describe('report comments', () => {
  test('the session teacher writes the part-timer\'s subject comment; the class teacher cannot', async () => {
    as(RAILA);
    expect((await saveComment('pat')).status).toBe(403);
    expect((await saveComment('reg')).status).toBe(200);
    as(JOYCE);
    expect((await saveComment('pat', 'Works well on Saturdays')).status).toBe(200);
    expect((await saveComment('reg')).status).toBe(403);
  });

  test('the session teacher reads back the comment they wrote; the class teacher still sees it', async () => {
    as(JOYCE);
    await saveComment('pat', 'Works well on Saturdays');
    const list = async () => (await api.get('/api/report-cards/draft-comments').query({ classId: Y11, termNumber: 2, academicYearId: 'yr' })).body.data;
    expect((await list()).find(d => d.studentId === 'pat')?.subjectComments).toEqual({ bio: 'Works well on Saturdays' });
    expect((await list()).find(d => d.studentId === 'reg')).toBeUndefined();
    as(RAILA);
    expect((await list()).find(d => d.studentId === 'pat')?.subjectComments?.bio).toBe('Works well on Saturdays');
  });
});

describe('who owns it, and for how long', () => {

  test('a session that ended earlier this term still counts; one that ended last term does not', async () => {
    await col('part_time_sessions').updateMany({ schoolId: S }, { $set: { endDate: iso(-5) } });
    expect([...(await handover.handovers({ schoolId: S }, S)).keys()]).toEqual(['pat|bio']);
    await col('part_time_sessions').updateMany({ schoolId: S }, { $set: { startDate: iso(-100), endDate: iso(-40) } });
    expect((await handover.handovers({ schoolId: S }, S)).size).toBe(0);
  });

  test('a session removed this term still counts until the term ends', async () => {
    await col('part_time_sessions').updateMany({ schoolId: S }, { $set: { isActive: false, removedAt: new Date().toISOString() } });
    expect((await handover.handovers({ schoolId: S }, S)).size).toBe(1);
    await col('part_time_sessions').updateMany({ schoolId: S }, { $set: { removedAt: new Date(Date.now() - 35 * 86400000).toISOString() } });
    expect((await handover.handovers({ schoolId: S }, S)).size).toBe(0);
  });

  test('nothing is handed over when the school has part-time learners switched off', async () => {
    await col('schools').updateOne({ id: S }, { $set: { admissionConfig: {} } });
    as(RAILA);
    expect((await saveMarks([mark('pat')])).status).toBe(200);
  });

  test('"My part-time learners" lists the session teacher\'s learners with class and subject', async () => {
    as(JOYCE);
    const r = await api.get('/api/assessment/handovers/mine');
    expect(r.body.data).toEqual([expect.objectContaining({ studentId: 'pat', name: 'Pat K', classId: Y11, className: 'Year 11', subjectId: 'bio', subjectName: 'Biology' })]);
    as(RAILA);
    expect((await api.get('/api/assessment/handovers/mine')).body.data).toEqual([]);
    const h = await api.get('/api/assessment/handovers').query({ classId: Y11, subjectId: 'bio' });
    expect(h.body.data).toEqual([{ studentId: 'pat', teacherName: 'Joyce W' }]);
  });

  test('a second teacher cannot take the same learner for the same subject', async () => {
    as(ADMIN);
    const r = await api.post('/api/part-time-sessions').send({ subjectId: 'bio', teacherId: 'tch_raila', studentIds: ['pat'], repeat: 'weekly', day: 'sunday', startDate: iso(1), startTime: '09:00', endTime: '10:00' });
    expect(r.status).toBe(409);
    expect(JSON.stringify(r.body)).toContain('Joyce W');
    const same = await api.post('/api/part-time-sessions').send({ subjectId: 'bio', teacherId: 'tch_joyce', studentIds: ['pat'], repeat: 'weekly', day: 'sunday', startDate: iso(1), startTime: '09:00', endTime: '10:00' });
    expect(same.status).toBe(201);
  });
});

describe('report card names', () => {
  test('the part-timer\'s report names the session teacher; classmates keep the class teacher', async () => {
    await col('teaching_assignments').updateOne({ id: 'ta_bio', schoolId: S }, { $set: { teacherName: 'Raila O' } });
    const { subjectTeacherResolver } = require('../../utils/subject-teacher-names');
    const names = await subjectTeacherResolver({ schoolId: S }, S, Y11);
    expect(names(null, 'pat')).toEqual({ bio: 'Joyce W' });
    expect(names(null, 'reg')).toEqual({ bio: 'Raila O' });
    expect(names(null)).toEqual({ bio: 'Raila O' });
  });
});
