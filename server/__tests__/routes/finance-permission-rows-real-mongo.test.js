/* ============================================================
   The Finance rows in Settings → Roles & Permissions (v5.336.0), with the
   real screen's defaults, the real save, and every Finance route.
     - saving the screen hands out none of the strict rows by itself
     - each box opens its own routes and nothing else, for a role and for one person
   ============================================================ */
'use strict';

let mockUser;
jest.mock('../../middleware/auth', () => ({ ...jest.requireActual('../../middleware/auth'), authMiddleware: (req, _res, next) => { req.jwtUser = { ...mockUser }; next(); } }));
jest.mock('../../middleware/plan', () => ({ ...jest.requireActual('../../middleware/plan'), planGate: () => (_q, _s, n) => n() }));
jest.mock('../../middleware/module-gate', () => ({ ...jest.requireActual('../../middleware/module-gate'), moduleGate: () => (_q, _s, n) => n() }));
jest.mock('../../services/audit', () => ({ log: jest.fn(async () => {}) }));

const fs = require('fs');
const path = require('path');
const { MongoMemoryReplSet } = require('mongodb-memory-server');
const mongoose = require('mongoose');
const express = require('express');
const supertest = require('supertest');
const { invalidatePermCache } = require('../../middleware/rbac');
const { MODULE_REGISTRY, STRICT_KEYS } = require('../../config/moduleRegistry');

const S = 'sch_a';
const ROUTERS = ['finance', 'finance-corrections', 'finance-income', 'finance-expenses', 'finance-budgets', 'finance-reports', 'finance-statements'].map(f => require(`../../routes/${f}`));
const ROUTES = ROUTERS.flatMap(r => r.stack.filter(l => l.route).flatMap(l => Object.keys(l.route.methods).map(m => [m, l.route.path])));
const BOXES = MODULE_REGISTRY.find(m => m.key === 'finance').subs.filter(s => s.strict).flatMap(s => [...s.boxes].map(b => [s.key, b]));

/** What the box a route needs should be: [row, box], 'open' (anyone with Finance), or null (an ordinary row, or Admin alone). */
function needs(method, p) {
  if (/^\/(expenses\/approvals|accounts\/options)|\/decide$/.test(p) || (method === 'get' && ['/expenses/settings', '/expenses/bills/:id', '/summary', '/learner-rates'].includes(p))) return 'open';
  if (p === '/full-finance' || (method === 'put' && p === '/expenses/approval-rules')) return null;
  if (/\/reverse$/.test(p)) return ['reverse_payment', 'E'];
  if (p === '/expenses/bills/:id/payments') return ['pay_expenses', 'E'];
  const row = /^\/income|match-income$/.test(p) ? 'income' : /^\/expenses/.test(p) ? 'expenses' : /^\/budgets/.test(p) ? 'budgets'
    : /^\/(accounts|transfers|statements|statement-lines)/.test(p) ? 'accounts' : /^\/reports/.test(p) ? 'reports' : null;
  if (!row) return null;
  // These only fill in a form that needs E.
  if (['/income/parents', '/income/stock-items', '/expenses/stock-categories'].includes(p)) return [row, 'E'];
  // Confirming a line asks, line by line, for the right to add what it becomes.
  if (p === '/statement-lines/:id/confirm') return [row, 'V'];
  return [row, method === 'get' ? 'V' : /\/(void|cancel)$/.test(p) ? 'D' : 'E'];
}

/** The screen's own functions, read from its source: the browser file cannot be required here. */
const page = fs.readFileSync(path.join(__dirname, '../../../client/src/pages/settings/SettingsPage.jsx'), 'utf8').replace(/\r\n/g, '\n');
const cut = (from, to) => { const i = page.indexOf(from), e = page.indexOf(to, i); if (i < 0 || e < 0) throw new Error(`not found: ${from}`); return page.slice(i, e); };
const ROLES = [...new Set([...cut('function _makeDefaultPerms', '\nfunction _mergePerms').matchAll(/^ {4}([a-z_]+): *\(/gm)].map(m => m[1]))];
const cards = fs.readFileSync(path.join(__dirname, '../../../client/src/config/permissionCards.js'), 'utf8').replace(/^export /gm, '');
const screen = new Function('SYSTEM_ROLES', `${cards}
const PERM_MODULES = [];\n${cut('function _makeDefaultPerms', '\nfunction PChk')}\nreturn { defaults: _makeDefaultPerms, merge: _mergePerms };`)(ROLES);
const fallback = new Function(`${cut('const PERM_MODULES = [', '\nfunction _makeDefaultPerms')}\nreturn PERM_MODULES;`)();

let mongo, api;
const col = c => mongoose.connection.db.collection(c);
const as = (role, extra = {}) => { mockUser = { userId: `u_${role}`, schoolId: S, role, roles: [role], ...extra }; };
const good = r => { if (r.status >= 300) throw new Error(`${r.status} ${JSON.stringify(r.body)}`); return r.body.data; };
const modules = async q => good(await api.get(`/api/settings/modules${q}`));
const save = async modulePermissions => { as('admin'); good(await api.put('/api/settings/school').send({ modulePermissions })); };
const rights = async roleKey => (await col('role_permissions').findOne({ schoolId: S, roleKey })).permissions;
const cell = box => ({ v: box === 'V', e: box === 'E', d: box === 'D' });
/** The routes that let the present user in. Ids match nothing and bodies are empty, so nothing is ever saved. */
const allowed = async () => {
  const out = [];
  for (const [m, p] of ROUTES) {
    const url = `/api/finance${p.replace(/:\w+/g, 'none')}`;
    const r = await (m === 'get' ? api.get(url) : api[m](url).send({}));
    if (r.status >= 500) throw new Error(`${m} ${p}: ${r.status} ${JSON.stringify(r.body)}`);
    if (r.status !== 403) out.push(`${m} ${p}`);
  }
  return out;
};
const expected = (row, box) => ROUTES.filter(([m, p]) => { const n = needs(m, p); return Array.isArray(n) && n[0] === row && n[1] === box; }).map(([m, p]) => `${m} ${p}`);
const open = ROUTES.filter(([m, p]) => needs(m, p) === 'open').map(([m, p]) => `${m} ${p}`);

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(mongo.getUri(), { dbName: 'finance_rows' });
  const app = express().use(express.json({ limit: '5mb' }));
  for (const r of ROUTERS) app.use('/api/finance', r);
  app.use('/api/settings', require('../../routes/settings'));
  api = supertest(app);
}, 180000);
afterAll(async () => { await mongoose.disconnect(); if (mongo) await mongo.stop(); });
beforeEach(async () => {
  for (const { name } of await mongoose.connection.db.listCollections().toArray()) await col(name).deleteMany({});
  const all = ['read', 'create', 'update', 'delete'];
  const admin = Object.fromEntries(MODULE_REGISTRY.flatMap(m => [[m.key, [...all, 'manage_workflow']], ...m.subs.map(s => [`${m.key}__${s.key}`, all])]));
  for (const k of STRICT_KEYS) delete admin[k];
  await col('schools').insertOne({ id: S, name: 'Alpha', plan: 'enterprise', currency: 'KES', fullFinance: { enabled: true } });
  await col('role_permissions').insertMany([['admin', admin], ['finance', { finance: all }], ['deputy_principal', { finance: ['read'] }], ['librarian', { library: all }]].map(([roleKey, permissions]) => ({ schoolId: S, roleKey, permissions })));
  await col('users').insertMany([['u_librarian', 'librarian'], ['u_finance', 'finance'], ['u_deputy_principal', 'deputy_principal']].map(([id, role]) => ({ id, schoolId: S, role, roles: [role], isActive: true })));
  invalidatePermCache(S);
  as('admin');
});

test('the screen lists every strict row with its boxes, also while it waits for the server', async () => {
  const strict = mods => mods.flatMap(m => m.subs.filter(s => s.strict).map(s => [`${m.key}__${s.key}`, s.label, s.boxes]));
  const rows = strict(await modules('?strict=1'));
  expect(rows.map(r => r[0]).sort()).toEqual([...STRICT_KEYS].sort());
  expect(strict(fallback)).toEqual(rows);
  expect(strict(await modules(''))).toEqual([]); // an app from before this version is not told about them
});

test('opening the screen and saving gives the strict rows to nobody but Admin', async () => {
  const perms = screen.defaults(await modules('?strict=1'));
  expect(ROLES).toEqual(expect.arrayContaining(['finance', 'deputy_principal', 'principal', 'deputy', 'hr', 'parent', 'teacher']));
  await save(perms);
  for (const role of ROLES.filter(r => !['admin', 'superadmin'].includes(r))) {
    const p = await rights(role);
    expect([role, [...STRICT_KEYS].filter(k => p[k]?.length)]).toEqual([role, []]);
  }
  // Releasing payroll is for HR and Admin (v5.337.0).
  expect(ROLES.filter(r => Object.values(perms.byRole[r].hr__payroll_release).some(Boolean)).sort()).toEqual(['admin', 'hr', 'superadmin']);
  expect((await rights('finance')).finance__record_payment).toContain('create'); // ordinary rows as before
  // A tick survives the next save, whatever else changes.
  perms.byRole.finance.finance__budgets = cell('V');
  const again = screen.merge(screen.defaults(await modules('?strict=1')), { byRole: { finance: perms.byRole.finance } });
  await save({ byRole: { finance: again.byRole.finance } });
  expect(await rights('finance')).toMatchObject({ finance__budgets: ['read'], finance__reports: [] });
}, 60000);

test('for a role, each box opens exactly its own routes', async () => {
  const blank = Object.fromEntries((await modules('?strict=1')).flatMap(m => m.subs.map(s => [`${m.key}__${s.key}`, cell()])));
  for (const [row, box] of BOXES) {
    await save({ byRole: { librarian: { ...blank, [`finance__${row}`]: cell(box) } } });
    as('librarian');
    const got = await allowed();
    expect([row, box, got.filter(r => !open.includes(r)).sort()]).toEqual([row, box, expected(row, box).sort()]);
    expect([row, box, (await rights('librarian')).finance]).toEqual([row, box, box === 'V' ? ['read'] : []]);
  }
}, 120000);

test.each(['librarian', 'deputy_principal'])('for one %s, each box opens its own routes and leaves the rest as the role has it', async role => {
  as(role);
  const plain = await allowed();
  for (const [row, box] of BOXES) {
    await col('role_permissions').deleteMany({ schoolId: S, userId: `u_${role}` }); // ticks add up; look at one at a time
    await save({ byUser: { [`u_${role}`]: { [`finance__${row}`]: cell(box) } } });
    as(role);
    const extra = (await allowed()).filter(r => !plain.includes(r) && !open.includes(r));
    expect([role, row, box, extra.sort()]).toEqual([role, row, box, expected(row, box).sort()]);
  }
}, 120000);
