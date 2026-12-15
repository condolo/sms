/* ============================================================
   v5.305.0 — one teacher, two ids, in the timetable clash checks
   (utils/teacher-keys.js + utils/timetable-conflicts.js)

   A lesson may store a teacher under the staff record's id (what the
   generator writes for an assignment made before the login was linked)
   or under the login id (what a lesson added by hand stores). The clash
   checks compared raw ids, so the two looked like different people and
   a double-booking went through. Live case: Harriet Chebet (Trinitas),
   all 18 lessons under her staff id.
   ============================================================ */
'use strict';

const { createFakeDb } = require('./fixtures/fake-tenant-db');
let mockDb;
jest.mock('../utils/tenant-model', () => ({
  tenantContext: (req) => ({ schoolId: req.jwtUser.schoolId }),
  tenantModel: (name) => mockDb.model(name),
}));

const { checkConflicts, batchConflicts } = require('../utils/timetable-conflicts');
const { keyMapFromTeachers, loadTeacherKeyOf, expandTeacherIds } = require('../utils/teacher-keys');

const S = 'school_A';
const STAFF = 'tch_harriet';
const LOGIN = 'usr_harriet';
const lesson = (o) => ({ schoolId: S, academicYearId: 'ay1', isActive: true, day: 'monday', period: '1', startTime: '08:00', endTime: '08:40', type: 'lesson', ...o });

beforeEach(() => {
  mockDb = createFakeDb({
    teachers: [
      { id: STAFF, userId: LOGIN, schoolId: S, firstName: 'Harriet' },
      { id: 'tch_other', userId: 'usr_other', schoolId: S, firstName: 'Other' },
      // Another school's record with the same ids must never be used.
      { id: 'tch_x', userId: LOGIN, schoolId: 'school_B' },
    ],
    // Her existing lesson, stored under the staff id (as the generator writes it).
    timetable: [lesson({ id: 'L1', classId: 'y4', streamId: 'gold', subject: 'Kiswahili', teacherId: STAFF })],
  });
});

describe('checkConflicts — a lesson being saved', () => {
  test('a lesson added under her login at the same time clashes with one stored under her staff id', async () => {
    const msg = await checkConflicts(S, lesson({ classId: 'y5', streamId: 'sapphire', teacherId: LOGIN }));
    expect(msg).toMatch(/Teacher is already scheduled/);
  });

  test('and the other way round: saved under login, new one under staff id', async () => {
    mockDb = createFakeDb({
      teachers: [{ id: STAFF, userId: LOGIN, schoolId: S }],
      timetable: [lesson({ id: 'L1', classId: 'y4', teacherId: LOGIN })],
    });
    expect(await checkConflicts(S, lesson({ classId: 'y5', teacherId: STAFF }))).toMatch(/Teacher is already scheduled/);
  });

  test('as a co-teacher under the other id it still clashes', async () => {
    expect(await checkConflicts(S, lesson({ classId: 'y5', teacherId: 'usr_other', coTeacherIds: [LOGIN] }))).toMatch(/Teacher is already scheduled/);
  });

  test('a different teacher at the same time is fine', async () => {
    expect(await checkConflicts(S, lesson({ classId: 'y5', teacherId: 'usr_other' }))).toBeNull();
  });

  test('editing her own lesson (excluded) does not clash with itself', async () => {
    expect(await checkConflicts(S, lesson({ classId: 'y4', streamId: 'gold', teacherId: LOGIN }), 'L1')).toBeNull();
  });
});

describe('batchConflicts — a bulk save', () => {
  test('two lessons in one batch, one per id form, clash when given the key map', async () => {
    const keyOf = await loadTeacherKeyOf({ schoolId: S }, S);
    const batch = [lesson({ classId: 'y4', teacherId: STAFF }), lesson({ classId: 'y5', teacherId: LOGIN })];
    expect(batchConflicts(batch, null, keyOf).map(c => c.message)).toEqual([expect.stringMatching(/the same teacher/)]);
  });

  test('without a key map the old exact-id behaviour is kept (other callers unaffected)', () => {
    const batch = [lesson({ classId: 'y4', teacherId: STAFF }), lesson({ classId: 'y5', teacherId: LOGIN })];
    expect(batchConflicts(batch)).toEqual([]);
  });
});

describe('teacher-keys', () => {
  test('every form of one staff record maps to its key; unknown ids stay as they are', () => {
    const keyOf = keyMapFromTeachers([{ id: STAFF, userId: LOGIN }]);
    expect(keyOf(STAFF)).toBe(STAFF);
    expect(keyOf(LOGIN)).toBe(STAFF);
    expect(keyOf('usr_unknown')).toBe('usr_unknown');
    expect(keyOf(null)).toBeNull();
  });

  test('expandTeacherIds adds only forms this school links, never another school\'s record', async () => {
    const ids = await expandTeacherIds({ schoolId: S }, S, [LOGIN]);
    expect(ids.sort()).toEqual([STAFF, LOGIN].sort());
    expect(ids).not.toContain('tch_x');
  });

  test('two different people are never merged', async () => {
    const keyOf = await loadTeacherKeyOf({ schoolId: S }, S);
    expect(keyOf(LOGIN)).not.toBe(keyOf('usr_other'));
  });
});
