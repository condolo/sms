/* ============================================================
   GET /api/timetable/conflicts — one teacher stored under two ids
   (v5.305.0). The scan grouped lessons by the raw teacherId, so a
   teacher with one lesson under the staff record's id and another
   under the login id at the same time was never reported.
   Harness copied from timetable-room-link.test.js.
   ============================================================ */

const SCHOOL_A = 'school_A';
jest.mock('../../middleware/auth', () => ({
  authMiddleware: (req, _res, next) => {
    req.jwtUser = { userId: 'usr_admin', schoolId: SCHOOL_A, role: 'admin', roles: ['admin'] };
    next();
  },
}));
jest.mock('../../middleware/rbac', () => ({ rbac: () => (_req, _res, next) => next() }));
jest.mock('../../middleware/plan', () => ({ planGate: () => (_req, _res, next) => next() }));
jest.mock('../../middleware/module-gate', () => ({ moduleGate: () => (_req, _res, next) => next() }));
jest.mock('../../routes/bell-schedule', () => ({
  // A real schedule with the periods these fixtures use, so a lesson gets its times.
  resolveBellSchedule: jest.fn().mockResolvedValue({ id: 'bs_test', periods: [1,2,3,4,5,6,7,8].map(n => ({ p: String(n), start: `0${6 + n}:30`.slice(-5), end: `0${7 + n}:30`.slice(-5), label: `Period ${n}`, isBreak: false })) }),
}));

function mockChainArr(arr) {
  const c = { sort: () => c, skip: () => c, limit: () => c, select: () => c, lean: () => Promise.resolve(arr) };
  return c;
}
function mockChainObj(obj) {
  const c = { select: () => c, lean: () => Promise.resolve(obj) };
  return c;
}
function matchesFilter(doc, filter) {
  return Object.entries(filter || {}).every(([k, v]) => {
    if (k === '$or') return v.some(sub => matchesFilter(doc, sub));
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      if ('$ne' in v) return doc[k] !== v.$ne;
      if ('$in' in v) return v.$in.includes(doc[k]);
      if (v instanceof RegExp) return v.test(doc[k] ?? '');
      return true;
    }
    if (v instanceof RegExp) return v.test(doc[k] ?? '');
    return doc[k] === v;
  });
}
function makeFakeCollection(seed = []) {
  let docs = [...seed];
  return {
    find:    jest.fn((filter) => mockChainArr(docs.filter(d => matchesFilter(d, filter)))),
    findOne: jest.fn((filter) => mockChainObj(docs.find(d => matchesFilter(d, filter)) || null)),
    create:  jest.fn((doc) => { docs.push(doc); return Promise.resolve(doc); }),
    findOneAndUpdate: jest.fn((filter, update) => {
      const doc = docs.find(d => matchesFilter(d, filter));
      if (!doc) return mockChainObj(null);
      Object.assign(doc, update);
      return mockChainObj(doc);
    }),
  };
}

let mockAcademicYears, mockTimetable, mockClasses, mockRooms, mockTeachers;
jest.mock('../../utils/model', () => ({
  _model: jest.fn((c) => {
    if (c === 'academic_years') return mockAcademicYears;
    if (c === 'timetable')      return mockTimetable;
    if (c === 'classes')        return mockClasses;
    if (c === 'rooms')          return mockRooms;
    if (c === 'teachers')       return mockTeachers;
    if (c === 'academic_config') return { findOne: jest.fn(() => mockChainObj({ archivedAcademicYears: [] })) };
    return { find: jest.fn(() => mockChainArr([])), findOne: jest.fn(() => mockChainObj(null)) };
  }),
}));

const express         = require('express');
const supertest       = require('supertest');
const timetableRouter = require('../../routes/timetable');

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/timetable', timetableRouter);
  return app;
}

const slot = (o) => ({ schoolId: SCHOOL_A, day: 'monday', period: '1', isActive: true, startTime: '09:00', endTime: '10:00', ...o });

beforeEach(() => {
  jest.clearAllMocks();
  mockAcademicYears = makeFakeCollection([]);
  mockClasses = makeFakeCollection([]);
  mockRooms = makeFakeCollection([]);
  mockTeachers = makeFakeCollection([
    { id: 'tch_harriet', userId: 'usr_harriet', schoolId: SCHOOL_A, firstName: 'Harriet' },
    { id: 'tch_other', userId: 'usr_other', schoolId: SCHOOL_A, firstName: 'Other' },
  ]);
});

const teacherClashes = (res) => res.body.data.conflicts.filter(c => c.type === 'teacher_double_booked');

test('a lesson under her staff id and one under her login at the same time are reported', async () => {
  mockTimetable = makeFakeCollection([
    slot({ id: 'a', classId: 'y4', teacherId: 'tch_harriet', teacherName: 'Harriet Chebet' }),
    slot({ id: 'b', classId: 'y5', teacherId: 'usr_harriet', teacherName: 'Harriet Chebet' }),
  ]);
  const res = await supertest(buildApp()).get('/api/timetable/conflicts');
  expect(res.status).toBe(200);
  expect(teacherClashes(res)).toHaveLength(1);
});

test('two different teachers at the same time are not', async () => {
  mockTimetable = makeFakeCollection([
    slot({ id: 'a', classId: 'y4', teacherId: 'tch_harriet' }),
    slot({ id: 'b', classId: 'y5', teacherId: 'usr_other' }),
  ]);
  const res = await supertest(buildApp()).get('/api/timetable/conflicts');
  expect(teacherClashes(res)).toHaveLength(0);
});

test('one lesson listing both of her ids (teacher and co-teacher) does not clash with itself', async () => {
  mockTimetable = makeFakeCollection([
    slot({ id: 'a', classId: 'y4', teacherId: 'tch_harriet', coTeacherIds: ['usr_harriet'] }),
  ]);
  const res = await supertest(buildApp()).get('/api/timetable/conflicts');
  expect(teacherClashes(res)).toHaveLength(0);
});
