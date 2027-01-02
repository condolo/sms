/* ============================================================
   GET /api/class-subjects/enrollment-analytics

   New view: for every subject on a class's curriculum, how many of
   that class's active students are actually enrolled in it — a
   different axis from enrollment-warnings (per-STUDENT subject
   counts vs min/max rules). Exactly the shape of gap that hid 6
   students missing from a Kiswahili elective roster for weeks (see
   CHANGELOG/project memory) — this is the view meant to surface that
   kind of problem directly instead of only after a parent complaint.

   Covers:
     1. A compulsory subject covers the whole class, whatever enrolment
        records exist (v5.349.2; it used to report the rest as missing).
     2. An elective counts the students enrolled in it, by the class they
        are in now.
     3. A student who takes no subject at all is counted in
        `unenrolledStudents`.
     4. Scope: an unrestricted (management) caller sees every class;
        a scoped caller sees only their assigned class(es).
     5. ?classId narrows to one class.

   All DB calls are mocked — no MongoDB required.
   ============================================================ */
'use strict';

const SCHOOL = 'sch_1';

// Nobody has left in this file's data; leavers-hidden-real-mongo.test.js covers those who have.
jest.mock('../../utils/student-status', () => ({ ...jest.requireActual('../../utils/student-status'), leaverIds: async () => [], notLeavers: async () => ({}), hideLeavers: async (_ctx, _schoolId, filter) => filter }));
jest.mock('../../middleware/auth', () => ({
  authMiddleware: (req, _res, next) => { req.jwtUser = { userId: 'usr_1', schoolId: SCHOOL }; next(); },
}));
jest.mock('../../middleware/rbac', () => ({ rbac: () => (_req, _res, next) => next() }));

let mockScope; // null = unrestricted; { classIds: [...] } = scoped
jest.mock('../../middleware/scopeMiddleware', () => ({ scopeMiddleware: (req, _res, next) => { req.scope = mockScope; next(); } }));
jest.mock('../../utils/scopeEngine', () => ({
  resolveClassPickerScope: jest.fn(async (req) => req.scope),
  applyToFilter: jest.fn((req, _module, filter) => {
    if (!req.scope) return filter; // school-level: unrestricted
    filter.id = { $in: req.scope.classIds ?? [] };
    return filter;
  }),
}));

function mockChain(result) {
  return { sort: () => mockChain(result), select: () => mockChain(result), lean: () => Promise.resolve(result) };
}
function matches(doc, filter) {
  return Object.entries(filter || {}).every(([k, v]) => {
    if (k === '$or') return v.some(sub => matches(doc, sub));
    if (k === '$and') return v.every(sub => matches(doc, sub));
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      if ('$in' in v) return v.$in.includes(doc[k]);
      if ('$nin' in v) return !v.$nin.includes(doc[k]);
      if ('$ne' in v) return doc[k] !== v.$ne;
    }
    return doc[k] === v;
  });
}
let mockStores;
function mockCollFor(col) {
  const docs = () => mockStores[col] || (mockStores[col] = []);
  return {
    find:     (filter) => mockChain(docs().filter(d => matches(d, filter))),
    aggregate: async (pipeline) => {
      const matchStage = pipeline.find(s => s.$match)?.$match ?? {};
      const matched = docs().filter(d => matches(d, matchStage));
      const groups = {};
      for (const d of matched) {
        const key = `${d.classId}::${d.subjectId}`;
        groups[key] ??= { _id: { classId: d.classId, subjectId: d.subjectId }, count: 0 };
        groups[key].count++;
      }
      return Object.values(groups);
    },
  };
}
jest.mock('../../utils/tenant-model', () => ({
  tenantContext: (req) => ({ schoolId: req.jwtUser.schoolId }),
  tenantModel: (col) => mockCollFor(col),
}));

const express   = require('express');
const supertest = require('supertest');
const classSubjectsRouter = require('../../routes/class-subjects');

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/class-subjects', classSubjectsRouter);
  return app;
}

beforeEach(() => {
  mockScope = null;
  mockStores = {
    classes: [
      { id: 'cls_1', schoolId: SCHOOL, name: 'Form 1A' },
      { id: 'cls_2', schoolId: SCHOOL, name: 'Form 1B' },
    ],
    class_subjects: [
      { schoolId: SCHOOL, classId: 'cls_1', subjectId: 'sub_math', isCompulsoryForClass: true },
      { schoolId: SCHOOL, classId: 'cls_1', subjectId: 'sub_french', isCompulsoryForClass: false },
      { schoolId: SCHOOL, classId: 'cls_1', subjectId: 'sub_kiswahili', isCompulsoryForClass: false },
    ],
    subjects: [
      { id: 'sub_math', schoolId: SCHOOL, name: 'Mathematics' },
      { id: 'sub_french', schoolId: SCHOOL, name: 'French' },
      { id: 'sub_kiswahili', schoolId: SCHOOL, name: 'Kiswahili' },
    ],
    students: [
      { id: 'stu_1', schoolId: SCHOOL, classId: 'cls_1', status: 'active' },
      { id: 'stu_2', schoolId: SCHOOL, classId: 'cls_1', status: 'active' },
      { id: 'stu_3', schoolId: SCHOOL, classId: 'cls_1', status: 'active' },
    ],
    // Math (compulsory): 2 of 3 students have a record; all 3 take it.
    // French/Kiswahili (electives): split the roster, no gap expected.
    // stu_3 has no enrolment record at all.
    student_subjects: [
      { schoolId: SCHOOL, classId: 'cls_1', studentId: 'stu_1', subjectId: 'sub_math' },
      { schoolId: SCHOOL, classId: 'cls_1', studentId: 'stu_2', subjectId: 'sub_math' },
      { schoolId: SCHOOL, classId: 'cls_1', studentId: 'stu_1', subjectId: 'sub_french' },
      { schoolId: SCHOOL, classId: 'cls_1', studentId: 'stu_2', subjectId: 'sub_kiswahili' },
    ],
  };
});

describe('GET /api/class-subjects/enrollment-analytics', () => {
  test('a compulsory subject covers the whole class, with or without enrolment records', async () => {
    const res = await supertest(buildApp()).get('/api/class-subjects/enrollment-analytics?classId=cls_1');
    expect(res.status).toBe(200);
    const cls1 = res.body.data.classes.find(c => c.classId === 'cls_1');
    const math = cls1.subjects.find(s => s.subjectId === 'sub_math');
    expect(math.enrolled).toBe(3);
    expect(math.rosterSize).toBe(3);
    expect(math.enrollmentPct).toBe(100);
  });

  test('an elective counts its enrolled students, and not one who has moved to another class', async () => {
    mockStores.students.push({ id: 'moved', schoolId: SCHOOL, classId: 'cls_2', status: 'active' });
    mockStores.student_subjects.push({ schoolId: SCHOOL, classId: 'cls_1', studentId: 'moved', subjectId: 'sub_french' });
    const res = await supertest(buildApp()).get('/api/class-subjects/enrollment-analytics?classId=cls_1');
    const cls1 = res.body.data.classes.find(c => c.classId === 'cls_1');
    const french = cls1.subjects.find(s => s.subjectId === 'sub_french');
    expect(french.enrolled).toBe(1);
  });

  test('counts a student who takes no subject at all', async () => {
    const before = await supertest(buildApp()).get('/api/class-subjects/enrollment-analytics?classId=cls_1');
    expect(before.body.data.classes[0].unenrolledStudents).toBe(0); // Maths is compulsory: everyone takes it
    mockStores.class_subjects[0].isCompulsoryForClass = false;
    const res = await supertest(buildApp()).get('/api/class-subjects/enrollment-analytics?classId=cls_1');
    const cls1 = res.body.data.classes.find(c => c.classId === 'cls_1');
    expect(cls1.unenrolledStudents).toBe(1); // stu_3
  });

  test('unrestricted caller sees every class', async () => {
    mockScope = null;
    const res = await supertest(buildApp()).get('/api/class-subjects/enrollment-analytics');
    expect(res.body.data.classes.map(c => c.classId).sort()).toEqual(['cls_1', 'cls_2']);
  });

  test('a scoped caller sees only their assigned class(es)', async () => {
    mockScope = { classIds: ['cls_2'] };
    const res = await supertest(buildApp()).get('/api/class-subjects/enrollment-analytics');
    expect(res.body.data.classes.map(c => c.classId)).toEqual(['cls_2']);
  });
});

describe('GET /api/class-subjects/enrollment-analytics — legacy (pre-UUID-migration) class', () => {
  // Live-confirmed against a real school: 15 of 40 classes have no `id`
  // field at all, only the Mongo _id — and their class_subjects/students/
  // student_subjects records reference them by that raw _id string. The
  // class picker sends `c.id ?? String(c._id)` back as ?classId=, so
  // filtering those collections (and the `classes` lookup itself) on
  // `id` alone made a legacy class's filtered view come back completely
  // empty — "No curriculum/enrollment data available" — even though
  // "All classes" (no filter) worked, since that path never needed to
  // match a specific classId against the picker's canonicalized value.
  const LEGACY_ID = '6a3815ed6eb039df2bea8831';

  beforeEach(() => {
    mockStores.classes.push({ _id: LEGACY_ID, schoolId: SCHOOL, name: 'Legacy Form 3' }); // no `id` field
    mockStores.students.push({ id: 'stu_legacy', schoolId: SCHOOL, classId: LEGACY_ID, status: 'active' });
    mockStores.class_subjects.push({ schoolId: SCHOOL, classId: LEGACY_ID, subjectId: 'sub_math', isCompulsoryForClass: true });
    mockStores.student_subjects.push({ schoolId: SCHOOL, classId: LEGACY_ID, studentId: 'stu_legacy', subjectId: 'sub_math' });
  });

  test('resolves correctly when filtered by the picker\'s canonicalized classId (the raw _id string)', async () => {
    const res = await supertest(buildApp()).get(`/api/class-subjects/enrollment-analytics?classId=${LEGACY_ID}`);
    expect(res.status).toBe(200);
    const legacy = res.body.data.classes.find(c => c.classId === LEGACY_ID);
    expect(legacy).toBeTruthy();
    expect(legacy.className).toBe('Legacy Form 3');
    const math = legacy.subjects.find(s => s.subjectId === 'sub_math');
    expect(math.enrolled).toBe(1);
    expect(math.rosterSize).toBe(1);
  });

  test('also appears in the unfiltered "all classes" view', async () => {
    const res = await supertest(buildApp()).get('/api/class-subjects/enrollment-analytics');
    expect(res.body.data.classes.some(c => c.classId === LEGACY_ID)).toBe(true);
  });
});
