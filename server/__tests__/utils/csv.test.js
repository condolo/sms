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

test('negative numbers are data, not formulas (zod-4 reviewer #6)', () => {
  expect(csvCell(-5)).toBe('"-5"');
  expect(csvCell(-3.14)).toBe('"-3.14"');
  expect(csvCell('-5')).toBe('"-5"');
  expect(csvCell(0)).toBe('"0"');
});

test('a trigger after leading whitespace/newline is still guarded', () => {
  expect(csvCell(' =1+1').startsWith(`"'`)).toBe(true);
  expect(csvCell('\n=1+1').startsWith(`"'`)).toBe(true);
});

test('negative numbers survive the export -> import round-trip', () => {
  const { rows } = parseCSV('amt,phone\n' + [csvCell(-5), csvCell('+254712345678')].join(','));
  expect(rows[0].amt).toBe('-5');
  expect(rows[0].phone).toBe('+254712345678');
});

test('a data apostrophe before a formula lead round-trips (reviewer F4)', () => {
  expect(csvCell("'=x")).toBe("\"''=x\"");
  const { rows } = parseCSV('p\n' + csvCell("'=x"));
  expect(rows[0].p).toBe("'=x");
});

test('NBSP before a formula trigger is guarded (reviewer F5)', () => {
  expect(csvCell('\u00A0=1+1').startsWith(`"'`)).toBe(true);
});

test('quoted multi-line cells round-trip as one row (PR59 review F5)', () => {
  const line = [csvCell('line1\nline2'), csvCell('X1')].join(',');
  const { rows } = parseCSV('note,code\n' + line);
  expect(rows).toHaveLength(1);
  expect(rows[0].note).toBe('line1\nline2');
  expect(rows[0].code).toBe('X1');
});
