/* csvCell (utils/csv.js) — the shared spreadsheet-safe cell
   (security audit 2026-12, finding 7): formula guard + doubled
   quotes + always quoted. */
'use strict';

const { csvCell, parseCSV } = require('../../utils/csv');

test('a plain cell is quoted verbatim', () => {
  expect(csvCell('Grade 3A')).toBe('"Grade 3A"');
  expect(csvCell('')).toBe('""');
  expect(csvCell(null)).toBe('""');
  expect(csvCell(undefined)).toBe('""');
});

test('commas, quotes and newlines survive', () => {
  expect(csvCell('a,b')).toBe('"a,b"');
  expect(csvCell('say "hi"')).toBe('"say ""hi"""');
  expect(csvCell('line1\nline2')).toBe('"line1\nline2"');
});

test('a formula-leading cell is prefixed so Excel cannot run it', () => {
  expect(csvCell("=cmd|'/c powershell x'!A1")).toBe("\"'=cmd|'/c powershell x'!A1\"");
});

test('every formula trigger gets the apostrophe prefix', () => {
  for (const ch of ['=', '+', '-', '@', '\t', '\r']) {
    const out = csvCell(ch + 'sum(A1:A9)');
    expect(out.startsWith(`"'`)).toBe(true);
    expect(out).toContain(ch + 'sum(A1:A9)');
  }
});

test('numbers and ordinary text are untouched by the guard', () => {
  expect(csvCell(4000)).toBe('"4000"');
  expect(csvCell('Amy A')).toBe('"Amy A"');
});

test('csvCell output round-trips through parseCSV (formula guard is undone)', () => {
  const line = [csvCell('+254712345678'), csvCell('Amy A'), csvCell('=1+1'), csvCell("'Tariq")].join(',');
  const { rows } = parseCSV('phone,name,formula,literal\n' + line);
  expect(rows[0].phone).toBe('+254712345678');   // apostrophe stripped (formula char follows)
  expect(rows[0].name).toBe('Amy A');
  expect(rows[0].formula).toBe('=1+1');           // stripped
  expect(rows[0].literal).toBe("'Tariq");         // kept: 'T is not a formula trigger
});
