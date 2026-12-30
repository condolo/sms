/* client/src/utils/lessonColors.js (v5.328.0): subjects on a class's timetable, and
   classes on a teacher's, get different colours. Runs the real file (see register-save.test.js). */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, '../../../client/src/utils/lessonColors.js'), 'utf8');
const box = {};
vm.runInNewContext(`${src.replace(/^export\s+/gm, '')}\nObject.assign(this, { LESSON_COLORS, PLAIN_COLOR, colorsFor, subjectColors, classColors });`, box);
const slots = names => names.map(subject => ({ subject }));

test('subjects sharing a first letter have different colours', () => {
  const names = ['Physics', 'PE', 'Psychology', 'Portuguese', 'Mathematics', 'Music', 'Mandarin'];
  const of = box.subjectColors(slots(names));
  expect(new Set(names.map(n => of({ subject: n }).bg)).size).toBe(names.length);
});

test('22 subjects on one timetable all differ; more than that still get a colour', () => {
  const names = Array.from({ length: 30 }, (_, i) => `Topic ${i}`);
  const first = box.subjectColors(slots(names.slice(0, 22)));
  expect(new Set(names.slice(0, 22).map(n => first({ subject: n }).bg)).size).toBe(22);
  const all = box.subjectColors(slots(names));
  for (const n of names) expect(all({ subject: n })).not.toBe(box.PLAIN_COLOR);
});

test('a common subject keeps its colour whatever else is on the timetable', () => {
  const a = box.subjectColors(slots(['Mathematics', 'English', 'Physics']));
  const b = box.subjectColors(slots(['Zulu', 'Drama', 'Mathematics', 'Art']));
  expect(a({ subject: 'Mathematics' })).toBe(b({ subject: 'Mathematics' }));
});

test('Computer Science is not coloured as Science, nor Physical Education as Physics', () => {
  const names = ['Computer Science', 'Science', 'Physical Education', 'Physics'];
  const of = box.subjectColors(slots(names));
  expect(new Set(names.map(n => of({ subject: n }).bg)).size).toBe(4);
});

test('order, capitals and spaces make no difference', () => {
  const names = ['Drama', 'Latin', 'Dance', 'Zulu', 'Spanish'];
  const a = box.subjectColors(slots(names)), b = box.subjectColors(slots([...names].reverse()));
  for (const n of names) expect(a({ subject: ` ${n.toUpperCase()} ` })).toBe(b({ subject: n }));
});

test("a teacher's classes and streams differ; a lesson with neither is plain", () => {
  const rows = ['Year 7 I', 'Year 8 I', 'Year 8 II', 'Year 10', 'Year 11', 'Year 13', 'Year 12 + Year 13'].map(k => ({ k, subject: 'Physics' }));
  const of = box.classColors(rows, s => s.k);
  expect(new Set(rows.map(r => of(r).bg)).size).toBe(rows.length);
  expect(of({})).toBe(box.PLAIN_COLOR);
  expect(box.subjectColors([{}])({})).toBe(box.PLAIN_COLOR);
});

test('text is readable on every colour (contrast at least 4.5)', () => {
  const lum = h => { const [r, g, b] = [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16) / 255).map(v => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
  for (const c of box.LESSON_COLORS) expect((lum(c.bg) + 0.05) / (lum(c.text) + 0.05)).toBeGreaterThanOrEqual(4.5);
});
