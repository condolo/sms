/* ============================================================
   server/routes/public.js (2026-12) — public schools directory
   and per-school landing page

   Proves the contract that matters:
     · the directory only queries opted-in, active/listed schools
       and returns the card fields ONLY (never admissionConfig,
       admin emails, addresses or internal ids)
     · search text is regex-escaped and lives in $and, so it can
       neither inject a pattern nor clobber the status $or
     · page/limit parse safely (garbage → defaults, clamped ranges)
     · the landing page publishes only branded fields, scoped
       classes and an enquiry flag; every hidden/unknown reason
       gets the SAME generic 404 (no slug enumeration)
     · /schools/search is still routed ahead of /schools/:slug
   All DB calls are mocked — no MongoDB required.
   ============================================================ */

/* Mutable state read by the hoisted jest.mock factories below. */

let mockState = {};

jest.mock('../../utils/model', () => ({
  _model: jest.fn((collection) => {
    if (collection === 'schools') {
      return {
        countDocuments: jest.fn((filter) => {
          mockState.captured.countFilter = filter;
          return Promise.resolve(mockState.total);
        }),
        find: jest.fn((filter) => {
          mockState.captured.findFilter = filter;
          const chain = {
            sort:  jest.fn((arg) => { mockState.captured.sort = arg; return chain; }),
            skip:  jest.fn((arg) => { mockState.captured.skip = arg; return chain; }),
            limit: jest.fn((arg) => { mockState.captured.limit = arg; return chain; }),
            select: jest.fn((arg) => { mockState.captured.select = arg; return chain; }),
            lean:  () => Promise.resolve(mockState.schoolRows),
          };
          return chain;
        }),
        findOne: jest.fn((filter) => {
          mockState.captured.findOneFilter = filter;
          return {
            select: (arg) => {
              mockState.captured.findOneSelect = arg;
              return { lean: () => Promise.resolve(mockState.schoolDoc) };
            },
          };
        }),
      };
    }
    if (collection === 'organizations') {
      return {
        find: jest.fn(() => ({
          select: () => ({
            limit: () => ({ lean: () => Promise.resolve([]) }),
            lean:  () => Promise.resolve([]),
          }),
        })),
      };
    }
    return { find: () => ({ lean: () => Promise.resolve([]) }) };
  }),
}));

jest.mock('../../utils/tenant-model', () => ({
  tenantModel: jest.fn((collection, ctx) => {
    mockState.tenantCtxs.push(ctx);
    if (collection === 'classes') {
      return {
        find: (filter) => {
          mockState.captured.classFilter = filter;
          const chain = {
            sort:  (arg) => { mockState.captured.classSort = arg; return chain; },
            select: (arg) => { mockState.captured.classSelect = arg; return chain; },
            limit: (arg) => { mockState.captured.classLimit = arg; return chain; },
            lean:  () => (mockState.classesError
              ? Promise.reject(mockState.classesError)
              : Promise.resolve(mockState.classes)),
          };
          return chain;
        },
      };
    }
    return { find: () => ({ lean: () => Promise.resolve([]) }) };
  }),
}));

jest.mock('../../middleware/module-gate', () => ({
  isModuleEnabled: jest.fn().mockResolvedValue(true),
}));

const express   = require('express');
const supertest = require('supertest');
const gate      = require('../../middleware/module-gate');
const tenant    = require('../../utils/tenant-model');
const model     = require('../../utils/model');
const publicSchoolCache = require('../../utils/public-school-cache');

const PUBLIC_CACHE_CONTROL = 'public, max-age=0, must-revalidate';

function app() {
  const a = express();
  a.use(express.json());
  a.use('/api/public', require('../../routes/public'));
  return a;
}

const baseSchoolDoc = {
  id: 'sch_a',
  slug: 'greenwood',
  name: 'Greenwood Academy',
  shortName: 'Greenwood',
  logoUrl: 'https://cdn.example/logo.png',
  faviconUrl: 'https://cdn.example/fav.ico',
  primaryColor: '#123456',
  accentColor: '#654321',
  tagline: 'A place to learn',
  city: 'Nairobi',
  country: 'Kenya',
  address: '1 School Road',
  phone: '+254 700 000000',
  website: 'https://greenwood.example',
  type: 'private',
  curriculum: ['cbc', ' igcse ', ''],
  isActive: true,
  status: 'active',
  admissionConfig: {
    publicEnquiry: { enabled: true },
    publicProfile: { enabled: true, about: ' We teach.\r\nWe care. ' },
    hmacSecret: 'never-public',
  },
  academicYear: '2026',
  adminEmail: 'admin@greenwood.test',
};

beforeEach(() => {
  jest.clearAllMocks();
  // The TTL cache is process-wide: every test starts cold.
  publicSchoolCache.clear();
  mockState = {
    schoolRows: [],
    total: 0,
    schoolDoc: null,
    classes: [],
    classesError: null,
    captured: {},
    tenantCtxs: [],
  };
  gate.isModuleEnabled.mockResolvedValue(true);
});

/* ── Directory index ─────────────────────────────────────────── */

describe('GET /api/public/schools', () => {
  const row = {
    slug: 'greenwood',
    name: 'Greenwood Academy',
    shortName: 'Greenwood',
    logoUrl: 'https://cdn.example/logo.png',
    faviconUrl: 'https://cdn.example/fav.ico',
    primaryColor: '#123456',
    accentColor: '#654321',
    tagline: 'A place to learn',
    city: 'Nairobi',
    country: 'Kenya',
    type: 'private',
    curriculum: ['cbc', ' 8-4-4 ', '', null, 42],
    // Present on the fixture on purpose: none of it may reach the response.
    admissionConfig: { publicProfile: { enabled: true, about: 'internal' } },
    adminEmail: 'admin@greenwood.test',
    address: '1 School Road',
    phone: '+254700000000',
    id: 'school-internal-id',
    _id: 'mongo-internal',
    settings: { secret: true },
  };

  test('returns mapped cards with pagination and never the raw school doc', async () => {
    mockState.schoolRows = [row];
    mockState.total = 13;
    mockState.classes = [
      { id: 'cls_1', name: 'Form 1' },
      { id: 'cls_2', name: '  ' },   // nameless rows are dropped
      { id: 'cls_3', name: null },
    ];

    const res = await supertest(app()).get('/api/public/schools?page=2&limit=5');

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({
      schools: [{
        slug: 'greenwood',
        name: 'Greenwood Academy',
        shortName: 'Greenwood',
        logoUrl: 'https://cdn.example/logo.png',
        faviconUrl: 'https://cdn.example/fav.ico',
        primaryColor: '#123456',
        accentColor: '#654321',
        tagline: 'A place to learn',
        city: 'Nairobi',
        country: 'Kenya',
        schoolType: 'private',
        curriculum: ['cbc', '8-4-4'],
        classes: ['Form 1'],
        classCount: 1,
      }],
      total: 13,
      page: 2,
      limit: 5,
      pages: 3,
    });
    // Classes are tenant-scoped by this school's own id…
    expect(mockState.tenantCtxs).toEqual([{ schoolId: 'school-internal-id' }]);
    // …with the active filter, stable order and a hard 50-name cap.
    expect(mockState.captured.classFilter).toEqual({ status: { $ne: 'inactive' } });
    expect(mockState.captured.classSort).toEqual({ order: 1, name: 1 });
    expect(mockState.captured.classSelect).toBe('id name');
    expect(mockState.captured.classLimit).toBe(50);
    // …but that id (and every other private field) never reaches the card.
    const serialized = JSON.stringify(res.body);
    for (const hidden of ['admissionConfig', 'adminEmail', '1 School Road', 'school-internal-id', 'mongo-internal', 'settings', 'curriculumCode']) {
      expect(serialized).not.toContain(hidden);
    }
    expect(mockState.captured.sort).toEqual({ name: 1 });
    expect(mockState.captured.skip).toBe(5);
    expect(mockState.captured.limit).toBe(5);
    expect(mockState.captured.select)
      .toBe('id slug name shortName logoUrl faviconUrl primaryColor accentColor tagline city country type curriculum');
  });

  test('sets Cache-Control and serves a repeated request from cache', async () => {
    mockState.schoolRows = [row];
    mockState.total = 1;
    mockState.classes = [{ id: 'cls_1', name: 'Form 1' }];

    const first = await supertest(app()).get('/api/public/schools?limit=5');
    expect(first.status).toBe(200);
    expect(first.headers['cache-control']).toBe(PUBLIC_CACHE_CONTROL);
    const modelCalls  = model._model.mock.calls.length;
    const tenantCalls = tenant.tenantModel.mock.calls.length;

    const second = await supertest(app()).get('/api/public/schools?limit=5');
    expect(second.status).toBe(200);
    expect(second.body.data).toEqual(first.body.data);
    expect(second.headers['cache-control']).toBe(PUBLIC_CACHE_CONTROL);
    // Cache hit: no school read and no class lookup on the second request.
    expect(model._model.mock.calls.length).toBe(modelCalls);
    expect(tenant.tenantModel.mock.calls.length).toBe(tenantCalls);
  });

  test('clients revalidate with ETag: a conditional repeat is a 304', async () => {
    mockState.schoolRows = [row];
    mockState.total = 1;

    const first = await supertest(app()).get('/api/public/schools?limit=5');
    expect(first.status).toBe(200);
    const etag = first.headers.etag;
    expect(etag).toBeTruthy();

    const second = await supertest(app())
      .get('/api/public/schools?limit=5')
      .set('If-None-Match', etag);
    expect(second.status).toBe(304);
    expect(second.headers['cache-control']).toBe(PUBLIC_CACHE_CONTROL);
    expect(second.text).toBe('');
  });

  test('different queries and pages never share a cache entry', async () => {
    mockState.schoolRows = [row];
    mockState.total = 1;
    await supertest(app()).get('/api/public/schools?limit=5');
    const modelCalls = model._model.mock.calls.length;

    await supertest(app()).get('/api/public/schools?limit=6');
    expect(model._model.mock.calls.length).toBeGreaterThan(modelCalls);
    const afterLimit = model._model.mock.calls.length;

    await supertest(app()).get('/api/public/schools?limit=6&page=2');
    expect(model._model.mock.calls.length).toBeGreaterThan(afterLimit);
  });

  test('filters to opted-in schools that are active/listed', async () => {
    mockState.total = 0;
    await supertest(app()).get('/api/public/schools');

    const filter = mockState.captured.countFilter;
    // Object-shaped config only: an array-shaped publicProfile matches the
    // dotted `enabled` query but the landing-page resolver reads it as off.
    expect(filter['admissionConfig.publicProfile']).toEqual({ $type: 'object' });
    expect(filter['admissionConfig.publicProfile.enabled']).toBe(true);
    expect(filter.isActive).toEqual({ $ne: false });
    expect(filter.$or).toEqual(expect.arrayContaining([
      { status: 'active' },
      { status: { $exists: false } },
      { status: null },
      { status: '' },
    ]));
    expect(filter.$and).toBeUndefined();
    // The same filter object feeds the page query.
    expect(mockState.captured.findFilter).toEqual(filter);
  });

  test('an empty directory reports zero pages', async () => {
    const res = await supertest(app()).get('/api/public/schools');
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ schools: [], total: 0, page: 1, limit: 12, pages: 0 });
    expect(mockState.captured.skip).toBe(0);
  });

  test('escapes regex metacharacters in q and keeps the status clause intact', async () => {
    const res = await supertest(app())
      .get(`/api/public/schools?q=${encodeURIComponent('a.*(b)+[c]')}`);

    expect(res.status).toBe(200);
    const filter = mockState.captured.countFilter;
    // Search lives in $and; the active-status $or is untouched.
    expect(filter.$or).toEqual(expect.arrayContaining([{ status: 'active' }]));
    const searchOr = filter.$and[0].$or;
    expect(searchOr.map((clause) => Object.keys(clause)[0]))
      .toEqual(['name', 'shortName', 'tagline', 'city', 'country']);
    searchOr.forEach((clause) => {
      const regex = Object.values(clause)[0];
      expect(regex.flags).toContain('i');
      expect(regex.test('a.*(b)+[c]')).toBe(true);
      expect(regex.test('anything else')).toBe(false);
    });
    expect(searchOr[0].name.source).toBe('a\\.\\*\\(b\\)\\+\\[c\\]');
  });

  test('a hostile q neither throws nor builds an unescaped pattern', async () => {
    const res = await supertest(app())
      .get(`/api/public/schools?q=${encodeURIComponent('((((((((((a+)+$')}`);

    expect(res.status).toBe(200);
    const regex = mockState.captured.countFilter.$and[0].$or[0].name;
    expect(regex.source).toBe('\\(\\(\\(\\(\\(\\(\\(\\(\\(\\(a\\+\\)\\+\\$');
    expect(regex.test('((((((((((a+)+$')).toBe(true);
  });

  test('q is trimmed and capped at 80 characters', async () => {
    await supertest(app()).get(`/api/public/schools?q=${'a'.repeat(200)}`);
    expect(mockState.captured.countFilter.$and[0].$or[0].name.source).toBe('a'.repeat(80));
  });

  test.each([
    ['page=-3&limit=-1', 1, 1, 0],
    ['page=abc&limit=xyz', 1, 12, 0],
    ['page=4&limit=999', 4, 48, 144],
    ['page=0&limit=0', 1, 1, 0],
    ['page=999999999999999999999&limit=10', 100000, 10, 999990],
  ])('%s clamps to page=%i limit=%i', async (qs, page, limit, skip) => {
    mockState.total = 100;
    const res = await supertest(app()).get(`/api/public/schools?${qs}`);
    expect(res.status).toBe(200);
    expect(res.body.data.page).toBe(page);
    expect(res.body.data.limit).toBe(limit);
    expect(mockState.captured.skip).toBe(skip);
    expect(mockState.captured.limit).toBe(limit);
  });
});

/* ── Per-school landing page ────────────────────────────────── */

describe('GET /api/public/schools/:slug', () => {
  test('returns the branded profile, scoped classes and the enquiry flag', async () => {
    mockState.schoolDoc = baseSchoolDoc;
    mockState.classes = [
      { id: 'cls_1', name: 'Form 1' },
      { id: 'cls_2', name: '' },   // nameless rows are dropped
      { id: 'cls_3' },            // missing name is dropped
    ];

    const res = await supertest(app()).get('/api/public/schools/greenwood');

    expect(res.status).toBe(200);
    const data = res.body.data;
    expect(data.enquiryEnabled).toBe(true);
    expect(data.school).toEqual({
      slug: 'greenwood',
      name: 'Greenwood Academy',
      shortName: 'Greenwood',
      logoUrl: 'https://cdn.example/logo.png',
      faviconUrl: 'https://cdn.example/fav.ico',
      primaryColor: '#123456',
      accentColor: '#654321',
      tagline: 'A place to learn',
      about: 'We teach.\nWe care.',
      city: 'Nairobi',
      country: 'Kenya',
      address: '1 School Road',
      phone: '+254 700 000000',
      website: 'https://greenwood.example',
      schoolType: 'private',
      // Sanitized: strings only, trimmed, empties dropped.
      curriculum: ['cbc', 'igcse'],
    });
    expect(data.classes).toEqual([{ id: 'cls_1', name: 'Form 1' }]);
    // Classes are scoped to this school, not some other tenant.
    expect(mockState.tenantCtxs).toEqual([{ schoolId: 'sch_a' }]);
    expect(mockState.captured.findOneFilter).toEqual({ slug: 'greenwood' });

    const serialized = JSON.stringify(res.body);
    for (const hidden of ['admissionConfig', 'hmacSecret', 'academicYear', 'adminEmail', 'isActive', '"status"']) {
      expect(serialized).not.toContain(hidden);
    }
  });

  test('sets Cache-Control and serves a repeated profile from cache', async () => {
    mockState.schoolDoc = baseSchoolDoc;
    mockState.classes = [{ id: 'cls_1', name: 'Form 1' }];

    const first = await supertest(app()).get('/api/public/schools/greenwood');
    expect(first.status).toBe(200);
    expect(first.headers['cache-control']).toBe(PUBLIC_CACHE_CONTROL);
    const modelCalls  = model._model.mock.calls.length;
    const tenantCalls = tenant.tenantModel.mock.calls.length;
    const gateCalls   = gate.isModuleEnabled.mock.calls.length;

    const second = await supertest(app()).get('/api/public/schools/greenwood');
    expect(second.status).toBe(200);
    expect(second.body.data).toEqual(first.body.data);
    expect(second.headers['cache-control']).toBe(PUBLIC_CACHE_CONTROL);
    expect(model._model.mock.calls.length).toBe(modelCalls);
    expect(tenant.tenantModel.mock.calls.length).toBe(tenantCalls);
    expect(gate.isModuleEnabled.mock.calls.length).toBe(gateCalls);
  });

  test('about is truncated at 1200 characters', async () => {
    mockState.schoolDoc = {
      ...baseSchoolDoc,
      admissionConfig: {
        ...baseSchoolDoc.admissionConfig,
        publicProfile: { enabled: true, about: 'x'.repeat(1500) },
      },
    };
    const res = await supertest(app()).get('/api/public/schools/greenwood');
    expect(res.status).toBe(200);
    expect(res.body.data.school.about).toHaveLength(1200);
  });

  test.each([
    ['unknown slug', null],
    ['unlisted school (opt-in missing)', { ...baseSchoolDoc, admissionConfig: { publicEnquiry: { enabled: true } } }],
    ['unlisted school (explicitly off)', { ...baseSchoolDoc, admissionConfig: { publicProfile: { enabled: false, about: 'x' } } }],
    ['inactive school', { ...baseSchoolDoc, isActive: false }],
    ['suspended school', { ...baseSchoolDoc, status: 'pending' }],
  ])('%s gets the same generic 404', async (_label, doc) => {
    mockState.schoolDoc = doc;
    const res = await supertest(app()).get('/api/public/schools/greenwood');
    expect(res.status).toBe(404);
    expect(res.body.error).toMatchObject({ code: 'NOT_FOUND', message: 'School page not available.' });
    expect(res.body.data).toBeUndefined();
    // Only successful public payloads are cacheable.
    expect(res.headers['cache-control']).toBeUndefined();
  });

  test('an invalid slug 404s without touching the database', async () => {
    const res = await supertest(app()).get('/api/public/schools/bad_slug!');
    expect(res.status).toBe(404);
    expect(res.body.error.message).toBe('School page not available.');
    expect(mockState.captured.findOneFilter).toBeUndefined();
  });

  test('a disabled admissions module hides the CTA but keeps the public class list', async () => {
    mockState.schoolDoc = baseSchoolDoc;
    mockState.classes = [{ id: 'cls_1', name: 'Form 1' }];
    gate.isModuleEnabled.mockResolvedValue(false);

    const res = await supertest(app()).get('/api/public/schools/greenwood');

    expect(res.status).toBe(200);
    expect(res.body.data.enquiryEnabled).toBe(false);
    expect(res.body.data.classes).toEqual([{ id: 'cls_1', name: 'Form 1' }]);
  });

  test('an enquiry form that is off still publishes the page and its class list', async () => {
    mockState.schoolDoc = {
      ...baseSchoolDoc,
      admissionConfig: { ...baseSchoolDoc.admissionConfig, publicEnquiry: { enabled: false } },
    };
    mockState.classes = [{ id: 'cls_1', name: 'Form 1' }];

    const res = await supertest(app()).get('/api/public/schools/greenwood');

    expect(res.status).toBe(200);
    expect(res.body.data.enquiryEnabled).toBe(false);
    expect(res.body.data.classes).toEqual([{ id: 'cls_1', name: 'Form 1' }]);
  });

  test('a failing class query degrades to an empty list, not a 500', async () => {
    mockState.schoolDoc = baseSchoolDoc;
    mockState.classesError = new Error('classes collection down');

    const res = await supertest(app()).get('/api/public/schools/greenwood');

    expect(res.status).toBe(200);
    expect(res.body.data.enquiryEnabled).toBe(true);
    expect(res.body.data.classes).toEqual([]);
  });
});

/* ── The existing school finder keeps its route ─────────────── */

describe('GET /api/public/schools/search (unchanged)', () => {
  test('still resolves the school finder ahead of /schools/:slug', async () => {
    mockState.schoolRows = [{ slug: 'greenwood', name: 'Greenwood Academy', isActive: true }];

    const res = await supertest(app()).get('/api/public/schools/search?q=greenwood');

    expect(res.status).toBe(200);
    expect(res.body.results).toEqual([
      expect.objectContaining({ type: 'school', slug: 'greenwood' }),
    ]);
    // The directory's envelope must not leak into the search response.
    expect(res.body).not.toHaveProperty('data');
  });
});

/* ── TTL cache utility ──────────────────────────────────────── */

describe('public-school-cache', () => {
  test('stores, expires and clears entries', async () => {
    publicSchoolCache.set('profile:a', { v: 1 }, 5);
    publicSchoolCache.set('classes:a', [{ name: 'Form 1' }], 60_000);
    publicSchoolCache.set('profile:b', { v: 2 }, 60_000);

    expect(publicSchoolCache.get('profile:a')).toEqual({ v: 1 });
    await new Promise((r) => setTimeout(r, 10));
    expect(publicSchoolCache.get('profile:a')).toBeUndefined();

    publicSchoolCache.clearPrefix('classes:');
    expect(publicSchoolCache.get('classes:a')).toBeUndefined();
    expect(publicSchoolCache.get('profile:b')).toEqual({ v: 2 });

    publicSchoolCache.clear();
    expect(publicSchoolCache.get('profile:b')).toBeUndefined();
  });
});
