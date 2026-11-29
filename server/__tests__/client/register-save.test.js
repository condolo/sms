/* ============================================================
   client/src/pages/attendance/registerSave.js — what one register Save
   sends (v5.292.0).

   Before v5.292.0 every unmarked student was sent as 'absent', so their
   guardians got an absence alert for a pupil nobody had marked. An
   unmarked student must now be left out entirely.

   The client has no test runner, and this file is plain ESM with one
   export, so it is loaded here by stripping `export` and running it in a
   sandbox. The test exercises the real file, not a copy.
   ============================================================ */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, '../../../client/src/pages/attendance/registerSave.js'), 'utf8');
const sandbox = {};
vm.runInNewContext(`${src.replace(/^export\s+/m, '')}\nthis.buildRegisterSave = buildRegisterSave;`, sandbox);
const { buildRegisterSave } = sandbox;
const plain = v => JSON.parse(JSON.stringify(v)); // sandbox arrays have another realm's prototype

const ROSTER = [
  { studentId: 'a', status: null },
  { studentId: 'b', status: null },
  { studentId: 'c', status: null },
];

test('an unmarked student is never sent, and never as absent', () => {
  const out = plain(buildRegisterSave({ merged: ROSTER, edits: { a: 'present', b: 'absent' }, registerFiled: false }));
  expect(out).toEqual({ mode: 'file', records: [{ studentId: 'a', status: 'present' }, { studentId: 'b', status: 'absent' }] });
});

test('nothing marked → nothing to send', () => {
  expect(plain(buildRegisterSave({ merged: ROSTER, edits: {}, registerFiled: false }))).toEqual({ mode: 'nothing', records: [] });
});

test('every status the register offers is sent as chosen', () => {
  const edits = { a: 'late', b: 'authorised_absence', c: 'present' };
  const out = plain(buildRegisterSave({ merged: ROSTER, edits, registerFiled: false }));
  expect(out.records.map(r => r.status)).toEqual(['late', 'authorised_absence', 'present']);
});

describe('a register already filed today', () => {
  const FILED = [
    { studentId: 'a', status: 'present' },
    { studentId: 'b', status: 'absent' },
    { studentId: 'new', status: null },       // joined later, left blank
  ];

  test('marking only a student with no saved record adds just that student, no amend', () => {
    const out = plain(buildRegisterSave({ merged: FILED, edits: { new: 'present' }, registerFiled: true }));
    expect(out).toEqual({ mode: 'add', records: [{ studentId: 'new', status: 'present' }] });
  });

  test('re-tapping a saved student with the same status is not an amendment', () => {
    const out = plain(buildRegisterSave({ merged: FILED, edits: { a: 'present', new: 'late' }, registerFiled: true }));
    expect(out).toEqual({ mode: 'add', records: [{ studentId: 'new', status: 'late' }] });
  });

  test('changing a saved student is an amendment that sends every marked student, still not the blank one', () => {
    const out = plain(buildRegisterSave({ merged: FILED, edits: { b: 'present' }, registerFiled: true }));
    expect(out).toEqual({ mode: 'amend', records: [{ studentId: 'a', status: 'present' }, { studentId: 'b', status: 'present' }] });
  });

  test('no real change → nothing to send', () => {
    expect(plain(buildRegisterSave({ merged: FILED, edits: { a: 'present' }, registerFiled: true }))).toEqual({ mode: 'nothing', records: [] });
  });
});
