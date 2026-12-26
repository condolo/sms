/* ============================================================
   Public Routes — no authentication required
   Used by the frontend to fetch school branding before login,
   so the login page can display the school's logo, name, and
   colors without the user having logged in yet.
   ============================================================ */
const express   = require('express');
const rateLimit = require('express-rate-limit');
const { z }     = require('zod');
const assetCache = require('../utils/school-asset-cache');
const publicSchoolCache = require('../utils/public-school-cache');
const { _model } = require('../utils/model');
const { tenantModel } = require('../utils/tenant-model');
const { sendContactEnquiry, sendContactConfirmation } = require('../utils/email');
const { ok, E, strParam } = require('../utils/response');
const { resolvePublicEnquiryConfig, resolvePublicProfileConfig, resolvePublicProfileBanner } = require('../utils/admission-requirements');
const { isDemoSchoolDoc, notDemoSchoolFilter } = require('../utils/demo');
const { isModuleEnabled } = require('../middleware/module-gate');

const router = express.Router();

/* GET /api/public/school-info
   Query:  ?slug=greenwood
   Header: X-School-Slug: greenwood  (fallback)
   Host:   greenwood.msingi.io       (auto-detected from subdomain)

   Returns the public-safe school profile used to brand the
   school's own login page. Never returns sensitive data.
*/
// Shared by /school-info and /resolve-portal's school branch — the two
// response shapes must stay byte-identical, so both build off one mapper
// rather than risking silent drift between two hand-maintained field lists.
// Field lists for every unauthenticated, no-projection-by-default lookup
// below. Found live (2026-09-28): once a school or organization actually
// has a real logo/login-background image uploaded, `logoBase64`/
// `loginBgBase64` on that document can run 1-2MB+ — and every one of
// these routes is hit on EVERY visitor's page load, unauthenticated, with
// no caching. An unprojected `.findOne().lean()` was pulling that entire
// blob into memory on every single request just to read a handful of
// short string fields, none of which are the base64 data itself (that's
// only ever needed by school-asset/org-asset below). Confirmed as the
// likely cause of intermittent request failures that started right after
// TIS Group's shared portal got a real (1.3MB) login background image.
const SCHOOL_INFO_FIELDS =
  'slug name shortName logoUrl faviconUrl primaryColor accentColor themePreset tagline website loginBgUrl isActive status city country address phone type';
const ORG_PORTAL_FIELDS = 'id slug name logoUrl primaryColor tagline loginBgUrl multiSchoolEnabled';

function _mapPublicSchoolInfo(school) {
  return {
    slug:         school.slug,
    name:         school.name          || 'School Portal',
    shortName:    school.shortName     || school.name || 'School',
    logoUrl:      school.logoUrl       || null,
    faviconUrl:   school.faviconUrl    || null,
    primaryColor: school.primaryColor  || '#4f46e5',
    accentColor:  school.accentColor   || '#7c3aed',
    themePreset:  school.themePreset   || null,
    tagline:      school.tagline       || null,
    website:      school.website       || null,
    loginBgUrl:   school.loginBgUrl    || null,
    isActive:     school.isActive !== false,
    status:       school.status        || 'active',
    // Disambiguators for same-name schools. Public directory facts only:
    // city/country/address/phone/type as the office entered them.
    city:         school.city          || null,
    country:      school.country       || null,
    address:      school.address       || null,
    phone:        school.phone         || null,
    schoolType:   school.type          || null,
  };
}

function _resolveSlugFromRequest(req) {
  let slug = req.query.slug || req.headers['x-school-slug'];
  if (!slug) {
    const host  = req.hostname || '';
    const parts = host.split('.');
    if (parts.length >= 3 && parts[0] !== 'www' && parts[0] !== 'app') {
      slug = parts[0];
    }
  }
  return slug ? slug.toLowerCase() : null;
}

/* GET /api/public/resolve-school?address=...
   One forgiving lookup for the phone's "School address" field. Accepts:
     - a bare slug/code            demo
     - a Msingi subdomain          demo.msingi.io
     - a full custom-domain URL    https://portal.greenwood.ac.ke/login
   Returns the school's slug so the login call can use the same
   X-School-Slug contract everywhere. An organisation portal is not a
   school; it is reported as such rather than silently resolving to one
   of its schools. */
router.get('/resolve-school', async (req, res) => {
  try {
    const raw = String(req.query.address || req.query.slug || '').trim().toLowerCase();
    if (!raw) return res.status(400).json({ error: 'address required' });

    const host = raw.replace(/^https?:\/\//, '').split('/')[0].replace(/:\d+$/, '');
    const slug = host.endsWith('.msingi.io')
      ? host.slice(0, -'.msingi.io'.length).split('.')[0]
      : (!host.includes('.') ? host : null);

    const School = _model('schools');
    let school = null;
    if (slug) school = await School.findOne({ slug }).select(SCHOOL_INFO_FIELDS).lean();
    if (!school && host.includes('.')) {
      school = await School.findOne({ customDomain: host }).select(SCHOOL_INFO_FIELDS).lean();
    }
    if (school) return res.json({ type: 'school', ..._mapPublicSchoolInfo(school) });

    const Org = _model('organizations');
    const org = await Org.findOne({ slug: slug || host })
      .select('slug name multiSchoolEnabled').lean();
    if (org?.multiSchoolEnabled) {
      return res.json({ type: 'organization', orgSlug: org.slug, name: org.name });
    }

    return res.status(404).json({ error: `School '${raw}' not found` });
  } catch (err) {
    console.error('[public/resolve-school]', err.message);
    res.status(500).json({ error: 'Server error' });
  }
});

router.get('/school-info', async (req, res) => {
  try {
    const slug = _resolveSlugFromRequest(req);
    if (!slug) {
      return res.status(400).json({ error: 'slug required' });
    }

    const School = _model('schools');
    const school = await School.findOne({ slug }).select(SCHOOL_INFO_FIELDS).lean();

    if (!school) {
      return res.status(404).json({ error: `School '${slug}' not found` });
    }

    res.json(_mapPublicSchoolInfo(school));
  } catch (err) {
    console.error('[public/school-info]', err.message);
    res.status(500).json({ error: 'Server error' });
  }
});

/* GET /api/public/resolve-portal
   Query:  ?slug=greenwood | ?slug=green-valley
   Header: X-School-Slug: greenwood  (fallback)
   Host:   greenwood.msingi.io       (auto-detected from subdomain)

   Tells the client, before rendering any login form, whether a slug
   belongs to a single school (today's normal case — same response shape
   as /school-info, plus type:'school') or a multi-school organization
   that has opted into a shared login portal (type:'organization',
   org-shared-slug login, org-shared-slug login flow — auth.js's
   POST /auth/org-login). Checks schools FIRST: a 1:1-genesis org's slug
   is indistinguishable from its one school's slug and must still resolve
   as that school, not a one-entry organization picker.

   Deliberately returns the SAME 404 shape whether nothing matches at all
   OR a real organization exists at that slug but hasn't opted in
   (multiSchoolEnabled false, or fewer than 2 schools)
   — response-shape differences must never leak organization existence to
   an unauthenticated caller guessing a slug. */
router.get('/resolve-portal', async (req, res) => {
  try {
    const slug = _resolveSlugFromRequest(req);
    if (!slug) {
      return res.status(400).json({ error: 'slug required' });
    }

    const School = _model('schools');
    const school = await School.findOne({ slug }).select(SCHOOL_INFO_FIELDS).lean();
    if (school) {
      return res.json({ type: 'school', ..._mapPublicSchoolInfo(school) });
    }

    const Org = _model('organizations');
    const org = await Org.findOne({ slug }).select(ORG_PORTAL_FIELDS).lean();
    if (org?.multiSchoolEnabled) {
      const schoolCount = await School.countDocuments({ organizationId: org.id });
      if (schoolCount >= 2) {
        return res.json({
          type:         'organization',
          slug:         org.slug,
          name:         org.name       || 'Organization Portal',
          logoUrl:      org.logoUrl    || null,
          primaryColor: org.primaryColor || null,
          tagline:      org.tagline    || null,
          // Login.jsx reads branding.loginBgUrl identically for a school
          // or an organization portal — this was the one field missing
          // here, so an org's login background (once set via
          // PUT /api/platform/organizations/:id/login-bg) never actually
          // rendered even though the frontend was already ready for it.
          loginBgUrl:   org.loginBgUrl || null,
        });
      }
    }

    return res.status(404).json({ error: `Portal '${slug}' not found` });
  } catch (err) {
    console.error('[public/resolve-portal]', err.message);
    res.status(500).json({ error: 'Server error' });
  }
});

/* GET /api/public/schools/search
   Query: ?q=greenwood
   Returns up to 10 matching schools GROUPED BY ORGANIZATION — every
   school belongs to exactly one organization (a 1:1-genesis org for the
   common single-school case, or a real multi-school org), so search
   results resolve to organizations universally, not as a special case
   for multi-school customers. Matches name/slug/org-name/org-slug, same
   query logic as before this restructure — only the response shaping
   changed. Only active schools are returned; only public-safe fields
   exposed.

   Each entry in `results` is one of:
     {type:'organization', slug, name, logoUrl, primaryColor}
       — org has multiSchoolEnabled:true and 2+ schools total (not just
       matching ones). Clicking this goes straight to the shared portal
       (resolve-portal already resolves this slug to type:'organization').
     {type:'organization-group', orgName, orgSlug, schools:[...]}
       — org has 2+ schools total but multiSchoolEnabled is still off, so
       org.slug isn't portal-navigable yet (resolve-portal would 404 it).
       Grouped visually so two campuses of the same org never look like
       two confusingly-similar, unrelated results, but expands to
       individual schools on click rather than promising a live portal.
     {type:'school', slug, name, shortName, logoUrl, primaryColor}
       — no grouping needed: a 1:1-genesis org (unchanged from before
       this restructure) or a school with no organizationId at all.
*/
router.get('/schools/search', async (req, res) => {
  try {
    const q = (req.query.q || '').trim();
    if (!q || q.length < 2) return res.json({ results: [] });

    const School  = _model('schools');
    const Org     = _model('organizations');
    const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regex   = new RegExp(escaped, 'i');

    // Organizations matching the query — their schools should surface too,
    // even if an individual school's own name/slug doesn't match at all.
    const matchingOrgs = await Org.find({ $or: [{ name: regex }, { slug: regex }] })
      .select('id')
      .limit(20)
      .lean();
    const matchingOrgIds = matchingOrgs.map(o => o.id);

    const schools = await School.find({
      isActive: { $ne: false },
      $or: [
        { name: regex }, { shortName: regex }, { slug: regex },
        ...(matchingOrgIds.length ? [{ organizationId: { $in: matchingOrgIds } }] : []),
      ],
    })
      .select('slug name shortName logoUrl primaryColor accentColor organizationId city country address phone type')
      .limit(10)
      .lean();

    // Classify every organizationId among the matched schools: fetch full
    // org docs (not just the name-only matchingOrgs list, which may not
    // even cover every org a matched school belongs to) plus each org's
    // TRUE total school count — the real roster, not just how many of its
    // schools happened to match this search — since that total is what
    // decides whether it's a 1:1-genesis org (no grouping needed) or a
    // real multi-school org (grouped, portal-ready or not).
    const orgIds = [...new Set(schools.map(s => s.organizationId).filter(Boolean))];
    const orgDocs = orgIds.length
      ? await Org.find({ id: { $in: orgIds } }).select('id name slug logoUrl primaryColor multiSchoolEnabled').lean()
      : [];
    const orgMap = Object.fromEntries(orgDocs.map(o => [o.id, o]));
    const schoolCounts = orgIds.length
      ? Object.fromEntries(await Promise.all(orgIds.map(async id => [id, await School.countDocuments({ organizationId: id })])))
      : {};

    const results = [];
    const seenOrgIds = new Set();
    const schoolsByOrg = {};
    for (const s of schools) {
      const key = s.organizationId || '';
      (schoolsByOrg[key] = schoolsByOrg[key] || []).push(s);
    }

    function mapSchool(s) {
      return {
        type:      'school',
        slug:      s.slug,
        name:      s.name      || 'School Portal',
        shortName: s.shortName || s.name || 'School',
        logoUrl:   s.logoUrl   || null,
        primaryColor: s.primaryColor || '#4f46e5',
        city:      s.city    || null,
        country:   s.country || null,
        address:   s.address || null,
        phone:     s.phone   || null,
        schoolType: s.type   || null,
      };
    }

    for (const s of schools) {
      const org = s.organizationId ? orgMap[s.organizationId] : null;
      const totalSchools = org ? (schoolCounts[org.id] || 0) : 0;

      if (!org || totalSchools < 2) {
        // No org, or a 1:1-genesis org — plain school result, unchanged.
        results.push(mapSchool(s));
        continue;
      }

      if (seenOrgIds.has(org.id)) continue; // already emitted this org's grouped entry
      seenOrgIds.add(org.id);

      if (org.multiSchoolEnabled) {
        results.push({
          type:         'organization',
          slug:         org.slug,
          name:         org.name || 'Organization Portal',
          logoUrl:      org.logoUrl || null,
          primaryColor: org.primaryColor || null,
        });
      } else {
        results.push({
          type:    'organization-group',
          orgName: org.name || 'Organization',
          orgSlug: org.slug,
          schools: schoolsByOrg[org.id].map(mapSchool),
        });
      }
    }

    res.json({ results: results.slice(0, 10) });
  } catch (err) {
    console.error('[public/schools/search]', err.message);
    res.status(500).json({ error: 'Server error' });
  }
});

/* ──────────────────────────────────────────────────────────────
   Public schools directory + per-school landing page (2026-12)

   Both routes are ON BY DEFAULT for active schools: a school is
   listed and has a page unless it explicitly opts out with
   admissionConfig.publicProfile.enabled === false. Demo tenants and
   the shared demo template are never public (notDemoSchoolFilter /
   isDemoSchoolDoc in utils/demo.js). Unknown, inactive, suspended,
   opted-out and demo slugs all get the SAME generic 404, so the
   listing status of any school cannot be enumerated by guessing slugs.

   ORDER MATTERS: these are registered after /schools/search above,
   so the login-page school finder keeps winning over /schools/:slug.
   ────────────────────────────────────────────────────────────── */

// Card shape ONLY for the directory index. Explicitly mapped, never
// spread: the school doc also holds admissionConfig, admin emails,
// settings, addresses and internal ids, none of which belong on a
// public listing. `id` is selected only to scope the tenant class
// lookup and is never returned.
const PUBLIC_DIRECTORY_FIELDS = 'id slug name shortName logoUrl faviconUrl primaryColor accentColor tagline city country type curriculum';

// Everything the landing page renders, plus the non-public fields
// (_school checks admissionConfig/isActive/status; enquiry needs id).
const PUBLIC_PROFILE_FIELDS =
  'id slug name shortName logoUrl faviconUrl primaryColor accentColor tagline city country address phone website type curriculum admissionConfig isActive status isDemo bannerUrl';

// Same active-status semantics as the public enquiry form's _school():
// no status at all means active; anything but 'active' is not listed.
const PUBLIC_ACTIVE_STATUS = [
  { status: 'active' },
  { status: { $exists: false } },
  { status: null },
  { status: '' },
];

// An unbounded ?page= (e.g. 1e21) is echoed back and produces a nonsense
// skip. Real directories are nowhere near this; clamp well above any of them.
const MAX_DIRECTORY_PAGE = 100000;

// Anonymous, read-only payloads: the SERVER keeps them for 60s, but
// browsers/CDNs must revalidate every time (ETag → cheap 304). A positive
// max-age or stale-while-revalidate here would let a client keep serving a
// school that was just deactivated or opted out, long after the origin
// cache was invalidated. Only set on SUCCESSFUL directory/profile responses.
const PUBLIC_CACHE_CONTROL = 'public, max-age=0, must-revalidate';

// Namespaced keys: a query string, page, limit or school can never collide
// with another entry (or with the classes:<schoolId> family).
function _cacheKeyDirectory(q, page, limit) {
  return `directory:${limit}:${page}:${q}`;
}
function _cacheKeyProfile(slug) {
  return `profile:${slug}`;
}
function _cacheKeyClasses(schoolId) {
  return `classes:${schoolId}`;
}

function _setPublicCacheHeaders(res) {
  res.set('Cache-Control', PUBLIC_CACHE_CONTROL);
}

function _escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function _intParam(value, fallback) {
  const n = parseInt(strParam(value), 10);
  return Number.isFinite(n) ? n : fallback;
}

// Curriculum codes stored on the school doc (e.g. ['cbc', '8-4-4']) are
// free-form, so treat them as untrusted display text: strings only,
// trimmed, empties dropped, capped so a bad doc cannot flood a card.
function _sanitizeCurriculum(value) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const out = [];
  for (const entry of value) {
    if (typeof entry !== 'string') continue;
    const code = entry.trim();
    const key = code.toLowerCase();
    if (!code || seen.has(key)) continue;
    seen.add(key);
    out.push(code);
    if (out.length >= 6) break;
  }
  return out;
}

// Active classes for one school, tenant-scoped and cached for 60s: the
// directory's bounded per-school lookups and that school's own landing page
// share the same classes:<schoolId> entry. Returns [{ id, name }].
// A FAILED query is never cached; it just degrades to "no classes" so a
// classes outage can't take the listing or the school page down.
async function _classRowsForSchool(schoolId) {
  if (!schoolId) return [];
  const key = _cacheKeyClasses(schoolId);
  const cached = publicSchoolCache.get(key);
  if (cached) return cached;

  const rows = await tenantModel('classes', { schoolId })
    .find({ status: { $ne: 'inactive' } })
    .sort({ order: 1, name: 1 })
    .select('id name')
    .limit(50)
    .lean()
    .catch(() => null);
  if (!rows) return [];

  const classes = (rows || [])
    .filter(c => c && typeof c.name === 'string' && c.name.trim())
    .map(c => ({ id: c.id, name: c.name.trim() }));
  publicSchoolCache.set(key, classes);
  return classes;
}

async function _classNamesForSchool(schoolId) {
  return (await _classRowsForSchool(schoolId)).map((c) => c.name);
}

function _mapDirectoryCard(s, classNames = []) {
  return {
    slug:         s.slug,
    name:         s.name         || 'School',
    shortName:    s.shortName    || s.name || 'School',
    logoUrl:      s.logoUrl      || null,
    // The uploaded favicon is often the only square brand image a school
    // has; the directory falls back to it when there is no logo.
    faviconUrl:   s.faviconUrl   || null,
    primaryColor: s.primaryColor || '#4f46e5',
    accentColor:  s.accentColor  || '#7c3aed',
    tagline:      s.tagline      || null,
    city:         s.city         || null,
    country:      s.country      || null,
    schoolType:   s.type         || null,
    curriculum:   _sanitizeCurriculum(s.curriculum),
    classes:      classNames,
    classCount:   classNames.length,
  };
}

/* GET /api/public/schools
   Query: ?q=&page=1&limit=12
   The public directory: every active/listed school that has not opted
   out of a public profile. Search matches name/shortName/tagline/city/
   country, case-insensitively; the query is regex-escaped so a visitor
   can neither inject a pattern nor force a catastrophic one. */
router.get('/schools', async (req, res) => {
  try {
    const q     = (strParam(req.query.q) || '').trim().slice(0, 80);
    const page  = Math.min(MAX_DIRECTORY_PAGE, Math.max(1, _intParam(req.query.page, 1)));
    const limit = Math.min(48, Math.max(1, _intParam(req.query.limit, 12)));

    // Full response payload per (q, page, limit): a hit skips Mongo and
    // every per-school class lookup. Only successful payloads are stored.
    const cacheKey = _cacheKeyDirectory(q, page, limit);
    const cached = publicSchoolCache.get(cacheKey);
    if (cached) {
      _setPublicCacheHeaders(res);
      return ok(res, cached);
    }

    // Kept exactly in sync with the landing page's resolver: not opted
    // out, not a demo, not deactivated, and status active-or-absent. The
    // search clause goes in $and so it can never clobber the status $or.
    //
    // $ne: false (not `true`) is what makes the directory default-on:
    // a school with no publicProfile config matches, an explicit
    // `enabled: false` does not. It also excludes an ARRAY-shaped
    // publicProfile containing `{enabled:false}`, which the landing
    // page's resolver reads as disabled — so a listed card can never
    // 404 when opened.
    //
    // notDemoSchoolFilter() is the canonical negation of
    // isDemoSchoolDoc(): $nor [{isDemo:true}, {slug:'demo'}] excludes
    // demo tenants, expired demo tenants (they keep isDemo:true until
    // purge) and the shared template (slug 'demo', written with
    // isDemo:false). $nor (not $ne) so a real school with isDemo:false
    // and a document with no slug at all are not dragged in.
    const filter = {
      ...notDemoSchoolFilter(),
      'admissionConfig.publicProfile.enabled': { $ne: false },
      isActive: { $ne: false },
      $or: PUBLIC_ACTIVE_STATUS,
    };
    if (q) {
      const regex = new RegExp(_escapeRegex(q), 'i');
      filter.$and = [{
        $or: [
          { name: regex },
          { shortName: regex },
          { tagline: regex },
          { city: regex },
          { country: regex },
        ],
      }];
    }

    const School = _model('schools');
    const total  = await School.countDocuments(filter);
    const rows   = await School.find(filter)
      .sort({ name: 1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .select(PUBLIC_DIRECTORY_FIELDS)
      .lean();

    // One tenant-scoped class lookup per row, bounded by the page size
    // (max 48) and never allowed to fail the listing.
    const schools = await Promise.all((rows || []).map(async (s) => (
      _mapDirectoryCard(s, await _classNamesForSchool(s?.id))
    )));

    const payload = {
      schools,
      total,
      page,
      limit,
      pages: total ? Math.ceil(total / limit) : 0,
    };
    publicSchoolCache.set(cacheKey, payload);
    _setPublicCacheHeaders(res);
    return ok(res, payload);
  } catch (err) {
    console.error('[public/schools]', err.message);
    return E.serverError(res);
  }
});

/* ── Public school careers index ──────────────────────────────
   GET /api/public/schools/:slug/careers

   The school website's Careers section: same school eligibility and
   generic 404 as /schools/:slug, then open non-expired vacancies as
   public-safe cards. Module-gated like every other public HR surface:
   with HR switched off the page still loads (empty jobs,
   careersEnabled:false) so the school site never breaks. No cache
   here — vacancy changes show up immediately. ──────────────── */

// Fields needed for eligibility + branding + timezone. admissionConfig and
// isDemo are read for the gates and never returned (explicit mapper below).
const PUBLIC_CAREERS_SCHOOL_FIELDS =
  'id slug name shortName logoUrl faviconUrl primaryColor accentColor tagline city country address phone website type admissionConfig isActive status isDemo timezone bannerUrl';

// Public-safe vacancy card fields ONLY: never applicant counts, ids,
// requirements, descriptions or any other internal vacancy field.
const PUBLIC_CAREERS_VACANCY_FIELDS =
  'id publicToken title departmentId staffType contractType location positions closingDate createdAt';
const PUBLIC_CAREERS_MAX = 50;

/* Today's date in the school's own timezone, YYYY-MM-DD — identical rule
   to public-recruitment.js: a vacancy closes at the end of its closing
   date wherever the school is. */
function _todayInTz(tz) {
  const fmt = (zone) => new Intl.DateTimeFormat('en-CA', {
    timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date());
  try {
    return fmt(tz || 'Africa/Nairobi');
  } catch {
    return fmt('Africa/Nairobi');
  }
}

/* Public-safe hero banner payload. `imageUrl` is the school's uploaded
   banner asset when present; null lets the client fall back to the
   bundled default campus photo in image mode. */
function _mapPublicBanner(banner, imageUrl) {
  const safe = resolvePublicProfileBanner(banner);
  return {
    mode: safe.mode,
    gradient: safe.gradient,
    imageUrl: typeof imageUrl === 'string' && imageUrl.trim() ? imageUrl.trim() : null,
  };
}

function _mapCareersSchool(s, banner) {
  return {
    slug:         s.slug,
    name:         s.name         || 'School',
    shortName:    s.shortName    || s.name || 'School',
    logoUrl:      s.logoUrl      || null,
    faviconUrl:   s.faviconUrl   || null,
    primaryColor: s.primaryColor || '#4f46e5',
    accentColor:  s.accentColor  || '#7c3aed',
    tagline:      s.tagline      || null,
    city:         s.city         || null,
    country:      s.country      || null,
    address:      s.address      || null,
    phone:        s.phone        || null,
    website:      s.website      || null,
    schoolType:   s.type         || null,
    banner:       _mapPublicBanner(banner, s.bannerUrl),
  };
}

router.get('/schools/:slug/careers', async (req, res) => {
  try {
    const slug = String(req.params.slug || '').trim().toLowerCase();
    if (!/^[a-z0-9-]{1,80}$/.test(slug)) return E.notFound(res, 'School page not available.');

    const school = await _model('schools')
      .findOne({ slug })
      .select(PUBLIC_CAREERS_SCHOOL_FIELDS)
      .lean();

    const profile = resolvePublicProfileConfig(school?.admissionConfig);
    const listed = Boolean(school)
      && !isDemoSchoolDoc(school)
      && school.isActive !== false
      && (!school.status || school.status === 'active')
      && profile.enabled;
    if (!listed) return E.notFound(res, 'School page not available.');

    const enquiryEnabled = resolvePublicEnquiryConfig(school.admissionConfig).enabled
      && (await isModuleEnabled(school.id, 'admissions'));
    const careersEnabled = await isModuleEnabled(school.id, 'hr');
    const branding = _mapCareersSchool(school, profile.banner);

    if (!careersEnabled) {
      return ok(res, { school: branding, jobs: [], enquiryEnabled, careersEnabled: false });
    }

    // Tenant-scoped read. A lookup failure degrades to no jobs (never a 500
    // that takes the school's site down); only open vacancies are queried.
    let rows = [];
    try {
      // Tenant-scoped read. Bound the scan (newest 200 by createdAt; the
      // response itself caps at 50 and hides past closing dates below). A
      // lookup failure degrades to no jobs (never a 500 that takes the
      // school's site down); only open vacancies are queried.
      rows = await tenantModel('job_vacancies', { schoolId: school.id })
        .find({ status: 'open' })
        .sort({ createdAt: -1 })
        .limit(200)
        .select(PUBLIC_CAREERS_VACANCY_FIELDS)
        .lean();
    } catch (err) {
      console.error('[public/schools/:slug/careers] vacancies lookup failed:', err.message);
      rows = [];
    }

    const today = _todayInTz(school.timezone);
    const open = (Array.isArray(rows) ? rows : [])
      .filter((v) => v && typeof v === 'object'
        && (v.status === undefined || v.status === 'open')
        && typeof v.publicToken === 'string' && v.publicToken.trim()
        && typeof v.title === 'string' && v.title.trim()
        // closingDate is inclusive (closes at end of the day); a past one is hidden.
        && !(typeof v.closingDate === 'string' && v.closingDate && v.closingDate < today))
      .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))
      .slice(0, PUBLIC_CAREERS_MAX);

    // Department names resolved in one tenant-scoped lookup; a failure just
    // leaves departmentName null rather than hiding the vacancy.
    const deptIds = [...new Set(open.map((v) => v.departmentId).filter((id) => typeof id === 'string' && id))].sort();
    const deptNames = new Map();
    if (deptIds.length) {
      try {
        const depts = await tenantModel('departments', { schoolId: school.id })
          .find({ id: { $in: deptIds } })
          .select('id name')
          .lean();
        for (const d of (Array.isArray(depts) ? depts : [])) {
          if (d && typeof d.id === 'string' && typeof d.name === 'string' && d.name.trim()) {
            deptNames.set(d.id, d.name.trim());
          }
        }
      } catch (err) {
        console.error('[public/schools/:slug/careers] departments lookup failed:', err.message);
      }
    }

    const jobs = open.map((v) => {
      const n = Number(v.positions);
      return {
        token:          v.publicToken.trim(),
        title:          v.title.trim(),
        departmentName: (typeof v.departmentId === 'string' && deptNames.get(v.departmentId)) || null,
        staffType:      typeof v.staffType === 'string' && v.staffType ? v.staffType : null,
        contractType:   typeof v.contractType === 'string' && v.contractType ? v.contractType : null,
        location:       typeof v.location === 'string' && v.location ? v.location : null,
        positions:      Number.isFinite(n) && n >= 1 ? Math.floor(n) : 1,
        closingDate:    typeof v.closingDate === 'string' && v.closingDate ? v.closingDate : null,
      };
    });

    return ok(res, { school: branding, jobs, enquiryEnabled, careersEnabled: true });
  } catch (err) {
    console.error('[public/schools/:slug/careers]', err.message);
    return E.serverError(res);
  }
});

/* GET /api/public/schools/:slug
   The school's public landing page: branding, about, contact details,
   class choices and whether the enquiry CTA can be shown. Same
   default-on (explicit opt-out) and active checks as the directory;
   everything else 404s identically. */
router.get('/schools/:slug', async (req, res) => {
  try {
    const slug = String(req.params.slug || '').trim().toLowerCase();
    if (!/^[a-z0-9-]{1,80}$/.test(slug)) return E.notFound(res, 'School page not available.');

    // Per-slug payload cache: a hit skips the school read, the module gate
    // and the class lookup. 404s are never stored.
    const cacheKey = _cacheKeyProfile(slug);
    const cached = publicSchoolCache.get(cacheKey);
    if (cached) {
      _setPublicCacheHeaders(res);
      return ok(res, cached);
    }

    const school = await _model('schools')
      .findOne({ slug })
      .select(PUBLIC_PROFILE_FIELDS)
      .lean();

    const profile = resolvePublicProfileConfig(school?.admissionConfig);
    const listed = Boolean(school)
      && !isDemoSchoolDoc(school)
      && school.isActive !== false
      && (!school.status || school.status === 'active')
      && profile.enabled;
    if (!listed) return E.notFound(res, 'School page not available.');

    // The CTA only leads to a form that actually opens: enquiry opt-in AND
    // the admissions module switched on (same pair public-enquiry checks).
    const enquiryEnabled = resolvePublicEnquiryConfig(school.admissionConfig).enabled
      && (await isModuleEnabled(school.id, 'admissions'));

    // Available classes are public information in their own right (the
    // school chose to publish this page), so they are returned even when
    // online enquiries are closed. Shared with the directory via
    // classes:<schoolId>; a lookup failure must not take the page down.
    const classes = await _classRowsForSchool(school.id);

    // Explicitly mapped. admissionConfig, academicYear, isActive/status,
    // emails and every internal id stay on the server.
    const payload = {
      school: {
        slug:         school.slug,
        name:         school.name         || 'School',
        shortName:    school.shortName    || school.name || 'School',
        logoUrl:      school.logoUrl      || null,
        faviconUrl:   school.faviconUrl   || null,
        primaryColor: school.primaryColor || '#4f46e5',
        accentColor:  school.accentColor  || '#7c3aed',
        tagline:      school.tagline      || null,
        about:        profile.about,
        city:         school.city         || null,
        country:      school.country      || null,
        address:      school.address      || null,
        phone:        school.phone        || null,
        website:      school.website      || null,
        schoolType:   school.type         || null,
        curriculum:   _sanitizeCurriculum(school.curriculum),
        banner:       _mapPublicBanner(profile.banner, school.bannerUrl),
      },
      classes,
      enquiryEnabled,
    };
    publicSchoolCache.set(cacheKey, payload);
    _setPublicCacheHeaders(res);
    return ok(res, payload);
  } catch (err) {
    console.error('[public/schools/:slug]', err.message);
    return E.serverError(res);
  }
});

/* GET /api/public/school-asset/logo?slug=...
   GET /api/public/school-asset/favicon?slug=...
   GET /api/public/school-asset/login-bg?slug=...
   GET /api/public/school-asset/banner?slug=...
   Serves the school logo, favicon, login background or public-page banner
   as a binary image — no auth needed so the login page, public school site
   and browser tab can display it before login.
*/
router.get('/school-asset/:type', async (req, res) => {
  try {
    const { type } = req.params;
    if (type !== 'logo' && type !== 'favicon' && type !== 'login-bg' && type !== 'banner') {
      return res.status(400).json({ error: 'type must be logo, favicon, login-bg, or banner' });
    }

    const slug = (req.query.slug || '').toLowerCase().trim();
    if (!slug) return res.status(400).json({ error: 'slug required' });

    const field = type === 'logo' ? 'logoBase64'
      : type === 'favicon' ? 'faviconBase64'
      : type === 'login-bg' ? 'loginBgBase64'
      : 'bannerBase64';
    const load = async () => {
      const School = _model('schools');
      const school = await School.findOne({ id: slug }).select(field).lean();
      const b64 = school?.[field];
      if (!b64) return null;
      const [header, data] = b64.split(',');
      const mimeMatch = header?.match(/data:(image\/[\w+]+);base64/);
      return {
        mime: mimeMatch?.[1] || 'image/png',
        buffer: Buffer.from(data, 'base64'),
      };
    };

    // Single-flight prevents a burst of cold requests from all reading and
    // decoding the same blob. If an upload invalidates mid-load, retry once
    // so the caller never receives an asset whose invalidation it lost.
    let loaded = await assetCache.getOrLoad(slug, type, load);
    if (!loaded) loaded = await assetCache.getOrLoad(slug, type, load);
    if (loaded?.miss || !loaded) return res.status(404).json({ error: `No ${type} set` });

    res.set('Cache-Control', 'public, max-age=3600');
    res.set('ETag', loaded.etag);
    if (req.headers['if-none-match'] === loaded.etag) return res.status(304).end();
    res.set('Content-Type', loaded.mime);
    res.send(loaded.buffer);
  } catch (err) {
    console.error('[public/school-asset]', err.message);
    res.status(500).json({ error: 'Server error' });
  }
});

/* GET /api/public/org-asset/logo?slug=...
   GET /api/public/org-asset/login-bg?slug=...
   Serves an ORGANIZATION's logo or shared-portal login background as a
   binary image — mirrors school-asset above exactly, just against the
   organizations collection instead of schools. No auth needed so the
   shared multi-school login portal can display it before anyone signs
   in. `slug` here is actually the org's own `id` (same query-param-name-
   vs-actual-field-used mismatch school-asset already has — kept
   consistent rather than "fixed" in only one of the two).
*/
router.get('/org-asset/:type', async (req, res) => {
  try {
    const { type } = req.params;
    if (type !== 'logo' && type !== 'login-bg') {
      return res.status(400).json({ error: 'type must be logo or login-bg' });
    }

    const slug = (req.query.slug || '').toLowerCase().trim();
    if (!slug) return res.status(400).json({ error: 'slug required' });

    const field = type === 'logo' ? 'logoBase64' : 'loginBgBase64';
    const Org   = _model('organizations');
    const org   = await Org.findOne({ id: slug }).select(field).lean();
    const b64   = org?.[field];

    if (!b64) return res.status(404).json({ error: `No ${type} set` });

    const [header, data] = b64.split(',');
    const mimeMatch = header?.match(/data:(image\/[\w+.-]+);base64/);
    const mime = mimeMatch?.[1] || 'image/png';

    res.set('Content-Type', mime);
    res.set('Cache-Control', 'public, max-age=3600');
    res.send(Buffer.from(data, 'base64'));
  } catch (err) {
    console.error('[public/org-asset]', err.message);
    res.status(500).json({ error: 'Server error' });
  }
});

/* GET /api/public/platform-asset/logo
   GET /api/public/platform-asset/favicon
   Serves the platform's own logo/favicon as a binary image — mirrors
   school-asset above exactly, minus the slug lookup (a single global
   platform_settings doc, not one per school). No auth needed so the
   public marketing site can display it before login. */
router.get('/platform-asset/:type', async (req, res) => {
  try {
    const { type } = req.params;
    if (type !== 'logo' && type !== 'favicon') {
      return res.status(400).json({ error: 'type must be logo or favicon' });
    }

    const Settings = _model('platform_settings');
    const settings = await Settings.findOne({ id: 'global' }).lean();
    const field    = type === 'logo' ? 'logoBase64' : 'faviconBase64';
    const b64      = settings?.[field];

    if (!b64) return res.status(404).json({ error: `No ${type} set` });

    const [header, data] = b64.split(',');
    const mimeMatch = header?.match(/data:(image\/[\w+.-]+);base64/);
    const mime = mimeMatch?.[1] || 'image/png';

    res.set('Content-Type', mime);
    res.set('Cache-Control', 'public, max-age=3600');
    res.send(Buffer.from(data, 'base64'));
  } catch (err) {
    console.error('[public/platform-asset]', err.message);
    res.status(500).json({ error: 'Server error' });
  }
});

/* POST /api/public/contact — marketing-site "Send enquiry" form.
   Sends straight to the platform's configured contact address (Platform
   Admin → Branding → contactEmail, same field the WhatsApp widget reads
   contactPhone from) instead of popping the visitor's own mailto: client.
   Also auto-replies to the visitor's own address, which is why email gets
   real format validation here rather than trusting the browser's <input
   type="email"> alone — a malformed address would otherwise bounce
   silently with the visitor never knowing. */
const ContactSchema = z.object({
  name:            z.string().trim().min(1).max(200),
  institution:     z.string().trim().min(1).max(200),
  role:            z.string().trim().max(100).optional().or(z.literal('')),
  email:           z.string().trim().email().max(300),
  phone:           z.string().trim().max(50).optional().or(z.literal('')),
  inquiry:         z.string().trim().max(200).optional().or(z.literal('')),
  message:         z.string().trim().max(3000).optional().or(z.literal('')),
  turnstileToken:  z.string().max(3000).optional().or(z.literal('')),
});

// Cloudflare Turnstile — same graceful-skip-when-unconfigured convention as
// email.js's SMTP_READY: a missing secret means local/dev never gets blocked
// by a captcha it has no key for, but production (where this must be set)
// refuses any submission that doesn't pass. Never throws — a Cloudflare
// outage or network hiccup fails the request, not the whole route crashing.
const TURNSTILE_SECRET = process.env.TURNSTILE_SECRET_KEY;
if (!TURNSTILE_SECRET) {
  console.warn('[public/contact] ⚠️  TURNSTILE_SECRET_KEY not set — contact-form captcha is DISABLED.');
}
async function _verifyTurnstile(token, remoteip) {
  if (!TURNSTILE_SECRET) return true; // not configured — skip (dev/test)
  if (!token) return false;
  try {
    const params = new URLSearchParams({ secret: TURNSTILE_SECRET, response: token });
    if (remoteip) params.set('remoteip', remoteip);
    const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params,
    });
    const json = await res.json();
    return json?.success === true;
  } catch (err) {
    console.error('[public/contact] Turnstile verify request failed:', err.message);
    return false;
  }
}

// Dedicated, tighter limiter — this route sends real email on every call,
// unlike the read-only branding lookups above that share this router's
// generous top-level apiLimiter (index.js). Keyed by IP; 5/15min comfortably
// covers one genuine visitor filling the form (incl. a retry) while bounding
// abuse of the outbound mail quota.
const contactLimiter = rateLimit({
  windowMs:        15 * 60 * 1000,
  max:             5,
  standardHeaders: true,
  legacyHeaders:   false,
  message:         { success: false, error: { code: 'RATE_LIMIT', message: 'Too many enquiries — please try again later, or reach us on WhatsApp.' } },
  skip:            () => process.env.NODE_ENV === 'test',
});

router.post('/contact', contactLimiter, async (req, res) => {
  try {
    const parsed = ContactSchema.safeParse(req.body);
    if (!parsed.success) {
      return E.validation(res, parsed.error.issues.map(i => ({ field: i.path.join('.'), message: i.message })));
    }
    const data = parsed.data;

    const captchaOk = await _verifyTurnstile(data.turnstileToken, req.ip);
    if (!captchaOk) return E.badRequest(res, 'Captcha verification failed — please try again.');

    const settings = await _model('platform_settings').findOne({}, { contactEmail: 1, contactPhone: 1 }).lean();
    const contactEmail = settings?.contactEmail || undefined; // sendContactEnquiry falls back to SUPPORT_EMAIL itself

    const sent = await sendContactEnquiry({ ...data, to: contactEmail });
    if (!sent) return E.serverError(res, 'Could not send your enquiry right now — please try WhatsApp instead.');

    // Best-effort — the visitor's own confirmation never blocks the success
    // response; the enquiry itself is already safely sent at this point.
    sendContactConfirmation({ name: data.name, email: data.email, institution: data.institution, contactPhone: settings?.contactPhone })
      .catch(err => console.error('[public/contact] confirmation email failed:', err.message));

    return ok(res, { received: true });
  } catch (err) {
    console.error('[public/contact]', err.message);
    return E.serverError(res);
  }
});

/* GET /api/public/ping — simple liveness check (no DB) */
router.get('/ping', (req, res) => res.json({ ok: true }));

module.exports = router;
