/* ============================================================
   POST /api/teachers — shared staff-record contract
   (server/utils/staff-record.js, also used by HR recruitment's
   create-and-hire endpoint)

   Code review R3: the duplicate-email check must be case-insensitive,
   matching the link path's email comparison, so "John@School.com"
   and "john@school.com" are treated as the same person and the route
   answers 409 with the existing record instead of creating a duplicate.

   All DB calls are mocked — no MongoDB required.
   ============================================================ */

jest.mock('../../middleware/rbac', () => ({ rbac: () => (_req, _res, next) => next() }));
jest.mock('../../middleware/plan', () => ({ planGate: () => (_req, _res, next) => next() }));
jest.mock('../../middleware/module-gate', () => ({ moduleGate: () => (_req, _res, next) => next() }));
jest.mock('../../middleware/auth', () => ({
  authMiddleware: (req, _res, next) => { req.jwtUser = mockJwtUser; next(); },
}));
jest.mock('../../utils/token-version', () => ({ revokeUserTokens: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../../utils/counters', () => ({ nextStaffId: jest.fn().mockResolvedValue('STF-0007') }));

const SCHOOL_ID = 'sch_demo_001';
let mockJwtUser;
let mockTeachers;
let mockUsers;

function mockChain(result) {
  const c = { select: () => c, lean: () => Promise.resolve(result) };
  return c;
}
function mockMatches(doc, filter) {
  return Object.entries(filter).every(([k, v]) => {
    if (v instanceof RegExp) return v.test(String(doc[k] ?? ''));
    if (v && typeof v === 'object' && '$ne' in v) return doc[k] !== v.$ne;
    return doc[k] === v;
  });
}

jest.mock('../../utils/model', () => ({
  _model: jest.fn((col) => {
    if (col === 'schools') return { findOne: () => mockChain({ id: SCHOOL_ID, staffResponsibilities: [] }) };
    return { findOne: () => mockChain(null) };
  }),
}));

jest.mock('../../utils/tenant-model', () => ({
  tenantContext: (req) => ({ schoolId: req.jwtUser.schoolId }),
  tenantModel: jest.fn((col) => {
    if (col === 'teachers') {
      return {
        findOne: (filter) => mockChain(mockTeachers.find(d => mockMatches(d, filter)) ?? null),
        create: jest.fn(async (doc) => { const d = { ...doc, toObject: () => d }; mockTeachers.push(d); return d; }),
      };
    }
    if (col === 'users') {
      return { findOne: (filter) => mockChain(mockUsers.find(d => mockMatches(d, filter)) ?? null) };
    }
    return { findOne: () => mockChain(null), create: jest.fn() };
  }),
}));

const express   = require('express');
const supertest = require('supertest');
const teachersRouter = require('../../routes/teachers');

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/teachers', teachersRouter);
  return app;
}

const BASE_BODY = { firstName: 'Angela', lastName: 'Gitau', email: 'angela.gitau@trinitas.example' };

beforeEach(() => {
  jest.clearAllMocks();
  mockJwtUser = { userId: 'usr_hr_001', schoolId: SCHOOL_ID, role: 'hr', roles: ['hr'] };
  mockTeachers = [];
  mockUsers = [];
});

describe('POST /api/teachers — shared staff-record contract', () => {
  test('creates a staff record with the shared helper fields', async () => {
    mockUsers = [{ id: 'usr_active', schoolId: SCHOOL_ID, email: BASE_BODY.email, isActive: true }];
    const res = await supertest(buildApp()).post('/api/teachers').send(BASE_BODY);
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({
      schoolId: SCHOOL_ID, staffId: 'STF-0007', userId: 'usr_active', createdBy: 'usr_hr_001',
    });
    expect(res.body.data.id).toMatch(/^[0-9a-f-]{36}$/);
  });

  test('duplicate email is case-insensitive and returns 409', async () => {
    mockTeachers = [{
      id: 'staff_existing', schoolId: SCHOOL_ID, staffId: 'STF-0001',
      firstName: 'Angela', lastName: 'Gitau', email: 'Angela.Gitau@Trinitas.Example',
    }];
    const res = await supertest(buildApp()).post('/api/teachers').send(BASE_BODY);
    expect(res.status).toBe(409);
    expect(res.body.error.message).toMatch(/already exists/i);
    expect(mockTeachers).toHaveLength(1);
  });

  test('an invalid extraRoles value is still rejected (422)', async () => {
    const res = await supertest(buildApp()).post('/api/teachers').send({ ...BASE_BODY, extraRoles: ['not_a_real_role'] });
    expect(res.status).toBe(422);
    expect(mockTeachers).toHaveLength(0);
  });
});
