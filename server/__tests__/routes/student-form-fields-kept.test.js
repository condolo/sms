/* v5.322.1 — the student Edit form offered nationality, religion, personal
   email and phone, said "saved", and the server dropped all four; and a blank
   gender refused the whole save. Runs the real route with a mocked database. */
'use strict';
const fs = require('fs');
const path = require('path');

let mockSaved = [];
let mockStudent;
const mockChain = r => { const c = { sort: () => c, skip: () => c, limit: () => c, select: () => c, lean: () => Promise.resolve(r) }; return c; };

jest.mock('../../middleware/auth', () => ({ authMiddleware: (req, _s, n) => { req.jwtUser = { userId: 'u1', schoolId: 'sch_A', role: 'admin', roles: ['admin'] }; n(); } }));
jest.mock('../../middleware/rbac', () => ({ rbac: () => (_q, _s, n) => n(), effectivePerms: async () => true }));
jest.mock('../../middleware/plan', () => ({ planGate: () => (_q, _s, n) => n() }));
jest.mock('../../middleware/module-gate', () => ({ moduleGate: () => (_q, _s, n) => n() }));
jest.mock('../../middleware/scopeMiddleware', () => ({ scopeMiddleware: (_q, _s, n) => n() }));
jest.mock('../../services/audit', () => ({ log: jest.fn() }));
jest.mock('../../utils/model', () => ({
  _model: jest.fn(c => (c === 'students' ? {
    findOne: () => mockChain(mockStudent),
    find: () => mockChain([]),
    findOneAndUpdate: (_f, u) => { mockSaved.push(u.$set ?? u); return mockChain({ ...mockStudent, ...(u.$set ?? u) }); },
  } : { find: () => mockChain([]), findOne: () => mockChain(null), distinct: async () => [], countDocuments: async () => 0, updateMany: async () => ({}) })),
}));

const express = require('express');
const supertest = require('supertest');
const app = express().use(express.json()).use('/api/students', require('../../routes/students'));
const edit = body => supertest(app).put('/api/students/s1').send(body);

beforeEach(() => { mockSaved = []; mockStudent = { id: 's1', _id: 'o1', schoolId: 'sch_A', firstName: 'Ada', lastName: 'Osei', gender: 'female', status: 'active' }; });

test('nationality, religion, personal email and phone are saved', async () => {
  const sent = { nationality: 'Kenyan', religion: 'Christian', email: 'ada@example.com', phone: '+254700000000' };
  const r = await edit(sent);
  expect([r.status, r.body.error]).toEqual([200, undefined]);
  expect(mockSaved[0]).toMatchObject(sent);
});

test('a blank gender saves as empty, and the rest of the form with it', async () => {
  const r = await edit({ gender: '', address: 'Kampala' });
  expect(r.status).toBe(200);
  expect(mockSaved[0]).toMatchObject({ gender: null, address: 'Kampala' });
});

test('a student with an empty gender can be edited; an edit without gender leaves it alone', async () => {
  expect((await edit({ gender: null, address: 'x' })).status).toBe(200);
  await edit({ address: 'y' });
  expect(mockSaved[1]).not.toHaveProperty('gender');
});

test('a wrong gender or email is still refused, and nothing is saved', async () => {
  expect((await edit({ gender: 'abc' })).body.success).toBe(false);
  expect((await edit({ email: 'not-an-email' })).body.success).toBe(false);
  expect(mockSaved).toHaveLength(0);
});

test('every field on the Edit and Enrol forms is one the server keeps', () => {
  const read = (...p) => fs.readFileSync(path.join(__dirname, '../../..', ...p), 'utf8');
  const between = (s, a, b) => { const i = s.indexOf(a), j = s.indexOf(b, i + a.length); expect(i).toBeGreaterThan(-1); expect(j).toBeGreaterThan(i); return s.slice(i, j); };
  const keys = (s, re) => new Set([...s.matchAll(re)].map(m => m[1]));
  const kept = keys(between(read('server/routes/students.js'), 'const StudentCreateSchema', 'const StudentUpdateSchema'), /^ {2}(\w+):/gm);
  ['learnerType', 'learningMode', 'partTimeSchedule'].forEach(k => kept.add(k)); // ...LEARNER_SHAPE
  const onEdit  = keys(between(read('client/src/pages/students/StudentProfile.jsx'), 'function OverviewTab', 'function AttendanceTab'), /\bset\('(\w+)'/g);
  const onEnrol = keys(between(read('client/src/pages/students/StudentList.jsx'), 'const EMPTY = {', '};'), /(\w+):\s/g);
  expect(onEdit.size).toBeGreaterThan(20);
  expect(onEnrol.size).toBeGreaterThan(10);
  expect([...onEdit, ...onEnrol].filter(k => !kept.has(k))).toEqual([]);
});
