/* ============================================================
   A teaching assignment stored under the teacher's staff-record id
   (teachers.id) instead of their login id must count for saving, not
   just for listing (v5.304.0).

   Live case (Trinity, 2026-12-09): Jennifer Kakai's only PEARL 2
   Sensorial row, and Lordwick Ojwang's PEARL 2 / EMERALD 3 Games rows,
   were keyed by teachers.id. Subject allocation and the Markbook list
   showed them (they already accept both forms), but every save check
   matched teacherId === login id only, so marks were refused with
   "You are not assigned to teach this subject in this class."

   The fake store below honours `$in`, so a check that still matches the
   login id alone fails these tests. teacherIdForms itself (which ids
   belong to a login, never a staff record linked to someone else) has
   its own tests; here it returns [login, staff] for the teacher.
   ============================================================ */
'use strict';

const SCHOOL = 'school_T';
const LOGIN = 'usr_jennifer';
const STAFF = 'tch_jennifer';

let mockRows = {};

jest.mock('../middleware/rbac', () => ({
  hasExplicitSubGrant: jest.fn(async () => false),
  hasPermission: jest.fn(async () => false),
}));
jest.mock('../utils/teacher-id-forms', () => ({
  teacherIdForms: jest.fn(async (userId) => (userId === 'usr_jennifer' ? ['usr_jennifer', 'tch_jennifer'] : [userId])),
}));
jest.mock('../utils/scopeEngine', () => ({ resolveHomeroomStreamIds: async () => [] }));

function mockMatches(doc, filter) {
  return Object.entries(filter || {}).every(([k, v]) => {
    if (k === '$or') return v.some(sub => mockMatches(doc, sub));
    if (k === '$and') return v.every(sub => mockMatches(doc, sub));
    const val = doc[k];
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      if ('$in' in v) return v.$in.some(x => x === val || (x == null && val == null));
      if ('$exists' in v) return (val !== undefined) === v.$exists;
      if ('$ne' in v) return val !== v.$ne;
    }
    if (v === null) return val == null;
    return val === v;
  });
}
jest.mock('../utils/tenant-model', () => {
  const chain = (result) => {
    const c = { select: () => c, sort: () => c, limit: () => c, lean: () => Promise.resolve(result) };
    return c;
  };
  return {
    tenantModel: (col) => ({
      find: (f) => chain((mockRows[col] || []).filter(d => mockMatches(d, f))),
      findOne: (f) => chain((mockRows[col] || []).find(d => mockMatches(d, f)) ?? null),
    }),
    tenantContext: (req) => ({ schoolId: req?.jwtUser?.schoolId ?? null }),
  };
});

const { canWriteSubject, unassignedPairs } = require('../utils/subject-scope');
const { canTeachElective } = require('../utils/elective-scope');
const { taughtPairs } = require('../utils/teaching-scope');

const asJennifer = () => ({ jwtUser: { schoolId: SCHOOL, userId: LOGIN, role: 'teacher', roles: ['teacher'] } });
const asOther    = () => ({ jwtUser: { schoolId: SCHOOL, userId: 'usr_other', role: 'teacher', roles: ['teacher'] } });

beforeEach(() => {
  mockRows = {
    teaching_assignments: [
      // Keyed by the staff record, as Jennifer's PEARL 2 Sensorial row is.
      { schoolId: SCHOOL, teacherId: STAFF, classId: 'kg2', subjectId: 'sensorial', streamId: 'pearl2' },
      // Keyed by the login, as her PEARL 3 row is.
      { schoolId: SCHOOL, teacherId: LOGIN, classId: 'kg2', subjectId: 'sensorial', streamId: 'pearl3' },
      // An elective she holds ONLY under the staff record.
      { schoolId: SCHOOL, teacherId: STAFF, classId: 'kg2', subjectId: 'french', streamId: null },
    ],
    class_subjects: [],
    timetable: [],
  };
});

describe('canWriteSubject — the mark and comment save check', () => {
  test('a row keyed by the staff record lets that teacher save', async () => {
    expect(await canWriteSubject(asJennifer(), 'kg2', 'sensorial', 'pearl2')).toBe(true);
  });

  test('a row keyed by the login still works', async () => {
    expect(await canWriteSubject(asJennifer(), 'kg2', 'sensorial', 'pearl3')).toBe(true);
  });

  test('the stream rule is unchanged: no row for PEARL 1 means no save', async () => {
    expect(await canWriteSubject(asJennifer(), 'kg2', 'sensorial', 'pearl1')).toBe(false);
  });

  test('another teacher gains nothing from Jennifer\'s staff-record row', async () => {
    expect(await canWriteSubject(asOther(), 'kg2', 'sensorial', 'pearl2')).toBe(false);
  });
});

describe('unassignedPairs — the bulk marks check', () => {
  test('a staff-record row clears its pair; a stream with no row stays refused', async () => {
    const denied = await unassignedPairs(asJennifer(), [
      { classId: 'kg2', subjectId: 'sensorial', streamId: 'pearl2' },
      { classId: 'kg2', subjectId: 'sensorial', streamId: 'pearl1' },
    ]);
    expect(denied).toEqual([{ classId: 'kg2', subjectId: 'sensorial', streamId: 'pearl1' }]);
  });
});

describe('canTeachElective', () => {
  test('an elective held only under the staff record counts', async () => {
    expect(await canTeachElective(asJennifer(), 'kg2', 'french')).toBe(true);
  });
  test('not for another teacher', async () => {
    expect(await canTeachElective(asOther(), 'kg2', 'french')).toBe(false);
  });
});

describe('taughtPairs — what a teacher is scoped to', () => {
  test('includes the staff-record row as well as the login row', async () => {
    const pairs = await taughtPairs(asJennifer());
    const streams = pairs.filter(p => p.subjectId === 'sensorial').map(p => p.streamId).sort();
    expect(streams).toEqual(['pearl2', 'pearl3']);
  });
});
