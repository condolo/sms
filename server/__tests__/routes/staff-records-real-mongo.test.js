/* ============================================================
   Records by role (v5.359.0). Each figure is compared with the answer of its own screen's
   real route, in an in-memory MongoDB. Older rows hold other forms of a person's id, so
   ann's rows use her staff id, her login id and her login's _id.
   ============================================================ */
'use strict';
let mockUser;
jest.mock('../../middleware/auth', () => ({ ...jest.requireActual('../../middleware/auth'), authMiddleware: (req, _res, next) => { req.jwtUser = { ...mockUser }; next(); } }));
jest.mock('../../middleware/plan', () => ({ ...jest.requireActual('../../middleware/plan'), planGate: () => (_q, _s, n) => n() }));
const mockLog = jest.fn(async () => {});
jest.mock('../../services/audit', () => ({ log: (...a) => mockLog(...a) }));

const { MongoMemoryReplSet } = require('mongodb-memory-server');
const mongoose = require('mongoose');
const express = require('express');
const supertest = require('supertest');
const { invalidatePermCache } = require('../../middleware/rbac');
const { invalidateModuleConfigCache } = require('../../middleware/module-gate');
const { KEYS, SOURCES } = require('../../utils/staff-records');

const S = 'sch_a', B = 'sch_b', G = '/api/staff-growth';
const OID = new mongoose.Types.ObjectId();
const DAY = n => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
const AT = (day, h = 9) => new Date(`${day}T0${h}:00:00+03:00`);
let mongo, api;
const col = c => mongoose.connection.db.collection(c);
const put = (c, rows, schoolId = S) => col(c).insertMany(rows.map(r => ({ schoolId, ...r })));
const as = (id, role = 'teacher', schoolId = S) => { mockUser = { userId: `u_${id}`, schoolId, role, roles: [role] }; };
const data = async p => { const r = await p; if (r.status !== 200) throw new Error(`${r.status} ${JSON.stringify(r.body)}`); return r.body.data; };
const mine = (q = '') => data(api.get(`${G}/people/t_ann/records${q}`));
const lines = (r, key) => r.records.find(x => x.key === key)?.lines;
const NOW = 'y1:1', PAST = 'y1:0';

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(mongo.getUri(), { dbName: 'staff_records' });
  const app = express().use(express.json({ limit: '2mb' }));
  for (const [at, file] of [[G, 'staff-growth'], ['/api/staff-performance', 'staff-performance'], ['/api/lessons', 'lessons'], ['/api/timetable', 'timetable'], ['/api/assessment', 'assessment'], ['/api/transport', 'transport']]) app.use(at, require(`../../routes/${file}`));
  api = supertest(app);
}, 180000);
afterAll(async () => { await mongoose.disconnect(); if (mongo) await mongo.stop(); });

const starts = Object.fromEntries(KEYS.filter(k => SOURCES[k].dated).map(k => [k, DAY(-200)]));
beforeEach(async () => {
  for (const { name } of await mongoose.connection.db.listCollections().toArray()) await col(name).deleteMany({});
  mockLog.mockClear();
  await col('schools').insertMany([S, B].map(id => ({ id, name: id, academicYear: '2026-2027', staffPerformance: { enabled: true, records: starts }, timetableStatus: { published: true, publishedVersionId: 'v1' } })));
  const year = { id: 'y1', name: '2026-2027', isCurrent: true, startDate: DAY(-120), endDate: DAY(200), terms: [{ name: 'Term 1', startDate: DAY(-120), endDate: DAY(-40) }, { name: 'Term 2', startDate: DAY(-30), endDate: DAY(60) }, { name: 'Term 3', startDate: DAY(80), endDate: DAY(200) }] };
  for (const s of [S, B]) {
    await put('academic_years', [year], s);
    await put('perf_frameworks', [{ id: 'f1', key: 'k1', version: 1, status: 'published', name: 'All', staffTypes: ['teacher', 'driver'], responsibilities: [], records: KEYS, areas: [] }], s);
    await put('teachers', [{ id: 't_ann', userId: 'u_ann', firstName: 'ann', lastName: 'X', status: 'active', staffType: 'teacher', lineManagerId: 't_boss', qualifications: 'BEd Physics' }, { id: 't_boss', userId: 'u_boss', firstName: 'boss', lastName: 'X', status: 'active', staffType: 'principal' }, { id: 't_dan', firstName: 'dan', lastName: 'X', status: 'active', staffType: 'driver', lineManagerId: 't_boss' }, { id: 't_gone', firstName: 'gone', lastName: 'X', status: 'inactive' }], s);
  }
  await put('users', [{ id: 'u_ann', _id: OID, name: 'ann', email: 'ann@a.test', role: 'teacher', isActive: true }, { id: 'u_boss', name: 'boss', email: 'boss@a.test', role: 'teacher', isActive: true }, { id: 'u_root', name: 'root', email: 'r@a.test', role: 'superadmin', isActive: true }]);
  await put('users', [{ id: 'u_ann', name: 'ann', email: 'ann@a.test', role: 'teacher', isActive: true }], B);
  await put('role_permissions', [{ roleKey: 'teacher', permissions: { teachers: ['read'], grades: ['read', 'create'], assessment: ['read'], lessons: ['read'] } }]);
  await put('classes', [{ id: 'c1', name: 'Year 8' }]); await put('subjects', [{ id: 's1', name: 'Physics' }]);
  await put('streams', [{ id: 'a', classId: 'c1', name: 'A', formTeacherId: String(OID) }, { id: 'b', classId: 'c1', name: 'B' }]);
  [S, B].forEach(s => { invalidatePermCache(s); invalidateModuleConfigCache(s); });
});
const teach = (streamId = null) => put('teaching_assignments', [{ id: 'ta1', teacherId: 'u_ann', classId: 'c1', className: 'Year 8', subjectId: 's1', subjectName: 'Physics', streamId, streamName: streamId && 'A' }]);

describe('each figure equals its own screen', () => {
  test('topics covered equals Lesson Plan → Overview', async () => {
    await teach();
    await put('syllabus_topics', [{ id: 'p1', subjectId: 's1', classId: 'c1', academicYear: '2026-2027', title: 'Forces', subtopics: [{ id: 'x' }, { id: 'y' }] }, { id: 'p2', subjectId: 's1', classId: 'c1', academicYear: '2026-2027', title: 'Waves', subtopics: [] }]);
    await put('lesson_coverage', [{ id: 'l1', classId: 'c1', subjectId: 's1', academicYear: '2026-2027', topicId: 'p1', subtopicId: 'x', coveredAt: AT(DAY(-60)) }, { id: 'l2', classId: 'c1', subjectId: 's1', academicYear: '2026-2027', topicId: 'p2', coveredAt: AT(DAY(-5)) }]);
    as('root', 'superadmin');
    const screen = (await api.get('/api/lessons/coverage-report?format=csv')).text;
    expect(screen.replace(/"/g, '')).toContain('2,3,67');
    as('ann');
    expect(lines(await mine(), 'topics')).toEqual(['Year 8, Physics: 2 of 3 (67%)']);
    expect(lines(await mine(`?period=${PAST}`), 'topics')).toEqual(['Year 8, Physics: 1 of 3 (33%)']); // as it stood when the term ended
  });

  test('teaching load equals Timetable → Workload, counting shared lessons and co-teaching once', async () => {
    const L = (id, day, period, x = {}) => ({ id, type: 'lesson', isActive: true, day, period, startTime: `0${period}:00`, endTime: `0${period}:50`, classId: 'c1', subjectId: 's1', teacherId: 'u_ann', ...x });
    const rows = [L('1', 'monday', 8), L('2', 'monday', 9, { sharedLessonId: 'sh' }), L('3', 'monday', 9, { sharedLessonId: 'sh', classId: 'c2' }), L('4', 'friday', 8, { teacherId: 'u_boss', coTeacherIds: ['u_ann'] }), L('5', 'friday', 9, { teacherId: 'u_boss' })];
    await put('timetable', rows); await put('timetable_published', rows.map(r => ({ ...r, versionId: 'v1' })));
    await put('timetable_published', [{ ...L('9', 'tuesday', 8), versionId: 'older' }]);
    as('root', 'superadmin'); const load = (await data(api.get('/api/timetable/workload'))).find(w => w.teacherId === 'u_ann');
    as('ann'); expect(lines(await mine(), 'workload')).toEqual([`${load.total} lessons a week`]);
    expect(load.total).toBe(3);
  });

  test('marks: the same sheets as the teacher’s own reminders; an empty one is not called late', async () => {
    await teach(); await put('students', [1, 2].map(n => ({ id: `st${n}`, classId: 'c1', streamId: 'a', status: 'active' })));
    const sch = (id, instance, to) => ({ id, termNumber: 2, assessmentType: 'CA', instance, academicYearId: 'y1', dateFrom: DAY(-25), dateTo: to, label: id });
    await put('assessment_schedule', [sch('one', 1, DAY(-20)), sch('two', 2, DAY(-15)), sch('three', 3, DAY(-10)), sch('open', 4, DAY(5))]);
    const m = (n, instance, day) => ({ id: `m${n}${instance}`, studentId: `st${n}`, classId: 'c1', subjectId: 's1', termNumber: 2, assessmentType: 'CA', instance, academicYearId: 'y1', createdAt: AT(day) });
    await put('assessment_marks', [m(1, 1, DAY(-20)), m(2, 1, DAY(-12)), m(1, 2, DAY(-14))]);
    as('ann');
    const closed = (await data(api.get('/api/assessment/reminders?academicYearId=y1'))).filter(r => r.dateTo < DAY(0));
    expect(closed.filter(r => r.marksEntered > 0)).toHaveLength(2); expect(closed.filter(r => !r.marksEntered)).toHaveLength(1);
    expect(lines(await mine(), 'marks')).toEqual(['1 mark sheet started by the closing date', '1 mark sheet started after it', '1 mark sheet with no marks, which may not have been needed']);
  });
  test('marks of another stream are never this teacher’s, including older marks that name no stream', async () => {
    await teach('a'); await put('students', [{ id: 'st1', classId: 'c1', streamId: 'b', status: 'active' }]);
    await put('assessment_schedule', [{ id: 'one', termNumber: 2, assessmentType: 'CA', instance: 1, academicYearId: 'y1', dateFrom: DAY(-25), dateTo: DAY(-20) }]);
    await put('assessment_marks', [{ id: 'm1', studentId: 'st1', classId: 'c1', subjectId: 's1', termNumber: 2, assessmentType: 'CA', instance: 1, academicYearId: null, createdAt: AT(DAY(-22)) }]);
    as('ann'); expect(lines(await mine(), 'marks')).toEqual(['1 mark sheet with no marks, which may not have been needed']);
  });
});

test('every other record, whichever form of the id the row holds', async () => {
  const d = DAY(-10), other = { classId: 'c1' };
  await put('lesson_plans', [{ id: 1, teacherId: 't_ann', date: d }, { id: 2, teacherId: 'u_ann', date: d }, { id: 3, teacherId: 'u_boss', date: d }, { id: 4, teacherId: 'u_ann', date: DAY(-60) }]);
  await put('attendance', [['st1', d, AT(d, 8)], ['st2', d, AT(d, 8)], ['st1', DAY(-9), AT(DAY(-7))]].map(([studentId, date, createdAt], i) => ({ id: `a${i}`, ...other, streamId: 'a', studentId, date, createdAt, createdBy: 'u_ann' })));
  await put('attendance', [{ id: 'el', ...other, date: d, subjectId: 's1', studentId: 'st1', createdBy: 'u_ann', createdAt: AT(d) }]); // an optional subject's register is not the class register
  await put('substitutions', [{ id: 1, substituteTeacherId: 't_ann', status: 'covered', date: d }, { id: 2, originalTeacherId: 'u_ann', substituteTeacherId: null, status: 'uncovered', reason: 'sick', date: d }]);
  await put('leave_requests', [{ id: 1, staffId: 'u_ann', type: 'sick', status: 'approved', startDate: DAY(-40), endDate: DAY(-29) }, { id: 2, staffId: 'u_ann', type: 'annual', status: 'approved', startDate: DAY(-29), endDate: DAY(-28) }, { id: 3, staffId: 'u_ann', type: 'sick', status: 'rejected', startDate: d, endDate: d }]);
  await put('staff_documents', [{ id: 1, staffId: 'u_ann', type: 'certificate', name: 'First aid', expiryDate: '2028-01-01', status: 'active' }, { id: 2, staffId: 'u_ann', type: 'contract', name: 'Salary letter', status: 'active' }]);
  await put('departments', [{ id: 'd1', name: 'Science', hodId: 't_ann' }]);
  await put('admissions', [{ id: 1, assignedTo: 'u_ann', enquiryDate: d }]); await put('inventory_requisitions', [{ id: 1, fulfilledBy: 'u_ann', status: 'fulfilled', fulfilledAt: AT(d) }]);
  await put('payments', [{ id: 1, recordedBy: 'u_ann', createdAt: AT(d), amount: 987654 }]); await put('medical_visits', [{ id: 1, recordedBy: 'u_ann', date: d, complaint: 'private matter' }]);
  as('ann'); const r = await mine();
  const got = Object.fromEntries(r.records.map(x => [x.key, x.lines]));
  expect(got).toMatchObject({
    plans: ['2 lesson plans'], registers: ['2 registers', '1 saved on the same day'], cover: ['1 lesson covered'], leave: ['3 days'], certificates: ['BEd Physics', 'First aid, valid until 2028-01-01'],
    duties: ['Class teacher: Year 8 A', 'Head of department: Science'], admissions: ['1 enquiry'], inventory: ['1 request given out'], payments: ['1 payment'], medical: ['1 visit'], transport: [], marks: [], topics: [],
  });
  expect(r.records).toHaveLength(KEYS.length);
  expect(r.records.every(x => x.shows && x.not && x.fix && !x.failed)).toBe(true);
  expect(JSON.stringify(r)).not.toMatch(/sick|private matter|987654|Salary/);
});

test('a record counts only from its start date, and never before the school chose one', async () => {
  await put('lesson_plans', [{ id: 1, teacherId: 'u_ann', date: DAY(-20) }, { id: 2, teacherId: 'u_ann', date: DAY(-5) }]);
  const start = v => data(api.put(`${G}/records-setup/starts/plans`).send({ start: v }));
  as('root', 'superadmin'); await start(DAY(-10)); as('ann');
  expect((await mine()).records.find(x => x.key === 'plans')).toMatchObject({ lines: ['1 lesson plan'], from: DAY(-10) });
  expect((await mine(`?period=${PAST}`)).waiting).toContain('Lesson plans');
  as('root', 'superadmin'); await start(null); as('ann');
  const r = await mine(); expect([lines(r, 'plans'), r.waiting]).toEqual([undefined, ['Lesson plans']]);
  as('root', 'superadmin'); expect((await api.put(`${G}/records-setup/starts/workload`).send({ start: DAY(0) })).status).toBe(404);
  // Switching the module off and on keeps the dates.
  for (const enabled of [false, true]) expect((await api.put('/api/staff-performance/switch').send({ enabled })).status).toBe(200);
  expect((await col('schools').findOne({ id: S })).staffPerformance.records.marks).toBe(starts.marks);
});

test('only the records chosen for the role, and none from a module the school has off', async () => {
  await col('perf_frameworks').updateOne({ schoolId: S }, { $set: { records: ['plans', 'marks', 'duties'] } });
  as('ann'); expect((await mine()).records.map(x => x.key)).toEqual(['plans', 'marks', 'duties']);
  await col('schools').updateOne({ id: S }, { $set: { moduleConfig: [{ key: 'lessons', enabled: false }, { key: 'grades', enabled: false }] } }); invalidateModuleConfigCache(S);
  expect((await mine()).records.map(x => x.key)).toEqual(['duties']);
  await col('perf_frameworks').updateOne({ schoolId: S }, { $unset: { records: 1 } }); // published before this version
  expect(await mine()).toMatchObject({ chosen: 0, records: [], waiting: [] });
});

test('a term as it goes is for the person alone; a manager or HR sees it once it has ended', async () => {
  as('ann'); expect((await mine()).periods.map(p => p.key)).toEqual([NOW, PAST]);
  as('boss'); const r = await mine(); expect([r.periods.map(p => p.key), r.period.key]).toEqual([[PAST], PAST]);
  expect(mockLog).toHaveBeenCalledWith(expect.objectContaining({ action: 'staff_performance.records_opened' }));
  expect((await api.get(`${G}/people/t_ann/records?period=${NOW}`)).status).toBe(404);
  as('root', 'superadmin'); expect((await api.get(`${G}/people/t_ann/records`)).status).toBe(404); // not without a reason
  const o = await data(api.post(`${G}/people/t_ann/open/records`).send({ reason: 'Ann asked for help' }));
  expect(o.periods.map(p => p.key)).toEqual([PAST]);
  expect(mockLog).toHaveBeenLastCalledWith(expect.objectContaining({ details: expect.objectContaining({ reason: 'Ann asked for help' }) }));
});

test('two schools with the same ids never meet', async () => {
  await put('lesson_plans', [{ id: 1, teacherId: 'u_ann', date: DAY(-5) }]); await put('transport_drivers', [{ id: 'dr', name: 'Dan', staffId: 't_ann', status: 'active' }]);
  as('ann', 'teacher', B); const r = await mine();
  expect([lines(r, 'plans'), lines(r, 'duties'), lines(r, 'transport')]).toEqual([[], [], []]);
});

test('a driver with no login: linked once, kept when Transport edits them, shown to their manager', async () => {
  await put('transport_drivers', [{ id: 'dr1', name: 'Dan D', status: 'active', licenceExpiry: '2028-05-01' }, { id: 'dr2', name: 'Other', status: 'active' }]);
  await put('transport_routes', [{ id: 'r1', name: 'Karen', driverId: 'dr1', status: 'active' }, { id: 'r2', name: 'Langata', driverId: 'dr2', status: 'active' }]);
  const link = (d, staffId) => api.put(`${G}/records-setup/drivers/${d}`).send({ staffId });
  as('root', 'superadmin');
  expect((await link('dr1', 't_dan')).status).toBe(200);
  expect((await link('dr2', 't_dan')).status).toBe(400);
  expect((await link('dr2', 't_gone')).status).toBe(404);
  expect((await api.put('/api/transport/drivers/dr1').send({ name: 'Dan D', phone: '0700', licenceExpiry: '2028-05-01' })).status).toBe(200);
  expect((await data(api.get(`${G}/records-setup`))).drivers.find(d => d.id === 'dr1').staffId).toBe('t_dan');
  as('boss'); const r = await data(api.get(`${G}/people/t_dan/records`));
  expect(lines(r, 'transport')).toEqual(['Route: Karen', 'Licence: valid until 2028-05-01']);
});
