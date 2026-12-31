/* ============================================================
   Integration tests — server/routes/students.js

   Focuses on the id vs _id regression:
     Bug: StudentList used s._id ?? s.id, which always resolved
     to the MongoDB ObjectId, so server queries by custom `id`
     field returned 404.
     Fix: reversed to s.id ?? s._id in the client.
     This test: verifies the SERVER queries by `id` field.

   All DB calls are mocked — no MongoDB required.

   Run: npm test
   ============================================================ */

/* ── Mock shared middleware so routes load without real DB ──── */
jest.mock('../../middleware/auth', () => ({
  authMiddleware: (req, _res, next) => {
    // Inject a fake JWT user — all tests share schoolId 'school_test_001'
    req.jwtUser = { userId: 'usr_test_001', schoolId: 'school_test_001', role: 'admin', roles: ['admin'] };
    next();
  },
}));

jest.mock('../../middleware/rbac', () => ({
  rbac: () => (_req, _res, next) => next(),
  effectivePerms: async () => true,   // admin: medical profile rights (utils/medical-access.js)
}));

jest.mock('../../middleware/plan', () => ({
  planGate: () => (_req, _res, next) => next(),
}));

jest.mock('../../utils/counters', () => ({
  nextFreeAdmissionNumber:     jest.fn().mockResolvedValue('ADM-001'),
  reserveFreeAdmissionNumbers: jest.fn().mockResolvedValue(['ADM-001', 'ADM-002', 'ADM-003']),
}));

/* ── Mock _model — returns per-collection mock objects ─────── */
const mockStudentsFind = jest.fn();
const mockStudentsFindOne = jest.fn();
const mockStudentsCreate = jest.fn();
const mockStudentsUpdateOne = jest.fn();
const mockStudentsFindOneAndUpdate = jest.fn();
const mockStudentsCountDocuments = jest.fn();
const mockStudentsAggregate = jest.fn();
const mockStudentsExists = jest.fn().mockResolvedValue(false); // default: admission number is free
const mockStudentsDeleteMany = jest.fn().mockResolvedValue({ deletedCount: 0 });
const mockInvoicesAggregate  = jest.fn().mockResolvedValue([]);
const mockInvoicesDeleteMany = jest.fn().mockResolvedValue({ deletedCount: 0 });
const mockInvoicesUpdateMany = jest.fn().mockResolvedValue({ modifiedCount: 0 });
const mockPaymentsAggregate  = jest.fn().mockResolvedValue([]);
const mockPaymentsDeleteMany = jest.fn().mockResolvedValue({ deletedCount: 0 });
const mockPaymentsUpdateMany = jest.fn().mockResolvedValue({ modifiedCount: 0 });
const mockUsersFind     = jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue(null) });
// default: no existing account. GET /:id's live portal-status lookup
// chains .select() before .lean() (unlike the plain-lean lookups
// elsewhere in this file), so the default chain supports both.
const mockUsersFindOne  = jest.fn().mockReturnValue({
  select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue(null) }),
  lean:   jest.fn().mockResolvedValue(null),
});
const mockUsersUpdateOne = jest.fn().mockResolvedValue({});
const mockUsersCreate    = jest.fn().mockResolvedValue({ id: 'usr_new', schoolId: 'school_test_001', role: 'student' });
// GET /:id's live className/streamName resolution — default null (no
// match), overridden per-test to prove the resolution actually happens.
const mockClassesFindOne = jest.fn().mockReturnValue({ select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue(null) }) });
// GET /api/students (list)'s batched className resolution — one .find()
// per page, never one per row. Default: no classes (nothing to fill in).
const mockClassesFind = jest.fn().mockReturnValue({ select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([]) }) });
const mockStreamsFindOne = jest.fn().mockReturnValue({ select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue(null) }) });

jest.mock('../../utils/model', () => ({
  _model: jest.fn((collection) => {
    if (collection === 'students') {
      return {
        find:              mockStudentsFind,
        findOne:           mockStudentsFindOne,
        create:            mockStudentsCreate,
        updateOne:         mockStudentsUpdateOne,
        findOneAndUpdate:  mockStudentsFindOneAndUpdate,
        countDocuments:    mockStudentsCountDocuments,
        aggregate:         mockStudentsAggregate,
        exists:            mockStudentsExists,
        deleteMany:        mockStudentsDeleteMany,
      };
    }
    if (collection === 'invoices') {
      return { aggregate: mockInvoicesAggregate, deleteMany: mockInvoicesDeleteMany, updateMany: mockInvoicesUpdateMany };
    }
    if (collection === 'payments') {
      return { aggregate: mockPaymentsAggregate, deleteMany: mockPaymentsDeleteMany, updateMany: mockPaymentsUpdateMany };
    }
    if (collection === 'users') {
      return { find: mockUsersFind, findOne: mockUsersFindOne, updateOne: mockUsersUpdateOne, create: mockUsersCreate };
    }
    if (collection === 'classes') return { findOne: mockClassesFindOne, find: mockClassesFind };
    if (collection === 'streams') return { findOne: mockStreamsFindOne };
    // A real school doc (not null) — bulk portal/parent-account routes read
    // school.name/plan directly (no optional chaining) once they actually
    // reach the welcome-email step, which they only do once eligibility
    // matches something.
    if (collection === 'schools') {
      return { findOne: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue({ id: 'school_test_001', name: 'Test School', plan: 'enterprise' }) }) };
    }
    // Default empty mock for any other collection — covers every other
    // studentId-referencing collection student-merge.js walks through
    // (attendance, exam_results, behaviour_incidents, growth_*, etc.),
    // and GET /:id's live classes/streams name lookup. .select() chains
    // before .lean() (same shape as mockUsersFindOne above), since real
    // Mongoose queries do too; these tests don't assert on any one of
    // these collections individually, so null/empty is always fine.
    return {
      find:           jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([]) }),
      findOne:        jest.fn().mockReturnValue({ select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue(null) }), lean: jest.fn().mockResolvedValue(null) }),
      countDocuments: jest.fn().mockResolvedValue(0),
      aggregate:      jest.fn().mockResolvedValue([]),
      updateMany:     jest.fn().mockResolvedValue({ modifiedCount: 0 }),
    };
  }),
}));

const express    = require('express');
const supertest  = require('supertest');
const studentsRouter = require('../../routes/students');

/* ── Build minimal Express app around the router ────────────── */
function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/students', studentsRouter);
  return app;
}

/* ── Fake student document matching server schema ───────────── */
function makeStudent(overrides = {}) {
  return {
    _id:             '507f1f77bcf86cd799439011',  // MongoDB ObjectId (always present)
    id:              'stu_demo_001',              // Custom platform id (used for all queries)
    schoolId:        'school_test_001',
    firstName:       'Jane',
    lastName:        'Doe',
    admissionNumber: 'ADM-001',
    status:          'active',
    gender:          'female',
    classId:         'cls_001',
    ...overrides,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
});

/* ══════════════════════════════════════════════════════════════
   GET /api/students/:id — id-field regression
══════════════════════════════════════════════════════════════ */
describe('GET /api/students/:id', () => {
  test('queries by custom id field (not _id) — core regression', async () => {
    const student = makeStudent();

    // Mock: findOne returns the student when queried by id field
    mockStudentsFindOne.mockReturnValue({
      select: jest.fn().mockReturnValue({
        lean: jest.fn().mockResolvedValue(student),
      }),
    });

    const app = buildApp();
    const res = await supertest(app)
      .get('/api/students/stu_demo_001')
      .set('Authorization', 'Bearer fake-token');

    expect(res.status).toBe(200);

    // The critical assertion: findOne must have been called with
    // { id: 'stu_demo_001', ... } — NOT { _id: 'stu_demo_001', ... }
    expect(mockStudentsFindOne).toHaveBeenCalledTimes(1);
    const queryArg = mockStudentsFindOne.mock.calls[0][0];
    expect(queryArg).toHaveProperty('id', 'stu_demo_001');
    expect(queryArg).not.toHaveProperty('_id');
  });

  test('returns 404 when student not found (id field query yields null)', async () => {
    mockStudentsFindOne.mockReturnValue({
      select: jest.fn().mockReturnValue({
        lean: jest.fn().mockResolvedValue(null),
      }),
    });

    const app = buildApp();
    const res = await supertest(app)
      .get('/api/students/nonexistent_id')
      .set('Authorization', 'Bearer fake-token');

    expect(res.status).toBe(404);
    expect(res.body).toHaveProperty('error');
  });

  test('scopes query to schoolId from JWT — no cross-tenant leakage', async () => {
    const student = makeStudent();
    mockStudentsFindOne.mockReturnValue({
      select: jest.fn().mockReturnValue({
        lean: jest.fn().mockResolvedValue(student),
      }),
    });

    const app = buildApp();
    await supertest(app)
      .get('/api/students/stu_demo_001')
      .set('Authorization', 'Bearer fake-token');

    const queryArg = mockStudentsFindOne.mock.calls[0][0];
    // Must include schoolId so a student from another school can't be fetched
    expect(queryArg).toHaveProperty('schoolId', 'school_test_001');
  });

  test('returns student data in response body', async () => {
    const student = makeStudent();
    mockStudentsFindOne.mockReturnValue({
      select: jest.fn().mockReturnValue({
        lean: jest.fn().mockResolvedValue(student),
      }),
    });

    const app = buildApp();
    const res = await supertest(app)
      .get('/api/students/stu_demo_001')
      .set('Authorization', 'Bearer fake-token');

    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      id:        'stu_demo_001',
      firstName: 'Jane',
      lastName:  'Doe',
    });
  });

  // Reported directly: Overview showed "Class: —" for a real, active
  // student whose Edit form correctly showed both class and stream —
  // because className/streamName are denormalized display fields never
  // derived from classId/streamId at read time. Now resolved live.
  test('resolves className/streamName live, overriding a blank stored value', async () => {
    const student = makeStudent({ classId: 'cls_001', streamId: 'strm_001', className: '', streamName: null });
    mockStudentsFindOne.mockReturnValue({ select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue(student) }) });
    mockClassesFindOne.mockReturnValue({ select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue({ name: 'Year 5' }) }) });
    mockStreamsFindOne.mockReturnValue({ select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue({ name: 'Diamond' }) }) });

    const res = await supertest(buildApp()).get('/api/students/stu_demo_001');

    expect(res.status).toBe(200);
    expect(res.body.data.className).toBe('Year 5');
    expect(res.body.data.streamName).toBe('Diamond');
  });

  test('a student with no classId/streamId at all is unaffected — no lookup attempted', async () => {
    const student = makeStudent({ classId: undefined, streamId: undefined });
    mockStudentsFindOne.mockReturnValue({ select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue(student) }) });

    const res = await supertest(buildApp()).get('/api/students/stu_demo_001');

    expect(res.status).toBe(200);
    expect(mockClassesFindOne).not.toHaveBeenCalled();
    expect(mockStreamsFindOne).not.toHaveBeenCalled();
  });
});

/* ══════════════════════════════════════════════════════════════
   GET /api/students — list endpoint
══════════════════════════════════════════════════════════════ */
describe('GET /api/students', () => {
  test('returns paginated student list', async () => {
    const students = [makeStudent(), makeStudent({ id: 'stu_demo_002', firstName: 'John' })];

    mockStudentsFind.mockReturnValue({
      sort:   jest.fn().mockReturnThis(),
      skip:   jest.fn().mockReturnThis(),
      limit:  jest.fn().mockReturnThis(),
      select: jest.fn().mockReturnThis(),
      lean:   jest.fn().mockResolvedValue(students),
    });
    mockStudentsCountDocuments.mockResolvedValue(2);

    const app = buildApp();
    const res = await supertest(app)
      .get('/api/students')
      .set('Authorization', 'Bearer fake-token');

    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.data)).toBe(true);
    expect(res.body.data).toHaveLength(2);
  });

  test('the default on-roll filter hides soft-deleted students', async () => {
    mockStudentsFind.mockReturnValue({
      sort: jest.fn().mockReturnThis(), skip: jest.fn().mockReturnThis(),
      limit: jest.fn().mockReturnThis(), select: jest.fn().mockReturnThis(),
      lean: jest.fn().mockResolvedValue([]),
    });
    mockStudentsCountDocuments.mockResolvedValue(0);

    await supertest(buildApp())
      .get('/api/students')
      .set('Authorization', 'Bearer fake-token');

    expect(mockStudentsFind.mock.calls[0][0].status.$nin).toEqual(
      expect.arrayContaining(['inactive', 'withdrawn', 'graduated', 'transferred']),
    );
  });

  test('?status=all deliberately includes soft-deleted students', async () => {
    mockStudentsFind.mockReturnValue({
      sort: jest.fn().mockReturnThis(), skip: jest.fn().mockReturnThis(),
      limit: jest.fn().mockReturnThis(), select: jest.fn().mockReturnThis(),
      lean: jest.fn().mockResolvedValue([]),
    });
    mockStudentsCountDocuments.mockResolvedValue(0);

    await supertest(buildApp())
      .get('/api/students')
      .query({ status: 'all' })
      .set('Authorization', 'Bearer fake-token');

    expect(mockStudentsFind.mock.calls[0][0]).not.toHaveProperty('status');
  });

  test('the stats total matches the on-roll register, not every stored record', async () => {
    mockStudentsAggregate.mockReset();
    mockStudentsAggregate
      .mockResolvedValueOnce([
        { _id: 'active', count: 31 },
        { _id: 'inactive', count: 1 },
        { _id: 'withdrawn', count: 2 },
      ])
      .mockResolvedValue([]);

    const res = await supertest(buildApp())
      .get('/api/students/stats')
      .set('Authorization', 'Bearer fake-token');

    expect(res.status).toBe(200);
    expect(res.body.data.total).toBe(31);
    expect(res.body.data.enrolled).toBe(34);
    mockStudentsAggregate.mockReset();
    mockStudentsAggregate.mockResolvedValue([]);
  });

  /* Part-time learners are counted apart (v5.337.3) so the Dashboard can show
     "regular · part-time". Same on-roll / active meaning as the totals. */
  test('stats split the on-roll and active totals into regular and part-time', async () => {
    mockStudentsAggregate.mockReset();
    mockStudentsAggregate
      .mockResolvedValueOnce([   // by status, everyone
        { _id: 'active', count: 31 },
        { _id: 'inactive', count: 1 },
        { _id: 'withdrawn', count: 2 },
      ])
      .mockResolvedValueOnce([])  // by gender
      .mockResolvedValueOnce([])  // by class
      .mockResolvedValueOnce([   // by status, part-time only
        { _id: 'active', count: 5 },
        { _id: 'inactive', count: 1 },
        { _id: 'withdrawn', count: 1 },
      ])
      .mockResolvedValue([]);

    const res = await supertest(buildApp())
      .get('/api/students/stats')
      .set('Authorization', 'Bearer fake-token');

    expect(res.status).toBe(200);
    expect(res.body.data.byLearnerType).toEqual({
      regular:  { total: 26, active: 26 },   // 31 on roll − 5 part-time on roll
      partTime: { total: 5,  active: 5 },    // inactive / withdrawn part-timers are not on the roll
    });
    mockStudentsAggregate.mockReset();
    mockStudentsAggregate.mockResolvedValue([]);
  });

  /* className is a denormalised DISPLAY field. Imports, seed data, and
     enrolments that predate it carry a valid classId with no name — which
     rendered as a dash in every row of the list. GET /:id already resolved
     this live; the list must too, batched once per page. */
  test('resolves className from classId instead of showing a blank', async () => {
    const students = [
      makeStudent({ id: 'stu_a', classId: 'cls_001' }),
      makeStudent({ id: 'stu_b', classId: 'cls_002', className: 'Stored Name' }),
    ];
    mockStudentsFind.mockReturnValue({
      sort:   jest.fn().mockReturnThis(),
      skip:   jest.fn().mockReturnThis(),
      limit:  jest.fn().mockReturnThis(),
      select: jest.fn().mockReturnThis(),
      lean:   jest.fn().mockResolvedValue(students),
    });
    mockStudentsCountDocuments.mockResolvedValue(2);
    mockClassesFind.mockReturnValueOnce({
      select: jest.fn().mockReturnValue({
        lean: jest.fn().mockResolvedValue([{ id: 'cls_001', name: 'Standard 4A' }]),
      }),
    });

    const res = await supertest(buildApp())
      .get('/api/students')
      .set('Authorization', 'Bearer fake-token');

    expect(res.status).toBe(200);
    expect(res.body.data[0].className).toBe('Standard 4A');
    // A stored name is authoritative — the lookup only fills gaps.
    expect(res.body.data[1].className).toBe('Stored Name');
    // One lookup for the whole page, not one per student.
    expect(mockClassesFind).toHaveBeenCalledTimes(1);
  });

  test('scopes list query to schoolId from JWT', async () => {
    mockStudentsFind.mockReturnValue({
      sort:   jest.fn().mockReturnThis(),
      skip:   jest.fn().mockReturnThis(),
      limit:  jest.fn().mockReturnThis(),
      select: jest.fn().mockReturnThis(),
      lean:   jest.fn().mockResolvedValue([]),
    });
    mockStudentsCountDocuments.mockResolvedValue(0);

    const app = buildApp();
    await supertest(app)
      .get('/api/students')
      .set('Authorization', 'Bearer fake-token');

    const filterArg = mockStudentsFind.mock.calls[0][0];
    expect(filterArg).toHaveProperty('schoolId', 'school_test_001');
  });

  /* ── Free-text search (2026-09) ────────────────────────────────
     Reported directly: a newly-enrolled student wasn't found by
     search even though the school's total count included them.
     Root cause: firstName/lastName/middleName are separate fields, so
     a single regex built from "John Doe" could never match any one of
     them — "John Doe" doesn't appear verbatim in a firstName ("John")
     or a lastName ("Doe") alone. A full-name search silently returned
     zero rows no matter how exactly the name was typed. */
  test('a full-name search ("First Last") matches a student whose name is split across firstName/lastName', async () => {
    mockStudentsFind.mockReturnValue({
      sort: jest.fn().mockReturnThis(), skip: jest.fn().mockReturnThis(),
      limit: jest.fn().mockReturnThis(), select: jest.fn().mockReturnThis(),
      lean: jest.fn().mockResolvedValue([]),
    });
    mockStudentsCountDocuments.mockResolvedValue(0);

    const app = buildApp();
    await supertest(app)
      .get('/api/students')
      .query({ search: 'John Doe' })
      .set('Authorization', 'Bearer fake-token');

    const filterArg = mockStudentsFind.mock.calls[0][0];
    // Each word must be found independently (possibly in different
    // fields) — "John" in one, "Doe" in another — rather than one
    // regex requiring "John Doe" to appear verbatim in a single field.
    expect(filterArg.$and).toHaveLength(2);
    expect(filterArg.$and[0].$or.some(c => c.firstName?.test('John'))).toBe(true);
    expect(filterArg.$and[1].$or.some(c => c.lastName?.test('Doe'))).toBe(true);
  });

  test('a single-word search still matches across name/admissionNumber/parentEmail', async () => {
    mockStudentsFind.mockReturnValue({
      sort: jest.fn().mockReturnThis(), skip: jest.fn().mockReturnThis(),
      limit: jest.fn().mockReturnThis(), select: jest.fn().mockReturnThis(),
      lean: jest.fn().mockResolvedValue([]),
    });
    mockStudentsCountDocuments.mockResolvedValue(0);

    const app = buildApp();
    await supertest(app)
      .get('/api/students')
      .query({ search: 'ADM-100' })
      .set('Authorization', 'Bearer fake-token');

    const filterArg = mockStudentsFind.mock.calls[0][0];
    expect(filterArg.$and).toHaveLength(1);
    expect(filterArg.$and[0].$or).toHaveLength(5); // firstName/lastName/middleName/admissionNumber/parentEmail
  });

  test('a blank search adds no filter at all', async () => {
    mockStudentsFind.mockReturnValue({
      sort: jest.fn().mockReturnThis(), skip: jest.fn().mockReturnThis(),
      limit: jest.fn().mockReturnThis(), select: jest.fn().mockReturnThis(),
      lean: jest.fn().mockResolvedValue([]),
    });
    mockStudentsCountDocuments.mockResolvedValue(0);

    const app = buildApp();
    await supertest(app)
      .get('/api/students')
      .query({ search: '   ' })
      .set('Authorization', 'Bearer fake-token');

    const filterArg = mockStudentsFind.mock.calls[0][0];
    expect(filterArg).not.toHaveProperty('$and');
  });
});

/* ══════════════════════════════════════════════════════════════
   POST /api/students — create student
══════════════════════════════════════════════════════════════ */
describe('POST /api/students', () => {
  const validPayload = {
    firstName: 'Alice',
    lastName:  'Wanjiku',
    gender:    'female',
    status:    'active',
  };

  test('creates student and returns 201', async () => {
    const createdDoc = makeStudent({ firstName: 'Alice', lastName: 'Wanjiku' });
    mockStudentsCreate.mockResolvedValue({
      toObject: () => createdDoc,
    });

    const app = buildApp();
    const res = await supertest(app)
      .post('/api/students')
      .set('Authorization', 'Bearer fake-token')
      .send(validPayload);

    expect(res.status).toBe(201);
  });

  test('new student record includes a uuid id field (not relying on _id)', async () => {
    const createdDoc = makeStudent({ firstName: 'Alice', lastName: 'Wanjiku' });
    mockStudentsCreate.mockResolvedValue({
      toObject: () => createdDoc,
    });

    const app = buildApp();
    await supertest(app)
      .post('/api/students')
      .set('Authorization', 'Bearer fake-token')
      .send(validPayload);

    // Create was called with an id field (uuid) — not relying on _id for future queries
    const createArg = mockStudentsCreate.mock.calls[0][0];
    expect(createArg).toHaveProperty('id');
    expect(typeof createArg.id).toBe('string');
    expect(createArg.id.length).toBeGreaterThan(0);
  });

  /* ── Manual admission number — collision check (2026-09) ──────
     Reported directly: two students ended up with the exact same
     admission number, auto-generated with no error at all. The API has
     always accepted a manual admissionNumber override (the field the
     "Enrol Student" form now exposes), but it was never checked against
     existing students before this fix — students_admission is a lookup
     index, not a unique one, so nothing at the DB layer would catch it
     either. */
  test('a manually-supplied admission number matching an existing student is rejected with 409', async () => {
    mockStudentsExists.mockResolvedValueOnce(true); // already in use

    const app = buildApp();
    const res = await supertest(app)
      .post('/api/students')
      .set('Authorization', 'Bearer fake-token')
      .send({ ...validPayload, admissionNumber: '00042' });

    expect(res.status).toBe(409);
    expect(mockStudentsCreate).not.toHaveBeenCalled();
  });

  test('a manually-supplied admission number that is free is used as-is, not overwritten by auto-generation', async () => {
    mockStudentsExists.mockResolvedValueOnce(false); // free
    const createdDoc = makeStudent({ admissionNumber: '00042' });
    mockStudentsCreate.mockResolvedValue({ toObject: () => createdDoc });

    const app = buildApp();
    const res = await supertest(app)
      .post('/api/students')
      .set('Authorization', 'Bearer fake-token')
      .send({ ...validPayload, admissionNumber: '00042' });

    expect(res.status).toBe(201);
    const createArg = mockStudentsCreate.mock.calls[0][0];
    expect(createArg.admissionNumber).toBe('00042');
  });

  test('returns 422 for missing required firstName (Zod validation)', async () => {
    // The platform uses E.validation() which returns HTTP 422 Unprocessable Entity
    const app = buildApp();
    const res = await supertest(app)
      .post('/api/students')
      .set('Authorization', 'Bearer fake-token')
      .send({ lastName: 'Wanjiku' });   // no firstName

    expect(res.status).toBe(422);
  });
});

/* ══════════════════════════════════════════════════════════════
   GET /api/students/duplicates & POST /api/students/duplicates/resolve
   (2026-09) — detection is read-only; resolve only ever removes ids
   that share the kept student's own admission number.
══════════════════════════════════════════════════════════════ */
describe('GET /api/students/duplicates', () => {
  // The name+date-of-birth detection pass (2026-10-19) runs a second,
  // independent Students.find() alongside the admission-number aggregate
  // — stubbed empty here so these admission-number-focused tests aren't
  // affected by it; see the dedicated describe block below for its own coverage.
  beforeEach(() => {
    mockStudentsFind.mockReturnValue({ select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([]) }) });
  });

  test('returns no groups when nothing collides', async () => {
    mockStudentsAggregate.mockResolvedValueOnce([]);

    const app = buildApp();
    const res = await supertest(app)
      .get('/api/students/duplicates')
      .set('Authorization', 'Bearer fake-token');

    expect(res.status).toBe(200);
    expect(res.body.data.groups).toEqual([]);
    expect(res.body.data.totalGroups).toBe(0);
  });

  test('recommends the older record when neither has any linked invoices/payments', async () => {
    const older = makeStudent({ id: 'stu_older', createdAt: '2026-01-01T00:00:00.000Z' });
    const newer = makeStudent({ id: 'stu_newer', createdAt: '2026-06-01T00:00:00.000Z' });
    mockStudentsAggregate.mockResolvedValueOnce([{ _id: 'ADM-001', count: 2, docs: [newer, older] }]);
    mockInvoicesAggregate.mockResolvedValueOnce([]);
    mockPaymentsAggregate.mockResolvedValueOnce([]);

    const app = buildApp();
    const res = await supertest(app)
      .get('/api/students/duplicates')
      .set('Authorization', 'Bearer fake-token');

    expect(res.status).toBe(200);
    expect(res.body.data.totalGroups).toBe(1);
    expect(res.body.data.groups[0].admissionNumber).toBe('ADM-001');
    expect(res.body.data.groups[0].recommendedKeepId).toBe('stu_older');
  });

  test('recommends whichever record has linked invoices/payments, even if created later', async () => {
    const older = makeStudent({ id: 'stu_older', createdAt: '2026-01-01T00:00:00.000Z' });
    const newer = makeStudent({ id: 'stu_newer', createdAt: '2026-06-01T00:00:00.000Z' });
    mockStudentsAggregate.mockResolvedValueOnce([{ _id: 'ADM-001', count: 2, docs: [older, newer] }]);
    mockInvoicesAggregate.mockResolvedValueOnce([{ _id: 'stu_newer', count: 3 }]);
    mockPaymentsAggregate.mockResolvedValueOnce([]);

    const app = buildApp();
    const res = await supertest(app)
      .get('/api/students/duplicates')
      .set('Authorization', 'Bearer fake-token');

    expect(res.body.data.groups[0].recommendedKeepId).toBe('stu_newer');
  });
});

describe('POST /api/students/duplicates/resolve', () => {
  test('merges the removed student\'s records onto the kept one, then removes only that student', async () => {
    mockStudentsFindOne.mockReturnValue({
      select: jest.fn().mockReturnValue({
        lean: jest.fn().mockResolvedValue({ id: 'stu_keep', admissionNumber: 'ADM-001', firstName: 'Jane', lastName: 'Doe' }),
      }),
    });
    mockStudentsFind.mockReturnValue({
      select: jest.fn().mockReturnValue({
        // admissionNumber now matters here: the match against keepId is
        // done in JS (_sameStudentIdentity), not by the DB query alone
        // (2026-10-19 — the same route now also accepts a name+DOB match).
        lean: jest.fn().mockResolvedValue([{ id: 'stu_dupe', _id: 'oid_dupe', firstName: 'Jane', lastName: 'Doe', admissionNumber: 'ADM-001' }]),
      }),
    });
    mockInvoicesUpdateMany.mockResolvedValueOnce({ modifiedCount: 2 });
    mockPaymentsUpdateMany.mockResolvedValueOnce({ modifiedCount: 1 });

    const app = buildApp();
    const res = await supertest(app)
      .post('/api/students/duplicates/resolve')
      .set('Authorization', 'Bearer fake-token')
      .send({ keepId: 'stu_keep', removeIds: ['stu_dupe'] });

    expect(res.status).toBe(200);
    expect(res.body.data.kept).toBe('stu_keep');
    expect(res.body.data.removed).toBe(1);
    // Invoices/payments (and every other studentId-bearing collection)
    // are RE-POINTED onto the kept student, not deleted — see
    // student-merge.js.
    expect(mockInvoicesUpdateMany).toHaveBeenCalledWith(
      { studentId: { $in: ['stu_dupe', 'oid_dupe'] }, schoolId: 'school_test_001' },
      { $set: { studentId: 'stu_keep' } },
    );
    expect(mockPaymentsUpdateMany).toHaveBeenCalled();
    expect(mockInvoicesDeleteMany).not.toHaveBeenCalled();
    expect(mockPaymentsDeleteMany).not.toHaveBeenCalled();
    expect(res.body.data.mergedRecords).toEqual({ invoices: 2, payments: 1 });
    // Only the removed student's document is actually deleted
    expect(mockStudentsDeleteMany).toHaveBeenCalledWith({ _id: { $in: ['oid_dupe'] }, schoolId: 'school_test_001' });
  });

  test('refuses to resolve when a removeId does not actually share the admission number (stale/tampered request)', async () => {
    mockStudentsFindOne.mockReturnValue({
      select: jest.fn().mockReturnValue({
        lean: jest.fn().mockResolvedValue({ id: 'stu_keep', admissionNumber: 'ADM-001', firstName: 'Jane', lastName: 'Doe' }),
      }),
    });
    // The DB-side lookup only matches records that ACTUALLY share the
    // admission number — an unrelated id in removeIds simply won't come
    // back here, simulating that mismatch.
    mockStudentsFind.mockReturnValue({
      select: jest.fn().mockReturnValue({
        lean: jest.fn().mockResolvedValue([]),
      }),
    });

    const app = buildApp();
    const res = await supertest(app)
      .post('/api/students/duplicates/resolve')
      .set('Authorization', 'Bearer fake-token')
      .send({ keepId: 'stu_keep', removeIds: ['stu_unrelated'] });

    expect(res.status).toBe(400);
    expect(mockStudentsCreate).not.toHaveBeenCalled(); // sanity: nothing was created
  });

  test('returns 404 when keepId does not exist', async () => {
    mockStudentsFindOne.mockReturnValue({
      select: jest.fn().mockReturnValue({
        lean: jest.fn().mockResolvedValue(null),
      }),
    });

    const app = buildApp();
    const res = await supertest(app)
      .post('/api/students/duplicates/resolve')
      .set('Authorization', 'Bearer fake-token')
      .send({ keepId: 'stu_missing', removeIds: ['stu_dupe'] });

    expect(res.status).toBe(404);
  });
});

describe('POST /api/students/duplicates/resolve-bulk', () => {
  test('resolves multiple valid groups in one combined delete, not one per group', async () => {
    mockStudentsFindOne
      .mockReturnValueOnce({ select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue({ id: 'stu_keep1', admissionNumber: 'ADM-001', firstName: 'Jane', lastName: 'Doe' }) }) })
      .mockReturnValueOnce({ select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue({ id: 'stu_keep2', admissionNumber: 'ADM-002', firstName: 'John', lastName: 'Smith' }) }) });
    mockStudentsFind
      .mockReturnValueOnce({ select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([{ id: 'stu_dupe1', _id: 'oid_dupe1', admissionNumber: 'ADM-001' }]) }) })
      .mockReturnValueOnce({ select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([{ id: 'stu_dupe2', _id: 'oid_dupe2', admissionNumber: 'ADM-002' }]) }) });

    const app = buildApp();
    const res = await supertest(app)
      .post('/api/students/duplicates/resolve-bulk')
      .set('Authorization', 'Bearer fake-token')
      .send({ resolutions: [
        { keepId: 'stu_keep1', removeIds: ['stu_dupe1'] },
        { keepId: 'stu_keep2', removeIds: ['stu_dupe2'] },
      ] });

    expect(res.status).toBe(200);
    expect(res.body.data.resolved).toBe(2);
    expect(res.body.data.removed).toBe(2);
    expect(res.body.data.errors).toHaveLength(0);
    expect(mockStudentsDeleteMany).toHaveBeenCalledTimes(1); // one combined delete, not one per group
    const deleteArg = mockStudentsDeleteMany.mock.calls[0][0];
    expect(deleteArg._id.$in).toEqual(expect.arrayContaining(['oid_dupe1', 'oid_dupe2']));
  });

  test('skips an invalid group but still resolves the valid ones in the same request', async () => {
    mockStudentsFindOne
      .mockReturnValueOnce({ select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue(null) }) }) // group 1: keeper not found
      .mockReturnValueOnce({ select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue({ id: 'stu_keep2', admissionNumber: 'ADM-002', firstName: 'John', lastName: 'Smith' }) }) });
    mockStudentsFind
      .mockReturnValueOnce({ select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([{ id: 'stu_dupe2', _id: 'oid_dupe2', admissionNumber: 'ADM-002' }]) }) });

    const app = buildApp();
    const res = await supertest(app)
      .post('/api/students/duplicates/resolve-bulk')
      .set('Authorization', 'Bearer fake-token')
      .send({ resolutions: [
        { keepId: 'stu_missing', removeIds: ['stu_dupe1'] },
        { keepId: 'stu_keep2', removeIds: ['stu_dupe2'] },
      ] });

    expect(res.status).toBe(207);
    expect(res.body.data.resolved).toBe(1);
    expect(res.body.data.removed).toBe(1);
    expect(res.body.data.errors).toHaveLength(1);
  });

  test('rejects the request when resolutions array is missing', async () => {
    const app = buildApp();
    const res = await supertest(app)
      .post('/api/students/duplicates/resolve-bulk')
      .set('Authorization', 'Bearer fake-token')
      .send({});

    expect(res.status).toBe(400);
  });
});

/* ══════════════════════════════════════════════════════════════
   Name + date-of-birth duplicate detection (2026-10-19)
   Reported directly, confirmed live: the SAME child entered 3 times
   under 3 different admission numbers (a bulk import that didn't
   recognise an existing student) — invisible to the admission-number-
   only check above. "A student is appearing so many times... why does
   the system allow?"
══════════════════════════════════════════════════════════════ */
describe('GET /api/students/duplicates — name + date of birth pass', () => {
  test('groups two records with the same name and DOB but different admission numbers', async () => {
    mockStudentsAggregate.mockResolvedValueOnce([]); // no admission-number collisions
    mockStudentsFind.mockReturnValue({
      select: jest.fn().mockReturnValue({
        lean: jest.fn().mockResolvedValue([
          makeStudent({ id: 'stu_a', admissionNumber: 'ADM-001', firstName: 'Toria', lastName: 'Mweya', middleName: 'Wangari', dateOfBirth: '2020-10-30' }),
          makeStudent({ id: 'stu_b', admissionNumber: 'ADM-008', firstName: 'Toria', lastName: 'Mweya', middleName: 'Wangari', dateOfBirth: '10/30/2020' }), // same date, different string format
          makeStudent({ id: 'stu_c', admissionNumber: 'ADM-012', firstName: 'Someone', lastName: 'Else', dateOfBirth: '2020-01-01' }),
        ]),
      }),
    });
    mockInvoicesAggregate.mockResolvedValueOnce([]);
    mockPaymentsAggregate.mockResolvedValueOnce([]);

    const app = buildApp();
    const res = await supertest(app).get('/api/students/duplicates').set('Authorization', 'Bearer fake-token');

    expect(res.status).toBe(200);
    expect(res.body.data.totalGroups).toBe(1);
    const group = res.body.data.groups[0];
    expect(group.matchType).toBe('nameAndDateOfBirth');
    expect(group.count).toBe(2);
    expect(group.students.map(s => s.id).sort()).toEqual(['stu_a', 'stu_b']);
  });

  test('does NOT group same-name students with different dates of birth (false-positive guard)', async () => {
    mockStudentsAggregate.mockResolvedValueOnce([]);
    mockStudentsFind.mockReturnValue({
      select: jest.fn().mockReturnValue({
        lean: jest.fn().mockResolvedValue([
          makeStudent({ id: 'stu_a', admissionNumber: 'ADM-001', firstName: 'John', lastName: 'Kamau', dateOfBirth: '2019-05-01' }),
          makeStudent({ id: 'stu_b', admissionNumber: 'ADM-002', firstName: 'John', lastName: 'Kamau', dateOfBirth: '2017-03-14' }),
        ]),
      }),
    });

    const app = buildApp();
    const res = await supertest(app).get('/api/students/duplicates').set('Authorization', 'Bearer fake-token');

    expect(res.status).toBe(200);
    expect(res.body.data.totalGroups).toBe(0);
  });

  test('does NOT group same-name students when neither has a date of birth on record', async () => {
    mockStudentsAggregate.mockResolvedValueOnce([]);
    mockStudentsFind.mockReturnValue({
      select: jest.fn().mockReturnValue({
        lean: jest.fn().mockResolvedValue([
          makeStudent({ id: 'stu_a', admissionNumber: 'ADM-001', firstName: 'John', lastName: 'Kamau', dateOfBirth: null }),
          makeStudent({ id: 'stu_b', admissionNumber: 'ADM-002', firstName: 'John', lastName: 'Kamau', dateOfBirth: null }),
        ]),
      }),
    });

    const app = buildApp();
    const res = await supertest(app).get('/api/students/duplicates').set('Authorization', 'Bearer fake-token');

    expect(res.status).toBe(200);
    expect(res.body.data.totalGroups).toBe(0);
  });
});

describe('POST /api/students/duplicates/resolve — name + date of birth match', () => {
  test('resolves a group whose members share a name and DOB but NOT an admission number', async () => {
    mockStudentsFindOne.mockReturnValue({
      select: jest.fn().mockReturnValue({
        lean: jest.fn().mockResolvedValue({ id: 'stu_keep', admissionNumber: 'ADM-001', firstName: 'Toria', middleName: 'Wangari', lastName: 'Mweya', dateOfBirth: '2020-10-30' }),
      }),
    });
    mockStudentsFind.mockReturnValue({
      select: jest.fn().mockReturnValue({
        lean: jest.fn().mockResolvedValue([
          { id: 'stu_dupe', _id: 'oid_dupe', firstName: 'Toria', middleName: 'Wangari', lastName: 'Mweya', dateOfBirth: '10/30/2020', admissionNumber: 'ADM-008' },
        ]),
      }),
    });

    const app = buildApp();
    const res = await supertest(app)
      .post('/api/students/duplicates/resolve')
      .set('Authorization', 'Bearer fake-token')
      .send({ keepId: 'stu_keep', removeIds: ['stu_dupe'] });

    expect(res.status).toBe(200);
    expect(res.body.data.kept).toBe('stu_keep');
    expect(res.body.data.removed).toBe(1);
  });

  test('refuses when a removeId matches neither admission number nor name+DOB', async () => {
    mockStudentsFindOne.mockReturnValue({
      select: jest.fn().mockReturnValue({
        lean: jest.fn().mockResolvedValue({ id: 'stu_keep', admissionNumber: 'ADM-001', firstName: 'Toria', middleName: 'Wangari', lastName: 'Mweya', dateOfBirth: '2020-10-30' }),
      }),
    });
    mockStudentsFind.mockReturnValue({
      select: jest.fn().mockReturnValue({
        lean: jest.fn().mockResolvedValue([
          { id: 'stu_unrelated', _id: 'oid_unrelated', firstName: 'Someone', lastName: 'Else', dateOfBirth: '1999-01-01', admissionNumber: 'ADM-999' },
        ]),
      }),
    });

    const app = buildApp();
    const res = await supertest(app)
      .post('/api/students/duplicates/resolve')
      .set('Authorization', 'Bearer fake-token')
      .send({ keepId: 'stu_keep', removeIds: ['stu_unrelated'] });

    expect(res.status).toBe(400);
    expect(mockStudentsDeleteMany).not.toHaveBeenCalled();
  });
});

/* ══════════════════════════════════════════════════════════════
   PUT /api/students/:id — medical field persistence
   (Medical Centre milestone 1: StudentUpdateSchema never declared
   `medical`, so Zod silently stripped it and the Student Profile's
   Medical tab saved nothing. This is the regression test for that fix.)
══════════════════════════════════════════════════════════════ */
describe('PUT /api/students/:id — medical field', () => {
  function mockExistingStudent(student) {
    // Route does: findOne({id,schoolId}).lean() (no .select() on this call)
    mockStudentsFindOne.mockReturnValue({ lean: jest.fn().mockResolvedValue(student) });
  }

  test('a medical payload reaches the $set update — was previously stripped by Zod', async () => {
    const student = makeStudent();
    mockExistingStudent(student);
    mockStudentsFindOneAndUpdate.mockReturnValue({
      lean: jest.fn().mockResolvedValue({ ...student, medical: 'placeholder' }),
    });

    const medical = {
      bloodGroup: 'O+', allergies: 'Peanuts', conditions: 'Asthma',
      emergencyName: 'Jane Doe', emergencyPhone: '0712345678', emergencyRelation: 'Mother',
      doctorName: 'Dr. Kamau', doctorPhone: '0722000000', vaccinations: 'Up to date',
    };

    const app = buildApp();
    const res = await supertest(app)
      .put('/api/students/stu_demo_001')
      .set('Authorization', 'Bearer fake-token')
      .send({ medical });

    expect(res.status).toBe(200);
    expect(mockStudentsFindOneAndUpdate).toHaveBeenCalledTimes(1);
    const [, updateOp] = mockStudentsFindOneAndUpdate.mock.calls[0];
    expect(updateOp.$set.medical).toEqual(medical);
  });

  test('rejects an invalid bloodGroup value', async () => {
    mockExistingStudent(makeStudent());

    const app = buildApp();
    const res = await supertest(app)
      .put('/api/students/stu_demo_001')
      .set('Authorization', 'Bearer fake-token')
      .send({ medical: { bloodGroup: 'not-a-blood-group' } });

    expect(res.status).toBe(422);
    expect(mockStudentsFindOneAndUpdate).not.toHaveBeenCalled();
  });

  test('a field not declared on MedicalInfoSchema is stripped, not passed through', async () => {
    const student = makeStudent();
    mockExistingStudent(student);
    mockStudentsFindOneAndUpdate.mockReturnValue({ lean: jest.fn().mockResolvedValue(student) });

    const app = buildApp();
    await supertest(app)
      .put('/api/students/stu_demo_001')
      .set('Authorization', 'Bearer fake-token')
      .send({ medical: { bloodGroup: 'A+', notARealField: 'should be dropped' } });

    const [, updateOp] = mockStudentsFindOneAndUpdate.mock.calls[0];
    expect(updateOp.$set.medical).toEqual({ bloodGroup: 'A+' });
  });
});

/* ══════════════════════════════════════════════════════════════
   PUT /api/students/:id — guardian email trim + comma rejection (2026-09)
   Real incident: a bulk CSV import's own validation regex ([^\s@]+@...)
   only excluded whitespace and @, so "name@gmail.com," slipped through
   as "valid" for 8 real students. This route's stricter
   z.string().email() correctly rejects that same value on any edit —
   but until motherEmail/fatherEmail got edit fields in StudentProfile.jsx
   (same fix), there was no way to correct them at all. Separately added
   .trim() so a copy-pasted address with stray whitespace is cleaned up
   instead of failing outright — trim never masks a real problem like a
   trailing comma, which isn't whitespace.
══════════════════════════════════════════════════════════════ */
describe('PUT /api/students/:id — guardian email trim + validation', () => {
  function mockExistingStudent(student) {
    mockStudentsFindOne.mockReturnValue({ lean: jest.fn().mockResolvedValue(student) });
  }

  test('a parentEmail with leading/trailing whitespace is trimmed and accepted', async () => {
    const student = makeStudent();
    mockExistingStudent(student);
    mockStudentsFindOneAndUpdate.mockReturnValue({ lean: jest.fn().mockResolvedValue(student) });

    const res = await supertest(buildApp())
      .put('/api/students/stu_demo_001')
      .set('Authorization', 'Bearer fake-token')
      .send({ parentEmail: '  parent@example.com  ' });

    expect(res.status).toBe(200);
    const [, updateOp] = mockStudentsFindOneAndUpdate.mock.calls[0];
    expect(updateOp.$set.parentEmail).toBe('parent@example.com');
  });

  test('a motherEmail with a trailing comma is still rejected — trim only strips whitespace, not the actual bad character', async () => {
    mockExistingStudent(makeStudent());

    const res = await supertest(buildApp())
      .put('/api/students/stu_demo_001')
      .set('Authorization', 'Bearer fake-token')
      .send({ motherEmail: 'mother@example.com,' });

    expect(res.status).toBe(422);
    expect(mockStudentsFindOneAndUpdate).not.toHaveBeenCalled();
  });

  test('a fatherEmail with a trailing comma is rejected the same way', async () => {
    mockExistingStudent(makeStudent());

    const res = await supertest(buildApp())
      .put('/api/students/stu_demo_001')
      .set('Authorization', 'Bearer fake-token')
      .send({ fatherEmail: 'father@example.com,' });

    expect(res.status).toBe(422);
    expect(mockStudentsFindOneAndUpdate).not.toHaveBeenCalled();
  });

  test('motherEmail/fatherEmail can now be updated through this route at all (no edit UI reached them before this fix)', async () => {
    const student = makeStudent();
    mockExistingStudent(student);
    mockStudentsFindOneAndUpdate.mockReturnValue({ lean: jest.fn().mockResolvedValue(student) });

    const res = await supertest(buildApp())
      .put('/api/students/stu_demo_001')
      .set('Authorization', 'Bearer fake-token')
      .send({ motherEmail: 'mother@example.com', fatherEmail: 'father@example.com' });

    expect(res.status).toBe(200);
    const [, updateOp] = mockStudentsFindOneAndUpdate.mock.calls[0];
    expect(updateOp.$set.motherEmail).toBe('mother@example.com');
    expect(updateOp.$set.fatherEmail).toBe('father@example.com');
  });
});

/* ══════════════════════════════════════════════════════════════
   PUT /api/students/:id — admission number edit (2026-09)
   Reported directly: "how do you edit admission number of a student,
   if the system picks automatically" — the edit form has always had
   this field, but the route silently discarded it on every save with
   no error at all. This is the fix.
══════════════════════════════════════════════════════════════ */
describe('PUT /api/students/:id — admission number edit', () => {
  function mockExistingStudent(student) {
    mockStudentsFindOne.mockReturnValue({ lean: jest.fn().mockResolvedValue(student) });
  }

  test('a changed admission number is saved through to the update', async () => {
    const student = makeStudent({ admissionNumber: 'ADM-001' });
    mockExistingStudent(student);
    mockStudentsExists.mockResolvedValueOnce(false); // ADM-999 is free
    mockStudentsFindOneAndUpdate.mockReturnValue({
      lean: jest.fn().mockResolvedValue({ ...student, admissionNumber: 'ADM-999' }),
    });

    const app = buildApp();
    const res = await supertest(app)
      .put('/api/students/stu_demo_001')
      .set('Authorization', 'Bearer fake-token')
      .send({ admissionNumber: 'ADM-999' });

    expect(res.status).toBe(200);
    const [, updateOp] = mockStudentsFindOneAndUpdate.mock.calls[0];
    expect(updateOp.$set.admissionNumber).toBe('ADM-999');
  });

  test('resending the SAME admission number is a no-op — no duplicate check, nothing written', async () => {
    const student = makeStudent({ admissionNumber: 'ADM-001' });
    mockExistingStudent(student);
    mockStudentsFindOneAndUpdate.mockReturnValue({ lean: jest.fn().mockResolvedValue(student) });

    const app = buildApp();
    const res = await supertest(app)
      .put('/api/students/stu_demo_001')
      .set('Authorization', 'Bearer fake-token')
      .send({ admissionNumber: 'ADM-001', firstName: 'Jane' }); // form always resends the current value

    expect(res.status).toBe(200);
    expect(mockStudentsExists).not.toHaveBeenCalled();
    const [, updateOp] = mockStudentsFindOneAndUpdate.mock.calls[0];
    expect(updateOp.$set).not.toHaveProperty('admissionNumber');
  });

  test('rejects a change to an admission number already used by another student', async () => {
    mockExistingStudent(makeStudent({ admissionNumber: 'ADM-001' }));
    mockStudentsExists.mockResolvedValueOnce(true); // ADM-999 already taken

    const app = buildApp();
    const res = await supertest(app)
      .put('/api/students/stu_demo_001')
      .set('Authorization', 'Bearer fake-token')
      .send({ admissionNumber: 'ADM-999' });

    expect(res.status).toBe(409);
    expect(mockStudentsFindOneAndUpdate).not.toHaveBeenCalled();
  });

  test('rejects blanking out the admission number', async () => {
    mockExistingStudent(makeStudent({ admissionNumber: 'ADM-001' }));

    const app = buildApp();
    const res = await supertest(app)
      .put('/api/students/stu_demo_001')
      .set('Authorization', 'Bearer fake-token')
      .send({ admissionNumber: '   ' });

    expect(res.status).toBe(400);
    expect(mockStudentsFindOneAndUpdate).not.toHaveBeenCalled();
  });
});

/* ══════════════════════════════════════════════════════════════
   Medical Centre milestone 2 — disabilities/notes fields,
   Parent Medical Consent stamping, legacy medicalNotes mirroring
══════════════════════════════════════════════════════════════ */
describe('PUT /api/students/:id — disabilities and notes', () => {
  test('both persist through to the update', async () => {
    const student = makeStudent();
    mockStudentsFindOne.mockReturnValue({ lean: jest.fn().mockResolvedValue(student) });
    mockStudentsFindOneAndUpdate.mockReturnValue({ lean: jest.fn().mockResolvedValue(student) });

    const app = buildApp();
    await supertest(app)
      .put('/api/students/stu_demo_001')
      .set('Authorization', 'Bearer fake-token')
      .send({ medical: { disabilities: 'Wheelchair access needed', notes: 'Prefers ground-floor classrooms' } });

    const [, updateOp] = mockStudentsFindOneAndUpdate.mock.calls[0];
    expect(updateOp.$set.medical.disabilities).toBe('Wheelchair access needed');
    expect(updateOp.$set.medical.notes).toBe('Prefers ground-floor classrooms');
  });
});

describe('PUT /api/students/:id — critical alert flags (Medical Centre milestone 4)', () => {
  test('severeAllergy/hasAsthma/hasEpilepsy/otherCriticalAlert all persist through to the update', async () => {
    const student = makeStudent();
    mockStudentsFindOne.mockReturnValue({ lean: jest.fn().mockResolvedValue(student) });
    mockStudentsFindOneAndUpdate.mockReturnValue({ lean: jest.fn().mockResolvedValue(student) });

    const app = buildApp();
    await supertest(app)
      .put('/api/students/stu_demo_001')
      .set('Authorization', 'Bearer fake-token')
      .send({ medical: { severeAllergy: true, hasAsthma: true, hasEpilepsy: false, otherCriticalAlert: 'Cardiac condition' } });

    const [, updateOp] = mockStudentsFindOneAndUpdate.mock.calls[0];
    expect(updateOp.$set.medical).toEqual(expect.objectContaining({
      severeAllergy: true, hasAsthma: true, hasEpilepsy: false, otherCriticalAlert: 'Cardiac condition',
    }));
  });
});

describe('PUT /api/students/:id — Parent Medical Consent stamping', () => {
  test('recording consent for the first time stamps recordedAt/recordedBy from the server, not the client', async () => {
    const student = makeStudent({ medical: {} }); // no prior consent
    mockStudentsFindOne.mockReturnValue({ lean: jest.fn().mockResolvedValue(student) });
    mockStudentsFindOneAndUpdate.mockReturnValue({ lean: jest.fn().mockResolvedValue(student) });

    const app = buildApp();
    await supertest(app)
      .put('/api/students/stu_demo_001')
      .set('Authorization', 'Bearer fake-token')
      // client sends a spoofed recordedBy — must be ignored, MedicalInfoSchema doesn't declare it
      .send({ medical: { parentConsentGiven: true, parentConsentRecordedBy: 'usr_attacker' } });

    const [, updateOp] = mockStudentsFindOneAndUpdate.mock.calls[0];
    expect(updateOp.$set.medical.parentConsentGiven).toBe(true);
    expect(updateOp.$set.medical.parentConsentRecordedBy).toBe('usr_test_001'); // the authenticated actor, not the spoofed value
    expect(updateOp.$set.medical.parentConsentRecordedAt).toEqual(expect.any(String));
  });

  test('an unrelated edit (e.g. allergies) does not touch an already-recorded consent timestamp', async () => {
    const student = makeStudent({
      medical: { parentConsentGiven: true, parentConsentRecordedAt: '2026-01-01T00:00:00.000Z', parentConsentRecordedBy: 'usr_nurse_001' },
    });
    mockStudentsFindOne.mockReturnValue({ lean: jest.fn().mockResolvedValue(student) });
    mockStudentsFindOneAndUpdate.mockReturnValue({ lean: jest.fn().mockResolvedValue(student) });

    const app = buildApp();
    await supertest(app)
      .put('/api/students/stu_demo_001')
      .set('Authorization', 'Bearer fake-token')
      .send({ medical: { allergies: 'Updated allergy note' } }); // parentConsentGiven not sent at all

    const [, updateOp] = mockStudentsFindOneAndUpdate.mock.calls[0];
    expect(updateOp.$set.medical.allergies).toBe('Updated allergy note');
    // parentConsentGiven wasn't part of this edit's payload, so the stamping
    // branch never runs — the previously-recorded metadata is simply absent
    // from this $set, leaving whatever's already in the DB untouched.
    expect(updateOp.$set.medical.parentConsentRecordedAt).toBeUndefined();
  });

  test('re-sending the SAME consent value does not re-stamp recordedAt', async () => {
    const student = makeStudent({
      medical: { parentConsentGiven: true, parentConsentRecordedAt: '2026-01-01T00:00:00.000Z', parentConsentRecordedBy: 'usr_nurse_001' },
    });
    mockStudentsFindOne.mockReturnValue({ lean: jest.fn().mockResolvedValue(student) });
    mockStudentsFindOneAndUpdate.mockReturnValue({ lean: jest.fn().mockResolvedValue(student) });

    const app = buildApp();
    await supertest(app)
      .put('/api/students/stu_demo_001')
      .set('Authorization', 'Bearer fake-token')
      .send({ medical: { parentConsentGiven: true } }); // same value as already on file

    const [, updateOp] = mockStudentsFindOneAndUpdate.mock.calls[0];
    expect(updateOp.$set.medical.parentConsentRecordedAt).toBe('2026-01-01T00:00:00.000Z');
    expect(updateOp.$set.medical.parentConsentRecordedBy).toBe('usr_nurse_001');
  });
});

describe('POST /api/students — legacy medicalNotes mirrors into medical.notes', () => {
  test('a new student with medicalNotes but no medical.notes gets it mirrored', async () => {
    mockStudentsCreate.mockResolvedValue({ toObject: () => makeStudent() });

    const app = buildApp();
    await supertest(app)
      .post('/api/students')
      .set('Authorization', 'Bearer fake-token')
      .send({ firstName: 'Alice', lastName: 'Wanjiku', gender: 'female', status: 'active', medicalNotes: 'Allergic to peanuts' });

    const createArg = mockStudentsCreate.mock.calls[0][0];
    expect(createArg.medical.notes).toBe('Allergic to peanuts');
    expect(createArg.medicalNotes).toBe('Allergic to peanuts'); // legacy field itself is untouched
  });

  test('an explicit medical.notes wins over medicalNotes — no silent overwrite', async () => {
    mockStudentsCreate.mockResolvedValue({ toObject: () => makeStudent() });

    const app = buildApp();
    await supertest(app)
      .post('/api/students')
      .set('Authorization', 'Bearer fake-token')
      .send({
        firstName: 'Alice', lastName: 'Wanjiku', gender: 'female', status: 'active',
        medicalNotes: 'Legacy note', medical: { notes: 'Deliberately different note' },
      });

    const createArg = mockStudentsCreate.mock.calls[0][0];
    expect(createArg.medical.notes).toBe('Deliberately different note');
  });
});

/* ══════════════════════════════════════════════════════════════
   POST /api/students/bulk-portal-accounts (2026-09 — "all" mode)
   Requested directly, for onboarding a school whose students were just
   imported: "bulk reset to be done to all users when onboarding...
   instead of activating per user." The explicit-studentIds path already
   existed (an admin manually selects students); this adds a one-request
   "every eligible student" mode so a school doesn't need to page
   through hundreds of rows checking boxes. Same eligibility rule
   either way, and an already-active account is still never touched.
══════════════════════════════════════════════════════════════ */
describe('POST /api/students/bulk-portal-accounts', () => {
  test('explicit studentIds — creates a new portal account and returns the one-time credential', async () => {
    mockStudentsFind.mockReturnValue({
      lean: jest.fn().mockResolvedValue([makeStudent({ admissionNumber: 'ADM-100', hasPortalAccount: false })]),
    });

    const app = buildApp();
    const res = await supertest(app)
      .post('/api/students/bulk-portal-accounts')
      .set('Authorization', 'Bearer fake-token')
      .send({ studentIds: ['stu_demo_001'] });

    expect(res.status).toBe(200);
    expect(res.body.data.created).toBe(1);
    expect(res.body.data.credentials).toHaveLength(1);
    expect(res.body.data.credentials[0].username).toBe('adm-100');
    expect(mockUsersCreate).toHaveBeenCalledTimes(1);
    // studentsCollection flagged so it's never picked up again
    expect(mockStudentsUpdateOne).toHaveBeenCalledWith(
      expect.objectContaining({ _id: '507f1f77bcf86cd799439011' }),
      { $set: expect.objectContaining({ hasPortalAccount: true }) },
    );
  });

  test('explicit studentIds — a student who already has a portal account is skipped, not reset', async () => {
    mockStudentsFind.mockReturnValue({
      lean: jest.fn().mockResolvedValue([makeStudent({ admissionNumber: 'ADM-100', hasPortalAccount: true })]),
    });

    const app = buildApp();
    const res = await supertest(app)
      .post('/api/students/bulk-portal-accounts')
      .set('Authorization', 'Bearer fake-token')
      .send({ studentIds: ['stu_demo_001'] });

    expect(res.status).toBe(200);
    expect(res.body.data.created).toBe(0);
    expect(res.body.data.skipped).toBe(1);
    expect(mockUsersCreate).not.toHaveBeenCalled();
  });

  test('all:true — queries for every eligible student instead of requiring an explicit list', async () => {
    mockStudentsFind.mockReturnValue({
      lean: jest.fn().mockResolvedValue([
        makeStudent({ id: 'stu_a', admissionNumber: 'ADM-A', hasPortalAccount: false }),
        makeStudent({ id: 'stu_b', admissionNumber: 'ADM-B', hasPortalAccount: false }),
      ]),
    });

    const app = buildApp();
    const res = await supertest(app)
      .post('/api/students/bulk-portal-accounts')
      .set('Authorization', 'Bearer fake-token')
      .send({ all: true });

    expect(res.status).toBe(200);
    expect(res.body.data.created).toBe(2);
    expect(res.body.data.eligible).toBe(2);
    // The eligibility filter itself — never touches withdrawn/graduated/
    // transferred, already-active, or admission-number-less students.
    const filterArg = mockStudentsFind.mock.calls[0][0];
    expect(filterArg).toMatchObject({
      schoolId: 'school_test_001',
      status: { $nin: ['inactive', 'withdrawn', 'graduated', 'transferred'] },
      hasPortalAccount: { $ne: true },
    });
  });

  test('all:true — refuses when more than 1000 students are eligible, rather than risking a slow/partial request', async () => {
    const many = Array.from({ length: 1001 }, (_, i) => makeStudent({ id: `stu_${i}`, admissionNumber: `ADM-${i}` }));
    mockStudentsFind.mockReturnValue({ lean: jest.fn().mockResolvedValue(many) });

    const app = buildApp();
    const res = await supertest(app)
      .post('/api/students/bulk-portal-accounts')
      .set('Authorization', 'Bearer fake-token')
      .send({ all: true });

    expect(res.status).toBe(400);
    expect(mockUsersCreate).not.toHaveBeenCalled();
  });

  test('rejects a request with neither studentIds nor all:true', async () => {
    const app = buildApp();
    const res = await supertest(app)
      .post('/api/students/bulk-portal-accounts')
      .set('Authorization', 'Bearer fake-token')
      .send({});

    expect(res.status).toBe(400);
  });

  /* Reported directly: bulk actions only ever read student.parentEmail —
     the legacy single-guardian field — so a student whose guardian was
     only entered via Mother's/Father's own email (the 2026-09 guardian
     split) was silently invisible to every bulk action, even though their
     single-student profile offered to create that exact account.
     Confirmed live: 111 active students at one school alone. */
  test('a student with only a Mother\'s email (no legacy parentEmail) still gets her portal account created', async () => {
    mockStudentsFind.mockReturnValue({
      lean: jest.fn().mockResolvedValue([
        makeStudent({ hasPortalAccount: true, motherEmail: 'mum@example.com', motherName: 'Mum Doe' }),
      ]),
    });

    const app = buildApp();
    const res = await supertest(app)
      .post('/api/students/bulk-portal-accounts')
      .set('Authorization', 'Bearer fake-token')
      .send({ studentIds: ['stu_demo_001'] });

    expect(res.status).toBe(200);
    expect(res.body.data.parentsCreated).toBe(1);
    expect(mockUsersCreate).toHaveBeenCalledWith(expect.objectContaining({ role: 'parent', email: 'mum@example.com', name: 'Mum Doe' }));
    expect(mockStudentsUpdateOne).toHaveBeenCalledWith(
      expect.objectContaining({ _id: '507f1f77bcf86cd799439011' }),
      { $set: expect.objectContaining({ hasMotherAccount: true }) },
    );
  });

  test('a student with BOTH Mother\'s and Father\'s email gets two independent accounts, not one overwriting the other', async () => {
    mockStudentsFind.mockReturnValue({
      lean: jest.fn().mockResolvedValue([
        makeStudent({
          hasPortalAccount: true,
          motherEmail: 'mum@example.com', motherName: 'Mum Doe',
          fatherEmail: 'dad@example.com', fatherName: 'Dad Doe',
        }),
      ]),
    });

    const app = buildApp();
    const res = await supertest(app)
      .post('/api/students/bulk-portal-accounts')
      .set('Authorization', 'Bearer fake-token')
      .send({ studentIds: ['stu_demo_001'] });

    expect(res.status).toBe(200);
    expect(res.body.data.parentsCreated).toBe(2);
    expect(mockUsersCreate).toHaveBeenCalledWith(expect.objectContaining({ email: 'mum@example.com' }));
    expect(mockUsersCreate).toHaveBeenCalledWith(expect.objectContaining({ email: 'dad@example.com' }));
    expect(mockStudentsUpdateOne).toHaveBeenCalledWith(
      expect.anything(), { $set: expect.objectContaining({ hasMotherAccount: true }) },
    );
    expect(mockStudentsUpdateOne).toHaveBeenCalledWith(
      expect.anything(), { $set: expect.objectContaining({ hasFatherAccount: true }) },
    );
    // Neither guardian's credentials silently overwrite the other's row.
    expect(res.body.data.credentials).toHaveLength(2);
  });
});
