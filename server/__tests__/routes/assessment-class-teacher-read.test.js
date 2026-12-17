/* ============================================================
   server/routes/assessment.js — a class teacher reads every subject for
   their own stream (v5.315.3)

   Reported live (Mascit, 2026-12-17, with a screenshot): the 9A class
   teacher opened a 9A student's report card and every subject she does not
   teach showed "—" in every assessment column, with only the average
   filled in. The averages come from report generation (every subject);
   the columns come from GET /assessment/marks, which narrowed a teacher
   to the subjects they teach. The class teacher now also reads every
   subject's marks for their own stream there, and on GET /report for a
   student in their stream. Writing is unchanged.

   All DB calls are mocked — no MongoDB required.
   ============================================================ */
'use strict';

const SCHOOL = 'school_test_001';

jest.mock('../../middleware/auth', () => ({
  authMiddleware: (req, _res, next) => { req.jwtUser = mockJwtUser; next(); },
}));
jest.mock('../../middleware/rbac', () => ({ rbac: () => (_req, _res, next) => next() }));
jest.mock('../../middleware/plan', () => ({ planGate: () => (_req, _res, next) => next() }));
jest.mock('../../middleware/module-gate', () => ({ moduleGate: () => (_req, _res, next) => next(), invalidateModuleConfigCache: jest.fn() }));
// Controlled req.scope, same convention as assessment-analytics.test.js.
jest.mock('../../middleware/scopeMiddleware', () => ({ scopeMiddleware: (req, _res, next) => { req.scope = mockScope; next(); } }));
jest.mock('../../utils/archival', () => ({ isYearArchived: jest.fn().mockResolvedValue(false), firstArchivedYear: jest.fn().mockResolvedValue(null) }));
jest.mock('../../utils/email', () => ({}));

let mockJwtUser;
let mockScope; // null = unrestricted; {level, classIds, subjectIds, streamIds, unrestrictedModules} = scoped
let mockMarkDocs;
let mockAssignments = [];
let mockStudentDoc;

function mockChainArr(arr) { return { sort: () => mockChainArr(arr), select: () => mockChainArr(arr), limit: () => mockChainArr(arr), lean: () => Promise.resolve(arr) }; }
function mockChainObj(obj) { return { select: () => mockChainObj(obj), lean: () => Promise.resolve(obj) }; }
function mockMatchesFilter(doc, filter) {
  return Object.entries(filter || {}).every(([k, v]) => {
    if (k === '$or') return v.some(sub => mockMatchesFilter(doc, sub));
    if (k === '$and') return v.every(sub => mockMatchesFilter(doc, sub));
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      if ('$in' in v) return v.$in.includes(doc[k]);
      if ('$exists' in v) {
        const has = Object.prototype.hasOwnProperty.call(doc, k) && doc[k] !== undefined;
        return v.$exists ? has : !has;
      }
      return true;
    }
    return doc[k] === v;
  });
}
function mockCollection(seed = []) {
  return {
    find:    jest.fn((filter) => mockChainArr(filter ? seed.filter(d => mockMatchesFilter(d, filter)) : seed)),
    findOne: jest.fn((filter) => mockChainObj(seed.find(d => mockMatchesFilter(d, filter)) ?? null)),
    create:  jest.fn((doc) => Promise.resolve(doc)),
  };
}

jest.mock('../../utils/model', () => ({ _model: jest.fn((c) => mockCollection(c === 'assessment_marks' ? mockMarkDocs : [])) }));
jest.mock('../../utils/tenant-model', () => ({
  tenantContext: (req) => ({ schoolId: req?.jwtUser?.schoolId ?? null }),
  tenantModel: (collection) => {
    if (collection === 'assessment_marks') return mockCollection(mockMarkDocs);
    if (collection === 'students')         return { find: jest.fn(() => mockChainArr([])), findOne: jest.fn(() => mockChainObj(mockStudentDoc)) };
    if (collection === 'teaching_assignments') return mockCollection(mockAssignments);
    return mockCollection([]);
  },
}));

const express          = require('express');
const supertest        = require('supertest');
const ScopeEngine      = require('../../utils/scopeEngine');
const assessmentRouter = require('../../routes/assessment');

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/assessment', assessmentRouter);
  return app;
}

const SCHOOL_CLASS = 'cls_Y9';
const S_9A = 'strm_9A';
const S_9B = 'strm_9B';
const mark = (id, studentId, streamId, subjectId) => ({ id, schoolId: SCHOOL, classId: SCHOOL_CLASS, streamId, studentId, subjectId, termNumber: 1, assessmentType: 'CA', instance: 1, rawScore: 70, isPublished: true });

let homeroomSpy;
beforeEach(() => {
  jest.clearAllMocks();
  mockJwtUser = { userId: 'usr_gathuu', schoolId: SCHOOL, role: 'teacher', roles: ['teacher'] };
  // She teaches Maths to the whole class, and is 9A's class teacher.
  mockAssignments = [{ schoolId: SCHOOL, teacherId: 'usr_gathuu', classId: SCHOOL_CLASS, subjectId: 'subj_math', streamId: null }];
  mockScope = { level: 'assigned', classIds: [SCHOOL_CLASS], subjectIds: ['subj_math'], streamIds: [], unrestrictedModules: [] };
  mockMarkDocs = [
    mark('m_9a_math', 'stu_pendo', S_9A, 'subj_math'),
    mark('m_9a_bio',  'stu_pendo', S_9A, 'subj_bio'),
    mark('m_9b_math', 'stu_anas',  S_9B, 'subj_math'),
    mark('m_9b_bio',  'stu_anas',  S_9B, 'subj_bio'),
  ];
  mockStudentDoc = null;
  homeroomSpy = jest.spyOn(ScopeEngine, 'resolveHomeroomStreamIds').mockResolvedValue([S_9A]);
});
afterEach(() => homeroomSpy.mockRestore());

describe('GET /api/assessment/marks — class teacher', () => {
  test('reads every subject for her own stream, and only her own subject elsewhere', async () => {
    const res = await supertest(buildApp()).get('/api/assessment/marks').query({ classId: SCHOOL_CLASS, termNumber: 1 });
    expect(res.status).toBe(200);
    expect(res.body.data.map(m => m.id).sort()).toEqual(['m_9a_bio', 'm_9a_math', 'm_9b_math']);
  });

  test('a teacher who is not a class teacher still reads only the subjects they teach', async () => {
    homeroomSpy.mockResolvedValue([]);
    const res = await supertest(buildApp()).get('/api/assessment/marks').query({ classId: SCHOOL_CLASS, termNumber: 1 });
    expect(res.body.data.map(m => m.id).sort()).toEqual(['m_9a_math', 'm_9b_math']);
  });

  test('the class teacher widening still honours the request (another class is not returned)', async () => {
    mockMarkDocs.push({ ...mark('m_other_class', 'stu_x', S_9A, 'subj_bio'), classId: 'cls_other' });
    const res = await supertest(buildApp()).get('/api/assessment/marks').query({ classId: SCHOOL_CLASS, termNumber: 1 });
    expect(res.body.data.map(m => m.id)).not.toContain('m_other_class');
  });

  test('management is unaffected (no homeroom lookup needed)', async () => {
    mockScope = null;
    mockJwtUser = { userId: 'usr_admin', schoolId: SCHOOL, role: 'admin', roles: ['admin'] };
    const res = await supertest(buildApp()).get('/api/assessment/marks').query({ classId: SCHOOL_CLASS });
    expect(homeroomSpy).not.toHaveBeenCalled();
    expect(res.body.data).toHaveLength(4);
  });
});

describe('GET /api/assessment/report — class teacher on a student profile', () => {
  test('her own stream\'s student: every subject is returned', async () => {
    mockStudentDoc = { classId: SCHOOL_CLASS, streamId: S_9A };
    const res = await supertest(buildApp()).get('/api/assessment/report').query({ studentId: 'stu_pendo' });
    expect(res.status).toBe(200);
    const subjects = res.body.data.students.find(s => s.studentId === 'stu_pendo').subjects.map(s => s.subjectId).sort();
    expect(subjects).toEqual(['subj_bio', 'subj_math']);
  });

  test('another stream\'s student: only the subjects she teaches', async () => {
    mockStudentDoc = { classId: SCHOOL_CLASS, streamId: S_9B };
    const res = await supertest(buildApp()).get('/api/assessment/report').query({ studentId: 'stu_anas' });
    expect(res.status).toBe(200);
    const subjects = res.body.data.students.find(s => s.studentId === 'stu_anas').subjects.map(s => s.subjectId);
    expect(subjects).toEqual(['subj_math']);
  });

  test('a class teacher with no teaching assignment in the class can still open her own student', async () => {
    mockScope = { level: 'assigned', classIds: [], subjectIds: [], streamIds: [], unrestrictedModules: [] };
    mockAssignments = [];
    mockStudentDoc = { classId: SCHOOL_CLASS, streamId: S_9A };
    const res = await supertest(buildApp()).get('/api/assessment/report').query({ studentId: 'stu_pendo' });
    expect(res.status).toBe(200);
  });

  test('but not a student outside her stream and her scope', async () => {
    mockScope = { level: 'assigned', classIds: [], subjectIds: [], streamIds: [], unrestrictedModules: [] };
    mockAssignments = [];
    mockStudentDoc = { classId: SCHOOL_CLASS, streamId: S_9B };
    const res = await supertest(buildApp()).get('/api/assessment/report').query({ studentId: 'stu_anas' });
    expect(res.status).toBe(403);
  });
});
