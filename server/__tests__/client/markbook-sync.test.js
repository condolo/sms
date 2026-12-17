/* ============================================================
   client/src/pages/exams/markbookSync.js — how the Markbook combines saved
   marks with typing, and what one Save sends (v5.315.2).

   Reported live (Mascit, 2026-12-15): a teacher's saved marks "disappeared",
   the sheet looked empty, typing again vanished again, and Save sent an
   empty list the server rejected. Every mark was in the database.

   The client has no test runner, and this file is plain ESM with no
   imports, so it is loaded here by stripping `export` and running it in a
   sandbox (same approach as register-save.test.js). The tests exercise the
   real file, not a copy. A second block reads ExamsPage.jsx as text to pin
   the wiring that the pure functions cannot prove on their own.
   ============================================================ */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const CLIENT = path.join(__dirname, '../../../client/src/pages/exams');
const src = fs.readFileSync(path.join(CLIENT, 'markbookSync.js'), 'utf8');
const sandbox = {};
vm.runInNewContext(
  `${src.replace(/^export\s+/gm, '')}\nthis.lib = { colIdForMark, cellKey, mergeServerMarks, collectMarksToSave, remainingEdits };`,
  sandbox,
);
const { colIdForMark, cellKey, mergeServerMarks, collectMarksToSave, remainingEdits } = sandbox.lib;
const plain = v => JSON.parse(JSON.stringify(v));

const SAVED = [
  { studentId: 's1', assessmentType: 'CA', instance: 1, rawScore: 48, markState: 'present', _v: 4 },
  { studentId: 's1', assessmentType: 'CA', instance: 2, rawScore: 42, markState: 'present', _v: 5 },
  { studentId: 's2', assessmentType: 'CA', instance: 1, rawScore: 56, markState: 'present', _v: 4 },
  { studentId: 's3', assessmentType: 'CA', instance: 2, rawScore: null, markState: 'absent', _v: 1 },
];

describe('colIdForMark', () => {
  test('instance 1 is the bare type, later instances carry the number', () => {
    expect(colIdForMark({ assessmentType: 'CA', instance: 1 })).toBe('CA');
    expect(colIdForMark({ assessmentType: 'CA', instance: 2 })).toBe('CA_2');
  });
});

describe('mergeServerMarks', () => {
  test('with nothing typed, the screen shows exactly what is saved', () => {
    const out = plain(mergeServerMarks({ serverMarks: SAVED, prevScores: {}, prevStates: {}, keepKeys: [] }));
    expect(out.scores).toEqual({ s1: { CA: 48, CA_2: 42 }, s2: { CA: 56 }, s3: { CA_2: null } });
    expect(out.markStates).toEqual({ s1: { CA: 'present', CA_2: 'present' }, s2: { CA: 'present' }, s3: { CA_2: 'absent' } });
    expect(out.versions).toEqual({ s1: { CA: 4, CA_2: 5 }, s2: { CA: 4 }, s3: { CA_2: 1 } });
    expect(out.kept).toEqual([]);
  });

  test('a mark typed before the saved marks arrived is kept, not wiped', () => {
    const out = plain(mergeServerMarks({
      serverMarks: SAVED,
      prevScores: { s4: { CA: 70 }, s2: { CA: 61 } },
      prevStates: {},
      keepKeys: [cellKey('s4', 'CA'), cellKey('s2', 'CA')],
    }));
    expect(out.scores.s4).toEqual({ CA: 70 });           // new cell, typed
    expect(out.scores.s2).toEqual({ CA: 61 });           // edit of a saved cell, typed value wins
    expect(out.versions.s2).toEqual({ CA: 4 });          // version still from the server
    expect(out.scores.s1).toEqual({ CA: 48, CA_2: 42 }); // untouched cells: saved values
    expect(out.kept.sort()).toEqual(['s2|CA', 's4|CA']);
  });

  test('a chosen state (Absent, Exempt…) typed meanwhile is kept', () => {
    const out = plain(mergeServerMarks({
      serverMarks: SAVED,
      prevScores: { s2: { CA: undefined } },
      prevStates: { s2: { CA: 'exempt' } },
      keepKeys: ['s2|CA'],
    }));
    expect(out.markStates.s2).toEqual({ CA: 'exempt' });
    expect(out.kept).toEqual(['s2|CA']);
  });

  test('a cell typed into and emptied again shows the saved mark', () => {
    const out = plain(mergeServerMarks({
      serverMarks: SAVED,
      prevScores: { s1: { CA: undefined } },
      prevStates: {},
      keepKeys: ['s1|CA'],
    }));
    expect(out.scores.s1.CA).toBe(48);
    expect(out.kept).toEqual([]);
  });

  test('cells not in keepKeys never keep stale screen values', () => {
    const out = plain(mergeServerMarks({ serverMarks: SAVED, prevScores: { s1: { CA: 99 } }, prevStates: {}, keepKeys: [] }));
    expect(out.scores.s1.CA).toBe(48);
  });
});

describe('collectMarksToSave', () => {
  const students = [{ id: 's1' }, { _id: 's2' }, { id: 's3' }];
  const cols = [
    { colId: 'CA', typeKey: 'CA', instance: 1 },
    { colId: 'CA_2', typeKey: 'CA', instance: 2 },
  ];
  const base = { subjectId: 'eng', classId: 'y10', academicYearId: 'ay1', termNumber: 1 };

  test('nothing on the sheet → nothing to send (never an empty save to the server)', () => {
    expect(plain(collectMarksToSave({ students, cols, scores: {}, markStates: {}, versions: {}, isReadOnly: () => false, base }))).toEqual([]);
  });

  test('sends typed scores and chosen states, with _v only for saved cells; skips locked columns', () => {
    const out = plain(collectMarksToSave({
      students, cols,
      scores: { s1: { CA: 48, CA_2: 50 }, s2: { CA: 61 } },
      markStates: { s3: { CA_2: 'absent' } },
      versions: { s1: { CA: 4, CA_2: 5 } },
      isReadOnly: inst => inst === 1,
      base,
    }));
    expect(out).toEqual([
      { studentId: 's1', subjectId: 'eng', classId: 'y10', academicYearId: 'ay1', termNumber: 1, assessmentType: 'CA', instance: 2, markState: 'present', rawScore: 50, _v: 5 },
      { studentId: 's3', subjectId: 'eng', classId: 'y10', academicYearId: 'ay1', termNumber: 1, assessmentType: 'CA', instance: 2, markState: 'absent' },
    ]);
  });
});

describe('remainingEdits', () => {
  test('accepted cells stop counting as unsaved; conflicts and cells re-typed mid-save stay', () => {
    const edited = new Map([['a|CA', 1], ['b|CA', 2], ['c|CA', 5]]);
    const sent = new Map([['a|CA', 1], ['b|CA', 2], ['c|CA', 3]]);
    const out = remainingEdits({ edited, sent, conflictKeys: new Set(['b|CA']) });
    expect([...out.keys()].sort()).toEqual(['b|CA', 'c|CA']);
  });
});

describe('ExamsPage.jsx wiring', () => {
  const page = fs.readFileSync(path.join(CLIENT, 'ExamsPage.jsx'), 'utf8');

  test('the grid waits for the saved marks before it is drawn', () => {
    expect(page).toMatch(/\) : !existingData\?\.data \? \(/);
    expect(page).toContain('Loading saved marks…');
  });

  test('switching sheets and receiving saved marks are one effect, so a reset can never run after the fill', () => {
    expect(page).toContain('}, [existingData, sheetKey]);');
    expect(page).not.toMatch(/useEffect\(\(\) => \{ setScores\(\{\}\);[^\n]*\[classId, streamId, subjectId, scheduleId\]\);/);
  });

  test('the save is built by collectMarksToSave and an empty one is never sent', () => {
    expect(page).toContain('collectMarksToSave({');
    expect(page).toMatch(/if \(marksToSave\.length === 0\) return \{ nothingToSave: true/);
    expect(page).toContain('Nothing new to save');
  });

  test('typing records the cell as edited, so arriving marks keep it', () => {
    const setCell = page.slice(page.indexOf('const setCell = useCallback'), page.indexOf('const setCellState = useCallback'));
    expect(setCell).toContain('markEdited(studentId, colId)');
    const setCellState = page.slice(page.indexOf('const setCellState = useCallback'), page.indexOf('const navigate = useCallback'));
    expect(setCellState).toContain('markEdited(studentId, colId)');
  });
});
