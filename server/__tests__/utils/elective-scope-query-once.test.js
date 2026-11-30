/* ============================================================
   classSubjectRow memo must hold a Promise, not a Mongoose Query (v5.293.0).

   Reported 2026-11-30: every KG teacher got "Internal server error" in the
   Indicator markbook. c729023 memoised `.findOne().select().lean()` — a
   Mongoose Query — and the second curriculum check in the same request
   awaited it again. Mongoose throws "Query was already executed" on a second
   run. The other elective-scope tests use a fake whose lean() is a plain
   Promise, which can be awaited any number of times, so they could not see it.
   This fake behaves like Mongoose: it runs once and throws on a second run.
   ============================================================ */
'use strict';

let mockExecCount = 0;
const MOCK_ROW = { id: 'cs1', classId: 'c1', subjectId: 'sub1', isCompulsoryForClass: false };

function mockOnceQuery(result) {
  let ran = false;
  const q = {
    select: () => q,
    lean: () => q,
    then(resolve, reject) {
      if (ran) return Promise.reject(new Error('Query was already executed')).then(resolve, reject);
      ran = true;
      mockExecCount++;
      return Promise.resolve(result).then(resolve, reject);
    },
  };
  return q;
}

jest.mock('../../utils/tenant-model', () => ({
  tenantModel: () => ({ findOne: () => mockOnceQuery(MOCK_ROW) }),
  tenantContext: (req) => ({ schoolId: req?.jwtUser?.schoolId ?? null }),
}));

const { classSubjectRow, isElective, isInCurriculum } = require('../../utils/elective-scope');

beforeEach(() => { mockExecCount = 0; });
const req = () => ({ jwtUser: { schoolId: 'school_A', userId: 't1', role: 'teacher', roles: ['teacher'] } });

test('curriculum check then elective check in one request: no "already executed" error', async () => {
  const r = req();
  await expect(isInCurriculum(r, 'c1', 'sub1')).resolves.toBe(true);
  await expect(isElective(r, 'c1', 'sub1')).resolves.toBe(true);
  expect(mockExecCount).toBe(1);
});

test('the same row read three times (gate on read, then write) runs one query', async () => {
  const r = req();
  const rows = await Promise.all([classSubjectRow(r, 'c1', 'sub1'), classSubjectRow(r, 'c1', 'sub1')]);
  expect(await classSubjectRow(r, 'c1', 'sub1')).toEqual(MOCK_ROW);
  expect(rows).toEqual([MOCK_ROW, MOCK_ROW]);
  expect(mockExecCount).toBe(1);
});

test('a different request does not share the memo', async () => {
  await classSubjectRow(req(), 'c1', 'sub1');
  await classSubjectRow(req(), 'c1', 'sub1');
  expect(mockExecCount).toBe(2);
});
