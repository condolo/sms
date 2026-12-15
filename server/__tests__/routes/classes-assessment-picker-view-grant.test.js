/* ============================================================
   GET /api/classes?assessmentScope=true — the Markbook class picker
   with the view-only "View Whole-School Mark List" grant (v5.300.0)

   Found live at Trinitas: the teacher role had
   reports__mark_list_school_wide: ['read'] ticked, which made the
   Markbook class list show every class in the school, unlike the
   register, although a teacher can enter marks only for their own.
   The picker now follows the caller's teaching assignments unless they
   hold the 'update' level, a floor role, or have no assignments at all.

   scopeMiddleware/ScopeEngine are exercised for real.
   All DB calls are mocked — no MongoDB required.
   ============================================================ */
'use strict';

const SCHOOL = 'school_picker';

function mockChainArr(arr) {
  const c = { sort: () => c, skip: () => c, limit: () => c, select: () => c, lean: () => Promise.resolve(arr) };
  return c;
}
function mockChainObj(obj) {
  const c = { select: () => c, lean: () => Promise.resolve(obj) };
  return c;
}
function mockMatches(doc, filter) {
  return Object.entries(filter || {}).every(([k, v]) => {
    if (k === '$and') return v.every(f => mockMatches(doc, f));
    if (k === '$or') return v.some(f => mockMatches(doc, f));
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      if ('$in' in v) return v.$in.includes(doc[k]);
      return true;
    }
    return doc[k] === v;
  });
}
function mockColl(seed = []) {
  const docs = [...seed];
  return {
    find:           jest.fn(f => mockChainArr(docs.filter(d => mockMatches(d, f)))),
    findOne:        jest.fn(f => mockChainObj(docs.find(d => mockMatches(d, f)) || null)),
    countDocuments: jest.fn(f => Promise.resolve(docs.filter(d => mockMatches(d, f)).length)),
    aggregate:      jest.fn(() => Promise.resolve([])),
  };
}

let mockJwtUser;
let mockGrants = {};
jest.mock('../../middleware/auth', () => ({
  authMiddleware: (req, _res, next) => { req.jwtUser = mockJwtUser; next(); },
}));
jest.mock('../../middleware/rbac', () => ({
  rbac: () => (_req, _res, next) => next(),
  hasExplicitSubGrant: async (_req, mod, sub, action) => (mockGrants[`${mod}__${sub}`] || []).includes(action),
}));
jest.mock('../../middleware/plan', () => ({ planGate: () => (_req, _res, next) => next() }));
jest.mock('../../middleware/module-gate', () => ({ moduleGate: () => (_req, _res, next) => next() }));
jest.mock('../../utils/resolveTeacher', () => ({ resolveTeacher: jest.fn(() => Promise.resolve(null)) }));

let mockClasses, mockStreams, mockTA;
jest.mock('../../utils/model', () => ({
  _model: jest.fn(c => {
    if (c === 'teaching_assignments') return mockTA;
    return { find: jest.fn(() => mockChainArr([])), findOne: jest.fn(() => mockChainObj(null)) };
  }),
}));
jest.mock('../../utils/tenant-model', () => ({
  tenantContext: req => ({ schoolId: req.jwtUser.schoolId }),
  tenantModel: c => {
    if (c === 'classes') return mockClasses;
    if (c === 'streams') return mockStreams;
    return mockColl([]);
  },
}));

const express       = require('express');
const supertest     = require('supertest');
const classesRouter = require('../../routes/classes');

function app() {
  const a = express();
  a.use(express.json());
  a.use('/api/classes', classesRouter);
  return a;
}

let n = 0;
function as(role, assignments = []) {
  const userId = `usr_${role}_${++n}`; // fresh id per test: scope is cached per user
  mockJwtUser = { userId, schoolId: SCHOOL, role, roles: [role] };
  mockTA = mockColl(assignments.map(a => ({ schoolId: SCHOOL, teacherId: userId, ...a })));
}
const names = res => res.body.data.map(c => c.name).sort();

beforeEach(() => {
  mockGrants = {};
  mockClasses = mockColl([
    { id: 'cls_demo', schoolId: SCHOOL, name: 'Demo Class' },
    { id: 'cls_kg',   schoolId: SCHOOL, name: 'KG' },
    { id: 'cls_y1',   schoolId: SCHOOL, name: 'Year 1' },
  ]);
  mockStreams = mockColl([
    { id: 'strm_emerald', schoolId: SCHOOL, classId: 'cls_kg', name: 'EMERALD' },
    { id: 'strm_ruby',    schoolId: SCHOOL, classId: 'cls_kg', name: 'RUBY' },
  ]);
});

const BETH = [
  { classId: 'cls_kg', subjectId: 'sub_math', streamId: 'strm_emerald' },
  { classId: 'cls_kg', subjectId: 'sub_culture', streamId: null },
];

describe('Markbook class picker', () => {
  test('teacher with the view-only school-wide grant sees only their own classes, like the register', async () => {
    mockGrants = { reports__mark_list_school_wide: ['read'] };
    as('teacher', BETH);
    const res = await supertest(app()).get('/api/classes?assessmentScope=true');
    expect(res.status).toBe(200);
    expect(names(res)).toEqual(['KG']);
  });

  test('a stream-only assignment still lists its parent class', async () => {
    mockGrants = { reports__mark_list_school_wide: ['read'] };
    as('teacher', [BETH[0]]);
    const res = await supertest(app()).get('/api/classes?assessmentScope=true');
    expect(names(res)).toEqual(['KG']);
  });

  test('teacher with no grant: own classes (unchanged)', async () => {
    as('teacher', BETH);
    const res = await supertest(app()).get('/api/classes?assessmentScope=true');
    expect(names(res)).toEqual(['KG']);
  });

  test('the edit level of the grant still lists every class (exams officer, 0580f48)', async () => {
    mockGrants = { reports__mark_list_school_wide: ['read', 'update'] };
    as('teacher', BETH);
    const res = await supertest(app()).get('/api/classes?assessmentScope=true');
    expect(names(res)).toEqual(['Demo Class', 'KG', 'Year 1']);
  });

  test('view-only grant with no teaching assignments still lists every class', async () => {
    mockGrants = { reports__mark_list_school_wide: ['read'] };
    as('exams_officer', []);
    const res = await supertest(app()).get('/api/classes?assessmentScope=true');
    expect(names(res)).toEqual(['Demo Class', 'KG', 'Year 1']);
  });

  test('a floor role (admin) still lists every class', async () => {
    as('admin', BETH);
    const res = await supertest(app()).get('/api/classes?assessmentScope=true');
    expect(names(res)).toEqual(['Demo Class', 'KG', 'Year 1']);
  });
});
