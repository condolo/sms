/* ============================================================
   Subject comments go with the marks right (v5.303.0).
   A role may save a subject comment with grades:create (the marks
   right) OR report_cards:update; neither -> 403. Which subject and
   stream is still decided by the teaching assignment.

   Fixture:
     stu1 is in stream st_A, stu2 in stream st_B (both class c8a).
     t1 teaches Biology in st_A only.
   ============================================================ */
'use strict';

const SCHOOL = 'school_A';

let mockUser = null;
let mockFormStreamIds = [];
const mockAuditLog = jest.fn();
let mockPerms = {};
jest.mock('../../middleware/auth', () => ({
  authMiddleware: (req, _res, next) => { req.jwtUser = { ...mockUser }; next(); },
}));
// The permission stub below answers from mockPerms the way the real
// middleware answers from role_permissions: next() when granted, a 403
// through res when not.
jest.mock('../../middleware/rbac', () => ({
  rbac: (mod, action) => (_req, res, next) => (
    (mockPerms[mod] || []).includes(action)
      ? next()
      : res.status(403).json({ success: false, error: { code: 'FORBIDDEN', message: `Your role does not have '${action}' permission on '${mod}'` } })
  ),
  hasExplicitSubGrant: jest.fn(async () => false),
  hasPermission: jest.fn(async () => false),
}));
jest.mock('../../middleware/plan', () => ({ planGate: () => (_req, _res, next) => next() }));
jest.mock('../../middleware/module-gate', () => ({ moduleGate: () => (_req, _res, next) => next() }));
jest.mock('../../services/audit', () => ({ log: (...args) => mockAuditLog(...args) }));
jest.mock('../../utils/notify-students', () => ({ notifyGuardiansForStudents: jest.fn() }));
jest.mock('../../utils/email', () => ({}));
jest.mock('../../utils/scopeEngine', () => ({
  resolveHomeroomStreamIds: async () => mockFormStreamIds,
}));

let mockDb = {};
function matches(doc, filter) {
  return Object.entries(filter || {}).every(([k, v]) => {
    if (k === '$or') return v.some(sub => matches(doc, sub));
    if (k === '$and') return v.every(sub => matches(doc, sub));
    const val = doc[k];
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      if ('$in' in v) return v.$in.some(x => x === val || (x == null && val == null));
      if ('$exists' in v) return (val !== undefined) === v.$exists;
    }
    if (v === null) return val == null;
    // Mongo's implicit array-contains-scalar: a doc field that's an array
    // matches a scalar filter value when the array contains it — needed
    // for resolveRcTemplate's `classIds: classId` lookup (classIds is an
    // array field, queried with the single classId to check).
    if (Array.isArray(val)) return val.includes(v);
    return val === v;
  });
}
function setPath(obj, path, value) {
  const parts = path.split('.');
  let cur = obj;
  for (const p of parts.slice(0, -1)) { cur[p] = cur[p] ?? {}; cur = cur[p]; }
  cur[parts[parts.length - 1]] = value;
}
function makeStore(col) {
  const rows = () => (mockDb[col] = mockDb[col] || []);
  const chain = (result) => {
    const c = { sort: () => c, select: () => c, lean: () => Promise.resolve(result) };
    return c;
  };
  return {
    find: (f) => chain(rows().filter(d => matches(d, f))),
    findOne: (f) => chain(rows().find(d => matches(d, f)) ?? null),
    findOneAndUpdate: (f, update) => {
      let doc = rows().find(d => matches(d, f));
      if (!doc) { doc = { ...f }; rows().push(doc); }
      for (const [path, value] of Object.entries(update.$set || {})) setPath(doc, path, value);
      return chain(doc);
    },
    create: async (d) => { rows().push(d); return d; },
    // GET /draft-comments?classId= resolves the roster via students.distinct('id', ...)
    // rather than trusting a draft doc's own (possibly stale) classId field.
    distinct: async (field, f) => [...new Set(rows().filter(d => matches(d, f)).map(d => d[field]))],
  };
}
jest.mock('../../utils/tenant-model', () => {
  const actual = jest.requireActual('../../utils/tenant-model');
  return { ...actual, tenantModel: (col) => global.__store(col) };
});
beforeAll(() => { global.__store = makeStore; });

const express = require('express');
const supertest = require('supertest');
const reportCardsRouter = require('../../routes/report-cards');

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/report-cards', reportCardsRouter);
  return app;
}

const TEACHER = { userId: 't1', schoolId: SCHOOL, role: 'teacher', roles: ['teacher'] };


beforeEach(() => {
  mockUser = { ...TEACHER };
  mockFormStreamIds = ['st_A'];
  mockPerms = {};
  mockDb = {
    students: [
      { id: 'stu1', schoolId: SCHOOL, classId: 'c8a', streamId: 'st_A' },
      { id: 'stu2', schoolId: SCHOOL, classId: 'c8a', streamId: 'st_B' },
    ],
    teaching_assignments: [
      { schoolId: SCHOOL, teacherId: 't1', classId: 'c8a', subjectId: 'bio', streamId: 'st_A' },
    ],
    class_subjects: [
      { schoolId: SCHOOL, classId: 'c8a', subjectId: 'bio', isCompulsoryForClass: true },
    ],
    mark_submissions: [],
    report_card_draft_comments: [],
  };
});

const subjectUrl = (studentId, subjectId) => `/api/report-cards/draft-comments/${studentId}/subject/${subjectId}`;
const saved = (studentId) => mockDb.report_card_draft_comments.find(d => d.studentId === studentId)?.subjectComments?.bio;

describe('subject comment permission — the marks right is enough', () => {
  test('a Co-Teacher-style role (grades create, report_cards read only) can save for a subject it teaches', async () => {
    mockUser = { ...TEACHER, role: 'co_teacher', roles: ['co_teacher'] };
    mockPerms = { grades: ['read', 'create', 'update'], report_cards: ['read'] };
    const res = await supertest(buildApp()).put(subjectUrl('stu1', 'bio')).send({ termNumber: 3, comment: 'Good effort.' });
    expect(res.status).toBe(200);
    expect(saved('stu1')).toBe('Good effort.');
  });

  test('a role with report_cards update but no grades create still can (nothing lost)', async () => {
    mockPerms = { grades: ['read'], report_cards: ['read', 'update'] };
    const res = await supertest(buildApp()).put(subjectUrl('stu1', 'bio')).send({ termNumber: 3, comment: 'Kept.' });
    expect(res.status).toBe(200);
    expect(saved('stu1')).toBe('Kept.');
  });

  test('the Teacher role (both rights) can save', async () => {
    mockPerms = { grades: ['read', 'create', 'update', 'delete'], report_cards: ['read', 'create', 'update', 'delete'] };
    const res = await supertest(buildApp()).put(subjectUrl('stu1', 'bio')).send({ termNumber: 3, comment: 'Both.' });
    expect(res.status).toBe(200);
  });

  test('a role with neither right is refused with a clear message and nothing is written', async () => {
    mockPerms = { grades: ['read'], report_cards: ['read'] };
    const res = await supertest(buildApp()).put(subjectUrl('stu1', 'bio')).send({ termNumber: 3, comment: 'No.' });
    expect(res.status).toBe(403);
    expect(res.body.error.message).toMatch(/enter marks/i);
    expect(saved('stu1')).toBeUndefined();
  });

  test('the marks right does not widen which subject: another stream is still refused', async () => {
    mockPerms = { grades: ['read', 'create'], report_cards: ['read'] };
    const res = await supertest(buildApp()).put(subjectUrl('stu2', 'bio')).send({ termNumber: 3, comment: 'Wrong stream.' });
    expect(res.status).toBe(403);
    expect(saved('stu2')).toBeUndefined();
  });

  test('the class-teacher remark route keeps its own report_cards update rule', async () => {
    mockPerms = { grades: ['read', 'create'], report_cards: ['read'] };
    const res = await supertest(buildApp()).put('/api/report-cards/draft-comments/stu1').send({ termNumber: 3, classTeacherRemark: 'Hi' });
    expect(res.status).toBe(403);
  });
});
