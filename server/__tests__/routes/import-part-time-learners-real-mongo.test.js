/* ============================================================
   Student import: regular / part-time columns (v5.343.0).
   Real import route, real tenantModel, in-memory MongoDB.

   School S has "Regular and part-time learners" ON. School OFF has it
   off: the columns are ignored there, with one note. School B holds a
   student and a rate with the SAME ids the test uses: after every test
   its data must be exactly as it was, and no reply may mention it.
   ============================================================ */
'use strict';

let mockUser, mockPerms;
const mockCan = (m, a) => mockPerms === true || !!mockPerms[m]?.includes(a);
jest.mock('../../middleware/auth', () => ({ ...jest.requireActual('../../middleware/auth'), authMiddleware: (req, _res, next) => { req.jwtUser = { ...mockUser }; next(); } }));
jest.mock('../../middleware/rbac', () => ({
  ...jest.requireActual('../../middleware/rbac'),
  rbac: (m, a) => (_q, s, n) => (mockCan(m, a) ? n() : s.status(403).json({ success: false, error: { message: 'no permission' } })),
  hasPermission: async (_r, m, a) => mockCan(m, a),
  effectivePerms: async () => mockPerms,
}));
jest.mock('../../middleware/plan', () => ({ ...jest.requireActual('../../middleware/plan'), planGate: () => (_q, _s, n) => n() }));
jest.mock('../../middleware/module-gate', () => ({ ...jest.requireActual('../../middleware/module-gate'), moduleGate: () => (_q, _s, n) => n() }));
jest.mock('../../services/audit', () => ({ log: jest.fn(async () => {}) }));

const { MongoMemoryReplSet } = require('mongodb-memory-server');
const mongoose = require('mongoose');
const express = require('express');
const supertest = require('supertest');
const AuditService = require('../../services/audit');

const S = 'sch_pt', OFF = 'sch_off', B = 'sch_other';
const REQ = { dateOfBirth: false, gender: false, guardianRequired: false, guardianEmailRequired: false };
const replies = [];
let mongo, api, otherBefore;
const col = c => mongoose.connection.db.collection(c);
const otherSchool = async () => JSON.stringify(await Promise.all(['students', 'learner_rates', 'schools'].map(c => col(c).find(c === 'schools' ? { id: B } : { schoolId: B }).sort({ id: 1 }).toArray())));
const importRows = async rows => {
  const r = await api.post('/api/import-export/students').send({ rows });
  if (![200, 201, 207, 422].includes(r.status)) throw new Error(`${r.status} ${JSON.stringify(r.body)}`);
  return r.body.data ?? r.body;
};
const row = extra => ({ firstName: 'Pat', lastName: 'Learner', className: 'Year 12', ...extra });
const studentNamed = (schoolId, firstName) => col('students').findOne({ schoolId, firstName });

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(mongo.getUri(), { dbName: 'importpt' });
  const app = express();
  app.use(express.json());
  app.use((_q, res, next) => { const j = res.json.bind(res); res.json = b => { replies.push(JSON.stringify(b)); return j(b); }; next(); });
  const r = require('../../routes/import-export');
  app.use('/api/import-export', r.router || r);
  api = supertest(app);
}, 180000);
afterAll(async () => { await mongoose.disconnect(); if (mongo) await mongo.stop(); });

beforeEach(async () => {
  mockUser = { userId: 'u_admin', schoolId: S, role: 'admin', roles: ['admin'], email: 'a@t.test' };
  mockPerms = true;
  AuditService.log.mockClear();
  for (const { name } of await mongoose.connection.db.listCollections().toArray()) await col(name).deleteMany({});
  await col('schools').insertMany([
    { id: S, name: 'Centre', plan: 'enterprise', admissionConfig: { learnerTypes: { enabled: true }, requiredFields: REQ } },
    { id: OFF, name: 'Day School', plan: 'enterprise', admissionConfig: { requiredFields: REQ } },
    { id: B, name: 'OTHERSCHOOL', plan: 'enterprise', admissionConfig: { learnerTypes: { enabled: true }, requiredFields: REQ } },
  ]);
  for (const schoolId of [S, OFF, B]) {
    await col('classes').insertOne({ id: 'c12', schoolId, name: 'Year 12', status: 'active' });
  }
  await col('students').insertOne({ id: 'stB', schoolId: B, firstName: 'Pat', lastName: 'OTHERSCHOOL', learnerType: 'part_time', admissionNumber: 'OTHERSCHOOL-1' });
  await col('learner_rates').insertOne({ id: 'rB', schoolId: B, studentId: 'stB', basis: 'hour', amount: 9, note: 'OTHERSCHOOL' });
  replies.length = 0;
  otherBefore = await otherSchool();
}, 60000);
afterEach(async () => {
  expect(await otherSchool()).toBe(otherBefore);
  expect(replies.filter(x => x.includes('OTHERSCHOOL'))).toEqual([]);
});

describe('student import — part-time columns, switch on', () => {
  test('a part-timer comes in with type, mode, days (sorted, padded) and their rate kept apart', async () => {
    const res = await importRows([row({
      learnerType: 'Part-time', learningMode: 'Virtual',
      partTimeDays: 'Sat 9:00-12:00; monday 16:00-18:00; Mon 08:00-09:00',
      partTimeRate: '1,200', partTimeRateBasis: 'Hour',
    })]);
    expect(res.created).toBe(1);
    expect(res.ratesSaved).toBe(1);
    const st = await studentNamed(S, 'Pat');
    expect(st.learnerType).toBe('part_time');
    expect(st.learningMode).toBe('virtual');
    expect(st.partTimeSchedule).toEqual([
      { day: 'monday', startTime: '08:00', endTime: '09:00' },
      { day: 'monday', startTime: '16:00', endTime: '18:00' },
      { day: 'saturday', startTime: '09:00', endTime: '12:00' },
    ]);
    expect(st.partTimeRate).toBeUndefined();
    const rate = await col('learner_rates').findOne({ schoolId: S, studentId: st.id });
    expect(rate).toMatchObject({ basis: 'hour', amount: 1200 });
    expect(AuditService.log.mock.calls.map(c => c[0].action)).toContain('finance.learner_rate_changed');
  });

  test('a regular learner, and a blank type, come in as before with no rate', async () => {
    const res = await importRows([row({ firstName: 'Reg', learnerType: 'regular' }), row({ firstName: 'Blank' })]);
    expect(res.created).toBe(2);
    expect((await studentNamed(S, 'Reg')).learnerType).toBe('regular');
    expect((await studentNamed(S, 'Blank')).learnerType).toBeUndefined();
    expect(await col('learner_rates').countDocuments({ schoolId: S })).toBe(0);
  });

  test.each([
    [{ learnerType: 'evening' }, 'learnerType', /regular, part_time/],
    [{ learningMode: 'online' }, 'learningMode', /centre, virtual, homeschool/],
    [{ partTimeDays: 'Funday 08:00-09:00' }, 'partTimeDays', /Mon 16:00-18:00/],
    [{ partTimeDays: 'Mon 8am-9am' }, 'partTimeDays', /Mon 16:00-18:00/],
    [{ partTimeDays: 'Mon 25:00-26:00' }, 'partTimeDays', /24-hour/],
    [{ partTimeDays: 'Mon 10:00-09:00' }, 'partTimeDays', /end time/],
    [{ partTimeDays: 'Mon 08:00-10:00; Mon 09:00-11:00' }, 'partTimeDays', /overlap/],
    [{ partTimeRate: '1000' }, 'partTimeRateBasis', /hour, day, week, month, term/],
    [{ partTimeRateBasis: 'hour' }, 'partTimeRate', /0 or more/],
    [{ partTimeRate: '-5', partTimeRateBasis: 'hour' }, 'partTimeRate', /0 or more/],
    [{ partTimeRate: 'lots', partTimeRateBasis: 'hour' }, 'partTimeRate', /0 or more/],
  ])('bad value %j is refused on %s, and nothing is created', async (extra, field, msg) => {
    const res = await importRows([row({ learnerType: 'part_time', ...extra })]);
    expect(res.created).toBe(0);
    expect(res.errors[0].field).toBe(field);
    expect(res.errors[0].message).toMatch(msg);
    expect(await col('students').countDocuments({ schoolId: S })).toBe(0);
    expect(await col('learner_rates').countDocuments({ schoolId: S })).toBe(0);
  });

  test('without Finance access, a row with a rate is refused; rows without one still come in', async () => {
    mockPerms = { students: ['create', 'read'], finance: ['read'] };
    const res = await importRows([
      row({ firstName: 'WithRate', learnerType: 'part_time', partTimeRate: '500', partTimeRateBasis: 'day' }),
      row({ firstName: 'NoRate', learnerType: 'part_time', partTimeDays: 'Tue 14:00-15:00' }),
    ]);
    expect(res.created).toBe(1);
    expect(res.errors).toEqual([expect.objectContaining({ row: 1, field: 'partTimeRate', message: expect.stringMatching(/Finance access/) })]);
    expect(await studentNamed(S, 'WithRate')).toBeNull();
    expect((await studentNamed(S, 'NoRate')).partTimeSchedule).toEqual([{ day: 'tuesday', startTime: '14:00', endTime: '15:00' }]);
    expect(await col('learner_rates').countDocuments({ schoolId: S })).toBe(0);
  });

  test('with Finance Edit (not full access), the rate is saved', async () => {
    mockPerms = { students: ['create', 'read'], finance: ['update'] };
    const res = await importRows([row({ learnerType: 'part_time', partTimeRate: '8000', partTimeRateBasis: 'month' })]);
    expect(res.created).toBe(1);
    const st = await studentNamed(S, 'Pat');
    expect(await col('learner_rates').findOne({ schoolId: S, studentId: st.id })).toMatchObject({ basis: 'month', amount: 8000 });
  });

  test('a row that already exists by admission number never gets a rate written', async () => {
    await col('students').insertOne({ id: 'old', schoolId: S, firstName: 'Old', lastName: 'One', admissionNumber: 'ADM-7' });
    const res = await importRows([row({ admissionNumber: 'ADM-7', learnerType: 'part_time', partTimeRate: '100', partTimeRateBasis: 'hour' })]);
    expect(res.alreadyExists).toBe(1);
    expect(await col('learner_rates').countDocuments({ schoolId: S })).toBe(0);
  });
});

describe('student import — part-time columns, switch off', () => {
  test('the columns are ignored, students still come in, and one note says so', async () => {
    mockUser = { ...mockUser, schoolId: OFF };
    const res = await importRows([
      row({ firstName: 'A', learnerType: 'part_time', partTimeDays: 'Mon 08:00-09:00', partTimeRate: '1000', partTimeRateBasis: 'hour' }),
      row({ firstName: 'B', learnerType: 'nonsense' }),
    ]);
    expect(res.created).toBe(2);
    expect(res.errors).toHaveLength(1);
    expect(res.errors[0].message).toMatch(/switch on "Regular and part-time learners"/);
    const a = await studentNamed(OFF, 'A');
    expect(a.learnerType).toBeUndefined();
    expect(a.partTimeSchedule).toBeUndefined();
    expect(await col('learner_rates').countDocuments({ schoolId: OFF })).toBe(0);
  });

  test('an old file with none of the new columns imports with no note', async () => {
    mockUser = { ...mockUser, schoolId: OFF };
    const res = await importRows([row({ firstName: 'Plain' })]);
    expect(res.created).toBe(1);
    expect(res.errors).toEqual([]);
  });
});

describe('student template', () => {
  test('lists the new columns with their notes', async () => {
    const r = await api.get('/api/import-export/template/students');
    expect(r.status).toBe(200);
    const header = r.text.split('\n').find(l => l.includes('"admissionNumber"') || l.startsWith('admissionNumber') || l.includes('admissionNumber,'));
    for (const h of ['learnerType', 'learningMode', 'partTimeDays', 'partTimeRate', 'partTimeRateBasis']) expect(header).toContain(h);
    expect(r.text).toMatch(/partTimeDays\s+— the days and hours/);
    expect(r.text).toContain('Mon 16:00-18:00; Sat 09:00-12:00');
  });
});
