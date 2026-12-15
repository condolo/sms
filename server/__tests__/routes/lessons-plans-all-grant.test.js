/* ============================================================
   Lesson plans — "Manage All Lesson Plans (any teacher)" (v5.298.0)

   Settings → Lessons → Manage All Lesson Plans (lessons__plans_all) was added
   in v5.279.0 but checked only by the old routes/lesson-plans.js, which no
   screen called. The live routes (/api/lessons/plans and the Overview's
   /api/lessons/summary) decided by role name alone, so ticking the row did
   nothing. This proves the live routes now honour it, strictly:
     - a teacher still sees and changes only their own plans;
     - a role without the row is limited to its own plans;
     - View: every teacher's plans and the Overview, but no edit or delete;
     - Edit: can change another teacher's plan;
     - Delete: can delete another teacher's plan;
     - admin and HOD keep their access by role, unchanged.
   Ported from the old route's lesson-plans-oversight.test.js.
   ============================================================ */
'use strict';

let mockJwtUser;
let mockTicked = new Set();
jest.mock('../../middleware/auth', () => ({
  authMiddleware: (req, _res, next) => { req.jwtUser = mockJwtUser; next(); },
}));
jest.mock('../../middleware/rbac', () => ({
  rbac: () => (_req, _res, next) => next(),
  hasExplicitSubGrant: async (_req, mod, sub, action) => mockTicked.has(`${mod}__${sub}:${action}`),
}));
jest.mock('../../middleware/plan', () => ({ planGate: () => (_req, _res, next) => next() }));
jest.mock('../../middleware/module-gate', () => ({ moduleGate: () => (_req, _res, next) => next() }));

const { createFakeDb } = require('../fixtures/fake-tenant-db');
let mockDb;
function mockModel(name) {
  const m = mockDb.model(name);
  // The shared fixture has no findOneAndDelete; DELETE /plans/:id uses it.
  if (!m.findOneAndDelete) {
    m.findOneAndDelete = async (filter) => {
      const [doc] = await m.find(filter).lean();
      if (!doc) return null;
      await m.deleteMany({ id: doc.id, schoolId: doc.schoolId });
      return doc;
    };
  }
  return m;
}
jest.mock('../../utils/tenant-model', () => ({
  tenantContext: (req) => ({ schoolId: req.jwtUser.schoolId }),
  tenantModel: (name) => mockModel(name),
}));
jest.mock('../../utils/model', () => ({ _model: (name) => mockModel(name) }));

const express = require('express');
const supertest = require('supertest');

const S = 'sch_1';
const api = (user) => {
  mockJwtUser = user;
  const a = express();
  a.use(express.json());
  a.use('/api/lessons', require('../../routes/lessons'));
  return supertest(a);
};
const TEACHER   = { userId: 'u_t1',   schoolId: S, role: 'teacher',       roles: ['teacher'] };
const DEAN      = { userId: 'u_dean', schoolId: S, role: 'academic_dean', roles: ['academic_dean'] };
const HOD       = { userId: 'u_hod',  schoolId: S, role: 'hod',           roles: ['hod'] };
const PRINCIPAL = { userId: 'u_p',    schoolId: S, role: 'principal',     roles: ['principal'] };
const tick = (...actions) => { mockTicked = new Set(actions.map(a => `lessons__plans_all:${a}`)); };

beforeEach(() => {
  mockTicked = new Set();
  mockDb = createFakeDb({
    lesson_plans: [
      { id: 'p1', schoolId: S, teacherId: 'u_t1', classId: 'c1', subjectId: 'm', date: '2026-11-20', topicTitle: 'Fractions' },
      { id: 'p2', schoolId: S, teacherId: 'u_t2', classId: 'c2', subjectId: 'e', date: '2026-11-21', topicTitle: 'Poems' },
    ],
  });
});

const ids = (res) => (res.body.data ?? []).map(p => p.id).sort();

describe('GET /plans and /plans/:id', () => {
  test('a teacher still sees only their own plans', async () => {
    const res = await api(TEACHER).get('/api/lessons/plans');
    expect(res.status).toBe(200);
    expect(ids(res)).toEqual(['p1']);
    expect((await api(TEACHER).get('/api/lessons/plans/p2')).status).toBe(403);
  });

  test('a role without the row sees only its own plans (none)', async () => {
    const res = await api(DEAN).get('/api/lessons/plans');
    expect(ids(res)).toEqual([]);
    expect((await api(DEAN).get('/api/lessons/plans/p2')).status).toBe(403);
  });

  test('with View ticked, every teacher\'s plans are listed and readable', async () => {
    tick('read');
    expect(ids(await api(DEAN).get('/api/lessons/plans'))).toEqual(['p1', 'p2']);
    expect((await api(DEAN).get('/api/lessons/plans/p2')).status).toBe(200);
  });

  test('the old route is gone', async () => {
    const a = express();
    a.use('/api/lessons', require('../../routes/lessons'));
    expect(() => require.resolve('../../routes/lesson-plans')).toThrow();
  });
});

describe('PUT and DELETE /plans/:id on another teacher\'s plan', () => {
  test('View alone cannot change or delete it', async () => {
    tick('read');
    expect((await api(DEAN).put('/api/lessons/plans/p2').send({ objectives: 'Changed' })).status).toBe(403);
    expect((await api(DEAN).delete('/api/lessons/plans/p2')).status).toBe(404);
    expect(mockDb.data.lesson_plans.some(p => p.id === 'p2')).toBe(true);
  });

  test('Edit ticked can change it', async () => {
    tick('read', 'update');
    const res = await api(DEAN).put('/api/lessons/plans/p2').send({ objectives: 'Changed' });
    expect(res.status).toBe(200);
    expect(res.body.data.objectives).toBe('Changed');
  });

  test('Delete ticked can delete it', async () => {
    tick('read', 'delete');
    expect((await api(DEAN).delete('/api/lessons/plans/p2')).status).toBe(200);
    expect(mockDb.data.lesson_plans.some(p => p.id === 'p2')).toBe(false);
  });

  test('a teacher cannot change another teacher\'s plan', async () => {
    expect((await api(TEACHER).put('/api/lessons/plans/p2').send({ objectives: 'X' })).status).toBe(403);
  });
});

describe('leadership roles are unchanged', () => {
  test('a principal sees, changes and deletes any plan by role', async () => {
    expect(ids(await api(PRINCIPAL).get('/api/lessons/plans'))).toEqual(['p1', 'p2']);
    expect((await api(PRINCIPAL).put('/api/lessons/plans/p2').send({ objectives: 'P' })).status).toBe(200);
    expect((await api(PRINCIPAL).delete('/api/lessons/plans/p1')).status).toBe(200);
  });

  test('an HOD sees every plan but cannot change another teacher\'s', async () => {
    expect(ids(await api(HOD).get('/api/lessons/plans'))).toEqual(['p1', 'p2']);
    expect((await api(HOD).put('/api/lessons/plans/p2').send({ objectives: 'H' })).status).toBe(403);
  });
});

describe('Overview (GET /summary)', () => {
  test('refused without the row, allowed with View', async () => {
    expect((await api(DEAN).get('/api/lessons/summary')).status).toBe(403);
    tick('read');
    expect((await api(DEAN).get('/api/lessons/summary')).status).toBe(200);
  });
});
