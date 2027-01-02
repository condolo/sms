/* ============================================================
   Platform Admin Routes — YOUR private dashboard API
   Protected by X-Platform-Key header (not school JWT)
   ============================================================ */
const express    = require('express');
const crypto     = require('crypto');
const mongoose   = require('mongoose');
const bcrypt     = require('bcryptjs');
const jwt        = require('jsonwebtoken');
const { v4: uuidv4 } = require('uuid');
const rateLimit  = require('express-rate-limit');
const { platformSession, requireOwnerTier, requirePlatformCapability, invalidateOperatorCache } = require('../middleware/auth');
const { invalidatePlanCache } = require('../middleware/plan');
const { invalidatePermCache }  = require('../middleware/rbac');
const { withFinanceSubGrants } = require('../middleware/explicit-sub');
const { revokeUserTokens, revokeIdentityTokens } = require('../utils/token-version');
const AuditService      = require('../services/audit');
const { clientIp }      = require('../utils/client-ip');
const SessionService    = require('../services/sessionService');
const { sign } = require('../utils/jwt');
const { issueCsrfCookie, clearCsrfCookie, PLATFORM_CSRF_COOKIE_NAME } = require('../utils/csrf');
const email    = require('../utils/email');
const errorAlerts = require('../utils/error-alerts');
/* The canonical demo rule. This file used to carry three hand-written
   copies of it (a slug list here, an inline id check there, a
   hand-rolled query filter elsewhere), and each one disagreed with the
   shared rule in utils/demo.js about what counts as a demo. */
const demo     = require('../utils/demo');
const publicSchoolCache = require('../utils/public-school-cache');
const { dispatchNotification } = require('../utils/notify-dispatch');
const { tenantModel, platformModel } = require('../utils/tenant-model');
const { appUrl, RAW_APP_URL, APP_URL } = require('../utils/app-url');
const { provisionOrganizationForSchool } = require('../utils/provision-organizations');
const { provisionMembershipForUser } = require('../utils/provision-memberships');
const { provisionIdentityForUser } = require('../utils/provision-identities');
const { MODULE_REGISTRY } = require('../config/moduleRegistry');
const {
  CAPABILITIES,
  CAPABILITY_GROUPS,
  TEMPLATES,
  LEGACY_TIER_TEMPLATE,
  resolveCapabilities,
} = require('../config/platformCapabilities');
const {
  generateInviteToken,
  hashInviteToken,
  inviteExpiryFrom,
  escalationViolations,
  projectedCapabilities,
  isOwner,
  parseOperatorInput,
} = require('../services/platformOperators');
const { SYSTEM_ROLES } = require('../utils/role-validation');
const referralService = require('../services/referralService');
const { encrypt } = require('../utils/platformSecrets');
const { resetFirebaseAdmin } = require('../utils/firebase');

const router = express.Router();

/* ── Platform Settings (public GET — no auth required) ───────── */
/* GET /api/platform/settings — public read for landing page, etc. */
router.get('/settings', async (req, res) => {
  try {
    const Settings = _model('platform_settings');
    const doc = await Settings.findOne({ id: 'global' }).lean();
    // Return safe public subset (no internal fields)
    const settings = doc || {};
    return res.json({
      platformName:   settings.platformName   || 'Msingi',
      tagline:        settings.tagline        || 'The Digital Operating System for Modern Schools.',
      logoUrl:        settings.logoUrl        || null,
      faviconUrl:     settings.faviconUrl     || null,
      primaryColor:   settings.primaryColor   || '#4f46e5',
      contactEmail:   settings.contactEmail   || 'support@msingi.io',
      contactPhone:   settings.contactPhone   || '+254 739 375 706',
      socialLinks:    settings.socialLinks    || {},
      firebaseConfigured: Boolean(settings.firebaseServiceAccountEnc),
      firebaseProjectId: settings.firebaseProjectId || null,
      /* Platform SMTP (schools with no SMTP of their own). The password is
         NEVER returned - only whether one is saved. */
      smtpConfigured: Boolean(settings.smtpHost && settings.smtpUser && settings.smtpPassEnc),
      smtpHost:       settings.smtpHost       || null,
      smtpPort:       settings.smtpPort       || 587,
      smtpSecure:     !!settings.smtpSecure,
      smtpUser:       settings.smtpUser       || null,
      smtpFrom:       settings.smtpFrom       || null,
      smtpFromName:   settings.smtpFromName   || null,
      smtpPassSaved:  Boolean(settings.smtpPassEnc),
      updatedAt:      settings.updatedAt      || null,
    });
  } catch (err) {
    console.error('[platform/settings GET]', err);
    res.status(500).json({ error: err.message });
  }
});

/* ── Landing page CMS — public GET (no platform key) ─────────── */
router.get('/landing-content', async (req, res) => {
  try {
    const LC  = _model('landing_content');
    const doc = await LC.findOne({ id: 'global' }).lean();
    res.setHeader('Cache-Control', 'public, max-age=60');
    return res.json({ success: true, data: doc?.content || null });
  } catch (err) {
    console.error('[platform/landing-content GET]', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

/* ── Platform admin authentication ──────────────────────────
   Login / logout are public (no platformSession required).
   All routes BELOW router.use(platformSession) are protected.
   ─────────────────────────────────────────────────────────── */

// 5 failed attempts per IP per 15 min — only counts failures
const _loginLimiter = rateLimit({
  windowMs:               15 * 60 * 1000,
  max:                    5,
  standardHeaders:        true,
  legacyHeaders:          false,
  skipSuccessfulRequests: true,
  message: { success: false, error: { code: 'RATE_LIMIT', message: 'Too many failed login attempts. Please wait 15 minutes before trying again.' } },
});

/* POST /api/platform/auth/login
   Security Baseline Register, PLAT-01 — this used to check ONE shared
   username/password pair from env vars, with no per-operator identity
   at all: the resulting session was a bare boolean (req.platformAdmin
   = true), and every audit entry for every platform action, by every
   person who ever used that one credential, was hardcoded to the
   literal actor {userId:'platform', role:'platform', email:null} —
   Msingi itself could not tell which of its own staff did something,
   even internally (PLAT-04).

   Now checks the platform_operators collection first — real, named,
   individually-revocable accounts with a tier (support: read-only;
   owner: full access, enforced by requireOwnerTier below). The legacy
   env-var credential still works, but ONLY as a bootstrap path: the
   moment a single active operator exists in platform_operators, the
   env-var path stops being checked at all, permanently — see the
   bootstrap-safety comment further down. Run
   scripts/create-platform-operator.js to create the first (owner-tier)
   operator; there is no live MongoDB in this environment, so that
   script has not been run against production from here — the env-var
   credential keeps working exactly as before until it is. */
router.post('/auth/login', _loginLimiter, async (req, res) => {
  const { username, password } = req.body || {};
  const secret = process.env.PLATFORM_JWT_SECRET || '';

  if (!secret) {
    console.error('[platform/login] Missing env var: PLATFORM_JWT_SECRET');
    return res.status(503).json({ success: false, error: { code: 'MISCONFIGURED', message: 'Platform admin credentials are not configured on this server.' } });
  }
  if (!username || !password) {
    return res.status(401).json({ success: false, error: { code: 'INVALID_CREDENTIALS', message: 'Username and password are required.' } });
  }

  const loginEmail = username.trim().toLowerCase();
  const Operators  = _model('platform_operators');

  // Bootstrap-safety: the legacy env-var path is only ever consulted when
  // NO operator exists yet — once the first one is created, this branch is
  // structurally unreachable, with no separate "now delete the old code"
  // deployment step required. Checked before the operator lookup so an
  // empty collection never even attempts a (guaranteed-empty) query below.
  const anyOperatorExists = await Operators.exists({ isActive: true });

  if (!anyOperatorExists) {
    const expectedUser = process.env.PLATFORM_ADMIN_USER      || '';
    const passHash     = process.env.PLATFORM_ADMIN_PASS_HASH || '';
    if (!expectedUser || !passHash) {
      console.error('[platform/login] No platform operators exist yet, and PLATFORM_ADMIN_USER/PLATFORM_ADMIN_PASS_HASH are also unset.');
      return res.status(503).json({ success: false, error: { code: 'MISCONFIGURED', message: 'Platform admin credentials are not configured on this server.' } });
    }

    // Constant-time username comparison (pad to same length to avoid length oracle)
    const uBuf  = Buffer.from(username.trim());
    const eBuf  = Buffer.from(expectedUser);
    const len   = Math.max(uBuf.length, eBuf.length, 1);
    const uPad  = Buffer.concat([uBuf, Buffer.alloc(len - uBuf.length)]);
    const ePad  = Buffer.concat([eBuf, Buffer.alloc(len - eBuf.length)]);
    const userMatch = crypto.timingSafeEqual(uPad, ePad) && uBuf.length === eBuf.length;
    const passMatch = await bcrypt.compare(password, passHash); // inherently constant-time

    if (!userMatch || !passMatch) {
      AuditService.log({ action: 'platform.login.failed', actor: { userId: 'platform', role: 'platform', email: null }, schoolId: null, target: { type: 'platform', id: null, label: 'platform-admin' }, details: { attemptedUser: (username || '').slice(0, 32), authPath: 'legacy-env-credential' }, req });
      return res.status(401).json({ success: false, error: { code: 'INVALID_CREDENTIALS', message: 'Invalid username or password.' } });
    }

    const token = jwt.sign({ sub: 'platform-admin' }, secret, { expiresIn: '2h' });
    res.cookie('platform_token', token, { httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'strict', maxAge: 2 * 60 * 60 * 1000 });
    issueCsrfCookie(res, 2 * 60 * 60 * 1000, PLATFORM_CSRF_COOKIE_NAME);
    AuditService.log({ action: 'platform.login.success', actor: { userId: 'platform', role: 'platform', email: null }, schoolId: null, target: { type: 'platform', id: null, label: 'platform-admin' }, details: { authPath: 'legacy-env-credential' }, req });
    return res.json({ success: true });
  }

  // Named-operator path.
  const operator = await Operators.findOne({ email: loginEmail, isActive: true }).lean();
  const passMatch = operator ? await bcrypt.compare(password, operator.passwordHash) : await bcrypt.compare(password, '$2a$10$invalidinvalidinvalidinvalidinvalidinvalidinvalidinvali'); // dummy hash — keeps timing similar whether or not the email matched, same principle as the legacy path's constant-time compare

  if (!operator || !passMatch) {
    AuditService.log({ action: 'platform.login.failed', actor: { userId: 'platform', role: 'platform', email: null }, schoolId: null, target: { type: 'platform', id: null, label: 'platform-admin' }, details: { attemptedUser: (username || '').slice(0, 64), authPath: 'operator' }, req });
    return res.status(401).json({ success: false, error: { code: 'INVALID_CREDENTIALS', message: 'Invalid username or password.' } });
  }

  const token = jwt.sign({ sub: 'platform-operator', operatorId: operator.id, name: operator.name, email: operator.email, tier: operator.tier, template: operator.template || null }, secret, { expiresIn: '2h' });
  res.cookie('platform_token', token, { httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'strict', maxAge: 2 * 60 * 60 * 1000 });
  issueCsrfCookie(res, 2 * 60 * 60 * 1000, PLATFORM_CSRF_COOKIE_NAME);
  await Operators.updateOne({ id: operator.id }, { $set: { lastLoginAt: new Date().toISOString() } });

  AuditService.log({ action: 'platform.login.success', actor: { userId: operator.id, role: `platform_${operator.tier}`, email: operator.email }, schoolId: null, target: { type: 'platform', id: null, label: 'platform-admin' }, details: { authPath: 'operator', tier: operator.tier }, req });
  return res.json({ success: true });
});

/* POST /api/platform/auth/logout */
router.post('/auth/logout', (req, res) => {
  res.clearCookie('platform_token', { httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'strict' });
  clearCsrfCookie(res, PLATFORM_CSRF_COOKIE_NAME);
  return res.json({ success: true });
});

/* ════════════════════════════════════════════════════════════
   GOOGLE OAUTH 2.0 for the platform console (no passport.js — native
   fetch, mirroring the school-side /api/auth/google flow in auth.js).

   Flow: GET /google → accounts.google.com → GET /google/callback →
   operator matched by the Google profile's email against
   platform_operators → issues a short-lived single-use exchange code →
   redirects to /platform?code=<30s code>. The console then POSTs the
   code to /auth/google/exchange, which mints the platform_token cookie.
   The operator is NOT auto-created (unlike the school side): an unknown
   Google email is a 404, because a platform account is a deliberate
   invite (see POST /operators/invite), not open registration.

   Reuses the school-side GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET. The
   Google OAuth client's authorized redirect URIs must include
   <PUBLIC_URL>/api/platform/google/callback.

   Required env vars: GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET,
   PLATFORM_JWT_SECRET, and either PUBLIC_URL (preferred) or APP_URL —
   the callback redirect URI is the host the Google client was registered
   with, which is the public URL.
   ══════════════════════════════════════════════════════════ */
const _platformGoogleCodes = new Map();
function _platformIssueGoogleCode(token) {
  const code = crypto.randomBytes(32).toString('hex'); // 64-char hex, CSPRNG
  _platformGoogleCodes.set(code, { token, expiresAt: Date.now() + 30_000 });
  for (const [k, v] of _platformGoogleCodes) {
    if (v.expiresAt <= Date.now()) _platformGoogleCodes.delete(k);
  }
  return code;
}
/* The platform console lives at the deployment's base path, so the
   redirect target (and the OAuth redirect_uri) is the PUBLIC_URL, NOT
   appUrl() — appUrl() is where invite links point, but the OAuth client
   is registered against the public host. We import RAW_APP_URL / APP_URL
   from app-url.js (the single source of truth) rather than reading the
   env var here, because the app-url test forbids any second env read
   outside that module. */
function _platformPublicBase() {
  return (process.env.PUBLIC_URL || RAW_APP_URL || APP_URL).replace(/\/+$/, '');
}
/* True only for Google-hosted profile pictures (lh3/lh4 etc. on
   googleusercontent.com). Keeps a hostile or unexpected userinfo payload
   from persisting an arbitrary <img src> that the console would then load
   cross-origin on every render. */
function _platformIsGooglePictureUrl(url) {
  if (typeof url !== 'string' || !url) return false;
  try {
    const u = new URL(url);
    if (u.protocol !== 'https:' || u.username || u.password) return false;
    return /(^|\.)googleusercontent\.com$/i.test(u.hostname);
  } catch { return false; }
}

/* GET /api/platform/auth/google — PUBLIC (must precede the
   router.use(platformSession) gate below). Redirects to Google. */
router.get('/auth/google', (req, res) => {
  const clientId = process.env.GOOGLE_CLIENT_ID;
  if (!clientId) {
    return res.status(503).json({ success: false, error: { code: 'GOOGLE_NOT_CONFIGURED', message: 'Google sign-in is not enabled on this server.' } });
  }
  const base = _platformPublicBase();
  const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  url.searchParams.set('client_id',     clientId);
  url.searchParams.set('redirect_uri',  `${base}/api/platform/auth/google/callback`);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope',         'openid email profile');
  url.searchParams.set('access_type',   'online');
  url.searchParams.set('prompt',        'select_account');
  res.redirect(url.toString());
});

/* GET /api/platform/auth/google/callback — PUBLIC. Exchanges the Google
   auth code, resolves the operator by email, and redirects back to the
   console with a single-use exchange code (never the JWT). */
router.get('/auth/google/callback', async (req, res) => {
  const clientId     = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
  const base         = _platformPublicBase();

  if (!clientId || !clientSecret) {
    return res.redirect(`${base}/platform?error=google_not_configured`);
  }

  const { code, error: oauthError } = req.query;
  if (oauthError || !code) {
    return res.redirect(`${base}/platform?error=google_denied`);
  }

  try {
    const redirectUri = `${base}/api/platform/auth/google/callback`;
    const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code, client_id: clientId, client_secret: clientSecret,
        redirect_uri: redirectUri, grant_type: 'authorization_code',
      }),
    });
    const tokens = await tokenRes.json();
    if (!tokens.access_token) throw new Error('No access token from Google');

    const profileRes = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
      headers: { Authorization: `Bearer ${tokens.access_token}` },
    });
    const profile = await profileRes.json();
    const { email, name, picture } = profile;
    if (!email) throw new Error('No email in Google profile');

    /* Match by email (case-insensitive, same convention as the password
       login path). Invited-but-not-yet-activated operators are rejected
       with a distinct error so the console can tell them to finish the
       invite instead of guessing a password. */
    const Operators = _model('platform_operators');
    const operator  = await Operators.findOne({ email: email.toLowerCase(), isActive: true }).lean();

    if (!operator) {
      return res.redirect(`${base}/platform?error=not_an_operator`);
    }

    const secret = process.env.PLATFORM_JWT_SECRET || '';
    if (!secret) {
      console.error('[platform/google/callback] Missing env var: PLATFORM_JWT_SECRET');
      return res.redirect(`${base}/platform?error=google_not_configured`);
    }

    const token = jwt.sign(
      { sub: 'platform-operator', operatorId: operator.id, name: operator.name, email: operator.email, tier: operator.tier, template: operator.template || null },
      secret,
      { expiresIn: '2h' },
    );
    const xCode = _platformIssueGoogleCode(token);

    /* Keep the operator's display name + avatar in sync with the Google
       profile — the "profile" scope already returns both (see the
       /auth/google scope list above), and Google is the source of truth
       for its own users. Only the Google-hosted avatar (an
       *\.googleusercontent.com URL) is stored: an arbitrary URL persisted
       from here would be loaded cross-origin by the console on every
       /platform render, so a non-Google host is dropped rather than
       rendered (the CSP img-src whitelist in server/index.js agrees). */
    const now = new Date().toISOString();
    const $set = { lastLoginAt: now };
    if (typeof name === 'string' && name.trim()) $set.name = name.trim();
    if (_platformIsGooglePictureUrl(picture)) $set.picture = picture;
    await Operators.updateOne({ id: operator.id }, { $set });
    invalidateOperatorCache(operator.id); // the 30s live cache would hide this

    AuditService.log({
      action: 'platform.login.success',
      actor: { userId: operator.id, role: `platform_${operator.tier}`, email: operator.email },
      schoolId: null,
      target: { type: 'platform', id: null, label: 'platform-admin' },
      details: { authPath: 'google', tier: operator.tier },
      req,
    });
    res.redirect(`${base}/platform?code=${xCode}`);
  } catch (err) {
    /* err.message only — the full error object (or its stack) can carry
       an access token / profile email pulled from Google's userinfo, which
       a prod log stream would retain long after this request is over. */
    console.error('[platform/google/callback]', err.message);
    res.redirect(`${base}/platform?error=google_failed`);
  }
});

/* POST /api/platform/auth/google/exchange — PUBLIC. The console calls this
   with the single-use code from the callback redirect; it mints the
   platform_token + CSRF cookies exactly like the password login does, so
   the rest of the console (CSRF double-submit, capability gating) works
   unchanged. Mirrors the school-side authLimiter (10/15min per IP): the
   30s single-use code Map already defeats replay, but an unbounded POST
   budget would let a single IP burn through fresh codes (or probe the
   cookie shape) far faster than a human operator could click. */
const _googleExchangeLimiter = rateLimit({
  windowMs:        15 * 60 * 1000,
  max:             10,
  standardHeaders: true,
  legacyHeaders:   false,
  message: { success: false, error: { code: 'RATE_LIMIT', message: 'Too many sign-in attempts. Please wait 15 minutes before trying again.' } },
});

router.post('/auth/google/exchange', _googleExchangeLimiter, async (req, res) => {
  try {
    const { code } = req.body || {};
    if (!code || typeof code !== 'string') {
      return res.status(400).json({ success: false, error: { code: 'BAD_REQUEST', message: 'Exchange code required.' } });
    }
    const entry = _platformGoogleCodes.get(code);
    _platformGoogleCodes.delete(code); // single-use, delete regardless of outcome
    if (!entry) {
      return res.status(410).json({ success: false, error: { code: 'EXCHANGE_GONE', message: 'Exchange code not found or already used.' } });
    }
    if (entry.expiresAt < Date.now()) {
      return res.status(410).json({ success: false, error: { code: 'EXCHANGE_EXPIRED', message: 'Exchange code expired. Please sign in again.' } });
    }
    res.cookie('platform_token', entry.token, { httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'strict', maxAge: 2 * 60 * 60 * 1000 });
    issueCsrfCookie(res, 2 * 60 * 60 * 1000, PLATFORM_CSRF_COOKIE_NAME);
    return res.json({ success: true });
  } catch (err) {
    console.error('[platform/google/exchange]', err);
    return res.status(500).json({ success: false, error: { code: 'INTERNAL', message: err.message } });
  }
});

/* POST /api/platform/auth/accept-invite — PUBLIC.
   A team member invited via POST /operators/invite lands here from the
   emailed link with a token and their chosen password. The token is
   single-use and expiring; only its SHA-256 hash was ever stored, so a
   leaked database row does not yield a working invite link. Setting the
   password activates the account, which is also the moment the legacy
   env-var bootstrap credential stops working (see the login route). */
const _acceptInviteLimiter = rateLimit({
  windowMs:        15 * 60 * 1000,
  max:             10,
  standardHeaders: true,
  legacyHeaders:   false,
  message: { success: false, error: { code: 'RATE_LIMIT', message: 'Too many attempts. Please wait 15 minutes.' } },
});

router.post('/auth/accept-invite', _acceptInviteLimiter, async (req, res) => {
  try {
    const secret = process.env.PLATFORM_JWT_SECRET || '';
    if (!secret) return res.status(503).json({ success: false, error: { code: 'MISCONFIGURED', message: 'Platform admin is not configured on this server.' } });

    const { token, password } = req.body || {};
    if (!token || !password) {
      return res.status(400).json({ success: false, error: { code: 'BAD_REQUEST', message: 'A token and a new password are required.' } });
    }
    if (String(password).length < 8) {
      return res.status(400).json({ success: false, error: { code: 'WEAK_PASSWORD', message: 'Password must be at least 8 characters.' } });
    }

    const Operators = _model('platform_operators');
    const operator = await Operators.findOne({ inviteTokenHash: hashInviteToken(token) }).lean();
    if (!operator || operator.status !== 'invited') {
      return res.status(400).json({ success: false, error: { code: 'INVALID_INVITE', message: 'This invite is invalid or has already been used.' } });
    }
    if (operator.inviteExpiresAt && new Date(operator.inviteExpiresAt) < new Date()) {
      return res.status(400).json({ success: false, error: { code: 'INVITE_EXPIRED', message: 'This invite has expired. Ask a team owner to send a new one.' } });
    }

    const passwordHash = await bcrypt.hash(String(password), 12);
    const now = new Date().toISOString();
    await Operators.updateOne({ id: operator.id }, {
      $set: {
        passwordHash,
        status: 'active',
        isActive: true,
        inviteTokenHash: null,
        inviteExpiresAt: null,
        updatedAt: now,
      },
    });
    invalidateOperatorCache(operator.id);

    const session = jwt.sign(
      { sub: 'platform-operator', operatorId: operator.id, name: operator.name, email: operator.email, tier: operator.tier, template: operator.template || null },
      secret,
      { expiresIn: '2h' }
    );
    res.cookie('platform_token', session, { httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'strict', maxAge: 2 * 60 * 60 * 1000 });
    issueCsrfCookie(res, 2 * 60 * 60 * 1000, PLATFORM_CSRF_COOKIE_NAME);

    await Operators.updateOne({ id: operator.id }, { $set: { lastLoginAt: now } });
    AuditService.log({
      action: 'platform.operator.invite_accepted',
      actor: { userId: operator.id, role: `platform_${operator.tier}`, email: operator.email },
      schoolId: null,
      target: { type: 'platform_operator', id: operator.id, label: operator.email },
      details: { template: operator.template || null },
      req,
    });

    return res.json({ success: true, operator: { id: operator.id, name: operator.name, email: operator.email, tier: operator.tier, template: operator.template || null } });
  } catch (err) {
    console.error('[platform/accept-invite]', err);
    return res.status(500).json({ success: false, error: { code: 'INTERNAL', message: err.message } });
  }
});

// All routes below require a valid platform session cookie
router.use(platformSession);

// Security Baseline Register, PLAT-01 (extended) — every route below is
// gated on a *capability* rather than a binary tier. The mapping lives in
// server/config/platformCapabilities.js (POLICY) — one table, one place to
// read what each operator role may do. A route with no POLICY entry keeps
// the historical behaviour (GET allowed, everything else owner-only), so a
// newly added route is never accidentally opened up.
//
// The typeof guard exists only for unit tests that replace the whole
// middleware/auth module with a stub carrying platformSession but not this
// newer export — without it, router.use(undefined) throws at import time.
// A real server always has it; the fallback is exactly the pre-capability
// gate (GET allowed, everything else owner), so the stub keeps its old
// meaning rather than silently opening up.
router.use(typeof requirePlatformCapability === 'function'
  ? requirePlatformCapability
  : ((req, res, next) => (req.method === 'GET' ? next() : requireOwnerTier(req, res, next))));

// Was a locally duplicated model factory missing the `id: false` schema
// option the canonical one (server/utils/model.js) carries — that option
// disables Mongoose's default `id` virtual, which otherwise silently
// discards a real `id` field. Found live via academic_years (see
// seed-demo.js's comment for the full mechanism); this file touches
// several collections (landing_content, platform_operators,
// platform_settings, system_announcements) not covered by
// ensureIndexes()'s early registration, so it's exactly the kind of
// place that risk should never sit uncovered.
const { _model } = require('../utils/model');

/* Security Baseline Register, PLAT-04 — falls out of PLAT-01 rather than
   being fixed separately: every AuditService.log call in this file used to
   hardcode actor:{userId:'platform',role:'platform',email:null}, so Msingi
   itself could never tell which of its own staff performed a given action,
   even internally. Now attributes to the real, named operator when the
   session has one (req.platformOperator, set by platformSession); falls
   back to the old generic actor only for the legacy shared-credential
   token, which genuinely has no real identity behind it. */
function _platformActor(req) {
  if (req.platformOperator) {
    return { userId: req.platformOperator.id, role: `platform_${req.platformOperator.tier}`, email: req.platformOperator.email };
  }
  return { userId: 'platform', role: 'platform', email: null };
}

/* GET /api/platform/me — who am I, and what may I do?
   Lets the console render only the sections an operator can actually use
   (defence in depth: the server still enforces every call). Any
   authenticated operator may read their own identity and capability set. */
router.get('/me', (req, res) => {
  const caps = Array.isArray(req.platformCaps)
    ? req.platformCaps
    : resolveCapabilities({ tier: req.platformOperatorTier });
  return res.json({
    success: true,
    operator: req.platformOperator
      ? {
          id: req.platformOperator.id,
          name: req.platformOperator.name,
          email: req.platformOperator.email,
          tier: req.platformOperator.tier,
          template: req.platformOperator.template || null,
          picture: req.platformOperator.picture || null,
          // Human-readable role name for the console ("Support agent", not
          // the raw template key "support_agent").
          templateLabel: TEMPLATES[req.platformOperator.template]?.label
            || (req.platformOperator.tier === 'owner' ? 'Owner' : null),
        }
      : { id: 'platform', name: 'Platform Admin', email: null, tier: 'owner', template: 'owner', templateLabel: 'Owner' },
    caps,
  });
});

/* GET /api/platform/schools — list all schools with stats */
router.get('/schools', async (req, res) => {
  try {
    const School  = _model('schools');
    // Projection: only load fields needed for the dashboard list + stats
    // Avoids pulling large fields (logoUrl, branding, email templates) into RAM for every school
    const schools = await School.find({})
      .select('id _id slug name shortName plan planExpiresAt isActive status adminName adminEmail currency currencySymbol trialEnds createdAt primaryColor sections curriculum smtpEnabled smtpLastError smtpLastErrorAt smtpLastSuccessAt')
      .lean();

    const withStats = await Promise.all(schools.map(async s => {
      // lean() docs don't apply Mongoose virtuals, so s.id is the raw stored
      // field (or undefined for schools provisioned before this fix).
      // Fall back to _id.toString() so stats still work for legacy docs.
      const sid = s.id || s._id?.toString();
      // Real customer report: Trinitas showed "372 staff" on this
      // dashboard — confirmed live that `staff` was counting EVERY active
      // `users` login account regardless of role (313 of the 372 were
      // students' own logins, plus parents, plus 58 actual staff). The
      // real staff headcount is the HR staff directory (`teachers`
      // collection — see check-docs' collection reference), not the
      // login-account table those staff happen to also have accounts in.
      // `status !== 'terminated'` matches "currently employed" — on_leave
      // staff still count, a terminated one no longer does.
      const [students, staff] = await Promise.all([
        tenantModel('students', { schoolId: sid }).countDocuments({ schoolId: sid, status: 'active' }),
        tenantModel('teachers', { schoolId: sid }).countDocuments({ schoolId: sid, status: { $ne: 'terminated' } })
      ]);
      return { ...s, _stats: { students, staff } };
    }));

    res.json(withStats);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

/* GET /api/platform/email-failures — recent email failures across schools,
   newest first. `schoolId` scopes to one school. This is how platform ops
   sees that a school's custom SMTP is broken (or that the platform sender
   itself is failing) without waiting for the school to complain. Pairs
   with the per-school smtpLastError* fields now on GET /schools above. */
router.get('/email-failures', async (req, res) => {
  try {
    const filter = req.query.schoolId ? { scope: String(req.query.schoolId) } : {};
    const limit  = Math.min(parseInt(req.query.limit, 10) || 50, 200);
    const rows = await platformModel('email_failures')
      .find(filter)
      .sort({ lastAt: -1 })
      .limit(limit)
      .lean();
    return res.json(rows.map(r => ({
      id:       r.id,
      schoolId: r.schoolId || null,
      subject:  r.subject,
      error:    r.error,
      via:      r.via,
      count:    r.count || 1,
      to:       r.to || null,
      firstAt:  r.firstAt,
      lastAt:   r.lastAt,
    })));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

/* POST /api/platform/schools — provision a new school.
   Optional `organizationId`: adds the school to an EXISTING organization
   instead of the default (a brand-new 1:1 organization, created
   immediately in this same request — no longer deferred to the next
   server restart's backfill job). When targeting an existing org, the
   school's slug is namespaced under the org's slug (e.g. org `green-
   valley` + campus slug `eldoret` → school slug `green-valley-eldoret`)
   so schools sharing an organization are recognizable by URL. */
router.post('/schools', async (req, res) => {
  try {
    const { name, shortName, slug, plan, adminName, adminEmail, adminPassword, currency, timezone, organizationId, referralCode } = req.body;
    if (!name || !slug || !adminEmail || !adminPassword) {
      return res.status(400).json({ error: 'name, slug, adminEmail, adminPassword required' });
    }

    const School = _model('schools');
    const Org    = _model('organizations');

    let org = null;
    let finalSlug = _sanitiseSlug(slug);
    if (organizationId) {
      org = await Org.findOne({ id: organizationId }).select('id slug').lean();
      if (!org) return res.status(404).json({ error: 'Organization not found' });
      finalSlug = _deriveSlugForOrg(org.slug, finalSlug);
    }
    if (!finalSlug) return res.status(400).json({ error: 'Could not derive a valid slug' });

    // Check slug uniqueness (on the final, possibly org-prefixed slug)
    const exists = await School.findOne({ slug: finalSlug }).lean();
    if (exists) return res.status(409).json({ error: `Slug '${finalSlug}' is already taken` });

    // Cross-collection check: schools and organizations are separate slug
    // namespaces with no shared uniqueness constraint. Without this, a new
    // school could be provisioned with a slug that collides with an
    // UNRELATED organization's slug — at which point the 1:1-org upsert
    // below (provisionOrganizationForSchool) throws a duplicate-key error
    // that gets silently swallowed, permanently orphaning the school
    // (organizationId stays null forever; the boot backfill retries the
    // same colliding slug on every restart and fails every time). For a
    // 1:1-genesis org, org.slug === school.slug is the deliberate, by-design
    // steady state (provision-organizations.js:61) — this check only
    // guards against an UNRELATED org, so it excludes the org this school
    // is being explicitly attached to, if any.
    const orgSlugClash = await Org.findOne({ slug: finalSlug, id: { $ne: org?.id || null } }).lean();
    if (orgSlugClash) return res.status(409).json({ error: `Slug '${finalSlug}' is already taken by an organization` });

    const schoolId = `sch_${finalSlug}_${Date.now().toString(36)}`;
    const userId   = `u_${finalSlug}_admin`;

    /* An operator may provision a school that came in through a referral;
       the same invalid-code/self-referral rules apply as public signup. */
    let referralAttribution = null;
    if (referralCode) {
      const resolved = await referralService.resolveAttribution({ code: referralCode, email: adminEmail });
      if (!resolved.ok) return res.status(400).json({ error: resolved.message });
      referralAttribution = { ...resolved.attribution, referralSource: 'platform' };
    }

    // Use raw collection API to bypass Mongoose's `id` virtual, which would
    // silently strip any field named "id" passed to Model.create().
    const db = mongoose.connection.db;

    // Create school record
    const schoolDoc = {
      id: schoolId, slug: finalSlug, name, shortName: shortName || name,
      plan: plan || process.env.BOOTSTRAP_PLAN || 'base', addOns: [], isActive: true,
      currency: currency || 'KES', timezone: timezone || 'Africa/Nairobi',
      organizationId: org ? org.id : null,
      ...(referralAttribution || {}),
      createdAt: new Date().toISOString()
    };
    const insertResult = await db.collection('schools').insertOne(schoolDoc);
    schoolDoc._id = insertResult.insertedId;

    // Create superadmin user
    const hashed = await bcrypt.hash(adminPassword, 12);
    const adminUserDoc = {
      id: userId, schoolId, name: adminName || adminEmail,
      email: adminEmail.toLowerCase(), password: hashed,
      role: 'superadmin', primaryRole: 'superadmin', roles: ['superadmin'],
      isActive: true, createdAt: new Date().toISOString()
    };
    const userInsertResult = await db.collection('users').insertOne(adminUserDoc);
    adminUserDoc._id = userInsertResult.insertedId;

    // Seed essential base records (academic year, role_permissions, etc.)
    await _seedBaseData(schoolId);

    // No existing org targeted — create this school's own 1:1 organization
    // now, synchronously, instead of waiting for the next server restart's
    // backfill job (provisionOrganizations()) to pick it up.
    if (!org) {
      try {
        const newOrg = await provisionOrganizationForSchool(schoolDoc, { Schools: School, Orgs: Org });
        if (newOrg) schoolDoc.organizationId = newOrg.id;
      } catch (err) {
        console.error('[platform/schools POST] immediate org provisioning failed (will self-heal at next restart):', err.message);
      }
    }

    // C8/MR-001 Phase 0 (ADR-0003, Shadow) — non-blocking, self-healing.
    // Every OTHER user-creation call site has this inline hook (users.js,
    // settings.js, onboard.js, students.js, import-export.js, auth.js) —
    // this one didn't, a real gap found via live-DB testing: the school's
    // own admin user, created here via the raw driver, never got an
    // identityId. Beyond the boot backfill eventually catching it, the
    // concrete symptom is that the C9 School Switcher can never appear for
    // this admin (it requires identityId, not just orgId) even when
    // multiSchoolEnabled is later turned on for the org. Placed after the
    // org-attachment block above so provisionIdentityForUser's own fresh
    // schools.organizationId read already resolves correctly.
    try {
      await provisionIdentityForUser(adminUserDoc);
    } catch (err) {
      console.error('[platform/schools POST] identity provisioning failed (will self-heal at next restart):', err.message);
    }

    res.status(201).json({ school: schoolDoc, adminUserId: userId });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

/* GET /api/platform/schools/:id/superadmins — list superadmin accounts for one school.
   A school can validly have 2+ superadmins (co-founders, a client added after
   initial registration, group-level staff acting as school admin, etc.) — this
   is deliberately not capped at one. */
router.get('/schools/:id/superadmins', async (req, res) => {
  try {
    const School = _model('schools');
    const rid = req.params.id;
    const schoolQuery = mongoose.isValidObjectId(rid) ? { $or: [{ _id: rid }, { id: rid }] } : { id: rid };
    const school = await School.findOne(schoolQuery).lean();
    if (!school) return res.status(404).json({ error: 'School not found' });

    // Single, already-resolved school — tenantModel(), not the ratchet-tracked
    // cross-tenant _model() escape hatch (that's reserved for orphans/impersonate,
    // which genuinely must search across every school).
    const User = tenantModel('users', { schoolId: school.id });
    const admins = await User.find({ role: 'superadmin' })
      .select('id name email isActive mustChangePassword createdAt identityId')
      .lean();
    res.json({ superadmins: admins });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

/* POST /api/platform/schools/:id/superadmins — add a superadmin to an EXISTING
   school. Distinct from POST /schools' inline admin creation (that route only
   runs at first provisioning). Before this route existed, the only way to add
   an admin to an already-live school was the self-service "invite" flow
   (users.js/settings.js) — which requires an already-logged-in admin at that
   school. A school that loses its last superadmin (e.g. the 2026-07-21
   orphan-purge incident) had no recovery path except a one-off script. This
   closes that gap generally, not just for that incident. */
router.post('/schools/:id/superadmins', async (req, res) => {
  try {
    const { name, email: rawEmail, password } = req.body || {};
    const email = typeof rawEmail === 'string' ? rawEmail.trim().toLowerCase() : '';
    if (!name || !email) return res.status(400).json({ error: 'name and email are required' });
    if (!/^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/.test(email)) return res.status(400).json({ error: 'Invalid email address' });

    const School = _model('schools');
    const rid = req.params.id;
    const schoolQuery = mongoose.isValidObjectId(rid) ? { $or: [{ _id: rid }, { id: rid }] } : { id: rid };
    const school = await School.findOne(schoolQuery).lean();
    if (!school) return res.status(404).json({ error: 'School not found' });

    const User = tenantModel('users', { schoolId: school.id });

    // {schoolId, email} is DB-uniquely indexed — check first for a clean 409
    // rather than surfacing a raw duplicate-key error.
    const existing = await User.findOne({ email }).lean();
    if (existing) return res.status(409).json({ error: `A user with this email already exists at this school (role: ${existing.role})` });

    const tempPassword = password && String(password).length >= 8 ? String(password) : crypto.randomBytes(9).toString('base64').replace(/[+/=]/g, '').slice(0, 12);
    const hashed = await bcrypt.hash(tempPassword, 12);
    const userId = `u_${school.slug || school.id}_${Date.now().toString(36)}`;

    const db = mongoose.connection.db;
    const userDoc = {
      id: userId, schoolId: school.id, name, email, password: hashed,
      role: 'superadmin', primaryRole: 'superadmin', roles: ['superadmin'],
      isActive: true, mustChangePassword: !password, createdAt: new Date().toISOString(),
    };
    const insertResult = await db.collection('users').insertOne(userDoc);
    userDoc._id = insertResult.insertedId;

    try {
      await provisionIdentityForUser(userDoc);
    } catch (err) {
      console.error('[platform/schools/:id/superadmins] identity provisioning failed (will self-heal at next restart):', err.message);
    }

    await AuditService.log({
      action: 'platform.superadmin_added', actor: _platformActor(req),
      schoolId: school.id, target: { type: 'user', id: userId }, details: { email, schoolName: school.name }, req,
    });

    res.status(201).json({
      user: { id: userId, name, email, role: 'superadmin' },
      // Only returned here, once — the caller (platform admin) is responsible
      // for relaying it securely. Not logged, not stored anywhere in plaintext.
      ...(userDoc.mustChangePassword ? { tempPassword } : {}),
      note: userDoc.mustChangePassword
        ? 'A temporary password was generated. It must be changed on first login.'
        : 'Account created with the provided password.',
    });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

/* POST /api/platform/schools/:id/superadmins/promote — grant superadmin
   to a user who ALREADY has a login at this school, instead of creating
   a brand new account. Distinct from POST /superadmins above (which only
   ever creates a fresh account with a fresh password) — this is the
   "make Jane superadmin too" case, keeping her existing password/history
   intact. A non-superadmin school role can never grant superadmin itself
   (Settings -> Users' assignableRoles deliberately excludes it — see
   SettingsPage.jsx's own comment, "only platform-level"), so this route
   is the one and only place that gap is closed, same as creating a new
   superadmin already was. Body: { email }. */
router.post('/schools/:id/superadmins/promote', async (req, res) => {
  try {
    const rawEmail = req.body?.email;
    // Named targetEmail, not `email` — this file's top-level `email` is the
    // require('../utils/email') module (used below); shadowing it with a
    // local string would silently turn email.sendRoleChanged into a no-op.
    const targetEmail = typeof rawEmail === 'string' ? rawEmail.trim().toLowerCase() : '';
    if (!targetEmail) return res.status(400).json({ error: 'email is required' });

    const School = _model('schools');
    const rid = req.params.id;
    const schoolQuery = mongoose.isValidObjectId(rid) ? { $or: [{ _id: rid }, { id: rid }] } : { id: rid };
    const school = await School.findOne(schoolQuery).lean();
    if (!school) return res.status(404).json({ error: 'School not found' });

    const User = tenantModel('users', { schoolId: school.id });
    const target = await User.findOne({ email: targetEmail }).lean();
    if (!target) {
      return res.status(404).json({ error: `No user with email '${targetEmail}' exists at this school. Use 'Add new superadmin' to create one instead.` });
    }
    if (target.isActive === false) {
      return res.status(409).json({ error: `${targetEmail} is a removed/inactive account. Reactivate it first (Settings → Users → Removed, from within the school) before granting superadmin.` });
    }
    if (target.role === 'superadmin') {
      return res.status(409).json({ error: `${targetEmail} is already a superadmin.` });
    }

    const oldRole = target.role;
    const now = new Date().toISOString();
    const targetId = target.id || target._id?.toString();
    const updateFilter = target.id ? { id: target.id } : { _id: target._id };
    await User.updateOne(updateFilter, {
      $set: { role: 'superadmin', primaryRole: 'superadmin', roles: ['superadmin'], updatedAt: now },
    });

    // Role change must take effect immediately, same as settings.js's own
    // role-change route — otherwise the promotion silently waits out
    // whatever's left of their current 8-hour session.
    try {
      await revokeUserTokens(targetId);
      if (target.identityId) await revokeIdentityTokens(target.identityId);
    } catch (revokeErr) {
      console.warn('[platform/schools/:id/superadmins/promote] token revocation failed (non-fatal):', revokeErr.message);
    }

    await AuditService.log({
      action: 'platform.superadmin_promoted', actor: _platformActor(req),
      schoolId: school.id, target: { type: 'user', id: targetId, label: targetEmail },
      details: { email: targetEmail, oldRole, schoolName: school.name }, req,
    });

    try {
      await email.sendRoleChanged({
        name: target.name || targetEmail, email: targetEmail, schoolName: school.name,
        schoolEmail: school.systemEmail || school.email || '', schoolId: school.id,
        oldRole, newRole: 'superadmin', changedBy: 'Platform Admin',
      });
    } catch (emailErr) {
      console.warn('[platform/schools/:id/superadmins/promote] notification email failed (non-fatal):', emailErr.message);
    }

    res.json({
      user: { id: targetId, name: target.name, email: targetEmail, role: 'superadmin' },
      note: `${target.name || targetEmail} is now a superadmin. They must log in again — their current session was ended.`,
    });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

/* GET /api/platform/schools/:id/roles — the real, non-hardcoded set of
   roles a user at this school could be reassigned to: the shared
   SYSTEM_ROLES constant (the single source of truth every other role-
   assignment path in the app already uses — settings.js's invite/
   update routes, users.js — never duplicated here) plus this specific
   school's own custom roles. Superadmin is deliberately excluded: that
   direction has its own dedicated action (POST .../superadmins/promote)
   with its own ceremony (session end, distinct audit action), not a
   generic role picker. Powers the "Change Role" picker in the
   Superadmins panel — added specifically so demoting the outgoing
   superadmin after promoting a replacement doesn't need a one-off
   database edit each time. */
router.get('/schools/:id/roles', async (req, res) => {
  try {
    const School = _model('schools');
    const rid = req.params.id;
    const schoolQuery = mongoose.isValidObjectId(rid) ? { $or: [{ _id: rid }, { id: rid }] } : { id: rid };
    const school = await School.findOne(schoolQuery).lean();
    if (!school) return res.status(404).json({ error: 'School not found' });

    const customRoles = await tenantModel('custom_roles', { schoolId: school.id })
      .find({ schoolId: school.id }).select('key label').lean();

    res.json({
      systemRoles: [...SYSTEM_ROLES].filter(r => r !== 'superadmin'),
      customRoles: customRoles.map(r => ({ key: r.key, label: r.label })),
    });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

/* POST /api/platform/schools/:id/superadmins/:userId/change-role —
   reassign an existing account (superadmin or otherwise) to a DIFFERENT
   role, keeping the same login/password/history. The gap this closes:
   after promoting a replacement superadmin, the outgoing one had no way
   back to a normal role — Settings -> Users' own role dropdown
   deliberately refuses to touch a superadmin/admin account (see
   SettingsPage.jsx's PROTECTED_ROLES), and nothing on the platform side
   existed either. `role` must be a real system role or this school's
   own custom role (see GET .../roles above) — never 'superadmin' here,
   that direction is POST .../superadmins/promote instead. */
router.post('/schools/:id/superadmins/:userId/change-role', async (req, res) => {
  try {
    const rawRole = req.body?.role;
    const role = typeof rawRole === 'string' ? rawRole.trim() : '';
    if (!role) return res.status(400).json({ error: 'role is required' });
    if (role === 'superadmin') {
      return res.status(400).json({ error: "To grant superadmin, use the 'Promote an existing user' action instead." });
    }

    const School = _model('schools');
    const rid = req.params.id;
    const schoolQuery = mongoose.isValidObjectId(rid) ? { $or: [{ _id: rid }, { id: rid }] } : { id: rid };
    const school = await School.findOne(schoolQuery).lean();
    if (!school) return res.status(404).json({ error: 'School not found' });

    if (!SYSTEM_ROLES.has(role)) {
      const customRole = await tenantModel('custom_roles', { schoolId: school.id })
        .findOne({ schoolId: school.id, key: role }).lean();
      if (!customRole) return res.status(400).json({ error: `'${role}' is not a real role at this school.` });
    }

    const User = tenantModel('users', { schoolId: school.id });
    const target = await User.findOne({ id: req.params.userId }).lean();
    if (!target) return res.status(404).json({ error: 'User not found at this school' });
    if (target.role === role) return res.status(409).json({ error: `${target.email} already has that role.` });

    const oldRole = target.role;
    const now = new Date().toISOString();
    await User.updateOne({ id: target.id }, {
      $set: { role, primaryRole: role, roles: [role], updatedAt: now },
    });

    try {
      await revokeUserTokens(target.id);
      if (target.identityId) await revokeIdentityTokens(target.identityId);
    } catch (revokeErr) {
      console.warn('[platform/schools/:id/superadmins/:userId/change-role] token revocation failed (non-fatal):', revokeErr.message);
    }

    await AuditService.log({
      action: 'platform.user_role_changed', actor: _platformActor(req),
      schoolId: school.id, target: { type: 'user', id: target.id, label: target.email },
      details: { email: target.email, oldRole, newRole: role, schoolName: school.name }, req,
    });

    try {
      await email.sendRoleChanged({
        name: target.name || target.email, email: target.email, schoolName: school.name,
        schoolEmail: school.systemEmail || school.email || '', schoolId: school.id,
        oldRole, newRole: role, changedBy: 'Platform Admin',
      });
    } catch (emailErr) {
      console.warn('[platform/schools/:id/superadmins/:userId/change-role] notification email failed (non-fatal):', emailErr.message);
    }

    res.json({
      user: { id: target.id, name: target.name, email: target.email, role },
      note: `${target.name || target.email} is now ${role.replace(/_/g, ' ')}. They must log in again — their current session was ended.`,
    });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

/* POST /api/platform/schools/:id/superadmins/:userId/reset-password
   Closes the exact gap that motivated this route: a platform admin adds
   a superadmin (above), the one-time temp password is lost before it's
   copied (it's never stored in plaintext anywhere — see that route's
   own comment — so it genuinely cannot be recovered any other way), and
   Impersonate (POST .../impersonate, below) is disabled by default in
   production (ALLOW_IMPERSONATION), so it isn't a reliable fallback
   either. This route sets a new password directly — no login, no
   impersonation, no env flag required.

   Deliberately scoped to role:'superadmin' at THIS school only (not a
   general "reset any user's password by id" tool) — a narrower,
   purpose-built recovery action, not a backdoor. A school admin needing
   to reset a teacher's/other staff's password already has
   settings.js's own POST /users/:id/reset-password for that, from
   inside the school.

   Mirrors settings.js's POST /users/:id/reset-password's full rigor
   (dual-write to the shared identities credential, session revocation,
   audit log, best-effort welcome email) — adapted for the platform-
   admin actor, which has no req.jwtUser (platformSession, not a school
   JWT). Kept consistent with THIS file's own sibling account-creation
   route above for the auto-vs-custom-password / mustChangePassword
   policy, rather than settings.js's differing "never force a re-change"
   policy — the two routes solve different problems (self-service reset
   by a logged-in admin vs. platform-level account recovery) and
   deserve their own policy, not a copy-pasted one. */
router.post('/schools/:id/superadmins/:userId/reset-password', async (req, res) => {
  try {
    const { password } = req.body || {};
    if (password !== undefined && password !== null && password !== '') {
      if (typeof password !== 'string' || password.length < 8) {
        return res.status(400).json({ error: 'Password must be at least 8 characters.' });
      }
    }

    const School = _model('schools');
    const rid = req.params.id;
    const schoolQuery = mongoose.isValidObjectId(rid) ? { $or: [{ _id: rid }, { id: rid }] } : { id: rid };
    const school = await School.findOne(schoolQuery).lean();
    if (!school) return res.status(404).json({ error: 'School not found' });

    // Tenant-scoped to THIS school AND role:superadmin — the combination
    // that keeps this a superadmin-recovery tool, not an arbitrary
    // cross-tenant password-reset endpoint.
    const User = tenantModel('users', { schoolId: school.id });
    const { userId } = req.params;
    const isOid = /^[0-9a-f]{24}$/i.test(userId);
    const userQuery = isOid
      ? { role: 'superadmin', $or: [{ id: userId }, { _id: userId }] }
      : { role: 'superadmin', id: userId };
    const target = await User.findOne(userQuery).lean();
    if (!target) return res.status(404).json({ error: 'Superadmin not found at this school' });

    const newPassword = (password && password.trim())
      ? password.trim()
      : crypto.randomBytes(9).toString('base64').replace(/[+/=]/g, '').slice(0, 12);
    const hash = await bcrypt.hash(newPassword, 12);
    const now  = new Date().toISOString();

    const updateFilter = target.id ? { id: target.id, schoolId: school.id } : { _id: target._id, schoolId: school.id };
    await User.updateOne(updateFilter, {
      $set:   { password: hash, passwordChangedAt: now, updatedAt: now, mustChangePassword: !password },
      $unset: { mustChangePwd: 1 },
    });

    const _resetTargetId = target.id || target._id.toString();

    // C8/MR-001 dual-write + session revocation — same posture as
    // settings.js's reset-password (non-fatal: a stale identities-doc
    // copy or a lingering session is a smaller problem than blocking
    // the whole recovery on it).
    try {
      if (target.identityId) {
        await _model('identities').updateOne(
          { id: target.identityId },
          { $set: { passwordHash: hash, updatedAt: now } }
        );
      }
      await revokeUserTokens(_resetTargetId);
      if (target.identityId) await revokeIdentityTokens(target.identityId);
    } catch (revokeErr) {
      console.error('[platform/schools/:id/superadmins/:userId/reset-password] dual-write/revocation failed (non-fatal):', revokeErr.message);
    }

    await AuditService.log({
      action: 'platform.superadmin_password_reset', actor: _platformActor(req),
      schoolId: school.id, target: { type: 'user', id: _resetTargetId, label: target.email },
      details: { schoolName: school.name }, req,
    });

    /* Best-effort welcome-style email — non-fatal, matches the sibling
       account-creation route's and settings.js's own posture. */
    let emailSent = false;
    try {
      await email.sendWelcomeCredentials({
        email: target.email, name: target.name || target.email,
        schoolName: school.name || 'Your School', schoolEmail: school.systemEmail || school.email || '',
        schoolId: school.id, tempPassword: newPassword, role: target.role, slug: school.slug,
      });
      emailSent = true;
    } catch (emailErr) {
      console.warn('[platform/schools/:id/superadmins/:userId/reset-password] email failed:', emailErr.message);
    }

    res.json({
      user: { id: _resetTargetId, name: target.name, email: target.email },
      // Only returned here, once — never logged, never stored in
      // plaintext, same rule as the account-creation route. Omitted
      // entirely when the caller supplied their own password.
      ...(!password ? { tempPassword: newPassword } : {}),
      emailSent,
      note: !password
        ? 'A new temporary password was generated. It must be changed on first login. Any existing sessions for this account have been signed out.'
        : 'Password updated. Any existing sessions for this account have been signed out.',
    });
  } catch (err) {
    console.error('[platform/schools/:id/superadmins/:userId/reset-password]', err);
    res.status(500).json({ error: err.message });
  }
});

/* GET /api/platform/schools/pending — list schools awaiting approval */
router.get('/schools/pending', async (req, res) => {
  try {
    const School = _model('schools');
    const schools = await School.find({ status: 'pending' }).lean();
    res.json(schools);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

/* POST /api/platform/schools/:id/assign — claim a pending approval.
   The pending-approvals UI addresses schools by Mongo `_id`; fall back to
   the application `id` field so either form works. */
router.post('/schools/:id/assign', async (req, res) => {
  try {
    const School = _model('schools');
    const key = String(req.params.id);
    let filter = null, school = null;
    try { filter = { _id: new mongoose.Types.ObjectId(key) }; school = await School.findOne(filter).lean(); } catch { /* not an ObjectId */ }
    if (!school) { filter = { id: key }; school = await School.findOne(filter).lean(); }
    if (!school) return res.status(404).json({ success: false, error: 'School not found' });

    const { operatorId } = req.body || {};
    let assigneeId = null, assigneeName = null;
    if (operatorId) {
      const operator = await _model('platform_operators').findOne({ id: String(operatorId) }).lean();
      if (!operator) return res.status(404).json({ success: false, error: 'Operator not found' });
      assigneeId = operator.id;
      assigneeName = operator.name || operator.email;
    }

    await School.updateOne(filter, { $set: { assigneeId, assigneeName, updatedAt: new Date().toISOString() } });
    AuditService.log({
      action: 'platform.school.assigned',
      actor: _platformActor(req), schoolId: null,
      target: { type: 'school', id: school.id || key, label: school.name || null },
      details: { assigneeId, assigneeName }, req,
    });
    return res.json({ success: true, assigneeId, assigneeName });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/* GET /api/platform/organizations — list organizations with their member
   schools and rolled-up plan/status stats. */
router.get('/organizations', async (req, res) => {
  try {
    const Org    = _model('organizations');
    const School = _model('schools');

    const [orgs, schools] = await Promise.all([
      Org.find({})
        .select('id name slug status multiSchoolEnabled logoUrl primaryColor tagline loginBgUrl createdAt')
        .sort({ createdAt: -1 }).lean(),
      School.find({})
        .select('id _id organizationId name shortName slug plan isActive status trialEnds')
        .lean(),
    ]);

    const schoolsByOrg = {};
    for (const s of schools) {
      const oid = s.organizationId;
      if (!oid) continue;
      (schoolsByOrg[oid] = schoolsByOrg[oid] || []).push({
        id:        s.id || s._id?.toString(),
        name:      s.name,
        shortName: s.shortName,
        slug:      s.slug,
        plan:      s.plan,
        isActive:  s.isActive,
        status:    s.status,
        trialEnds: s.trialEnds,
      });
    }

    const organizations = orgs.map(o => {
      const memberSchools = schoolsByOrg[o.id] || [];
      const byPlan = {};
      memberSchools.forEach(s => {
        const p = s.plan || 'base';
        byPlan[p] = (byPlan[p] || 0) + 1;
      });
      return {
        id:                  o.id,
        name:                o.name,
        slug:                o.slug,
        status:              o.status,
        multiSchoolEnabled:  !!o.multiSchoolEnabled,
        logoUrl:             o.logoUrl || null,
        primaryColor:        o.primaryColor || null,
        tagline:             o.tagline || null,
        loginBgUrl:          o.loginBgUrl || null,
        createdAt:           o.createdAt,
        schools:             memberSchools,
        _stats: {
          schoolCount: memberSchools.length,
          activeCount: memberSchools.filter(s => s.isActive).length,
          byPlan,
        },
      };
    });

    const unlinkedSchools = schools.filter(s => !s.organizationId).length;

    res.json({ organizations, unlinkedSchools });
  } catch (err) {
    console.error('[platform/organizations GET]', err);
    res.status(500).json({ error: err.message });
  }
});

function _sanitiseSlug(raw) {
  return (raw || '')
    .toLowerCase()
    .replace(/\s+/g, '-')       // spaces become hyphens, not dropped
    .replace(/[^a-z0-9-]/g, '')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .substring(0, 40);
}

/* Namespaces a school's slug under its organization's slug, school first:
   rawSlug 'eldoret' + orgSlug 'green-valley' -> 'eldoret-green-valley'.
   Idempotent — a slug already carrying the suffix isn't double-suffixed. */
function _deriveSlugForOrg(orgSlug, rawSlug) {
  const clean = _sanitiseSlug(rawSlug);
  if (!orgSlug) return clean;
  const suffix = `-${orgSlug}`;
  if (clean.endsWith(suffix)) return clean.substring(0, 60);
  // Truncate the school-specific part, not the org suffix — the suffix
  // must always survive intact so the slug reliably ends with -orgSlug.
  const maxCleanLen = Math.max(1, 60 - suffix.length);
  return `${clean.substring(0, maxCleanLen)}${suffix}`;
}

/* POST /api/platform/organizations — create an organization explicitly.
   multiSchoolEnabled is deliberately never settable here — per
   Constitution §10 Stage 3, that flag means "auth begins reading
   Memberships", a capability that doesn't exist yet (gated behind D-001).
   This route only creates the Organization entity itself — grouping
   schools for admin/reporting visibility, not enabling multi-school
   login or switching. */
router.post('/organizations', async (req, res) => {
  try {
    const { name, slug, logoUrl, primaryColor, tagline } = req.body;
    if (!name || !name.trim()) {
      return res.status(400).json({ error: 'name is required' });
    }

    const finalSlug = _sanitiseSlug(slug || name);
    if (!finalSlug) {
      return res.status(400).json({ error: 'Could not derive a valid slug from the name/slug provided' });
    }

    const Org    = _model('organizations');
    const School = _model('schools');
    const exists = await Org.findOne({ slug: finalSlug }).select('id').lean();
    if (exists) {
      return res.status(409).json({ error: `Slug '${finalSlug}' is already taken by another organization` });
    }

    // Cross-collection check: this route creates a standalone organization
    // ahead of attaching any school to it (see header comment) — unlike a
    // 1:1-genesis org, there is no legitimate reason for a freshly created
    // org here to share a slug with an existing school. Prevents the same
    // silent-orphan hazard described in POST /schools's matching check.
    const schoolSlugClash = await School.findOne({ slug: finalSlug }).lean();
    if (schoolSlugClash) {
      return res.status(409).json({ error: `Slug '${finalSlug}' is already taken by a school` });
    }

    const now = new Date().toISOString();
    const org = {
      id:                  `org_${crypto.randomUUID()}`,
      name:                name.trim(),
      slug:                finalSlug,
      status:              'active',
      multiSchoolEnabled:  false,   // opt-in later — platform-admin only (Constitution §10 Stage 3)
      // Branding is optional and additive — org-level fields, distinct from
      // a school's own branding. Not yet consumed by anything (see
      // ADR-0007's future public org-info endpoint); safe to leave null.
      logoUrl:             logoUrl || null,
      primaryColor:        primaryColor || null,
      tagline:             tagline || null,
      createdBy:           'platform-admin',
      createdAt:           now,
      updatedAt:           now,
    };
    await Org.create(org);

    res.status(201).json({ organization: org });
  } catch (err) {
    console.error('[platform/organizations POST]', err);
    res.status(500).json({ error: err.message });
  }
});

/* POST /api/platform/organizations/:id/director — create a read-only,
   cross-school "Group Director/CEO" account for this organization. Unlike
   a per-school superadmin, this role's whole point is NOT caring about any
   one school's settings — it lands on a merged, org-wide analytics view
   (GET /api/analytics/group) and automatically sees every school in this
   org, including ones added to the org later, with no per-school account
   or grant needed per school.

   The account still needs exactly one "anchor" school to hold its users
   doc (login is per-school-JWT, same mechanism as every other role) — the
   org's oldest active school is used, chosen deterministically so re-runs
   are predictable. That choice is otherwise invisible to the director: the
   analytics route ignores their own schoolId beyond using it to look up
   the org, then reads every school in it. */
router.post('/organizations/:id/director', async (req, res) => {
  try {
    const { name, email: rawEmail, password } = req.body || {};
    const email = typeof rawEmail === 'string' ? rawEmail.trim().toLowerCase() : '';
    if (!name || !email) return res.status(400).json({ error: 'name and email are required' });
    if (!/^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/.test(email)) return res.status(400).json({ error: 'Invalid email address' });

    const Org = _model('organizations');
    const org = await Org.findOne({ id: req.params.id }).select('id name').lean();
    if (!org) return res.status(404).json({ error: 'Organization not found' });

    const School = _model('schools');
    const anchorSchool = await School.findOne({ organizationId: org.id, isActive: { $ne: false } })
      .sort({ createdAt: 1 }).lean();
    if (!anchorSchool) return res.status(400).json({ error: 'This organization has no active school to anchor the account to' });

    const User = tenantModel('users', { schoolId: anchorSchool.id });
    const existing = await User.findOne({ email }).lean();
    if (existing) return res.status(409).json({ error: `A user with this email already exists at ${anchorSchool.name} (role: ${existing.role})` });

    const tempPassword = password && String(password).length >= 8 ? String(password) : crypto.randomBytes(9).toString('base64').replace(/[+/=]/g, '').slice(0, 12);
    const hashed = await bcrypt.hash(tempPassword, 12);
    const userId = `u_director_${Date.now().toString(36)}`;

    const db = mongoose.connection.db;
    const userDoc = {
      id: userId, schoolId: anchorSchool.id, name, email, password: hashed,
      role: 'group_director', primaryRole: 'group_director', roles: ['group_director'],
      isActive: true, mustChangePassword: !password, createdAt: new Date().toISOString(),
    };
    const insertResult = await db.collection('users').insertOne(userDoc);
    userDoc._id = insertResult.insertedId;

    try {
      await provisionIdentityForUser(userDoc);
    } catch (err) {
      console.error('[platform/organizations/:id/director] identity provisioning failed (will self-heal at next restart):', err.message);
    }

    // Seed a read-only role_permissions doc for 'group_director' at the anchor
    // school, ONLY if one doesn't already exist there — never overwrite a
    // platform admin's prior customization on re-run. Granting exactly
    // group_analytics:['read'] and nothing else is what actually enforces
    // "no settings access" — the role name alone grants nothing.
    const RolePerms = tenantModel('role_permissions', { schoolId: anchorSchool.id });
    const existingPerm = await RolePerms.findOne({ roleKey: 'group_director' }).lean();
    if (!existingPerm) {
      await RolePerms.create({
        id: `rp_group_director_${anchorSchool.id}`, roleKey: 'group_director',
        permissions: { group_analytics: ['read'] }, createdAt: new Date().toISOString(),
      });
    }
    invalidatePermCache(anchorSchool.id);

    await AuditService.log({
      action: 'platform.group_director_added', actor: _platformActor(req),
      schoolId: anchorSchool.id, target: { type: 'user', id: userId },
      details: { email, organizationId: org.id, organizationName: org.name, anchorSchool: anchorSchool.name }, req,
    });

    res.status(201).json({
      user: { id: userId, name, email, role: 'group_director' },
      anchorSchool: { id: anchorSchool.id, name: anchorSchool.name },
      ...(userDoc.mustChangePassword ? { tempPassword } : {}),
      note: userDoc.mustChangePassword
        ? 'A temporary password was generated. It must be changed on first login. This account will see a merged analytics view across every school in this organization — not any single school\'s operational data or settings.'
        : 'Account created with the provided password.',
    });
  } catch (err) {
    console.error('[platform/organizations/:id/director] POST error:', err);
    res.status(500).json({ error: err.message });
  }
});

/* PATCH /api/platform/organizations/:id — rename an organization, and/or
   update its branding (primaryColor, tagline). `slug` is deliberately
   never accepted here, same reasoning as schools' PATCH route: it's fixed
   at creation time (used in the shared portal URL) and stays that way
   regardless of how the org's display name changes.

   primaryColor/tagline used to only be settable once, at creation
   (POST /organizations) — there was no way back to edit them afterward,
   and no UI ever exposed the fields on that create form either. This is
   the fix: name stays required (unchanged contract), primaryColor and
   tagline are each optional and independently updatable. Logo and login
   background have their own dedicated upload routes below (base64 image
   data doesn't belong in a JSON rename/branding-text PATCH). */
router.patch('/organizations/:id', async (req, res) => {
  try {
    if (typeof req.body.name !== 'string' || !req.body.name.trim()) {
      return res.status(400).json({ error: 'name is required' });
    }
    const name = req.body.name.trim();

    const update = { name, updatedAt: new Date().toISOString() };

    if (req.body.primaryColor !== undefined) {
      const color = typeof req.body.primaryColor === 'string' ? req.body.primaryColor.trim() : '';
      if (color === '') {
        update.primaryColor = null;
      } else if (/^#[0-9a-fA-F]{6}$/.test(color)) {
        update.primaryColor = color;
      } else {
        return res.status(400).json({ error: 'primaryColor must be a hex color like #059669' });
      }
    }

    if (req.body.tagline !== undefined) {
      const tagline = typeof req.body.tagline === 'string' ? req.body.tagline.trim() : '';
      if (tagline.length > 200) return res.status(400).json({ error: 'tagline must be 200 characters or fewer' });
      update.tagline = tagline || null;
    }

    const Org = _model('organizations');
    const doc = await Org.findOneAndUpdate(
      { id: req.params.id },
      { $set: update },
      { new: true }
    ).select('id name slug status multiSchoolEnabled logoUrl primaryColor tagline loginBgUrl').lean();
    if (!doc) return res.status(404).json({ error: 'Organization not found' });

    await AuditService.log({
      action: 'platform.organization_updated', actor: _platformActor(req),
      schoolId: null, target: { type: 'organization', id: doc.id, label: doc.name },
      details: { name, primaryColor: update.primaryColor, tagline: update.tagline }, req,
    });

    res.json({ organization: doc });
  } catch (err) {
    console.error('[platform/organizations/:id PATCH]', err);
    res.status(500).json({ error: err.message });
  }
});

/* ══════════════════════════════════════════════════════════════
   Organization logo / login background — mirrors settings.js's
   school-branding uploads exactly (base64 data URL, validated, stored
   directly on the document, served back through a public no-auth route
   so a login page can show it before anyone signs in). Distinct storage
   field from a school's own logoBase64/loginBgBase64 — an org and one of
   its member schools can have completely different branding.
   ══════════════════════════════════════════════════════════════ */
function _validateOrgImage(b64, maxKB) {
  if (!/^data:image\/(jpeg|jpg|png|webp|gif|svg\+xml);base64,/.test(b64)) {
    return 'Invalid image. Use JPEG, PNG, WebP, GIF, or SVG.';
  }
  const data = b64.split(',')[1] || '';
  const sizeBytes = Math.ceil(data.length * 0.75);
  if (sizeBytes > maxKB * 1024) return `Image too large. Maximum size is ${maxKB} KB.`;
  return null;
}

router.put('/organizations/:id/logo', async (req, res) => {
  try {
    const { logoBase64 } = req.body || {};
    if (!logoBase64) return res.status(400).json({ error: 'logoBase64 is required.' });
    const err = _validateOrgImage(logoBase64, 500);
    if (err) return res.status(400).json({ error: err });

    const Org = _model('organizations');
    const org = await Org.findOne({ id: req.params.id }).select('id name').lean();
    if (!org) return res.status(404).json({ error: 'Organization not found' });

    const logoUrl = `/api/public/org-asset/logo?slug=${org.id}`;
    await Org.updateOne({ id: org.id }, { $set: { logoBase64, logoUrl, updatedAt: new Date().toISOString() } });

    await AuditService.log({
      action: 'platform.organization_branding_updated', actor: _platformActor(req),
      schoolId: null, target: { type: 'organization', id: org.id, label: org.name },
      details: { field: 'logo', op: 'uploaded' }, req,
    });

    res.json({ logoUrl });
  } catch (err) {
    console.error('[platform/organizations/:id/logo PUT]', err);
    res.status(500).json({ error: 'Failed to upload logo.' });
  }
});

router.delete('/organizations/:id/logo', async (req, res) => {
  try {
    const Org = _model('organizations');
    const org = await Org.findOne({ id: req.params.id }).select('id name').lean();
    if (!org) return res.status(404).json({ error: 'Organization not found' });

    await Org.updateOne({ id: org.id }, { $unset: { logoBase64: '', logoUrl: '' }, $set: { updatedAt: new Date().toISOString() } });

    await AuditService.log({
      action: 'platform.organization_branding_updated', actor: _platformActor(req),
      schoolId: null, target: { type: 'organization', id: org.id, label: org.name },
      details: { field: 'logo', op: 'removed' }, req,
    });

    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to remove logo.' });
  }
});

router.put('/organizations/:id/login-bg', async (req, res) => {
  try {
    const { loginBgBase64 } = req.body || {};
    if (!loginBgBase64) return res.status(400).json({ error: 'loginBgBase64 is required.' });
    const err = _validateOrgImage(loginBgBase64, 2048);
    if (err) return res.status(400).json({ error: err });

    const Org = _model('organizations');
    const org = await Org.findOne({ id: req.params.id }).select('id name').lean();
    if (!org) return res.status(404).json({ error: 'Organization not found' });

    const loginBgUrl = `/api/public/org-asset/login-bg?slug=${org.id}`;
    await Org.updateOne({ id: org.id }, { $set: { loginBgBase64, loginBgUrl, updatedAt: new Date().toISOString() } });

    await AuditService.log({
      action: 'platform.organization_branding_updated', actor: _platformActor(req),
      schoolId: null, target: { type: 'organization', id: org.id, label: org.name },
      details: { field: 'loginBg', op: 'uploaded' }, req,
    });

    res.json({ loginBgUrl });
  } catch (err) {
    console.error('[platform/organizations/:id/login-bg PUT]', err);
    res.status(500).json({ error: 'Failed to upload login background.' });
  }
});

router.delete('/organizations/:id/login-bg', async (req, res) => {
  try {
    const Org = _model('organizations');
    const org = await Org.findOne({ id: req.params.id }).select('id name').lean();
    if (!org) return res.status(404).json({ error: 'Organization not found' });

    await Org.updateOne({ id: org.id }, { $unset: { loginBgBase64: '', loginBgUrl: '' }, $set: { updatedAt: new Date().toISOString() } });

    await AuditService.log({
      action: 'platform.organization_branding_updated', actor: _platformActor(req),
      schoolId: null, target: { type: 'organization', id: org.id, label: org.name },
      details: { field: 'loginBg', op: 'removed' }, req,
    });

    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to remove login background.' });
  }
});

/* ── Organization activation toggle (org-shared-slug feature) ──
   Single gate: multiSchoolEnabled. Activates both JWT orgId/membershipId +
   C9 switching, AND the org-slug public login surface (auth.js's
   POST /auth/org-login) — subject also to the platform-global
   IDENTITY_CUTOVER_ENABLED env var, entirely outside this route's
   control. Originally two separate flags (this one plus a since-removed
   orgSlugLoginEnabled requiring it first); collapsed into one after real
   usage showed the split added an activation step without adding real
   safety — see ADR-0007's amendment note for the reasoning. */

async function _findOrgOr404(id, res) {
  const Org = _model('organizations');
  const org = await Org.findOne({ id })
    .select('id name slug status multiSchoolEnabled logoUrl primaryColor tagline loginBgUrl')
    .lean();
  if (!org) { res.status(404).json({ error: 'Organization not found' }); return null; }
  return org;
}

/* POST /api/platform/organizations/:id/enable-multi-school
   Includes qa-health.js's identity-migration status in the response,
   called as a direct in-process function (both files run in the same
   server; no new HTTP round trip) purely for platform-admin visibility
   into cutover-readiness — informational only, never a hard block here,
   since IDENTITY_CUTOVER_ENABLED is a platform-global operator lever this
   route has no authority over. */
router.post('/organizations/:id/enable-multi-school', async (req, res) => {
  try {
    const org = await _findOrgOr404(req.params.id, res);
    if (!org) return;

    const Org = _model('organizations');
    const now = new Date().toISOString();
    await Org.updateOne({ id: org.id }, { $set: { multiSchoolEnabled: true, updatedAt: now } });

    let identityMigration = null;
    try {
      // Lazy require: qa-health.js pulls in authMiddleware and other
      // route-level dependencies at module scope. Requiring it eagerly at
      // the top of this file would load all of that into every test/route
      // that merely requires platform.js. Loaded here, on-demand, instead.
      identityMigration = await require('./qa-health')._identityMigrationStatus();
    } catch { /* informational only */ }

    AuditService.log({
      action: 'platform.organization.multi_school_enabled',
      actor:  _platformActor(req),
      schoolId: null,
      target: { type: 'organization', id: org.id, label: org.name },
      details: {},
      req,
    });

    res.json({
      organization: { ...org, multiSchoolEnabled: true, updatedAt: now },
      identityMigration,
      note: 'This activates JWT orgId/membershipId enrichment, the school switcher (C9), and the shared org-slug login page for this organization. The org-slug login page additionally requires the platform-global IDENTITY_CUTOVER_ENABLED environment variable, which this route cannot set or verify — identityMigration above reflects current backfill/cutover readiness for informational purposes only.',
    });
  } catch (err) {
    console.error('[platform/organizations/:id/enable-multi-school POST]', err);
    res.status(500).json({ error: err.message });
  }
});

/* POST /api/platform/organizations/:id/disable-multi-school */
router.post('/organizations/:id/disable-multi-school', async (req, res) => {
  try {
    const org = await _findOrgOr404(req.params.id, res);
    if (!org) return;

    const Org = _model('organizations');
    const now = new Date().toISOString();
    await Org.updateOne({ id: org.id }, { $set: { multiSchoolEnabled: false, updatedAt: now } });

    AuditService.log({
      action: 'platform.organization.multi_school_disabled',
      actor:  _platformActor(req),
      schoolId: null,
      target: { type: 'organization', id: org.id, label: org.name },
      details: {},
      req,
    });

    res.json({ organization: { ...org, multiSchoolEnabled: false, updatedAt: now } });
  } catch (err) {
    console.error('[platform/organizations/:id/disable-multi-school POST]', err);
    res.status(500).json({ error: err.message });
  }
});

/* GET /api/platform/users/search?email=... — cross-school identity search.
   Something /api/users can't do (it's always school-scoped by design).
   Used by the "Link Identity" flow to find an existing person before
   granting them access to a second school. Strips credentials/MFA/token
   fields — this is platform-admin tooling, not a general user lookup. */
// Owner-tier despite being a GET — searches PII (name/email/role/school)
// across every school in the platform, a materially different exposure
// than "view a school's metadata" (Security Baseline Register, PLAT-05
// classified this as sensitive independent of PLAT-01).
router.get('/users/search', requireOwnerTier, async (req, res) => {
  try {
    const email = (req.query.email || '').trim();
    if (!email || email.length < 3) {
      return res.status(400).json({ error: 'email query (min 3 chars) is required' });
    }

    const User    = _model('users');
    const School  = _model('schools');
    const escaped = email.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

    // Two searches, in order of preference:
    //
    //  1. PREFIX match (anchored, case-insensitive, collation-matched and
    //     hinted at users_email_ci). This is the one the index serves, so
    //     it stays index-backed on a platform with a large account table
    //     instead of scanning every account.
    //  2. CONTAINS match (the old behaviour) only when the prefix search
    //     found nothing - so searching for a domain ("greenvalley") still
    //     finds the account. It cannot use the index, which is exactly
    //     why it is the fallback and not the first attempt.
    const buildQuery = (re, { withCollation, withHint }) => {
      let q = User.find({ email: re });
      // collation/hint are index hints, not correctness requirements: a
      // query builder without them must not turn the console into a 500.
      if (withCollation && typeof q.collation === 'function') {
        q = q.collation({ locale: 'en', strength: 2 });
      }
      if (withHint && typeof q.hint === 'function') {
        q = q.hint({ email: 1 });
      }
      return q;
    };
    const runQuery = async (re, opts) => {
      let q = buildQuery(re, opts);
      if (typeof q.limit === 'function') q = q.limit(10);
      return typeof q.lean === 'function' ? q.lean() : q;
    };

    let users = [];
    try {
      users = await runQuery(new RegExp(`^${escaped}`, 'i'), { withCollation: true, withHint: true });
    } catch (hintErr) {
      // The index is missing (an older instance mid-rollout) - fall back
      // rather than failing the console outright.
      console.warn('[platform/users/search] email index hint failed, retrying without it:', hintErr.message);
      users = await runQuery(new RegExp(`^${escaped}`, 'i'), { withCollation: true, withHint: false });
    }
    if (!users.length) {
      users = await runQuery(new RegExp(escaped, 'i'), { withCollation: true, withHint: false });
    }
    const schoolIds = [...new Set(users.map(u => u.schoolId).filter(Boolean))];
    const schools = schoolIds.length
      ? await School.find({ id: { $in: schoolIds } }).select('id name organizationId').lean()
      : [];
    const schoolMap = Object.fromEntries(schools.map(s => [s.id, s]));

    res.json({
      users: users.map(u => {
        const school = u.schoolId ? schoolMap[u.schoolId] : null;
        return {
          id:             u.id || u._id?.toString(),
          name:           u.name || null,
          email:          u.email,
          role:           u.role,
          schoolId:       u.schoolId || null,
          schoolName:     school ? school.name : null,
          organizationId: school ? (school.organizationId || null) : null,
        };
      }),
    });
  } catch (err) {
    console.error('[platform/users/search GET]', err);
    res.status(500).json({ error: err.message });
  }
});

/* POST /api/platform/memberships — grant an existing person access to a
   SECOND school under the SAME organization (Constitution §6 boundary:
   identity is organization-scoped, not platform-global — cross-org linking
   is explicitly out of scope for this phase and is rejected with 409
   rather than silently allowed).

   RECORD-ONLY: this writes to the `memberships` shadow collection but
   makes NO change to auth.js/JWT/sessionService/rbac — the granted user
   still cannot log into the target school with this alone (Constitution
   §10 Stage 3, not yet built). The response's `note` field says so
   explicitly, so the limitation is visible to whoever uses this, not
   just documented in a comment. */
router.post('/memberships', async (req, res) => {
  try {
    const { userId, schoolId, role } = req.body;
    if (!userId || !schoolId) {
      return res.status(400).json({ error: 'userId and schoolId are required' });
    }

    const User        = _model('users');
    const School       = _model('schools');
    const Org          = _model('organizations');
    const Memberships  = _model('memberships');

    const user = await User.findOne({ id: userId }).lean();
    if (!user) return res.status(404).json({ error: 'User not found' });

    const targetSchool = await School.findOne({ id: schoolId }).lean();
    if (!targetSchool) return res.status(404).json({ error: 'School not found' });

    const currentSchool = user.schoolId ? await School.findOne({ id: user.schoolId }).lean() : null;
    const currentOrgId  = currentSchool ? currentSchool.organizationId : null;
    const targetOrgId   = targetSchool.organizationId;

    if (!currentOrgId || !targetOrgId || currentOrgId !== targetOrgId) {
      return res.status(409).json({
        error: "Cross-organization identity linking is not supported yet — the user's current school and the target school must belong to the same organization.",
      });
    }

    const existing = await Memberships.findOne({ userId, schoolId }).lean();
    if (existing) {
      return res.status(409).json({ error: 'This user already has a membership for that school' });
    }

    const membership = await provisionMembershipForUser(
      { ...user, schoolId, role: role || user.role },
      { Schools: School, Orgs: Org, Memberships, opts: { isPrimary: false, source: 'platform_admin_grant', createdBy: 'platform-admin' } }
    );
    if (!membership) {
      return res.status(500).json({ error: 'Could not create membership' });
    }

    // C8/MR-001's collision-to-merge path only re-scans on the next server
    // boot (provisionIdentities(), server/index.js) — without this, the
    // grant just made would sit unvouched until the next restart, and the
    // C9 School Switcher (which needs both users sharing one identityId)
    // would silently do nothing today even though the admin just told the
    // system these are the same person. Re-running the same idempotent
    // check inline makes the merge (or the correct no-op, if no sibling
    // account with a matching email exists yet) happen immediately.
    try {
      await provisionIdentityForUser(user, { Schools: School, Orgs: Org, Memberships });
    } catch (err) {
      console.error('[platform/memberships POST] identity merge failed (will self-heal at next restart):', err.message);
    }

    AuditService.log({
      action: 'platform.membership.grant',
      actor:  _platformActor(req),
      schoolId,
      target: { type: 'user', id: userId, label: user.email },
      details: { grantedSchoolId: schoolId, orgId: targetOrgId },
      req,
    });

    res.status(201).json({
      membership,
      note: 'This creates a record only — it does not yet enable the user to log into this school. Login continues to be governed by the school assigned on their account.',
    });
  } catch (err) {
    console.error('[platform/memberships POST]', err);
    res.status(500).json({ error: err.message });
  }
});

/* POST /api/platform/schools/:id/approve — approve a pending school */
router.post('/schools/:id/approve', async (req, res) => {
  try {
    const School = _model('schools');
    // Not tenantModel(): userQuery below OR-s schoolId with an email fallback
    // for accounts whose schoolId is missing/mismatched — the exact case
    // /orphans exists to clean up. Forcing tenantModel()'s injected
    // schoolId as a top-level AND condition would defeat that fallback for
    // precisely the broken records this route needs to still recover.
    const User   = _model('users');

    /* Find by MongoDB _id — always reliable regardless of custom id field */
    const school = await School.findByIdAndUpdate(
      req.params.id,
      { $set: { isActive: true, status: 'active', approvedAt: new Date().toISOString() } },
      { new: true }
    ).lean();
    if (!school) return res.status(404).json({ error: 'School not found' });

    // Approval can put a school back into the public directory: drop the
    // 60s public payload cache so it is visible on the next request.
    publicSchoolCache.clear();

    /* Locate the superadmin: try schoolId (custom id field) first, fall back to email */
    const userQuery = { role: 'superadmin',
      $or: [
        ...(school.id  ? [{ schoolId: school.id }]         : []),
        ...(school.adminEmail ? [{ email: school.adminEmail }] : []),
      ]
    };
    const adminUser    = await User.findOne(userQuery).lean();
    const tempPassword = adminUser?.tempPassword || null;

    /* Activate superadmin(s) and clear stored temp password */
    await User.updateMany(userQuery,
      { $set: { isActive: true }, $unset: { tempPassword: '' } }
    );

    /* Send emails — include login credentials in the welcome email */
    await Promise.all([
      email.sendApprovalWelcome({
        adminName:    school.adminName || school.name,
        adminEmail:   school.adminEmail,
        schoolName:   school.name,
        slug:         school.slug,
        plan:         school.plan,
        tempPassword,
      }),
      email.sendAdminApprovalAlert({
        schoolName: school.name,
        adminEmail: school.adminEmail,
        plan:       school.plan
      })
    ]);

    console.log(`[PLATFORM] Approved school: ${school.name} (credentials emailed)`);
    res.json({ success: true, school });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

/* POST /api/platform/schools/:id/reject — reject a pending school */
router.post('/schools/:id/reject', async (req, res) => {
  try {
    const School = _model('schools');
    const { reason } = req.body;

    const school = await School.findByIdAndUpdate(
      req.params.id,
      { $set: { status: 'rejected', isActive: false, rejectedAt: new Date().toISOString(), rejectionReason: reason || '' } },
      { new: true }
    ).lean();
    if (!school) return res.status(404).json({ error: 'School not found' });

    // Rejection deactivates the school: never serve its cached public page.
    publicSchoolCache.clear();

    await email.sendRejectionEmail({
      adminName:  school.adminName || school.name,
      adminEmail: school.adminEmail,
      schoolName: school.name,
      reason
    });

    console.log(`[PLATFORM] Rejected school: ${school.name}`);
    res.json({ success: true, school });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

/* PATCH /api/platform/schools/:id — update name/plan/addOns/status
   Accepts either MongoDB _id (ObjectId) or custom id string (sch_slug_ts).
   `slug` is deliberately never accepted here — it's fixed at provisioning
   time (used in URLs, tenant resolution, etc.) and stays that way. */
router.patch('/schools/:id', async (req, res) => {
  try {
    const School = _model('schools');
    const update = {};
    if (typeof req.body.name === 'string') {
      const name = req.body.name.trim();
      if (!name) return res.status(400).json({ error: 'name cannot be empty' });
      update.name = name;
    }
    if (req.body.plan)     update.plan     = req.body.plan;
    if (req.body.addOns)   update.addOns   = req.body.addOns;
    if (typeof req.body.isActive === 'boolean') update.isActive = req.body.isActive;

    /* Subscription expiry. The console/API used to write `planExpiry`, a
       field nothing reads — every reader (tenant.js's session shape,
       Settings → Subscription, M-Pesa's activation) uses `planExpiresAt`,
       so an operator-set expiry silently did nothing. Accept both spellings
       for backward compatibility, normalise to `planExpiresAt`, and allow
       null/'' to clear it. */
    const expiryInput = req.body.planExpiresAt !== undefined ? req.body.planExpiresAt : req.body.planExpiry;
    if (expiryInput !== undefined) {
      if (expiryInput === null || expiryInput === '') {
        update.planExpiresAt = null;
      } else {
        const when = new Date(expiryInput);
        if (Number.isNaN(when.getTime())) {
          return res.status(400).json({ error: 'planExpiresAt must be a valid date (ISO string) or null' });
        }
        update.planExpiresAt = when.toISOString();
      }
    }

    if (Object.keys(update).length === 0) {
      return res.status(400).json({ error: 'No valid fields to update' });
    }

    // Support both MongoDB _id (ObjectId string) and custom id field (sch_...)
    const rid = req.params.id;
    const query = mongoose.isValidObjectId(rid)
      ? { $or: [{ _id: rid }, { id: rid }] }
      : { id: rid };

    const doc = await School.findOneAndUpdate(query, { $set: update }, { new: true }).lean();
    if (!doc) return res.status(404).json({ error: 'School not found' });
    // Name and isActive are rendered by the public directory/profile.
    if (update.name !== undefined || update.isActive !== undefined) {
      publicSchoolCache.clear();
    }
    // Bust plan cache immediately so active sessions see the new plan right
    // away — the cache stores the plan only, but an expiry/entitlement
    // change must not keep serving a stale derived view either.
    if (doc.id && (update.plan !== undefined || update.addOns !== undefined || update.planExpiresAt !== undefined)) {
      invalidatePlanCache(doc.id);
    }
    res.json(doc);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

function _findSchoolQuery(rid) {
  return mongoose.isValidObjectId(rid)
    ? { $or: [{ _id: rid }, { id: rid }] }
    : { id: rid };
}

/* GET /api/platform/schools/:id/entitlements — list all entitlements
   (active + revoked) for a school, for audit visibility. Independent of
   plan tier — see PLATFORM_ARCHITECTURE_EVOLUTION_v1.md §8. */
router.get('/schools/:id/entitlements', async (req, res) => {
  try {
    const School       = _model('schools');
    const Entitlements = _model('entitlements');

    const school = await School.findOne(_findSchoolQuery(req.params.id)).lean();
    if (!school) return res.status(404).json({ error: 'School not found' });

    const schoolId     = school.id || school._id.toString();
    const entitlements = await Entitlements.find({ schoolId }).sort({ createdAt: -1 }).lean();

    res.json({ entitlements });
  } catch (err) {
    console.error('[platform/schools/:id/entitlements GET]', err);
    res.status(500).json({ error: err.message });
  }
});

const _ENTITLEMENT_KEY_RE = /^[a-z][a-z0-9_]{1,49}$/;

/* POST /api/platform/schools/:id/entitlements — grant a capability to a
   school, independent of its plan tier (PLATFORM_ARCHITECTURE_EVOLUTION_v1.md
   §8: "plans and features must never be coupled"). Consulted by
   plan.js's planGate() as an additive override — see ADR-0004
   (dependency graph C10): it only ever grants access beyond what the
   school's plan tier already provides, never suppresses it. Upserts on
   {schoolId,key}: granting an already-revoked key re-activates the same
   doc (audit trail preserved) instead of creating a duplicate. */
router.post('/schools/:id/entitlements', async (req, res) => {
  try {
    const { key, notes, expiresAt } = req.body;
    if (!key || !_ENTITLEMENT_KEY_RE.test(key)) {
      return res.status(400).json({ error: 'key is required and must be a lowercase slug (letters, digits, underscores, starting with a letter)' });
    }

    const School       = _model('schools');
    const Entitlements = _model('entitlements');

    const school = await School.findOne(_findSchoolQuery(req.params.id)).lean();
    if (!school) return res.status(404).json({ error: 'School not found' });

    const schoolId = school.id || school._id.toString();
    const now      = new Date().toISOString();

    const entitlement = await Entitlements.findOneAndUpdate(
      { schoolId, key },
      {
        $setOnInsert: {
          id:        `ent_${crypto.randomUUID()}`,
          schoolId,
          key,
          source:    'platform_grant',
          createdAt: now,
        },
        $set: {
          status:    'active',
          notes:     notes || null,
          expiresAt: expiresAt || null,
          grantedBy: 'platform-admin',
          updatedAt: now,
        },
      },
      { upsert: true, new: true }
    ).lean();

    AuditService.log({
      action: 'platform.entitlement.grant',
      actor:  _platformActor(req),
      schoolId,
      target: { type: 'school', id: schoolId, label: school.name },
      details: { key, expiresAt: expiresAt || null },
      req,
    });

    res.status(201).json({
      entitlement,
      note: "This entitlement is consulted by plan.js's planGate() as an override when the school's plan tier alone would deny the feature. It never suppresses access the plan already grants.",
    });
  } catch (err) {
    console.error('[platform/schools/:id/entitlements POST]', err);
    res.status(500).json({ error: err.message });
  }
});

/* DELETE /api/platform/schools/:id/entitlements/:key — revoke a
   capability. Soft: sets status:'revoked', never deletes the doc, so
   the grant history stays auditable. */
router.delete('/schools/:id/entitlements/:key', async (req, res) => {
  try {
    const School       = _model('schools');
    const Entitlements = _model('entitlements');

    const school = await School.findOne(_findSchoolQuery(req.params.id)).lean();
    if (!school) return res.status(404).json({ error: 'School not found' });

    const schoolId = school.id || school._id.toString();
    const key      = req.params.key;

    const existing = await Entitlements.findOne({ schoolId, key }).lean();
    if (!existing) return res.status(404).json({ error: 'No entitlement found for that key' });

    const now = new Date().toISOString();
    await Entitlements.updateOne({ schoolId, key }, { $set: { status: 'revoked', updatedAt: now } });

    AuditService.log({
      action: 'platform.entitlement.revoke',
      actor:  _platformActor(req),
      schoolId,
      target: { type: 'school', id: schoolId, label: school.name },
      details: { key },
      req,
    });

    res.json({ ok: true });
  } catch (err) {
    console.error('[platform/schools/:id/entitlements DELETE]', err);
    res.status(500).json({ error: err.message });
  }
});

// PLAT-01 remediation — impersonation now gets its own, deliberately
// shorter, session lifetime than the normal 8-hour login. A support
// investigation this codebase's own conventions size around (assessment
// unlock windows, OTP codes, etc.) rarely needs a full workday; a shorter
// cap shrinks the exposure window for free. Configurable the same way
// ABSOLUTE_TIMEOUT_MS is (utils/jwt.js), so an operator who genuinely
// needs longer must explicitly re-authorize (call the route again with a
// fresh reason) rather than the window silently growing.
const IMPERSONATION_TIMEOUT_MS = parseInt(process.env.IMPERSONATION_TIMEOUT_MS || '', 10) || 60 * 60 * 1000; // 1 hour

/* POST /api/platform/schools/:id/impersonate — get a JWT for any school's superadmin */
router.post('/schools/:id/impersonate', async (req, res) => {
  /* Gate: disabled in production unless ALLOW_IMPERSONATION=true is explicitly set */
  if (process.env.NODE_ENV === 'production' && process.env.ALLOW_IMPERSONATION !== 'true') {
    return res.status(403).json({ error: 'Impersonation is disabled in production. Set ALLOW_IMPERSONATION=true to enable.' });
  }

  // Security Baseline Register, PLAT-02 — this route previously never read
  // req.body at all: no reason/justification was accepted or recorded for
  // an action that grants full impersonated access to a school's superadmin
  // account. Requiring and persisting one is a real, enforceable minimum —
  // an operator must state why — matching the "reason required" pattern
  // already used elsewhere in this codebase (e.g. mark-submissions.js's
  // unlock-request flow) rather than inventing a new convention.
  const reason = (req.body?.reason || '').trim();
  if (!reason) {
    return res.status(400).json({ error: 'A reason is required to impersonate a school.' });
  }

  try {
    const School   = _model('schools');
    // Not tenantModel(): same email-fallback reasoning as /approve above —
    // this route exists partly to recover superadmin access for schools
    // whose admin user has a missing/mismatched schoolId.
    const User     = _model('users');

    /* Support both MongoDB _id and custom id string */
    const rid = req.params.id;
    const schoolQuery = mongoose.isValidObjectId(rid)
      ? { $or: [{ _id: rid }, { id: rid }] }
      : { id: rid };

    const school = await School.findOne(schoolQuery).lean();
    if (!school) return res.status(404).json({ error: 'School not found' });

    /* Try by custom schoolId field (if stored), then fall back to admin email */
    const userQuery = { role: 'superadmin',
      $or: [
        ...(school.id         ? [{ schoolId: school.id }]         : []),
        ...(school.adminEmail ? [{ email: school.adminEmail }]     : []),
      ]
    };
    const admin = await User.findOne(userQuery).lean();
    if (!admin) return res.status(404).json({ error: 'No superadmin found for this school' });

    /* Use the schoolId stored on the user — it's what the app already knows */
    const resolvedSchoolId = admin.schoolId || school.id || req.params.id;

    /* Build the token exactly like a real /api/auth/login would — reusing
       auth.js's own _buildTokenPayload (see its export at the bottom of
       auth.js) rather than hand-rolling a payload. A hand-rolled payload
       previously omitted orgId/membershipId (C9) and identityId/itv
       (ADR-0003), which meant an impersonated session could never show the
       School Switcher even when the org had multiSchoolEnabled on — the
       switcher's gate (availableSchools.length > 0) can only ever be
       non-empty when those fields are present. */
    const authRouter    = require('./auth');
    /* The school doc is PASSED, not omitted. Without it the token gets no
       demo claim, and the auth middleware's demo-expiry gate - which
       only runs for tokens that carry the claim - never runs for the
       impersonated session: an expired demo tenant would keep full
       access through an operator's impersonation. */
    const tokenPayload  = await authRouter._buildTokenPayload(admin, resolvedSchoolId, school);
    tokenPayload.impersonated = true;

    // PLAT-01 remediation — a genuinely tracked session, not just an id
    // stamped on the token. The old code minted a bare uuidv4() with
    // nothing behind it: no record anywhere that could be looked up,
    // listed, or revoked. This reuses SessionService (the exact machinery
    // every real login already goes through) so an impersonation grant is
    // a real, queryable, revocable row — sessionId doubles as the
    // impersonationId now; there is no longer a second, disconnected id
    // for the "same" grant.
    const operatorActor = _platformActor(req);
    const { sessionId, absoluteExpiry } = await SessionService.createImpersonationSession(
      admin.id, resolvedSchoolId, tokenPayload.role,
      clientIp(req), req.headers['user-agent'] || '',
      {
        impersonatedBy: { operatorId: operatorActor.userId, tier: req.platformOperatorTier, email: operatorActor.email },
        reason,
        timeoutMs: IMPERSONATION_TIMEOUT_MS,
      },
    );
    // Security Baseline Register, PLAT-03 — carried on the token for the
    // impersonated session's entire lifetime. AuditService.log() (see
    // server/services/audit.js) reads actor.impersonated/actor.
    // impersonationId off whatever `actor` object a call site passes —
    // which is req.jwtUser at virtually every call site already — so
    // every security-sensitive action taken during this session (voiding
    // an invoice, editing payroll, anything) is automatically tagged as
    // impersonated and correlated back to THIS exact grant: who requested
    // it, which school, when, and why (reason, logged below). Preserves
    // both identities without requiring every one of this codebase's
    // ~50+ existing AuditService.log call sites to be individually touched.
    tokenPayload.impersonationId = sessionId;
    tokenPayload.sessionId       = sessionId;
    tokenPayload.absoluteExpiry  = absoluteExpiry;
    // The JWT's own exp claim now matches the shorter impersonation
    // window too, not the 8h sign() default — belt and suspenders with
    // the absoluteExpiry field authMiddleware already checks, and with
    // the per-request session-status check added there for impersonated
    // tokens specifically.
    const token = sign(tokenPayload, { expiresIn: Math.floor(IMPERSONATION_TIMEOUT_MS / 1000) + 's' });
    const availableSchools = await authRouter._availableSchools(tokenPayload);

    AuditService.log({ action: 'platform.impersonate', actor: operatorActor, schoolId: resolvedSchoolId, target: { type: 'school', id: resolvedSchoolId, label: school.name }, details: { targetEmail: admin.email, reason, impersonationId: sessionId, expiresAt: absoluteExpiry }, req });

    // PLAT-01 remediation — tell the impersonated admin, not just the
    // audit log. Reuses the existing notify-dispatch/notif-settings
    // machinery (platform_impersonation, alwaysOn: true — a school can
    // never silence this) rather than a parallel notification path.
    // Fire-and-forget: a notification failure must never block granting
    // (or already-granted) access, same "never break the caller's own
    // request" posture as AuditService.log() itself.
    dispatchNotification({
      ctx: { schoolId: resolvedSchoolId },
      schoolId: resolvedSchoolId,
      eventKey: 'platform_impersonation',
      actorUserId: 'platform',
      recipients: [{ userId: admin.id, name: admin.name || admin.email, email: admin.email }],
      inAppSubject: 'Msingi support accessed your account',
      inAppBody: `A Msingi platform operator (${operatorActor.email || operatorActor.role}) signed in as your account. Reason: ${reason}. Access ends by ${absoluteExpiry}.`,
      sendEmail: (r) => email.sendImpersonationNotice({
        name: r.name, email: r.email, schoolName: school.name, schoolEmail: school.email, schoolId: resolvedSchoolId,
        operatorName: operatorActor.email || `platform ${req.platformOperatorTier || 'operator'}`,
        reason, startedAt: new Date().toISOString(), expiresAt: absoluteExpiry,
      }),
    }).catch(err => console.error('[platform/impersonate] notification dispatch failed (non-fatal):', err.message));

    /* Set HttpOnly cookie so the React SPA's authMiddleware accepts subsequent requests */
    res.cookie('token', token, {
      httpOnly: true,
      secure:   process.env.NODE_ENV === 'production',
      sameSite: 'strict',
      maxAge:   IMPERSONATION_TIMEOUT_MS,
    });
    // Same school-tenant CSRF cookie a normal login issues (this sets the
    // 'token' cookie authMiddleware checks, so it needs the matching
    // csrf_token too — see utils/csrf.js).
    issueCsrfCookie(res, IMPERSONATION_TIMEOUT_MS);

    /* Merge schoolName into the user object so the React SPA sidebar can display it.
       Also return the full school doc — mirrors /api/auth/login's `school: req.school`
       shape exactly — so the client's session has real plan/branding/moduleConfig
       instead of silently falling back to hardcoded defaults (e.g. TopBar's plan
       badge falling all the way through to the literal 'core' fallback). */
    res.json({
      token,
      impersonationId: sessionId,
      expiresAt: absoluteExpiry,
      user: {
        ...admin,
        password:   undefined,
        schoolName: school.name,
        schoolId:   resolvedSchoolId,
      },
      school,
      // Every other session-establishing response (login/verify-otp/force-change/
      // exchange/org-login) carries the registry so the client can derive Sidebar/
      // Settings nav without a fallback — this route was missed when that was wired
      // up, since it hand-builds its own response instead of reusing auth.js's.
      moduleRegistry: MODULE_REGISTRY,
      ...(availableSchools.length ? { availableSchools } : {}),
    });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

/* POST /api/platform/impersonation-sessions/:sessionId/revoke — end an
   active impersonation grant immediately. Owner-tier only (mutating verb,
   covered by the router-level gate above), independent of which operator
   originally granted it — any owner-tier operator can end any active
   impersonation, the same "the power to grant implies the power to
   revoke" posture platform-wide access already has. The school's own
   admin has a separate, parallel route for ending a session targeting
   THEM specifically — see settings.js's POST /impersonation/:sessionId/revoke. */
router.post('/impersonation-sessions/:sessionId/revoke', async (req, res) => {
  try {
    const { sessionId } = req.params;
    const session = await SessionService.getImpersonationSession(sessionId);
    if (!session) return res.status(404).json({ error: 'Impersonation session not found.' });
    if (session.status !== 'active') {
      return res.status(409).json({ error: `This impersonation session is already ${session.status}.` });
    }

    const operatorActor = _platformActor(req);
    const revoked = await SessionService.revokeImpersonationSession(
      sessionId,
      { userId: operatorActor.userId, role: operatorActor.role, email: operatorActor.email },
      (req.body?.reason || '').trim() || 'Ended by platform operator',
    );
    if (!revoked) return res.status(409).json({ error: 'This impersonation session is already ended.' });

    AuditService.log({
      action: 'platform.impersonate_revoked',
      actor: operatorActor,
      schoolId: session.schoolId,
      target: { type: 'school', id: session.schoolId, label: null },
      details: { impersonationId: sessionId, targetUserId: session.userId, reason: (req.body?.reason || '').trim() || null },
      req,
    });

    return res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

/* All tenant-scoped collections to wipe when a school is deleted.
   NOT a backup list: everything named here is deleted with the school.
   Keep in sync with ALLOWED in collections.js. */
const TENANT_COLS = [
  // Core
  'users','students','teachers','classes','subjects',
  'academic_years','sections','role_permissions','admissions',
  'events','messages','notifications','announcements',

  // Timetable & structure
  'timetable','bell_schedule','rooms','departments',
  'class_subjects','student_subjects','subject_rules','teaching_assignments',

  // Attendance & behaviour
  'attendance',
  'behaviour_incidents','behaviour_appeals','behaviour_categories',
  'merit_milestones','demerit_stages','detention_types','houses','key_stages',
  'medical_visits',

  // Finance
  'invoices','payments','fee_structures',
  'finance_config','finance_items','finance_customers','finance_accounts','finance_transfers','income_invoices','income_receipts','finance_suppliers','expenses','expense_payments','budgets','finance_ticks','finance_statements','finance_statement_lines',
  // Parents' phone numbers, salaries, rates and stock: left behind until v5.334.0.
  'mpesa_transactions','payroll_config','payroll_history','learner_rates','discount_policies','fee_config','invoice_reminder_config',
  'inventory_categories','inventory_items','inventory_transactions','inventory_requisitions',
  // Part-time sessions and their marks (v5.338.0 / v5.339.0): left behind until v5.341.0.
  'part_time_sessions','part_time_session_marks',

  // Grades, exams & report cards
  'grades','exams','exam_results',
  'assessment_marks','marks_set_aside','assessment_config','grade_boundaries',
  'report_card_snapshots','publish_batches',
  'mark_audit_log','mark_submissions','exam_series',

  // Curriculum / lessons
  'lesson_coverage','syllabus_topics',

  // Growth / co-curricular portfolio
  'growth_projects','growth_leadership','growth_activities',
  'growth_service','growth_awards','growth_recommendations','growth_aspirations',

  // Library, hostel, transport
  'library_books','library_loans',
  'hostels','hostel_rooms','hostel_assignments',
  'transport_routes','transport_assignments','activities','activity_enrolments',

  // HR — recruitment pipeline (applicant PII and resume bytes are tenant-owned
  // and must be wiped with the school, not left orphaned)
  'job_vacancies','job_applications','job_application_files',
  // HR
  'leave_requests','payroll','staff_role_history',
  'perf_frameworks','perf_objectives','staff_plans','staff_checkins','staff_recognition',

  // E-learning
  'elearning_tokens','elearning_course_links',
  'elearning_coursework_links','elearning_sessions',

  // Billing & misc
  'billing_snapshots','comment_banks',
  'user_photos',
  /* Platform-sender daily cap (v5.297.3). One row per school per UTC day.
     Tenant-owned and keyed by schoolId, so it belongs in this list: leave
     it out and "delete one school and all its data" (DELETE /schools/:id
     and /schools/all) leaves the school's quota rows behind, which then
     sit in the collection forever (a TTL index bounds the collection, but
     it cannot know which school is still meant to exist). */
  'email_quota',
  /* The persistent email-failure log. Every row carries a schoolId
     (utils/email.js _logEmailFailure), so it is tenant-owned: leave it
     out of this list and "delete one school and all its data" strands
     the school's failure rows, which then show up in the platform-wide
     failure feed attributed to a school that no longer exists. */
  'email_failures',
];

/**
 * Build a mongo $or query that matches tenant docs for a school using
 * THREE strategies so orphaned docs are never left behind:
 *   1. school.id          — the custom "sch_slug_timestamp" string stored as id field
 *   2. school._id.toString() — the MongoDB ObjectId as string (used by some docs)
 *   3. school.adminEmail  — used directly on the users collection as final fallback
 */
function _tenantQuery(school) {
  const clauses = [];
  // Strategy 1 — custom id field (primary FK used by onboard.js)
  if (school.id && typeof school.id === 'string' && school.id.startsWith('sch_')) {
    clauses.push({ schoolId: school.id });
  }
  // Strategy 2 — ObjectId string (some older docs may use this)
  const monIdStr = school._id?.toString();
  if (monIdStr) clauses.push({ schoolId: monIdStr });

  return clauses.length ? { $or: clauses } : null;
}

/* DELETE /api/platform/schools/all — wipe all non-demo schools */
router.delete('/schools/all', async (req, res) => {
  try {
    const School     = _model('schools');

    /* The shared demo TEMPLATE is protected by the canonical rule
       (utils/demo.js), not by a hardcoded slug list that could drift
       away from it. 'msingi' is a RESERVED platform tenant, not a demo
       rule, so it stays an explicit reservation.
       Demo CLONES are still wiped here: this route is a nuke, and
       DELETE /schools/:id deletes clones the same way - the two must
       agree. */
    const toPurge    = await School.find({
      $and: [
        demo.notSharedDemoTemplateFilter(),
        { slug: { $ne: 'msingi' } },
      ],
    }).lean();
    const schoolMonIds = toPurge.map(s => s._id);

    /* Collect every adminEmail for a guaranteed user cleanup */
    const adminEmails = toPurge.map(s => s.adminEmail).filter(Boolean);

    /* Build one combined $or query covering all schools' tenant IDs */
    const allTenantClauses = toPurge.flatMap(s => {
      const q = _tenantQuery(s);
      return q ? q.$or : [];
    });

    const tenantFilter = allTenantClauses.length ? { $or: allTenantClauses } : null;

    const ops = [School.deleteMany({ _id: { $in: schoolMonIds } })];

    // Not tenantModel(): tenantFilter is a combined $or across MULTIPLE
    // schools' tenant IDs at once (a bulk multi-tenant wipe) — tenantModel()
    // is single-schoolId-per-call by design and would have to run once per
    // school per collection, changing this from one deleteMany to N; left
    // as a reviewed direct-access exception for this destructive,
    // superadmin-only reset operation.
    if (tenantFilter) {
      TENANT_COLS.forEach(col => ops.push(_model(col).deleteMany(tenantFilter)));
    }

    /* Always delete users by adminEmail — this is the guaranteed fallback
       that prevents email addresses from being "remembered" after a wipe */
    if (adminEmails.length) {
      ops.push(_model('users').deleteMany({ email: { $in: adminEmails } }));
    }

    await Promise.all(ops);

    // Same public-cache invalidation as DELETE /schools/:id.
    publicSchoolCache.clear();

    /* Same cache invalidation as DELETE /schools/:id: a wiped school's
       cached SMTP transporter would otherwise keep sending through its
       orphaned credentials for up to an hour. */
    toPurge.forEach(s => {
      email.invalidateSmtpCache(s.id);
      email.invalidateSmtpCache(s._id?.toString());
      demo.invalidateDemoCache(s.id);
      demo.invalidateDemoCache(s._id?.toString());
    });

    console.log(`[PLATFORM] Wiped ${toPurge.length} school(s) and all tenant data`);
    // ⚠️ Security: this is the platform's most destructive bulk operation and
    // previously wrote NO audit-log entry at all (console.log only, which lives
    // only in Render's ephemeral log stream and isn't tied to any school's own
    // audit trail). 'platform.school_deleted' is already pre-defined as a
    // critical, alert-webhook-triggering action (ALERT_ACTIONS in audit.js) —
    // logged once per affected school so it surfaces when investigating any
    // ONE of them, not just as a single opaque "N schools wiped" entry.
    toPurge.forEach(s => {
      AuditService.log({
        action: 'platform.school_deleted',
        actor:  _platformActor(req),
        schoolId: s.id || s._id?.toString(),
        target: { type: 'school', id: s.id || s._id?.toString(), label: s.name },
        details: { slug: s.slug, adminEmail: s.adminEmail, bulkWipe: true, totalWiped: toPurge.length },
        req,
      });
    });
    res.json({ success: true, deleted: toPurge.length });
  } catch (err) {
    console.error('[PLATFORM] Wipe error:', err);
    res.status(500).json({ error: err.message });
  }
});

/* DELETE /api/platform/schools/:id — delete one school and all its data */
router.delete('/schools/:id', async (req, res) => {
  try {
    const School = _model('schools');
    const school = await School.findById(req.params.id).lean();
    if (!school) return res.status(404).json({ error: 'School not found' });

    /* Guard: the shared demo TEMPLATE is permanent and cannot be
       deleted. The canonical helper decides that (by slug) - the old
       inline check also compared the id against the literal 'sch_demo',
       and the id is an ENV VAR in some deployments, so a LIVE school
       could become permanently undeletable with no code path to reach
       it. Demo CLONES are ordinary tenants and are deleted normally. */
    if (demo.isSharedDemoTemplate(school)) {
      return res.status(403).json({ error: 'The demo school cannot be deleted. It is required for platform demonstrations.' });
    }

    const tenantFilter = _tenantQuery(school);
    const adminEmail   = school.adminEmail;

    const ops = [School.findByIdAndDelete(req.params.id)];

    // Not tenantModel(): tenantFilter is a $or across this school's TWO id
    // forms (custom sch_ id and raw ObjectId string — see the dual-ID-forms
    // pattern used throughout this codebase). tenantModel()'s scoped-filter
    // only recognizes a top-level schoolId key; it would AND-inject
    // {schoolId: school.id} onto this filter and silently make the
    // _id.toString() branch of the $or unreachable, leaving legacy-form
    // tenant docs behind on delete.
    if (tenantFilter) {
      TENANT_COLS.forEach(col => ops.push(_model(col).deleteMany(tenantFilter)));
    }

    /* Always delete the user by email — catches orphaned accounts even if
       schoolId matching fails due to Mongoose virtual id conflict.
       Not tenantModel(): deliberately NOT schoolId-scoped, same orphan-
       catching reasoning as /approve and /impersonate above. */
    if (adminEmail) {
      ops.push(_model('users').deleteMany({ email: adminEmail }));
    }

    await Promise.all(ops);

    // The deleted school must vanish from the public directory/profile
    // immediately, not after the 60s TTL.
    publicSchoolCache.clear();

    /* The cached SMTP transporter (utils/email.js, 60-minute TTL) and
       the cached demo state both outlive the school document. Without
       this, a background send for a school that was just deleted kept
       going out through its orphaned credentials for up to an hour,
       and the "school not found" guard in _resolveTransporter could
       never fire because the cache was consulted first. */
    email.invalidateSmtpCache(school.id);
    email.invalidateSmtpCache(school._id?.toString());
    demo.invalidateDemoCache(school.id);
    demo.invalidateDemoCache(school._id?.toString());

    console.log(`[PLATFORM] Deleted school: ${school.name} (${school.slug})`);
    // ⚠️ Security: school deletion is the single most destructive action this
    // platform can perform and previously wrote NO audit-log entry — only the
    // console.log above, which lives solely in Render's ephemeral log stream,
    // untagged with a correlation ID, and outside AuditService.query()'s
    // reach entirely. 'platform.school_deleted' is already pre-defined as a
    // critical, alert-webhook-triggering action (ALERT_ACTIONS in audit.js) —
    // that alert could never fire because this code path never called it.
    AuditService.log({
      action: 'platform.school_deleted',
      actor:  _platformActor(req),
      schoolId: school.id || school._id?.toString(),
      target: { type: 'school', id: school.id || school._id?.toString(), label: school.name },
      details: { slug: school.slug, adminEmail: school.adminEmail },
      req,
    });
    res.json({ success: true, name: school.name });
  } catch (err) {
    console.error('[PLATFORM] Delete school error:', err);
    res.status(500).json({ error: err.message });
  }
});

/* GET /api/platform/billing/all — all billing snapshots (platform admin) */
router.get('/billing/all', async (req, res) => {
  try {
    // Not tenantModel() — deliberately platform-wide, same as billing.js's
    // own GET /all superadmin view.
    const Snapshot = _model('billing_snapshots');
    const School   = _model('schools');

    const snapshots = await Snapshot.find({})
      .sort({ generatedAt: -1 })
      .limit(500)
      .lean();

    const schoolIds = [...new Set(snapshots.map(s => s.schoolId))];
    const schools   = await School.find({ id: { $in: schoolIds } }).select('id name slug').lean();
    const schoolMap = Object.fromEntries(schools.map(s => [s.id, s]));

    const enriched = snapshots.map(s => ({
      ...s,
      schoolName: schoolMap[s.schoolId]?.name ?? s.schoolId,
      schoolSlug: schoolMap[s.schoolId]?.slug ?? '',
    }));

    return res.json({ success: true, data: enriched });
  } catch (err) {
    console.error('[platform GET /billing/all]', err);
    return res.status(500).json({ success: false, error: { message: 'Failed to load billing data' } });
  }
});

/* GET /api/platform/stats — MRR, school counts, plan breakdown */
router.get('/stats', async (req, res) => {
  try {
    // Not tenantModel() — deliberately platform-wide aggregate stats
    // (total students, MRR) across every school.
    const School   = _model('schools');
    const Student  = _model('students');
    const Snapshot = _model('billing_snapshots');

    const [allSchools, totalStudents, recentSnapshots] = await Promise.all([
      School.find({}).select('plan isActive id').lean(),
      Student.countDocuments({ status: 'active' }),
      // Most recent billing snapshot per school — actual invoiced amounts
      Snapshot.find({ status: { $ne: 'cancelled' } })
        .sort({ generatedAt: -1 })
        .limit(500)
        .lean(),
    ]);

    // MRR = latest termly invoice per school ÷ 4 months (one term ≈ 4 months)
    const latestBySchool = {};
    recentSnapshots.forEach(s => {
      if (!latestBySchool[s.schoolId]) latestBySchool[s.schoolId] = s;
    });
    const mrr = Object.values(latestBySchool).reduce((sum, s) => {
      return sum + Math.round((s.totalAmount || 0) / 4);
    }, 0);

    const byPlan = {};
    allSchools.forEach(s => {
      const plan = s.plan || 'base';
      if (!byPlan[plan]) byPlan[plan] = 0;
      byPlan[plan]++;
    });

    res.json({
      totalSchools:  allSchools.length,
      activeSchools: allSchools.filter(s => s.isActive).length,
      totalStudents,
      mrr,
      byPlan,
    });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

/* ── Base data seed for new schools ─── */
async function _seedBaseData(schoolId) {
  const AY    = tenantModel('academic_years', { schoolId });
  const Perm  = tenantModel('role_permissions', { schoolId });
  const Sec   = tenantModel('sections', { schoolId });

  const ayId  = `ay_${schoolId}_2025`;
  await AY.updateOne({ id: ayId }, { $set: {
    id: ayId, schoolId, name: '2025-2026', isCurrent: true,
    startDate: '2025-09-01', endDate: '2026-07-31',
    terms: [
      { id: `t1_${schoolId}`, name: 'Term 1', startDate: '2025-09-01', endDate: '2025-12-15', isCurrent: false },
      { id: `t2_${schoolId}`, name: 'Term 2', startDate: '2026-01-08', endDate: '2026-04-10', isCurrent: true },
      { id: `t3_${schoolId}`, name: 'Term 3', startDate: '2026-04-27', endDate: '2026-07-11', isCurrent: false },
    ]
  }}, { upsert: true });

  // Default sections
  const secs = [
    { id:`sec_kg_${schoolId}`,  name:'KG',        code:'KG',  order:1 },
    { id:`sec_pri_${schoolId}`, name:'Primary',   code:'PRI', order:2 },
    { id:`sec_sec_${schoolId}`, name:'Secondary', code:'SEC', order:3 },
    { id:`sec_al_${schoolId}`,  name:'A-Level',   code:'AL',  order:4 },
  ];
  await Promise.all(secs.map(s => Sec.updateOne({ id: s.id }, { $set: { ...s, schoolId } }, { upsert: true })));

  // Default role permissions — seeded for every new school
  const ALL_ACTIONS = ['read', 'create', 'update', 'delete'];
  const RW  = ['read', 'create', 'update'];
  const R   = ['read'];

  const ALL_MODULES = [
    'students','teachers','staff','users','classes','sections',
    'attendance','grades','exams','timetable','subjects',
    'finance','hr','admissions','behaviour','messages','events',
    'reports','announcements','settings','academic_years','role_permissions'
  ];

  // Helper: build full-access permissions object
  function _allPerms() {
    return Object.fromEntries(ALL_MODULES.map(m => [m, ALL_ACTIONS]));
  }

  const roleDefaults = [
    {
      roleKey: 'superadmin',
      permissions: _allPerms(),
    },
    {
      roleKey: 'admin',
      permissions: _allPerms(),
    },
    {
      roleKey: 'teacher',
      permissions: {
        students:   R,
        attendance: RW,
        grades:     RW,
        exams:      R,
        timetable:  R,
        subjects:   R,
        classes:    R,
        messages:   RW,
        events:     R,
        reports:    R,
        announcements: R,
      },
    },
    {
      roleKey: 'section_head',
      permissions: {
        students:   R,
        teachers:   R,
        attendance: RW,
        grades:     RW,
        exams:      RW,
        timetable:  RW,
        subjects:   R,
        classes:    RW,
        messages:   RW,
        events:     RW,
        reports:    R,
        announcements: R,
      },
    },
    {
      roleKey: 'deputy_principal',
      permissions: {
        students:   [...R, 'update'],
        teachers:   R,
        staff:      R,
        attendance: RW,
        grades:     R,
        exams:      RW,
        timetable:  RW,
        subjects:   RW,
        classes:    RW,
        behaviour:  RW,
        messages:   RW,
        events:     RW,
        reports:    R,
        announcements: RW,
        sections:   R,
      },
    },
    {
      roleKey: 'finance',
      permissions: {
        finance:    ALL_ACTIONS,
        students:   R,
        staff:      R,
        reports:    R,
        messages:   RW,
        events:     R,
        announcements: R,
      },
    },
    {
      roleKey: 'hr',
      permissions: {
        hr:         ALL_ACTIONS,
        staff:      RW,
        teachers:   R,
        users:      R,
        messages:   RW,
        events:     R,
        reports:    R,
        announcements: R,
      },
    },
    {
      roleKey: 'admissions_officer',
      permissions: {
        admissions: ALL_ACTIONS,
        students:   RW,
        classes:    R,
        sections:   R,
        messages:   RW,
        events:     R,
        announcements: R,
      },
    },
    {
      roleKey: 'discipline_committee',
      permissions: {
        students:   R,
        behaviour:  RW,
        attendance: R,
        messages:   RW,
        events:     R,
        announcements: R,
      },
    },
    {
      roleKey: 'parent',
      permissions: {
        grades:     R,
        attendance: R,
        timetable:  R,
        messages:   RW,
        events:     R,
        announcements: R,
      },
    },
    {
      roleKey: 'student',
      permissions: {
        grades:     R,
        attendance: R,
        timetable:  R,
        exams:      R,
        subjects:   R,
        messages:   RW,
        events:     R,
        announcements: R,
      },
    },
  ];

  await Promise.all(roleDefaults.map(({ roleKey, permissions }) =>
    Perm.updateOne(
      { schoolId, roleKey },
      { $set: { schoolId, roleKey, permissions: withFinanceSubGrants(permissions) } },
      { upsert: true }
    )
  ));
}

/* ════════════════════════════════════════════════════════════
   SYSTEM ANNOUNCEMENTS — Platform admin creates global notices
   visible on all school dashboards and sent via email
   ════════════════════════════════════════════════════════════ */

function _annId() {
  return 'ann_' + Date.now().toString(36) + crypto.randomBytes(4).toString('hex');
}

/* GET /api/platform/announcements — list all announcements */
router.get('/announcements', async (req, res) => {
  try {
    const Ann = _model('system_announcements');
    const list = await Ann.find({}).sort({ createdAt: -1 }).limit(200).lean();
    res.json(list);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

/* POST /api/platform/announcements — create a system announcement
   Body: { title, description, type, scheduledAt, affectsAt, expiresAt, notifyAll }
   type: 'maintenance' | 'update' | 'security' | 'info'
*/
router.post('/announcements', async (req, res) => {
  try {
    const { title, description, type, scheduledAt, affectsAt, expiresAt, notifyAll } = req.body;
    if (!title || !description) return res.status(400).json({ error: 'title and description required' });

    const Ann    = _model('system_announcements');
    const School = _model('schools');
    const now    = new Date().toISOString();

    const ann = await Ann.create({
      id:           _annId(),
      title,
      description,
      type:         type || 'info',
      scheduledAt:  scheduledAt || null,
      affectsAt:    affectsAt   || null,
      expiresAt:    expiresAt   || null,
      createdAt:    now,
      status:       'active',
      dismissedBy:  [],
      notifiedCount: 0
    });

    /* Email all school admins if requested */
    if (notifyAll) {
      const schools = await School.find({ isActive: true, adminEmail: { $exists: true, $ne: '' } }).lean();
      let sent = 0;

      for (const school of schools) {
        if (!school.adminEmail) continue;
        await email.sendSystemUpdateNotice({
          adminName:   school.adminName || school.name,
          adminEmail:  school.adminEmail,
          schoolName:  school.name,
          schoolEmail: school.systemEmail || school.email || '',
          schoolId:    school.id || school._id?.toString() || null,
          title,
          description,
          type:        type || 'info',
          scheduledAt: scheduledAt || null,
          affectsAt:   affectsAt   || null
        }).catch(err => console.error(`[ANNOUNCE email] ${school.adminEmail}:`, err.message));
        sent++;
      }

      await Ann.updateOne({ id: ann.id }, { notifiedCount: sent });
      console.log(`[ANNOUNCE] Created "${title}", emailed ${sent} schools`);
    }

    res.status(201).json(ann.toObject());
  } catch (err) {
    console.error('[announcements/create]', err);
    res.status(500).json({ error: err.message });
  }
});

/* PATCH /api/platform/announcements/:id — update status (cancel/complete/reactivate) */
router.patch('/announcements/:id', async (req, res) => {
  try {
    const Ann  = _model('system_announcements');
    const update = {};
    if (req.body.status)      update.status      = req.body.status;
    if (req.body.title)       update.title       = req.body.title;
    if (req.body.description) update.description = req.body.description;
    if (req.body.expiresAt)   update.expiresAt   = req.body.expiresAt;

    const doc = await Ann.findByIdAndUpdate(req.params.id, { $set: update }, { new: true }).lean();
    if (!doc) return res.status(404).json({ error: 'Announcement not found' });
    res.json(doc);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

/* DELETE /api/platform/announcements/:id */
router.delete('/announcements/:id', async (req, res) => {
  try {
    const Ann = _model('system_announcements');
    await Ann.findByIdAndDelete(req.params.id);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

/* DELETE /api/platform/orphans — purge superadmin accounts whose schoolId
   no longer matches any existing school (i.e. the school was deleted).
   Fixes emails that remain "remembered" after a wipe due to the Mongoose id virtual conflict */
router.delete('/orphans', async (req, res) => {
  try {
    const School = _model('schools');
    // Not tenantModel() — this route's entire purpose is finding superadmin
    // accounts across ALL schools whose schoolId no longer matches any
    // existing school. Tenant-scoping it would defeat the search.
    const User   = _model('users');

    /* Get all existing custom schoolIds */
    const allSchools      = await School.find({}).lean();
    const activeSchoolIds = new Set(allSchools.map(s => s.id).filter(Boolean));

    /* Find users who are superadmins but whose school no longer exists.
       A user's personal login email is NOT compared against school.adminEmail
       here — that field is a school's contact address, not a registry of
       valid superadmin logins, and a school can validly have superadmins
       whose email never matches it (e.g. an onboarded client added after
       initial registration). Only a schoolId with no matching school is
       evidence the account is actually orphaned. A user with no schoolId
       at all is left alone (ambiguous, not evidence of orphaning) rather
       than guessed at. */
    const orphanedUsers = await User.find({ role: 'superadmin' }).lean();
    const toDelete = orphanedUsers.filter(u => {
      return u.schoolId && !activeSchoolIds.has(u.schoolId);
    });

    if (toDelete.length === 0) {
      return res.json({ success: true, deleted: 0, message: 'No orphaned users found' });
    }

    const orphanIds = toDelete.map(u => u._id);
    await User.deleteMany({ _id: { $in: orphanIds } });

    console.log(`[PLATFORM] Purged ${toDelete.length} orphaned user(s):`, toDelete.map(u => u.email));
    res.json({ success: true, deleted: toDelete.length, emails: toDelete.map(u => u.email) });
  } catch (err) {
    console.error('[PLATFORM] Orphan cleanup error:', err);
    res.status(500).json({ error: err.message });
  }
});

/* GET /api/platform/test-email — verify SMTP is working (sends a test email to PLATFORM_EMAIL) */
// Owner-tier despite being a GET — this sends a real email (a side effect,
// not a read) and discloses partial SMTP credential configuration.
router.get('/test-email', requireOwnerTier, async (req, res) => {
  /* Express routes HEAD to the GET handler, and a HEAD would otherwise send a
     real email with no way for the caller to see the result. Refuse anything
     that is not GET before any side effect happens. */
  if (req.method !== 'GET') {
    return res.status(405).json({
      success: false,
      error: { code: 'METHOD_NOT_ALLOWED', message: 'Use GET.' },
    });
  }

  const smtpUser    = process.env.SMTP_USER;
  /* Whitespace is stripped, exactly as server/utils/email.js does when
     it decides SMTP_READY. Two different definitions of "configured" in
     one envelope is how the response ended up saying "SMTP_PASS: ***
     (set)" while the classifier reported "not configured" and told the
     operator to go and set a variable the same response called set. */
  const smtpPass    = (process.env.SMTP_PASS || '').replace(/\s+/g, '');
  const platformAddr = process.env.PLATFORM_EMAIL || smtpUser;
  /* RAW_APP_URL, not APP_URL: this panel deliberately reports the value the
     operator actually has configured — including "not set" — so a
     misconfigured deployment is visible. The shared helper's APP_URL would
     silently mask it behind the fallback. */
  const configuredAppUrl = RAW_APP_URL || '(not set)';

  const config = {
    SMTP_USER:      smtpUser     ? `${smtpUser.slice(0, 4)}***` : 'NOT SET',
    SMTP_PASS:      smtpPass     ? '*** (set)'                   : 'NOT SET',
    /* Owner-session only (requireOwnerTier above): PLATFORM_EMAIL and the
       canary's recipient list are alert routing, so they are never reported
       to a session that is not the owner. */
    PLATFORM_EMAIL: platformAddr ? platformAddr                   : '❌ NOT SET',
    APP_URL:        configuredAppUrl,
    smtpReady:      !!(smtpUser && smtpPass),
  };

  if (!config.smtpReady) {
    return res.status(503).json({
      success: false,
      config,
      error: 'SMTP_USER and SMTP_PASS environment variables are not set. Add them in Render dashboard → Environment.',
    });
  }

  /* Alert-path canary. The default probe only proves SMTP is configured and
     that PLATFORM_EMAIL is reachable; it says nothing about whether the 5xx
     alert pipeline itself can deliver (operator lookup, recipient set, the
     alert template). `?alerts=1` runs the real `recipients()` + `_send()` path
     and reports exactly who it would mail, so "no alert arrived" is a
     verifiable claim rather than an assumption. Sends no incident to Mongo.
     Flattened so `?alerts=1&alerts=0` still selects the canary: the intent is
     present in the query string, and a repeated parameter must not be able to
     silently fall through to the default school-email probe. */
  const wantsAlertCanary = [].concat(req.query.alerts || []).includes('1');
  if (wantsAlertCanary) {
    let alert;
    try {
      alert = await errorAlerts.sendTestAlert();
    } catch (err) {
      console.error('[PLATFORM] Alert canary failed:', err);
      /* The canary answers with its NORMAL envelope, never a 500. The
         probe exists to report what state the alert path is in, so a
         thrown error is itself the finding - and the operator still gets
         the same JSON shape (recipients, alertEnabled, capRemaining,
         providerBlock, config, message) that every other canary answer
         has. The failure is carried in `success` and `error`. */
      return res.json({
        success: false,
        mode: 'alert',
        recipients: [],
        alertEnabled: false,
        capRemaining: null,
        throttled: false,
        providerBlock: false,
        config,
        message: `The alert canary itself threw: ${err.message}. The alert path could not be probed. Check the Render logs.`,
        error: 'Alert canary failed.',
      });
    }
    /* Audit the probe itself: it sends real mail, so who ran it and what came
       of it belong in the trail. Never allowed to fail the response — a
       canary that cannot be audited is still a canary that ran. */
    try {
      AuditService.log({
        action: 'platform.test_email.alert_canary',
        actor: _platformActor(req),
        schoolId: null,
        target: { type: 'platform', id: null, label: 'alert-canary' },
        details: {
          sent: alert.sent,
          recipients: Array.isArray(alert.recipients) ? alert.recipients.length : 0,
          throttled: !!alert.throttled,
        },
        req,
      });
    } catch (auditErr) {
      console.error('[PLATFORM] Alert canary audit failed:', auditErr);
    }

    /* The canary proves recipient resolution and SMTP delivery, and nothing
       else — it never writes an incident and sits outside the hourly cap, so
       a green probe must not be read as proof either of those works. */
    const recipients = Array.isArray(alert.recipients) ? alert.recipients : [];
    const list = recipients.join(', ') || '(none resolved)';
    const alertEnabled = alert.enabled !== false;
    /* Name the cause when the provider says so. The platform mailbox is
       blocked by Zoho in production ("550 5.4.6 Unusual sending activity
       detected"), and only a human can clear it — a generic "no email"
       makes the operator go and dig for the reason in the logs. */
    const classified = email.classifyPlatformSendError(alert.error);
    let message;
    if (alert.throttled) {
      const seconds = Math.max(1, Math.ceil((alert.retryAfterMs || 0) / 1000));
      message = `⏳ Canary already sent recently — wait ${seconds} second${seconds === 1 ? '' : 's'} before probing again.`;
    } else if (alert.sent) {
      message = alertEnabled
        ? `✅ Synthetic TEST alert sent to ${list} — check those inboxes for "[Msingi] TEST GET /api/platform/test-email". This proves recipient resolution and SMTP delivery only; it does not test the incident store or the hourly alert cap.`
        /* The canary can send even when alerts are off, so say so plainly:
           otherwise a successful probe reads as "the alert path is fine". */
        : `⚠️ Canary sent to ${list}, but ERROR_ALERTS_ENABLED=0 — real 5xx alerts are DISABLED in this environment and will never email.`;
    } else if (classified?.blocked) {
      message = `BLOCKED - the platform mailbox is blocked by the provider: ${classified.raw}. ${classified.guidance}`;
    } else if (classified?.code === 'not configured') {
      /* An unconfigured deployment is NOT a provider rejection. Saying
         "the platform sender rejected the canary with not configured"
         sent the operator looking for a provider problem they do not
         have. */
      message = `NOT CONFIGURED - this deployment has no platform SMTP credentials, so the alert path cannot send at all. ${classified.guidance}`;
    } else if (classified?.code) {
      message = `The platform sender rejected the canary with ${classified.code}: ${classified.raw}. ${classified.guidance}`;
    } else {
      message = `❌ Alert path produced no email — check Render logs for "[error-alerts]"`
        + (alert.error ? `: ${alert.error}` : '');
    }

    return res.json({
      success: alert.sent,
      mode: 'alert',
      recipients,
      alertEnabled,
      capRemaining: alert.capRemaining,
      throttled: !!alert.throttled,
      /* The SAME key on EVERY exit of this canary - the throw path above
         answers with `error: 'Alert canary failed.'`, and the normal path
         used to omit the key entirely. A consumer that reads `error` saw
         `undefined` on the ordinary failed-send case and a string on the
         rare throw case: the same key, two meanings, and a Diagnostics
         panel that shows an error only when the key is truthy stayed
         blank on the failure it exists to report. `null` means "no
         error", the same way it does everywhere else in this API. */
      error: alert.error || null,
      /* Set when the provider says the mailbox itself is blocked (Zoho
         550 5.4.6) — a human has to clear it; no code can. */
      providerBlock: !!(classified && classified.blocked),
      ...(classified ? { providerError: {
        code: classified.code,
        provider: classified.provider,
        raw: classified.raw,
        guidance: classified.guidance,
      } } : {}),
      ...(alert.throttled ? { retryAfterMs: alert.retryAfterMs } : {}),
      config,
      message,
    });
  }

  const sent = await email.sendAdminNewSchoolAlert({
    schoolName: 'TEST SCHOOL (diagnostic)',
    slug:       'test',
    adminName:  'Platform Admin',
    adminEmail: platformAddr,
    plan:       'core',
    country:    'KE', city: 'Nairobi',
    curriculum: ['CBC'], sections: ['primary'],
  });

  res.json({
    success: sent,
    config,
    message: sent
      ? `✅ Test email sent successfully to ${platformAddr}`
      : `❌ Email send failed — check Render logs for SMTP error details`,
  });
});

/* ── Platform Settings — manage branding, socials, contact info ─ */

/* PUT /api/platform/settings — update platform-level settings */
router.put('/settings', async (req, res) => {
  try {
    const {
      platformName, tagline, logoUrl, faviconUrl, primaryColor,
      contactEmail, contactPhone,
      socialLinks,  // { twitter, linkedin, facebook, instagram, youtube, whatsapp }
      firebaseServiceAccountJson,
      smtpHost, smtpPort, smtpSecure, smtpUser, smtpPass, smtpFrom, smtpFromName, smtpClearPass,
    } = req.body;

    const Settings = _model('platform_settings');

    const update = { updatedAt: new Date().toISOString() };
    if (platformName  !== undefined) update.platformName  = String(platformName).trim().slice(0, 100);
    if (tagline       !== undefined) update.tagline       = String(tagline).trim().slice(0, 300);
    if (logoUrl       !== undefined) update.logoUrl       = logoUrl ? String(logoUrl).trim() : null;
    if (faviconUrl    !== undefined) update.faviconUrl    = faviconUrl ? String(faviconUrl).trim() : null;
    if (primaryColor  !== undefined) update.primaryColor  = /^#[0-9a-f]{6}$/i.test(primaryColor) ? primaryColor : '#4f46e5';
    if (contactEmail  !== undefined) update.contactEmail  = String(contactEmail).trim().slice(0, 200);
    if (contactPhone  !== undefined) update.contactPhone  = String(contactPhone).trim().slice(0, 50);
    if (socialLinks   !== undefined && typeof socialLinks === 'object') {
      update.socialLinks = {
        twitter:   socialLinks.twitter   ? String(socialLinks.twitter).trim()   : '',
        linkedin:  socialLinks.linkedin  ? String(socialLinks.linkedin).trim()  : '',
        facebook:  socialLinks.facebook  ? String(socialLinks.facebook).trim()  : '',
        instagram: socialLinks.instagram ? String(socialLinks.instagram).trim() : '',
        youtube:   socialLinks.youtube   ? String(socialLinks.youtube).trim()   : '',
        whatsapp:  socialLinks.whatsapp  ? String(socialLinks.whatsapp).trim()  : '',
      };
    }

    /* Platform SMTP (used for schools with no SMTP of their own). The
       password is write-only: an empty/absent value keeps the saved one,
       and smtpClearPass removes it. Encryption uses platformSecrets, which
       has a key fallback chain, so this works even where SMTP_ENCRYPTION_KEY
       was never set. */
    let smtpChanged = false;
    if (smtpHost !== undefined) { update.smtpHost = smtpHost ? String(smtpHost).trim().slice(0, 255) : null; smtpChanged = true; }
    if (smtpPort !== undefined) { update.smtpPort = Number(smtpPort) || 587; smtpChanged = true; }
    if (smtpSecure !== undefined) { update.smtpSecure = !!smtpSecure; smtpChanged = true; }
    if (smtpUser !== undefined) { update.smtpUser = smtpUser ? String(smtpUser).trim().slice(0, 255) : null; smtpChanged = true; }
    if (smtpFrom !== undefined) { update.smtpFrom = smtpFrom ? String(smtpFrom).trim().slice(0, 255) : null; smtpChanged = true; }
    if (smtpFromName !== undefined) { update.smtpFromName = smtpFromName ? String(smtpFromName).trim().slice(0, 120) : null; smtpChanged = true; }
    if (smtpClearPass === true) { update.smtpPassEnc = null; smtpChanged = true; }
    else if (smtpPass !== undefined && String(smtpPass).trim() !== '') {
      update.smtpPassEnc = encrypt(String(smtpPass).trim());
      smtpChanged = true;
    }

    let firebaseChanged = false;
    if (firebaseServiceAccountJson !== undefined) {
      firebaseChanged = true;
      const raw = String(firebaseServiceAccountJson || '').trim();
      if (!raw) {
        update.firebaseServiceAccountEnc = null;
        update.firebaseProjectId = null;
        update.firebaseClientEmail = null;
        update.firebaseConfiguredAt = null;
      } else {
        if (raw.length > 65536) {
          return res.status(400).json({ error: 'Firebase service-account JSON is too large.' });
        }
        let parsed;
        try {
          parsed = JSON.parse(raw);
        } catch {
          return res.status(400).json({ error: 'Firebase service-account JSON is invalid.' });
        }
        if (parsed.type !== 'service_account' || !parsed.project_id || !parsed.client_email || !parsed.private_key) {
          return res.status(400).json({ error: 'Firebase JSON must be a complete service-account key.' });
        }
        update.firebaseServiceAccountEnc = encrypt(JSON.stringify(parsed));
        update.firebaseProjectId = String(parsed.project_id);
        update.firebaseClientEmail = String(parsed.client_email);
        update.firebaseConfiguredAt = new Date().toISOString();
      }
    }

    const doc = await Settings.findOneAndUpdate(
      { id: 'global' },
      { $set: { id: 'global', ...update } },
      { upsert: true, new: true }
    ).lean();

    if (firebaseChanged) await resetFirebaseAdmin();
    if (smtpChanged) {
      try { require('../utils/email').invalidatePlatformSenderCache(); } catch (e) { console.error('[platform/settings PUT] sender cache invalidation failed:', e.message); }
    }

    console.log('[PLATFORM] Settings updated');
    const safeSettings = { ...doc };
    delete safeSettings.firebaseServiceAccountEnc;
    delete safeSettings.smtpPassEnc;
    res.json({
      success: true,
      settings: safeSettings,
      firebaseConfigured: Boolean(doc?.firebaseServiceAccountEnc),
    });
  } catch (err) {
    console.error('[platform/settings PUT]', err);
    res.status(500).json({ error: err.message });
  }
});

/* ── Platform branding asset upload (logo/favicon) ──────────────
   Mirrors settings.js's PUT /school/logo pattern exactly — a school
   already uploads its own logo this way (base64 stored directly on its
   own doc, served back via a public binary-serving GET route) — same
   shape here, on the single global platform_settings doc instead of a
   school doc. No new file-storage infra (S3, multer-to-disk, etc.):
   base64-in-Mongo is what the already-shipped school-side feature uses,
   and a 500KB cap keeps that cheap. Replaces the old plain-URL text
   fields, which only ever accepted a real direct image URL — a pasted
   Google Drive "file" share link is an HTML viewer page, never a raw
   image, so it silently rendered nothing no matter what the rest of
   this feature did. */
function _validateBase64Image(b64, maxKB) {
  if (!/^data:image\/(jpeg|jpg|png|webp|gif|svg\+xml|x-icon|vnd\.microsoft\.icon);base64,/.test(b64)) {
    return 'Invalid image. Use JPEG, PNG, WebP, GIF, SVG, or ICO.';
  }
  const data = b64.split(',')[1] || '';
  const sizeBytes = Math.ceil(data.length * 0.75);
  if (sizeBytes > maxKB * 1024) {
    return `Image too large. Maximum size is ${maxKB} KB.`;
  }
  return null;
}

/* PUT /api/platform/settings/logo */
router.put('/settings/logo', async (req, res) => {
  try {
    const { logoBase64 } = req.body;
    if (!logoBase64) return res.status(400).json({ error: 'logoBase64 is required.' });
    const err = _validateBase64Image(logoBase64, 500);
    if (err) return res.status(400).json({ error: err });

    const Settings = _model('platform_settings');
    const logoUrl  = '/api/public/platform-asset/logo';
    const now      = new Date().toISOString();
    await Settings.updateOne(
      { id: 'global' },
      { $set: { id: 'global', logoBase64, logoUrl, updatedAt: now } },
      { upsert: true }
    );
    res.json({ success: true, logoUrl });
  } catch (err) {
    console.error('[platform/settings/logo PUT]', err);
    res.status(500).json({ error: 'Failed to upload logo.' });
  }
});

/* DELETE /api/platform/settings/logo — revert to the default wordmark */
router.delete('/settings/logo', async (req, res) => {
  try {
    const Settings = _model('platform_settings');
    await Settings.updateOne(
      { id: 'global' },
      { $set: { logoUrl: null, updatedAt: new Date().toISOString() }, $unset: { logoBase64: '' } },
      { upsert: true }
    );
    res.json({ success: true });
  } catch (err) {
    console.error('[platform/settings/logo DELETE]', err);
    res.status(500).json({ error: 'Failed to remove logo.' });
  }
});

/* PUT /api/platform/settings/favicon */
router.put('/settings/favicon', async (req, res) => {
  try {
    const { faviconBase64 } = req.body;
    if (!faviconBase64) return res.status(400).json({ error: 'faviconBase64 is required.' });
    const err = _validateBase64Image(faviconBase64, 100);
    if (err) return res.status(400).json({ error: err });

    const Settings   = _model('platform_settings');
    const faviconUrl = '/api/public/platform-asset/favicon';
    const now        = new Date().toISOString();
    await Settings.updateOne(
      { id: 'global' },
      { $set: { id: 'global', faviconBase64, faviconUrl, updatedAt: now } },
      { upsert: true }
    );
    res.json({ success: true, faviconUrl });
  } catch (err) {
    console.error('[platform/settings/favicon PUT]', err);
    res.status(500).json({ error: 'Failed to upload favicon.' });
  }
});

/* DELETE /api/platform/settings/favicon — revert to the default favicon */
router.delete('/settings/favicon', async (req, res) => {
  try {
    const Settings = _model('platform_settings');
    await Settings.updateOne(
      { id: 'global' },
      { $set: { faviconUrl: null, updatedAt: new Date().toISOString() }, $unset: { faviconBase64: '' } },
      { upsert: true }
    );
    res.json({ success: true });
  } catch (err) {
    console.error('[platform/settings/favicon DELETE]', err);
    res.status(500).json({ error: 'Failed to remove favicon.' });
  }
});

/* ── School-side dismiss (uses platform router via /api/platform/announcements/:id/dismiss)
   But schools need JWT auth, not platform key. So we expose a separate public endpoint
   in the main collections route instead. Dismiss is tracked as schoolId in dismissedBy[].
   We handle this via a special route here with a loose auth fallback: ── */

/* ══════════════════════════════════════════════════════════════
   LANDING PAGE CMS
   GET  /api/platform/landing-content  — public (registered before platformAdmin above)
   PUT  /api/platform/landing-content  — platform admin key required, partial merge
   ══════════════════════════════════════════════════════════════ */

/* Platform-admin PUT — partial merge update */
router.put('/landing-content', async (req, res) => {
  try {
    const { section, data } = req.body;
    if (!section || !data) {
      return res.status(400).json({ success: false, error: 'section and data are required.' });
    }

    const ALLOWED_SECTIONS = ['hero', 'conviction', 'ecosystem', 'showcase', 'trust', 'footer', 'seo'];
    if (!ALLOWED_SECTIONS.includes(section)) {
      return res.status(400).json({ success: false, error: `Unknown section: ${section}. Allowed: ${ALLOWED_SECTIONS.join(', ')}` });
    }

    const LC  = _model('landing_content');
    const now = new Date().toISOString();

    await LC.findOneAndUpdate(
      { id: 'global' },
      { $set: { [`content.${section}`]: data, updatedAt: now } },
      { upsert: true, new: true }
    );

    console.log(`[platform/landing-content] Section '${section}' updated`);
    return res.json({ success: true, section, updatedAt: now });
  } catch (err) {
    console.error('[platform/landing-content PUT]', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

/* ══════════════════════════════════════════════════════════════
   DEMO REQUESTS + SUPPORT TICKETS  (platform operator tooling)

   Demo requests are created by the public /api/demo flow. Auto-approved
   requests are already provisioned by the time they appear here; the
   list exists so operators can see the pipeline, approve manual-review
   requests, extend or reject tenants, and work the linked ticket.

   Tickets are platform-only (no school-facing UI): demo requests create
   one automatically, and operators can open ad-hoc support tickets.
   Support-tier operators can read; mutations stay owner-tier via the
   router-level gate above.
   ══════════════════════════════════════════════════════════════ */

const demoService = require('../services/demoService');

function _ticketActor(req) {
  return _platformActor(req);
}

/* ── Demo requests ───────────────────────────────────────────── */
router.get('/demo-requests', async (req, res) => {
  try {
    const { status, limit = 100 } = req.query;
    const q = {};
    if (status) q.status = status;
    const requests = await platformModel('demo_requests')
      .find(q)
      .sort({ createdAt: -1 })
      .limit(Math.min(parseInt(limit, 10) || 100, 500))
      .lean();
    return res.json({ success: true, requests });
  } catch (err) {
    console.error('[platform GET /demo-requests]', err);
    return res.status(500).json({ success: false, error: err.message });
  }
});

/* POST /api/platform/demo-requests/:id/assign — claim a demo request */
router.post('/demo-requests/:id/assign', async (req, res) => {
  try {
    const Requests = platformModel('demo_requests');
    const existing = await Requests.findOne({ id: req.params.id }).lean();
    if (!existing) return res.status(404).json({ success: false, error: 'Demo request not found' });

    const { operatorId } = req.body || {};
    let assigneeId = null, assigneeName = null;
    if (operatorId) {
      const operator = await _model('platform_operators').findOne({ id: String(operatorId) }).lean();
      if (!operator) return res.status(404).json({ success: false, error: 'Operator not found' });
      assigneeId = operator.id;
      assigneeName = operator.name || operator.email;
    }

    const updated = await Requests.findOneAndUpdate(
      { id: req.params.id },
      { $set: { assigneeId, assigneeName, updatedAt: new Date().toISOString() } },
      { new: true }
    ).lean();
    AuditService.log({
      action: 'platform.demo_request.assigned',
      actor: _platformActor(req), schoolId: null,
      target: { type: 'demo_request', id: updated.id, label: updated.schoolName || updated.email || null },
      details: { assigneeId, assigneeName }, req,
    });
    return res.json({ success: true, request: updated });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/demo-requests/:id', async (req, res) => {  try {
    const doc = await platformModel('demo_requests').findOne({ id: req.params.id }).lean();
    if (!doc) return res.status(404).json({ success: false, error: 'Request not found' });
    const tenant = doc.tenantId ? await _model('schools').findOne({ id: doc.tenantId }).lean() : null;
    return res.json({ success: true, request: doc, tenant });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/demo-requests/:id/approve', async (req, res) => {
  try {
    const result = await demoService.approveRequest(req.params.id, _ticketActor(req));
    if (!result.ok) return res.status(400).json({ success: false, error: result.message });
    return res.json({ success: true, data: result.data });
  } catch (err) {
    console.error('[platform demo approve]', err);
    return res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/demo-requests/:id/reject', async (req, res) => {
  try {
    const result = await demoService.rejectRequest(req.params.id, req.body?.reason, _ticketActor(req));
    if (!result.ok) return res.status(400).json({ success: false, error: result.message });
    return res.json({ success: true, data: result.data });
  } catch (err) {
    console.error('[platform demo reject]', err);
    return res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/demo-sweep', async (req, res) => {
  try {
    const stats = await demoService.sweep();
    return res.json({ success: true, data: stats });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/schools/:id/extend-demo', async (req, res) => {
  try {
    const days = parseInt(req.body?.days, 10) || undefined;
    const result = await demoService.extendDemo(req.params.id, days, _ticketActor(req));
    if (!result.ok) return res.status(400).json({ success: false, error: result.message });
    return res.json({ success: true, data: result.data });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/* ── Tickets ─────────────────────────────────────────────────── */
const TICKET_STATUSES   = ['open', 'in_progress', 'waiting', 'resolved', 'closed'];
const TICKET_PRIORITIES = ['low', 'normal', 'high', 'urgent'];
const TICKET_CATEGORIES = ['demo', 'support', 'bug', 'billing', 'feature'];

/* User-supplied search text goes into a regex — escape it so a stray `(`
   cannot throw and a pathological pattern cannot burn CPU. */
function _escapeRegex(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Every active platform operator who can read tickets — i.e. whose
 * resolved capability set includes 'tickets.view' or the '*' sentinel.
 * Used by the new-ticket notice fan-out so the right people hear about
 * new work: owner (always '*'), support_agent, onboarding, viewer, and
 * any custom template that explicitly granted tickets.view.
 *
 * Returns [{ id, name, email }]; suspended and removed operators are
 * excluded (they cannot act on the ticket anyway).
 */
async function _ticketCapableOperators() {
  const Operators = _model('platform_operators');
  const all = await Operators.find({ isActive: true, status: { $ne: 'suspended' } }).lean();
  return (all || [])
    .map(op => {
      const caps = resolveCapabilities(op);
      const canView = caps.includes('*') || caps.includes('tickets.view');
      return canView ? { id: op.id, name: op.name, email: op.email } : null;
    })
    .filter(Boolean);
}

/**
 * Fan out the new-ticket notice to every ticket-capable operator.
 * One `sendTicketNotice` call per recipient so a single bad address (a
 * typo, a bounced mailbox) never sinks the rest. All errors are
 * swallowed — the ticket itself is already persisted, so the notice is
 * best-effort, matching the existing support-reply behaviour.
 */
async function _notifyTeamOfNewTicket(ticket) {
  const operators = await _ticketCapableOperators().catch(() => []);
  const tasks = operators
    .filter(o => o.email)
    .map(o => email.sendTicketNotice({
      to: o.email,
      ref: ticket.ref,
      subject: ticket.subject,
      priority: ticket.priority,
      source: ticket.source,
      schoolName: ticket.schoolName || null,
      slaDueAt: ticket.slaDueAt,
      requesterName: ticket.requesterName || null,
    }).catch(() => {}));
  await Promise.all(tasks);
}

router.get('/tickets', async (req, res) => {
  try {
    const { status, category, q, limit = 100, assigned } = req.query;
    const filter = {};
    if (status) filter.status = { $in: String(status).split(',') };
    if (category) filter.category = category;
    /* assigned=me → only the caller's tickets; assigned=none → the
       unclaimed backlog; assigned=<operatorId> → that person's.
       `{ assigneeId: null }` matches both null and missing, so it does
       not collide with the $or the search clause builds below. */
    if (assigned === 'me') filter.assigneeId = (req.platformOperator && req.platformOperator.id) || null;
    else if (assigned === 'none') filter.assigneeId = null;
    else if (assigned) filter.assigneeId = String(assigned);
    if (q) {
      const needle = _escapeRegex(q);
      filter.$or = [
        { subject: { $regex: needle, $options: 'i' } },
        { requesterEmail: { $regex: needle, $options: 'i' } },
        { schoolName: { $regex: needle, $options: 'i' } },
        { ref: { $regex: needle, $options: 'i' } },
      ];
    }
    const tickets = await platformModel('tickets')
      .find(filter)
      .sort({ updatedAt: -1 })
      .limit(Math.min(parseInt(limit, 10) || 100, 500))
      .lean();
    return res.json({ success: true, tickets });
  } catch (err) {
    console.error('[platform GET /tickets]', err);
    return res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/tickets/:id', async (req, res) => {
  try {
    const ticket = await platformModel('tickets').findOne({ id: req.params.id }).lean();
    if (!ticket) return res.status(404).json({ success: false, error: 'Ticket not found' });
    return res.json({ success: true, ticket });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/tickets', async (req, res) => {
  try {
    const { subject, description, category, priority, requesterName, requesterEmail, schoolName, assignee } = req.body || {};
    if (!subject) return res.status(400).json({ success: false, error: 'Subject is required' });
    const Tickets = platformModel('tickets');
    const seq = await Tickets.countDocuments({});
    const now = new Date().toISOString();
    const ticket = {
      id: `tck_${crypto.randomUUID()}`,
      ref: `TCK-${String(seq + 1).padStart(4, '0')}`,
      subject: String(subject).slice(0, 200),
      description: String(description || '').slice(0, 5000),
      category: TICKET_CATEGORIES.includes(category) ? category : 'support',
      priority: TICKET_PRIORITIES.includes(priority) ? priority : 'normal',
      status: 'open',
      source: 'manual',
      requesterName: String(requesterName || '').slice(0, 120),
      requesterEmail: String(requesterEmail || '').slice(0, 200),
      schoolName: String(schoolName || '').slice(0, 160),
      tenantId: null,
      demoRequestId: null,
      assignee: assignee ? String(assignee).slice(0, 200) : null,
      assigneeId: null,
      assigneeName: assignee ? String(assignee).slice(0, 200) : null,
      tags: [],
      messages: [],
      slaDueAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      createdAt: now,
      updatedAt: now,
    };
    await Tickets.create(ticket);
    AuditService.log({
      action: 'platform.ticket.created',
      actor: _ticketActor(req),
      schoolId: null,
      target: { type: 'ticket', id: ticket.id, label: ticket.ref },
      details: { category: ticket.category },
      req,
    });
    /* Tell the whole team that can read tickets — best-effort, never
       blocks the 201. The email carries the ref, priority, source and
       SLA due date so the recipient can triage without opening the
       console. */
    _notifyTeamOfNewTicket(ticket).catch(() => {});
    return res.status(201).json({ success: true, ticket });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

router.patch('/tickets/:id', async (req, res) => {  try {
    const allowed = ['status', 'priority', 'category', 'assignee', 'subject'];
    const set = { updatedAt: new Date().toISOString() };
    for (const k of allowed) {
      if (req.body?.[k] !== undefined) set[k] = req.body[k];
    }
    if (set.status === 'resolved') set.resolvedAt = set.updatedAt;
    if (set.status === 'closed') set.closedAt = set.updatedAt;
    if (set.status && !TICKET_STATUSES.includes(set.status)) {
      return res.status(400).json({ success: false, error: 'Unknown status' });
    }
    if (set.priority && !TICKET_PRIORITIES.includes(set.priority)) {
      return res.status(400).json({ success: false, error: 'Unknown priority' });
    }
    const updated = await platformModel('tickets').findOneAndUpdate({ id: req.params.id }, { $set: set }, { new: true }).lean();
    if (!updated) return res.status(404).json({ success: false, error: 'Ticket not found' });
    AuditService.log({
      action: 'platform.ticket.updated',
      actor: _ticketActor(req),
      schoolId: null,
      target: { type: 'ticket', id: updated.id, label: updated.ref },
      details: { changes: Object.keys(set).filter((k) => k !== 'updatedAt') },
      req,
    });
    return res.json({ success: true, ticket: updated });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/* POST /api/platform/tickets/:id/assign — claim or hand over a ticket.
   `operatorId: null` (or omitted) unassigns. Keeps the legacy free-text
   `assignee` field in sync so anything still reading it keeps working. */
router.post('/tickets/:id/assign', async (req, res) => {
  try {
    const Tickets = platformModel('tickets');
    const { operatorId } = req.body || {};
    const now = new Date().toISOString();

    let assigneeId = null, assigneeName = null;
    if (operatorId) {
      const operator = await _model('platform_operators').findOne({ id: String(operatorId) }).lean();
      if (!operator) return res.status(404).json({ success: false, error: 'Operator not found' });
      assigneeId = operator.id;
      assigneeName = operator.name || operator.email;
    }

    const updated = await Tickets.findOneAndUpdate(
      { id: req.params.id },
      { $set: { assigneeId, assigneeName, assignee: assigneeName, updatedAt: now } },
      { new: true }
    ).lean();
    if (!updated) return res.status(404).json({ success: false, error: 'Ticket not found' });

    AuditService.log({
      action: 'platform.ticket.assigned',
      actor: _platformActor(req),
      schoolId: null,
      target: { type: 'ticket', id: updated.id, label: updated.ref },
      details: { assigneeId, assigneeName },
      req,
    });
    return res.json({ success: true, ticket: updated });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/* GET /api/platform/my-work — the operator's own queue.
   Readable by any authenticated operator: it only ever returns the
   caller's own assignments plus the unassigned backlog counts. */
router.get('/my-work', async (req, res) => {
  try {
    const me = req.platformOperator || { id: 'platform' };
    const Tickets = platformModel('tickets');
    const openish = ['open', 'in_progress', 'waiting'];

    const [assigned, unassigned, breached, pendingSchools, demoRequests,
           mySchools, myDemos, unassignedSchools, unassignedDemos] = await Promise.all([
      Tickets.find({ assigneeId: me.id, status: { $in: openish } }).sort({ updatedAt: -1 }).limit(50).lean(),
      Tickets.find({ assigneeId: null, status: { $in: openish } })
        .sort({ createdAt: 1 }).limit(50).lean(),
      Tickets.find({ status: { $in: openish }, slaDueAt: { $lt: new Date().toISOString() } })
        .sort({ slaDueAt: 1 }).limit(25).lean(),
      _model('schools').countDocuments({ status: 'pending' }),
      platformModel('demo_requests').countDocuments({ status: 'pending_review' }),
      /* Onboarding queue, split by ownership the same way tickets are.
         Demo requests reach the review queue as 'pending_review' (the
         statuses before it are 'pending_otp' and 'verified', which are
         still the applicant's own to finish). */
      _model('schools').find({ status: 'pending', assigneeId: me.id }).sort({ createdAt: 1 }).limit(25).lean(),
      platformModel('demo_requests').find({ status: 'pending_review', assigneeId: me.id }).sort({ createdAt: 1 }).limit(25).lean(),
      _model('schools').countDocuments({ status: 'pending', assigneeId: null }),
      platformModel('demo_requests').countDocuments({ status: 'pending_review', assigneeId: null }),
    ]);

    return res.json({
      success: true,
      operator: { id: me.id, name: me.name || null, email: me.email || null },
      assignedToMe: assigned || [],
      unassigned: unassigned || [],
      slaBreached: breached || [],
      onboarding: {
        schools: mySchools || [],
        demoRequests: myDemos || [],
      },
      counts: {
        assignedToMe: (assigned || []).length,
        unassigned: (unassigned || []).length,
        slaBreached: (breached || []).length,
        pendingSchools: pendingSchools || 0,
        demoRequests: demoRequests || 0,
        myOnboarding: (mySchools || []).length + (myDemos || []).length,
        unassignedOnboarding: (unassignedSchools || 0) + (unassignedDemos || 0),
      },
    });
  } catch (err) {
    console.error('[platform GET /my-work]', err);
    return res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/tickets/:id/messages', async (req, res) => {
  try {
    const body = String(req.body?.body || '').trim().slice(0, 5000);
    if (!body) return res.status(400).json({ success: false, error: 'Message body is required' });
    const Tickets = platformModel('tickets');
    const existing = await Tickets.findOne({ id: req.params.id }).lean();
    if (!existing) return res.status(404).json({ success: false, error: 'Ticket not found' });

    const operator = req.platformOperator;
    const internal = !!req.body?.internal;
    const message = {
      id: `msg_${crypto.randomUUID()}`,
      author: operator?.name || operator?.email || 'Platform',
      authorEmail: operator?.email || null,
      authorType: 'operator',
      internal,
      body,
      createdAt: new Date().toISOString(),
    };
    const set = { updatedAt: new Date().toISOString() };
    if (req.body?.status && TICKET_STATUSES.includes(req.body.status)) {
      set.status = req.body.status;
    } else if (!internal && existing.status === 'open') {
      /* A public reply answers the requester — wait on them from here. */
      set.status = 'waiting';
    }

    const updated = await Tickets.findOneAndUpdate(
      { id: req.params.id },
      { $push: { messages: message }, $set: set },
      { new: true }
    ).lean();

    /* Tell the requester — but never for internal notes, and never for a
       demo tenant (its addresses are fictional; outbound is suppressed).

       `emailSent` / `emailReason` are part of the response: the ticket
       reply is recorded either way (that is the primary action), but a
       reply that was NOT emailed must say so. A silent no-op that still
       answers 200 asserts a delivery that never happened. */
    let emailSent = null;
    let emailReason = null;
    if (!internal && updated.requesterEmail) {
      try {
        /* The sandbox is a tri-state and fails CLOSED. The boolean form
           (`isDemoSchool(...).catch(() => false)`) treated a school whose
           record could not be read as "not a demo" and mailed it anyway.
           A support reply to a demo tenant reaches fictional addresses
           from the platform account, which is the same class of leak the
           email sandbox exists to stop. */
        const { demoSandboxVerdict, DEMO_SANDBOX } = require('../utils/demo');
        const verdict = updated.schoolId
          ? await demoSandboxVerdict(updated.schoolId)
          : DEMO_SANDBOX.ALLOW;   // no school = platform-level mail
        if (verdict === DEMO_SANDBOX.ALLOW) {
          const email = require('../utils/email');
          await email.sendSupportReply({
            to: updated.requesterEmail,
            name: updated.requesterName,
            ref: updated.ref,
            subject: updated.subject,
            body,
            schoolName: updated.schoolName,
          }).catch(() => {});
          emailSent = true;
        } else if (verdict === DEMO_SANDBOX.SUPPRESS) {
          /* A CONFIRMED demo is working as designed - the address is
             fictional, so no email is correct. It is not a failure, so
             it gets no failure row (same as the email sandbox), but the
             operator is told the requester was not emailed. */
          emailSent = false;
          emailReason = 'demo-sandbox';
          console.warn(
            `[platform] Support reply ${updated.ref} recorded but NOT emailed - the requester belongs to a demo tenant.`
          );
        } else {
          /* UNKNOWN: the demo status could NOT be verified. This fails
             CLOSED, and the refusal is RECORDED - a refusal that leaves
             no trace is indistinguishable from a send that was never
             attempted. */
          emailSent = false;
          emailReason = 'demo-state-unverifiable';
          const email = require('../utils/email');
          email._logEmailFailure({
            schoolId: updated.schoolId,
            subject: `Re: ${updated.subject || 'support request'}`,
            to: updated.requesterEmail,
            via: 'sandbox-unknown',
            error: new Error(
              `The demo status of this school could not be verified, so the support reply was recorded but NOT emailed.`
              + ' Nothing was delivered.'
            ),
          }).catch(() => {});
          console.error(
            `[platform] Support reply ${updated.ref} recorded but NOT emailed - the demo status of school ${updated.schoolId} could not be verified.`
          );
        }
      } catch (err) {
        /* The notification layer is non-fatal, but the refusal still has
           to be visible: the requester was not emailed. */
        emailSent = false;
        emailReason = 'email-notification-failed';
        console.error(`[platform] Support reply ${updated.ref} was recorded but the requester could not be emailed:`, err.message);
      }
    }

    return res.json({ success: true, ticket: updated, emailSent, emailReason });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/* ══════════════════════════════════════════════════════════════
   Platform Team — manage named platform_operators accounts
   Gated by the 'operators.manage' capability (see
   config/platformCapabilities.js POLICY).
   ══════════════════════════════════════════════════════════════ */

/* The capability set of the caller, matching middleware/auth.js's own
   resolution so an owner or a legacy credential is always full-power. */
function _actorCaps(req) {
  return Array.isArray(req.platformCaps) ? req.platformCaps : resolveCapabilities({ tier: req.platformOperatorTier });
}
function _actor(req) {
  return req.platformOperator || { id: 'platform', name: 'Platform Admin', email: null };
}
/* Never return passwordHash or the invite token hash to a client. */
function _operatorPublic(op) {
  return {
    id: op.id,
    name: op.name,
    email: op.email,
    title: op.title || '',
    tier: op.tier,
    template: op.template || null,
    capabilities: resolveCapabilities(op),
    overrides: Array.isArray(op.capabilities) ? op.capabilities : [],
    status: op.status || (op.isActive ? 'active' : 'invited'),
    isActive: !!op.isActive,
    lastLoginAt: op.lastLoginAt || null,
    createdAt: op.createdAt || null,
    invitedBy: op.invitedBy || null,
    inviteExpiresAt: op.status === 'invited' ? (op.inviteExpiresAt || null) : null,
  };
}
function _tierForTemplate(template) {
  return template === 'owner' ? 'owner' : 'support';
}
async function _otherActiveOwnerExists(Operators, exceptId) {
  const owners = await Operators.find({ isActive: true }).lean();
  return (owners || []).some(o => o.id !== exceptId && isOwner(o));
}
function _platformUrl() {
  return appUrl();
}

/* GET /api/platform/operators/directory — minimal, active-operators-only
   list (id + name + email) used by the assignee picker. Deliberately not
   the full /operators payload: a support agent needs to be able to assign
   work without being able to see or manage the team's credentials, roles
   or statuses. */
router.get('/operators/directory', async (req, res) => {
  try {
    const operators = await _model('platform_operators')
      .find({ isActive: true, status: { $ne: 'suspended' } })
      .sort({ name: 1 })
      .lean();
    return res.json({
      success: true,
      operators: (operators || []).map(o => ({ id: o.id, name: o.name, email: o.email })),
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/* GET /api/platform/operators — list the team */
router.get('/operators', async (req, res) => {
  try {
    const operators = await _model('platform_operators').find({}).sort({ createdAt: 1 }).lean();
    return res.json({ success: true, operators: (operators || []).map(_operatorPublic) });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/* GET /api/platform/operators/capabilities — the catalogue the Team UI
   renders (capability list + role templates). Not sensitive: it describes
   the permission model, not who holds what. */
router.get('/operators/capabilities', (req, res) => {
  return res.json({
    success: true,
    capabilities: CAPABILITIES,
    groups: CAPABILITY_GROUPS,
    templates: Object.entries(TEMPLATES).map(([key, t]) => ({ key, label: t.label, description: t.description, caps: t.caps })),
    legacyTierTemplate: LEGACY_TIER_TEMPLATE,
  });
});

/* POST /api/platform/operators/invite — create an invited operator and
   email them a set-password link. */
router.post('/operators/invite', async (req, res) => {
  try {
    const parsed = parseOperatorInput(req.body, { requireName: true });
    if (!parsed.ok) return res.status(400).json({ success: false, error: { code: 'BAD_REQUEST', message: parsed.error } });
    // `toEmail` deliberately, not `email` — a local `email` would shadow the
    // module-scope `email` mailer imported at the top of this file, and the
    // invite send below would then call `.sendPlatformOperatorInvite` on a
    // string. (Caught by the operator-api test suite.)
    const { name, email: toEmail, title, template, capabilities } = parsed.value;

    const Operators = _model('platform_operators');
    const existing = await Operators.findOne({ email: toEmail }).lean();
    if (existing) return res.status(409).json({ success: false, error: { code: 'ALREADY_EXISTS', message: 'An operator with that email already exists.' } });

    /* No escalation: you cannot mint an account more powerful than you are. */
    const projected = projectedCapabilities({ template, capabilities });
    const violations = escalationViolations(_actorCaps(req), projected);
    if (violations.length) {
      return res.status(403).json({ success: false, error: { code: 'FORBIDDEN', message: `You cannot grant capabilities you do not hold: ${violations.join(', ')}` } });
    }

    const now = new Date().toISOString();
    const token = generateInviteToken();
    const expiresAt = inviteExpiryFrom();
    const operator = {
      id: `plop_${Date.now().toString(36)}${crypto.randomBytes(3).toString('hex')}`,
      name,
      email: toEmail,
      title,
      tier: _tierForTemplate(template),
      template,
      capabilities,
      status: 'invited',
      isActive: false,
      passwordHash: null,
      inviteTokenHash: hashInviteToken(token),
      inviteExpiresAt: expiresAt,
      invitedBy: { id: _actor(req).id, name: _actor(req).name, email: _actor(req).email },
      lastLoginAt: null,
      sessionsRevokedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    await Operators.create(operator);
    invalidateOperatorCache(operator.id);

    const inviteUrl = `${_platformUrl()}/platform?invite=${token}`;
    let emailSent = false;
    try {
      emailSent = await email.sendPlatformOperatorInvite({
        name,
        email: toEmail,
        inviterName: _actor(req).name,
        templateLabel: TEMPLATES[template]?.label,
        inviteUrl,
        expiresAt,
      });
    } catch (err) {
      console.error('[platform/operators/invite] email failed:', err.message);
    }

    AuditService.log({
      action: 'platform.operator.invited',
      actor: _platformActor(req),
      schoolId: null,
      target: { type: 'platform_operator', id: operator.id, label: operator.email },
      details: { template, capabilities },
      req,
    });

    return res.status(201).json({
      success: true,
      operator: _operatorPublic(operator),
      emailSent,
      /* Only surfaced when the email could not be sent (e.g. no SMTP in a
         local environment) so the inviter can deliver the link another
         way. Never returned on a successful send. */
      inviteUrl: emailSent ? undefined : inviteUrl,
    });
  } catch (err) {
    console.error('[platform/operators/invite]', err);
    return res.status(500).json({ success: false, error: err.message });
  }
});

/* POST /api/platform/operators/:id/resend-invite */
router.post('/operators/:id/resend-invite', async (req, res) => {
  try {
    const Operators = _model('platform_operators');
    const operator = await Operators.findOne({ id: req.params.id }).lean();
    if (!operator) return res.status(404).json({ success: false, error: 'Operator not found' });
    if (operator.status === 'active') return res.status(400).json({ success: false, error: 'This operator has already accepted their invite.' });
    if (operator.status === 'removed') return res.status(400).json({ success: false, error: 'This operator has been removed.' });

    const token = generateInviteToken();
    const expiresAt = inviteExpiryFrom();
    await Operators.updateOne({ id: operator.id }, {
      $set: {
        status: 'invited',
        isActive: false,
        inviteTokenHash: hashInviteToken(token),
        inviteExpiresAt: expiresAt,
        updatedAt: new Date().toISOString(),
      },
    });
    invalidateOperatorCache(operator.id);

    const inviteUrl = `${_platformUrl()}/platform?invite=${token}`;
    let emailSent = false;
    try {
      emailSent = await email.sendPlatformOperatorInvite({
        name: operator.name,
        email: operator.email,
        inviterName: _actor(req).name,
        templateLabel: TEMPLATES[operator.template]?.label,
        inviteUrl,
        expiresAt,
      });
    } catch (err) {
      console.error('[platform/operators/resend-invite] email failed:', err.message);
    }

    AuditService.log({
      action: 'platform.operator.invite_resent',
      actor: _platformActor(req), schoolId: null,
      target: { type: 'platform_operator', id: operator.id, label: operator.email },
      details: {}, req,
    });

    return res.json({ success: true, emailSent, inviteUrl: emailSent ? undefined : inviteUrl });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/* PATCH /api/platform/operators/:id — name / title / role / capabilities */
router.patch('/operators/:id', async (req, res) => {
  try {
    const Operators = _model('platform_operators');
    const operator = await Operators.findOne({ id: req.params.id }).lean();
    if (!operator) return res.status(404).json({ success: false, error: 'Operator not found' });

    const parsed = parseOperatorInput(req.body);
    if (!parsed.ok) return res.status(400).json({ success: false, error: { code: 'BAD_REQUEST', message: parsed.error } });
    const { name, title, template, capabilities } = parsed.value;

    const nextTemplate = template !== undefined ? template : (operator.template || 'custom');
    const nextCaps = req.body?.capabilities !== undefined ? capabilities : (Array.isArray(operator.capabilities) ? operator.capabilities : []);
    const projected = projectedCapabilities({ template: nextTemplate, capabilities: nextCaps });

    const violations = escalationViolations(_actorCaps(req), projected);
    if (violations.length) {
      return res.status(403).json({ success: false, error: { code: 'FORBIDDEN', message: `You cannot grant capabilities you do not hold: ${violations.join(', ')}` } });
    }
    /* Self-lockout guard: don't let a manager edit away their own access. */
    if (operator.id === _actor(req).id && !projected.includes('*') && !projected.includes('operators.manage')) {
      return res.status(400).json({ success: false, error: { code: 'SELF_LOCKOUT', message: 'You cannot remove your own team-management capability.' } });
    }
    /* Last-owner guard: demoting the final owner would leave nobody able to administer the platform. */
    if (isOwner(operator) && !isOwner({ tier: _tierForTemplate(nextTemplate), template: nextTemplate })) {
      if (!(await _otherActiveOwnerExists(Operators, operator.id))) {
        return res.status(400).json({ success: false, error: { code: 'LAST_OWNER', message: 'This is the only active owner. Promote another owner first.' } });
      }
    }

    const set = { template: nextTemplate, capabilities: nextCaps, tier: _tierForTemplate(nextTemplate), updatedAt: new Date().toISOString() };
    if (name !== undefined && name !== '') set.name = name;
    if (title !== undefined) set.title = title;
    await Operators.updateOne({ id: operator.id }, { $set: set });
    invalidateOperatorCache(operator.id);

    AuditService.log({
      action: 'platform.operator.updated',
      actor: _platformActor(req), schoolId: null,
      target: { type: 'platform_operator', id: operator.id, label: operator.email },
      details: { changes: Object.keys(set).filter(k => k !== 'updatedAt'), template: nextTemplate },
      req,
    });

    const fresh = await Operators.findOne({ id: operator.id }).lean();
    return res.json({ success: true, operator: _operatorPublic(fresh || { ...operator, ...set }) });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/* POST /api/platform/operators/:id/suspend */
router.post('/operators/:id/suspend', async (req, res) => {
  try {
    const Operators = _model('platform_operators');
    const operator = await Operators.findOne({ id: req.params.id }).lean();
    if (!operator) return res.status(404).json({ success: false, error: 'Operator not found' });
    if (operator.id === _actor(req).id) return res.status(400).json({ success: false, error: { code: 'SELF_SUSPEND', message: 'You cannot suspend your own account.' } });
    if (isOwner(operator) && !(await _otherActiveOwnerExists(Operators, operator.id))) {
      return res.status(400).json({ success: false, error: { code: 'LAST_OWNER', message: 'This is the only active owner. Promote another owner first.' } });
    }

    const now = new Date().toISOString();
    await Operators.updateOne({ id: operator.id }, { $set: { status: 'suspended', isActive: false, sessionsRevokedAt: now, updatedAt: now } });
    invalidateOperatorCache(operator.id);

    AuditService.log({ action: 'platform.operator.suspended', actor: _platformActor(req), schoolId: null, target: { type: 'platform_operator', id: operator.id, label: operator.email }, details: {}, req });
    return res.json({ success: true });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/* POST /api/platform/operators/:id/reactivate */
router.post('/operators/:id/reactivate', async (req, res) => {
  try {
    const Operators = _model('platform_operators');
    const operator = await Operators.findOne({ id: req.params.id }).lean();
    if (!operator) return res.status(404).json({ success: false, error: 'Operator not found' });
    if (operator.status === 'invited') return res.status(400).json({ success: false, error: { code: 'NOT_ACTIVE', message: 'This invite has not been accepted yet — resend the invite instead.' } });
    if (operator.status === 'removed') return res.status(400).json({ success: false, error: { code: 'REMOVED', message: 'This operator has been removed.' } });

    await Operators.updateOne({ id: operator.id }, { $set: { status: 'active', isActive: true, updatedAt: new Date().toISOString() } });
    invalidateOperatorCache(operator.id);
    AuditService.log({ action: 'platform.operator.reactivated', actor: _platformActor(req), schoolId: null, target: { type: 'platform_operator', id: operator.id, label: operator.email }, details: {}, req });
    return res.json({ success: true });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/* POST /api/platform/operators/:id/revoke-sessions — force re-login */
router.post('/operators/:id/revoke-sessions', async (req, res) => {
  try {
    const Operators = _model('platform_operators');
    const operator = await Operators.findOne({ id: req.params.id }).lean();
    if (!operator) return res.status(404).json({ success: false, error: 'Operator not found' });
    const now = new Date().toISOString();
    await Operators.updateOne({ id: operator.id }, { $set: { sessionsRevokedAt: now, updatedAt: now } });
    invalidateOperatorCache(operator.id);
    AuditService.log({ action: 'platform.operator.sessions_revoked', actor: _platformActor(req), schoolId: null, target: { type: 'platform_operator', id: operator.id, label: operator.email }, details: {}, req });
    return res.json({ success: true });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/* DELETE /api/platform/operators/:id — soft-remove (never a hard delete,
   so the audit trail keeps pointing at a real record) */
router.delete('/operators/:id', async (req, res) => {
  try {
    const Operators = _model('platform_operators');
    const operator = await Operators.findOne({ id: req.params.id }).lean();
    if (!operator) return res.status(404).json({ success: false, error: 'Operator not found' });
    if (operator.id === _actor(req).id) return res.status(400).json({ success: false, error: { code: 'SELF_REMOVE', message: 'You cannot remove your own account.' } });
    if (isOwner(operator) && !(await _otherActiveOwnerExists(Operators, operator.id))) {
      return res.status(400).json({ success: false, error: { code: 'LAST_OWNER', message: 'This is the only active owner. Promote another owner first.' } });
    }

    const now = new Date().toISOString();
    await Operators.updateOne({ id: operator.id }, {
      $set: { status: 'removed', isActive: false, sessionsRevokedAt: now, inviteTokenHash: null, inviteExpiresAt: null, updatedAt: now },
    });
    invalidateOperatorCache(operator.id);
    AuditService.log({ action: 'platform.operator.removed', actor: _platformActor(req), schoolId: null, target: { type: 'platform_operator', id: operator.id, label: operator.email }, details: {}, req });
    return res.json({ success: true });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/* ═══════════════════════════════════════════════════════════════
   REFERRAL PROGRAM — platform growth, NOT the school fee discount
   ═══════════════════════════════════════════════════════════════
   Partners are outside people ("anyone can refer a school"), so they
   have no platform login. The console manages the program, attribution
   corrections and payouts here; partners use their emailed hub link. */

/* GET /api/platform/referrals — partners, program terms and totals. */
router.get('/referrals', async (req, res) => {
  try {
    const [partners, program] = await Promise.all([
      referralService.listPartners({ limit: req.query.limit }),
      referralService.getProgramSettings(),
    ]);
    const totals = partners.reduce((acc, p) => {
      acc.signups += p.signups;
      acc.conversions += p.conversions;
      acc.pendingAmount += p.pendingAmount;
      acc.paidAmount += p.paidAmount;
      return acc;
    }, { signups: 0, conversions: 0, pendingAmount: 0, paidAmount: 0 });
    return res.json({ success: true, data: { partners, program, totals } });
  } catch (err) {
    console.error('[platform GET /referrals]', err);
    return res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: 'Failed to load referral partners.' } });
  }
});

/* GET /api/platform/referrals/settings */
router.get('/referrals/settings', async (req, res) => {
  try {
    const program = await referralService.getProgramSettings();
    return res.json({ success: true, data: program });
  } catch (err) {
    console.error('[platform GET /referrals/settings]', err);
    return res.status(500).json({ success: false, error: { message: err.message } });
  }
});

/* PUT /api/platform/referrals/settings */
router.put('/referrals/settings', async (req, res) => {
  try {
    const program = await referralService.saveProgramSettings(req.body || {});
    AuditService.log({
      action: 'platform.referral_settings.updated',
      actor: _platformActor(req),
      schoolId: null,
      target: { type: 'platform_settings', id: 'referral_program', label: 'Referral program' },
      details: program,
      req,
    });
    return res.json({ success: true, data: program });
  } catch (err) {
    console.error('[platform PUT /referrals/settings]', err);
    return res.status(500).json({ success: false, error: { message: err.message } });
  }
});

/* POST /api/platform/referrals/schools/:id/convert — record an offline
   first payment for a referred school (bank transfer, cash, etc.). The
   M-Pesa subscription callback records its own conversions automatically. */
router.post('/referrals/schools/:id/convert', async (req, res) => {
  try {
    const result = await referralService.recordConversion({
      schoolId: req.params.id,
      trigger: 'manual',
      amountPaid: req.body?.amountPaid ?? null,
      reference: req.body?.reference || null,
      note: req.body?.note || '',
      actor: _platformActor(req),
    });
    if (!result.ok) return res.status(400).json({ success: false, error: { code: result.code, message: result.message } });
    return res.json({ success: true, data: result });
  } catch (err) {
    console.error('[platform POST /referrals/schools/:id/convert]', err);
    return res.status(500).json({ success: false, error: { message: err.message } });
  }
});

/* GET /api/platform/referrals/schools — lightweight picker for attaching a
   code. Deliberately NOT GET /schools: that route computes students/staff
   stats per school (two extra queries each), which a dropdown does not
   need, and it is gated on schools.view — an operator may legitimately hold
   referrals.manage without it. Declared before /referrals/:id. */
router.get('/referrals/schools', async (req, res) => {
  try {
    const schools = await platformModel('schools').find({
      /* The canonical "not a demo" filter. The hand-rolled version
         ({isDemo:{$ne:true},slug:{$nin:['demo','msingi']}}) was a
         fourth copy of the rule, and it excluded the reserved 'msingi'
         slug for reasons that have nothing to do with demos. */
      ...demo.notDemoSchoolFilter(),
      slug: { $ne: 'msingi' }, // the platform's own reserved tenant
    })
      .select('id name slug status isActive')
      .sort({ name: 1 })
      .limit(2000)
      .lean();
    return res.json({ success: true, data: schools });
  } catch (err) {
    console.error('[platform GET /referrals/schools]', err);
    return res.status(500).json({ success: false, error: { message: err.message } });
  }
});

/* GET /api/platform/referrals/:id — partner detail with every referral. */
router.get('/referrals/:id', async (req, res) => {
  try {
    const result = await referralService.getPartner(req.params.id);
    if (!result.ok) return res.status(404).json({ success: false, error: { code: result.code, message: result.message } });
    return res.json({ success: true, data: result });
  } catch (err) {
    console.error('[platform GET /referrals/:id]', err);
    return res.status(500).json({ success: false, error: { message: err.message } });
  }
});

/* PATCH /api/platform/referrals/:id — block/reactivate, or correct the
   payout/contact details before a payout. */
router.patch('/referrals/:id', async (req, res) => {
  try {
    const result = await referralService.updatePartner(req.params.id, req.body || {});
    if (!result.ok) return res.status(400).json({ success: false, error: { code: result.code, message: result.message } });
    AuditService.log({
      action: 'platform.referral_partner.updated',
      actor: _platformActor(req),
      schoolId: null,
      target: { type: 'referral_partner', id: result.partner.id, label: result.partner.code },
      details: {
        status: req.body?.status,
        phone: req.body?.phone,
        payoutPhone: req.body?.payoutPhone,
        note: req.body?.note,
      },
      req,
    });
    return res.json({ success: true, data: result.partner });
  } catch (err) {
    console.error('[platform PATCH /referrals/:id]', err);
    return res.status(500).json({ success: false, error: { message: err.message } });
  }
});

/* POST /api/platform/referrals/:id/payouts — settle pending conversions. */
router.post('/referrals/:id/payouts', async (req, res) => {
  try {
    const result = await referralService.markPayout({
      partnerId: req.params.id,
      conversionIds: Array.isArray(req.body?.conversionIds) ? req.body.conversionIds : [],
      method: req.body?.method || 'mpesa',
      reference: req.body?.reference,
      actor: _platformActor(req),
    });
    if (!result.ok) return res.status(400).json({ success: false, error: { code: result.code, message: result.message } });
    return res.json({ success: true, data: result });
  } catch (err) {
    console.error('[platform POST /referrals/:id/payouts]', err);
    return res.status(500).json({ success: false, error: { message: err.message } });
  }
});

/* POST /api/platform/referrals/payout-requests/:id/pay — settle an
   affiliate-requested payout manually. */
router.post('/referrals/payout-requests/:id/pay', async (req, res) => {
  try {
    const result = await referralService.payPayoutRequest({
      requestId: req.params.id,
      reference: req.body?.reference,
      method: req.body?.method,
      actor: _platformActor(req),
    });
    if (!result.ok) return res.status(400).json({ success: false, error: { code: result.code, message: result.message } });
    return res.json({ success: true, data: result });
  } catch (err) {
    console.error('[platform POST /referrals/payout-requests/:id/pay]', err);
    return res.status(500).json({ success: false, error: { message: err.message } });
  }
});

/* POST /api/platform/referrals/payout-requests/:id/reject — return the
   locked conversions to the partner's available balance. */
router.post('/referrals/payout-requests/:id/reject', async (req, res) => {
  try {
    const result = await referralService.rejectPayoutRequest({
      requestId: req.params.id,
      reason: req.body?.reason || '',
      actor: _platformActor(req),
    });
    if (!result.ok) return res.status(400).json({ success: false, error: { code: result.code, message: result.message } });
    return res.json({ success: true, data: result });
  } catch (err) {
    console.error('[platform POST /referrals/payout-requests/:id/reject]', err);
    return res.status(500).json({ success: false, error: { message: err.message } });
  }
});

/* POST /api/platform/schools/:id/referral — attach or correct a school's
   referral code. `force: true` replaces an existing attribution. */
router.post('/schools/:id/referral', async (req, res) => {
  try {
    const result = await referralService.attachToSchool({
      schoolId: req.params.id,
      code: req.body?.code || '',
      force: req.body?.force === true,
      actor: _platformActor(req),
    });
    if (!result.ok) return res.status(400).json({ success: false, error: { code: result.code, message: result.message } });
    return res.json({ success: true, data: result });
  } catch (err) {
    console.error('[platform POST /schools/:id/referral]', err);
    return res.status(500).json({ success: false, error: { message: err.message } });
  }
});

module.exports = router;
// Exposed for direct unit testing — router is a function, so attaching a
// property doesn't affect `app.use('/api/platform', require(...))` usage.
module.exports._deriveSlugForOrg = _deriveSlugForOrg;
