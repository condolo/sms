/* ============================================================
   Msingi — API Server
   Node.js + Express + MongoDB
   Serves both the API (/api/*) and the static frontend
   ============================================================ */
require('dotenv').config();
const express    = require('express');
const cors       = require('cors');
const path       = require('path');
const rateLimit  = require('express-rate-limit');
const { clientIp } = require('./utils/client-ip');
const { verify: verifyJwt } = require('./utils/jwt');
const monitoring = require('./utils/monitoring');
const telemetry  = require('./utils/telemetry');
const { connect }             = require('./config/db');
const { ensureIndexes }       = require('./utils/indexes');
const { backfillFinanceSubPermissions } = require('./utils/finance-permission-backfill');
const { backfillPaymentPaidAt } = require('./utils/payment-paid-at-backfill');
const { repairPermissions }   = require('./utils/repairPermissions');
const { provisionOrganizations } = require('./utils/provision-organizations');
const { provisionMemberships } = require('./utils/provision-memberships');
const { provisionIdentities } = require('./utils/provision-identities');
const { correlationIdMiddleware } = require('./utils/correlation-id');
const { seedDemo }            = require('./scripts/seed-demo');
const { closePool, warmPool }  = require('./services/passwordHash');
const buildInfo                = require('./utils/build-info');
const errorAlerts              = require('./utils/error-alerts');

/* Boot-only detection. Requiring this file (supertest, a route unit
   test, a CLI script) builds the whole middleware stack but must NOT
   bind a port, run start(), or install process-wide handlers: only
   `node server/index.js`, `node server.js` and `npm start` do that.
   Module-level requires still run — they wire the stack up — but
   anything global happens below behind this flag. */
const IS_MAIN = require.main === module
  /* The root `server.js` is the documented compatibility entry point and
     only requires this file. Treat it as a boot, not a module import, so
     `node server.js` still starts the server instead of silently exiting. */
  || (require.main && path.resolve(require.main.filename) === path.resolve(__dirname, '..', 'server.js'));

/* ── Monitoring: initialise BEFORE anything else ──────────────
   Registers uncaughtException + unhandledRejection handlers.
   Optionally activates Sentry (if SENTRY_DSN env var is set
   and @sentry/node is installed).                              */
if (IS_MAIN) monitoring.init();

/* Security Baseline Register, EXP-05 — the JWT_SECRET check itself now
   lives solely in ./utils/jwt (required above, at the top of this file's
   own imports), which fails closed (process.exit) the moment it's missing,
   in every environment. A duplicate warn-only check here was dead code:
   execution never reaches this point when JWT_SECRET is unset, since
   requiring ./utils/jwt already exits first — and its message described
   the old, now-removed "insecure default" fallback behaviour. */

/* ── Security: enforce platform admin credentials are configured ── */
{
  const missingVars = ['PLATFORM_ADMIN_USER', 'PLATFORM_ADMIN_PASS_HASH', 'PLATFORM_JWT_SECRET']
    .filter(v => !process.env[v]);
  if (missingVars.length > 0) {
    const msg = `[Security] Missing platform admin env vars: ${missingVars.join(', ')}. Platform admin login will be unavailable until these are set.`;
    if (process.env.NODE_ENV === 'production') {
      console.warn(`\n⚠️  ${msg}\n`);
      // Warn but do NOT exit — the app still works; only /platform login is affected
    } else {
      console.warn(`\n⚠️  ${msg}\n`);
    }
  }
}

const app  = express();
const PORT = process.env.PORT || 3005;
let server = null;
let shuttingDown = false;

/* ── Trust Render / Heroku / nginx reverse proxy ────────────────
   Without this, req.ip returns the proxy IP (10.x.x.x) instead
   of the real client IP.  Level 1 = trust exactly one hop.
   Required for M-Pesa IP allowlist and rate-limit IP accuracy.  */
app.set('trust proxy', 1);

/* ── Correlation ID (C5/MR-002) ──────────────────────────────────
   Assigns every request a correlation ID before anything else runs,
   so AuditService.log() can attach it to every audit entry a single
   request produces. See server/utils/correlation-id.js.            */
app.use(correlationIdMiddleware);

/* ── Build identity ─────────────────────────────────────────────
   Every API response carries the running commit so a rolling deploy can
   be verified from the outside without guessing from feature probes. */
app.use((_req, res, next) => {
  res.setHeader('X-Msingi-Commit', buildInfo.commit);
  res.setHeader('X-Msingi-Version', buildInfo.version);
  if (buildInfo.deployedAt) res.setHeader('X-Msingi-Deployed-At', buildInfo.deployedAt);
  next();
});

/* ── Block sensitive path access ────────────────────────────── */
app.use((req, res, next) => {
  const p = req.path;
  if (p.startsWith('/.git') || p.startsWith('/.env') || p.startsWith('/.htaccess')) {
    return res.status(404).end();
  }
  // Block direct HTTP access to backup files regardless of where BACKUP_DIR points.
  // Backups should only be accessed via the /api/backup route (authenticated + RBAC).
  if (p.startsWith('/backups')) {
    return res.status(403).end();
  }
  next();
});

/* ── Security headers (helmet) ──────────────────────────────── */
try {
  const helmet = require('helmet');
  app.use(helmet({
    crossOriginEmbedderPolicy: false,
    // 1 year + includeSubDomains + preload — helmet's own default (180 days,
    // no preload directive) is below the threshold hstspreload.org requires,
    // which is also why external scans flag HSTS as "not enforced" even
    // though the header was already present.
    hsts: {
      maxAge: 31536000,
      includeSubDomains: true,
      preload: true,
    },
    contentSecurityPolicy: {
      directives: {
        defaultSrc:     ["'self'"],
        // challenges.cloudflare.com: Cloudflare Turnstile (contact-form
        // captcha, public.js) — needs its script loaded, its own iframe
        // for the challenge widget, and an XHR channel back to itself.
        scriptSrc:      ["'self'", 'https://challenges.cloudflare.com'],
        styleSrc:       ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
        fontSrc:        ["'self'", 'https://fonts.gstatic.com'],
        imgSrc:         ["'self'", 'data:', 'blob:'],
        connectSrc:     ["'self'", 'https://challenges.cloudflare.com'],
        frameSrc:       ['https://challenges.cloudflare.com'],
        frameAncestors: ["'none'"],
        objectSrc:      ["'none'"],
        baseUri:        ["'self'"],
        formAction:     ["'self'"],
        upgradeInsecureRequests: [],
      },
    },
  }));
  console.log('[Security] helmet headers active (CSP enabled)');
} catch {
  console.warn('[Security] helmet not installed — run: npm install helmet');
}

/* ── CORS (security review, 2026-09) ─────────────────────────
   Origin validation itself lives in utils/corsOrigin.js (extracted so
   it's independently testable) — see that file's header for the two
   real gaps this closes (the NODE_ENV fail-open bug, and the *.msingi.io
   wildcard now being backed by a real school-slug check) and why this is
   a separate defense from CSRF (utils/csrf.js), not a substitute for it. */
const { isAllowedOrigin } = require('./utils/corsOrigin');

app.use(cors({
  origin: (origin, cb) => {
    // Allow requests with no origin (mobile apps, Postman, server-to-server)
    if (!origin) return cb(null, true);
    if (isAllowedOrigin(origin)) return cb(null, true);
    console.warn(`[CORS] Blocked origin: ${origin}`);
    /* A plain Error here landed in the global handler with no status, which
       defaulted it to 500: a blocked Origin produced a server incident and
       an operator alert out of a request that was correctly refused. Carry
       the status and a stable code so the handler answers 403 CORS_BLOCKED
       instead. `expose: true` because the message is already safe to return
       (it names no internal detail). */
    const err = new Error('Not allowed by CORS');
    err.status = 403;
    err.code = 'CORS_BLOCKED';
    err.expose = true;
    cb(err);
  },
  credentials: true
}));

/* ── Platform telemetry: finish-listener only, no I/O ────────
   Mounted before body parsing so malformed-JSON 400s and other
   pre-route failures still reach the error log. Boot-only: a
   required module's stack must not start the telemetry timers. */
if (IS_MAIN) telemetry.init(app);

app.use(express.json({ limit: '10mb' }));   // 10MB for bulk sync payloads
app.use(express.urlencoded({ extended: true }));
app.use(require('cookie-parser')());

/* ── NoSQL injection sanitisation ───────────────────────────
   Strips MongoDB operator keys ($gt, $ne, $regex, etc.) from
   req.body, req.params, and req.query before any route handler
   sees them. Prevents operator-injection attacks on auth routes
   and any route that passes user input into MongoDB filters.   */
const mongoSanitize = require('express-mongo-sanitize');
app.use(mongoSanitize());

/* ── 5xx email alerts ────────────────────────────────────────
   Captures every response with status >= 500 and emails the active
   platform operators. Deduplicated and capped inside the service so
   an outage cannot become an email storm. Never blocks the response. */
app.use(errorAlerts.middleware());

/* ── Monitoring: request context (Sentry, if active) ───────── */
app.use(monitoring.requestHandler());

/* ── Rate limiting ──────────────────────────────────────────── */
// All rate limiter messages use the app's standard { success, error } envelope so
// clients never fall back to the generic "Request failed" string.

// Keyed by authenticated user (decoded straight from the HttpOnly cookie,
// cookie-parser already ran above this point) — falls back to IP only for
// requests with no valid token (login, public routes). Without this, every
// device behind the same school-office IP shared ONE 600-request bucket,
// so a handful of concurrent staff — or one admin with a few tabs open —
// could trip each other's rate limit with entirely legitimate traffic.
// Never throws: an invalid/expired token just falls through to the IP key,
// same as an anonymous request — the limiter must not be a new failure mode.
function _rateLimitKey(req) {
  try {
    const token = req.cookies?.token;
    if (token) {
      const payload = verifyJwt(token);
      if (payload?.userId) return `user:${payload.userId}`;
    }
  } catch { /* fall through to IP */ }
  return clientIp(req); // shared utils/client-ip.js (audit finding 7)
}

// General limiter: 10000 req/15min, per authenticated user (or per IP for
// anonymous requests). Raised from 3000, which was itself raised from 1000,
// 600, and 300 (v5.43.0 and earlier) — this is the fourth time real usage
// has outgrown the ceiling, and each prior bump sized only for one heavy
// admin's own session, not the pattern actually reported: "Too many
// requests" recurring across unrelated pages (Teachers, Settings) despite
// v5.43.0 already fixing the *scope* bug (an IP-keyed bucket shared by
// every device on the same office network). That fix is confirmed still
// correct — _rateLimitKey above still keys by authenticated user, not IP —
// which means this recurrence isn't the same bug back: it's the ceiling
// itself, sized for the wrong unit. A school's real usage is commonly
// several staff sharing ONE login credential (an "admin" or "hr" account
// used by whoever's at the front desk that hour), not one person per
// account — per-user keying can't distinguish that from a single unusually
// fast clicker, so a shared credential draws down the same budget as
// before, just shared by login instead of by network. Settings alone fires
// up to ~22 queries on its heaviest tabs; a handful of staff independently
// working through Settings/Teachers/other modules across a working day can
// plausibly exceed even 3000 in a 15-minute window with nothing actually
// wrong. Sized this time for that reality (several concurrent users on one
// credential) rather than bumped incrementally again — comfortably above
// even a heavily-shared account's realistic peak, while 10000 req/15min
// (~11/sec sustained) still bounds genuine automated abuse, which looks
// nothing like human clicking regardless of how many humans share the login.
const apiLimiter = rateLimit({
  windowMs:          15 * 60 * 1000,
  max:               10000,
  standardHeaders:   true,
  legacyHeaders:     false,
  keyGenerator:      _rateLimitKey,
  message:           { success: false, error: { code: 'RATE_LIMIT', message: 'Too many requests — please slow down and try again shortly.' } },
  skip: (req) => process.env.NODE_ENV !== 'production',
});

// Strict auth limiter: per-IP, blocks brute-force. Raised from 20 —
// found live, ahead of a real ~100-teacher training session: this has no
// custom keyGenerator, so it falls back to express-rate-limit's default
// (now the shared clientIp key), meaning every device on one shared network — a training
// venue's WiFi, a school office — draws down the SAME 15-minute bucket
// regardless of how many different real people/accounts are behind it.
// 20 was sized for one person's own retries, not a room full of distinct
// users logging in inside the same window. 300 keeps meaningful brute-
// force protection (genuine credential-stuffing still looks nothing like
// a room of humans typing passwords once or twice each) while giving a
// 100-person session real headroom for mistyped passwords and refreshes.
// See auth.js's own loginIpLimiter (POST /login's second, route-level
// limiter) — raised to match, since it would otherwise become the new,
// lower binding ceiling the moment this one stopped being the tightest.
const authLimiter = rateLimit({
  keyGenerator:     clientIp, // shared utils/client-ip.js (audit finding 7)
  windowMs:          15 * 60 * 1000,
  max:               300,
  standardHeaders:   true,
  legacyHeaders:     false,
  message:           { success: false, error: { code: 'RATE_LIMIT', message: 'Too many login attempts — please wait 15 minutes before trying again.' } },
  skip:              () => process.env.NODE_ENV === 'test',
});

// Platform admin limiter — covers every request under /api/platform/*
// (Overview, Pending, Schools, Organizations, Diagnostics, Branding — not
// just login), keyed by the shared clientIp key. Found live: 10/15min is far too low for
// actually USING the console — clicking through a handful of tabs during
// one normal working session exhausts it in well under a minute, and every
// subsequent call (including the login POST itself, since it shares this
// same outer limiter ahead of its own dedicated 5-failed-attempts-only
// _loginLimiter in platform.js) 429s. The client then showed misleading
// messages ("cannot reach the server", "too many failed attempts") that
// read as a real outage or wrong credentials, when it was neither.
// Raised proportionally to the same reasoning apiLimiter's own history
// documents (300->600->1000->3000, each chasing normal interactive usage
// it was never sized for) — 300 comfortably covers a full working session
// of admin-console browsing while staying two orders of magnitude below
// apiLimiter's ceiling, appropriate for a credential that grants full
// platform access. Real automated abuse looks nothing like normal
// clicking regardless of the exact number.
const platformLimiter = rateLimit({
  keyGenerator:     clientIp, // shared utils/client-ip.js (audit finding 7)
  windowMs:        15 * 60 * 1000,
  max:             300,
  standardHeaders: true,
  legacyHeaders:   false,
  message:         { success: false, error: { code: 'RATE_LIMIT', message: 'Too many platform admin requests.' } },
  skip:            () => process.env.NODE_ENV !== 'production',
});

app.use('/api/', apiLimiter);
// Brute-force limiter: only on credential submission endpoints, not the entire /api/auth namespace.
// Blanket coverage was blocking verify-otp mid-login because ping/permissions/me
// also count against the same 20-req bucket.
app.use('/api/auth/login',              authLimiter);
app.use('/api/auth/force-change',       authLimiter);
app.use('/api/auth/change-password',    authLimiter);
app.use('/api/auth/sessions/revoke-all',authLimiter);
app.use('/api/platform', platformLimiter);

console.log('[Security] rate limiting active — general: 10000/15min per user (IP for anonymous), auth: 20/15min per IP (login+force-change+change-password+revoke-all), platform: 300/15min per IP');

/* ── API Routes ─────────────────────────────────────────────── */
app.use('/api/public/enquiry', require('./routes/public-enquiry')); // no auth - school enquiry form
app.use('/api/public/jobs',    require('./routes/public-recruitment')); // no auth - public job application form
app.use('/api/public',      require('./routes/public'));   // no auth - school branding
app.use('/api/outreach',    require('./routes/outreach-public')); // no auth - signed unsubscribe links
app.use('/api/demo',        require('./routes/demo'));     // no auth - self-serve demo requests
app.use('/api/referrals',   require('./routes/referrals')); // no auth - public referral program
app.use('/api/auth/pin',    require('./routes/pin'));      // the app-lock PIN, on the account
app.use('/api/auth',        require('./routes/auth'));
app.use('/api/onboard',     require('./routes/onboard'));
app.use('/api/sync',        require('./routes/sync'));
app.use('/api/platform/analytics', require('./routes/platform-analytics'));
app.use('/api/platform/outreach', require('./routes/platform-outreach'));
app.use('/api/platform',    require('./routes/platform'));
app.use('/api/collections', require('./routes/collections'));
app.use('/api/users',       require('./routes/users'));
app.use('/api/backup',      require('./routes/backup'));

/* ── Phase 1+2: Production resource routes (RBAC + paginated) ── */
app.use('/api/students',        require('./routes/students'));
app.use('/api/teachers',        require('./routes/teachers'));
app.use('/api/classes',         require('./routes/classes'));
app.use('/api/streams',         require('./routes/streams'));
app.use('/api/attendance',      require('./routes/attendance'));
app.use('/api/finance',         require('./routes/finance'));
app.use('/api/finance',         require('./routes/finance-corrections'));
app.use('/api/finance',         require('./routes/finance-income'));
app.use('/api/finance',         require('./routes/finance-expenses'));
app.use('/api/finance',         require('./routes/finance-budgets'));
app.use('/api/finance',         require('./routes/finance-reports'));
app.use('/api/finance',         require('./routes/finance-statements'));
app.use('/api/behaviour',       require('./routes/behaviour'));
app.use('/api/council',         require('./routes/council'));
app.use('/api/exams',           require('./routes/exams'));
app.use('/api/admissions',      require('./routes/admissions'));
app.use('/api/timetable/generate', require('./routes/timetable-generate'));   // before /api/timetable (its /:id)
app.use('/api/part-time-sessions', require('./routes/part-time-sessions'));   // part-timers' own sessions (v5.338.0)
app.use('/api/timetable',       require('./routes/timetable'));
app.use('/api/messages',        require('./routes/messages'));
app.use('/api/academic-config', require('./routes/academic-config'));
app.use('/api/assessment',      require('./routes/assessment'));
app.use('/api/report-cards',   require('./routes/report-cards'));
app.use('/api/import-export',  require('./routes/import-export'));
app.use('/api/past-results',   require('./routes/past-results'));   // v5.278.0: past years' results + class history
app.use('/api/settings',       require('./routes/settings'));
app.use('/api/smart-reminders', require('./routes/smart-reminders'));
app.use('/api/analytics',      require('./routes/analytics'));
app.use('/api/bell-schedule',  require('./routes/bell-schedule'));
app.use('/api/departments',       require('./routes/departments'));
app.use('/api/subjects',          require('./routes/subjects'));
app.use('/api/class-subjects',    require('./routes/class-subjects'));
app.use('/api/subject-rules',     require('./routes/subject-rules'));
app.use('/api/student-subjects',  require('./routes/student-subjects'));
app.use('/api/events',            require('./routes/events'));
app.use('/api/hr/recruitment',    require('./routes/hr-recruitment')); // before /api/hr
app.use('/api/hr',                require('./routes/hr'));
app.use('/api/staff-performance', require('./routes/staff-performance'));
app.use('/api/staff-growth',      require('./routes/staff-growth'));
app.use('/api/mpesa',             require('./routes/mpesa'));
app.use('/api/rooms',                 require('./routes/rooms'));
app.use('/api/teaching-assignments',  require('./routes/teaching-assignments'));
app.use('/api/sections',              require('./routes/sections'));

/* ── v4.29.0: Library / Transport / Hostel ── */
app.use('/api/library',   require('./routes/library'));
app.use('/api/transport', require('./routes/transport'));
app.use('/api/extracurricular', require('./routes/extracurricular'));
app.use('/api/hostel',    require('./routes/hostel'));

/* ── Medical Centre (Module 1, milestone 3: Clinic Visits) ── */
app.use('/api/medical',   require('./routes/medical'));

/* ── Inventory (Module 2, milestone 1: Categories + Items) ── */
app.use('/api/inventory', require('./routes/inventory'));

/* ── Governance Spec §5: Resources (shared-links repository) ── */
app.use('/api/resources', require('./routes/resources'));

/* ── v4.33.0: Lessons / Syllabus Tracker ── */
app.use('/api/lessons',  require('./routes/lessons'));

/* ── v4.37.0: Comment banks, exam series, mark submissions ── */
app.use('/api/comment-banks',     require('./routes/comment-banks'));
app.use('/api/exam-series',       require('./routes/exam-series'));
app.use('/api/mark-submissions',  require('./routes/mark-submissions'));

/* ── Competency report card templates ── */
app.use('/api/rc-templates', require('./routes/rc-templates'));
app.use('/api/indicator-marks', require('./routes/indicator-marks'));

/* ── Report Card Template Engine registry (RC11) ── */
app.use('/api/report-card-templates', require('./routes/report-card-templates'));

/* ── eLearning — Google Classroom integration ── */
app.use('/api/elearning', require('./routes/elearning'));

/* ── Assignments — native work, submissions and grading ── */
app.use('/api/assignments', require('./routes/assignments'));

/* ── Billing — platform subscription invoicing ── */
app.use('/api/billing',        require('./routes/billing'));

/* ── Birthday notifications ── */
app.use('/api/birthdays', require('./routes/birthdays'));

/* ── Student, Parent & Teacher portals ── */
app.use('/api/student-portal', require('./routes/student-portal'));
app.use('/api/parent-portal',  require('./routes/parent-portal'));
app.use('/api/teacher-portal', require('./routes/teacher-portal'));

/* ── Mobile platform API — force-update gate + device push registry ──
   Public /bootstrap (the app must learn "you are too old" BEFORE it can
   authenticate) and auth'd /devices. Everything school-data-shaped lives
   under /api/{auth,parent-portal,...} — this router carries none of it. */
app.use('/api/mobile', require('./routes/mobile'));

/* ── Growth Profile (v4.22.0) ── */
app.use('/api/growth-profile',         require('./routes/growth-profile'));
app.use('/api/growth-records',         require('./routes/growth-records'));
app.use('/api/growth-projects',        require('./routes/growth-projects'));
// Recommendations + Aspirations share one route file.
// Aspirations accessible at /api/growth-recommendations/aspirations/:studentId
app.use('/api/growth-recommendations', require('./routes/growth-recommendations'));

/* ── Weekly Student Snapshot (M3) ── */
app.use('/api/weekly-snapshots',       require('./routes/weekly-snapshots'));

app.use('/api/ops',                    require('./routes/ops'));
app.use('/api/audit',                  require('./routes/audit'));
app.use('/api/support',                require('./routes/support'));   // user-facing support tickets
app.use('/api/shares',   require('./routes/shares'));      // report sharing — mint/revoke expiring links
app.use('/api/wrapped',  require('./routes/wrapped'));     // Wrapped term/year recaps (Phase 2)
app.use('/api/wrapped',  require('./routes/wrapped-teacher')); // Teacher deck + class summary (Phase 3) — falls through after core wrapped routes

/* ── School-facing announcement routes (JWT auth, not platform key) ── */
const { authMiddleware } = require('./middleware/auth');
const { _model: _m }    = require('./utils/model');

/* GET /api/announcements — returns active, non-expired, non-dismissed announcements for this school */
app.get('/api/announcements', authMiddleware, async (req, res) => {
  try {
    const Ann  = _m('system_announcements');
    const now  = new Date().toISOString();
    const schoolId = req.jwtUser.schoolId;
    const list = await Ann.find({
      status: 'active',
      $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }],
      dismissedBy: { $nin: [schoolId] }
    }).sort({ createdAt: -1 }).lean();
    res.json(list);
  } catch (err) { res.status(500).json({ error: 'Failed to fetch announcements' }); }
});

/* POST /api/announcements/:id/dismiss — per-school dismiss */
app.post('/api/announcements/:id/dismiss', authMiddleware, async (req, res) => {
  try {
    const Ann = _m('system_announcements');
    await Ann.updateOne({ id: req.params.id }, { $addToSet: { dismissedBy: req.jwtUser.schoolId } });
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: 'Failed to dismiss' }); }
});

/* ── Health check ───────────────────────────────────────────── */
app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    version: buildInfo.version,
    commit: buildInfo.commit,
    deployedAt: buildInfo.deployedAt,
    node: buildInfo.node,
    uptimeSec: Math.round(process.uptime()),
    timestamp: new Date().toISOString(),
    db: require('./config/db').isConnected() ? 'connected' : 'disconnected'
  });
});

/* ── Retired pages — permanent redirects ─────────────────────────
   /faq was a strict subset of /knowledge (same FAQ_CATEGORIES data,
   duplicated FaqItem component, zero internal links pointing to it).
   A real 301 here — not a client-side React Router redirect — matters:
   any crawler that already indexed /faq needs an HTTP-level signal to
   transfer its link equity to /knowledge, and a JS-only redirect is
   invisible to non-JS crawlers, the exact class of bug fixed elsewhere
   in this file. Placed before static/wildcard handling so it always
   wins. */
app.get('/faq', (req, res) => res.redirect(301, '/knowledge'));

/* ── Static frontend ────────────────────────────────────────── */
const ROOT_DIR   = path.join(__dirname, '..');
const REACT_DIST = path.join(__dirname, '..', 'client', 'dist');
const fs         = require('fs');
const reactBuilt = fs.existsSync(path.join(REACT_DIST, 'index.html'));
// SSG (npm run build:ssg) overwrites dist/index.html with the fully-rendered
// marketing Landing page and snapshots the plain, un-prerendered SPA shell to
// app-shell.html (see client/scripts/prerender.mjs). That snapshot — not the
// marketing-prerendered index.html — is what every app route (/dashboard,
// /hr, /login, a school subdomain reloading anything) must fall back to;
// otherwise a school subdomain reload flashes the marketing homepage before
// React hydrates and client-side routing corrects it. Builds without SSG
// (plain `vite build`, e.g. local dev) have no app-shell.html — index.html
// is already the plain shell in that case, so falling back to it is correct.
const APP_SHELL_PATH = fs.existsSync(path.join(REACT_DIST, 'app-shell.html'))
  ? path.join(REACT_DIST, 'app-shell.html')
  : path.join(REACT_DIST, 'index.html');

// Mirrors client/src/utils/schoolDetect.js's MAIN_HOSTS/NON_SCHOOL_SUBDOMAINS
// exactly (kept as a small, synchronous, DB-free string check on purpose —
// this runs on every static request, not just API calls, so it can't afford
// tenantMiddleware's DB lookup). Found live: the prerendered-file lookup
// below is purely path-based, with zero host awareness, so a school
// subdomain hitting `/` (typing/bookmarking greenwood.msingi.io directly —
// the normal way anyone reaches a school's login page) got served
// dist/index.html, which `npm run build:ssg` overwrites with the fully-
// rendered MARKETING landing page — the exact page a school subdomain must
// never show at all (App.jsx's own router: isSchool ? <Navigate to="/login"/>
// : <Landing/>, never both). The real school login page only appeared once
// React hydrated and client-side routing corrected course a moment later —
// a visible flash of the wrong site on every fresh visit or reload.
// A school subdomain must always get the plain, un-prerendered app shell,
// regardless of which path it requests — it never needs the SEO-prerendered
// marketing HTML for any route, since it can't reach those routes anyway.
const MAIN_HOSTS = new Set([
  'localhost', '127.0.0.1',
  'school-management-ecosystem.onrender.com',
  'msingi.io', 'www.msingi.io', 'app.msingi.io',
]);
const NON_SCHOOL_SUBDOMAINS = new Set(['www', 'app', 'api', 'mail', 'admin', 'platform']);
function _isSchoolSubdomainHost(req) {
  const host  = (req.hostname || '').toLowerCase();
  const parts = host.split('.');
  return parts.length >= 3 && !MAIN_HOSTS.has(host) && !NON_SCHOOL_SUBDOMAINS.has(parts[0]);
}

// Serve React build assets (hashed filenames → long cache)
if (reactBuilt) {
  app.use(express.static(REACT_DIST, {
    index: false,     // SPA fallback handled below
    redirect: false,  // serve-static's default 301-to-trailing-slash on directory
                       // matches (e.g. /why -> /why/) would otherwise fire before
                       // the wildcard route's explicit prerendered-file lookup runs
                       // — that extra hop makes the served URL (/why/) disagree
                       // with sitemap.xml and every page's canonical tag (/why,
                       // no trailing slash), which is bad for SEO even though the
                       // final content is correct.
    setHeaders: (res, filePath) => {
      if (/\.[0-9a-f]{8}\.(js|css)$/.test(filePath)) {
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      }
    }
  }));
}

// Serve the legacy pages' stylesheets (onboard.html, platform.html — both
// still served via explicit res.sendFile below, not by this middleware).
// Security Baseline Register, EXP-01/S-1 (CRITICAL): this used to be
// `express.static(ROOT_DIR, ...)` mounted at the app root — since ROOT_DIR
// is the repository root one level above server/, that served the ENTIRE
// project tree as static files: every route handler in server/routes/,
// every script in scripts/ (including seed-demo.js, with the demo
// credentials, and decrypt-backup.js), package.json/package-lock.json
// (full dependency manifest), docs/, logs/ — anything Express could resolve
// a path into. Confirmed live in production before this fix (GET
// https://msingi.io/server/index.js returned the real source with a 200).
// The only thing onboard.html/platform.html actually need served this way
// is their own stylesheet (css/onboard.css, css/platform.css, referenced
// as a same-directory relative path from each page) — so the mount is now
// scoped to exactly that one real directory, not the whole repository.
// index:false — do NOT auto-serve index.html for /, that is handled by the
// SPA fallback route below so the React app takes precedence when built.
app.use('/css', express.static(path.join(ROOT_DIR, 'css'), {
  index: false,
  setHeaders: (res) => {
    if (process.env.NODE_ENV !== 'production') {
      res.setHeader('Cache-Control', 'no-cache');
    }
  }
}));

/* The platform console's analytics view is a separate classic script so the
   200 KB inline page stays readable. Scope the mount to /js only — never
   serve the repository root (see the security note above). */
app.use('/js', express.static(path.join(ROOT_DIR, 'js'), {
  index: false,
  maxAge: 0,
}));

/* Public share pages — GET /s/:token + /s/:token/card.png (report sharing).
   Mounted HERE, immediately before the SPA fallback below and BEFORE the
   catch-all, so a browser opening a shared link is served the share
   router's standalone HTML (noindex, no-store, no app shell) instead of
   index.html — which would boot the React app and show a login wall for
   a link that is meant to work without an account. The share router has
   NO authMiddleware: the token itself is the credential (ADR-0001 §4
   public exception, same class as report-cards' /verify/:reportId).
   Own rate limiters live inside the router (per IP + per token). */
app.use('/s', require('./routes/shares').publicRouter);

/* Retired surfaces: the React engineering console duplicated Live Analytics
   and its remaining sections (health, integrity, compliance, release history,
   smoke checklist) now live inside /platform#analytics. Old bookmarks for
   the console and /ops land on that view. */
app.get(['/platform/console', '/ops'], (_req, res) => res.redirect(302, '/platform#analytics'));

const { isKnownPage, isFile } = require('./utils/known-pages');

// SPA fallback — serve the appropriate index.html for all non-API routes.
// Universal wildcard: any new React route works without editing this file.
app.get('*', (req, res) => {
  if (req.path.startsWith('/api/')) {
    return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'API endpoint not found' } });
  }
  // Legacy HTML pages with their own entry points
  if (req.path === '/onboard' || req.path === '/onboard/') {
    // onboard.html is a legacy standalone page: inline <script>, inline
    // onclick/oninput handlers, and Font Awesome from cdnjs. The global
    // Helmet policy blocks all three, which left the public signup page
    // completely inert (no step navigation, no ?ref= prefill). Same
    // narrowly-scoped override as /platform below; the React SPA keeps the
    // strict policy. 'unsafe-inline' is acceptable here because the file is
    // static, server-controlled HTML with no user-generated content.
    res.setHeader('Content-Security-Policy', [
      "default-src 'self'",
      "script-src 'self' 'unsafe-inline'",
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://cdnjs.cloudflare.com",
      "font-src 'self' https://fonts.gstatic.com https://cdnjs.cloudflare.com",
      "img-src 'self' data: blob:",
      "connect-src 'self'",
      "frame-src 'none'",
      "frame-ancestors 'none'",
      "object-src 'none'",
      "base-uri 'self'",
    ].join('; '));
    return res.sendFile(path.join(ROOT_DIR, 'onboard.html'));
  }
  if (req.path === '/platform' || req.path === '/platform/') {
    // platform.html uses inline <script> and Font Awesome from cdnjs CDN.
    // Override the global Helmet CSP for this route only — the React SPA
    // retains the strict policy.  'unsafe-inline' is acceptable here because:
    //   (a) this page is only accessed by one operator,
    //   (b) it sits behind its own HttpOnly-cookie session (platform_token),
    //   (c) it serves no user-generated content.
    res.setHeader('Content-Security-Policy', [
      "default-src 'self'",
      "script-src 'self' 'unsafe-inline'",
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://cdnjs.cloudflare.com",
      "font-src 'self' https://fonts.gstatic.com https://cdnjs.cloudflare.com",
      "img-src 'self' data: blob: https://*.googleusercontent.com",
      "connect-src 'self'",
      "frame-src 'none'",
      "frame-ancestors 'none'",
      "object-src 'none'",
      "base-uri 'self'",
    ].join('; '));
    return res.sendFile(path.join(ROOT_DIR, 'platform.html'));
  }
  // React SPA — serve index.html with no-cache so browsers always fetch
  // the latest entry point after a new deploy (prevents stale-chunk errors)
  if (reactBuilt) {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');

    // A school subdomain never renders marketing content for ANY path (see
    // _isSchoolSubdomainHost's comment above) — skip the prerendered-file
    // lookup entirely and go straight to the plain app shell, regardless
    // of which route was requested.
    if (!_isSchoolSubdomainHost(req)) {
      // Prerendered marketing pages (built by `npm run build:ssg`, see
      // client/scripts/prerender.mjs) live at dist/<route>/index.html.
      // Serve that fully-rendered HTML when it exists — crawlers that don't
      // execute JS (and real users, for a faster first paint) get real
      // content immediately; React hydrates over it normally afterwards.
      // path.normalize + startsWith guards against path traversal via req.path.
      const candidate = path.normalize(path.join(REACT_DIST, req.path, 'index.html'));
      if (candidate.startsWith(REACT_DIST) && fs.existsSync(candidate)) {
        return res.sendFile(candidate);
      }
    }

    if (isFile(req.path)) return res.status(404).type('txt').send('Not found');
    if (!isKnownPage(req.path)) res.status(404);   // the shell still loads and shows "Page not found"
    return res.sendFile(APP_SHELL_PATH);
  }
  // No build available (dev mode without running `npm run build`)
  res.status(503).send('<h2>Msingi is starting up — run <code>cd client && npm run build</code> first, or use <code>npm run dev:react</code> for development.</h2>');
});

/* ── Monitoring: Sentry error handler (must come before the final handler) */
app.use(monitoring.errorHandler());

/* ── Error handler ────────────────────────────────────────────
   A named function (rather than an inline arrow) so it can be exported and
   mounted: the error tests drive this exact handler on a minimal app, and
   the middleware stack in production is the same function. */
function errorHandler(err, req, res, next) {
  /* Headers already flushed (a handler wrote, then called next): Express's
     default behaviour is to delegate to the final handler. Doing the same
     here — and BEFORE telemetry/alerting — keeps a late error from being
     recorded as a new incident on a response the client already has. */
  if (res.headersSent) return next(err);

  /* Any failure that reaches this handler is recorded in the platform Error
     Log with its real status, so a 4xx still shows up as a 4xx sample rather
     than vanishing. This is not literally every failure: a CORS refusal is
     raised before the telemetry middleware, and telemetry's deliberate
     `/api/ops` + `/api/health` skips are not sampled — both unchanged here. */
  telemetry.recordException(err, req);

  /* An error can already carry the status the caller deserves. The body
     parsers throw a decorated SyntaxError with status 400 and type
     'entity.parse.failed' for a malformed JSON body, and a 413 when the
     payload exceeds the limit; a route may likewise pass its own 4xx up via
     next(err). Those failures are the CLIENT's fault, and answering 500 for
     them manufactured a 5xx incident (and an operator alert) out of a bad
     request — production saw exactly that on POST /api/auth/login,
     /api/auth/reset-password, /api/auth/forgot-password and
     /api/auth/force-change, every one of them a malformed JSON body reported
     as "Expected property name or '}' in JSON at position 1". An error with
     no usable numeric status stays a genuine 500.

     Deliberately NOT `instanceof http-errors`: the parser's error is a
     decorated V8 SyntaxError, and any numeric 4xx it carries is honoured
     here, not just the parse-failure type. The status is clamped to the
     error range so a buggy `next({ status: 200 })` can never turn this
     handler into a 2xx/3xx response. Only a whole integer is accepted —
     `Number('400.7')` would otherwise pass the range check and reach
     res.status() as a fractional status Express cannot send. A numeric
     string such as `'400'` becomes the integer 400 and is honoured. */
  const raw = Number(err && (err.status || err.statusCode));
  const status = Number.isInteger(raw) && raw >= 400 && raw <= 599 ? raw : 500;

  if (status >= 500) {
    // Only a genuine server fault is logged as a server error and sent to
    // Sentry: a body-parser 400 is the client's own failure, and crying wolf
    // about it is what buried the real incidents.
    console.error('[SERVER ERROR]', err.stack);
    monitoring.captureException(err, {
      route:    req.path,
      method:   req.method,
      userId:   req.jwtUser?.userId,
      schoolId: req.jwtUser?.schoolId,
    });
    // Alert exactly once: the finish-listener middleware would otherwise send
    // a second, generic alert for this same response. A 4xx never reaches
    // this branch, so error-alerts (status < 500 gate) stays silent for it.
    res.locals.errorAlerted = true;
    errorAlerts.notify(req, { status, error: err, source: 'unhandled' }).catch(() => {});
    return res.status(status).json({ error: 'Internal server error' });
  }

  // 4xx: the client's own request was refused. Answer with the app's standard
  // { success, error: { code, message } } envelope — the same shape the
  // rate-limit and API-404 responses already use. The parser's own message is
  // never echoed: it quotes the offending body ("... in JSON at position N"),
  // which is both noise and an information leak.
  const clientError =
    err.type === 'entity.parse.failed'
      ? { success: false, error: { code: 'INVALID_JSON', message: 'Request body is not valid JSON.' } }
      : err.code === 'CORS_BLOCKED'
        ? { success: false, error: { code: 'CORS_BLOCKED', message: 'Origin is not allowed.' } }
        : status === 413
          ? { success: false, error: { code: 'PAYLOAD_TOO_LARGE', message: 'Request body is too large.' } }
          : status === 415
            ? { success: false, error: { code: 'UNSUPPORTED_MEDIA_TYPE', message: 'Request body uses an unsupported encoding.' } }
            : { success: false, error: { code: 'BAD_REQUEST', message: 'Request could not be processed.' } };
  res.status(status).json(clientError);
}
app.use(errorHandler);

/* ── One-time migration: initialize passwordChangedAt ───────────
   Sets passwordChangedAt = now for every user who lacks the field.
   This initialises the 90-day rotation clock for all existing accounts
   so no one is immediately locked out on first deploy of this change.
   Idempotent — the $exists:false filter means it only touches users
   that haven't been updated yet; safe to run on every startup.
   ────────────────────────────────────────────────────────────── */
async function _migratePasswordChangedAt() {
  try {
    const { _model } = require('./utils/model');
    const Users  = _model('users');
    const now    = new Date().toISOString();
    const result = await Users.updateMany(
      { passwordChangedAt: { $exists: false } },
      { $set: { passwordChangedAt: now } }
    );
    if (result.modifiedCount > 0) {
      console.log(`[Migration] passwordChangedAt: initialised for ${result.modifiedCount} user(s) — 90-day clock starts now.`);
    }
  } catch (err) {
    // Non-fatal — next startup will retry
    console.error('[Migration] _migratePasswordChangedAt failed:', err.message);
  }
}

/**
 * _migrateAcademicYears — idempotent startup migration.
 * Ensures every academic_years document has an `id` (uuid) field,
 * and that `isCurrent` defaults to false if missing.
 * Also sets isCurrent:true on the year whose id matches school.academicYear
 * for schools that haven't yet been migrated to the new structure.
 * Safe to run multiple times — uses $setOnInsert-style logic (skips docs that already have the field).
 */
async function _migrateAcademicYears() {
  try {
    const { _model } = require('./utils/model');
    const { v4: uuidv4 } = require('uuid');
    const Years = _model('academic_years');

    // 1. Assign `id` to any doc that is missing it
    const missing = await Years.find({ id: { $exists: false } }).lean();
    if (missing.length > 0) {
      const ops = missing.map(doc => ({
        updateOne: {
          filter: { _id: doc._id },
          update:  { $set: { id: uuidv4() } },
        },
      }));
      const r = await Years.bulkWrite(ops, { ordered: false });
      console.log(`[Migration] academic_years: assigned id to ${r.modifiedCount} doc(s)`);
    }

    // 2. Default isCurrent to false where missing
    const noFlag = await Years.updateMany(
      { isCurrent: { $exists: false } },
      { $set: { isCurrent: false } }
    );
    if (noFlag.modifiedCount > 0) {
      console.log(`[Migration] academic_years: defaulted isCurrent=false for ${noFlag.modifiedCount} doc(s)`);
    }
  } catch (err) {
    console.error('[Migration] _migrateAcademicYears failed:', err.message);
  }
}

/**
 * _migrateSectionHeadId — idempotent startup migration.
 * Backfills sectionHeadId: null on all existing sections documents
 * that were created before the field was added.
 */
async function _migrateSectionHeadId() {
  try {
    const { _model } = require('./utils/model');
    const Sections = _model('sections');
    const result = await Sections.updateMany(
      { sectionHeadId: { $exists: false } },
      { $set: { sectionHeadId: null } }
    );
    if (result.modifiedCount > 0) {
      console.log(`[Migration] sectionHeadId: initialised for ${result.modifiedCount} section(s)`);
    }
  } catch (err) {
    console.error('[Migration] _migrateSectionHeadId failed:', err.message);
  }
}

/**
 * _migrateReportIds — backfills reportId + sha256Hash on published snapshots
 * that pre-date RC-3. Uses a per-school/year/term counter so IDs remain unique.
 */
async function _migrateReportIds() {
  try {
    const crypto = require('crypto');
    const { _model } = require('./utils/model');
    const Snaps    = _model('report_card_snapshots');
    const Counters = _model('report_card_counters');

    const cursor = Snaps.find({ reportId: { $exists: false } }).lean().cursor();
    let count = 0;

    for await (const snap of cursor) {
      const year = snap.academicYear ? String(snap.academicYear).slice(0, 4) : String(new Date().getFullYear());
      const tn   = String(snap.termNumber || 1);
      const key  = `rc_${snap.schoolId}_${year}_${tn}`;

      const ctr = await Counters.findOneAndUpdate(
        { key },
        { $inc: { seq: 1 }, $setOnInsert: { schoolId: snap.schoolId, year, termNumber: tn } },
        { upsert: true, new: true }
      ).lean();

      const reportId = `RC-${year}-${tn}-${String(ctr.seq).padStart(6, '0')}`;

      // Rebuild hash using the same fields as _hashSnapshot
      const payload = JSON.stringify({
        studentId:   snap.studentId,
        studentName: snap.studentName,
        admissionNo: snap.admissionNo,
        classId:     snap.classId,
        termNumber:  snap.termNumber,
        academicYear: snap.academicYear,
        subjects:    snap.subjects,
        totalScore:  snap.totalScore,
        averageScore: snap.averageScore,
        gpa:         snap.gpa,
        rankings:    snap.rankings,
        publishedAt: snap.publishedAt,
      });
      const sha256Hash = crypto.createHash('sha256').update(payload).digest('hex');

      await Snaps.updateOne({ _id: snap._id }, { $set: { reportId, sha256Hash } });
      count++;
    }

    if (count > 0) {
      console.log(`[Migration] reportId: backfilled for ${count} snapshot(s)`);
    }
  } catch (err) {
    console.error('[Migration] _migrateReportIds failed:', err.message);
  }
}

/* ── Start ──────────────────────────────────────────────────── */
/**
 * _migrateReportCardDefaults - idempotent startup migration.
 *
 * Two per-school defaults the report-card engine needs, which a school
 * created before that engine existed simply does not have:
 *   - a grade scale. Without one, POST /api/report-cards/generate
 *     refuses with "No grade scale is set for this class's section".
 *   - a report-card template. Without one, publishing falls back to the
 *     frozen legacy layout, whose HTML (what a card prints) and PDF
 *     (what a class batch downloads) are two different documents.
 *
 * Additive only: a school that already configured its own scale or
 * template is never touched, and published snapshots are never
 * rewritten - only FUTURE publishes pick the defaults up.
 *
 * Set SKIP_REPORT_CARD_DEFAULTS_BACKFILL=true to turn this off and run
 * server/scripts/backfill-report-card-defaults.js by hand instead.
 */
async function _migrateReportCardDefaults() {
  try {
    if (String(process.env.SKIP_REPORT_CARD_DEFAULTS_BACKFILL).toLowerCase() === 'true') {
      console.log('[Migration] report-card defaults: skipped (SKIP_REPORT_CARD_DEFAULTS_BACKFILL=true)');
      return;
    }
    const { runBackfill } = require('./scripts/backfill-report-card-defaults');
    const report = await runBackfill({ apply: true, log: null });
    if (report.created || report.updated) {
      console.log(`[Migration] report-card defaults: ${report.created} created, ${report.updated} updated across ${report.schools.length} school(s)`);
    }
    if (report.review) {
      console.warn(`[Migration] report-card defaults: ${report.review} school(s) need a human decision (scales/templates exist but none is a default) - run server/scripts/backfill-report-card-defaults.js for the details.`);
    }
  } catch (err) {
    console.error('[Migration] _migrateReportCardDefaults failed:', err.message);
  }
}

async function start() {
  await connect();        // Connect to MongoDB (no-op if MONGODB_URI not set)
  const indexResults = await ensureIndexes();  // Idempotent — safe to run on every startup
  if (indexResults?.errors?.length) {
    // A failed unique index removes race backstops (e.g. C2B idempotency):
    // ensureIndexes already console.errors each failure - also alert (PR59 review F2).
    console.error(`[startup] ${indexResults.errors.length} index(es) failed to build - see [DB] errors above.`);
    errorAlerts.notify(
      { method: 'STARTUP', originalUrl: '/startup/indexes', headers: {}, jwtUser: null },
      { status: 500, error: new Error(`Index creation failed: ${indexResults.errors.map(e => `${e.col}.${e.name}: ${e.message}`).join('; ')}`) },
    ).catch(() => {});
  }
  // Runs every startup (self-healing, not one-time — 2026-10-13): existing
  // bursars/admins keep the explicit finance sub-permissions their general
  // finance rights imply (see utils/finance-permission-backfill.js).
  await backfillFinanceSubPermissions().catch(err => console.error('[startup] finance sub-permission backfill failed:', err.message));

  // Spawn password workers before the first login so the opening request does
  // not pay worker startup cost. The pool stays bounded by AUTH_HASH_POOL_SIZE.
  warmPool();
  errorAlerts.startSweeper();

  server = app.listen(PORT, () => {
    console.log(`\n🎓 Msingi API running on port ${PORT}`);
    console.log(`   Local:   http://localhost:${PORT}`);
    console.log(`   Health:  http://localhost:${PORT}/api/health`);
    console.log(`   Mode:    ${process.env.NODE_ENV || 'development'}\n`);

    // Self-healing: run non-blocking AFTER HTTP is serving.
    // Receipts written before `paidAt` existed (the demo seed used `date`) are
    // invisible to every date-sorted or date-ranged payment query until this
    // gives them one (see utils/payment-paid-at-backfill.js). Non-blocking on
    // purpose: it is a repair, not a precondition for serving, and a first run
    // over a large ledger must not hold the health check open. Set
    // SKIP_PAYMENT_PAID_AT_BACKFILL=true to run it by hand instead.
    if (String(process.env.SKIP_PAYMENT_PAID_AT_BACKFILL).toLowerCase() === 'true') {
      console.log('[startup] payment paidAt backfill: skipped (SKIP_PAYMENT_PAID_AT_BACKFILL=true)');
    } else {
      backfillPaymentPaidAt()
        .then(r => { if (r && r.updated) console.log(`[startup] payment paidAt backfill: ${r.updated} receipt(s) dated`); })
        .catch(err => console.error('[startup] payment paidAt backfill failed:', err.message));
    }

    // Repair, then seed — both write role permissions, and both run AFTER the
    // backfill above. A seed that lands later used to wipe the sub-grants the
    // backfill had just derived, so the very next restart put Term Billing
    // back behind a 403. Run the backfill once more when both have settled:
    // it is idempotent and only fills keys that are genuinely missing.
    Promise.allSettled([
      repairPermissions()
        .catch(err => console.error('[repairPermissions] Unhandled error:', err)),
      seedDemo()
        .catch(err => console.error('[seed-demo] Unhandled top-level error — demo school may not be provisioned correctly:', err)),
    ])
      .then(() => backfillFinanceSubPermissions())
      .then(r => { if (r?.updated) console.log(`[startup] finance sub-permissions: ${r.updated} role(s) healed after seeding`); })
      .catch(err => console.error('[startup] late finance sub-permission backfill failed:', err.message));

    // Initialise 90-day password rotation clock for existing users
    _migratePasswordChangedAt()
      .catch(err => console.error('[_migratePasswordChangedAt] Unhandled error:', err));

    // Ensure all academic_years docs have id + isCurrent fields
    _migrateAcademicYears()
      .catch(err => console.error('[_migrateAcademicYears] Unhandled error:', err));

    // Backfill sectionHeadId: null on all existing sections docs
    _migrateSectionHeadId()
      .catch(err => console.error('[_migrateSectionHeadId] Unhandled error:', err));

    // Backfill reportId + sha256Hash on existing published snapshots that pre-date RC-3
        _migrateReportIds()
      .catch(err => console.error('[_migrateReportIds] Unhandled error:', err));

    // Give schools that predate the report-card engine the two defaults it
    // needs (a grade scale and a report-card template) - idempotent, and a
    // no-op for every school that already has them.
    _migrateReportCardDefaults()
      .catch(err => console.error('[_migrateReportCardDefaults] Unhandled error:', err));

    // Phase A (C1/C2): provision a 1:1 Organization for every existing school.
    // Purely additive — nothing reads organizationId yet. Self-heals a freshly
    // seeded demo school on the next boot if it races this run.
    //
    // Phase 1 (C7): provision a Membership per existing user, chained after
    // organizations so schools already have organizationId when memberships
    // are backfilled (provisionMemberships self-heals a missing one anyway).
    // NON-AUTHORITATIVE — nothing reads this collection yet either.
    //
    // Phase 0 (C8/MR-001 · ADR-0003 Shadow): provision an Identity per
    // email-bearing user, chained last. Credential checks against it are
    // gated behind IDENTITY_CUTOVER_ENABLED for /login and /settings (ADR-0003
    // Phase 3); org-login, complete-org-login, switch-school, and
    // availableSchools (C13) consult it unconditionally.
    provisionOrganizations()
      .then(() => provisionMemberships())
      .then(() => provisionIdentities())
      .catch(err => console.error('[provisionOrganizations/provisionMemberships/provisionIdentities] Unhandled error:', err));

    // Lesson coverage reminder cron jobs (Friday + Saturday)
    try {
      const { startLessonReminders } = require('./utils/lesson-reminders');
      startLessonReminders();
    } catch (err) {
      console.error('[lesson-reminders] Failed to start:', err.message);
    }

    // Billing cron — auto-snapshot on term start dates (daily 06:00 Kenya)
    try {
      const { startBillingCron } = require('./utils/billing-cron');
      startBillingCron();
    } catch (err) {
      console.error('[billing-cron] Failed to start:', err.message);
    }

    // Demo lifecycle cron — notices, expiry, purge (hourly)
    try {
      const { startDemoCron } = require('./utils/demo-cron');
      startDemoCron();
    } catch (err) {
      console.error('[demo-cron] Failed to start:', err.message);
    }

    // Subscription expiry reminders (daily; 30/14/7/1/0 days)
    try {
      const { startPlanCron } = require('./utils/plan-cron');
      startPlanCron();
    } catch (err) {
      console.error('[plan-cron] Failed to start:', err.message);
    }

    // Nightly backup cron — full school data export to disk (daily 02:00 Kenya)
    try {
      const { startBackupCron } = require('./utils/backup-cron');
      startBackupCron();
    } catch (err) {
      console.error('[backup-cron] Failed to start:', err.message);
    }

    // Job queue worker (C11 Phase 1 / ADR-0006) — every minute, retries
    // due jobs with backoff. require('./services/audit') first as
    // explicit, self-documenting insurance that its 'security_alert_webhook'
    // handler is registered before the worker can claim one (already true
    // transitively via route-mounting order, but not relied on implicitly).
    try {
      require('./services/audit');
      const { startQueueWorker } = require('./utils/job-queue');
      startQueueWorker();
    } catch (err) {
      console.error('[job-queue] Failed to start:', err.message);
    }

    // Notification digest cron — daily batch email for events a school has
    // configured as 'daily_digest' instead of immediate (notif-settings.js).
    try {
      const { startNotificationDigestCron } = require('./utils/notification-digest-cron');
      startNotificationDigestCron();
    } catch (err) {
      console.error('[notification-digest-cron] Failed to start:', err.message);
    }

    // Smart-alert cron — daily attendance threshold checks (<80%), routed
    // through the existing notification dispatch. Overdue fees stay with the
    // invoice-overdue cron below; missing marks is deferred until it can be
    // scoped to a class/subject.
    try {
      const { startSmartAlertCron } = require('./utils/smart-alert-cron');
      startSmartAlertCron();
    } catch (err) {
      console.error('[smart-alert-cron] Failed to start:', err.message);
    }

    // Wrapped end-of-term cron — once a term's last teaching day has passed
    // (Settings → School → Academic Years) and reports are published, each
    // ready deck is built once and the wrapped_ready notice is sent
    // (utils/wrapped-cron.js; daily 22:00 Nairobi).
    try {
      const { startWrappedCron } = require('./utils/wrapped-cron');
      startWrappedCron();
    } catch (err) {
      console.error('[wrapped-cron] Failed to start:', err.message);
    }

    // Invoice overdue reminder cron — daily sweep across all schools for
    // unpaid invoices past their due date (notif-settings.js's invoice_overdue).
    try {
      const { startInvoiceOverdueCron } = require('./utils/invoice-overdue-cron');
      startInvoiceOverdueCron();
    } catch (err) {
      console.error('[invoice-overdue-cron] Failed to start:', err.message);
    }

    // Attendance summary cron — daily end-of-day rollup to admin/principal
    // staff for schools with attendance marked that day (notif-settings.js's
    // attendance_summary).
    try {
      const { startAttendanceSummaryCron } = require('./utils/attendance-summary-cron');
      startAttendanceSummaryCron();
    } catch (err) {
      console.error('[attendance-summary-cron] Failed to start:', err.message);
    }

    // Smart Reminders — one hourly tick; each rule fires in the school's own
    // local hour (utils/smart-reminders.js) and is idempotent per window.
    try {
      const { startSmartRemindersCron } = require('./utils/smart-reminders-cron');
      startSmartRemindersCron();
    } catch (err) {
      console.error('[smart-reminders] Failed to start:', err.message);
    }

    // Weekly Student Snapshot cron — hourly UTC tick, generates each
    // school's digest once it's Saturday 13:00-or-later in that school's
    // OWN local timezone (the first genuinely per-school-timezone-aware
    // cron in this codebase — see weekly-snapshot-cron.js's header).
    try {
      const { startWeeklySnapshotCron } = require('./utils/weekly-snapshot-cron');
      startWeeklySnapshotCron();
    } catch (err) {
      console.error('[weekly-snapshot-cron] Failed to start:', err.message);
    }
  });
}

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[shutdown] ${signal} received; closing HTTP server and password workers`);
  const force = setTimeout(() => process.exit(1), 10_000);
  force.unref();
  try {
    await closePool();
    if (server) await new Promise(resolve => server.close(resolve));
    await require('mongoose').disconnect();
    clearTimeout(force);
    process.exit(0);
  } catch (err) {
    console.error('[shutdown] failed:', err.message);
    process.exit(1);
  }
}

/* Signal handlers are boot-only: a test or CLI require of this module must
   not install process-wide exit handlers. */
if (IS_MAIN) {
  process.on('SIGTERM', () => { shutdown('SIGTERM').catch(() => process.exit(1)); });
  process.on('SIGINT', () => { shutdown('SIGINT').catch(() => process.exit(1)); });
}

/* Exported so the middleware stack — including the global error handler's
   client-status classification above — can be driven by supertest without
   binding a port, calling start() or running the startup migrations.
   Requiring this module still evaluates its module-level requires (the route
   files and the services they wire into the stack), so their own setup runs
   exactly as before; what stays tied to the real entry point (`node
   server/index.js`, `npm start` — both run this file as main) is
   monitoring.init, telemetry.init, the SIGTERM/SIGINT handlers, and the
   listen, cron and migration work inside start() and its callbacks. */
module.exports = { app, start, errorHandler };

if (IS_MAIN) {
  start().catch(err => { console.error('Failed to start:', err); process.exit(1); });
}
