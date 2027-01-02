/* ============================================================
   Public school page banner — settings upload/remove contract.

   PUT/DELETE /api/settings/school/banner mirrors the login-background
   asset pattern: base64 validated and capped, stored on the school doc
   as bannerBase64/bannerUrl, served by /api/public/school-asset/banner.
   Saving must drop both the asset cache and the public profile cache so
   the new photo shows on the very next request. GET /school and the PUT
   /school response must never include the raw bannerBase64 blob.

   All DB calls are mocked — no MongoDB required.
   ============================================================ */
'use strict';

const SCHOOL_A = 'school_A';
const TINY_PNG = `data:image/png;base64,${Buffer.from('tiny-banner').toString('base64')}`;

jest.mock('../../middleware/rbac', () => ({
  rbac: () => (req, _res, next) => next(),
  hasPermission: jest.fn(() => true),
  invalidatePermCache: jest.fn(),
}));
jest.mock('../../utils/email', () => ({
  sendWelcomeCredentials: jest.fn().mockResolvedValue(undefined),
  platformQuotaState: jest.fn().mockResolvedValue(null),
}));
jest.mock('../../services/audit', () => ({ log: jest.fn() }));

let mockSchoolDoc;
const mockUpdateOne = jest.fn(async (filter, update) => {
  if (!mockSchoolDoc || filter.id !== mockSchoolDoc.id) return { matchedCount: 0 };
  if (update.$set) Object.assign(mockSchoolDoc, update.$set);
  if (update.$unset) {
    for (const key of Object.keys(update.$unset)) delete mockSchoolDoc[key];
  }
  return { matchedCount: 1 };
});
const mockFindOne = jest.fn((filter) => ({
  lean: async () => (mockSchoolDoc && filter.id === mockSchoolDoc.id ? { ...mockSchoolDoc } : null),
}));
jest.mock('../../utils/model', () => ({
  _model: jest.fn(() => ({
    findOne: (...args) => mockFindOne(...args),
    updateOne: (...args) => mockUpdateOne(...args),
    create: jest.fn(async () => ({})),
  })),
}));

const express = require('express');
const supertest = require('supertest');
const { sign } = require('../../utils/jwt');
const publicSchoolCache = require('../../utils/public-school-cache');
const assetCache = require('../../utils/school-asset-cache');

function buildApp() {
  const app = express();
  app.use(express.json({ limit: '5mb' }));
  app.use(require('cookie-parser')());
  app.use('/api/settings', require('../../routes/settings'));
  return app;
}

function authCookie() {
  return `token=${sign({ userId: 'usr_admin', schoolId: SCHOOL_A, role: 'admin', roles: ['admin'], tv: 0 })}`;
}

beforeEach(() => {
  jest.clearAllMocks();
  publicSchoolCache.clear();
  assetCache.invalidate(SCHOOL_A);
  mockSchoolDoc = {
    id: SCHOOL_A,
    slug: 'greenwood',
    name: 'Greenwood Academy',
    bannerUrl: '/api/public/school-asset/banner?slug=school_A',
    bannerBase64: TINY_PNG,
  };
});

describe('PUT /api/settings/school/banner', () => {
  test('400s when bannerBase64 is missing and writes nothing', async () => {
    const res = await supertest(buildApp())
      .put('/api/settings/school/banner')
      .set('Cookie', authCookie())
      .send({});
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/required/i);
    expect(mockUpdateOne).not.toHaveBeenCalled();
  });

  test('400s for a non-image data URI and for an oversized upload', async () => {
    const badMime = await supertest(buildApp())
      .put('/api/settings/school/banner')
      .set('Cookie', authCookie())
      .send({ bannerBase64: 'data:text/html;base64,PHNjcmlwdD4=' });
    expect(badMime.status).toBe(400);

    const tooBig = `data:image/jpeg;base64,${'A'.repeat(Math.ceil(2048 * 1024 * 4 / 3) + 100)}`;
    const big = await supertest(buildApp())
      .put('/api/settings/school/banner')
      .set('Cookie', authCookie())
      .send({ bannerBase64: tooBig });
    expect(big.status).toBe(400);
    expect(big.body.error).toMatch(/too large/i);
    expect(mockUpdateOne).not.toHaveBeenCalled();
  });

  test('stores bannerBase64 + public asset URL, invalidates both caches and audits', async () => {
    const pubCacheSpy = jest.spyOn(publicSchoolCache, 'clear');
    const assetSpy = jest.spyOn(assetCache, 'invalidate');
    publicSchoolCache.set('profile:greenwood', { stale: true });

    const res = await supertest(buildApp())
      .put('/api/settings/school/banner')
      .set('Cookie', authCookie())
      .send({ bannerBase64: TINY_PNG });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      success: true,
      bannerUrl: `/api/public/school-asset/banner?slug=${SCHOOL_A}`,
    });
    expect(mockUpdateOne).toHaveBeenCalledWith(
      { id: SCHOOL_A },
      expect.objectContaining({
        $set: expect.objectContaining({
          bannerBase64: TINY_PNG,
          bannerUrl: `/api/public/school-asset/banner?slug=${SCHOOL_A}`,
        }),
      }),
    );
    expect(assetSpy).toHaveBeenCalledWith(SCHOOL_A, 'banner');
    expect(pubCacheSpy).toHaveBeenCalled();
    expect(publicSchoolCache.get('profile:greenwood')).toBeUndefined();
  });
});

describe('DELETE /api/settings/school/banner', () => {
  test('unsets bannerBase64 + bannerUrl, invalidates both caches', async () => {
    const pubCacheSpy = jest.spyOn(publicSchoolCache, 'clear');
    const assetSpy = jest.spyOn(assetCache, 'invalidate');
    publicSchoolCache.set('profile:greenwood', { stale: true });

    const res = await supertest(buildApp())
      .delete('/api/settings/school/banner')
      .set('Cookie', authCookie());

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true });
    expect(mockUpdateOne).toHaveBeenCalledWith(
      { id: SCHOOL_A },
      expect.objectContaining({
        $unset: { bannerBase64: '', bannerUrl: '' },
      }),
    );
    expect(mockSchoolDoc.bannerBase64).toBeUndefined();
    expect(mockSchoolDoc.bannerUrl).toBeUndefined();
    expect(assetSpy).toHaveBeenCalledWith(SCHOOL_A, 'banner');
    expect(pubCacheSpy).toHaveBeenCalled();
    expect(publicSchoolCache.get('profile:greenwood')).toBeUndefined();
  });
});

describe('settings responses never carry the raw bannerBase64 blob', () => {
  test('GET /api/settings/school strips bannerBase64 but keeps bannerUrl', async () => {
    const res = await supertest(buildApp())
      .get('/api/settings/school')
      .set('Cookie', authCookie());
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.bannerBase64).toBeUndefined();
    expect(res.body.data.bannerUrl).toBe(`/api/public/school-asset/banner?slug=${SCHOOL_A}`);
  });

  test('PUT /api/settings/school response strips bannerBase64', async () => {
    const res = await supertest(buildApp())
      .put('/api/settings/school')
      .set('Cookie', authCookie())
      .send({ tagline: 'A fresh tagline' });
    expect(res.status).toBe(200);
    expect(res.body.data.bannerBase64).toBeUndefined();
    expect(res.body.data.tagline).toBe('A fresh tagline');
  });
});
