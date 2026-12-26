/* ============================================================
   server/routes/hr-recruitment.js

   Contract that matters:
   • every route sits behind auth + plan + module, a recognised rbac()
     guard, and a STRICT recruitment sub-key check (coarse HR grants do
     not inherit applicant PII or hiring);
   • vacancies get an id, a 24-hex public token, an open default and a
     publicPath built from the school slug;
   • partial PATCHes never wipe untouched fields, and explicit null/empty
     clears nullable ones;
   • real calendar dates only;
   • applicant lists sort by match score, can be filtered;
   • interview rounds number 1..N, a failed round rejects the applicant,
     and a hired applicant is locked;
   • hiring either links an EXISTING staff record (email must match) or
     creates one with the shared staff contract and then links it;
   • resume bytes come back as an attachment with safe headers.

   All DB calls are mocked — no MongoDB required.
   ============================================================ */

const SCHOOL = 'sch_1';
const OTHER  = 'sch_2';

function cmp(a, b, key, dir) {
  const av = a[key], bv = b[key];
  if (av === bv) return 0;
  if (av == null) return 1;
  if (bv == null) return -1;
  return (av < bv ? -1 : 1) * dir;
}

function makeStore(seed = []) {
  const docs = seed.map(d => ({ ...d }));
  function matches(doc, filter) {
    return Object.entries(filter || {}).every(([k, v]) => {
      if (k === '$or') return v.some(sub => matches(doc, sub));
      if (v instanceof RegExp) return v.test(String(doc[k] ?? ''));
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        if ('$in' in v) return v.$in.includes(doc[k]);
        if ('$nin' in v) return !v.$nin.includes(doc[k]);
        if ('$ne' in v) return doc[k] !== v.$ne;
        if ('$type' in v) return typeof doc[k] === v.$type;
      }
      return doc[k] === v;
    });
  }
  function chain(rows) {
    let data = rows;
    const c = {
      sort: (spec) => {
        data = [...data].sort((a, b) => {
          for (const [k, dir] of Object.entries(spec || {})) {
            const r = cmp(a, b, k, dir);
            if (r) return r;
          }
          return 0;
        });
        return c;
      },
      skip: n => { data = data.slice(n); return c; },
      limit: n => { data = data.slice(0, n); return c; },
      select: () => c,
      lean: () => Promise.resolve(data),
    };
    return c;
  }
  function one(doc) {
    const c = { select: () => c, lean: () => Promise.resolve(doc) };
    return c;
  }
  return {
    find:    (filter) => chain(docs.filter(d => matches(d, filter))),
    findOne: (filter) => one(docs.find(d => matches(d, filter)) || null),
    countDocuments: (filter) => Promise.resolve(docs.filter(d => matches(d, filter)).length),
    create: async (doc) => { const d = { ...doc, toObject: () => d }; docs.push(d); return d; },
    updateOne: async (filter, update) => {
      const doc = docs.find(d => matches(d, filter));
      if (!doc) return { matchedCount: 0, modifiedCount: 0 };
      Object.assign(doc, update.$set || {});
      return { matchedCount: 1, modifiedCount: 1 };
    },
    findOneAndUpdate: (filter, update) => {
      const doc = docs.find(d => matches(d, filter));
      if (doc) Object.assign(doc, update.$set || {});
      return { lean: () => Promise.resolve(doc || null) };
    },
    _docs: () => docs,
  };
}

let mockStores;
let mockCurrentUser;
let mockSubGrants = {};
const mockRbacCalls = [];
const mockTenantCalls = [];

jest.mock('../../middleware/auth', () => ({
  authMiddleware: (req, _res, next) => { req.jwtUser = mockCurrentUser; next(); },
}));
jest.mock('../../middleware/rbac', () => ({
  rbac: (...args) => { mockRbacCalls.push(args); return (_req, _res, next) => next(); },
  hasExplicitSubGrant: (_req, mod, sub, action) => Promise.resolve(!!mockSubGrants[`${mod}__${sub}:${action}`]),
}));
jest.mock('../../middleware/plan', () => ({ planGate: () => (_req, _res, next) => next() }));
jest.mock('../../middleware/module-gate', () => ({ moduleGate: () => (_req, _res, next) => next() }));
jest.mock('../../utils/model', () => ({ _model: jest.fn(() => mockStores.schools) }));
jest.mock('../../utils/counters', () => ({ nextStaffId: jest.fn(async () => 'STF-TEST-00001') }));
jest.mock('../../utils/email', () => ({
  sendRecruitmentInterview: jest.fn(async () => true),
}));
jest.mock('../../utils/tenant-model', () => ({
  tenantModel: jest.fn((col, ctx) => {
    mockTenantCalls.push([col, ctx]);
    const store = mockStores[col];
    const schoolId = ctx.schoolId;
    const scoped = filter => ({ ...(filter || {}), schoolId });
    return {
      ...store,
      find:            f => store.find(scoped(f)),
      findOne:         f => store.findOne(scoped(f)),
      countDocuments:  f => store.countDocuments(scoped(f)),
      updateOne:       (f, u) => store.updateOne(scoped(f), u),
      findOneAndUpdate: (f, u, o) => store.findOneAndUpdate(scoped(f), u, o),
      create:          doc => store.create({ ...doc, schoolId }),
    };
  }),
  tenantContext: (req) => ({ schoolId: req.jwtUser.schoolId }),
}));

const express   = require('express');
const supertest = require('supertest');
const router    = require('../../routes/hr-recruitment');
const emailUtil = require('../../utils/email');

/* Guards are attached once, when the router module loads. Snapshot them
   here so beforeEach can reset the live recorder (keeping each test's
   expectations load-bearing) without losing the registration evidence. */
const REGISTERED_GUARDS = mockRbacCalls.map(([mod, action, sub]) => `${mod}:${action}:${sub}`);

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/hr/recruitment', router);
  return app;
}

const VACANCY = {
  id: 'vac_1', schoolId: SCHOOL, publicToken: 'a'.repeat(24), title: 'Maths Teacher',
  status: 'open', positions: 3, description: 'Keep me', responsibilities: 'Keep me too',
  location: 'Nairobi', requirements: [
    { id: 'req_1', label: 'Degree', mandatory: true },
    { id: 'req_2', label: 'Experience', mandatory: false },
  ], createdAt: '2026-12-01T00:00:00.000Z',
};

beforeEach(() => {
  jest.clearAllMocks();
  mockSubGrants = {};
  mockTenantCalls.length = 0;
  mockRbacCalls.length = 0;
  mockCurrentUser = { userId: 'usr_1', schoolId: SCHOOL, role: 'admin', roles: [], email: 'admin@x.io' };
  mockStores = {
    schools: makeStore([{ id: SCHOOL, slug: 'trinitas' }]),
    job_vacancies: makeStore([{ ...VACANCY }]),
    job_applications: makeStore([
      { id: 'app_low',  schoolId: SCHOOL, vacancyId: 'vac_1', firstName: 'Low',  lastName: 'Score', email: 'low@x.io',  status: 'not_shortlisted', matchScore: 40, createdAt: '2026-12-03T00:00:00.000Z', answers: [], interviews: [] },
      { id: 'app_high', schoolId: SCHOOL, vacancyId: 'vac_1', vacancyTitle: 'Maths Teacher', reference: 'JOB-2026-HIGH01', firstName: 'High', lastName: 'Score', email: 'high@x.io', status: 'shortlisted',     matchScore: 90, createdAt: '2026-12-02T00:00:00.000Z', answers: [], interviews: [{ id: 'int_1', round: 1, title: 'Round 1', outcome: 'pending', remindUserIds: [] }] },
      { id: 'app_hired', schoolId: SCHOOL, vacancyId: 'vac_1', firstName: 'Hired', lastName: 'One', email: 'hired@x.io', status: 'hired', matchScore: 100, createdAt: '2026-12-04T00:00:00.000Z', answers: [], interviews: [] },
      { id: 'app_other_school', schoolId: OTHER, vacancyId: 'vac_other', firstName: 'Other', lastName: 'School', email: 'other@x.io', status: 'shortlisted', matchScore: 50, createdAt: '2026-12-05T00:00:00.000Z', answers: [], interviews: [] },
    ]),
    job_application_files: makeStore([
      { id: 'file_1', schoolId: SCHOOL, applicationId: 'app_high', vacancyId: 'vac_1', filename: 'cv.pdf', mimeType: 'application/pdf', size: 11, data: Buffer.from('%PDF-1.4 hi') },
    ]),
    teachers: makeStore([
      { id: 'staff_1', schoolId: SCHOOL, staffId: 'MS-001', firstName: 'New', lastName: 'Hire', email: 'new@x.io', staffType: 'teacher' },
      { id: 'staff_high', schoolId: SCHOOL, staffId: 'MS-002', firstName: 'High', lastName: 'Score', email: 'high@x.io', staffType: 'teacher' },
    ]),
    users: makeStore([
      { id: 'usr_teacher', schoolId: SCHOOL, name: 'Ada Teacher', email: 'ada@x.io', role: 'teacher', isActive: true },
      { id: 'usr_hr', schoolId: SCHOOL, name: 'Zed HR', email: 'zhr@x.io', role: 'hr', isActive: true },
      { id: 'usr_parent', schoolId: SCHOOL, name: 'Parent One', email: 'p@x.io', role: 'parent', isActive: true },
      { id: 'usr_guardian', schoolId: SCHOOL, name: 'Guardian One', email: 'g@x.io', role: 'guardian', isActive: true },
      { id: 'usr_inactive', schoolId: SCHOOL, name: 'Inactive Teacher', email: 'i@x.io', role: 'teacher', isActive: false },
      { id: 'usr_other', schoolId: OTHER, name: 'Other School Teacher', email: 'o@x.io', role: 'teacher', isActive: true },
    ]),
  };
});

/* ── Vacancies ─────────────────────────────────────────────── */

describe('vacancies', () => {
  test('POST requires a title and at least one requirement', async () => {
    const noTitle = await supertest(buildApp()).post('/api/hr/recruitment/vacancies').send({ requirements: [{ label: 'Degree' }] });
    expect(noTitle.status).toBe(422);

    const noReq = await supertest(buildApp()).post('/api/hr/recruitment/vacancies').send({ title: 'Teacher' });
    expect(noReq.status).toBe(422);

    const tooMany = await supertest(buildApp()).post('/api/hr/recruitment/vacancies')
      .send({ title: 'Teacher', requirements: Array.from({ length: 21 }, (_, i) => ({ label: `R${i}` })) });
    expect(tooMany.status).toBe(422);
    expect(mockStores.job_vacancies._docs()).toHaveLength(1);
  });

  test('POST generates id + 24-hex token, defaults open, returns the publicPath', async () => {
    const res = await supertest(buildApp()).post('/api/hr/recruitment/vacancies').send({
      title: '  Biology Teacher  ',
      requirements: [{ label: 'B.Ed', mandatory: true }],
    });
    expect(res.status).toBe(201);
    const v = res.body.data;
    expect(v.title).toBe('Biology Teacher');
    expect(v.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(v.publicToken).toMatch(/^[a-f0-9]{24}$/);
    expect(v.status).toBe('open');
    expect(v.positions).toBe(1);
    expect(v.publicPath).toBe(`/careers/trinitas/${v.publicToken}`);
    expect(v.requirements[0].id).toBeTruthy();
    expect(mockTenantCalls.filter(([, ctx]) => ctx?.schoolId !== SCHOOL)).toEqual([]);
  });

  test('POST assigns unique ids to requirements sent without an id, with null, or duplicated', async () => {
    const res = await supertest(buildApp()).post('/api/hr/recruitment/vacancies').send({
      title: 'Requirement id normalization',
      requirements: [
        { label: 'No id' },
        { id: null, label: 'Null id' },
        { id: '', label: 'Empty id' },
        { id: 'kept_id', label: 'Kept id' },
        { id: 'kept_id', label: 'Duplicate id' },
      ],
    });
    expect(res.status).toBe(201);
    const reqs = res.body.data.requirements;
    expect(reqs).toHaveLength(5);
    const ids = reqs.map(r => r.id);
    expect(new Set(ids).size).toBe(5);
    expect(ids[0]).toMatch(/^req_[0-9a-f]{8}$/);
    expect(ids[1]).toMatch(/^req_[0-9a-f]{8}$/);
    expect(ids[2]).toMatch(/^req_[0-9a-f]{8}$/);
    expect(ids[3]).toBe('kept_id');
    expect(ids[4]).not.toBe('kept_id');
    expect(reqs.map(r => r.label)).toEqual(['No id', 'Null id', 'Empty id', 'Kept id', 'Duplicate id']);
  });

  test('PATCH normalizes requirement ids the same way', async () => {
    const res = await supertest(buildApp()).patch('/api/hr/recruitment/vacancies/vac_1').send({
      requirements: [{ label: 'Edited, no id' }, { id: null, label: 'Edited, null id' }],
    });
    expect(res.status).toBe(200);
    const ids = res.body.data.requirements.map(r => r.id);
    expect(ids.every(id => typeof id === 'string' && id.length > 0)).toBe(true);
    expect(new Set(ids).size).toBe(2);
  });

  test('PATCH {status} alone preserves positions/description/responsibilities (no zod defaults leak)', async () => {
    const res = await supertest(buildApp()).patch('/api/hr/recruitment/vacancies/vac_1').send({ status: 'closed' });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      status: 'closed', positions: 3, description: 'Keep me', responsibilities: 'Keep me too', location: 'Nairobi', title: 'Maths Teacher',
    });
    // The stored document itself, not just the response.
    const stored = mockStores.job_vacancies._docs().find(v => v.id === 'vac_1');
    expect(stored).toMatchObject({ positions: 3, description: 'Keep me', responsibilities: 'Keep me too' });
  });

  test('PATCH {} changes nothing but updatedAt', async () => {
    const before = { ...mockStores.job_vacancies._docs().find(v => v.id === 'vac_1') };
    const res = await supertest(buildApp()).patch('/api/hr/recruitment/vacancies/vac_1').send({});
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      title: before.title, positions: before.positions, description: before.description,
      responsibilities: before.responsibilities, location: before.location, status: before.status,
    });
  });

  test('PATCH {title} preserves every other field', async () => {
    const res = await supertest(buildApp()).patch('/api/hr/recruitment/vacancies/vac_1').send({ title: 'Senior Maths Teacher' });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      title: 'Senior Maths Teacher', positions: 3, description: 'Keep me', responsibilities: 'Keep me too', status: 'open',
    });
  });

  test('PATCH updates explicit fields and clears nullable ones with null/empty', async () => {
    const changed = await supertest(buildApp()).patch('/api/hr/recruitment/vacancies/vac_1')
      .send({ description: 'New text', positions: 5, closingDate: '2027-01-31' });
    expect(changed.body.data).toMatchObject({ description: 'New text', positions: 5, closingDate: '2027-01-31' });

    const cleared = await supertest(buildApp()).patch('/api/hr/recruitment/vacancies/vac_1')
      .send({ location: '', closingDate: '' });
    expect(cleared.status).toBe(200);
    expect(cleared.body.data.location).toBeNull();
    expect(cleared.body.data.closingDate).toBeNull();

    const stored = mockStores.job_vacancies._docs().find(v => v.id === 'vac_1');
    expect(stored.location).toBeNull();
    expect(stored.closingDate).toBeNull();
  });

  test('PATCH rejects an impossible calendar closing date', async () => {
    for (const bad of ['2026-02-30', '2026-99-99', '2026-13-01']) {
      const res = await supertest(buildApp()).patch('/api/hr/recruitment/vacancies/vac_1').send({ closingDate: bad });
      expect(res.status).toBe(422);
    }
    const good = await supertest(buildApp()).patch('/api/hr/recruitment/vacancies/vac_1').send({ closingDate: '2028-02-29' });
    expect(good.status).toBe(200);
  });

  test('PATCH unknown id 404s', async () => {
    const missing = await supertest(buildApp()).patch('/api/hr/recruitment/vacancies/nope').send({ status: 'closed' });
    expect(missing.status).toBe(404);
  });

  test('GET lists newest first with per-vacancy counts and publicPath', async () => {
    const res = await supertest(buildApp()).get('/api/hr/recruitment/vacancies');
    expect(res.status).toBe(200);
    const v = res.body.data[0];
    expect(v.id).toBe('vac_1');
    expect(v.counts).toEqual({ applications: 3, shortlisted: 1, interviewing: 0, hired: 1, rejected: 0 });
    expect(v.publicPath).toBe(`/careers/trinitas/${VACANCY.publicToken}`);
  });
});

/* ── Applicants ────────────────────────────────────────────── */

describe('applications', () => {
  test('GET /vacancies/:id/applications sorts by matchScore desc and filters', async () => {
    const all = await supertest(buildApp()).get('/api/hr/recruitment/vacancies/vac_1/applications');
    expect(all.status).toBe(200);
    expect(all.body.data.applications.map(a => a.id)).toEqual(['app_hired', 'app_high', 'app_low']);
    expect(all.body.data.vacancy).toMatchObject({ id: 'vac_1', title: 'Maths Teacher' });

    const filtered = await supertest(buildApp()).get('/api/hr/recruitment/vacancies/vac_1/applications?status=shortlisted');
    expect(filtered.body.data.applications.map(a => a.id)).toEqual(['app_high']);

    const searched = await supertest(buildApp()).get('/api/hr/recruitment/vacancies/vac_1/applications?q=high');
    expect(searched.body.data.applications.map(a => a.id)).toEqual(['app_high']);
  });

  test('GET /applications/:id returns the full doc, 404 for unknown', async () => {
    const res = await supertest(buildApp()).get('/api/hr/recruitment/applications/app_high');
    expect(res.status).toBe(200);
    expect(res.body.data.id).toBe('app_high');
    expect(res.body.data.interviews).toHaveLength(1);

    const missing = await supertest(buildApp()).get('/api/hr/recruitment/applications/nope');
    expect(missing.status).toBe(404);
  });

  test('another school’s application is invisible (tenant scope is structural)', async () => {
    const res = await supertest(buildApp()).get('/api/hr/recruitment/applications/app_other_school');
    expect(res.status).toBe(404);
    expect(mockTenantCalls.every(([, ctx]) => ctx.schoolId === SCHOOL)).toBe(true);
  });

  test('PATCH status validates the enum, refuses a hired applicant (409), updates timestamp', async () => {
    const bad = await supertest(buildApp()).patch('/api/hr/recruitment/applications/app_high/status').send({ status: 'hired' });
    expect(bad.status).toBe(422);

    const hired = await supertest(buildApp()).patch('/api/hr/recruitment/applications/app_hired/status').send({ status: 'rejected' });
    expect(hired.status).toBe(409);

    const res = await supertest(buildApp()).patch('/api/hr/recruitment/applications/app_high/status').send({ status: 'rejected' });
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('rejected');
    expect(res.body.data.statusUpdatedAt).toBeTruthy();
  });

  test('a concurrent hire wins: the conditional update returning nothing is a 409', async () => {
    const store = mockStores.job_applications;
    const original = store.findOneAndUpdate;
    store.findOneAndUpdate = () => ({ lean: () => Promise.resolve(null) });
    try {
      const res = await supertest(buildApp()).patch('/api/hr/recruitment/applications/app_high/status').send({ status: 'rejected' });
      expect(res.status).toBe(409);
    } finally {
      store.findOneAndUpdate = original;
    }
  });
});

/* ── Interviews ────────────────────────────────────────────── */

describe('interviews', () => {
  test('POST validates scheduledAt (real date), mode and location', async () => {
    const app = buildApp();
    const badFormat = await supertest(app).post('/api/hr/recruitment/applications/app_high/interviews')
      .send({ scheduledAt: '2026-13-01', mode: 'video', location: 'Zoom' });
    expect(badFormat.status).toBe(422);

    for (const bad of ['2026-99-99T10:00', '2026-02-30T10:00', '2026-02-28T25:61', '2026-02-28T24:00']) {
      const res = await supertest(app).post('/api/hr/recruitment/applications/app_high/interviews')
        .send({ scheduledAt: bad, mode: 'video', location: 'Zoom' });
      expect(res.status).toBe(422);
    }

    const badMode = await supertest(app).post('/api/hr/recruitment/applications/app_high/interviews')
      .send({ scheduledAt: '2026-12-22T10:30', mode: 'carrier-pigeon', location: 'Zoom' });
    expect(badMode.status).toBe(422);

    const noLocation = await supertest(app).post('/api/hr/recruitment/applications/app_high/interviews')
      .send({ scheduledAt: '2026-12-22T10:30', mode: 'video' });
    expect(noLocation.status).toBe(422);
  });

  test('POST numbers the round, defaults its title and sets interviewing', async () => {
    const res = await supertest(buildApp()).post('/api/hr/recruitment/applications/app_high/interviews')
      .send({ scheduledAt: '2026-12-22T10:30', mode: 'video', location: 'https://meet.example/abc', durationMinutes: 45 });
    expect(res.status).toBe(200);
    expect(res.body.data.interviews).toHaveLength(2);
    const round = res.body.data.interviews[1];
    expect(round.round).toBe(2);
    expect(round.title).toBe('Round 2');
    expect(round.outcome).toBe('pending');
    expect(res.body.data.status).toBe('interviewing');

    const validLeap = await supertest(buildApp()).post('/api/hr/recruitment/applications/app_high/interviews')
      .send({ scheduledAt: '2028-02-29T23:59', mode: 'phone', location: 'Call' });
    expect(validLeap.status).toBe(200);
  });

  test('hired applications refuse new rounds and outcome edits (409)', async () => {
    const add = await supertest(buildApp()).post('/api/hr/recruitment/applications/app_hired/interviews')
      .send({ scheduledAt: '2026-12-22T10:30', mode: 'phone', location: 'Call' });
    expect(add.status).toBe(409);

    mockStores.job_applications._docs().find(a => a.id === 'app_hired').interviews = [{ id: 'int_h', round: 1, title: 'Round 1', outcome: 'pending' }];
    const edit = await supertest(buildApp()).patch('/api/hr/recruitment/applications/app_hired/interviews/int_h')
      .send({ outcome: 'passed' });
    expect(edit.status).toBe(409);
  });

  test('PATCH outcome failed rejects the applicant and stamps completedAt', async () => {
    const res = await supertest(buildApp()).patch('/api/hr/recruitment/applications/app_high/interviews/int_1')
      .send({ outcome: 'failed', feedback: 'Weak on subject knowledge' });
    expect(res.status).toBe(200);
    const round = res.body.data.interviews[0];
    expect(round.outcome).toBe('failed');
    expect(round.feedback).toBe('Weak on subject knowledge');
    expect(round.completedAt).toBeTruthy();
    expect(res.body.data.status).toBe('rejected');
  });

  test('PATCH passed keeps the applicant interviewing; unknown round 404s', async () => {
    const res = await supertest(buildApp()).patch('/api/hr/recruitment/applications/app_high/interviews/int_1')
      .send({ outcome: 'passed' });
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('shortlisted');
    expect(res.body.data.interviews[0].completedAt).toBeTruthy();

    const missing = await supertest(buildApp()).patch('/api/hr/recruitment/applications/app_high/interviews/nope')
      .send({ outcome: 'passed' });
    expect(missing.status).toBe(404);
  });
});

/* ── Interview emails + reminder recipients ────────────────── */

describe('interview emails and reminder recipients', () => {
  test('GET /remindable returns only this school’s active non-parent/student staff, sorted, and needs recruitment view', async () => {
    const res = await supertest(buildApp()).get('/api/hr/recruitment/remindable');
    expect(res.status).toBe(200);
    expect(res.body.data.map(u => u.id)).toEqual(['usr_teacher', 'usr_hr']);
    expect(res.body.data[0]).toEqual({ id: 'usr_teacher', name: 'Ada Teacher', email: 'ada@x.io', role: 'teacher' });

    mockCurrentUser = { userId: 'usr_dep', schoolId: SCHOOL, role: 'deputy_principal', roles: [], email: 'd@x.io' };
    mockSubGrants = {};
    expect((await supertest(buildApp()).get('/api/hr/recruitment/remindable')).status).toBe(403);
    mockSubGrants = { 'hr__recruitment_view:read': true };
    expect((await supertest(buildApp()).get('/api/hr/recruitment/remindable')).status).toBe(200);
  });

  test('POST stores valid remindUserIds, emails the applicant an invitation and reports emailSent', async () => {
    const res = await supertest(buildApp()).post('/api/hr/recruitment/applications/app_high/interviews')
      .send({
        title: 'Panel interview', scheduledAt: '2026-12-22T10:30', durationMinutes: 45, mode: 'video',
        location: 'https://meet.example/abc', notes: 'Bring your portfolio', remindUserIds: ['usr_teacher', 'usr_teacher'],
      });
    expect(res.status).toBe(200);
    expect(res.body.data.emailSent).toBe(true);
    const round = res.body.data.interviews[1];
    expect(round.remindUserIds).toEqual(['usr_teacher']);

    expect(emailUtil.sendRecruitmentInterview).toHaveBeenCalledTimes(1);
    expect(emailUtil.sendRecruitmentInterview.mock.calls[0][0]).toMatchObject({
      to: 'high@x.io',
      name: 'High Score',
      jobTitle: 'Maths Teacher',
      reference: 'JOB-2026-HIGH01',
      isUpdate: false,
      interview: expect.objectContaining({
        title: 'Panel interview', scheduledAt: '2026-12-22T10:30', mode: 'video',
        location: 'https://meet.example/abc', durationMinutes: 45, notes: 'Bring your portfolio',
      }),
    });
  });

  test('POST refuses unknown, cross-school, inactive or parent/guardian/student reminder ids without writing or emailing', async () => {
    const before = mockStores.job_applications._docs().find(a => a.id === 'app_high').interviews.length;
    for (const bad of [['usr_parent'], ['usr_guardian'], ['usr_other'], ['usr_inactive'], ['nope']]) {
      const res = await supertest(buildApp()).post('/api/hr/recruitment/applications/app_high/interviews')
        .send({ scheduledAt: '2026-12-22T10:30', mode: 'phone', location: 'Call', remindUserIds: bad });
      expect(res.status).toBe(422);
      expect(res.body.error.details?.[0]?.field ?? JSON.stringify(res.body)).toContain('remindUserIds');
    }
    expect(emailUtil.sendRecruitmentInterview).not.toHaveBeenCalled();
    expect(mockStores.job_applications._docs().find(a => a.id === 'app_high').interviews).toHaveLength(before);

    const tooMany = await supertest(buildApp()).post('/api/hr/recruitment/applications/app_high/interviews')
      .send({ scheduledAt: '2026-12-22T10:30', mode: 'phone', location: 'Call', remindUserIds: Array.from({ length: 21 }, (_, i) => `u${i}`) });
    expect(tooMany.status).toBe(422);
  });

  test('a refused invitation email does not undo the scheduled round (emailSent false)', async () => {
    emailUtil.sendRecruitmentInterview.mockResolvedValueOnce(false);
    const res = await supertest(buildApp()).post('/api/hr/recruitment/applications/app_high/interviews')
      .send({ scheduledAt: '2026-12-22T10:30', mode: 'phone', location: 'Call' });
    expect(res.status).toBe(200);
    expect(res.body.data.emailSent).toBe(false);
    expect(res.body.data.interviews).toHaveLength(2);
  });

  test('PATCH reminding people or recording an outcome never emails; a real schedule change emails an update', async () => {
    const remind = await supertest(buildApp()).patch('/api/hr/recruitment/applications/app_high/interviews/int_1')
      .send({ remindUserIds: ['usr_teacher', 'usr_hr'] });
    expect(remind.status).toBe(200);
    expect(remind.body.data.interviews[0].remindUserIds).toEqual(['usr_teacher', 'usr_hr']);
    expect(remind.body.data.emailSent).toBeUndefined();
    expect(emailUtil.sendRecruitmentInterview).not.toHaveBeenCalled();

    const outcome = await supertest(buildApp()).patch('/api/hr/recruitment/applications/app_high/interviews/int_1')
      .send({ outcome: 'passed', feedback: 'Strong' });
    expect(outcome.status).toBe(200);
    expect(outcome.body.data.emailSent).toBeUndefined();
    expect(emailUtil.sendRecruitmentInterview).not.toHaveBeenCalled();

    const moved = await supertest(buildApp()).patch('/api/hr/recruitment/applications/app_high/interviews/int_1')
      .send({ scheduledAt: '2026-12-23T11:00', mode: 'in_person', location: 'Staff room' });
    expect(moved.status).toBe(200);
    expect(moved.body.data.emailSent).toBe(true);
    expect(emailUtil.sendRecruitmentInterview).toHaveBeenCalledTimes(1);
    expect(emailUtil.sendRecruitmentInterview.mock.calls[0][0]).toMatchObject({
      to: 'high@x.io', isUpdate: true,
      interview: expect.objectContaining({ scheduledAt: '2026-12-23T11:00', mode: 'in_person', location: 'Staff room' }),
    });

    // Sending the same values again is not a change, so no second email.
    const same = await supertest(buildApp()).patch('/api/hr/recruitment/applications/app_high/interviews/int_1')
      .send({ scheduledAt: '2026-12-23T11:00', mode: 'in_person', location: 'Staff room' });
    expect(same.status).toBe(200);
    expect(same.body.data.emailSent).toBeUndefined();
    expect(emailUtil.sendRecruitmentInterview).toHaveBeenCalledTimes(1);
  });

  test('PATCH refuses an ineligible reminder id without persisting schedule changes or emailing', async () => {
    const res = await supertest(buildApp()).patch('/api/hr/recruitment/applications/app_high/interviews/int_1')
      .send({ scheduledAt: '2026-12-24T10:00', mode: 'phone', location: 'Call', remindUserIds: ['usr_guardian'] });
    expect(res.status).toBe(422);
    expect(emailUtil.sendRecruitmentInterview).not.toHaveBeenCalled();
    const stored = mockStores.job_applications._docs().find(a => a.id === 'app_high').interviews[0];
    expect(stored.scheduledAt).toBeUndefined();
    expect(stored.remindUserIds).toEqual([]);
  });

  test('PATCH that fails a round rejects the applicant and sends no update email even if the schedule changed', async () => {
    const res = await supertest(buildApp()).patch('/api/hr/recruitment/applications/app_high/interviews/int_1')
      .send({ outcome: 'failed', scheduledAt: '2026-12-24T10:00', mode: 'phone', location: 'Call' });
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('rejected');
    expect(res.body.data.emailSent).toBeUndefined();
    expect(emailUtil.sendRecruitmentInterview).not.toHaveBeenCalled();
  });

  test('POST refuses to schedule or email a rejected applicant until their status is changed back', async () => {
    const doc = mockStores.job_applications._docs().find(a => a.id === 'app_high');
    doc.status = 'rejected';
    const res = await supertest(buildApp()).post('/api/hr/recruitment/applications/app_high/interviews')
      .send({ scheduledAt: '2026-12-24T10:00', mode: 'video', location: 'https://meet.example/again', remindUserIds: ['usr_teacher'] });
    expect(res.status).toBe(409);
    expect(res.body.error.message).toMatch(/rejected/i);
    expect(doc.status).toBe('rejected');
    expect(doc.interviews).toHaveLength(1);
    expect(emailUtil.sendRecruitmentInterview).not.toHaveBeenCalled();
  });

  test('POST loses a race with a concurrent rejection/hire instead of overwriting it or emailing', async () => {
    const store = mockStores.job_applications;
    const original = store.updateOne;
    store.updateOne = async () => ({ matchedCount: 0 });
    try {
      const res = await supertest(buildApp()).post('/api/hr/recruitment/applications/app_high/interviews')
        .send({ scheduledAt: '2026-12-24T10:00', mode: 'video', location: 'https://meet.example/race' });
      expect(res.status).toBe(409);
      expect(res.body.error.message).toMatch(/hired or rejected in the meantime/i);
      expect(emailUtil.sendRecruitmentInterview).not.toHaveBeenCalled();
    } finally {
      store.updateOne = original;
    }
  });

  test('platform school deletion wipes the recruitment collections (TENANT_COLS)', () => {
    const fs = require('fs');
    const platform = fs.readFileSync(require.resolve('../../routes/platform.js'), 'utf8');
    const block = platform.slice(platform.indexOf('const TENANT_COLS'), platform.indexOf('function _tenantQuery'));
    for (const col of ['job_vacancies', 'job_applications', 'job_application_files']) {
      expect(block).toContain(`'${col}'`);
    }
  });
});

/* ── Hire ──────────────────────────────────────────────────── */

describe('hire', () => {
  test('link path requires the staff email to match the applicant (case-insensitive)', async () => {
    const mismatch = await supertest(buildApp()).post('/api/hr/recruitment/applications/app_high/hire')
      .send({ staffId: 'staff_1' }); // new@x.io vs high@x.io
    expect(mismatch.status).toBe(400);

    const match = await supertest(buildApp()).post('/api/hr/recruitment/applications/app_high/hire')
      .send({ staffId: 'staff_high' });
    expect(match.status).toBe(200);
    expect(match.body.data.application.status).toBe('hired');
    expect(match.body.data.application.hiredStaffId).toBe('staff_high');
    expect(match.body.data.application.hiredStaffNumber).toBe('MS-002');
    expect(match.body.data.staff).toMatchObject({ id: 'staff_high', staffId: 'MS-002' });
  });

  test('already hired 409s; missing staffId 422s', async () => {
    const hired = await supertest(buildApp()).post('/api/hr/recruitment/applications/app_hired/hire')
      .send({ staffId: 'staff_high' });
    expect(hired.status).toBe(409);

    const missing = await supertest(buildApp()).post('/api/hr/recruitment/applications/app_high/hire').send({});
    expect(missing.status).toBe(422);
  });

  test('create-and-hire builds the staff record from the shared contract and links it', async () => {
    const res = await supertest(buildApp()).post('/api/hr/recruitment/applications/app_low/hire')
      .send({ firstName: 'Low', lastName: 'Score', staffType: 'teacher', contractType: 'full_time' });
    expect(res.status).toBe(200);
    expect(res.body.data.staff.email).toBe('low@x.io');
    expect(res.body.data.staff.staffId).toBe('STF-TEST-00001');
    expect(res.body.data.application.status).toBe('hired');
    expect(res.body.data.application.hiredStaffNumber).toBe('STF-TEST-00001');

    const staff = mockStores.teachers._docs().find(t => t.email === 'low@x.io' && t.staffId === 'STF-TEST-00001');
    expect(staff).toMatchObject({ schoolId: SCHOOL, firstName: 'Low', createdBy: 'usr_1', updatedBy: 'usr_1' });
  });

  test('create-and-hire forces the application email and rejects a different one', async () => {
    const mismatch = await supertest(buildApp()).post('/api/hr/recruitment/applications/app_low/hire')
      .send({ firstName: 'Low', lastName: 'Score', email: 'someone.else@x.io' });
    expect(mismatch.status).toBe(400);

    const noEmail = await supertest(buildApp()).post('/api/hr/recruitment/applications/app_low/hire')
      .send({ firstName: 'Low', lastName: 'Score' });
    expect(noEmail.status).toBe(200);
    expect(noEmail.body.data.staff.email).toBe('low@x.io');
  });

  test('create-and-hire duplicate email returns 409 with the existing staff info', async () => {
    mockStores.teachers._docs().push({ id: 'staff_dup', schoolId: SCHOOL, staffId: 'MS-009', firstName: 'Dup', lastName: 'Person', email: 'low@x.io' });
    const res = await supertest(buildApp()).post('/api/hr/recruitment/applications/app_low/hire')
      .send({ firstName: 'Low', lastName: 'Score' });
    expect(res.status).toBe(409);
    expect(res.body.error.existingStaff).toMatchObject({ id: 'staff_dup', staffId: 'MS-009', email: 'low@x.io' });
  });

  test('create-and-hire duplicate email is case-insensitive and returns 409 with the existing staff info', async () => {
    mockStores.teachers._docs().push({ id: 'staff_dup', schoolId: SCHOOL, staffId: 'MS-009', firstName: 'Dup', lastName: 'Person', email: 'Low@X.IO' });
    const res = await supertest(buildApp()).post('/api/hr/recruitment/applications/app_low/hire')
      .send({ firstName: 'Low', lastName: 'Score' });
    expect(res.status).toBe(409);
    expect(res.body.error.existingStaff).toMatchObject({ id: 'staff_dup', staffId: 'MS-009', email: 'Low@X.IO' });
  });

  test('the default HR role can hire without an explicit teachers:create grant', async () => {
    mockCurrentUser = { userId: 'usr_hr', schoolId: SCHOOL, role: 'hr', roles: [], email: 'hr@x.io' };
    const res = await supertest(buildApp()).post('/api/hr/recruitment/applications/app_low/hire')
      .send({ firstName: 'Low', lastName: 'Score', staffType: 'teacher' });
    expect(res.status).toBe(200);
    expect(res.body.data.application.status).toBe('hired');
  });
});

/* ── Resume ────────────────────────────────────────────────── */

describe('resume download', () => {
  test('returns the stored bytes as a safe attachment', async () => {
    const res = await supertest(buildApp()).get('/api/hr/recruitment/applications/app_high/resume');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/application\/pdf/);
    expect(res.headers['content-disposition']).toMatch(/attachment; filename="cv.pdf"/);
    expect(res.headers['content-disposition']).toContain("filename*=UTF-8''cv.pdf");
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(Buffer.from(res.body).toString()).toBe('%PDF-1.4 hi');
  });

  test('a literal percent in the filename is not double-decoded', async () => {
    mockStores.job_application_files._docs()[0].filename = '100% report.pdf';
    const res = await supertest(buildApp()).get('/api/hr/recruitment/applications/app_high/resume');
    expect(res.status).toBe(200);
    expect(res.headers['content-disposition']).toContain('filename="100% report.pdf"');
    expect(res.headers['content-disposition']).toContain("filename*=UTF-8''100%25%20report.pdf");
  });

  test('a long emoji filename is truncated by codepoints and never 500s', async () => {
    mockStores.job_application_files._docs()[0].filename = '😀'.repeat(200) + '.pdf';
    const res = await supertest(buildApp()).get('/api/hr/recruitment/applications/app_high/resume');
    expect(res.status).toBe(200);
    const disposition = res.headers['content-disposition'];
    expect(disposition).toContain('attachment;');
    const star = disposition.match(/filename\*=UTF-8''(.+)$/)[1];
    expect(() => decodeURIComponent(star)).not.toThrow();
    expect(Array.from(decodeURIComponent(star)).length).toBe(120); // codepoint cap
    // Truncation never leaves a lone surrogate in the encoded header.
    const decoded = decodeURIComponent(star);
    expect(decoded).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
  });

  test('404s when the application has no file, or does not exist', async () => {
    const noFile = await supertest(buildApp()).get('/api/hr/recruitment/applications/app_low/resume');
    expect(noFile.status).toBe(404);

    const missing = await supertest(buildApp()).get('/api/hr/recruitment/applications/nope/resume');
    expect(missing.status).toBe(404);
  });
});

/* ── Access control ───────────────────────────────────────── */

describe('recruitment permissions', () => {
  test('the HR floor applies when an HR-floor role is only a secondary role', async () => {
    mockCurrentUser = { userId: 'usr_multi', schoolId: SCHOOL, role: 'teacher', roles: ['teacher', 'hr'], email: 'm@x.io' };
    mockSubGrants = {};
    expect((await supertest(buildApp()).get('/api/hr/recruitment/vacancies')).status).toBe(200);
    expect((await supertest(buildApp()).patch('/api/hr/recruitment/vacancies/vac_1').send({ status: 'closed' })).status).toBe(200);

    mockCurrentUser = { userId: 'usr_multi2', schoolId: SCHOOL, role: 'teacher', roles: ['teacher', 'admin'], email: 'm2@x.io' };
    expect((await supertest(buildApp()).get('/api/hr/recruitment/applications/app_high')).status).toBe(200);

    // A non-floor role whose secondary role is not HR-floor stays blocked.
    mockCurrentUser = { userId: 'usr_multi3', schoolId: SCHOOL, role: 'teacher', roles: ['teacher', 'deputy_principal'], email: 'm3@x.io' };
    expect((await supertest(buildApp()).get('/api/hr/recruitment/vacancies')).status).toBe(403);
  });

  test('the HR floor keeps access without consulting sub-grants', async () => {
    const res = await supertest(buildApp()).get('/api/hr/recruitment/vacancies');
    expect(res.status).toBe(200);
  });

  test('a leave-only reader with the coarse hr grant cannot read recruitment', async () => {
    mockCurrentUser = { userId: 'usr_dep', schoolId: SCHOOL, role: 'deputy_principal', roles: [], email: 'd@x.io' };
    mockSubGrants = {};
    const list = await supertest(buildApp()).get('/api/hr/recruitment/vacancies');
    expect(list.status).toBe(403);
    const app = await supertest(buildApp()).get('/api/hr/recruitment/applications/app_high');
    expect(app.status).toBe(403);
    const resume = await supertest(buildApp()).get('/api/hr/recruitment/applications/app_high/resume');
    expect(resume.status).toBe(403);
  });

  test('an explicit recruitment_view read grant opens the view routes', async () => {
    mockCurrentUser = { userId: 'usr_dep', schoolId: SCHOOL, role: 'deputy_principal', roles: [], email: 'd@x.io' };
    mockSubGrants = { 'hr__recruitment_view:read': true };
    expect((await supertest(buildApp()).get('/api/hr/recruitment/vacancies')).status).toBe(200);
    expect((await supertest(buildApp()).get('/api/hr/recruitment/applications/app_high')).status).toBe(200);
    // But not management.
    expect((await supertest(buildApp()).post('/api/hr/recruitment/vacancies').send({ title: 'X', requirements: [{ label: 'Y' }] })).status).toBe(403);
  });

  test('a leave approver with coarse hr update cannot manage recruitment', async () => {
    mockCurrentUser = { userId: 'usr_dep', schoolId: SCHOOL, role: 'deputy_principal', roles: [], email: 'd@x.io' };
    mockSubGrants = {};
    expect((await supertest(buildApp()).post('/api/hr/recruitment/vacancies').send({ title: 'X', requirements: [{ label: 'Y' }] })).status).toBe(403);
    expect((await supertest(buildApp()).patch('/api/hr/recruitment/vacancies/vac_1').send({ status: 'closed' })).status).toBe(403);
  });

  test('an explicit recruitment_manage update grant opens management', async () => {
    mockCurrentUser = { userId: 'usr_dep', schoolId: SCHOOL, role: 'deputy_principal', roles: [], email: 'd@x.io' };
    mockSubGrants = { 'hr__recruitment_manage:update': true };
    expect((await supertest(buildApp()).patch('/api/hr/recruitment/vacancies/vac_1').send({ status: 'closed' })).status).toBe(200);
  });

  test('every route is registered with a recognised rbac() guard', () => {
    expect(mockRbacCalls).toHaveLength(0); // reset by beforeEach; the snapshot below is the evidence
    expect(REGISTERED_GUARDS.filter(k => k === 'hr:read:recruitment_view')).toHaveLength(5);
    expect(REGISTERED_GUARDS.filter(k => k === 'hr:create:recruitment_manage')).toHaveLength(1);
    expect(REGISTERED_GUARDS.filter(k => k === 'hr:update:recruitment_manage')).toHaveLength(5);
  });
});
