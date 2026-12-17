/* ============================================================
   Moving a stream to its own class (v5.307.0). Real routes, real
   tenantModel, real in-memory MongoDB with transactions.
   The data is shaped like the Kindergarten this was built for
   (fixtures/kg-streams.js).
   ============================================================ */
'use strict';

let mockUser = { userId: 'usr_admin', schoolId: 'sch_kg', role: 'admin', roles: ['admin'] };
let mockGrant = false;
jest.mock('../../middleware/auth', () => ({ authMiddleware: (req, _res, next) => { req.jwtUser = { ...mockUser }; next(); } }));
jest.mock('../../middleware/rbac', () => ({ ...jest.requireActual('../../middleware/rbac'), rbac: () => (_req, _res, next) => next(), hasExplicitSubGrant: jest.fn(async () => mockGrant) }));
jest.mock('../../middleware/plan', () => ({ ...jest.requireActual('../../middleware/plan'), planGate: () => (_req, _res, next) => next() }));
jest.mock('../../middleware/module-gate', () => ({ ...jest.requireActual('../../middleware/module-gate'), moduleGate: () => (_req, _res, next) => next() }));
jest.mock('../../services/audit', () => ({ log: jest.fn(async () => {}) }));

const { MongoMemoryReplSet } = require('mongodb-memory-server');
const mongoose = require('mongoose');
const express = require('express');
const supertest = require('supertest');
const Audit = require('../../services/audit');
const { hashSnapshot } = require('../../utils/report-hash');
const { hasExplicitSubGrant } = require('../../middleware/rbac');
const { build, S, YEAR, KG, C, ST, DUP, T, SUBJECTS, DAYS } = require('../fixtures/kg-streams');

let repl, app;
const db = () => mongoose.connection.db;
const col = (c) => db().collection(c);
const n = (c, f = {}) => col(c).countDocuments(f);
const KEEP_ALL = { choices: { assignments: { ta_whole_sub_2: 'leave' } } };
const call = (path, body = {}) => supertest(app).post(`/api/streams/${path}`).send(body);
const preview = (stream, target, more = KEEP_ALL) => call(`${ST[stream]}/move-to-class/preview`, { targetClassId: target, ...more });
async function move(stream, target = C[stream], more = KEEP_ALL) {
  const p = await preview(stream, target, more);
  expect(p.body.data.blockers).toEqual([]);
  return call(`${ST[stream]}/move-to-class`, { targetClassId: target, ...more, token: p.body.data.token });
}
const codes = (res) => res.body.data.blockers.map(b => b.code);
/* Everything in the database, for "nothing changed" checks. Undo raises _v on purpose. */
async function everything({ v = true } = {}) {
  const out = {};
  for (const { name } of await db().listCollections().toArray()) {
    if (name.startsWith('stream_move')) continue;
    const rows = await col(name).find().sort({ _id: 1 }).toArray();
    if (rows.length) out[name] = rows.map(({ _v, __v, ...r }) => (v ? { _v, ...r } : r));
  }
  return JSON.parse(JSON.stringify(out));
}

beforeAll(async () => {
  repl = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
  await mongoose.connect(repl.getUri(), { dbName: 'kg_move' });
  app = express();
  app.use(express.json({ limit: '2mb' }));
  for (const r of ['streams', 'attendance', 'assessment', 'indicator-marks', 'students', 'timetable-generate']) app.use(`/api/${r}`, require(`../../routes/${r}`));
}, 180000);
afterAll(async () => { await mongoose.disconnect(); if (repl) await repl.stop(); });

beforeEach(async () => {
  jest.clearAllMocks();
  mockUser = { userId: 'usr_admin', schoolId: S, role: 'admin', roles: ['admin'] };
  mockGrant = false;
  for (const { name } of await db().listCollections().toArray()) await col(name).deleteMany({});
  for (const [name, rows] of Object.entries(build())) await col(name).insertMany(rows);
  // Another school with the same ids: must never be read or written.
  await col('students').insertOne({ id: 'ruby_1', schoolId: 'sch_other', classId: KG, streamId: ST.RUBY, status: 'active' });
  await col('attendance').insertOne({ id: 'att_other', schoolId: 'sch_other', studentId: 'ruby_1', classId: KG, streamId: ST.RUBY, date: DAYS[0] });
}, 60000);

describe('the preview', () => {
  test('shows what will move and changes nothing', async () => {
    const before = await everything();
    const { body: { data: p } } = await preview('RUBY', C.RUBY);
    expect(p).toMatchObject({ canMove: true, students: { total: 7 }, from: { name: 'KG' }, target: { name: 'Ruby', isNew: false } });
    const count = (k) => p.sections.find(s => s.key === k)?.count;
    expect(count('attendance')).toBe(7 * 27);
    expect(count('indicator_marks')).toBe(7 * 18);
    expect(count('student_subjects')).toBe(7 * 6);
    expect(p.notices.join(' ')).toMatch(/7 records from earlier academic years stay with KG/);
    expect(JSON.stringify(p)).not.toMatch(/About ruby_1/);
    expect(await everything()).toEqual(before);
  });

  test('a whole-class teacher is never guessed: the head must be decided, Ann of Ruby is suggested', async () => {
    const { body: { data: p } } = await preview('RUBY', C.RUBY, {});
    expect(p.canMove).toBe(false);
    expect(codes({ body: { data: p } })).toEqual(['choose']);
    const by = Object.fromEntries(p.questions.map(q => [q.id, q.answer]));
    expect(by).toEqual({ ta_whole_sub_1: 'move', ta_whole_sub_2: null });
  });
});

describe('the move', () => {
  test('everything of the stream follows it, nothing else is touched', async () => {
    const marks = await col('indicator_marks').find({ schoolId: S, streamId: ST.PEARL }).sort({ id: 1 }).toArray();
    const res = await move('RUBY');
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ classId: C.RUBY, students: 7, after: { streamsLeft: ['PEARL', 'EMERALD'] } });

    expect(await n('students', { schoolId: S, classId: C.RUBY, className: 'Ruby', streamId: ST.RUBY, _v: 2 })).toBe(7);
    expect(await n('attendance', { schoolId: S, classId: C.RUBY, className: 'Ruby', streamId: ST.RUBY })).toBe(7 * 27);
    expect(await n('attendance', { classId: KG, academicYearId: 'yr_last', streamId: ST.RUBY })).toBe(7);
    for (const c of ['indicator_marks', 'report_card_draft_comments', 'weekly_snapshots', 'teaching_assignments']) expect([c, await n(c, { schoolId: S, classId: KG, streamId: ST.RUBY })]).toEqual([c, 0]);
    expect((await col('report_card_draft_comments').findOne({ id: 'rc_ruby_1' })).comments).toEqual({ classTeacher: 'About ruby_1' });
    // Ann had sub_1 for Ruby and again for all of KG: one is enough, and none is left behind in KG.
    expect(await n('teaching_assignments', { teacherId: T.RUBY })).toBe(6);
    expect(await n('teaching_assignments', { classId: KG, streamId: null })).toBe(1);
    expect(await col('streams').findOne({ id: ST.RUBY })).toMatchObject({ classId: C.RUBY, className: 'Ruby', formTeacherId: 'staff_u_ann', room: 'R' });
    expect((await col('rooms').findOne({ id: 'room_RUBY' })).homeFor).toEqual([{ classId: C.RUBY, streamId: ST.RUBY }]);
    expect((await col('teachers').findOne({ id: 'staff_u_ann' })).formClassId).toBe(C.RUBY);
    expect((await col('teachers').findOne({ id: 'staff_u_maria' })).formClassId).toBe(KG);
    expect((await col('bell_schedules').findOne({ id: 'bell' })).classIds).toEqual([KG, C.RUBY]);
    expect((await col('rc_templates').findOne({ id: 'tpl' })).classIds).toEqual([KG, C.RUBY]);
    expect(await n('class_subjects', { classId: C.RUBY, isCompulsoryForClass: true })).toBe(6);
    expect(await n('class_subjects', { classId: KG })).toBe(6);
    expect((await col('indicator_marks').find({ schoolId: S, streamId: ST.PEARL }).sort({ id: 1 }).toArray())).toEqual(marks);
    expect(await n('attendance', { schoolId: 'sch_other', classId: KG, streamId: ST.RUBY })).toBe(1);
    expect(Audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: 'stream.moved_to_class', severity: 'critical' }));
  });

  test('each class gets its own indicators and every mark still has one', async () => {
    const texts = async () => (await col('indicator_marks').aggregate([{ $lookup: { from: 'indicator_definitions', localField: 'indicatorId', foreignField: 'id', as: 'd' } }, { $unwind: '$d' },
      { $project: { _id: 0, id: 1, text: '$d.text', subject: '$d.subjectId', ok: { $eq: ['$classId', '$d.classId'] } } }, { $sort: { id: 1 } }]).toArray());
    const before = await texts();
    await move('RUBY');
    const after = await texts();
    expect(after).toEqual(before);                       // same marks, same indicator wording, same class on both sides
    expect(after.every(x => x.ok)).toBe(true);
    // 0 (Ann's, unused), 2, 3 move; 1 (the head's, unused) and 7 (marks in all three) are copied
    expect(await n('indicator_definitions', { classId: C.RUBY, copiedFromId: { $exists: false } })).toBe(3 * 6);
    expect(await n('indicator_definitions', { classId: C.RUBY, copiedFromId: { $exists: true } })).toBe(2 * 6);
    expect(await n('indicator_definitions', { classId: KG })).toBe(5 * 6);
  });

  test('a child already moved by hand gets their records back, and the empty copy of the stream goes', async () => {
    const res = await move('EMERALD');
    expect(res.status).toBe(200);
    expect(await n('students', { classId: C.EMERALD, streamId: ST.EMERALD })).toBe(18);
    expect(await n('attendance', { studentId: 'emerald_18', classId: C.EMERALD, streamId: ST.EMERALD })).toBe(27);
    expect(await n('streams', { classId: C.EMERALD })).toBe(1);
    expect(await n('streams', { id: DUP.EMERALD })).toBe(0);
    expect(await col('streams').findOne({ id: ST.EMERALD })).toMatchObject({ formTeacherId: 'staff_u_beth', assistantFormTeacherId: 'staff_cat' });
    expect(await col('syllabus_topics').findOne({ id: 'topic_beth' })).toMatchObject({ classId: C.EMERALD });
  });

  test('all three, one after the other: KG is left empty with only earlier years', async () => {
    for (const s of ['RUBY', 'PEARL', 'EMERALD']) expect((await move(s)).status).toBe(200);
    expect(await n('students', { schoolId: S, classId: KG })).toBe(0);
    for (const s of Object.keys(C)) expect(await n('streams', { classId: C[s] })).toBe(1);
    expect(await n('attendance', { schoolId: S, classId: KG, academicYearId: YEAR })).toBe(0);
    expect(await n('attendance', { schoolId: S, academicYearId: YEAR })).toBe(37 * 27);
    expect(await n('indicator_marks', { classId: KG })).toBe(0);
    expect(await n('student_subjects', { classId: KG })).toBe(0);
    expect(await col('admissions').findOne({ id: 'adm_1' })).toMatchObject({ applyingForClass: C.PEARL, applyingForClassName: 'Pearl', applyingForStream: ST.PEARL });
  }, 60000);

  test('into a new class by name; a name already used is refused', async () => {
    expect((await call(`${ST.RUBY}/move-to-class/preview`, { newClassName: ' kg ' })).body.error.message).toMatch(/already exists/);
    const body = { newClassName: 'KG Ruby', ...KEEP_ALL };
    const p = await call(`${ST.RUBY}/move-to-class/preview`, body);
    expect(p.body.data.target).toEqual({ id: null, name: 'KG Ruby', isNew: true });
    const res = await call(`${ST.RUBY}/move-to-class`, { ...body, token: p.body.data.token });
    expect(res.status).toBe(200);
    expect(await col('classes').findOne({ name: 'KG Ruby' })).toMatchObject({ id: res.body.data.classId, schoolId: S, sectionKey: 'kg', status: 'active', order: 1 });
    expect(await n('students', { classId: res.body.data.classId })).toBe(7);
  });

  test('published reports keep what was printed and still verify; locks split with the marks', async () => {
    const snap = (id, studentId, streamId, hash) => { const r = { id, schoolId: S, reportId: id, studentId, studentName: studentId, classId: KG, className: 'KG', streamId, layoutKey: 'kindergarten', termNumber: 1, academicYearId: YEAR, kgSubjects: [], publishedAt: '2026-12-09T10:00:00.000Z' }; return { ...r, sha256Hash: hash || hashSnapshot(r) }; };
    await col('report_card_snapshots').insertMany([snap('r1', 'ruby_1', ST.RUBY), snap('r2', 'pearl_1', ST.PEARL)]);
    await col('mark_submissions').insertMany(SUBJECTS.map(subjectId => ({ id: `ms_${subjectId}`, schoolId: S, classId: KG, subjectId, termNumber: 1, assessmentType: 'kg_indicators:endterm', instance: null, streamId: ST.PEARL, status: 'locked', createdAt: new Date('2026-12-09') })));
    expect((await move('RUBY')).status).toBe(200);
    const r1 = await col('report_card_snapshots').findOne({ id: 'r1' });
    expect(r1).toMatchObject({ classId: C.RUBY, className: 'KG', streamId: ST.RUBY });
    expect(hashSnapshot(r1)).toBe(r1.sha256Hash);
    expect(await col('report_card_snapshots').findOne({ id: 'r2' })).toMatchObject({ classId: KG });
    expect(await n('mark_submissions', { classId: KG, status: 'locked', streamId: ST.PEARL })).toBe(6);
    expect(await n('mark_submissions', { classId: C.RUBY, status: 'locked', streamId: ST.RUBY })).toBe(6);

    await col('report_card_snapshots').insertOne(snap('r3', 'pearl_2', ST.PEARL, 'tampered'));
    expect(codes(await preview('PEARL', C.PEARL))).toContain('report_hash');
  });
});

describe('it refuses rather than guess', () => {
  const add = (c, ...rows) => col(c).insertMany(rows.map((r, i) => ({ id: `x_${c}_${i}`, schoolId: S, ...r })));
  test.each([
    ['clash', () => add('attendance', { studentId: 'emerald_18', classId: C.EMERALD, streamId: DUP.EMERALD, date: DAYS[0], period: null, academicYearId: YEAR })],
    ['astray', () => add('students', { firstName: 'Lost', classId: 'cls_y1', streamId: ST.EMERALD, status: 'active' })],
    ['homework', () => add('assignments', { classId: KG, title: 'Colours', academicYearId: YEAR, createdAt: new Date() })],
    ['exams', () => add('exams', { classId: KG, title: 'Quiz', date: '2026-11-01', status: 'draft' })],
    ['cover', () => add('substitutions', { classId: KG, date: '2099-01-01' })],
    ['timetable_shared', () => add('timetable', { classId: KG, streamId: ST.EMERALD, streamIds: [ST.EMERALD, ST.PEARL], day: 'Monday', period: 1, subjectId: 'sub_1' })],
    ['timetable_whole', () => add('timetable', { classId: KG, day: 'Monday', period: 1, subjectId: 'sub_1' })],
    ['target_streams', () => add('streams', { name: 'B', classId: C.EMERALD, status: 'active' })],
    ['unknown_link', () => add('brand_new_module', { deep: { list: [{ ref: ST.EMERALD }] } })],
    ['choose_teacher', () => col('streams').updateOne({ id: DUP.EMERALD }, { $set: { formTeacherId: 'staff_u_maria' } })],
  ])('%s', async (code, arrange) => {
    await arrange();
    const before = await everything();
    const p = await preview('EMERALD', C.EMERALD);
    expect(codes(p)).toEqual([code]);
    const res = await call(`${ST.EMERALD}/move-to-class`, { targetClassId: C.EMERALD, ...KEEP_ALL, token: p.body.data.token });
    expect(res.status).toBe(409);
    expect(await everything()).toEqual(before);
  });

  test('a class of another section, the same class, or no current year', async () => {
    expect(codes(await preview('RUBY', 'cls_y1'))).toEqual(['section']);
    expect((await preview('RUBY', KG)).status).toBe(400);
    await col('academic_years').deleteMany({});
    expect((await preview('RUBY', C.RUBY)).status).toBe(409);
  });

  test('something changed after the preview', async () => {
    const p = await preview('RUBY', C.RUBY);
    await col('attendance').insertOne({ id: 'late', schoolId: S, studentId: 'ruby_1', classId: KG, streamId: ST.RUBY, date: '2026-12-01', academicYearId: YEAR });
    const before = await everything();
    const res = await call(`${ST.RUBY}/move-to-class`, { targetClassId: C.RUBY, ...KEEP_ALL, token: p.body.data.token });
    expect(res.status).toBe(409);
    expect(res.body.error.message).toMatch(/changed after the preview/);
    expect(await everything()).toEqual(before);
  });

  test('a failure half-way puts everything back', async () => {
    const before = await everything();
    await db().command({ collMod: 'weekly_snapshots', validator: { classId: KG } });      // the database refuses the new class here
    const p = await preview('RUBY', C.RUBY);
    const res = await call(`${ST.RUBY}/move-to-class`, { targetClassId: C.RUBY, ...KEEP_ALL, token: p.body.data.token });
    await db().command({ collMod: 'weekly_snapshots', validator: {} });
    expect(res.status).toBe(500);
    expect(await everything()).toEqual(before);
    expect(await col('stream_moves').findOne({})).toMatchObject({ status: 'failed' });
    expect((await move('RUBY')).status).toBe(200);                                          // and it can be run again
  });
});

describe('undo', () => {
  const undo = async () => call(`moves/${(await col('stream_moves').findOne({ status: 'done' }, { sort: { doneAt: -1 } })).id}/undo`);

  test.each(['RUBY', 'PEARL', 'EMERALD'])('%s goes back exactly as it was', async (s) => {
    const before = await everything({ v: false });
    await move(s);
    const res = await undo();
    expect(res.body).toMatchObject({ success: true, data: { classId: KG } });
    expect(await everything({ v: false })).toEqual(before);
  });

  test('refused once something new is in the class, or a later move is in place', async () => {
    await move('RUBY');
    const first = await col('stream_moves').findOne({ streamId: ST.RUBY });
    await move('PEARL');
    expect((await call(`moves/${first.id}/undo`)).body.error.message).toMatch(/PEARL was moved after/);
    await col('attendance').insertOne({ id: 'new', schoolId: S, studentId: 'pearl_1', classId: C.PEARL, streamId: ST.PEARL, date: '2027-01-11', createdAt: new Date(Date.now() + 1000) });
    const before = await everything();
    expect((await undo()).body.error.message).toMatch(/New records were saved in Pearl/);
    expect(await everything()).toEqual(before);
  });

  test('refused when a moved record was changed since', async () => {
    await move('RUBY');
    await col('students').updateOne({ id: 'ruby_1', schoolId: S }, { $set: { classId: 'cls_y1' } });
    expect((await undo()).status).toBe(409);
  });
});

describe('who may do it', () => {
  test('a teacher needs the tick; Edit Class is not enough', async () => {
    mockUser = { ...mockUser, role: 'teacher', roles: ['teacher'] };
    for (const res of [await preview('RUBY', C.RUBY), await call(`${ST.RUBY}/move-to-class`, { targetClassId: C.RUBY, token: 'x' }), await call('moves/x/undo'), await supertest(app).get('/api/streams/moves')]) expect(res.status).toBe(403);
    expect(hasExplicitSubGrant).toHaveBeenCalledWith(expect.anything(), 'classes', 'move_stream', 'update');
    mockGrant = true;
    expect((await move('RUBY')).status).toBe(200);
    const list = await supertest(app).get(`/api/streams/moves?classId=${KG}`);
    expect(list.body.data).toHaveLength(1);
    expect(list.body.data[0]).not.toHaveProperty('studentIds');
  });
  test('an admin can tick it for someone; Edit Class does not let anyone else pass it on', () => {
    const { ROLE_FLOOR_SUB_KEYS } = require('../../middleware/explicit-sub');
    const { MODULE_REGISTRY } = require('../../config/moduleRegistry');
    expect(ROLE_FLOOR_SUB_KEYS.has('classes__move_stream')).toBe(true);
    expect(MODULE_REGISTRY.find(m => m.key === 'classes').subs.map(s => s.key)).toContain('move_stream');
  });
  test('a stream of another school is not found', async () => {
    mockUser = { ...mockUser, schoolId: 'sch_other' };
    expect((await preview('RUBY', C.RUBY)).status).toBe(404);
  });
});

describe('a screen opened before the move', () => {
  beforeEach(async () => { await move('RUBY'); });
  const post = (path, body) => supertest(app).post(`/api/${path}`).send(body);
  test('cannot save a register or marks into the old class', async () => {
    const before = await everything();
    const answers = [
      await post('attendance/bulk', { classId: KG, streamId: ST.RUBY, date: '2026-12-10', records: [{ studentId: 'ruby_1', status: 'present' }] }),
      await post('attendance', { classId: KG, studentId: 'ruby_1', date: '2026-12-10', status: 'present' }),
      await post('assessment/marks', { studentId: 'ruby_1', classId: KG, subjectId: 'sub_1', termNumber: 1, assessmentType: 'ca', instance: 1, rawScore: 5, maxScore: 10, academicYearId: YEAR }),
      await post('assessment/marks/bulk', { marks: [{ studentId: 'ruby_1', classId: KG, subjectId: 'sub_1', termNumber: 1, assessmentType: 'ca', instance: 1, rawScore: 5, maxScore: 10, academicYearId: YEAR }] }),
      await post('indicator-marks/bulk', { marks: [{ studentId: 'ruby_1', classId: KG, subjectId: 'sub_1', templateId: 'tpl', indicatorId: 'ind_sub_1_7', termNumber: 1, score: 1, academicYearId: YEAR }] }),
      await supertest(app).put('/api/students/pearl_1').send({ classId: KG, streamId: ST.PEARL, firstName: 'Same' }),
      await supertest(app).put('/api/students/ruby_1').send({ classId: KG, streamId: ST.RUBY }),
    ];
    expect(answers.map(a => a.status)).toEqual([409, 409, 409, 409, 409, 200, 409]);
    for (const a of [...answers.slice(0, 5), answers[6]]) expect(a.body.error.message ?? a.body.error).toMatch(/now in (the class )?Ruby/);
    const after = await everything();
    for (const c of ['attendance', 'indicator_marks']) expect(after[c]).toEqual(before[c]);
    expect(await n('assessment_marks', {})).toBe(0);
  });
});
