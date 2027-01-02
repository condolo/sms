/* ============================================================
   server/routes/public.js (2026-12) — public schools directory
   and per-school landing page

   Proves the contract that matters:
     · the directory lists active/listed schools that have not opted
       out (`$ne:false`, not opt-in) and returns the card fields ONLY
       (never admissionConfig, admin emails, addresses or internal ids)
     · demo tenants, expired demo tenants and the shared demo template
       are excluded from both the directory and the landing page
     · the directory filter and the landing-page resolver agree on
       every admissionConfig shape: missing config is listed, an
       explicit false is not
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
    if (collection === 'job_vacancies') {
      const chain = {
        sort:   (arg) => { mockState.captured.vacancySort = arg; return chain; },
        limit:  (arg) => { mockState.captured.vacancyLimit = arg; return chain; },
        select: (arg) => { mockState.captured.vacancySelect = arg; return chain; },
        lean:   () => (mockState.vacanciesError
          ? Promise.reject(mockState.vacanciesError)
          // Tenant-scoped like the real tenantModel: rows carrying another
          // schoolId never come back for this context.
          : Promise.resolve((mockState.vacancies || []).filter(
            (v) => !v.schoolId || v.schoolId === ctx.schoolId,
          ))),
      };
      return {
        find: (filter) => {
          mockState.captured.vacancyFilter = filter;
          mockState.captured.vacancyCtx = ctx;
          return chain;
        },
      };
    }
    if (collection === 'departments') {
      const chain = {
        select: (arg) => { mockState.captured.deptSelect = arg; return chain; },
        lean:   () => (mockState.departmentsError
          ? Promise.reject(mockState.departmentsError)
          : Promise.resolve((mockState.departments || []).filter(
            (d) => !d.schoolId || d.schoolId === ctx.schoolId,
          ))),
      };
      return {
        find: (filter) => {
          mockState.captured.deptFilter = filter;
          mockState.captured.deptCtx = ctx;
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
const { resolvePublicProfileConfig } = require('../../utils/admission-requirements');
const { isDemoSchoolDoc } = require('../../utils/demo');

const PUBLIC_CACHE_CONTROL = 'public, max-age=0, must-revalidate';

/* Mirrors the directory query: `notDemoSchoolFilter()` plus
   `{'admissionConfig.publicProfile.enabled': {$ne:false}}`.
   - Demo exclusion is the canonical isDemoSchoolDoc() negation: isDemo:true
     (demo tenant, expired demo tenant) OR slug 'demo' (shared template).
   - A school matches the profile clause unless some value at that path
     equals false. A missing path (no admissionConfig, no publicProfile, or
     a scalar publicProfile) matches; array elements are collected like
     Mongo's multikey match. */
function directoryWouldList(doc) {
  if (isDemoSchoolDoc(doc)) return false;
  const values = [];
  const collect = (node) => {
    if (Array.isArray(node)) {
      node.forEach(collect);
    } else if (node && typeof node === 'object') {
      values.push(node.enabled);
    } else {
      values.push(undefined);
    }
  };
  collect(doc?.admissionConfig?.publicProfile);
  return !values.includes(false);
}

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
  bannerUrl: 'https://cdn.example/banner.jpg',
  bannerBase64: 'data:image/jpeg;base64,PRIVATEBANNER',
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
  timezone: 'Africa/Nairobi',
  admissionConfig: {
    publicEnquiry: { enabled: true },
    publicProfile: { enabled: true, about: ' We teach.\r\nWe care. ', banner: { mode: 'image', gradient: 'forest' } },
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
    vacancies: [],
    vacanciesError: null,
    departments: [],
    departmentsError: null,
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

  test('lists all active/listed schools unless they opted out', async () => {
    mockState.total = 0;
    await supertest(app()).get('/api/public/schools');

    const filter = mockState.captured.countFilter;
    // Default-on: `$ne:false` matches a missing config and excludes an
    // explicit false. No opt-in `true` and no object-only `$type` guard.
    expect(filter['admissionConfig.publicProfile.enabled']).toEqual({ $ne: false });
    expect(filter['admissionConfig.publicProfile']).toBeUndefined();
    // Canonical demo negation, not a hand-rolled isDemo/slug $ne pair.
    expect(filter.$nor).toEqual([{ isDemo: true }, { slug: 'demo' }]);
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

  test.each([
    ['no admissionConfig at all', {}],
    ['empty admissionConfig', { admissionConfig: {} }],
    ['empty publicProfile', { admissionConfig: { publicProfile: {} } }],
    ['explicitly enabled', { admissionConfig: { publicProfile: { enabled: true } } }],
    ['enabled as a non-boolean', { admissionConfig: { publicProfile: { enabled: 'yes' } } }],
    ['scalar publicProfile', { admissionConfig: { publicProfile: 'on' } }],
    ['array with no false entry', { admissionConfig: { publicProfile: [{ enabled: true }] } }],
    ['explicitly disabled', { admissionConfig: { publicProfile: { enabled: false } } }],
    ['array containing false', { admissionConfig: { publicProfile: [{ enabled: false }] } }],
    ['array mixing false and true', { admissionConfig: { publicProfile: [{ enabled: false }, { enabled: true }] } }],
  ])('%s: directory filter and landing resolver agree', (_label, doc) => {
    expect(directoryWouldList(doc)).toBe(resolvePublicProfileConfig(doc.admissionConfig).enabled);
  });

  test('missing config is listed by default; an explicit false is excluded', () => {
    expect(directoryWouldList({})).toBe(true);
    expect(directoryWouldList({ admissionConfig: { publicProfile: {} } })).toBe(true);
    expect(directoryWouldList({ admissionConfig: { publicProfile: { enabled: false } } })).toBe(false);
  });

  test.each([
    ['a real school', { slug: 'greenwood', isDemo: false }],
    ['a real school with no slug', { isDemo: false }],
    ['a real school with no demo fields', {}],
    ['a demo tenant', { slug: 'demo-acme-x1', isDemo: true }],
    ['an expired demo tenant', { slug: 'demo-old-x2', isDemo: true, demoExpired: true, expiresAt: '2020-01-01T00:00:00.000Z' }],
    ['the shared demo template', { slug: 'demo', isDemo: false }],
  ])('%s: directory listing decision', (_label, doc) => {
    expect(directoryWouldList(doc)).toBe(!isDemoSchoolDoc(doc));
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
      banner: {
        mode: 'image',
        gradient: 'forest',
        imageUrl: 'https://cdn.example/banner.jpg',
      },
    });
    expect(data.classes).toEqual([{ id: 'cls_1', name: 'Form 1' }]);
    // Classes are scoped to this school, not some other tenant.
    expect(mockState.tenantCtxs).toEqual([{ schoolId: 'sch_a' }]);
    expect(mockState.captured.findOneFilter).toEqual({ slug: 'greenwood' });

    const serialized = JSON.stringify(res.body);
    for (const hidden of [
      'admissionConfig', 'hmacSecret', 'academicYear', 'adminEmail', 'isActive', '"status"',
      'bannerBase64', 'PRIVATEBANNER', 'bannerUrl',
    ]) {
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

  test('a school with no publicProfile config is published by default', async () => {
    mockState.schoolDoc = {
      ...baseSchoolDoc,
      admissionConfig: { publicEnquiry: { enabled: true } },
      bannerUrl: undefined,
    };
    mockState.classes = [{ id: 'cls_1', name: 'Form 1' }];

    const res = await supertest(app()).get('/api/public/schools/greenwood');

    expect(res.status).toBe(200);
    expect(res.body.data.school.about).toBe('');
    expect(res.body.data.school.banner).toEqual({
      mode: 'gradient',
      gradient: 'brand',
      imageUrl: null,
    });
    expect(res.body.data.classes).toEqual([{ id: 'cls_1', name: 'Form 1' }]);
  });

  test('malformed banner config falls back safely and image mode keeps a null imageUrl until one is uploaded', async () => {
    mockState.schoolDoc = {
      ...baseSchoolDoc,
      bannerUrl: undefined,
      admissionConfig: {
        publicEnquiry: { enabled: true },
        publicProfile: {
          enabled: true,
          banner: { mode: 'image', gradient: '<script>alert(1)</script>' },
        },
      },
    };

    const res = await supertest(app()).get('/api/public/schools/greenwood');

    expect(res.status).toBe(200);
    expect(res.body.data.school.banner).toEqual({
      mode: 'image',
      gradient: 'brand',
      imageUrl: null,
    });
    expect(JSON.stringify(res.body)).not.toContain('script');
  });

  test('an uploaded banner URL is exposed as banner.imageUrl for the asset route', async () => {
    mockState.schoolDoc = {
      ...baseSchoolDoc,
      bannerUrl: '/api/public/school-asset/banner?slug=sch_a',
      admissionConfig: {
        publicEnquiry: { enabled: true },
        publicProfile: { enabled: true, banner: { mode: 'image', gradient: 'ocean' } },
      },
    };

    const res = await supertest(app()).get('/api/public/schools/greenwood');

    expect(res.status).toBe(200);
    expect(res.body.data.school.banner).toEqual({
      mode: 'image',
      gradient: 'ocean',
      imageUrl: '/api/public/school-asset/banner?slug=sch_a',
    });
  });

  test.each([
    ['unknown slug', null],
    ['explicitly off', { ...baseSchoolDoc, admissionConfig: { publicProfile: { enabled: false, about: 'x' } } }],
    ['array-shaped config containing false', { ...baseSchoolDoc, admissionConfig: { publicProfile: [{ enabled: false }] } }],
    ['inactive school', { ...baseSchoolDoc, isActive: false }],
    ['suspended school', { ...baseSchoolDoc, status: 'pending' }],
    ['demo tenant', { ...baseSchoolDoc, isDemo: true }],
    ['expired demo tenant', { ...baseSchoolDoc, isDemo: true, demoExpired: true, expiresAt: '2020-01-01T00:00:00.000Z' }],
  ])('%s gets the same generic 404', async (_label, doc) => {
    mockState.schoolDoc = doc;
    const res = await supertest(app()).get('/api/public/schools/greenwood');
    expect(res.status).toBe(404);
    expect(res.body.error).toMatchObject({ code: 'NOT_FOUND', message: 'School page not available.' });
    expect(res.body.data).toBeUndefined();
    // Only successful public payloads are cacheable.
    expect(res.headers['cache-control']).toBeUndefined();
  });

  test('the shared demo template is never served, even with a profile config', async () => {
    mockState.schoolDoc = {
      ...baseSchoolDoc,
      slug: 'demo',
      isDemo: false,
      admissionConfig: { publicProfile: { enabled: true, about: 'template' } },
    };
    const res = await supertest(app()).get('/api/public/schools/demo');
    expect(res.status).toBe(404);
    expect(res.body.error).toMatchObject({ code: 'NOT_FOUND', message: 'School page not available.' });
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

/* ── Per-school careers index ───────────────────────────────── */

const CAREERS_BRANDING = {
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
  schoolType: 'private',
  banner: {
    mode: 'image',
    gradient: 'forest',
    imageUrl: 'https://cdn.example/banner.jpg',
  },
};

function vacancyFixture(overrides = {}) {
  return {
    id: 'vac_1',
    schoolId: 'sch_a',
    publicToken: 'a'.repeat(24),
    title: 'Mathematics Teacher',
    departmentId: 'dept_1',
    staffType: 'teacher',
    contractType: 'full_time',
    location: 'Nairobi',
    positions: 2,
    closingDate: '2999-12-31',
    createdAt: '2026-01-10T08:00:00.000Z',
    status: 'open',
    // Private fields on the fixture on purpose: none may reach the response.
    description: 'PRIVATE DESCRIPTION',
    responsibilities: 'PRIVATE DUTIES',
    requirements: [{ id: 'req_1', label: 'PRIVATE REQUIREMENT', mandatory: true }],
    applicationsCount: 17,
    applicantCount: 9,
    applications: ['app-1'],
    ...overrides,
  };
}

describe('GET /api/public/schools/:slug/careers', () => {
  test('returns open non-expired public-safe job cards, newest first, plus branding and flags', async () => {
    mockState.schoolDoc = baseSchoolDoc;
    mockState.vacancies = [
      vacancyFixture({
        id: 'vac_old', publicToken: 'a'.repeat(24), title: 'Older Role',
        departmentId: 'dept_1', closingDate: '2999-12-01', createdAt: '2026-01-01T00:00:00.000Z',
      }),
      vacancyFixture({
        id: 'vac_new', publicToken: 'b'.repeat(24), title: 'Newer Role',
        departmentId: 'dept_2', contractType: 'part_time', location: null, positions: 1,
        closingDate: null, createdAt: '2026-02-01T00:00:00.000Z',
      }),
      vacancyFixture({ id: 'vac_closed', publicToken: 'c'.repeat(24), title: 'Closed Role', status: 'closed', createdAt: '2026-03-01T00:00:00.000Z' }),
      vacancyFixture({ id: 'vac_past', publicToken: 'd'.repeat(24), title: 'Past Role', closingDate: '2000-01-01', createdAt: '2026-03-01T00:00:00.000Z' }),
      vacancyFixture({ id: 'vac_other_school', schoolId: 'sch_other', publicToken: 'e'.repeat(24), title: 'Other School Role', createdAt: '2026-03-01T00:00:00.000Z' }),
      vacancyFixture({ id: 'vac_no_title', publicToken: 'f'.repeat(24), title: '   ', createdAt: '2026-03-01T00:00:00.000Z' }),
      vacancyFixture({ id: 'vac_no_token', publicToken: '', title: 'No token', createdAt: '2026-03-01T00:00:00.000Z' }),
    ];
    mockState.departments = [
      { id: 'dept_1', schoolId: 'sch_a', name: 'Mathematics' },
      { id: 'dept_2', schoolId: 'sch_a', name: 'Science' },
    ];

    const res = await supertest(app()).get('/api/public/schools/greenwood/careers');

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({
      school: CAREERS_BRANDING,
      enquiryEnabled: true,
      careersEnabled: true,
      jobs: [
        {
          token: 'b'.repeat(24), title: 'Newer Role', departmentName: 'Science',
          staffType: 'teacher', contractType: 'part_time', location: null,
          positions: 1, closingDate: null,
        },
        {
          token: 'a'.repeat(24), title: 'Older Role', departmentName: 'Mathematics',
          staffType: 'teacher', contractType: 'full_time', location: 'Nairobi',
          positions: 2, closingDate: '2999-12-01',
        },
      ],
    });

    // Tenant-scoped open-vacancy query and department lookup, explicit select.
    expect(mockState.captured.findOneFilter).toEqual({ slug: 'greenwood' });
    expect(mockState.captured.vacancyCtx).toEqual({ schoolId: 'sch_a' });
    expect(mockState.captured.vacancyFilter).toEqual({ status: 'open' });
    expect(mockState.captured.vacancySort).toEqual({ createdAt: -1 });
    expect(mockState.captured.vacancyLimit).toBe(200);
    expect(mockState.captured.vacancySelect)
      .toBe('id publicToken title departmentId staffType contractType location positions closingDate createdAt');
    expect(mockState.captured.deptCtx).toEqual({ schoolId: 'sch_a' });
    expect(mockState.captured.deptFilter).toEqual({ id: { $in: ['dept_1', 'dept_2'] } });
    expect(mockState.captured.deptSelect).toBe('id name');

    // Never any private fields, ids, applicants or counts in the response.
    const serialized = JSON.stringify(res.body);
    for (const hidden of [
      'vac_', 'PRIVATE', 'applicationsCount', 'applicantCount', 'applications',
      'admissionConfig', 'hmacSecret', 'adminEmail', 'isActive', '"status"',
      'sch_a', 'requirements', 'createdAt',
    ]) {
      expect(serialized).not.toContain(hidden);
    }
    // No caching on this route: vacancy changes show up immediately.
    expect(res.headers['cache-control']).toBeUndefined();
  });

  test('keeps the closing date inclusive on its last day in the school timezone', async () => {
    const today = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Africa/Nairobi', year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(new Date());
    mockState.schoolDoc = baseSchoolDoc;
    mockState.vacancies = [vacancyFixture({ closingDate: today })];
    const res = await supertest(app()).get('/api/public/schools/greenwood/careers');
    expect(res.status).toBe(200);
    expect(res.body.data.jobs).toHaveLength(1);
  });

  test('caps the index at 50 open roles', async () => {
    mockState.schoolDoc = baseSchoolDoc;
    mockState.vacancies = Array.from({ length: 55 }, (_, i) => vacancyFixture({
      id: `vac_${i}`,
      publicToken: i.toString(16).padStart(24, '0'),
      title: `Role ${i}`,
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
    }));
    const res = await supertest(app()).get('/api/public/schools/greenwood/careers');
    expect(res.status).toBe(200);
    expect(res.body.data.jobs).toHaveLength(50);
  });

  test.each([
    ['unknown slug', null],
    ['explicitly off', { ...baseSchoolDoc, admissionConfig: { publicProfile: { enabled: false, about: 'x' } } }],
    ['array-shaped config containing false', { ...baseSchoolDoc, admissionConfig: { publicProfile: [{ enabled: false }] } }],
    ['inactive school', { ...baseSchoolDoc, isActive: false }],
    ['suspended school', { ...baseSchoolDoc, status: 'pending' }],
    ['demo tenant', { ...baseSchoolDoc, isDemo: true }],
    ['expired demo tenant', { ...baseSchoolDoc, isDemo: true, demoExpired: true, expiresAt: '2020-01-01T00:00:00.000Z' }],
    ['shared demo template', { ...baseSchoolDoc, slug: 'demo', isDemo: false }],
  ])('%s gets the same generic 404', async (_label, doc) => {
    mockState.schoolDoc = doc;
    mockState.vacancies = [vacancyFixture()];
    const res = await supertest(app()).get('/api/public/schools/greenwood/careers');
    expect(res.status).toBe(404);
    expect(res.body.error).toMatchObject({ code: 'NOT_FOUND', message: 'School page not available.' });
    expect(res.body.data).toBeUndefined();
    expect(res.headers['cache-control']).toBeUndefined();
    expect(mockState.captured.vacancyFilter).toBeUndefined();
  });

  test('an invalid slug 404s without touching the database', async () => {
    const res = await supertest(app()).get('/api/public/schools/bad_slug!/careers');
    expect(res.status).toBe(404);
    expect(res.body.error.message).toBe('School page not available.');
    expect(mockState.captured.findOneFilter).toBeUndefined();
  });

  test('HR module disabled returns empty jobs with careersEnabled false, keeping branding and enquiry flag', async () => {
    mockState.schoolDoc = baseSchoolDoc;
    mockState.vacancies = [vacancyFixture()];
    gate.isModuleEnabled.mockImplementation((_id, mod) => Promise.resolve(mod !== 'hr'));

    const res = await supertest(app()).get('/api/public/schools/greenwood/careers');

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({
      school: CAREERS_BRANDING,
      jobs: [],
      enquiryEnabled: true,
      careersEnabled: false,
    });
    expect(mockState.captured.vacancyFilter).toBeUndefined();
  });

  test('enquiryEnabled is false when the enquiry form is off or admissions is disabled', async () => {
    mockState.schoolDoc = {
      ...baseSchoolDoc,
      admissionConfig: { ...baseSchoolDoc.admissionConfig, publicEnquiry: { enabled: false } },
    };
    const off = await supertest(app()).get('/api/public/schools/greenwood/careers');
    expect(off.status).toBe(200);
    expect(off.body.data.enquiryEnabled).toBe(false);
    expect(off.body.data.careersEnabled).toBe(true);

    mockState.schoolDoc = baseSchoolDoc;
    gate.isModuleEnabled.mockImplementation((_id, mod) => Promise.resolve(mod !== 'admissions'));
    const noModule = await supertest(app()).get('/api/public/schools/greenwood/careers');
    expect(noModule.status).toBe(200);
    expect(noModule.body.data.enquiryEnabled).toBe(false);
    expect(noModule.body.data.careersEnabled).toBe(true);
  });

  test('a failing vacancy or department lookup degrades gracefully', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      mockState.schoolDoc = baseSchoolDoc;
      mockState.vacanciesError = new Error('vacancies down');
      const noJobs = await supertest(app()).get('/api/public/schools/greenwood/careers');
      expect(noJobs.status).toBe(200);
      expect(noJobs.body.data.jobs).toEqual([]);
      expect(noJobs.body.data.careersEnabled).toBe(true);

      mockState.vacanciesError = null;
      mockState.vacancies = [vacancyFixture()];
      mockState.departmentsError = new Error('departments down');
      const noDept = await supertest(app()).get('/api/public/schools/greenwood/careers');
      expect(noDept.status).toBe(200);
      expect(noDept.body.data.jobs).toHaveLength(1);
      expect(noDept.body.data.jobs[0].departmentName).toBeNull();
    } finally {
      errorSpy.mockRestore();
    }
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
