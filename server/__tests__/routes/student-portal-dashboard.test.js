/* ============================================================
   server/routes/student-portal.js — GET /dashboard full-module coverage

   Every section the student dashboard renders is exercised in one
   suite, with all DB calls mocked (no MongoDB required):

     student         → name, admissionNumber, classId, className
     school          → name, academicYear, currentTerm, portalConfig
     attendance      → present/absent/late/total/percentage
     fees            → feeBalance, feeClearancePct, nextFeeDueDate
     lessonsCoverage → per-subject coveredTopics / totalTopics / %
     subjectMarks    → per-subject finalScore + grade from latest report card
     timetableToday  → today's slots (stream-scoped, published only)
     reportCards     → latest published, subjects stripped
     classTeacher    → form-teacher name resolved from class doc
     behaviourSummary→ totalPoints, badgeLevel, latestReward, latestComment
     upcomingExams   → upcoming exams for the student's class
     announcements   → active announcements (not expired)
     upcomingEvents  → upcoming events
     borrowedBooks   → active/overdue/lost library loans

   The auth/plan middleware is mocked to a pass-through student;
   the timetable-publish reader is mocked to the same fixture store
   (same pattern as student-portal-lessons-coverage.test.js).
   ============================================================ */

jest.mock('../../middleware/plan', () => ({ planGate: () => (req, _res, next) => next() }));

const SCHOOL_A = 'school_A';
const STUDENT_1 = 'stu_1';
const CLASS_ID  = 'cls_yr2';
const DIAMOND   = 'strm_diamond';
const TODAY     = ['sunday','monday','tuesday','wednesday','thursday','friday','saturday'][new Date().getDay()];
const TODAY_ISO = new Date().toISOString().slice(0, 10);
/* The dashboard filters events on their RANGE (startDate/endDate), not the
   legacy single `date` field — an all-day event carries both. Tomorrow keeps
   the fixture unambiguously "upcoming" even when the suite runs late in the
   evening, when today's date can already be over in school-local time. */
const UPCOMING_ISO = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

/* ── mock helpers (same pattern as the lessons-coverage suite) ── */
function mockChain(result) {
  // findOne hands us one doc, not a list; sort/limit only apply to the lists.
  let data = Array.isArray(result) ? [...result] : result;
  const c = {
    select: () => c,
    // Honours the sort/limit the route asks for, so a test can pin "the three
    // newest notices" rather than whatever order the fixture happened to be
    // in — which is what makes a pushed-down audience filter distinguishable
    // from one applied after the limit.
    sort: (spec) => {
      if (Array.isArray(data)) {
        const [field, dir] = Object.entries(spec ?? {})[0] ?? [];
        if (field) {
          data = [...data].sort((a, b) => {
            if (a[field] === b[field]) return 0;
            return (a[field] > b[field] ? 1 : -1) * (dir < 0 ? -1 : 1);
          });
        }
      }
      return c;
    },
    limit: (n) => { if (Array.isArray(data)) data = data.slice(0, n); return c; },
    skip:  (n) => { if (Array.isArray(data)) data = data.slice(n);   return c; },
    lean: () => Promise.resolve(data),
    catch: (fn) => Promise.resolve(data).catch(fn),
  };
  return c;
}

function mockMatchesFilter(doc, filter) {
  return Object.entries(filter || {}).every(([k, v]) => {
    if (k === '$or')  return v.some(sub => mockMatchesFilter(doc, sub));
    if (k === '$and') return v.every(sub => mockMatchesFilter(doc, sub));
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      // Every operator on this key must hold — a single early return here
      // (as this helper used to do) silently drops every operator after
      // the first match, so a combined {$gte, $lte} range only ever
      // checked its lower bound. See teacher-portal.js's attendance fix.
      return Object.entries(v).every(([op, opVal]) => {
        switch (op) {
          // Mongo matches an array field when ANY element is in $in, and
          // $nin is the negation of that same rule — not of exact equality.
          case '$in':  return Array.isArray(doc[k]) ? doc[k].some(x => opVal.includes(x)) : opVal.includes(doc[k]);
          case '$nin': return Array.isArray(doc[k]) ? !doc[k].some(x => opVal.includes(x)) : !opVal.includes(doc[k]);
          case '$exists': {
            const has = Object.prototype.hasOwnProperty.call(doc, k) && doc[k] !== undefined;
            return opVal ? has : !has;
          }
          case '$gt':  return doc[k] > opVal;
          case '$gte': return doc[k] >= opVal;
          case '$ne':  return doc[k] !== opVal;
          case '$lt':  return doc[k] < opVal;
          case '$lte': return doc[k] <= opVal;
          // Mongo applies $regex to every element of an array field, and an
          // unsupported operator returning `true` here would silently widen
          // every filter, so anything new has to be taught on purpose.
          case '$regex': {
            const re = new RegExp(opVal, v.$options || '');
            const test = (x) => typeof x === 'string' && re.test(x);
            return Array.isArray(doc[k]) ? doc[k].some(test) : test(doc[k]);
          }
          case '$options': return true;   // consumed by the $regex branch
          default:
            throw new Error(`student-portal-dashboard mock: unsupported query operator "${op}" on "${k}" — add it deliberately rather than letting it match everything`);
        }
      });
    }
    // An array-valued field equals a scalar condition when it contains it.
    if (Array.isArray(doc[k])) return doc[k].includes(v);
    return doc[k] === v;
  });
}

function mockCollection(seed = []) {
  return {
    find:            jest.fn(filter => mockChain(filter ? seed.filter(d => mockMatchesFilter(d, filter)) : seed)),
    findOne:         jest.fn(filter => mockChain(seed.find(d => mockMatchesFilter(d, filter)) ?? null)),
    countDocuments:  jest.fn(filter => Promise.resolve(seed.filter(d => mockMatchesFilter(d, filter)).length)),
    distinct:        jest.fn((field, filter) => {
      const matched = seed.filter(d => mockMatchesFilter(d, filter));
      return Promise.resolve([...new Set(matched.map(d => d[field]).filter(v => v !== undefined))]);
    }),
    deleteMany:      jest.fn(() => Promise.resolve({ deletedCount: 0 })),
    updateOne:       jest.fn(() => Promise.resolve({ modifiedCount: 1 })),
    create:          jest.fn(() => Promise.resolve({})),
  };
}

/* ── mutable fixture state ────────────────────────────────────── */
let mockSchoolDoc;
let mockStudentDoc;
let mockAttendanceDocs;
let mockInvoiceDocs;
let mockCoverageDocs;
let mockTopicDocs;
let mockSubjectDocs;
let mockTimetableDocs;
let mockAcademicYearDocs;
let mockReportCardDocs;
let mockExamsDocs;
let mockAnnouncementDocs;
let mockEventDocs;
let mockClassDoc;
let mockStreamDocs;
let mockTeacherDocs;
let mockBehaviourDocs;
let mockLibraryLoanDocs;

jest.mock('../../utils/model', () => ({
  _model: jest.fn((c) => {
    if (c === 'schools') return { findOne: jest.fn(() => mockChain(mockSchoolDoc)) };
    return mockCollection([]);
  }),
}));

jest.mock('../../utils/tenant-model', () => ({
  tenantContext: (req) => ({ schoolId: req?.jwtUser?.schoolId ?? null }),
  tenantModel: (collection) => {
    if (collection === 'students')          return { findOne: jest.fn(() => mockChain(mockStudentDoc)) };
    if (collection === 'attendance')        return mockCollection(mockAttendanceDocs);
    if (collection === 'invoices')          return mockCollection(mockInvoiceDocs);
    if (collection === 'lesson_coverage')   return mockCollection(mockCoverageDocs);
    if (collection === 'syllabus_topics')   return mockCollection(mockTopicDocs);
    if (collection === 'subjects')          return mockCollection(mockSubjectDocs);
    if (collection === 'timetable')         return mockCollection(mockTimetableDocs);
    if (collection === 'academic_years')    return mockCollection(mockAcademicYearDocs);
    if (collection === 'report_card_snapshots') return mockCollection(mockReportCardDocs);
    if (collection === 'exams')             return mockCollection(mockExamsDocs);
    if (collection === 'announcements')     return mockCollection(mockAnnouncementDocs);
    if (collection === 'events')            return mockCollection(mockEventDocs);
    if (collection === 'classes')           return { findOne: jest.fn(() => mockChain(mockClassDoc ?? null)) };
    if (collection === 'streams')           return mockCollection(mockStreamDocs);
    if (collection === 'teachers')          return mockCollection(mockTeacherDocs);
    if (collection === 'behaviour_incidents') return mockCollection(mockBehaviourDocs);
    if (collection === 'library_loans')     return mockCollection(mockLibraryLoanDocs);
    return mockCollection([]);
  },
}));

/* publishedReader → the same fixture store (no separate published copy in tests) */
jest.mock('../../utils/timetable-publish', () => {
  const { tenantModel } = require('../../utils/tenant-model');
  return {
    isTimetablePublished: jest.fn(async () => true),
    // The dashboard resolves publish state once and passes it to publishedReader.
    getPublishState: jest.fn(async () => ({ published: true, publishedVersionId: null })),
    publishedReader: async (_schoolId, _ctx) => tenantModel('timetable'),
    timetableReaderFor: async (req) => tenantModel('timetable', { schoolId: req.jwtUser.schoolId }),
  };
});

/* authMiddleware mock — role-gate tests can override via global._mockJwtUser */
jest.mock('../../middleware/auth', () => ({
  authMiddleware: (req, _res, next) => {
    req.jwtUser = global._mockJwtUser || { userId: 'usr_stu', schoolId: 'school_A', role: 'student', studentId: 'stu_1' };
    next();
  },
}));

jest.mock('../../routes/weekly-snapshots', () => ({
  _helpers: { findAuthorizedStudent: jest.fn() },
}));

/* resolveCurrentPeriod: returns the first academic year's name/term */
// Mirrors academic-config.js's real `_resolveCurrentPeriod` (year by
// isCurrent/date-range, term always resolved live by date range) rather than
// stubbing term to null — a stub here previously made every attendance-fix
// test pass for the wrong reason (reported directly 2026-10-27; see
// mockAttendanceDocs' own comment on the same bug).
jest.mock('../../routes/academic-config', () => ({
  resolveCurrentPeriod: (years, todayStr) => {
    todayStr = todayStr || new Date().toISOString().slice(0, 10);
    let year = (years || []).find(y => y.isCurrent);
    if (!year) {
      year = (years || []).find(y => y.startDate <= todayStr && y.endDate >= todayStr)
          ?? [...(years || [])].sort((a, b) => (b.startDate || '').localeCompare(a.startDate || ''))[0]
          ?? null;
    }
    if (!year) return { year: null, term: null, termNumber: null };
    const terms = Array.isArray(year.terms) ? year.terms : [];
    let termIdx = terms.findIndex(t => t.startDate <= todayStr && t.endDate >= todayStr);
    if (termIdx === -1) {
      const upcoming = terms
        .map((t, i) => ({ t, i }))
        .filter(({ t }) => t.startDate > todayStr)
        .sort((a, b) => a.t.startDate.localeCompare(b.t.startDate))[0];
      termIdx = upcoming ? upcoming.i : (terms.length ? terms.length - 1 : -1);
    }
    return {
      year,
      term:       termIdx >= 0 ? terms[termIdx] : null,
      termNumber: termIdx >= 0 ? termIdx + 1 : null,
    };
  },
}));

jest.mock('../../routes/mpesa', () => ({
  _getMpesaConfig: () => null,
}));

const express = require('express');
const supertest = require('supertest');
const studentPortalRouter = require('../../routes/student-portal');

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/student-portal', studentPortalRouter);
  return app;
}

/* ── Reset fixtures before each test ────────────────────────── */
beforeEach(() => {
  jest.clearAllMocks();
  global._mockJwtUser = { userId: 'usr_stu', schoolId: SCHOOL_A, role: 'student', studentId: STUDENT_1 };

  mockStudentDoc = {
    id: STUDENT_1, schoolId: SCHOOL_A,
    firstName: 'Amara', lastName: 'Osei',
    admissionNumber: 'ADM001',
    classId: CLASS_ID, className: 'Year 2', streamId: DIAMOND,
    status: 'active', gender: 'F', dateOfBirth: '2018-05-12',
  };
  mockSchoolDoc = {
    id: SCHOOL_A, schoolId: SCHOOL_A, name: 'Test School',
    emergencyOnlineMode: false, portalConfig: {}, mpesa: null,
  };
  // terms[].startDate/endDate bracket any realistic test-run date — the
  // attendance fix below scopes by this range, not by an `academicYear`
  // field (see mockAttendanceDocs' own comment).
  mockAcademicYearDocs = [{
    id: 'ay_2026', schoolId: SCHOOL_A, name: '2026', isCurrent: true,
    terms: [{ startDate: '2020-01-01', endDate: '2030-12-31' }],
  }];
  mockSubjectDocs      = [
    { id: 'subj_eng', name: 'English', code: 'ENG' },
    { id: 'subj_math', name: 'Mathematics', code: 'MATH' },
  ];
  mockTopicDocs = [
    { id: 'topic_1', schoolId: SCHOOL_A, subjectId: 'subj_eng', academicYear: '2026', classId: CLASS_ID, subtopics: [] },
    { id: 'topic_2', schoolId: SCHOOL_A, subjectId: 'subj_eng', academicYear: '2026', classId: CLASS_ID, subtopics: [] },
    { id: 'topic_3', schoolId: SCHOOL_A, subjectId: 'subj_math', academicYear: '2026', classId: CLASS_ID, subtopics: [] },
  ];
  // Real attendance documents carry a `date` field, never `academicYear` —
  // matching the live collection shape (reported directly 2026-10-27).
  mockAttendanceDocs   = [
    { schoolId: SCHOOL_A, studentId: STUDENT_1, date: TODAY_ISO, status: 'present' },
    { schoolId: SCHOOL_A, studentId: STUDENT_1, date: TODAY_ISO, status: 'absent' },
    { schoolId: SCHOOL_A, studentId: STUDENT_1, date: TODAY_ISO, status: 'late' },
  ];
  mockInvoiceDocs = [
    { schoolId: SCHOOL_A, studentId: STUDENT_1, total: 10000, balance: 3000, status: 'pending', dueDate: TODAY_ISO },
  ];
  mockCoverageDocs    = [
    { schoolId: SCHOOL_A, classId: CLASS_ID, subjectId: 'subj_eng', academicYear: '2026', topicId: 'topic_1', streamId: DIAMOND },
  ];
  mockTimetableDocs = [
    { schoolId: SCHOOL_A, classId: CLASS_ID, streamId: DIAMOND, day: TODAY, subject: 'English', teacherId: 'tch_1', teacherName: 'Ms. Brown', startTime: '08:00', endTime: '08:40', isActive: true },
  ];
  mockReportCardDocs = [
    {
      id: 'rc_1', schoolId: SCHOOL_A, studentId: STUDENT_1, status: 'published', superseded: false,
      academicYear: '2026', termName: 'Term 1', termNumber: 1,
      totalScore: 450, averageScore: 82.5, gpa: 3.8,
      // Real shape, confirmed against report-cards.js's own ranking writer
      // (rankings.class = { rank, outOf }, only present when the school
      // has ranking enabled) — not a bare number.
      rankings: { class: { rank: 5, outOf: 12 } },
      publishedAt: new Date().toISOString(), version: 1,
      subjects: { subj_eng: { finalScore: 85, grade: 'A' }, subj_math: { finalScore: 70, grade: 'B' } },
    },
  ];
  mockExamsDocs = [
    { schoolId: SCHOOL_A, classId: CLASS_ID, subjectName: 'Mathematics', date: TODAY_ISO, startTime: '10:00', type: 'term' },
  ];
  mockAnnouncementDocs = [
    { schoolId: SCHOOL_A, title: 'Parent-Teacher Meeting', body: 'This Saturday', createdAt: new Date().toISOString(), priority: 'normal' },
  ];
  mockEventDocs = [
    { schoolId: SCHOOL_A, title: 'Sports Day', startDate: UPCOMING_ISO, endDate: UPCOMING_ISO, category: 'sports' },
  ];
  mockClassDoc = { id: CLASS_ID, schoolId: SCHOOL_A, name: 'Year 2' };
  // Form/assistant teacher lives on the STREAM, not the class
  // (classes.formTeacherId is a legacy, never-written field — fixed
  // while adding assistant/co-homeroom support, 2026-10-29).
  mockStreamDocs = [
    { id: DIAMOND, schoolId: SCHOOL_A, classId: CLASS_ID, formTeacherId: 'tch_1' },
  ];
  mockTeacherDocs = [
    { id: 'tch_1', schoolId: SCHOOL_A, firstName: 'Brown', lastName: 'Ms.', title: '', zoomPMILink: null, zoomPasscode: null, meetLink: null, userId: 'usr_tch_1' },
  ];
  mockBehaviourDocs = [
    { schoolId: SCHOOL_A, studentId: STUDENT_1, points: 10, type: 'reward', category: 'punctuality', description: 'Arrived early', date: TODAY_ISO, title: 'Punctual' },
    { schoolId: SCHOOL_A, studentId: STUDENT_1, points: 50, type: 'reward', category: 'academic', description: 'Top score in Maths', date: TODAY_ISO, title: 'Maths star' },
  ];
  mockLibraryLoanDocs = [
    { schoolId: SCHOOL_A, borrowerId: STUDENT_1, bookId: 'bk_1', bookTitle: 'The Lion King', status: 'active', dueDate: TODAY_ISO, lostAt: null },
  ];
});

/* ══════════════════════════════════════════════════════════════
   1. student + school identity
   ══════════════════════════════════════════════════════════════ */
describe('GET /dashboard — student & school identity', () => {
  test('student name, admissionNumber, classId, className are returned', async () => {
    const res = await supertest(buildApp()).get('/api/student-portal/dashboard');
    expect(res.status).toBe(200);
    const s = res.body.data.student;
    expect(s.name).toBe('Amara Osei');
    expect(s.admissionNumber).toBe('ADM001');
    expect(s.classId).toBe(CLASS_ID);
    expect(s.className).toBe('Year 2');
  });

  test('school name, academicYear, currentTerm are returned', async () => {
    const res = await supertest(buildApp()).get('/api/student-portal/dashboard');
    const sch = res.body.data.school;
    expect(sch.name).toBe('Test School');
    expect(sch.academicYear).toBe('2026');
  });

  /* Older imports wrote classId and no className, so every student screen
     fell back to "My class" — the class name appeared nowhere in the app.
     Resolve it from the class, exactly as parent-portal's /children does. */
  test('className is resolved from the class when the student document lacks it', async () => {
    mockStudentDoc.className = undefined;
    mockClassDoc = { id: CLASS_ID, schoolId: SCHOOL_A, name: 'Year 2', formTeacherId: null };
    const res = await supertest(buildApp()).get('/api/student-portal/dashboard');
    expect(res.status).toBe(200);
    expect(res.body.data.student.className).toBe('Year 2');
  });

  test('a student with no student record gets 404', async () => {
    mockStudentDoc = null;
    const res = await supertest(buildApp()).get('/api/student-portal/dashboard');
    expect(res.status).toBe(404);
  });
});

/* Reported directly 2026-10-27 ("will my average and rank work [once
   published]?"): the client's Class Rank stat card has always read
   student.classRank/classSize, but this route never set either field —
   the dashboard showed "—" unconditionally, even with a real published
   report card carrying real rankings. */
describe('GET /dashboard — student.classRank / classSize', () => {
  test('resolves from the most recent published report card\'s rankings.class', async () => {
    const res = await supertest(buildApp()).get('/api/student-portal/dashboard');
    const s = res.body.data.student;
    expect(s.classRank).toBe(5);
    expect(s.classSize).toBe(12);
  });

  test('is null (not a crash) when no published report card exists', async () => {
    mockReportCardDocs = [];
    const res = await supertest(buildApp()).get('/api/student-portal/dashboard');
    const s = res.body.data.student;
    expect(s.classRank).toBeNull();
    expect(s.classSize).toBeNull();
  });

  test('is null when the school has ranking disabled (rankings.class absent on the snapshot)', async () => {
    mockReportCardDocs = [{
      id: 'rc_2', schoolId: SCHOOL_A, studentId: STUDENT_1, status: 'published', superseded: false,
      academicYear: '2026', termName: 'Term 1', termNumber: 1,
      totalScore: 450, averageScore: 82.5, gpa: 3.8,
      rankings: {}, // report-cards.js writes {} when config.rankingEnabled is false
      publishedAt: new Date().toISOString(), version: 1, subjects: {},
    }];
    const res = await supertest(buildApp()).get('/api/student-portal/dashboard');
    const s = res.body.data.student;
    expect(s.classRank).toBeNull();
    expect(s.classSize).toBeNull();
  });
});

/* ══════════════════════════════════════════════════════════════
   2. attendance
   ══════════════════════════════════════════════════════════════ */
describe('GET /dashboard — attendance', () => {
  test('present/absent/late counts and percentage are computed', async () => {
    const res = await supertest(buildApp()).get('/api/student-portal/dashboard');
    const att = res.body.data.attendance;
    expect(att.present).toBe(1);
    expect(att.absent).toBe(1);
    expect(att.late).toBe(1);
    expect(att.total).toBe(3);
    expect(att.percentage).toBe(33); // 1/3
  });

  test('a student with no attendance records gets null and total 0', async () => {
    // An unmarked register is not an absence: no denominator, no rate.
    mockAttendanceDocs = [];
    const res = await supertest(buildApp()).get('/api/student-portal/dashboard');
    const att = res.body.data.attendance;
    expect(att.total).toBe(0);
    expect(att.percentage).toBeNull();
  });

  // Regression for the live bug (reported 2026-10-27): the dashboard used to
  // filter attendance by a non-existent `academicYear` field, so every real
  // record (which only ever has `date`) was silently excluded and the
  // dashboard always showed 0. This proves records are counted by date, and
  // that a record outside the current term's date range is excluded.
  test('attendance is scoped by the current term\'s date range, not a nonexistent academicYear field', async () => {
    mockAcademicYearDocs = [{
      id: 'ay_2026', schoolId: SCHOOL_A, name: '2026', isCurrent: true,
      terms: [{ startDate: '2026-09-02', endDate: '2026-12-11' }],
    }];
    mockAttendanceDocs = [
      { schoolId: SCHOOL_A, studentId: STUDENT_1, date: '2026-10-16', status: 'present' },
      { schoolId: SCHOOL_A, studentId: STUDENT_1, date: '2026-10-17', status: 'present' },
      // Before the current term's start — must be excluded.
      { schoolId: SCHOOL_A, studentId: STUDENT_1, date: '2026-01-05', status: 'absent' },
      // After the current term's end — must also be excluded (proves the
      // upper bound is actually enforced, not just the lower one).
      { schoolId: SCHOOL_A, studentId: STUDENT_1, date: '2027-01-10', status: 'absent' },
    ];
    const res = await supertest(buildApp()).get('/api/student-portal/dashboard');
    const att = res.body.data.attendance;
    expect(att.present).toBe(2);
    expect(att.absent).toBe(0);
    expect(att.total).toBe(2);
    expect(att.percentage).toBe(100);
  });
});

/* ══════════════════════════════════════════════════════════════
   3. fees
   ══════════════════════════════════════════════════════════════ */
describe('GET /dashboard — fees', () => {
  test('feeBalance and feeClearancePct are computed from invoices', async () => {
    const res = await supertest(buildApp()).get('/api/student-portal/dashboard');
    expect(res.body.data.feeBalance).toBe(3000);
    // 7000 of 10000 paid = 70%
    expect(res.body.data.feeClearancePct).toBe(70);
    expect(res.body.data.nextFeeDueDate).toBe(TODAY_ISO);
  });

  test('studentCanSeeFees: false → fee fields are null', async () => {
    mockSchoolDoc = { ...mockSchoolDoc, portalConfig: { studentCanSeeFees: false } };
    const res = await supertest(buildApp()).get('/api/student-portal/dashboard');
    expect(res.body.data.feeBalance).toBeNull();
    expect(res.body.data.feeClearancePct).toBeNull();
    expect(res.body.data.nextFeeDueDate).toBeNull();
  });

  test('no invoices → feeBalance 0, clearance 100%', async () => {
    mockInvoiceDocs = [];
    const res = await supertest(buildApp()).get('/api/student-portal/dashboard');
    expect(res.body.data.feeBalance).toBe(0);
    expect(res.body.data.feeClearancePct).toBe(100);
  });
});

/* ══════════════════════════════════════════════════════════════
   4. lessons coverage
   ══════════════════════════════════════════════════════════════ */
describe('GET /dashboard — lessons coverage', () => {
  test('covered topics are counted per subject', async () => {
    const res = await supertest(buildApp()).get('/api/student-portal/dashboard');
    const eng = res.body.data.lessonsCoverage.find(s => s.subjectId === 'subj_eng');
    expect(eng).toBeDefined();
    expect(eng.coveredTopics).toBe(1);
    expect(eng.totalTopics).toBe(2);
    expect(eng.percentage).toBe(50);
  });

  test('a subject with no coverage records does not appear in the list', async () => {
    const res = await supertest(buildApp()).get('/api/student-portal/dashboard');
    const math = res.body.data.lessonsCoverage.find(s => s.subjectId === 'subj_math');
    expect(math).toBeUndefined(); // no coverage docs for subj_math
  });
});

/* ══════════════════════════════════════════════════════════════
   5. subject marks (from latest published report card)
   ══════════════════════════════════════════════════════════════ */
describe('GET /dashboard — subject marks', () => {
  test('per-subject finalScore and grade come from the latest published report card', async () => {
    const res = await supertest(buildApp()).get('/api/student-portal/dashboard');
    const marks = res.body.data.subjectMarks;
    expect(marks).toHaveLength(2);
    const eng  = marks.find(m => m.subjectId === 'subj_eng');
    const math = marks.find(m => m.subjectId === 'subj_math');
    expect(eng.finalScore).toBe(85);
    expect(eng.grade).toBe('A');
    expect(math.finalScore).toBe(70);
    expect(math.grade).toBe('B');
  });

  test('no published report cards → subjectMarks is empty', async () => {
    mockReportCardDocs = [];
    const res = await supertest(buildApp()).get('/api/student-portal/dashboard');
    expect(res.body.data.subjectMarks).toHaveLength(0);
  });
});

/* ══════════════════════════════════════════════════════════════
   6. report cards
   ══════════════════════════════════════════════════════════════ */
describe('GET /dashboard — report cards', () => {
  test('the subjects field is stripped from the report card response', async () => {
    const res = await supertest(buildApp()).get('/api/student-portal/dashboard');
    const rc = res.body.data.reportCards[0];
    expect(rc).toBeDefined();
    expect(rc.averageScore).toBe(82.5);
    expect(rc.subjects).toBeUndefined(); // stripped
  });

  test('no report cards → empty array', async () => {
    mockReportCardDocs = [];
    const res = await supertest(buildApp()).get('/api/student-portal/dashboard');
    expect(res.body.data.reportCards).toHaveLength(0);
  });
});

/* ══════════════════════════════════════════════════════════════
   7. today's timetable
   ══════════════════════════════════════════════════════════════ */
describe('GET /dashboard — today\'s timetable', () => {
  test('a stream-matching slot is shown', async () => {
    const res = await supertest(buildApp()).get('/api/student-portal/dashboard');
    expect(res.body.data.timetableToday).toHaveLength(1);
    expect(res.body.data.timetableToday[0].subjectName).toBe('English');
  });

  test('a sibling stream\'s slot is NOT shown', async () => {
    mockTimetableDocs = [
      { schoolId: SCHOOL_A, classId: CLASS_ID, streamId: 'strm_sapphire', day: TODAY, subject: 'Science', startTime: '09:00', endTime: '09:40', isActive: true },
    ];
    const res = await supertest(buildApp()).get('/api/student-portal/dashboard');
    expect(res.body.data.timetableToday).toHaveLength(0);
  });

  test('unpublished timetable → no slots shown', async () => {
    const { isTimetablePublished } = require('../../utils/timetable-publish');
    jest.mocked(isTimetablePublished).mockResolvedValue(false);
    const res = await supertest(buildApp()).get('/api/student-portal/dashboard');
    expect(res.body.data.timetableToday).toHaveLength(0);
  });

  /* The home hero used to infer "not published" from "no lessons today", so
     every Saturday it announced NOT PUBLISHED YET while the Timetable tab
     rendered the full week. The flag must mean the school's publish state,
     not the number of slots today. */
  test('timetablePublished is true even when today has no lessons', async () => {
    const { isTimetablePublished } = require('../../utils/timetable-publish');
    jest.mocked(isTimetablePublished).mockResolvedValue(true);
    mockTimetableDocs = [];
    const res = await supertest(buildApp()).get('/api/student-portal/dashboard');
    expect(res.body.data.timetableToday).toHaveLength(0);
    expect(res.body.data.timetablePublished).toBe(true);
  });

  test('timetablePublished is false when the school has not published', async () => {
    const { isTimetablePublished } = require('../../utils/timetable-publish');
    jest.mocked(isTimetablePublished).mockResolvedValue(false);
    const res = await supertest(buildApp()).get('/api/student-portal/dashboard');
    expect(res.body.data.timetablePublished).toBe(false);
  });
});

/* ══════════════════════════════════════════════════════════════
   8. class teacher
   ══════════════════════════════════════════════════════════════ */
describe('GET /dashboard — class teacher', () => {
  test('form-teacher name is resolved from the student\'s stream record', async () => {
    const res = await supertest(buildApp()).get('/api/student-portal/dashboard');
    // mockTeacherDocs[0] has firstName:'Brown', lastName:'Ms.', title:''
    // The route builds: `${t.title ? t.title + ' ' : ''}${t.firstName} ${t.lastName}`.trim()
    // = 'Brown Ms.' — that is the expected output given the fixture.
    expect(res.body.data.classTeacher).toBe('Brown Ms.');
    expect(res.body.data.assistantClassTeacher).toBeNull();
  });

  test('no stream record → classTeacher is null', async () => {
    mockStreamDocs = [];
    const res = await supertest(buildApp()).get('/api/student-portal/dashboard');
    expect(res.body.data.classTeacher).toBeNull();
  });

  test('assistant/co-homeroom teacher is resolved alongside the main form teacher', async () => {
    mockStreamDocs = [
      { id: DIAMOND, schoolId: SCHOOL_A, classId: CLASS_ID, formTeacherId: 'tch_1', assistantFormTeacherId: 'tch_2' },
    ];
    mockTeacherDocs = [
      ...mockTeacherDocs,
      { id: 'tch_2', schoolId: SCHOOL_A, firstName: 'Kamau', lastName: 'Mr.', title: '', userId: 'usr_tch_2' },
    ];
    const res = await supertest(buildApp()).get('/api/student-portal/dashboard');
    expect(res.body.data.classTeacher).toBe('Brown Ms.');
    expect(res.body.data.assistantClassTeacher).toBe('Kamau Mr.');
  });
});

/* ══════════════════════════════════════════════════════════════
   9. behaviour summary
   ══════════════════════════════════════════════════════════════ */
describe('GET /dashboard — behaviour summary', () => {
  test('totalPoints is the sum of all behaviour records', async () => {
    const res = await supertest(buildApp()).get('/api/student-portal/dashboard');
    const b = res.body.data.behaviourSummary;
    expect(b.totalPoints).toBe(60); // 10 + 50
  });

  test('badgeLevel is gold for >= 500, silver for >= 200, bronze for >= 50', async () => {
    // Current fixture: 60 points → bronze
    const res = await supertest(buildApp()).get('/api/student-portal/dashboard');
    expect(res.body.data.behaviourSummary.badgeLevel).toBe('bronze');

    mockBehaviourDocs = [{ schoolId: SCHOOL_A, studentId: STUDENT_1, points: 500, type: 'reward', date: TODAY_ISO }];
    const res2 = await supertest(buildApp()).get('/api/student-portal/dashboard');
    expect(res2.body.data.behaviourSummary.badgeLevel).toBe('gold');
  });

  test('no behaviour records → totalPoints 0, badgeLevel null', async () => {
    mockBehaviourDocs = [];
    const res = await supertest(buildApp()).get('/api/student-portal/dashboard');
    const b = res.body.data.behaviourSummary;
    expect(b.totalPoints).toBe(0);
    expect(b.badgeLevel).toBeNull();
  });
});

/* ══════════════════════════════════════════════════════════════
   10. upcoming exams
   ══════════════════════════════════════════════════════════════ */
describe('GET /dashboard — upcoming exams', () => {
  test('upcoming exams for the student\'s class are returned', async () => {
    const res = await supertest(buildApp()).get('/api/student-portal/dashboard');
    expect(res.body.data.upcomingExams).toHaveLength(1);
    expect(res.body.data.upcomingExams[0].subjectName).toBe('Mathematics');
  });

  test('a student with no classId gets an empty exams list', async () => {
    mockStudentDoc = { ...mockStudentDoc, classId: null };
    const res = await supertest(buildApp()).get('/api/student-portal/dashboard');
    expect(res.body.data.upcomingExams).toHaveLength(0);
  });
});

/* ══════════════════════════════════════════════════════════════
   11. announcements
   ══════════════════════════════════════════════════════════════ */
describe('GET /dashboard — announcements', () => {
  test('active announcements are returned', async () => {
    const res = await supertest(buildApp()).get('/api/student-portal/dashboard');
    expect(res.body.data.announcements).toHaveLength(1);
    expect(res.body.data.announcements[0].title).toBe('Parent-Teacher Meeting');
  });

  test('an expired announcement is filtered out', async () => {
    mockAnnouncementDocs = [
      { schoolId: SCHOOL_A, title: 'Old Notice', body: 'Expired', createdAt: new Date().toISOString(), expiresAt: '2020-01-01' },
    ];
    const res = await supertest(buildApp()).get('/api/student-portal/dashboard');
    expect(res.body.data.announcements).toHaveLength(0);
  });

  // Defect: the student board selected on schoolId + expiry only, so a notice
  // the office addressed to families landed on a student's screen.
  test('a notice addressed to parents, teachers or staff never reaches a student', async () => {
    mockAnnouncementDocs = [
      { schoolId: SCHOOL_A, title: 'Fee clearance letters', body: 'Collect at the office.', createdAt: '2026-10-20', audience: ['parents'] },
      { schoolId: SCHOOL_A, title: 'Staff briefing',        body: 'Internal only.',        createdAt: '2026-10-19', audience: ['staff'] },
      { schoolId: SCHOOL_A, title: 'Exam invigilation',     body: 'Duty roster attached.', createdAt: '2026-10-18', audience: ['teachers'] },
      { schoolId: SCHOOL_A, title: 'Library closes',        body: 'Stock-take week.',      createdAt: '2026-10-17', audience: ['staff', 'teachers'] },
    ];
    const res = await supertest(buildApp()).get('/api/student-portal/dashboard');
    expect(res.body.data.announcements).toHaveLength(0);
  });

  test('school-wide, student-addressed and legacy (no audience) notices all still show', async () => {
    mockAnnouncementDocs = [
      { schoolId: SCHOOL_A, title: 'Exams begin Monday', createdAt: '2026-10-20', audience: ['all'] },
      { schoolId: SCHOOL_A, title: 'Form 1 sports',      createdAt: '2026-10-19', audience: ['students'] },
      { schoolId: SCHOOL_A, title: 'Written before the field existed', createdAt: '2026-10-18' },
    ];
    const res = await supertest(buildApp()).get('/api/student-portal/dashboard');
    expect(res.body.data.announcements.map(a => a.title)).toEqual([
      'Exams begin Monday', 'Form 1 sports', 'Written before the field existed',
    ]);
  });

  test('a null audience, a bare string and a mixed-case import are all readable', async () => {
    mockAnnouncementDocs = [
      { schoolId: SCHOOL_A, title: 'Null audience means everyone', createdAt: '2026-10-17', audience: null },
      { schoolId: SCHOOL_A, title: 'Saved as a bare string',       createdAt: '2026-10-16', audience: 'students' },
      { schoolId: SCHOOL_A, title: 'Mixed case from a CSV import', createdAt: '2026-10-15', audience: ['Students'] },
    ];
    const res = await supertest(buildApp()).get('/api/student-portal/dashboard');
    // The parent board has always lower-cased before comparing; a clause that
    // silently tightened that would hide a notice from the people it was
    // written for, so the student clause matches case-insensitively too.
    expect(res.body.data.announcements.map(a => a.title)).toEqual([
      'Null audience means everyone', 'Saved as a bare string', 'Mixed case from a CSV import',
    ]);
  });

  test('hidden notices cannot occupy the board: the cut is in the query, so limit(3) counts visible posts', async () => {
    // Newest three of the fixture below are parents-only. A post-filter applied
    // after `.limit(3)` would return an empty board; the pushed-down clause
    // returns the student post the office wrote last week.
    mockAnnouncementDocs = [
      { schoolId: SCHOOL_A, title: 'Fees — parents only 3', createdAt: '2026-10-22', audience: ['parents'] },
      { schoolId: SCHOOL_A, title: 'Fees — parents only 2', createdAt: '2026-10-21', audience: ['parents'] },
      { schoolId: SCHOOL_A, title: 'Fees — parents only 1', createdAt: '2026-10-20', audience: ['parents'] },
      { schoolId: SCHOOL_A, title: 'Inter-house games',     createdAt: '2026-10-19', audience: ['students'] },
      { schoolId: SCHOOL_A, title: 'Bus timetable',         createdAt: '2026-10-18', audience: ['all'] },
    ];
    const res = await supertest(buildApp()).get('/api/student-portal/dashboard');
    expect(res.body.data.announcements.map(a => a.title)).toEqual(['Inter-house games', 'Bus timetable']);
  });
});

/* ══════════════════════════════════════════════════════════════
   12. upcoming events
   ══════════════════════════════════════════════════════════════ */
describe('GET /dashboard — upcoming events', () => {
  test('upcoming events are returned', async () => {
    const res = await supertest(buildApp()).get('/api/student-portal/dashboard');
    expect(res.body.data.upcomingEvents).toHaveLength(1);
    expect(res.body.data.upcomingEvents[0].title).toBe('Sports Day');
    expect(res.body.data.calendarEvents).toHaveLength(1);   // the full list (v5.348.0)
  });
});

/* ══════════════════════════════════════════════════════════════
   13. borrowed books
   ══════════════════════════════════════════════════════════════ */
describe('GET /dashboard — borrowed books', () => {
  test('active/overdue/lost loans are returned', async () => {
    const res = await supertest(buildApp()).get('/api/student-portal/dashboard');
    expect(res.body.data.borrowedBooks).toHaveLength(1);
    expect(res.body.data.borrowedBooks[0].bookTitle).toBe('The Lion King');
    expect(res.body.data.borrowedBooks[0].status).toBe('active');
  });

  test('no loans → empty array', async () => {
    mockLibraryLoanDocs = [];
    const res = await supertest(buildApp()).get('/api/student-portal/dashboard');
    expect(res.body.data.borrowedBooks).toHaveLength(0);
  });
});

/* ══════════════════════════════════════════════════════════════
   14. role gate
   ══════════════════════════════════════════════════════════════ */
describe('GET /dashboard — role gate', () => {
  test('a non-student role is rejected with 403', async () => {
    global._mockJwtUser = { userId: 'usr_t', schoolId: SCHOOL_A, role: 'teacher', studentId: null };
    const res = await supertest(buildApp()).get('/api/student-portal/dashboard');
    expect(res.status).toBe(403);
  });

  test('a student role with no studentId is rejected with 403', async () => {
    global._mockJwtUser = { userId: 'usr_stu', schoolId: SCHOOL_A, role: 'student', studentId: null };
    const res = await supertest(buildApp()).get('/api/student-portal/dashboard');
    expect(res.status).toBe(403);
  });
});
