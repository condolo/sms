/* ============================================================
   Regular / part-time learners and saved meeting links (v5.322.0).
   Real routes, real tenantModel, in-memory MongoDB.

   School S has the switch ON. School OFF has it off and must behave as it
   did before. School B holds records with the SAME ids as S: after every
   test its data must be exactly as it was, and no reply may mention it.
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
jest.mock('../../utils/notify-students', () => ({ ...jest.requireActual('../../utils/notify-students'), notifyGuardiansForStudents: jest.fn(async () => {}) }));

const { MongoMemoryReplSet } = require('mongodb-memory-server');
const mongoose = require('mongoose');
const express = require('express');
const supertest = require('supertest');

const S = 'sch_pt', OFF = 'sch_off', B = 'sch_other';
const ON = { learnerTypes: { enabled: true }, requiredFields: { dateOfBirth: false, gender: false, guardianRequired: false, guardianEmailRequired: false } };
const replies = [];
let mongo, api, otherBefore;
const col = c => mongoose.connection.db.collection(c);
const otherSchool = async () => JSON.stringify(await Promise.all(['students', 'learner_rates', 'invoices', 'attendance', 'users', 'teachers', 'admissions', 'elearning_sessions', 'schools'].map(c => col(c).find(c === 'schools' ? { id: B } : { schoolId: B }).sort({ id: 1 }).toArray())));
const body = async (r, status = 200) => { const x = await r; if (x.status !== status) throw new Error(`${x.status} ${JSON.stringify(x.body)}`); return x.body.data ?? x.body; };
const slot = (day, startTime, endTime) => ({ day, startTime, endTime });
const MON_WED = [slot('wednesday', '08:00', '09:00'), slot('monday', '08:00', '10:00'), slot('monday', '17:00', '18:30')];
// 2027-01-04 is a Monday, the first day of Term 2.
const FROM = '2027-01-04', TO = '2027-01-17';
const as = (role, perms) => { mockUser = { ...mockUser, role, roles: [role] }; mockPerms = perms; };
const bill = (path, extra = {}) => api.post(`/api/finance/part-time-billing/${path}`).send({ from: FROM, to: TO, ...extra });

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(mongo.getUri(), { dbName: 'parttime' });
  const app = express();
  app.use(express.json());
  app.use((_q, res, next) => { const j = res.json.bind(res); res.json = b => { replies.push(JSON.stringify(b)); return j(b); }; next(); });
  for (const f of ['students', 'admissions', 'attendance', 'finance', 'settings', 'users', 'elearning', 'classes']) {
    const r = require(`../../routes/${f}`);
    app.use(`/api/${f}`, (req, _res, next) => { req.jwtUser = { ...mockUser }; next(); }, r.router || r);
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
    { id: OFF, name: 'Day School', plan: 'enterprise', currency: 'KES', admissionConfig: { requiredFields: ON.requiredFields } },
    { id: B, name: 'OTHERSCHOOL', plan: 'enterprise', admissionConfig: ON },
  ]);
  for (const schoolId of [S, OFF, B]) {
    const tag = schoolId === B ? 'OTHERSCHOOL' : 'T';
    await col('classes').insertOne({ id: 'c12', schoolId, name: `Year 12${schoolId === B ? ' OTHERSCHOOL' : ''}`, status: 'active' });
    await col('students').insertMany([
      { id: 'reg', schoolId, firstName: 'Reg', lastName: tag, classId: 'c12', status: 'active' },
      { id: 'pt', schoolId, firstName: 'Pat', lastName: tag, classId: 'c12', status: 'active', learnerType: 'part_time', partTimeSchedule: [slot('monday', '08:00', '10:00'), slot('monday', '17:00', '18:30'), slot('wednesday', '08:00', '09:00')] },
    ]);
    await col('users').insertOne({ id: 'u_admin', schoolId, name: tag, email: 'a@t.test', role: 'admin', ...(schoolId === B ? { meetLink: 'https://meet.google.com/OTHERSCHOOL' } : {}) });
  }
  await col('learner_rates').insertOne({ id: 'rB', schoolId: B, studentId: 'pt', basis: 'hour', amount: 9, note: 'OTHERSCHOOL' });
  await col('invoices').insertOne({ id: 'iB', schoolId: B, studentId: 'pt', invoiceNumber: 'OTHERSCHOOL-1', status: 'draft', partTimeFrom: FROM, partTimeTo: TO, partTimeKey: `${FROM}_${TO}` });
  await col('attendance').insertOne({ id: 'aB', schoolId: B, studentId: 'pt', classId: 'c12', date: FROM, status: 'present', subjectId: null });
  await col('academic_years').insertOne({ id: 'yr', schoolId: S, name: '2026-2027', isCurrent: true, startDate: '2026-09-01', endDate: '2027-07-31', terms: [{ id: 't2', name: 'Term 2', startDate: '2027-01-04', endDate: '2027-04-02' }] });
  await require('../../utils/model')._model('invoices');
  await col('invoices').createIndex({ schoolId: 1, studentId: 1, partTimeKey: 1 }, { unique: true, partialFilterExpression: { partTimeKey: { $exists: true } }, name: 'inv_part_time_unique' });
  replies.length = 0;
  otherBefore = await otherSchool();
}, 60000);
afterEach(async () => {
  expect(await otherSchool()).toBe(otherBefore);
  expect(replies.filter(x => x.includes('OTHERSCHOOL'))).toEqual([]);
});

const setRate = (basis, amount, id = 'pt') => body(api.put(`/api/students/${id}`).send({ partTimeRate: { basis, amount } }));

describe('the student record', () => {
  test('saves type, where they learn, and days in order; the rate is kept apart from the student', async () => {
    const s = await body(api.post('/api/students').send({ firstName: 'Ann', lastName: 'K', learnerType: 'part_time', learningMode: 'virtual', partTimeSchedule: MON_WED, partTimeRate: { basis: 'hour', amount: 1500 } }), 201);
    expect(s).toMatchObject({ learnerType: 'part_time', learningMode: 'virtual' });
    expect(s.partTimeSchedule.map(x => x.day + x.startTime)).toEqual(['monday08:00', 'monday17:00', 'wednesday08:00']);
    expect(JSON.stringify(await col('students').findOne({ id: s.id }))).not.toMatch(/1500|partTimeRate/);
    expect(await body(api.get(`/api/finance/learner-rates?studentId=${s.id}`))).toMatchObject({ basis: 'hour', amount: 1500 });
  });

  test.each([
    [[slot('monday', '10:00', '09:00')], /end time/],
    [[slot('monday', '08:00', '10:00'), slot('monday', '09:00', '11:00')], /overlap/],
    [[slot('monday', '8am', '10:00')], /Validation|time/],
    [[slot('funday', '08:00', '10:00')], /./],
  ])('refuses days and hours that make no sense', async (partTimeSchedule, reason) => {
    const r = await api.put('/api/students/pt').send({ partTimeSchedule });
    expect(r.status).toBe(422);
    expect(JSON.stringify(r.body)).toMatch(reason);
  });

  test('an edit that does not mention them leaves the type, days and rate alone', async () => {
    await setRate('day', 4000);
    await body(api.put('/api/students/pt').send({ firstName: 'Patricia' }));
    const s = await col('students').findOne({ id: 'pt', schoolId: S });
    expect(s).toMatchObject({ firstName: 'Patricia', learnerType: 'part_time' });
    expect(s.partTimeSchedule).toHaveLength(3);
    expect(await body(api.get('/api/finance/learner-rates?studentId=pt'))).toMatchObject({ basis: 'day', amount: 4000 });
  });

  test('the list can be narrowed; a learner with no type counts as regular', async () => {
    const names = async q => (await body(api.get(`/api/students?${q}`))).map(s => s.id);
    expect(await names('learnerType=part_time')).toEqual(['pt']);
    expect(await names('learnerType=regular')).toEqual(['reg']);
    expect((await names('')).sort()).toEqual(['pt', 'reg']);
    // The list sends a fixed set of fields: the labels need these three in it.
    const [row] = await body(api.get('/api/students?learnerType=part_time'));
    expect(row).toMatchObject({ learnerType: 'part_time' });
    expect(row.partTimeSchedule).toHaveLength(3);
    expect(JSON.stringify(row)).not.toMatch(/rate/i);
  });

  test('student stats count part-timers apart (Dashboard: "regular · part-time")', async () => {
    await col('students').insertOne({ id: 'pt_left', schoolId: S, firstName: 'Gone', lastName: 'T', classId: 'c12', status: 'withdrawn', learnerType: 'part_time' });
    const stats = await body(api.get('/api/students/stats'));
    expect(stats.total).toBe(2);
    expect(stats.byLearnerType).toEqual({
      regular:  { total: 1, active: 1 },
      partTime: { total: 1, active: 1 },   // the withdrawn part-timer isn't on the roll; the other school's aren't counted
    });
  });

  test('removing a student for good removes their rate', async () => {
    await setRate('hour', 10);
    await body(api.delete('/api/students/purge').send({ ids: ['pt'] }));
    expect(await col('learner_rates').countDocuments({ schoolId: S })).toBe(0);
  });
});

describe('who may see and set what a learner pays', () => {
  test('without Finance access it is refused, and nothing else in the save goes through', async () => {
    await setRate('hour', 777123);
    as('teacher', { students: ['read', 'update'], classes: ['read'] });
    const r = await api.put('/api/students/pt').send({ firstName: 'Changed', partTimeRate: { basis: 'hour', amount: 1 } });
    expect(r.status).toBe(403);
    expect((await col('students').findOne({ id: 'pt', schoolId: S })).firstName).toBe('Pat');
    expect((await api.get('/api/finance/learner-rates?studentId=pt')).status).toBe(403);
    replies.length = 0;
    await api.get('/api/students'); await api.get('/api/students/pt'); await api.get('/api/classes/c12/students');
    expect(replies).toHaveLength(3);
    expect(replies.join()).toMatch(/partTimeSchedule/);
    expect(replies.join()).not.toMatch(/777123/);
  });

  test('without Finance access the rest of the record can still be saved', async () => {
    as('teacher', { students: ['read', 'update'] });
    await body(api.put('/api/students/pt').send({ learningMode: 'homeschool' }));
    expect((await col('students').findOne({ id: 'pt', schoolId: S })).learningMode).toBe('homeschool');
  });
});

describe('admissions', () => {
  const apply = extra => body(api.post('/api/admissions').send({ firstName: 'Zed', lastName: 'M', applyingForClass: 'c12', stage: 'acceptance', learnerType: 'part_time', learningMode: 'centre', partTimeSchedule: [slot('saturday', '09:00', '12:00')], partTimeRate: { basis: 'day', amount: 2500 }, ...extra }), 201);

  test('everything follows the applicant when they are enrolled', async () => {
    const a = await apply();
    expect(JSON.stringify(await col('admissions').findOne({ id: a.id }))).not.toMatch(/2500/);
    const { student } = await body(api.post(`/api/admissions/${a.id}/enroll`).send({}), 201);
    expect(student).toMatchObject({ learnerType: 'part_time', learningMode: 'centre', partTimeSchedule: [slot('saturday', '09:00', '12:00')] });
    expect(await body(api.get(`/api/finance/learner-rates?studentId=${student.id}`))).toMatchObject({ basis: 'day', amount: 2500 });
  });

  test('a fee for regular learners only is not charged to a part-timer on enrolment', async () => {
    await col('fee_structures').insertMany([['f_all', undefined], ['f_reg', 'regular'], ['f_pt', 'part_time']].map(([id, appliesToLearners]) => ({ id, schoolId: S, name: id, scopeType: 'all', autoGenerateOnEnroll: true, lineItems: [{ description: 'x', quantity: 1, unitPrice: 5 }], ...(appliesToLearners ? { appliesToLearners } : {}) })));
    const a = await apply();
    const { invoicesDrafted } = await body(api.post(`/api/admissions/${a.id}/enroll`).send({}), 201);
    expect(invoicesDrafted.map(i => i.title).sort()).toEqual(['f_all', 'f_pt']);
  });
});

describe('attendance', () => {
  const report = async date => (await body(api.get(`/api/attendance/school-report?date=${date}`))).classes[0].streams[0];
  test('a part-timer is not counted as unmarked on a day they do not attend', async () => {
    expect(await report('2027-01-05')).toMatchObject({ roster: 2, unmarked: 1, notExpected: 1 }); // Tuesday
    expect(await report('2027-01-04')).toMatchObject({ roster: 2, unmarked: 2, notExpected: 0 }); // Monday
  });
  test('one who came on another day and was marked is counted once', async () => {
    await col('attendance').insertOne({ id: 'x', schoolId: S, studentId: 'pt', classId: 'c12', date: '2027-01-05', status: 'present', subjectId: null });
    expect(await report('2027-01-05')).toMatchObject({ present: 1, unmarked: 1, notExpected: 0, rate: 100 });
  });
  test('a part-timer whose days are not set yet stays in the unmarked count', async () => {
    await col('students').updateOne({ id: 'pt', schoolId: S }, { $set: { partTimeSchedule: [] } });
    expect(await report('2027-01-05')).toMatchObject({ unmarked: 2, notExpected: 0 });
  });
});

describe('billing part-timers', () => {
  const row = async extra => (await body(bill('preview', extra))).rows[0];

  test('counts planned hours, days and weeks, and attended ones from the register', async () => {
    await setRate('hour', 1000);
    await col('attendance').insertMany([['2027-01-04', 'present'], ['2027-01-06', 'late'], ['2027-01-11', 'absent'], ['2027-02-01', 'present']].map(([date, status], i) => ({ id: `p${i}`, schoolId: S, studentId: 'pt', classId: 'c12', date, status, subjectId: null })));
    // the same day marked again in an elective register is still one day
    await col('attendance').insertOne({ id: 'e', schoolId: S, studentId: 'pt', classId: 'c12', date: '2027-01-04', status: 'present', subjectId: 'phy' });
    const r = await row();
    expect(r.planned).toMatchObject({ days: 4, hours: 9, weeks: 2 });
    expect(r.attended).toMatchObject({ days: 2, hours: 4.5, weeks: 1 });
    expect(r.suggested).toEqual({ planned: 9, attended: 4.5 });
  });

  test('gives no figure rather than a guess when one cannot be worked out', async () => {
    await setRate('hour', 1000);
    await col('attendance').insertOne({ id: 'x', schoolId: S, studentId: 'pt', classId: 'c12', date: '2027-01-05', status: 'present', subjectId: null }); // not one of their days
    expect((await row()).suggested.attended).toBeNull();
    await setRate('month', 20000);
    expect((await row()).suggested.planned).toBeNull();
    expect((await row({ from: '2027-01-01', to: '2027-02-28' })).suggested.planned).toBe(2);
    await setRate('term', 90000);
    expect((await row()).suggested.planned).toBeNull();
  });

  test('creates a draft at the saved rate, whatever price the browser sends', async () => {
    await setRate('hour', 1000);
    expect(await body(bill('generate', { items: [{ studentId: 'pt', quantity: 9, unitPrice: 1, rate: { amount: 1 } }] }))).toMatchObject({ created: 1, skipped: [] });
    expect(await col('invoices').findOne({ schoolId: S })).toMatchObject({ status: 'draft', total: 9000, balance: 9000, studentId: 'pt', academicYearId: 'yr', termId: 't2', lineItems: [{ quantity: 9, unitPrice: 1000 }] });
  });

  test('never bills the same days twice, even sent twice or at the same moment; voiding frees the period', async () => {
    await setRate('hour', 1000);
    const items = [{ studentId: 'pt', quantity: 9 }];
    const [a, b] = await Promise.all([body(bill('generate', { items: [...items, ...items] })), body(bill('generate', { items }))]);
    expect(a.created + b.created).toBe(1);
    const overlap = await body(bill('generate', { from: '2027-01-15', to: '2027-01-31', items }));
    expect(overlap).toMatchObject({ created: 0 });
    expect(overlap.skipped[0].reason).toMatch(/Already billed/);
    const inv = await col('invoices').findOne({ schoolId: S });
    await body(api.delete(`/api/finance/invoices/${inv.id}`));
    expect(await body(bill('generate', { items }))).toMatchObject({ created: 1 });
  });

  test('skips, with the reason, a learner with no rate, a regular learner and an unknown one', async () => {
    const r = await body(bill('generate', { items: ['pt', 'reg', 'nobody'].map(studentId => ({ studentId, quantity: 1 })) }));
    expect(r.created).toBe(0);
    expect(r.skipped.map(s => s.reason)).toEqual(['No rate is set', expect.stringMatching(/Not an active part-time/), expect.stringMatching(/Not an active part-time/)]);
  });

  test.each([[{ from: '2027-01-17', to: '2027-01-04' }], [{ from: '2027-02-30', to: '2027-03-04' }], [{ from: { $gt: '' } }], [{ to: '2029-01-01' }]])('refuses an impossible period %j', async p => {
    expect((await bill('preview', p)).status).toBe(422);
  });

  test('needs the term billing permission', async () => {
    as('teacher', { finance: ['read', 'create'] });
    expect((await bill('preview')).status).toBe(403);
    expect((await bill('generate', { items: [{ studentId: 'pt', quantity: 1 }] })).status).toBe(403);
  });

  test('a fee structure can be for regular or part-time learners; an older one is still for everyone', async () => {
    const make = async extra => (await body(api.post('/api/finance/fee-structures').send({ name: 'Tuition', scopeType: 'all', lineItems: [{ description: 'Tuition', quantity: 1, unitPrice: 5 }], ...extra }), 201)).id;
    const billed = async id => { await api.post(`/api/finance/fee-structures/${id}/generate`).send({}); return (await col('invoices').find({ schoolId: S, feeStructureId: id }).toArray()).map(i => i.studentId).sort(); };
    expect(await billed(await make({}))).toEqual(['pt', 'reg']);
    expect(await billed(await make({ appliesToLearners: 'regular' }))).toEqual(['reg']);
    expect(await billed(await make({ appliesToLearners: 'part_time' }))).toEqual(['pt']);
  });
});

describe('a school that has not switched it on', () => {
  beforeEach(() => { mockUser = { ...mockUser, schoolId: OFF }; });
  test('nothing is saved, counted or billed, and the attendance report is unchanged', async () => {
    const s = await body(api.post('/api/students').send({ firstName: 'N', lastName: 'O', learnerType: 'part_time', learningMode: 'virtual', partTimeSchedule: MON_WED, partTimeRate: { basis: 'hour', amount: 5 } }), 201);
    for (const k of ['learnerType', 'learningMode', 'partTimeSchedule']) expect(s).not.toHaveProperty(k);
    expect(await col('learner_rates').countDocuments({ schoolId: OFF })).toBe(0);
    expect((await bill('preview')).status).toBe(400);
    const r = await body(api.get('/api/attendance/school-report?date=2027-01-05'));
    expect(JSON.stringify(r)).not.toMatch(/notExpected/);
    expect(r.classes.find(c => c.classId === 'c12').streams[0].unmarked).toBe(2);
  });
  test('Settings tells every role whether it is on', async () => {
    as('teacher', {});
    expect((await body(api.get('/api/settings/school'))).learnerTypesEnabled).toBe(false);
    mockUser = { ...mockUser, schoolId: S };
    expect((await body(api.get('/api/settings/school'))).learnerTypesEnabled).toBe(true);
  });
});

describe('saved online meeting links', () => {
  const MEET = 'https://meet.google.com/abc-defg-hij';
  const save = links => api.put('/api/users/me/meeting-links').send(links);
  const links = () => body(api.get('/api/users/me/meeting-links'));
  const schedule = platform => api.post('/api/elearning/sessions').send({ platform, title: 'Maths', scheduledAt: '2027-01-05T09:00:00Z', audience: { type: 'class', id: 'c12', label: 'Year 12' } });

  test('a person with no staff record: saved, read back and used to schedule', async () => {
    await body(save({ meetLink: MEET }));
    expect(await links()).toEqual({ zoomPMILink: '', zoomPasscode: '', meetLink: MEET });
    const r = await schedule('meet');
    expect(r.status).toBe(201);
    expect(r.body.session.meetingLink).toBe(MEET);
    expect((await schedule('zoom')).status).toBe(422);
  });

  test.each([
    ['linked by login, different email', { userId: 'u_admin', email: 'old@t.test' }],
    ['same email in capitals', { email: 'A@T.test' }],
  ])('the staff record is found and updated: %s', async (_n, staff) => {
    await col('teachers').insertOne({ id: 't1', schoolId: S, status: 'active', ...staff });
    await body(save({ zoomPMILink: 'https://zoom.us/j/1', zoomPasscode: '9' }));
    expect(await col('teachers').findOne({ id: 't1' })).toMatchObject({ zoomPMILink: 'https://zoom.us/j/1', zoomPasscode: '9' });
  });

  test('a link held only on the staff record still counts', async () => {
    await col('teachers').insertOne({ id: 't1', schoolId: S, email: 'a@t.test', meetLink: MEET });
    expect((await links()).meetLink).toBe(MEET);
    expect((await schedule('meet')).status).toBe(201);
  });

  test('two staff records that differ only in capitals: neither is guessed', async () => {
    await col('teachers').insertMany([{ id: 't1', schoolId: S, email: 'A@t.test' }, { id: 't2', schoolId: S, email: 'a@T.test' }]);
    await body(save({ meetLink: MEET }));
    expect(await col('teachers').countDocuments({ schoolId: S, meetLink: MEET })).toBe(0);
    expect((await links()).meetLink).toBe(MEET);
  });

  test('it never says "saved" when the login was not found', async () => {
    mockUser = { ...mockUser, userId: 'ghost' };
    expect((await save({ meetLink: MEET })).status).toBe(404);
  });

  test('a login known only by its database id can save and schedule', async () => {
    const { insertedId } = await col('users').insertOne({ schoolId: S, email: 'z@t.test', role: 'teacher' });
    mockUser = { ...mockUser, userId: String(insertedId) };
    await body(save({ meetLink: MEET }));
    expect((await schedule('meet')).status).toBe(201);
  });
});
