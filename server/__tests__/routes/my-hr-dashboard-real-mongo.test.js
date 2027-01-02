/* ============================================================
   A teacher's own leave and payslip on their dashboard (v5.356.1).
   Real routes, real tenantModel, in-memory MongoDB.

   Leave and payroll are keyed by the login id; the dashboard looked them up by
   the staff-record id, so it never showed any. Payroll made before a login
   existed is keyed by the staff-record id and must be found too, without ever
   showing one person another person's pay.
   ============================================================ */
'use strict';

let mockUser;
jest.mock('../../middleware/auth', () => ({ ...jest.requireActual('../../middleware/auth'), authMiddleware: (req, _res, next) => { req.jwtUser = { ...mockUser }; next(); } }));
jest.mock('../../middleware/plan', () => ({ ...jest.requireActual('../../middleware/plan'), planGate: () => (_q, _s, n) => n() }));
jest.mock('../../services/audit', () => ({ log: jest.fn(async () => {}) }));

const { MongoMemoryReplSet } = require('mongodb-memory-server');
const mongoose = require('mongoose');
const express = require('express');
const supertest = require('supertest');
const { invalidateModuleConfigCache } = require('../../middleware/module-gate');

const S = 'sch_a', B = 'sch_b';
let mongo, api;
const col = (c) => mongoose.connection.db.collection(c);
const as = (userId, email, schoolId = S) => { mockUser = { userId, schoolId, role: 'teacher', roles: ['teacher'], email }; };
const dash = async () => { const r = await api.get('/api/teacher-portal/dashboard'); expect(r.status).toBe(200); return r.body.data.hr; };
const mine = async () => { const r = await api.get('/api/hr/payroll/mine'); expect(r.status).toBe(200); return r.body.data.map(p => p.id); };
const leave = (id, staffId, status, day, schoolId = S) => ({ id, schoolId, staffId, type: 'sick', startDate: '2026-11-02', endDate: '2026-11-03', days: 2, status, createdAt: new Date(Date.UTC(2026, 10, day)) });
const pay = (id, staffId, payPeriod, netSalary, schoolId = S) => ({ id, schoolId, staffId, payPeriod, netSalary, basicSalary: netSalary, status: 'paid' });

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(mongo.getUri(), { dbName: 'myhr' });
  const app = express();
  app.use(express.json());
  app.use('/api/teacher-portal', require('../../routes/teacher-portal'));
  app.use('/api/hr', require('../../routes/hr'));
  api = supertest(app);
}, 180000);
afterAll(async () => { await mongoose.disconnect(); if (mongo) await mongo.stop(); });

beforeEach(async () => {
  for (const { name } of await mongoose.connection.db.listCollections().toArray()) await col(name).deleteMany({});
  [S, B].forEach(invalidateModuleConfigCache);
  await col('schools').insertMany([{ id: S, name: 'A' }, { id: B, name: 'B' }]);
  await col('users').insertMany([
    { id: 'u_tess', schoolId: S, email: 'tess@a.test', role: 'teacher' },
    { id: 'u_omar', schoolId: S, email: 'omar@a.test', role: 'teacher' },
    { id: 'u_solo', schoolId: S, email: 'solo@a.test', role: 'teacher' },
    { id: 'u_tess', schoolId: B, email: 'tess@b.test', role: 'teacher' },
  ]);
  await col('teachers').insertMany([
    { id: 't_tess', schoolId: S, userId: 'u_tess', email: 'tess@a.test', firstName: 'Tess', lastName: 'T' },
    { id: 't_omar', schoolId: S, userId: 'u_omar', email: 'omar@a.test', firstName: 'Omar', lastName: 'O' },
    { id: 't_tess', schoolId: B, userId: 'u_tess', email: 'tess@b.test', firstName: 'Other', lastName: 'B' },
  ]);
  await col('leave_requests').insertMany([
    leave('l1', 'u_tess', 'pending', 1), leave('l2', 'u_tess', 'approved', 2), leave('l3', 'u_tess', 'approved', 3), leave('l4', 'u_tess', 'rejected', 4),
    leave('o1', 'u_omar', 'pending', 5), leave('b1', 'u_tess', 'pending', 6, B), leave('s1', 'u_solo', 'pending', 7),
  ]);
  await col('payroll').insertMany([
    pay('p_old', 't_tess', '2026-09', 100), pay('p_new', 'u_tess', '2026-10', 200),
    pay('p_omar', 'u_omar', '2026-12', 900), pay('p_omar_old', 't_omar', '2026-12', 901), pay('p_b', 'u_tess', '2026-12', 999, B), pay('p_b2', 't_tess', '2026-12', 998, B),
  ]);
  as('u_tess', 'tess@a.test');
});

test('the dashboard shows my three latest leave requests and my latest payslip', async () => {
  const hr = await dash();
  expect(hr.recentLeave.map(l => l.id)).toEqual(['l4', 'l3', 'l2']);
  expect(hr.latestPayroll).toMatchObject({ payPeriod: '2026-10', netSalary: 200 });
  expect(hr.enabled).toBe(true);
});

test('a waiting request is counted even when three newer ones have been decided', async () => {
  expect((await dash()).pendingLeaveCount).toBe(1);
});

test('payroll made before I had a login is mine too, on the dashboard, My Payslips and the PDF', async () => {
  await col('payroll').deleteOne({ id: 'p_new' });
  expect((await dash()).latestPayroll).toMatchObject({ payPeriod: '2026-09', netSalary: 100 });
  expect(await mine()).toEqual(['p_old']);
  expect((await api.get('/api/hr/payroll/p_old/pdf')).status).toBe(200);
});

test('I never see a colleague\'s pay or another school\'s, even with the same ids', async () => {
  expect(await mine()).toEqual(['p_new', 'p_old']);
  for (const id of ['p_omar', 'p_omar_old']) expect((await api.get(`/api/hr/payroll/${id}/pdf`)).status).toBe(403);
  for (const id of ['p_b', 'p_b2']) expect((await api.get(`/api/hr/payroll/${id}/pdf`)).status).toBe(404);
});

test('a staff record with my email but linked to another login is not mine', async () => {
  await col('teachers').insertOne({ id: 't_shared', schoolId: S, userId: 'u_omar', email: 'tess@a.test' });
  await col('payroll').insertOne(pay('p_shared', 't_shared', '2026-12', 555));
  expect(await mine()).toEqual(['p_new', 'p_old']);
  expect((await dash()).latestPayroll.netSalary).toBe(200);
  expect((await api.get('/api/hr/payroll/p_shared/pdf')).status).toBe(403);
});

test('a login with no staff record still sees its own leave', async () => {
  as('u_solo', 'solo@a.test');
  const hr = await dash();
  expect(hr.recentLeave.map(l => l.id)).toEqual(['s1']);
  expect(hr.pendingLeaveCount).toBe(1);
  expect(hr.latestPayroll).toBeNull();
});

test('with the HR module switched off the dashboard shows no leave or pay', async () => {
  await col('schools').updateOne({ id: S }, { $set: { moduleConfig: [{ key: 'hr', enabled: false }] } });
  invalidateModuleConfigCache(S);
  expect(await dash()).toEqual({ recentLeave: [], pendingLeaveCount: 0, latestPayroll: null, enabled: false });
});
