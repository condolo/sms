/* ============================================================
   Calendar events reach every dashboard (v5.348.0).

   Events are saved with startDate/endDate. Reads that asked for `date`,
   or for a `data` list GET /events never sent, came back empty.
   ============================================================ */
'use strict';

const S = 'sch_a';
let mockUser, mockDb;

jest.mock('../../middleware/auth', () => ({ authMiddleware: (req, _r, n) => { req.jwtUser = mockUser; n(); } }));
jest.mock('../../middleware/tenant', () => ({ tenantMiddleware: (_q, _r, n) => n() }));
jest.mock('../../middleware/rbac', () => ({ rbac: () => (_q, _r, n) => n(), hasExplicitSubGrant: jest.fn(async () => false) }));
jest.mock('../../middleware/plan', () => ({ planGate: () => (_q, _r, n) => n() }));
jest.mock('../../middleware/module-gate', () => ({ moduleGate: () => (_q, _r, n) => n() }));
jest.mock('../../utils/tenant-model', () => ({
  tenantModel: (name) => mockDb.model(name),
  tenantContext: (req) => ({ schoolId: req.jwtUser.schoolId }),
}));

const express = require('express');
const request = require('supertest');
const { createFakeDb } = require('../fixtures/fake-tenant-db');

const day = (n) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
// A plain string here: the fake database cannot search inside a list, MongoDB can.
const ev = (title, from, to, audience = 'all', schoolId = S) => ({ id: title, schoolId, title, startDate: day(from), endDate: day(to), category: 'general', audience });

const app = express();
app.use(express.json());
app.use('/events', require('../../routes/events'));
app.use('/parent', require('../../routes/parent-portal'));
const titles = (rows) => rows.map(e => e.title);

beforeEach(() => {
  mockUser = { schoolId: S, userId: 'u1', role: 'superadmin', roles: ['superadmin'], studentIds: [], guardianOf: [] };
  mockDb = createFakeDb({
    events: [
      ev('Finished', -5, -4), ev('Running', -1, 2), ev('Workshop', 3, 3), ev('Parents meeting', 5, 5, 'parents'),
      ev('Staff only', 4, 4, 'staff'), ev('Other school', 3, 3, 'all', 'sch_b'),
    ],
    announcements: [], messages: [], users: [], students: [],
  });
});

test('the staff dashboard read: running and coming events, first N only, with the full count', async () => {
  const { body } = await request(app).get('/events').query({ from: day(0), ongoing: 1, limit: 2 });
  expect(titles(body.events)).toEqual(['Running', 'Workshop']);
  expect(body.total).toBe(4);
});

test('the Events page read is as before: by start date, no limit', async () => {
  const { body } = await request(app).get('/events').query({ from: day(0) });
  expect(titles(body.events)).toEqual(['Workshop', 'Staff only', 'Parents meeting']);
  const month = await request(app).get('/events').query({ from: day(-9), to: day(3), ongoing: 1 });
  expect(titles(month.body.events)).toEqual(['Finished', 'Running', 'Workshop']);
});

test('a parent\'s notices carry dated events for parents, never staff-only or another school\'s', async () => {
  mockUser = { schoolId: S, userId: 'p1', role: 'parent', roles: ['parent'], studentIds: ['s1'], guardianOf: ['s1'] };
  const res = await request(app).get('/parent/notices');
  expect(res.status).toBe(200);
  expect(titles(res.body.data.events)).toEqual(['Running', 'Workshop', 'Parents meeting']);
  expect(res.body.data.events.every(e => e.date === e.startDate && e.date)).toBe(true);
});
