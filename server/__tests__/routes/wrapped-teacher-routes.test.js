/* ============================================================
   GET /api/wrapped/teacher/me and /api/wrapped/class/:classId —
   who may see whose deck.

   A teacher deck is the caller's OWN, always: there is no route that
   names another teacher, and /me never reads a teacherId from the
   query. A class summary is aggregate-only and limited to the class's
   form/subject teachers and management. Cohorts under 5 are
   suppressed. All DB calls are faked; no MongoDB.
   ============================================================ */
'use strict';

let mockJwtUser;
let mockFake;

jest.mock('../../middleware/auth', () => ({
  authMiddleware: (req, _res, next) => { req.jwtUser = mockJwtUser; next(); },
}));
jest.mock('../../middleware/plan', () => ({ planGate: () => (_req, _res, next) => next() }));
jest.mock('../../middleware/module-gate', () => ({ moduleGate: () => (_req, _res, next) => next() }));
jest.mock('../../utils/model', () => ({ _model: (c) => mockFake.model(c) }));
jest.mock('../../utils/tenant-model', () => ({
  tenantContext: (req) => ({ schoolId: req.jwtUser.schoolId }),
  tenantModel: (c) => {
    if (!mockJwtUser?.schoolId) throw new Error('[tenantModel] no tenant context');
    return mockFake.model(c);
  },
}));

const express   = require('express');
const supertest = require('supertest');
const { createFakeDb } = require('../fixtures/fake-tenant-db');

const SCHOOL = 'school_w1';
const AMANI = 'usr_amani', AMANI_STAFF = 'tch_amani';
const BEN = 'usr_ben';
const PARENT = 'usr_parent';

function seed() {
  const studentsA = ['stu_a1','stu_a2','stu_a3','stu_a4','stu_a5','stu_a6'];
  return {
    users: [
      { id: AMANI, schoolId: SCHOOL, email: 'amani@school.test', role: 'teacher' },
      { id: BEN, schoolId: SCHOOL, email: 'ben@school.test', role: 'teacher' },
      { id: PARENT, schoolId: SCHOOL, email: 'parent@school.test', role: 'parent' },
      { id: 'usr_admin', schoolId: SCHOOL, email: 'admin@school.test', role: 'admin' },
    ],
    teachers: [
      { id: AMANI_STAFF, schoolId: SCHOOL, userId: AMANI, email: 'amani@school.test', firstName: 'Amani' },
      { id: 'tch_ben', schoolId: SCHOOL, userId: BEN, email: 'ben@school.test', firstName: 'Ben' },
    ],
    classes: [
      { id: 'cls_a', schoolId: SCHOOL, name: 'Form 1A' },
      { id: 'cls_b', schoolId: SCHOOL, name: 'Form 1B' },
      { id: 'cls_small', schoolId: SCHOOL, name: 'Form 2S' },
    ],
    streams: [
      { id: 'st_a1', schoolId: SCHOOL, classId: 'cls_a', name: '1A', formTeacherId: AMANI_STAFF },
      { id: 'st_b1', schoolId: SCHOOL, classId: 'cls_b', name: '1B', formTeacherId: 'tch_ben' },
    ],
    teaching_assignments: [
      { id: 'ta_1', schoolId: SCHOOL, teacherId: AMANI, classId: 'cls_a', subjectId: 'sub_math' },
      { id: 'ta_3', schoolId: SCHOOL, teacherId: AMANI, classId: 'cls_b', subjectId: 'sub_math' },
      { id: 'ta_4', schoolId: SCHOOL, teacherId: BEN, classId: 'cls_b', subjectId: 'sub_bio' },
    ],
    academic_years: [
      { id: 'ay_2026', schoolId: SCHOOL, name: '2026', startDate: '2026-01-05', endDate: '2026-12-18', terms: [
        { id: 'term_2026_1', name: 'Term 1', startDate: '2026-01-05', endDate: '2026-04-04' },
        { id: 'term_2026_2', name: 'Term 2', startDate: '2026-04-20', endDate: '2026-07-24' },
        { id: 'term_2026_3', name: 'Term 3', startDate: '2026-09-07', endDate: '2026-12-18' },
      ] },
    ],
    students: [
      ...studentsA.map(id => ({ id, schoolId: SCHOOL, classId: 'cls_a', status: 'active', houseId: 'house_z' })),
      ...['stu_b1','stu_b2','stu_b3','stu_b4','stu_b5','stu_b6'].map(id => ({ id, schoolId: SCHOOL, classId: 'cls_b', status: 'active', houseId: 'house_l' })),
      ...['stu_s1','stu_s2','stu_s3','stu_s4'].map(id => ({ id, schoolId: SCHOOL, classId: 'cls_small', status: 'active', houseId: 'house_z' })),
    ],
    attendance: [
      ...studentsA.map(s => ({ id: `att_${s}`, schoolId: SCHOOL, classId: 'cls_a', studentId: s, date: '2026-09-14', period: 'morning', status: 'present', markedBy: AMANI })),
    ],
    assessment_marks: [
      ...studentsA.flatMap(s => [1, 3].map(t => ({
        id: `mk_a_${s}_${t}`, schoolId: SCHOOL, classId: 'cls_a', studentId: s, subjectId: 'sub_math',
        assessmentType: 'EXAM', instance: 1, rawScore: t === 1 ? 60 : 75,
        termNumber: t, academicYearId: 'ay_2026', isPublished: true, createdBy: AMANI,
      }))),
      ...['stu_b1','stu_b2','stu_b3','stu_b4','stu_b5','stu_b6'].flatMap(s => [1, 3].map(t => ({
        id: `mk_b_${s}_${t}`, schoolId: SCHOOL, classId: 'cls_b', studentId: s, subjectId: 'sub_math',
        assessmentType: 'EXAM', instance: 1, rawScore: t === 1 ? 50 : 48,
        termNumber: t, academicYearId: 'ay_2026', isPublished: true, createdBy: BEN,
      }))),
    ],
    behaviour_incidents: [
      { id: 'inc_1', schoolId: SCHOOL, studentId: 'stu_a1', classId: 'cls_a', type: 'merit', points: 2, date: '2026-09-20', reportedBy: AMANI },
      { id: 'inc_2', schoolId: SCHOOL, studentId: 'stu_a2', classId: 'cls_a', type: 'merit', points: 2, date: '2026-09-21', reportedBy: AMANI },
    ],
    messages: [
      { id: 'msg_p1', schoolId: SCHOOL, senderId: PARENT, senderRole: 'parent', recipients: [AMANI], createdAt: '2026-09-15T08:00:00.000Z' },
      { id: 'msg_t1', schoolId: SCHOOL, senderId: AMANI, senderRole: 'teacher', recipients: [PARENT], threadId: 'msg_p1', createdAt: '2026-09-15T09:00:00.000Z' },
    ],
    schools: [
      { id: SCHOOL, schoolId: SCHOOL, name: 'Wrapped Test School', houses: [{ id: 'house_z', name: 'Zebra' }, { id: 'house_l', name: 'Lion' }] },
    ],
  };
}

const router = require('../../routes/wrapped-teacher');
function app() {
  const a = express();
  a.use(express.json());
  a.use('/api/wrapped', router);
  return a;
}

beforeEach(() => { mockFake = createFakeDb(seed()); });

const teacher = (role = 'teacher', roles = ['teacher']) => ({ userId: AMANI, schoolId: SCHOOL, role, roles });
const cards = res => res.body.data?.cards ?? [];

describe('GET /api/wrapped/teacher/me — the caller’s own private deck', () => {
  test('a teacher gets their own deck', async () => {
    mockJwtUser = teacher();
    const res = await supertest(app()).get('/api/wrapped/teacher/me');
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    const deck = res.body.data;
    expect(deck.audience).toBe('teacher');
    expect(deck.subjectId).toBe(AMANI);
    expect(deck.cover.private).toBe(true);
    expect(deck.cover.title).toBe('Your teaching year');
    expect(deck.period.termName).toBe('Term 3');           // live-resolved current term
    const keys = deck.cards.map(c => c.key);
    expect(keys).toContain('classes_taught');
    expect(keys).toContain('registers_taken');
    expect(cards(res).find(c => c.key === 'classes_taught').value).toBe(2);
  });

  test('the deck holds only this teacher’s records — not another teacher’s', async () => {
    mockJwtUser = teacher();
    const res = await supertest(app()).get('/api/wrapped/teacher/me');
    const json = JSON.stringify(res.body.data);
    expect(json).not.toContain('cls_b');                    // Ben-only class never appears
    expect(json).not.toContain(BEN);
    expect(json).not.toContain('tch_ben');
    // Ben's own deck shows HIS class instead
    mockJwtUser = { userId: BEN, schoolId: SCHOOL, role: 'teacher', roles: ['teacher'] };
    const ben = await supertest(app()).get('/api/wrapped/teacher/me');
    expect(ben.body.data.cards.find(c => c.key === 'classes_taught').value).toBe(1);
    expect(ben.body.data.cards.find(c => c.key === 'classes_taught').subtitle).toContain('Form 1B');
  });

  test('there is no route that fetches another teacher’s deck', async () => {
    mockJwtUser = teacher();
    const res = await supertest(app()).get(`/api/wrapped/teacher/${BEN}`);
    expect(res.status).toBe(404);
    const me = await supertest(app()).get(`/api/wrapped/teacher/me?teacherId=${BEN}`);
    expect(me.status).toBe(200);
    expect(me.body.data.subjectId).toBe(AMANI);            // query cannot redirect identity
  });

  test('portal accounts are refused', async () => {
    mockJwtUser = { userId: PARENT, schoolId: SCHOOL, role: 'parent', roles: ['parent'] };
    const res = await supertest(app()).get('/api/wrapped/teacher/me');
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('FORBIDDEN');
  });

  test('a school that switched teacher recaps off gets 403', async () => {
    mockFake.data.schools[0].wrappedTeachers = false;
    mockJwtUser = teacher();
    const res = await supertest(app()).get('/api/wrapped/teacher/me');
    expect(res.status).toBe(403);
    expect(res.body.error.message).toMatch(/switched off/i);
  });
});

describe('GET /api/wrapped/class/:classId — aggregate-only', () => {
  test('the class’s form teacher may open it', async () => {
    mockJwtUser = teacher();
    const res = await supertest(app()).get('/api/wrapped/class/cls_a');
    expect(res.status).toBe(200);
    const deck = res.body.data;
    expect(deck.audience).toBe('class');
    expect(deck.suppressed).toBe(false);
    expect(deck.cards.map(c => c.key)).toEqual(expect.arrayContaining(['attendance_marked', 'average_improvement', 'merits_total', 'house_points']));
  });

  test('a subject teacher of the class may open it (no form-teacher link)', async () => {
    mockJwtUser = teacher();
    const res = await supertest(app()).get('/api/wrapped/class/cls_b');   // Amani teaches sub_math there
    expect(res.status).toBe(200);
    expect(res.body.data.suppressed).toBe(false);
    expect(res.body.data.cards.map(c => c.key)).toContain('average_improvement');
  });

  test('management may open any class, aggregate only', async () => {
    mockJwtUser = { userId: 'usr_admin', schoolId: SCHOOL, role: 'admin', roles: ['admin'] };
    const res = await supertest(app()).get('/api/wrapped/class/cls_a');
    expect(res.status).toBe(200);
    const deck = res.body.data;
    const json = JSON.stringify(deck);
    expect(json).not.toMatch(/stu_/);                       // no per-student rows/ids
    expect(json).not.toMatch(/firstName|lastName|admissionNumber/);
    expect(deck).not.toHaveProperty('students');
    expect(deck).not.toHaveProperty('cohort');
    expect(deck.cover.aggregateOnly).toBe(true);
  });

  test('an unrelated teacher is denied — and told nothing about the class', async () => {
    mockJwtUser = { userId: BEN, schoolId: SCHOOL, role: 'teacher', roles: ['teacher'] };
    const res = await supertest(app()).get('/api/wrapped/class/cls_a');   // Ben teaches cls_b only
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('FORBIDDEN');
    const json = JSON.stringify(res.body);
    expect(json).not.toContain('cls_a');
    expect(json).not.toContain('Form 1A');
  });

  test('a parent may never open a class summary', async () => {
    mockJwtUser = { userId: PARENT, schoolId: SCHOOL, role: 'parent', roles: ['parent'] };
    const res = await supertest(app()).get('/api/wrapped/class/cls_a');
    expect(res.status).toBe(403);
  });

  test('a cohort under 5 is suppressed with no size disclosure', async () => {
    mockJwtUser = { userId: 'usr_admin', schoolId: SCHOOL, role: 'admin', roles: ['admin'] };
    const res = await supertest(app()).get('/api/wrapped/class/cls_small');
    expect(res.status).toBe(200);
    expect(res.body.data.suppressed).toBe(true);
    expect(res.body.data.cards).toEqual([]);
    expect(JSON.stringify(res.body.data)).not.toMatch(/\b[1-9]\d*\b/);
  });
});
