/* ============================================================
   GET /api/attendance/summary — school-wide fields.

   ReportsPage.jsx's Attendance tab reads attSummary.avgRate,
   .daysRecorded, .chronicAbsent, and .byClass — none of which this
   route ever computed. It showed "Attendance summary not yet
   available" for every school regardless of real data volume, since
   this was a field-name/shape mismatch, not a data gap. This pins the
   new fields' values and confirms the pre-existing shape (relied on by
   Dashboard.jsx's own widget) is untouched.

   All DB calls are mocked — no MongoDB required.
   ============================================================ */

const SCHOOL_A = 'school_A';

jest.mock('../../middleware/auth', () => ({
  authMiddleware: (req, _res, next) => {
    req.jwtUser = { userId: 'u1', schoolId: SCHOOL_A, role: 'admin', roles: ['admin'] };
    next();
  },
}));
jest.mock('../../middleware/rbac', () => ({ rbac: () => (_req, _res, next) => next() }));
jest.mock('../../middleware/plan', () => ({ planGate: () => (_req, _res, next) => next() }));
jest.mock('../../middleware/module-gate', () => ({ moduleGate: () => (_req, _res, next) => next() }));
jest.mock('../../middleware/scopeMiddleware', () => ({
  scopeMiddleware: (req, _res, next) => { req.scope = null; next(); },
}));

let mockFacetResult, mockClasses, mockAggregatePipeline;
jest.mock('../../utils/tenant-model', () => ({
  tenantContext: (req) => ({ schoolId: req.jwtUser.schoolId }),
  tenantModel: (collection) => {
    if (collection === 'classes') {
      const c = { select: () => c, lean: () => Promise.resolve(mockClasses) };
      return { find: () => c };
    }
    if (collection === 'attendance') {
      return { aggregate: (pipeline) => {
        mockAggregatePipeline = pipeline;
        return Promise.resolve(mockFacetResult);
      } };
    }
    return { find: () => ({ select: () => ({ lean: () => Promise.resolve([]) }) }) };
  },
}));
jest.mock('../../utils/notify-students', () => ({ notifyGuardiansForStudents: jest.fn() }));

const express   = require('express');
const supertest = require('supertest');
const attendanceRouter = require('../../routes/attendance');

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/attendance', attendanceRouter);
  return app;
}

beforeEach(() => {
  mockClasses = [{ id: 'cls_1', name: 'Year 7' }, { id: 'cls_2', name: 'Year 8' }];
  mockFacetResult = [{
    overall: [{ total: 100, marked: 100, present: 90, absent: 8, late: 2, authorised: 0 }],
    byClass: [
      { _id: 'cls_1', total: 60, marked: 60, present: 57 }, // 95%
      { _id: 'cls_2', total: 40, marked: 40, present: 33 }, // 82.5%
    ],
    byStudent: [
      { _id: 'stu_1', total: 10, marked: 10, present: 10 }, // 100% — fine
      { _id: 'stu_2', total: 10, marked: 10, present: 7 },  // 70% — chronic
      { _id: 'stu_3', total: 10, marked: 10, present: 9 },  // 90% — fine
    ],
    days: [{ _id: '2026-09-01' }, { _id: '2026-09-02' }, { _id: '2026-09-03' }],
  }];
});

describe('GET /api/attendance/summary — school-wide, no classId/studentId', () => {
  test('pre-existing fields (Dashboard.jsx dependency) are unchanged', async () => {
    const res = await supertest(buildApp()).get('/api/attendance/summary');
    expect(res.body.data).toMatchObject({ total: 100, present: 90, absent: 8, late: 2, authorised: 0, attendanceRate: 90 });
  });

  test('avgRate is a 0–1 fraction, not a 0–100 percentage', async () => {
    const res = await supertest(buildApp()).get('/api/attendance/summary');
    expect(res.body.data.avgRate).toBeCloseTo(0.9);
  });

  test('daysRecorded counts distinct dates', async () => {
    const res = await supertest(buildApp()).get('/api/attendance/summary');
    expect(res.body.data.daysRecorded).toBe(3);
  });

  test('chronicAbsent counts students below 80% individually, not the school average', async () => {
    const res = await supertest(buildApp()).get('/api/attendance/summary');
    expect(res.body.data.chronicAbsent).toBe(1); // only stu_2 (70%)
  });

  test('byClass is keyed by class NAME with a 0–1 fraction rate, ready for ReportsPage.jsx\'s chart', async () => {
    const res = await supertest(buildApp()).get('/api/attendance/summary');
    expect(res.body.data.byClass['Year 7']).toBeCloseTo(0.95);
    expect(res.body.data.byClass['Year 8']).toBeCloseTo(0.825);
  });

  test('empty school (no attendance data at all) degrades to zeros, not a crash', async () => {
    mockFacetResult = [{ overall: [], byClass: [], byStudent: [], days: [] }];
    const res = await supertest(buildApp()).get('/api/attendance/summary');
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ total: 0, present: 0, avgRate: null, daysRecorded: 0, chronicAbsent: 0, byClass: {} });
  });

  // Reported directly 2026-10-26: Mascit Lab Academy's school-wide
  // attendance report showed "Unknown class" for every row. Root cause:
  // their class documents (created outside POST /classes and the CSV
  // importer, both of which always set `id`) have no `id` field at
  // all — students reference them by the Mongo `_id` string instead,
  // and classNameById was built keyed only by `c.id`.
  test('a class document with no `id` field (only Mongo _id) still resolves by name, not "Unknown class"', async () => {
    mockClasses = [{ _id: '6a32d92e4551eb4cbd47d1f7', name: 'Year 11' }]; // no `id` at all
    mockFacetResult = [{
      overall: [{ total: 10, marked: 10, present: 9, absent: 1, late: 0, authorised: 0 }],
      byClass: [{ _id: '6a32d92e4551eb4cbd47d1f7', total: 10, marked: 10, present: 9 }],
      byStudent: [],
      days: [{ _id: '2026-10-26' }],
    }];
    const res = await supertest(buildApp()).get('/api/attendance/summary');
    expect(res.body.data.byClass).not.toHaveProperty('Unknown class');
    expect(res.body.data.byClass['Year 11']).toBeCloseTo(0.9);
  });

  test('the aggregation pipeline itself counts marked statuses (the JS mapping cannot pass this alone)', async () => {
    const { COUNTING_STATUSES } = require('../../services/student-insights');
    await supertest(buildApp()).get('/api/attendance/summary');

    // The groups live INSIDE the $facet stage, not at the pipeline top level.
    const groups = (mockAggregatePipeline || []).flatMap(s => {
      if (s.$group) return [s];
      if (s.$facet) return Object.values(s.$facet).flat().filter(x => x?.$group?.total);
      return [];
    }).filter(s => s.$group?.total);
    expect(groups).toHaveLength(3); // overall, byClass, byStudent
    for (const stage of groups) {
      expect(stage.$group.marked).toEqual({
        $sum: { $cond: [{ $in: ['$status', COUNTING_STATUSES] }, 1, 0] },
      });
    }
    // A caller must not be able to mutate the shared vocabulary.
    expect(Object.isFrozen(COUNTING_STATUSES)).toBe(true);
  });

  test('the per-student pipeline returns null when nobody has a marked status', async () => {
    mockFacetResult = [{ _id: 'stu_1', total: 2, present: 0, marked: 0 }];
    await supertest(buildApp()).get('/api/attendance/summary?classId=cls_1');
    const addFields = (mockAggregatePipeline || []).find(s => s.$addFields?.attendanceRate);
    expect(addFields.$addFields.attendanceRate).toBeTruthy();
    // [condition, true branch, false branch] — false branch is literal null.
    expect(addFields.$addFields.attendanceRate.$cond[2]).toBeNull();
  });

  test('holiday/excluded records are recorded but never in the attendance rate', async () => {
    // 9 present + 1 absent = 10 marked; 2 holidays are extra records.
    mockFacetResult = [{
      overall: [{ total: 12, marked: 10, present: 9, absent: 1, late: 0, authorised: 0 }],
      byClass: [{ _id: 'cls_1', total: 12, marked: 10, present: 9 }],
      byStudent: [{ _id: 'stu_1', total: 12, marked: 10, present: 9 }],
      days: [{ _id: '2026-09-01' }, { _id: '2026-09-02' }],
    }];
    const res = await supertest(buildApp()).get('/api/attendance/summary');
    // 9/10, not 9/12.
    expect(res.body.data.attendanceRate).toBe(90);
    expect(res.body.data.avgRate).toBeCloseTo(0.9);
    expect(res.body.data.byClass['Year 7']).toBeCloseTo(0.9);
    expect(res.body.data.total).toBe(12); // raw count still exposed
  });

  test('a class with only holiday/excluded records is not plotted as 0%', async () => {
    mockFacetResult = [{
      overall: [{ total: 3, marked: 0, present: 0, absent: 0, late: 0, authorised: 0 }],
      byClass: [
        { _id: 'cls_1', total: 3, marked: 0, present: 0 }, // holidays only
        { _id: 'cls_2', total: 4, marked: 4, present: 3 },
      ],
      byStudent: [{ _id: 'stu_1', total: 3, marked: 0, present: 0 }],
      days: [{ _id: '2026-09-01' }],
    }];
    const res = await supertest(buildApp()).get('/api/attendance/summary');
    expect(res.body.data.byClass).not.toHaveProperty('Year 7');
    expect(res.body.data.byClass['Year 8']).toBeCloseTo(0.75);
    expect(res.body.data.chronicAbsent).toBe(0); // nothing marked for stu_1
  });

  test('nothing marked at all reports null, never 0%', async () => {
    mockFacetResult = [{
      overall: [{ total: 5, marked: 0, present: 0, absent: 0, late: 0, authorised: 0 }],
      byClass: [{ _id: 'cls_1', total: 5, marked: 0, present: 0 }],
      byStudent: [{ _id: 'stu_1', total: 5, marked: 0, present: 0 }],
      days: [{ _id: '2026-09-01' }],
    }];
    const res = await supertest(buildApp()).get('/api/attendance/summary');
    expect(res.body.data.attendanceRate).toBeNull();
    expect(res.body.data.avgRate).toBeNull();
    expect(res.body.data.byClass).toEqual({});
  });
});
