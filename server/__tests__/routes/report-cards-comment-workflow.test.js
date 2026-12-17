/* ============================================================
   server/routes/report-cards.js — leadership comment slots (v5.315.0)

   Replaced the RC8 sequential report-comment approval chain. Same
   storage (workflow_configs, 'report_comment_approval'): each step is
   now an independent slot { id, label, role-or-person }. Whoever the
   slot names, and Admin, write it per student through
   PUT /draft-comments/:studentId/leadership/:slotId; it is stored as
   leadershipComments[slotId] on the draft.

   Same makeStore()/chain() in-memory mock pattern as
   hr-leave-workflow.test.js, since tenantModel(...) delegates to the
   same _model(...) mock underneath.
   ============================================================ */
'use strict';

function chain(result) {
  return { select: () => chain(result), sort: () => chain(result), lean: () => Promise.resolve(result) };
}

function makeStore(seed = []) {
  const docs = seed.map(d => ({ ...d }));
  function matches(doc, filter) {
    return Object.entries(filter).every(([k, v]) => {
      if (k === '$or') return v.some(sub => matches(doc, sub));
      if (v && typeof v === 'object' && '$ne' in v) return doc[k] !== v.$ne;
      if (Array.isArray(doc[k])) return doc[k].includes(v);
      return doc[k] === v;
    });
  }
  return {
    findOne: (filter) => chain(docs.find(d => matches(d, filter)) || null),
    find:    (filter) => chain(docs.filter(d => matches(d, filter))),
    findOneAndUpdate: (filter, update) => ({
      lean: async () => {
        let doc = docs.find(d => matches(d, filter));
        if (!doc) { doc = { ...filter }; delete doc.$or; docs.push(doc); }
        for (const [k, v] of Object.entries(update.$set || {})) {
          if (!k.includes('.')) { doc[k] = v; continue; }
          const [a, b] = k.split('.');
          doc[a] = { ...(doc[a] || {}), [b]: v };
        }
        return { ...doc };
      },
    }),
    create: async (doc) => { const d = { ...doc, toObject: () => d }; docs.push(d); return d; },
    _docs: () => docs,
  };
}

let mockStores;
let mockCurrentUser;

jest.mock('../../middleware/auth', () => ({
  authMiddleware: (req, _res, next) => { req.jwtUser = mockCurrentUser; next(); },
}));
// v5.279.3: settings routes check their own row strictly (hasExplicitSubGrant).
let mockTicked = new Set();
jest.mock('../../middleware/rbac', () => ({
  rbac: () => (_req, _res, next) => next(),
  hasExplicitSubGrant: async (_req, mod, sub, action) => mockTicked.has(`${mod}__${sub}:${action}`),
}));
jest.mock('../../middleware/plan', () => ({ planGate: () => (_req, _res, next) => next() }));
jest.mock('../../utils/model', () => ({ _model: jest.fn((col) => mockStores[col]) }));

const mockAuditLog = jest.fn().mockResolvedValue(undefined);
jest.mock('../../services/audit', () => ({ log: (...args) => mockAuditLog(...args) }));

const express       = require('express');
const supertest     = require('supertest');
const reportCardsRouter = require('../../routes/report-cards');

const SCHOOL = 'school_test_001';

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/report-cards', reportCardsRouter);
  return app;
}

beforeEach(() => {
  jest.clearAllMocks();
  mockTicked = new Set();
  mockCurrentUser = { userId: 'u_class_teacher', schoolId: SCHOOL, role: 'teacher', roles: [], name: 'Ms Class Teacher', email: 'ct@x.io' };
  mockStores = {
    report_card_draft_comments: makeStore(),
    workflow_configs: makeStore(),
    custom_roles: makeStore(),
    messages: makeStore(),
    schools: makeStore(), // notif-settings.isEnabled — no doc, falls back to DEFAULTS
    notification_digests: makeStore(),
    users: makeStore([
      { id: 'u_class_teacher', schoolId: SCHOOL, name: 'Ms Class Teacher', role: 'teacher', isActive: true },
      { id: 'u_principal',     schoolId: SCHOOL, name: 'The Principal',    role: 'principal', isActive: true },
      { id: 'u_deputy',        schoolId: SCHOOL, name: 'The Deputy',       role: 'deputy_principal', isActive: true },
    ]),
    // _publishedCommentsLockFor's own lookup — nothing published in any
    // of this file's scenarios, so comments are never locked here.
    // v5.280.0: comments belong to an academic year; no year or schedule set up here.
    academic_years: makeStore(),
    assessment_schedule: makeStore(),
    academic_config: makeStore(),
    report_card_snapshots: makeStore(),
    students: makeStore([{ id: 'stu_1', schoolId: SCHOOL, classId: 'cls_1', streamId: 'str_1' }]),
  };
});

async function configureChain(app, steps) {
  mockCurrentUser = { userId: 'u_principal', schoolId: SCHOOL, role: 'principal', roles: [] };
  mockTicked = new Set(['report_cards__workflow:update']);
  const res = await supertest(app).put('/api/report-cards/workflow-config').send({ steps });
  mockTicked = new Set();
  expect(res.status).toBe(200);
}

const COORD = { order: 1, label: 'Academic Coordinator', assigneeType: 'role', assigneeValue: 'deputy_principal' };

describe('no slots set up', () => {
  test('GET /workflow-config returns an empty-steps shape, not an error', async () => {
    const res = await supertest(buildApp()).get('/api/report-cards/workflow-config');
    expect(res.status).toBe(200);
    expect(res.body.data.steps).toEqual([]);
  });

  test('GET /comment-slots is an empty list', async () => {
    const res = await supertest(buildApp()).get('/api/report-cards/comment-slots');
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual([]);
  });

  test('writing a slot that does not exist is a 404', async () => {
    const res = await supertest(buildApp()).put('/api/report-cards/draft-comments/stu_1/leadership/slot_1')
      .send({ termNumber: 1, text: 'Hello' });
    expect(res.status).toBe(404);
  });

  test('the old chain route is gone', async () => {
    const res = await supertest(buildApp()).patch('/api/report-cards/draft-comments/stu_1/advance')
      .send({ termNumber: 1, remark: 'x' });
    expect(res.status).toBe(404);
  });
});

describe('PUT /workflow-config — saving slots', () => {
  test('saves a named slot and gives it an id', async () => {
    const app = buildApp();
    await configureChain(app, [COORD]);
    const saved = mockStores.workflow_configs._docs()[0].steps;
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ order: 1, label: 'Academic Coordinator', assigneeType: 'role', assigneeValue: 'deputy_principal' });
    expect(saved[0].id).toMatch(/^slot_[a-f0-9]{8}$/);
  });

  test('keeps an existing id, so comments already written stay with the slot', async () => {
    const app = buildApp();
    await configureChain(app, [{ ...COORD, id: 'slot_keepme' }]);
    expect(mockStores.workflow_configs._docs()[0].steps[0].id).toBe('slot_keepme');
  });

  test('zero slots is allowed — it removes them all', async () => {
    const app = buildApp();
    await configureChain(app, [COORD]);
    await configureChain(app, []);
    expect(mockStores.workflow_configs._docs()[0].steps).toEqual([]);
  });

  test.each([
    ['a slot with no name', [{ ...COORD, label: '  ' }]],
    ['two slots with the same name', [COORD, { ...COORD, label: 'academic coordinator' }]],
    ['a name over 60 characters', [{ ...COORD, label: 'x'.repeat(61) }]],
    ['more than 6 slots', Array.from({ length: 7 }, (_, i) => ({ ...COORD, label: `Slot ${i}` }))],
    ['a slot with no role or person', [{ ...COORD, assigneeValue: '' }]],
  ])('refuses %s', async (_name, steps) => {
    mockCurrentUser = { userId: 'u_principal', schoolId: SCHOOL, role: 'admin', roles: [] };
    const res = await supertest(buildApp()).put('/api/report-cards/workflow-config').send({ steps });
    expect(res.status).toBe(400);
    expect(mockStores.workflow_configs._docs()).toHaveLength(0);
  });

  test('a step saved before v5.315.0 (no id, no label) reads back as slot_<order> named after its role', async () => {
    mockStores.workflow_configs = makeStore([{ schoolId: SCHOOL, workflowKey: 'report_comment_approval',
      steps: [{ order: 1, assigneeType: 'role', assigneeValue: 'section_head', fallback: null }] }]);
    const res = await supertest(buildApp()).get('/api/report-cards/workflow-config');
    expect(res.body.data.steps).toEqual([expect.objectContaining({ id: 'slot_1', label: 'Section Head' })]);
  });
});

describe('writing a slot comment', () => {
  async function setUp() {
    const app = buildApp();
    await configureChain(app, [{ ...COORD, id: 'slot_coord' }]);
    return app;
  }

  test('GET /comment-slots tells each caller which slots they may write', async () => {
    const app = await setUp();
    mockCurrentUser = { userId: 'u_deputy', schoolId: SCHOOL, role: 'deputy_principal', roles: [] };
    let res = await supertest(app).get('/api/report-cards/comment-slots');
    expect(res.body.data).toEqual([{ id: 'slot_coord', label: 'Academic Coordinator', canWrite: true }]);
    mockCurrentUser = { userId: 'u_class_teacher', schoolId: SCHOOL, role: 'teacher', roles: [] };
    res = await supertest(app).get('/api/report-cards/comment-slots');
    expect(res.body.data[0].canWrite).toBe(false);
  });

  test('the role the slot names writes it, stored with their name', async () => {
    const app = await setUp();
    mockCurrentUser = { userId: 'u_deputy', schoolId: SCHOOL, role: 'deputy_principal', roles: [] };
    const res = await supertest(app).put('/api/report-cards/draft-comments/stu_1/leadership/slot_coord')
      .send({ termNumber: 1, text: '  A focused term.  ' });
    expect(res.status).toBe(200);
    const doc = mockStores.report_card_draft_comments._docs()[0];
    expect(doc.leadershipComments.slot_coord).toMatchObject({ text: 'A focused term.', writtenBy: 'u_deputy', writtenByName: 'The Deputy' });
    expect(doc.classId).toBe('cls_1');
    expect(mockAuditLog).toHaveBeenCalledWith(expect.objectContaining({ action: 'report_comment.leadership_written' }));
  });

  test('anyone else is refused, and nothing is written', async () => {
    const app = await setUp();
    mockCurrentUser = { userId: 'u_class_teacher', schoolId: SCHOOL, role: 'teacher', roles: [] };
    const res = await supertest(app).put('/api/report-cards/draft-comments/stu_1/leadership/slot_coord')
      .send({ termNumber: 1, text: 'Not mine to write' });
    expect(res.status).toBe(403);
    expect(mockStores.report_card_draft_comments._docs()).toHaveLength(0);
  });

  test('an admin can write any slot', async () => {
    const app = await setUp();
    mockCurrentUser = { userId: 'u_principal', schoolId: SCHOOL, role: 'admin', roles: [] };
    const res = await supertest(app).put('/api/report-cards/draft-comments/stu_1/leadership/slot_coord')
      .send({ termNumber: 1, text: 'Written by admin' });
    expect(res.status).toBe(200);
  });

  test('an empty text clears the slot', async () => {
    const app = await setUp();
    mockCurrentUser = { userId: 'u_deputy', schoolId: SCHOOL, role: 'deputy_principal', roles: [] };
    await supertest(app).put('/api/report-cards/draft-comments/stu_1/leadership/slot_coord').send({ termNumber: 1, text: 'First' });
    const res = await supertest(app).put('/api/report-cards/draft-comments/stu_1/leadership/slot_coord').send({ termNumber: 1, text: '   ' });
    expect(res.status).toBe(200);
    expect(mockStores.report_card_draft_comments._docs()[0].leadershipComments.slot_coord).toBeNull();
  });

  test('an unknown student is a 404', async () => {
    const app = await setUp();
    mockCurrentUser = { userId: 'u_deputy', schoolId: SCHOOL, role: 'deputy_principal', roles: [] };
    const res = await supertest(app).put('/api/report-cards/draft-comments/stu_ghost/leadership/slot_coord').send({ termNumber: 1, text: 'x' });
    expect(res.status).toBe(404);
  });

  test('text over the remark limit is refused', async () => {
    const app = await setUp();
    mockCurrentUser = { userId: 'u_deputy', schoolId: SCHOOL, role: 'deputy_principal', roles: [] };
    const res = await supertest(app).put('/api/report-cards/draft-comments/stu_1/leadership/slot_coord').send({ termNumber: 1, text: 'x'.repeat(2001) });
    expect([400, 422]).toContain(res.status);
    expect(mockStores.report_card_draft_comments._docs()).toHaveLength(0);
  });
});

describe('v5.279.3 — report card settings follow their own rows', () => {
  const TEACHER = { userId: 'u_t', schoolId: SCHOOL, role: 'teacher', roles: ['teacher'] };
  const steps = [{ order: 1, label: 'Head of Section', assigneeType: 'role', assigneeValue: 'principal' }];

  test('Edit on Manage Draft Comments alone does not open the workflow or the publication policy', async () => {
    mockCurrentUser = TEACHER;
    mockTicked = new Set(['report_cards__draft_comments:update']);
    expect((await supertest(buildApp()).put('/api/report-cards/workflow-config').send({ steps })).status).toBe(403);
    expect((await supertest(buildApp()).patch('/api/report-cards/publication-policy').send({})).status).toBe(403);
    expect(mockStores.workflow_configs._docs()).toHaveLength(0);
  });

  test('the workflow row opens the workflow only', async () => {
    mockCurrentUser = TEACHER;
    mockTicked = new Set(['report_cards__workflow:update']);
    expect((await supertest(buildApp()).put('/api/report-cards/workflow-config').send({ steps })).status).toBe(200);
    expect((await supertest(buildApp()).patch('/api/report-cards/publication-policy').send({})).status).toBe(403);
  });

  test('the publication policy row opens the policy only', async () => {
    mockCurrentUser = TEACHER;
    mockTicked = new Set(['report_cards__publication_policy:update']);
    mockStores.academic_config = makeStore();
    expect((await supertest(buildApp()).patch('/api/report-cards/publication-policy').send({})).status).toBe(200);
    expect((await supertest(buildApp()).put('/api/report-cards/workflow-config').send({ steps })).status).toBe(403);
  });

  test('an admin in either role field keeps both', async () => {
    mockCurrentUser = { userId: 'u_x', schoolId: SCHOOL, role: 'teacher', roles: ['teacher', 'admin'] };
    mockStores.academic_config = makeStore();
    expect((await supertest(buildApp()).put('/api/report-cards/workflow-config').send({ steps })).status).toBe(200);
    expect((await supertest(buildApp()).patch('/api/report-cards/publication-policy').send({})).status).toBe(200);
  });
});
