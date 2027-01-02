/* Settings → Roles & Permissions → Exams (v5.354.0): one card, one row per tab, and the
   server and the screen agree on what each tick gives. */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { EXAM_ROWS } = require('../../config/examRows');
const { MODULE_REGISTRY, ROW_BOXES, isRetiredRow } = require('../../config/moduleRegistry');

const box = {};
const src = f => fs.readFileSync(path.join(__dirname, '../../../client/src/config', f), 'utf8').replace(/^export\s+/gm, '');
vm.runInNewContext(`${src('access.js')}\n${src('permissionCards.js')}\nObject.assign(this, { mayExam, canOpen, permissionCards, fillExamRows });`, box);
const { mayExam, canOpen, permissionCards, fillExamRows } = box;

const R = ['read'], RCU = ['read', 'create', 'update'], ALL = ['read', 'create', 'update', 'delete'];
const server = (role, p, key, a) => !!EXAM_ROWS[key](p, [role], a);
const screen = (role, p, key, a) => mayExam({ role, permissions: p }, ...key.split('__'), a);

/* Shapes of saved roles found in real schools. */
const PEOPLE = {
  'teacher, never saved': ['teacher', { grades: RCU, exams: R, assessment: RCU }],
  'teacher, fully ticked': ['teacher', { grades: ALL, exams: ALL, assessment: ALL, assessment__lock: ALL, exams__create: ALL, exams__delete: ALL, exams__view: ALL, grades__enter_marks: ALL, grades__view_grades: ALL }],
  'teacher, delete off': ['teacher', { grades: ALL, exams: ALL, assessment: R, assessment__lock: R, exams__create: ALL, exams__delete: [], exams__view: ALL, grades__enter_marks: RCU, grades__view_grades: ALL }],
  'deputy, never saved': ['deputy_principal', { grades: R, exams: RCU, assessment: ALL }],
  'principal, never saved': ['principal', { grades: ALL, exams: ALL, assessment: ALL }],
  'nurse with leftover ticks': ['nurse', { grades: [], exams: [], assessment: [], assessment__lock: RCU, exams__view: R, exams__create: R, grades__view_grades: R, grades__enter_marks: RCU }],
  'finance with the whole-school row': ['finance', { grades: [], exams: [], assessment: [], report_cards: R, grades__view_grades: [], assessment__lock: [], reports__mark_list_school_wide: R }],
  parent: ['parent', { grades: R, report_cards: R }],
};

test.each(Object.entries(PEOPLE))('server and screen agree: %s', (_, [role, p]) => {
  for (const key of ['assessment__lock', 'assessment__kg_templates', 'grades__mark_list', 'grades__reminders', 'grades__past_results']) {
    for (const a of ALL) expect([key, a, screen(role, p, key, a)]).toEqual([key, a, server(role, p, key, a)]);
  }
});

test('nobody gains anything from leftover or side ticks', () => {
  for (const who of ['nurse with leftover ticks', 'finance with the whole-school row']) {
    const [role, p] = PEOPLE[who];
    for (const key of Object.keys(EXAM_ROWS)) for (const a of ALL) expect([who, key, a, server(role, p, key, a)]).toEqual([who, key, a, false]);
    expect(canOpen({ role, permissions: p }, 'grades')).toBe(false);
  }
});

test('a teacher never saved in Settings cannot change the assessment set-up, but can read it', () => {
  const [role, p] = PEOPLE['teacher, never saved'];
  expect(server(role, p, 'assessment__lock', 'update')).toBe(false);
  expect(server(role, p, 'assessment__setup_read', 'read')).toBe(true);
  expect(server(role, p, 'grades__enter_marks', 'create')).toBe(true);
});

test('Configuration off still lets a teacher read names and weights; a parent never could', () => {
  const p = { grades: RCU, exams: R, assessment: [], assessment__lock: [] };
  expect(server('teacher', p, 'assessment__setup_read', 'read')).toBe(true);
  expect(server('parent', PEOPLE.parent[1], 'assessment__setup_read', 'read')).toBe(false);
});

test('Delete off means no deleting, whatever is ticked beside it', () => {
  const [role, p] = PEOPLE['teacher, delete off'];
  expect(server(role, p, 'exams__delete', 'delete')).toBe(false);
  expect(server(role, p, 'exams__create', 'update')).toBe(true);
});

test('the Exams card holds every tab, in order, each row once, and no other module lost a row', () => {
  const cards = permissionCards(MODULE_REGISTRY);
  const exams = cards.find(c => c.key === 'exams');
  expect([...exams.rows].map(r => r.pk)).toEqual(['exams__view', 'exams__create', 'exams__delete', 'grades__view_grades', 'grades__enter_marks',
    'grades__mark_list', 'reports__mark_list_school_wide', 'grades__export', 'grades__mark_submissions', 'grades__reminders',
    'assessment__kg_templates', 'grades__past_results', 'assessment__lock']);
  expect(cards.some(c => ['grades', 'assessment'].includes(c.key))).toBe(false);
  const all = [...cards].flatMap(c => [...c.rows].map(r => r.pk));
  expect(new Set(all).size).toBe(all.length);
  expect(all.length).toBe(MODULE_REGISTRY.reduce((n, m) => n + m.subs.length, 0));
});

test("the page's fallback list has the same rows and boxes as the server", () => {
  const page = fs.readFileSync(path.join(__dirname, '../../../client/src/pages/settings/SettingsPage.jsx'), 'utf8');
  for (const m of MODULE_REGISTRY) for (const s of m.subs.filter(x => x.card)) {
    const line = page.split('\n').find(l => l.includes(`label: '${s.label}'`)) ?? '';
    expect(line).toContain(`key: '${s.key}'`);
    expect(line).toContain(`boxes: '${s.boxes}'`);
  }
});

test('new rows start as the tick that decided them before, and a saved one is left alone', () => {
  const T = { v: true, e: true, d: true }, N = { v: false, e: false, d: false };
  const full = fillExamRows({ grades__view_grades: T, grades__enter_marks: T, assessment__lock: T, grades__mark_submissions: N });
  expect([full.grades__mark_list.v, full.grades__reminders.e, full.grades__past_results.e, full.assessment__kg_templates.e]).toEqual([true, true, true, true]);
  const plain = fillExamRows({ grades__view_grades: T, grades__enter_marks: { v: true, e: true, d: false }, assessment__lock: N });
  expect([plain.grades__mark_list.v, plain.grades__reminders.v, plain.grades__reminders.e, plain.grades__past_results.e, plain.assessment__kg_templates.e]).toEqual([true, true, false, false, false]);
  const kept = fillExamRows({ grades__view_grades: T, grades__mark_list: N }, { grades__mark_list: N });
  expect(kept.grades__mark_list.v).toBe(false);
});

test('saving keeps the older publishing row, which real roles still publish with', () => {
  expect(isRetiredRow('grades__report_generate')).toBe(false);
  expect([isRetiredRow('exams__lock'), isRetiredRow('grades__create_exam'), isRetiredRow('grades__mark_list'), isRetiredRow('hr__anything')]).toEqual([true, true, false, false]);
});

test('boxes that do nothing are listed as such', () => {
  expect([ROW_BOXES.exams__view, ROW_BOXES.exams__delete, ROW_BOXES.assessment__lock]).toEqual(['V', 'D', 'E']);
});
