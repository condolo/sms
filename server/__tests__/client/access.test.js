/* What each role may see (v5.345.0): client/src/config/access.js and the Finance
   sections, run for real. Nothing a role was not given may appear. */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = f => fs.readFileSync(path.join(__dirname, '../../../client/src', f), 'utf8')
  .replace(/^import[\s\S]*?;\s*$/gm, '').replace(/^export\s+(default\s+)?/gm, '');
const box = {};
const icons = [...`${fs.readFileSync(path.join(__dirname, '../../../client/src/pages/finance/constants.js'), 'utf8')}
${fs.readFileSync(path.join(__dirname, '../../../client/src/config/financeSections.js'), 'utf8')}`.matchAll(/import \{([^}]*)\} from 'lucide-react'/g)]
  .flatMap(m => m[1].split(',').map(x => x.trim())).filter(Boolean);
vm.runInNewContext(`var ${[...new Set(icons)].join(', ')};
${src('config/access.js')}
{ ${src('pages/finance/constants.js')}; var FEE_TABS = TABS; }
${src('config/financeSections.js')}
Object.assign(this, { canOpen, canOpenPath, mayRow, mayStrictRow, seesAll, feeTabs, financeSections, mayReport });`, box);
const { canOpen, canOpenPath, mayRow, mayStrictRow, seesAll, feeTabs, financeSections, mayReport } = box;

const REGISTRY = require('../../config/moduleRegistry');
const person = (permissions, more = {}) => ({ role: 'finance', permissions, duties: [], ...more });
const RUDS = ['read', 'create', 'update', 'delete'];
const ids = list => [...list].map(t => t.id);

test('nothing ticked: no module opens, except My HR', () => {
  const mods = ['students', 'teachers', 'classes', 'attendance', 'finance', 'behaviour', 'council', 'grades', 'report_cards',
    'admissions', 'timetable', 'subjects', 'messages', 'settings', 'events', 'reports', 'library', 'transport', 'hostel',
    'medical', 'inventory', 'lessons', 'elearning', 'resources', 'growth_profile', 'weekly_snapshot'];
  expect(mods.filter(m => canOpen(person({}), m))).toEqual([]);
  expect(canOpen(person({}), 'hr')).toBe(true);
  expect(canOpen(null, 'hr')).toBe(false);
});

test('Admin and Super Admin see everything, whatever is saved', () => {
  for (const u of [person({}, { role: 'superadmin' }), person({}, { role: 'admin' }), person({}, { role: 'teacher', roles: ['teacher', 'admin'] })]) {
    expect(seesAll(u)).toBe(true);
    expect([canOpen(u, 'finance'), canOpenPath(u, '/settings'), mayRow(u, 'finance', 'budgets', 'delete'), mayStrictRow(u, 'students', 'purge', 'delete')]).toEqual([true, true, true, true]);
  }
});

test('a row answers for itself: one ticked row does not show its neighbours', () => {
  const u = person({ students: ['read', 'delete'], students__list: ['read'], students__edit: [], students__delete: ['delete'] });
  expect(mayRow(u, 'students', 'edit', 'update')).toBe(false);
  expect(mayRow(u, 'students', 'delete', 'delete')).toBe(true);
  expect(mayRow(u, 'students', 'delete', 'read')).toBe(false);
});

test('a role never saved in Settings has no rows and looks as it always did', () => {
  const u = person({ students: ['read', 'update'] });
  expect([canOpen(u, 'students'), mayRow(u, 'students', 'edit', 'update'), mayRow(u, 'students', 'delete', 'delete')]).toEqual([true, true, false]);
  expect(mayStrictRow(u, 'students', 'portal_accounts', 'update')).toBe(false);
});

test('a module with only a side row ticked stays out of the menu', () => {
  const u = person({ students: ['read'], students__list: [], students__export: ['read'] });
  expect(canOpen(u, 'students')).toBe(false);
  expect(canOpenPath(u, '/students')).toBe(false);
});

test('page addresses follow the same rule, and a profile needs its own row', () => {
  const u = person({ students: ['read'], students__list: ['read'], students__profile: [], reports: ['read'], reports__view: ['read'] });
  expect([canOpenPath(u, '/students'), canOpenPath(u, '/students/abc'), canOpenPath(u, '/reports'), canOpenPath(u, '/reports/academic'), canOpenPath(u, '/finance/budgets')])
    .toEqual([true, false, true, false, false]);
  for (const open of ['/', '/dashboard', '/help', '/profile', '/changelog']) expect([open, canOpenPath(u, open)]).toEqual([open, true]);
});

test('a named officer reaches the module without a tick; before the server has said, nobody is turned away', () => {
  expect(canOpen(person({}, { duties: ['behaviour'] }), 'behaviour')).toBe(true);
  expect(canOpen(person({}, { duties: ['behaviour'] }), 'attendance')).toBe(false);
  expect(canOpen(person({}, { duties: undefined }), 'behaviour')).toBe(false);
  expect(canOpenPath(person({}, { duties: undefined }), '/behaviour')).toBe(true);
});

test('Finance: every tab under Fees and every section opens with its own row only', () => {
  const rows = REGISTRY.MODULE_REGISTRY.find(m => m.key === 'finance').subs;
  const only = key => {
    const p = { finance: RUDS };
    rows.forEach(r => { p[`finance__${r.key}`] = r.key === key ? RUDS : []; });
    return person(p);
  };
  expect(ids(feeTabs(only('payments')))).toEqual(expect.arrayContaining(['summary', 'payments']));
  expect(ids(feeTabs(only('payments')))).not.toContain('invoices');
  expect(ids(feeTabs(only('budgets')))).toEqual([]);
  expect(ids(financeSections(only('budgets'), true))).toEqual(['budget']);
  expect(ids(financeSections(only('expenses'), true))).not.toContain('budget');
  expect(ids(financeSections(only('budgets'), false))).toEqual([]);
  expect(ids(financeSections(only('invoices'), false))).toEqual(['fees']);
});

test('a report needs its own row and the module its figures come from', () => {
  const u = person({ reports: ['read'], reports__view: [], reports__finance_analytics: ['read'], reports__attendance_analytics: ['read'], attendance: ['read'] });
  expect([mayReport(u, 'attendance_analytics'), mayReport(u, 'finance_analytics'), mayReport(u, 'view')]).toEqual([true, false, false]);
  expect(canOpen(person({ reports: ['read'], reports__finance_analytics: ['read'] }), 'reports')).toBe(false);
});

test('the HR page: the Staff tab does not bring payroll or documents with it', () => {
  const page = fs.readFileSync(path.join(__dirname, '../../../client/src/pages/hr/HRPage.jsx'), 'utf8');
  for (const right of ['canApproveLeave', 'canViewPayroll', 'canManagePayroll', 'canViewDocuments']) {
    const line = page.split('\n').find(l => new RegExp(`const ${right}\\s*=`).test(l));
    expect([right, /isHR/.test(line)]).toEqual([right, false]);
  }
});
