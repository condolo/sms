/* ============================================================
   PUT /api/settings/school — admissionConfig.publicEnquiry
   Server-side validation/canonicalisation of the per-school public
   enquiry form wording (heading max 120 single-line, intro max 1200
   with LF line breaks, useSchoolDescription only when true).

   Real authMiddleware runs against a signed JWT cookie; only
   model/tenant-model are mocked — no MongoDB required.
   ============================================================ */
'use strict';

jest.mock('../../middleware/rbac', () => ({
  rbac: () => (_req, _res, next) => next(),
  hasPermission: jest.fn().mockResolvedValue(true),
  invalidatePermCache: jest.fn(),
}));
jest.mock('../../middleware/module-gate', () => ({ invalidateModuleConfigCache: jest.fn() }));
jest.mock('../../utils/email', () => ({
  sendWelcomeCredentials: jest.fn().mockResolvedValue(undefined),
  platformQuotaState: jest.fn().mockResolvedValue({ day: '2026-12-04', limit: 10, used: 0, remaining: 10 }),
}));
jest.mock('../../utils/provision-identities', () => ({ provisionIdentityForUser: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../../utils/token-version', () => ({
  revokeUserTokens: jest.fn().mockResolvedValue(undefined),
  revokeIdentityTokens: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../../middleware/scopeMiddleware', () => ({
  invalidateScopeCache: jest.fn(),
  invalidateScopeCacheForRole: jest.fn(),
}));
jest.mock('../../services/audit', () => ({ log: jest.fn().mockResolvedValue(undefined) }));

let mockSchools;

function mockMakeStore(initialDocs, matcher) {
  return {
    docs: [...initialDocs],
    find(filter) { return this.docs.find(d => matcher(d, filter)); },
    apply(doc, update) {
      if (update.$set) Object.assign(doc, update.$set);
    },
  };
}
function mockMakeCollection(store) {
  return {
    findOne: jest.fn((filter) => ({
      lean: jest.fn().mockResolvedValue((() => { const d = store.find(filter); return d ? { ...d } : null; })()),
    })),
    updateOne: jest.fn((filter, update) => {
      const doc = store.find(filter);
      if (doc) store.apply(doc, update);
      return Promise.resolve({ matchedCount: doc ? 1 : 0 });
    }),
    find: jest.fn(() => ({ sort: jest.fn().mockReturnThis(), lean: jest.fn().mockResolvedValue(store.docs) })),
  };
}

jest.mock('../../utils/model', () => ({
  _model: jest.fn((collection) => {
    if (collection === 'schools') return mockMakeCollection(mockSchools);
    return mockMakeCollection(mockMakeStore([], () => false));
  }),
}));
jest.mock('../../utils/tenant-model', () => ({
  tenantContext: (req) => ({ schoolId: req.jwtUser.schoolId }),
  tenantModel: () => mockMakeCollection(mockMakeStore([], () => false)),
}));

const express   = require('express');
const supertest = require('supertest');
const { sign }  = require('../../utils/jwt');

function buildApp() {
  const settingsRouter = require('../../routes/settings');
  const app = express();
  app.use(express.json());
  app.use(require('cookie-parser')());
  app.use('/api/settings', settingsRouter);
  return app;
}

function authCookie(payload) {
  return `token=${sign({ role: 'admin', ...payload })}`;
}

const SCHOOL_ID = 'sch_enquiry_001';

beforeEach(() => {
  jest.clearAllMocks();
  mockSchools = mockMakeStore(
    [{ id: SCHOOL_ID, name: 'Demo School', admissionConfig: { prefix: 'ADM-' } }],
    (d, f) => d.id === f.id,
  );
});

describe('PUT /api/settings/school — admissionConfig.publicEnquiry', () => {
  test('stores canonical bounded wording and preserves sibling admissionConfig fields', async () => {
    const cookie = authCookie({ userId: 'u1', schoolId: SCHOOL_ID, role: 'admin' });
    const hugeIntro = `  ${'x'.repeat(1300)}  `;

    const res = await supertest(buildApp()).put('/api/settings/school').set('Cookie', cookie)
      .send({
        admissionConfig: {
          prefix: 'ADM-',
          publicEnquiry: {
            enabled: true,
            heading: '  Join\n   us  ',
            intro: hugeIntro,
            useSchoolDescription: 'yes',
            stray: 'dropped',
          },
        },
      });

    expect(res.status).toBe(200);
    const saved = mockSchools.docs[0].admissionConfig;
    expect(saved.prefix).toBe('ADM-');
    expect(saved.publicEnquiry).toEqual({
      enabled: true,
      heading: 'Join us',
      intro: 'x'.repeat(1200),
    });

    const getRes = await supertest(buildApp()).get('/api/settings/school').set('Cookie', cookie);
    expect(getRes.status).toBe(200);
    expect(getRes.body.data.admissionConfig.publicEnquiry).toEqual(saved.publicEnquiry);
  });

  test('keeps a custom intro alongside useSchoolDescription:true and omits blank heading/intro keys', async () => {
    const cookie = authCookie({ userId: 'u1', schoolId: SCHOOL_ID, role: 'admin' });

    const res = await supertest(buildApp()).put('/api/settings/school').set('Cookie', cookie)
      .send({
        admissionConfig: {
          publicEnquiry: {
            enabled: true,
            heading: '   ',
            intro: '\r\n  Keep\r\n  me  \n',
            useSchoolDescription: true,
          },
        },
      });

    expect(res.status).toBe(200);
    expect(mockSchools.docs[0].admissionConfig.publicEnquiry).toEqual({
      enabled: true,
      intro: 'Keep\n  me',
      useSchoolDescription: true,
    });
  });

  test('rejects non-object publicEnquiry with 400 and does not touch the stored config', async () => {
    const cookie = authCookie({ userId: 'u1', schoolId: SCHOOL_ID, role: 'admin' });
    const before = { prefix: 'ADM-', publicEnquiry: { enabled: false, heading: 'Keep' } };
    mockSchools.docs[0].admissionConfig = before;

    for (const bad of ['on', ['x'], null]) {
      const res = await supertest(buildApp()).put('/api/settings/school').set('Cookie', cookie)
        .send({ admissionConfig: { publicEnquiry: bad } });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    }
    expect(mockSchools.docs[0].admissionConfig).toEqual(before);
  });

  test('rejects malformed outer admissionConfig with 400 and never wipes the stored config', async () => {
    const cookie = authCookie({ userId: 'u1', schoolId: SCHOOL_ID, role: 'admin' });
    const before = { prefix: 'ADM-', publicEnquiry: { enabled: true, heading: 'Keep' } };
    mockSchools.docs[0].admissionConfig = before;

    for (const bad of [null, ['x'], 'string', 42]) {
      const res = await supertest(buildApp()).put('/api/settings/school').set('Cookie', cookie)
        .send({ admissionConfig: bad });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
      expect(res.body.error.message).toMatch(/admissionConfig must be an object/);
    }
    expect(mockSchools.docs[0].admissionConfig).toEqual(before);
  });

  test('drops blank/non-string heading and intro values rather than storing them', async () => {
    const cookie = authCookie({ userId: 'u1', schoolId: SCHOOL_ID, role: 'admin' });
    mockSchools.docs[0].admissionConfig = { prefix: 'ADM-' };

    const res = await supertest(buildApp()).put('/api/settings/school').set('Cookie', cookie)
      .send({ admissionConfig: { publicEnquiry: { enabled: true, heading: 42, intro: '   ' } } });
    expect(res.status).toBe(200);
    expect(mockSchools.docs[0].admissionConfig.publicEnquiry).toEqual({ enabled: true });
  });
});
