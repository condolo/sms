/* ============================================================
   PUT /api/settings/school — branding colour validation
   (security audit 2026-12, finding 9).

   platform.js's own school-branding endpoint validates primaryColor
   with /^#[0-9a-fA-F]{6}$/; the settings school-profile endpoint
   copied the colour fields straight into the update with no check, so
   a typo'd colour ("red", "#12g") reached the login page verbatim.

   All DB calls are mocked — no MongoDB required.
   ============================================================ */
'use strict';

const SCHOOL_A = 'school_A';

jest.mock('../../middleware/rbac', () => ({
  rbac: () => (req, _res, next) => next(),
  hasPermission: jest.fn(() => true),
  invalidatePermCache: jest.fn(),
}));

jest.mock('../../utils/email', () => ({
  sendWelcomeCredentials: jest.fn().mockResolvedValue(undefined),
}));

let mockSchoolDocs = {}; // keyed by id
const mockSchoolsUpdateOne = jest.fn((filter, update) => {
  const doc = mockSchoolDocs[filter.id];
  if (doc && update.$set) Object.assign(doc, update.$set);
  return Promise.resolve({ matchedCount: doc ? 1 : 0 });
});

jest.mock('../../utils/model', () => ({
  _model: jest.fn(() => ({
    findOne: jest.fn((filter) => ({
      lean: jest.fn().mockResolvedValue(
        mockSchoolDocs[filter.id] ? { ...mockSchoolDocs[filter.id] } : null
      ),
    })),
    updateOne: mockSchoolsUpdateOne,
  })),
}));

const express   = require('express');
const supertest = require('supertest');
const { sign }  = require('../../utils/jwt');
const publicSchoolCache = require('../../utils/public-school-cache');

function buildApp() {
  const settingsRouter = require('../../routes/settings');
  const app = express();
  app.use(express.json());
  app.use(require('cookie-parser')());
  app.use('/api/settings', settingsRouter);
  return app;
}

function authCookie() {
  return `token=${sign({ userId: 'usr_admin', schoolId: SCHOOL_A, role: 'admin', roles: ['admin'], tv: 0 })}`;
}

beforeEach(() => {
  jest.clearAllMocks();
  publicSchoolCache.clear();
  mockSchoolDocs = { [SCHOOL_A]: { id: SCHOOL_A, name: 'Test School', modulePermissions: {} } };
});

describe('PUT /api/settings/school — branding colours', () => {
  test('a non-hex primaryColor is rejected with 400, nothing written', async () => {
    const res = await supertest(buildApp())
      .put('/api/settings/school')
      .set('Cookie', authCookie())
      .send({ primaryColor: 'reddish' });
    expect(res.status).toBe(400);
    expect(mockSchoolsUpdateOne).not.toHaveBeenCalled();
  });

  test('a valid hex primaryColor is trimmed and written', async () => {
    const res = await supertest(buildApp())
      .put('/api/settings/school')
      .set('Cookie', authCookie())
      .send({ primaryColor: '  #059669  ' });
    expect(res.status).toBe(200);
    const written = mockSchoolsUpdateOne.mock.calls.find(([, u]) => u.$set?.primaryColor)?.[1].$set.primaryColor;
    expect(written).toBe('#059669');
  });

  test('a blank accentColor clears it to null', async () => {
    mockSchoolDocs[SCHOOL_A].accentColor = '#111111';
    const res = await supertest(buildApp())
      .put('/api/settings/school')
      .set('Cookie', authCookie())
      .send({ accentColor: '   ' });
    expect(res.status).toBe(200);
    const written = mockSchoolsUpdateOne.mock.calls.find(([, u]) => 'accentColor' in (u.$set || {}))?.[1].$set.accentColor;
    expect(written).toBeNull();
  });

  test('a non-string colour (number, object, bool) is a 400, not a silent clear', async () => {
    mockSchoolDocs[SCHOOL_A].primaryColor = '#059669';
    const res = await supertest(buildApp())
      .put('/api/settings/school')
      .set('Cookie', authCookie())
      .send({ primaryColor: 42 });
    expect(res.status).toBe(400);
    expect(mockSchoolsUpdateOne).not.toHaveBeenCalled();
  });

  test('an explicit null accentColor clears it to null', async () => {
    mockSchoolDocs[SCHOOL_A].accentColor = '#111111';
    const res = await supertest(buildApp())
      .put('/api/settings/school')
      .set('Cookie', authCookie())
      .send({ accentColor: null });
    expect(res.status).toBe(200);
    const written = mockSchoolsUpdateOne.mock.calls.find(([, u]) => 'accentColor' in (u.$set || {}))?.[1].$set.accentColor;
    expect(written).toBeNull();
  });

  test('colours validate alongside ordinary fields in one request', async () => {
    const res = await supertest(buildApp())
      .put('/api/settings/school')
      .set('Cookie', authCookie())
      .send({ name: 'Renamed School', primaryColor: '#059669', accentColor: 'nope' });
    expect(res.status).toBe(400);
    // the rejected request writes nothing — same-request fields do not partially save
    expect(mockSchoolsUpdateOne).not.toHaveBeenCalled();
  });
});

describe('PUT /api/settings/school — public page cache invalidation', () => {
  test('a save that touches a public field clears the public school cache', async () => {
    publicSchoolCache.set('profile:greenwood', { stale: true });
    publicSchoolCache.set('classes:school_A', [{ id: 'cls_1', name: 'Form 1' }]);

    const res = await supertest(buildApp())
      .put('/api/settings/school')
      .set('Cookie', authCookie())
      .send({ tagline: 'A new tagline' });

    expect(res.status).toBe(200);
    expect(publicSchoolCache.get('profile:greenwood')).toBeUndefined();
    expect(publicSchoolCache.get('classes:school_A')).toBeUndefined();
  });

  test('a moduleConfig-only save clears the public school cache', async () => {
    // moduleConfig gates Admissions, which decides the public profile's
    // enquiryEnabled flag even though no "public" field changed.
    publicSchoolCache.set('profile:greenwood', { stale: true });

    const res = await supertest(buildApp())
      .put('/api/settings/school')
      .set('Cookie', authCookie())
      .send({ moduleConfig: { admissions: { enabled: false } } });

    expect(res.status).toBe(200);
    expect(publicSchoolCache.get('profile:greenwood')).toBeUndefined();
  });

  test('a save that touches no public field keeps the cache', async () => {
    publicSchoolCache.set('profile:greenwood', { keep: true });

    const res = await supertest(buildApp())
      .put('/api/settings/school')
      .set('Cookie', authCookie())
      .send({ currency: 'KES' });

    expect(res.status).toBe(200);
    expect(publicSchoolCache.get('profile:greenwood')).toEqual({ keep: true });
  });
});
