/* ============================================================
   A student's marks follow their enrolment (v5.319.0).
   Real routes, real tenantModel, in-memory MongoDB.

   Reported live (Mascit, 2026-12-28): a report card printed Physics for a
   student who does not take Physics. Removing the student had deleted only
   the enrolment; the marks stayed active, and reports never looked at
   enrolment.
   ============================================================ */
'use strict';

let mockUser;
jest.mock('../../middleware/auth', () => ({ authMiddleware: (req, _res, next) => { req.jwtUser = { ...mockUser }; next(); } }));
jest.mock('../../middleware/rbac', () => ({ ...jest.requireActual('../../middleware/rbac'), rbac: () => (_req, _res, next) => next(), hasExplicitSubGrant: jest.fn(async () => false) }));
jest.mock('../../middleware/plan', () => ({ ...jest.requireActual('../../middleware/plan'), planGate: () => (_req, _res, next) => next() }));
jest.mock('../../middleware/module-gate', () => ({ ...jest.requireActual('../../middleware/module-gate'), moduleGate: () => (_req, _res, next) => next() }));
jest.mock('../../services/audit', () => ({ log: jest.fn(async () => {}) }));
jest.mock('../../utils/notify-students', () => ({ ...jest.requireActual('../../utils/notify-students'), notifyGuardiansForStudents: jest.fn(async () => {}) }));

const { MongoMemoryReplSet } = require('mongodb-memory-server');
const mongoose = require('mongoose');
const express = require('express');
const supertest = require('supertest');
const AuditService = require('../../services/audit');

const S = 'sch_t';
const CTX = { schoolId: S };
const YEAR = 'yr_now', LAST = 'yr_last';
const Y13 = new mongoose.Types.ObjectId().toString();   // a class with no `id` field, as at Mascit
let mongo, api;
const col = (c) => mongoose.connection.db.collection(c);
const iso = (d) => new Date(Date.now() + d * 86400000).toISOString().slice(0, 10);
const mark = (id, over) => ({
  id, schoolId: S, studentId: 'adau', classId: Y13, streamId: 'st_a', subjectId: 'phy', termNumber: 1, assessmentType: 'CA', instance: 1,
  academicYearId: YEAR, rawScore: 52, markState: 'present', isPublished: true, isLocked: true, createdBy: 't1', __v: 0,
  createdAt: new Date('2026-10-01T08:00:00Z'), updatedAt: new Date('2026-10-02T08:00:00Z'), _v: 3, ...over,
});
const live = async (q = {}) => (await col('assessment_marks').find({ schoolId: S, ...q }).toArray()).map(m => m.id).sort();
const aside = async (q = {}) => (await col('marks_set_aside').find({ schoolId: S, ...q }).toArray()).map(m => m.id).sort();
const audited = (action) => AuditService.log.mock.calls.map(c => c[0]).filter(e => e.action === action);

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(mongo.getUri(), { dbName: 'enrolment_marks' });
  const app = express();
  app.use(express.json());
  app.use('/api/student-subjects', require('../../routes/student-subjects'));
  app.use('/api/class-subjects', require('../../routes/class-subjects'));
  app.use('/api/report-cards', require('../../routes/report-cards'));
  api = supertest(app);
}, 180000);
afterAll(async () => { await mongoose.disconnect(); if (mongo) await mongo.stop(); });

beforeEach(async () => {
  AuditService.log.mockClear();
  mockUser = { userId: 'u_admin', schoolId: S, role: 'admin', roles: ['admin'] };
  for (const { name } of await mongoose.connection.db.listCollections().toArray()) await col(name).deleteMany({});
  await col('schools').insertOne({ id: S, name: 'Test School' });
  await col('academic_years').insertMany([
    { id: LAST, schoolId: S, name: '2025', startDate: iso(-500), endDate: iso(-140), terms: [{ id: 'l1', name: 'Term 1', startDate: iso(-500), endDate: iso(-400) }] },
    { id: YEAR, schoolId: S, name: '2026', isCurrent: true, startDate: iso(-100), endDate: iso(200), terms: [{ id: 't1', name: 'Term 1', startDate: iso(-100), endDate: iso(10) }, { id: 't2', name: 'Term 2', startDate: iso(11), endDate: iso(90) }, { id: 't3', name: 'Term 3', startDate: iso(91), endDate: iso(200) }] },
  ]);
  await col('classes').insertOne({ _id: new mongoose.Types.ObjectId(Y13), schoolId: S, name: 'Year 13', sectionId: 'sec1' });
  await col('streams').insertOne({ id: 'st_a', schoolId: S, classId: Y13, name: '13A' });
  await col('grade_boundaries').insertOne({ id: 'gb', schoolId: S, isDefault: true, name: 'Std', bands: [{ min: 50, max: 100, grade: 'C' }, { min: 0, max: 49, grade: 'E' }] });
  await col('subjects').insertMany([{ id: 'phy', schoolId: S, name: 'Physics' }, { id: 'mat', schoolId: S, name: 'Maths' }]);
  await col('class_subjects').insertMany([
    { id: 'l_phy', schoolId: S, classId: Y13, subjectId: 'phy', isCompulsoryForClass: false },
    { id: 'l_mat', schoolId: S, classId: Y13, subjectId: 'mat', isCompulsoryForClass: true },
  ]);
  await col('students').insertMany([
    { id: 'adau', schoolId: S, firstName: 'Adau', lastName: 'M', classId: Y13, streamId: 'st_a', status: 'active' },
    { id: 'maw', schoolId: S, firstName: 'Mawien', lastName: 'M', classId: Y13, streamId: 'st_a', status: 'active' },
  ]);
  await col('student_subjects').insertMany([
    { id: 'e_adau', schoolId: S, studentId: 'adau', subjectId: 'phy', classId: Y13, enrolledBy: 'u_x', enrolledAt: new Date('2026-09-01') },
    { id: 'e_maw', schoolId: S, studentId: 'maw', subjectId: 'phy', classId: Y13 },
  ]);
  await col('assessment_marks').insertMany([
    mark('p1'), mark('p2', { instance: 2, isLocked: false }), mark('p_t2', { termNumber: 2, isLocked: false }),
    mark('p_untagged', { academicYearId: null, assessmentType: 'HW' }),
    mark('p_last', { academicYearId: LAST }),
    mark('m1', { subjectId: 'mat', rawScore: 80 }),
    mark('maw1', { studentId: 'maw', rawScore: 70 }),
  ]);
  await col('assessment_marks').insertOne({ ...mark('foreign'), schoolId: 'sch_other' });
}, 60000);

describe('removing a student', () => {
  test('asks first, listing the marks per term, and changes nothing', async () => {
    const res = await api.delete('/api/student-subjects/e_adau');
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({ code: 'HAS_MARKS', markCount: 4, terms: [{ termNumber: 1, marks: 3, locked: 2 }, { termNumber: 2, marks: 1, locked: 0 }] });
    expect(await col('student_subjects').countDocuments({ id: 'e_adau' })).toBe(1);
    expect(await aside()).toEqual([]);
  });

  test('sets this year\'s marks aside and touches nothing else', async () => {
    const res = await api.delete('/api/student-subjects/e_adau?force=true');
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ marksSetAside: 4, marksKept: 0 });
    expect(await aside()).toEqual(['p1', 'p2', 'p_t2', 'p_untagged']);
    expect(await live()).toEqual(['m1', 'maw1', 'p_last']);
    expect(await col('assessment_marks').countDocuments({ schoolId: 'sch_other' })).toBe(1);
    expect(audited('enrolment.removed')[0]).toMatchObject({ actor: { userId: 'u_admin' }, details: { marksSetAside: 4, enrolledBy: 'u_x' } });
  });

  test('enrolling again brings back exactly the same records', async () => {
    const before = await col('assessment_marks').find({ schoolId: S }).sort({ id: 1 }).toArray();
    await api.delete('/api/student-subjects/e_adau?force=true');
    const res = await api.post('/api/student-subjects').send({ studentId: 'adau', subjectId: 'phy' });
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ studentId: 'adau', marksRestored: 4, marksNotRestored: 0 });
    expect(await col('assessment_marks').find({ schoolId: S }).sort({ id: 1 }).toArray()).toEqual(before);
    expect(await aside()).toEqual([]);
    expect(audited('enrolment.added')[0].details).toMatchObject({ marksBroughtBack: 4 });
  });

  test('a mark entered in the meantime wins; the older one stays set aside', async () => {
    await api.delete('/api/student-subjects/e_adau?force=true');
    await col('assessment_marks').insertOne(mark('newer', { rawScore: 90 }));
    const res = await api.post('/api/student-subjects').send({ studentId: 'adau', subjectId: 'phy' });
    expect(res.body.data).toMatchObject({ marksRestored: 3, marksNotRestored: 1 });
    expect(await aside()).toEqual(['p1']);
    expect(await live({ assessmentType: 'CA', instance: 1, termNumber: 1, subjectId: 'phy', studentId: 'adau', academicYearId: YEAR })).toEqual(['newer']);
  });

  test('keepTerms leaves the terms the student really took', async () => {
    const res = await api.delete('/api/student-subjects/e_adau?force=true&keepTerms=1');
    expect(res.body.data).toMatchObject({ marksSetAside: 1, marksKept: 3 });
    expect(await aside()).toEqual(['p_t2']);
    const p1 = await col('assessment_marks').findOne({ id: 'p1' });
    expect(p1.keptWithoutEnrolment.by).toBe('u_admin');
    expect(p1.rawScore).toBe(52);
    expect((await api.delete('/api/student-subjects/e_maw?force=true&keepTerms=9')).status).toBe(400);
  });

  test('a subject compulsory for the class: the marks stay', async () => {
    await col('class_subjects').updateOne({ id: 'l_phy' }, { $set: { isCompulsoryForClass: true } });
    const res = await api.delete('/api/student-subjects/e_adau');
    expect(res.status).toBe(200);
    expect(await aside()).toEqual([]);
  });

  test('if setting marks aside fails, the student stays enrolled with every mark', async () => {
    const sub = require('../../utils/tenant-model').tenantModel('marks_set_aside', CTX)._raw;
    const spy = jest.spyOn(sub, 'bulkWrite').mockRejectedValueOnce(new Error('disk full'));
    const quiet = jest.spyOn(console, 'error').mockImplementation(() => {});
    const res = await api.delete('/api/student-subjects/e_adau?force=true');
    spy.mockRestore(); quiet.mockRestore();
    expect(res.status).toBe(500);
    expect(await col('student_subjects').countDocuments({ id: 'e_adau' })).toBe(1);
    expect(await live({ subjectId: 'phy', studentId: 'adau' })).toEqual(['p1', 'p2', 'p_last', 'p_t2', 'p_untagged']);
  });

  test('Kindergarten indicator marks follow the same rule', async () => {
    await col('indicator_marks').insertOne({ id: 'k1', schoolId: S, studentId: 'adau', classId: Y13, subjectId: 'phy', indicatorId: 'i1', termNumber: 1, cycle: null, academicYearId: YEAR, score: 4 });
    await api.delete('/api/student-subjects/e_adau?force=true');
    expect(await col('indicator_marks').countDocuments({})).toBe(0);
    await api.post('/api/student-subjects/bulk').send({ subjectId: 'phy', classId: Y13 });
    expect((await col('indicator_marks').findOne({ id: 'k1' })).score).toBe(4);
  });

  test('marks brought back are filed under the stream the student is in now', async () => {
    await api.delete('/api/student-subjects/e_adau?force=true');
    await col('students').updateOne({ id: 'adau' }, { $set: { streamId: 'st_b' } });
    await api.post('/api/student-subjects').send({ studentId: 'adau', subjectId: 'phy' });
    expect((await col('assessment_marks').findOne({ id: 'p1' })).streamId).toBe('st_b');
  });
});

describe('report cards follow enrolment', () => {
  const body = { classId: Y13, termNumber: 1 };
  const orphan = () => col('student_subjects').deleteOne({ id: 'e_adau' });   // how the live records were left

  test('nobody mismatched: nothing listed, publishing works', async () => {
    expect((await api.post('/api/report-cards/generate').send(body)).body.data.enrolmentIssues).toEqual([]);
    expect((await api.post('/api/report-cards/publish').send(body)).status).toBe(201);
  });

  test('a mismatch is listed, blocks publishing, and nothing is published or dropped', async () => {
    await orphan();
    const gen = await api.post('/api/report-cards/generate').send(body);
    expect(gen.body.data.enrolmentIssues).toEqual([{ studentId: 'adau', studentName: 'Adau M', studentStatus: 'active', subjectId: 'phy', subjectName: 'Physics', marks: 3 }]);
    const pub = await api.post('/api/report-cards/publish').send(body);
    expect(pub.status).toBe(409);
    expect(pub.body.error).toMatchObject({ code: 'ENROLMENT_MISMATCH', issues: [{ studentId: 'adau', subjectId: 'phy' }] });
    expect(await col('report_card_snapshots').countDocuments({})).toBe(0);
    expect((await col('publish_batches').findOne({})).status).toBe('failed');
    expect(await live({ subjectId: 'phy', studentId: 'adau' })).toHaveLength(5);
  });

  test('someone who cannot publish is not shown the list', async () => {
    await orphan();
    mockUser = { userId: 'u_t', schoolId: S, role: 'teacher', roles: ['teacher'] };
    expect((await api.post('/api/report-cards/generate').send(body)).body.data.enrolmentIssues).toEqual([]);
  });

  test('set aside: only that term goes, then the report prints without the subject', async () => {
    await orphan();
    const s = await api.post('/api/student-subjects/settle').send({ ...body, studentId: 'adau', subjectId: 'phy', action: 'set_aside' });
    expect(s.status).toBe(200);
    expect(await aside()).toEqual(['p1', 'p2', 'p_untagged']);
    expect(audited('enrolment.marks_set_aside')).toHaveLength(1);
    expect((await api.post('/api/report-cards/publish').send(body)).status).toBe(201);
    const snap = await col('report_card_snapshots').findOne({ studentId: 'adau' });
    expect(JSON.stringify(snap.subjects)).toContain('mat');
    expect(JSON.stringify(snap.subjects)).not.toContain('phy');
  });

  test('keep: the report prints it; enrol: the student is back on the list', async () => {
    await orphan();
    expect((await api.post('/api/student-subjects/settle').send({ ...body, studentId: 'adau', subjectId: 'phy', action: 'keep' })).status).toBe(200);
    expect((await api.post('/api/report-cards/publish').send(body)).status).toBe(201);
    expect(JSON.stringify((await col('report_card_snapshots').findOne({ studentId: 'adau' })).subjects)).toContain('phy');
    expect((await api.post('/api/student-subjects/settle').send({ ...body, studentId: 'adau', subjectId: 'phy', action: 'enrol' })).status).toBe(200);
    expect(await col('student_subjects').countDocuments({ studentId: 'adau', subjectId: 'phy' })).toBe(1);
    expect((await api.post('/api/student-subjects/settle').send({ ...body, studentId: 'adau', subjectId: 'phy', action: 'set_aside' })).status).toBe(409);
  });

  test('last year is not judged by who is enrolled today', async () => {
    await orphan();
    const gen = await api.post('/api/report-cards/generate').send({ ...body, academicYearId: LAST });
    expect(gen.body.data.enrolmentIssues).toEqual([]);
  });
});

describe('students who have left get no new report', () => {
  const body = { classId: Y13, termNumber: 1 };
  const status = (s) => col('students').updateOne({ id: 'adau' }, { $set: { status: s } });
  const ids = (res) => res.body.data.students.map(s => s.studentId).sort();

  test.each(['transferred', 'withdrawn', 'graduated', 'inactive'])('%s: left out of the preview, the ranking and publishing, and named on screen', async (s) => {
    await col('student_subjects').deleteOne({ id: 'e_adau' });   // not asked to settle someone who gets no report
    await status(s);
    const before = await live({ studentId: 'adau' });
    const gen = await api.post('/api/report-cards/generate').send(body);
    expect(ids(gen)).toEqual(['maw']);
    expect(gen.body.data.students[0].rankings.class).toMatchObject({ outOf: 1 });
    expect(gen.body.data.leftOut).toEqual([{ studentId: 'adau', studentName: 'Adau M', status: s }]);
    expect(gen.body.data.enrolmentIssues).toEqual([]);
    expect((await api.post('/api/report-cards/publish').send(body)).status).toBe(201);
    expect((await col('report_card_snapshots').find({}).toArray()).map(x => x.studentId)).toEqual(['maw']);
    expect(await live({ studentId: 'adau' })).toEqual(before);
  });

  test('a report published before they left stays as it was', async () => {
    await api.post('/api/report-cards/publish').send(body);
    const old = await col('report_card_snapshots').findOne({ studentId: 'adau' });
    await status('transferred');
    expect((await api.post('/api/report-cards/publish').send(body)).status).toBe(201);
    expect(await col('report_card_snapshots').find({ studentId: 'adau' }).toArray()).toEqual([old]);
  });

  test('suspended and active students still get one', async () => {
    await status('suspended');
    const gen = await api.post('/api/report-cards/generate').send(body);
    expect(ids(gen)).toEqual(['adau', 'maw']);
    expect(gen.body.data.leftOut).toEqual([]);
  });

  test('a past year is not judged by today\'s status', async () => {
    await col('assessment_marks').insertOne(mark('m_last', { studentId: 'maw', subjectId: 'mat', academicYearId: LAST }));
    await col('students').updateMany({}, { $set: { status: 'graduated' } });
    const gen = await api.post('/api/report-cards/generate').send({ ...body, academicYearId: LAST });
    expect(ids(gen)).toContain('maw');
    expect(gen.body.data.leftOut).toEqual([]);
  });

  test('everyone has left: publishing says so', async () => {
    await col('students').updateMany({}, { $set: { status: 'graduated' } });
    const pub = await api.post('/api/report-cards/publish').send(body);
    expect(pub.status).toBe(400);
    expect(JSON.stringify(pub.body)).toContain('has left the school');
  });

  test('a teacher who cannot publish is not shown who left', async () => {
    await status('transferred');
    mockUser = { userId: 'u_t', schoolId: S, role: 'teacher', roles: ['teacher'] };
    expect((await api.post('/api/report-cards/generate').send(body)).body.data.leftOut).toEqual([]);
  });
});

describe('changing a subject between compulsory and optional', () => {
  test('to optional: students with marks are enrolled, others are not; saving it again enrols nobody', async () => {
    await col('student_subjects').deleteMany({});
    await col('class_subjects').updateOne({ id: 'l_phy' }, { $set: { isCompulsoryForClass: true } });
    await col('students').insertOne({ id: 'new', schoolId: S, firstName: 'N', lastName: 'W', classId: Y13, status: 'active' });
    const res = await api.put('/api/class-subjects/l_phy').send({ isCompulsoryForClass: false });
    expect(res.body.data.enrolledWithMarks).toBe(2);
    expect((await col('student_subjects').distinct('studentId')).sort()).toEqual(['adau', 'maw']);
    await col('student_subjects').deleteOne({ studentId: 'adau' });
    await api.put('/api/class-subjects/l_phy').send({ isCompulsoryForClass: false });
    expect(await col('student_subjects').distinct('studentId')).toEqual(['maw']);
  });

  test('to compulsory: marks set aside earlier come back', async () => {
    await api.delete('/api/student-subjects/e_adau?force=true');
    const res = await api.put('/api/class-subjects/l_phy').send({ isCompulsoryForClass: true });
    expect(res.body.data.marksRestored).toBe(4);
    expect(await aside()).toEqual([]);
  });
});

test('assignment and Classroom marks: only for students who take the subject', async () => {
  const { takesSubject } = require('../../utils/subject-enrolment');
  const ask = (subjectId, id) => takesSubject(CTX, { schoolId: S, classId: Y13, subjectId, student: { id } });
  await col('student_subjects').deleteOne({ id: 'e_adau' });
  expect(await ask('phy', 'adau')).toBe(false);
  expect(await ask('phy', 'maw')).toBe(true);
  expect(await ask('mat', 'adau')).toBe(true);
  const { planClassroomMark } = require('../../utils/classroom-mark-plan');
  const plan = (t) => planClassroomMark({ assignedGrade: 5, maxScore: 10, schedule: {}, courseLink: { classId: Y13, subjectId: 'phy' }, studentRec: { classId: Y13 }, locks: {}, takesSubject: t });
  expect(plan(false)).toEqual({ action: 'skip', reason: 'not_enrolled_in_subject' });
  expect(plan(true)).toMatchObject({ action: 'upsert', rawScore: 50 });
});
