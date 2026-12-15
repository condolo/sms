/* ============================================================
   server/routes/subjects.js

   Reported directly (2026-10-14): a deleted subject is soft-deleted
   (isActive:false), vanishes from GET / with no way to find it again,
   yet its code permanently blocked creating or editing another subject
   to use that same code — the uniqueness checks in POST/PUT never
   scoped to active-only. Fixed by scoping those checks to active
   subjects, adding ?includeInactive=true to GET / so a deactivated
   subject is traceable again, and a dedicated reactivate route.

   All DB calls are mocked — no MongoDB required.
   ============================================================ */
'use strict';

const SCHOOL = 'sch_1';

jest.mock('../../middleware/auth', () => ({
  authMiddleware: (req, _res, next) => { req.jwtUser = { userId: 'usr_admin', schoolId: SCHOOL, role: 'admin', roles: ['admin'] }; next(); },
}));
jest.mock('../../middleware/rbac', () => ({ rbac: () => (_req, _res, next) => next() }));
jest.mock('../../middleware/module-gate', () => ({ moduleGate: () => (_req, _res, next) => next() }));

function mockChain(result) {
  return { lean: () => Promise.resolve(result), select: () => mockChain(result), sort: () => mockChain(result), limit: () => mockChain(result) };
}
function matches(doc, filter) {
  return Object.entries(filter || {}).every(([k, v]) => {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      if ('$ne' in v) return doc[k] !== v.$ne;
      if ('$exists' in v) return (doc[k] !== undefined) === v.$exists;
    }
    return doc[k] === v;
  });
}
let mockStores;
let mockCreateThrows = false;
function mockCollFor(col) {
  const docs = () => mockStores[col] || (mockStores[col] = []);
  return {
    find:    (filter) => mockChain(docs().filter(d => matches(d, filter))),
    findOne: (filter) => mockChain(docs().find(d => matches(d, filter)) ?? null),
    create:  async (doc) => {
      if (mockCreateThrows) { const e = new Error('E11000 duplicate key'); e.code = 11000; throw e; }
      const d = { ...doc }; docs().push(d); return { ...d, toObject: () => d };
    },
    findOneAndUpdate: (filter, update) => {
      const d = docs().find(x => matches(x, filter));
      if (!d) return { then: (res) => res(null) };
      Object.assign(d, update);
      return { then: (res) => res({ ...d, toObject: () => d }) };
    },
  };
}
jest.mock('../../utils/tenant-model', () => ({
  tenantContext: (req) => ({ schoolId: req.jwtUser.schoolId }),
  tenantModel: (col) => mockCollFor(col),
}));

const express   = require('express');
const supertest = require('supertest');
const subjectsRouter = require('../../routes/subjects');

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/subjects', subjectsRouter);
  return app;
}

beforeEach(() => {
  mockStores = {
    departments: [{ id: 'dep_1', schoolId: SCHOOL, name: 'Sciences' }],
    subjects: [],
  };
});

describe('GET /api/subjects — inactive subjects hidden by default, visible with ?includeInactive=true', () => {
  test('a deactivated subject is excluded from the default list', async () => {
    mockStores.subjects = [
      { id: 'sub_1', schoolId: SCHOOL, name: 'Biology', code: 'BIO', departmentId: 'dep_1', isActive: true },
      { id: 'sub_2', schoolId: SCHOOL, name: 'Old Subject', code: 'OLD', departmentId: 'dep_1', isActive: false },
    ];
    const res = await supertest(buildApp()).get('/api/subjects');
    expect(res.body.data.map(s => s.id)).toEqual(['sub_1']);
  });

  test('?includeInactive=true returns both, making the deactivated one traceable again', async () => {
    mockStores.subjects = [
      { id: 'sub_1', schoolId: SCHOOL, name: 'Biology', code: 'BIO', departmentId: 'dep_1', isActive: true },
      { id: 'sub_2', schoolId: SCHOOL, name: 'Old Subject', code: 'OLD', departmentId: 'dep_1', isActive: false },
    ];
    const res = await supertest(buildApp()).get('/api/subjects?includeInactive=true');
    expect(res.body.data.map(s => s.id).sort()).toEqual(['sub_1', 'sub_2']);
  });
});

describe('POST /api/subjects — code uniqueness scoped to active subjects only', () => {
  // v5.277.0 (Trinity, 2026-11-17): this used to expect 201, but the real
  // database keeps one subject per code per school (index sub_school_code)
  // and these mocks have no index, so in production it was always a 500.
  // Now: point at the deleted subject so it is reactivated, links intact.
  test('a code held by a deleted subject: 409 naming that subject, nothing created', async () => {
    mockStores.subjects = [
      { id: 'sub_old', schoolId: SCHOOL, name: 'Old Subject', code: 'OLD', departmentId: 'dep_1', isActive: false },
    ];
    const res = await supertest(buildApp()).post('/api/subjects').send({ name: 'New Subject', code: 'old', departmentId: 'dep_1' });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({ code: 'INACTIVE_SUBJECT_EXISTS', subjectId: 'sub_old', subjectName: 'Old Subject' });
    expect(mockStores.subjects).toHaveLength(1);
  });

  test('POST applies schema defaults when optional fields are omitted (reviewer #3)', async () => {
    const res = await supertest(buildApp()).post('/api/subjects').send({ name: 'New Subject', code: 'NEW1', departmentId: 'dep_1' });
    expect(res.status).toBe(201);
    const createdSubj = mockStores.subjects.find(s => s.code === 'NEW1');
    expect(createdSubj.sections).toEqual(['all']);
    expect(createdSubj.isCompulsory).toBe(false);
    expect(createdSubj.order).toBe(0);
  });

  test('a duplicate-key error from the database is a 409, not "Internal server error"', async () => {
    mockCreateThrows = true;
    try {
      const res = await supertest(buildApp()).post('/api/subjects').send({ name: 'Race', code: 'RACE', departmentId: 'dep_1' });
      expect(res.status).toBe(409);
    } finally { mockCreateThrows = false; }
  });

  test('a code held by an ACTIVE subject is still refused', async () => {
    mockStores.subjects = [
      { id: 'sub_1', schoolId: SCHOOL, name: 'Biology', code: 'BIO', departmentId: 'dep_1', isActive: true },
    ];
    const res = await supertest(buildApp()).post('/api/subjects').send({ name: 'Biology II', code: 'BIO', departmentId: 'dep_1' });
    expect(res.status).toBe(409);
  });
});

describe('PUT /api/subjects/:id — same active-only code scoping', () => {
  test('editing a subject to take a deleted subject\x27s code: 409 naming it (was a 500 in production)', async () => {
    mockStores.subjects = [
      { id: 'sub_1', schoolId: SCHOOL, name: 'Biology', code: 'BIO', departmentId: 'dep_1', isActive: true },
      { id: 'sub_old', schoolId: SCHOOL, name: 'Old Subject', code: 'OLD', departmentId: 'dep_1', isActive: false },
    ];
    const res = await supertest(buildApp()).put('/api/subjects/sub_1').send({ name: 'Biology', code: 'OLD', departmentId: 'dep_1' });
    expect(res.status).toBe(409);
    expect(res.body.error.message).toMatch(/deleted subject "Old Subject"/);
    expect(mockStores.subjects[0].code).toBe('BIO');
  });

  test('editing to a code held by another ACTIVE subject is still refused', async () => {
    mockStores.subjects = [
      { id: 'sub_1', schoolId: SCHOOL, name: 'Biology', code: 'BIO', departmentId: 'dep_1', isActive: true },
      { id: 'sub_2', schoolId: SCHOOL, name: 'Chemistry', code: 'CHEM', departmentId: 'dep_1', isActive: true },
    ];
    const res = await supertest(buildApp()).put('/api/subjects/sub_1').send({ name: 'Biology', code: 'CHEM', departmentId: 'dep_1' });
    expect(res.status).toBe(409);
  });
});

describe('PATCH /api/subjects/:id/reactivate', () => {
  test('reactivates a deactivated subject', async () => {
    mockStores.subjects = [
      { id: 'sub_old', schoolId: SCHOOL, name: 'Old Subject', code: 'OLD', departmentId: 'dep_1', isActive: false },
    ];
    const res = await supertest(buildApp()).patch('/api/subjects/sub_old/reactivate');
    expect(res.status).toBe(200);
    expect(res.body.data.isActive).toBe(true);
  });

  test('refuses to reactivate if another active subject has since taken its code', async () => {
    mockStores.subjects = [
      { id: 'sub_old', schoolId: SCHOOL, name: 'Old Subject', code: 'OLD', departmentId: 'dep_1', isActive: false },
      { id: 'sub_new', schoolId: SCHOOL, name: 'New Subject', code: 'OLD', departmentId: 'dep_1', isActive: true },
    ];
    const res = await supertest(buildApp()).patch('/api/subjects/sub_old/reactivate');
    expect(res.status).toBe(409);
  });

  test('404s for a subject that does not exist', async () => {
    const res = await supertest(buildApp()).patch('/api/subjects/does_not_exist/reactivate');
    expect(res.status).toBe(404);
  });
});

describe('room type a subject needs (v5.268.0)', () => {
  beforeEach(() => {
    mockStores.subjects = [{ id: 'sub_1', schoolId: SCHOOL, name: 'Chemistry', code: 'CHEM', departmentId: 'dep_1', isActive: true }];
  });

  test('a real room type is saved, and null clears it', async () => {
    let res = await supertest(buildApp()).put('/api/subjects/sub_1').send({ name: 'Chemistry', code: 'CHEM', departmentId: 'dep_1', requiredRoomType: 'lab' });
    expect(res.status).toBe(200);
    expect(res.body.data.requiredRoomType).toBe('lab');
    res = await supertest(buildApp()).put('/api/subjects/sub_1').send({ name: 'Chemistry', code: 'CHEM', departmentId: 'dep_1', requiredRoomType: null });
    expect(res.status).toBe(200);
    expect(res.body.data.requiredRoomType).toBeNull();
  });

  test('a room type the rooms registry does not have is refused', async () => {
    const res = await supertest(buildApp()).put('/api/subjects/sub_1').send({ name: 'Chemistry', code: 'CHEM', departmentId: 'dep_1', requiredRoomType: 'kitchen' });
    expect(res.status).toBe(400);
  });
});

test('an empty room type from a form means "any room" (saved as null), not an error', async () => {
  mockStores.subjects = [{ id: 'sub_1', schoolId: SCHOOL, name: 'Chemistry', code: 'CHEM', departmentId: 'dep_1', isActive: true, requiredRoomType: 'lab' }];
  const res = await supertest(buildApp()).put('/api/subjects/sub_1').send({ name: 'Chemistry', code: 'CHEM', departmentId: 'dep_1', requiredRoomType: '' });
  expect(res.status).toBe(200);
  expect(res.body.data.requiredRoomType).toBeNull();
});
