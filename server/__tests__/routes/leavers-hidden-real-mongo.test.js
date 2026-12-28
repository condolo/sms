/* ============================================================
   Students who have left are shown only through the Students page's status
   filter (v5.320.0). Real routes, real tenantModel, in-memory MongoDB.

   Class c1: Amina (active), Sam (suspended), and four who left. Dan
   (transferred) has marks, absences, incidents, a report and an enrolment.
   ============================================================ */
'use strict';

let mockUser;
const pass = (_req, _res, next) => next();
jest.mock('../../middleware/auth', () => ({ ...jest.requireActual('../../middleware/auth'), authMiddleware: (req, _res, next) => { req.jwtUser = { ...mockUser }; next(); } }));
jest.mock('../../middleware/rbac', () => ({ ...jest.requireActual('../../middleware/rbac'), rbac: () => (_q, _s, n) => n(), hasExplicitSubGrant: jest.fn(async () => true), hasPermission: jest.fn(async () => true), effectivePerms: jest.fn(async () => true) }));
jest.mock('../../middleware/plan', () => ({ ...jest.requireActual('../../middleware/plan'), planGate: () => (_q, _s, n) => n() }));
jest.mock('../../middleware/module-gate', () => ({ ...jest.requireActual('../../middleware/module-gate'), moduleGate: () => (_q, _s, n) => n() }));
jest.mock('../../services/audit', () => ({ log: jest.fn(async () => {}) }));

const { MongoMemoryReplSet } = require('mongodb-memory-server');
const mongoose = require('mongoose');
const express = require('express');
const supertest = require('supertest');

const S = 'sch_t', YEAR = 'yr_now', LAST = 'yr_last';
let mongo, api;
const col = (c) => mongoose.connection.db.collection(c);
const iso = (d) => new Date(Date.now() + d * 86400000).toISOString().slice(0, 10);
const TODAY = iso(0);
const GONE = [['dan', 'transferred'], ['gia', 'graduated'], ['wes', 'withdrawn'], ['ina', 'inactive']];
const get = async (url) => { const r = await api.get(url); if (r.status !== 200) throw new Error(`${url} → ${r.status} ${JSON.stringify(r.body)}`); return r.body; };
const sees = (body) => { const t = JSON.stringify(body); return ['amina', 'sam', 'dan', 'gia', 'wes', 'ina'].filter(n => new RegExp(`"${n}"`, 'i').test(t) || new RegExp(`"${n} t"`, 'i').test(t)); };

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(mongo.getUri(), { dbName: 'leavers' });
  const app = express();
  app.use(express.json());
  for (const [path, file] of [['students', 'students'], ['assignments', 'assignments'], ['student-subjects', 'student-subjects'], ['class-subjects', 'class-subjects'], ['medical', 'medical'], ['library', 'library'], ['attendance', 'attendance'], ['behaviour', 'behaviour'], ['report-cards', 'report-cards'], ['analytics', 'analytics'], ['assessment', 'assessment'], ['messages', 'messages'], ['teacher-portal', 'teacher-portal'], ['import-export', 'import-export']]) {
    const r = require(`../../routes/${file}`);
    app.use(`/api/${path}`, (req, _res, next) => { req.jwtUser = { ...mockUser }; next(); }, r.router || r);
  }
  api = supertest(app);
}, 180000);
afterAll(async () => { await mongoose.disconnect(); if (mongo) await mongo.stop(); });

beforeEach(async () => {
  mockUser = { userId: 'u_admin', schoolId: S, role: 'admin', roles: ['admin'], email: 'a@t.test' };
  for (const { name } of await mongoose.connection.db.listCollections().toArray()) await col(name).deleteMany({});
  await col('schools').insertOne({ id: S, name: 'Test School', plan: 'enterprise' });
  await col('academic_years').insertMany([
    { id: LAST, schoolId: S, name: 'Last', startDate: iso(-500), endDate: iso(-140), terms: [{ id: 'l1', name: 'Term 1', startDate: iso(-500), endDate: iso(-140) }] },
    { id: YEAR, schoolId: S, name: 'Now', isCurrent: true, startDate: iso(-100), endDate: iso(200), terms: [{ id: 't1', name: 'Term 1', startDate: iso(-100), endDate: iso(200) }] },
  ]);
  await col('classes').insertOne({ id: 'c1', schoolId: S, name: 'Grade 8' });
  await col('streams').insertOne({ id: 'st1', schoolId: S, classId: 'c1', name: '8A', formTeacherId: 'tch' });
  await col('teachers').insertOne({ id: 'tch', schoolId: S, userId: 'u_t', email: 't@t.test', firstName: 'Tess', lastName: 'T' });
  await col('subjects').insertOne({ id: 'phy', schoolId: S, name: 'Physics' });
  await col('class_subjects').insertOne({ id: 'l1', schoolId: S, classId: 'c1', subjectId: 'phy', isCompulsoryForClass: false });
  const kids = [['amina', 'active'], ['sam', 'suspended'], ...GONE];
  await col('students').insertMany(kids.map(([id, status]) => ({ id, schoolId: S, firstName: id[0].toUpperCase() + id.slice(1), lastName: 'T', name: `${id} t`, admissionNumber: `A-${id}`, classId: 'c1', streamId: 'st1', status, medical: { hasAsthma: true } })));
  await col('student_subjects').insertMany(kids.map(([id]) => ({ id: `e_${id}`, schoolId: S, studentId: id, subjectId: 'phy', classId: 'c1' })));
  await col('assignments').insertOne({ id: 'as1', schoolId: S, classId: 'c1', title: 'HW', status: 'published' });
  const mk = (id, studentId, rawScore, over) => ({ id, schoolId: S, studentId, classId: 'c1', streamId: 'st1', subjectId: 'phy', termNumber: 1, assessmentType: 'CA', instance: 1, academicYearId: YEAR, rawScore, markState: 'present', isPublished: true, createdAt: new Date(), ...over });
  await col('assessment_marks').insertMany([mk('m1', 'amina', 80), mk('m2', 'dan', 20), mk('m3', 'dan', 20, { academicYearId: LAST }), mk('m4', 'amina', 80, { academicYearId: LAST })]);
  await col('attendance').insertMany(['amina', 'dan'].flatMap(s => [0, 1, 2].map(d => ({ id: `${s}${d}`, schoolId: S, studentId: s, classId: 'c1', streamId: 'st1', date: iso(-d), status: 'absent', subjectId: null }))));
  await col('behaviour_incidents').insertMany(['amina', 'dan'].flatMap(s => [1, 2].map(n => ({ id: `b_${s}${n}`, schoolId: S, studentId: s, studentName: `${s} t`, classId: 'c1', type: 'demerit', points: -2, date: TODAY, title: 'x', createdAt: new Date() }))));
  await col('behaviour_appeals').insertMany(['amina', 'dan'].map(s => ({ id: `ap_${s}`, schoolId: S, studentId: s, studentName: `${s} t`, incidentId: `b_${s}1`, createdAt: new Date() })));
  await col('attendance_conflicts').insertMany(['amina', 'dan'].map(s => ({ id: `cf_${s}`, schoolId: S, studentId: s, studentName: `${s} t`, status: 'open', createdAt: new Date() })));
  await col('medical_visits').insertMany(['amina', 'dan'].map(s => ({ id: `v_${s}`, schoolId: S, studentId: s, studentName: `${s} t`, date: TODAY, complaint: 'x' })));
  await col('report_card_snapshots').insertMany(['amina', 'dan'].flatMap(s => [YEAR, LAST].map(y => ({ id: `r_${s}_${y}`, reportId: `r_${s}_${y}`, schoolId: S, studentId: s, studentName: `${s} t`, classId: 'c1', streamId: 'st1', termNumber: 1, academicYearId: y, status: 'published', subjects: {}, publishedAt: new Date() }))));
  await col('report_card_comments').insertMany([]).catch(() => {});
  await col('users').insertMany([
    { id: 'u_admin', schoolId: S, name: 'Head', role: 'admin' }, { id: 'u_t', schoolId: S, name: 'Tess', role: 'teacher', email: 't@t.test' },
    { id: 'u_amina', schoolId: S, name: 'amina t', role: 'student', studentId: 'amina', isActive: true },
    { id: 'u_dan', schoolId: S, name: 'dan t', role: 'student', studentId: 'dan', isActive: true },
    { id: 'p_dan', schoolId: S, name: 'Parent of Dan', role: 'parent', studentIds: ['dan'], isActive: true },
    { id: 'p_both', schoolId: S, name: 'Parent of both', role: 'parent', studentIds: ['dan', 'amina'], isActive: true },
    { id: 'p_none', schoolId: S, name: 'Parent unlinked', role: 'parent', isActive: true },
  ]);
}, 60000);

describe('lists of people leave out everyone who has left, and keep a suspended student', () => {
  test.each([
    ['students page', '/api/students?limit=50'],
    ['an assignment\'s roster', '/api/assignments/as1/submissions'],
    ['who takes a subject', '/api/student-subjects?subjectId=phy'],
    ['nurse\'s student search', '/api/medical/students'],
    ['medical alerts', '/api/medical/alerts'],
    ['library borrowers', '/api/library/borrowers'],
  ])('%s', async (_n, url) => { expect(sees(await get(url))).toEqual(['amina', 'sam']); });

  test.each([
    ['families to call', `/api/attendance/absentees?date=${TODAY}`],
    ['attendance conflicts', '/api/attendance/conflicts'],
    ['class attendance summary', '/api/attendance/summary?classId=c1'],
    ['incident list', '/api/behaviour/incidents'],
    ['incident list by stream', '/api/behaviour/incidents?streamId=st1'],
    ['points per student', '/api/behaviour/incidents/summary'],
    ['appeals', '/api/behaviour/appeals'],
    ['published reports of a class', '/api/report-cards?classId=c1'],
    ['frequent clinic visitors', '/api/medical/reports'],
  ])('%s', async (_n, url) => { expect(sees(await get(url))).toEqual(['amina']); });

  test('student export: same default as the Students page', async () => {
    const r = await api.get('/api/import-export/export/students');
    expect(r.status).toBe(200);
    expect(r.text).toMatch(/A-amina/); expect(r.text).toMatch(/A-sam/);
    expect(r.text).not.toMatch(/A-(dan|gia|wes|ina)/);
  });
});

describe('they are found by status, and everything they had can be opened', () => {
  test.each(GONE)('Students page: %s under %s, then class', async (id, status) => {
    expect(sees(await get(`/api/students?status=${status}&classId=c1`))).toEqual([id]);
  });
  test('one student\'s own incidents, reports and attendance still open', async () => {
    expect((await get('/api/behaviour/incidents?studentId=dan')).data).toHaveLength(2);
    expect((await get('/api/report-cards?studentId=dan')).data).toHaveLength(2);
    expect((await get('/api/attendance/summary?studentId=dan')).data[0].absent).toBe(3);
  });
  test('a past year still lists them', async () => {
    expect(sees(await get(`/api/report-cards?classId=c1&academicYearId=${LAST}`))).toEqual(['amina', 'dan']);
    expect(sees(await get(`/api/report-cards?classId=c1&academicYearId=${YEAR}`))).toEqual(['amina']);
  });
  test('reading these lists changes nothing', async () => {
    const before = await col('students').find({}).sort({ id: 1 }).toArray();
    await get('/api/students?limit=50'); await get('/api/behaviour/incidents');
    expect(await col('students').find({}).sort({ id: 1 }).toArray()).toEqual(before);
    expect(await col('assessment_marks').countDocuments({ studentId: 'dan' })).toBe(2);
  });
});

describe('figures', () => {
  test('class averages this year are of the students in the class; a past year keeps everyone', async () => {
    const now = (await get(`/api/assessment/analytics?academicYearId=${YEAR}&termNumber=1`)).data;
    expect(now.overall).toMatchObject({ avgPct: 80, count: 1 });
    expect(sees(now.learnersOfConcern)).toEqual([]);
    const then = (await get(`/api/assessment/analytics?academicYearId=${LAST}&termNumber=1`)).data;
    expect(then.overall).toMatchObject({ avgPct: 50, count: 2 });
  });
  test('leadership overview counts them in no class', async () => {
    const d = (await get('/api/analytics/leadership?days=30')).data;
    expect(d.academicHealth[0]).toMatchObject({ avgScore: 80, studentCount: 1 });
    expect(d.attendanceRisk[0].totalStudents).toBe(1);
    expect(d.behaviourHeatmap[0].total).toBe(2);
  });
});

describe('messages and logins', () => {
  const names = async () => (await get('/api/messages/recipients?limit=50')).data.map(p => p.id).sort();
  test('nobody who left, nor a parent whose every child left', async () => {
    expect(await names()).toEqual(['p_both', 'p_none', 'u_amina', 'u_t']);
  });
  test('a teacher can start a message about their own students only', async () => {
    mockUser = { userId: 'u_t', schoolId: S, role: 'teacher', roles: ['teacher'], email: 't@t.test' };
    const t = JSON.stringify(await get('/api/teacher-portal/message-recipients'));
    expect(t).toMatch(/p_both|Parent of both|Parents of Grade 8/); expect(t).not.toMatch(/Parent of Dan|"dan/i);
  });
  test('Status changed on the edit form switches the logins off, and back on', async () => {
    const put = async (status) => { const r = await api.put('/api/students/amina').send({ status }); expect(r.status).toBe(200); };
    const on = async (id) => (await col('users').findOne({ id })).isActive;
    await put('graduated');
    expect([await on('u_amina'), await on('p_both')]).toEqual([false, false]);
    await put('active');
    expect([await on('u_amina'), await on('p_both')]).toEqual([true, true]);
    await put('suspended');
    expect(await on('u_amina')).toBe(true);
  });
});
