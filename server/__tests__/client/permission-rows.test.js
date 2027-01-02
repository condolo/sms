/* v5.355.0 — in every module the server follows each row of Settings → Roles & Permissions,
   the screens follow the same rule, and Settings shows only boxes that do something. */
const fs = require('fs');
const path = require('path');
const { ROW_MODULES, rowRule } = require('../../config/permissionRows');
const { MODULE_REGISTRY, ROW_BOXES, isRetiredRow } = require('../../config/moduleRegistry');

const ROOT = path.join(__dirname, '../../..');
const ROUTES = path.join(ROOT, 'server/routes');
const src = fs.readFileSync(path.join(ROOT, 'client/src/config/access.js'), 'utf8').replace(/^export /gm, '');
const { mayRow } = new Function(`${src}; return { mayRow };`)();
const ACTIONS = ['read', 'create', 'update', 'delete'];
const rows = MODULE_REGISTRY.filter(m => ROW_MODULES.has(m.key)).flatMap(m => m.subs.map(s => [m.key, s.key]));
const server = (perms, role, mod, row, action) => !!rowRule(`${mod}__${row}`)(perms, [role], action);
const client = (permissions, role, mod, row, action) => mayRow({ role, permissions }, mod, row, action);

const shapes = (mod, row) => [
  {}, { [mod]: [] }, { [mod]: ['read'] }, { [mod]: ACTIONS },
  { [mod]: ACTIONS, [`${mod}__${row}`]: [] },
  { [mod]: ACTIONS, [`${mod}__${row}`]: ['read', 'create', 'update'] },
  { [mod]: ACTIONS, [`${mod}__${row}`]: ['read', 'delete'] },
  { [mod]: [], [`${mod}__${row}`]: ACTIONS },                       // leftover ticks, module switched off
  { timetable: ACTIONS, timetable__manage: ACTIONS, [mod]: ACTIONS },
];

test('the server and the screens give the same answer for every row', () => {
  for (const [mod, row] of rows) for (const role of ['teacher', 'principal', 'timetabler', 'chef', 'parent'])
    for (const p of shapes(mod, row)) for (const a of ACTIONS)
      expect([mod, row, role, a, JSON.stringify(p), client(p, role, mod, row, a)]).toEqual([mod, row, role, a, JSON.stringify(p), server(p, role, mod, row, a)]);
});

test('a row never gives more than its module, and an unticked row refuses', () => {
  // Three rows let a person take back what they themselves wrote, or follow a role until saved.
  const own = new Set(['lessons__coverage', 'growth_profile__recommendations', 'growth_profile__verify', 'growth_profile__aspirations']);
  for (const [mod, row] of rows) for (const a of ACTIONS) {
    expect([row, a, server({ [mod]: ACTIONS, [`${mod}__${row}`]: [] }, 'chef', mod, row, a)]).toEqual([row, a, false]);
    expect([row, a, server({ [mod]: [], [`${mod}__${row}`]: ACTIONS }, 'chef', mod, row, a)]).toEqual([row, a, false]);
    if (!own.has(`${mod}__${row}`)) expect([row, a, server({ [mod]: ACTIONS.filter(x => x !== a) }, 'chef', mod, row, a)]).toEqual([row, a, false]);
  }
});

test('"Delete" ticked on View Classes no longer deletes a class', () => {
  const p = { classes: ACTIONS, classes__view: ACTIONS, classes__delete: [] };
  expect([server(p, 'teacher', 'classes', 'delete', 'delete'), server(p, 'teacher', 'classes', 'view', 'read')]).toEqual([false, true]);
});

test('a student with read on Growth Profile and edit on Aspirations keeps editing their aspirations', () => {
  const p = { growth_profile: ['read'], growth_profile__aspirations: ['read', 'create', 'update'] };
  expect([server(p, 'student', 'growth_profile', 'aspirations', 'update'), server(p, 'student', 'growth_profile', 'add_records', 'create')]).toEqual([true, false]);
});

test('a role never saved row by row keeps exactly its module list', () => {
  const p = { students: ['read', 'update'] };
  expect(ACTIONS.map(a => server(p, 'chef', 'students', 'edit', a))).toEqual([true, false, true, false]);
});

test('no route that changes something asks for the whole module any more', () => {
  // These carry a stricter check of their own inside the handler.
  const STRICT_INSIDE = ['students.js', 'report-cards.js put /cycle-label', 'messages.js delete /:id'];
  const left = [];
  for (const f of fs.readdirSync(ROUTES).filter(n => n.endsWith('.js'))) {
    for (const l of fs.readFileSync(path.join(ROUTES, f), 'utf8').split('\n')) {
      const r = l.match(/^router\.(post|put|patch|delete)\('([^']*)'/);
      const g = r && l.match(/rbac\('(\w+)', '(create|update|delete)'\)/);
      if (g && ROW_MODULES.has(g[1])) left.push(`${f} ${r[1]} ${r[2]}`);
    }
  }
  const strictStudents = left.filter(x => x.startsWith('students.js '));
  expect(strictStudents.sort()).toEqual(['students.js delete /:id/portal-account', 'students.js delete /purge',
    'students.js post /:id/parent-account', 'students.js post /:id/portal-account', 'students.js post /bulk-portal-accounts',
    'students.js post /bulk-reset-portal-passwords', 'students.js post /duplicates/resolve', 'students.js post /duplicates/resolve-bulk',
    'students.js post /promote']);
  expect(left.filter(x => !STRICT_INSIDE.some(s => x.startsWith(s)))).toEqual([]);
});

test('every row a route names exists in Settings, with a box that gives that action', () => {
  const gives = { read: 'V', create: 'E', update: 'E', delete: 'D' };
  // No screen does these, or the row's own rule answers them (permissionRows.js).
  const KNOWN = new Set(['attendance__mark delete', 'admissions__delete delete', 'weekly_snapshot__manage create', 'lessons__coverage delete']);
  const bad = [];
  for (const f of fs.readdirSync(ROUTES).filter(n => n.endsWith('.js'))) {
    const text = fs.readFileSync(path.join(ROUTES, f), 'utf8');
    for (const m of text.matchAll(/rbac\('(\w+)', '(read|create|update|delete)', (?:'(\w+)'|\[([^\]]*)\])\)/g)) {
      for (const sub of m[3] ? [m[3]] : [...m[4].matchAll(/'(\w+)'/g)].map(x => x[1])) {
        const key = `${m[1]}__${sub}`, boxes = ROW_BOXES[key];
        if (!ROW_MODULES.has(m[1]) || KNOWN.has(`${key} ${m[2]}`)) continue;
        if (!boxes || !(boxes.includes(gives[m[2]]) || (m[2] === 'read' && !boxes.includes('V')))) bad.push(`${f} ${key} ${m[2]}`);
      }
    }
  }
  expect(bad).toEqual([]);
});

test('rows that did nothing are gone from Settings and no longer count when saved', () => {
  for (const key of ['attendance__edit', 'timetable__edit', 'timetable__assignments', 'elearning__enroll', 'admissions__delete', 'weekly_snapshot__manage']) {
    const [mod, row] = key.split('__');
    expect([key, isRetiredRow(key), MODULE_REGISTRY.find(m => m.key === mod).subs.some(s => s.key === row)]).toEqual([key, true, false]);
  }
  expect(isRetiredRow('attendance__mark')).toBe(false);
});

test('the list Settings falls back to draws the same boxes as the server', () => {
  const page = fs.readFileSync(path.join(ROOT, 'client/src/pages/settings/SettingsPage.jsx'), 'utf8');
  let mod = null;
  const wrong = [];
  for (const l of page.split('\n')) {
    const m = l.match(/^ {2}\{ key: '(\w+)', .*subs: \[/);
    if (m) { mod = m[1]; continue; }
    const s = mod && l.match(/^ {4}\{ key: '(\w+)',.*boxes: '(\w+)'/);
    if (s && ROW_BOXES[`${mod}__${s[1]}`] && ROW_BOXES[`${mod}__${s[1]}`] !== s[2]) wrong.push(`${mod}__${s[1]}`);
  }
  expect(wrong).toEqual([]);
});
