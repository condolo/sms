const express    = require('express');
const bcrypt     = require('bcryptjs');
const crypto     = require('crypto');
const mongoose   = require('mongoose');
const { sign, verify } = require('../utils/jwt');
const { _model } = require('../utils/model');
const { findLoginCandidates, findAccountsByEmail } = require('../services/preauth-account-lookup');
const { tenantModel, tenantContext } = require('../utils/tenant-model');
const { tenantMiddleware, _findSchool, _rejectExpiredDemo } = require('../middleware/tenant');
const { authMiddleware }   = require('../middleware/auth');
const rateLimit  = require('express-rate-limit');
const email      = require('../utils/email');
const { clientIp } = require('../utils/client-ip');
const { registerFail: _registerOtpFail, clear: _clearOtpAttempts } = require('../utils/otp-attempts');
const { escapeRegex } = require('../utils/escape-regex');
const SessionService       = require('../services/sessionService');
const { revokeUserTokens, revokeIdentityTokens, getIdentityTokenVersion } = require('../utils/token-version');
const AuditService         = require('../services/audit');
const { provisionIdentityForUser } = require('../utils/provision-identities');
const { isIdentityCutoverEnabled } = require('../utils/identity-cutover');
const { MODULE_REGISTRY } = require('../config/moduleRegistry');
const { dutiesOf } = require('../utils/duties');
const { _mergeUserOverrides } = require('../middleware/rbac');
const { roleFinance, accountFinance } = require('../utils/family-finance');
const { issueCsrfCookie, clearCsrfCookie } = require('../utils/csrf');
const passwordTicket = require('../utils/password-ticket');
const { schoolLoginUrl } = require('../utils/school-url');
const demo = require('../utils/demo');
const { safeUser: _safeUser, USER_SECRET_FIELDS } = require('../utils/safe-user');
const { comparePassword, PasswordHashInfrastructureError } = require('../services/passwordHash');
const { performance } = require('perf_hooks');
const {
  LOGIN_OTP_TTL_MS,
  LOGIN_OTP_MAX_ATTEMPTS,
  LOGIN_OTP_RESEND_MS,
  LOGIN_OTP_MAX_PER_HOUR,
  claimEmailCode,
  consumeEmailCode,
} = require('../services/otpChallengeService');

const router = express.Router();

/* ── Auth cookie helper ──────────────────────────────────
   Sets the JWT as an HttpOnly cookie so JS (and XSS) cannot
   read it. Uses SameSite=Strict to reduce CSRF exposure — NOT to fully
   block it (see utils/csrf.js: a sibling *.msingi.io subdomain is
   same-site, so SameSite=Strict alone doesn't block a forged request
   from one). issueCsrfCookie() sets the actual CSRF defense — a second,
   readable-by-JS cookie every state-changing request must also echo back
   in a header, checked in middleware/auth.js.
   maxAge mirrors absoluteExpiry when available (8 h default). */
function _setAuthCookie(res, token, absoluteExpiry) {
  const maxAge = absoluteExpiry
    ? Math.max(0, new Date(absoluteExpiry) - Date.now())
    : 8 * 60 * 60 * 1000;
  res.cookie('token', token, {
    httpOnly: true,
    secure:   process.env.NODE_ENV === 'production',
    sameSite: 'strict',
    maxAge,
  });
  issueCsrfCookie(res, maxAge);
}

/* ── OAuth exchange-code store ───────────────────────────
   Single-use, 30-second codes replace JWT-in-URL.
   Map<code (64-char hex), { token, expiresAt }>
   JavaScript is single-threaded so no race conditions in
   a single process.  Codes are generated with CSPRNG.     */
const _exchangeCodes = new Map();

/**
 * Issue a short-lived exchange code for an OAuth callback.
 * Only the opaque code appears in the redirect URL — the JWT
 * stays server-side until the client calls POST /exchange.
 */
function _issueExchangeCode(token) {
  const code = crypto.randomBytes(32).toString('hex'); // 64-char hex, CSPRNG
  _exchangeCodes.set(code, { token, expiresAt: Date.now() + 30_000 });

  // Lazy cleanup — sweep expired entries each time a new code is issued
  for (const [k, v] of _exchangeCodes) {
    if (v.expiresAt <= Date.now()) _exchangeCodes.delete(k);
  }
  return code;
}

/* ── Password tickets ─────────────────────────────────────
   See utils/password-ticket.js. A force-change ticket is minted ONLY after
   the caller has proved the password (the login route's passwordExpired
   branches), and a reset ticket only after proving control of the inbox. It
   is stored hashed on the user document and is single-use.

   This exists because POST /auth/force-change used to take a bare
   client-supplied `userId` and set that account's password with no proof of
   anything — an anonymous takeover of any account whose id could be guessed
   or obtained. */
async function _mintForceChangeTicket(user, schoolId) {
  const { token, set } = passwordTicket.issueTicket('forceChange');
  await tenantModel('users', { schoolId }).updateOne({ _id: user._id }, { $set: set });
  return token;
}

/* ── OTP helpers — cryptographically secure ─────────────── */
function _genOTP() {
  return String(crypto.randomInt(100000, 999999)); // 6-digit CSPRNG
}
// Hash OTP before storing — DB breach cannot reveal pending codes
function _hashOTP(otp) {
  return crypto.createHash('sha256').update(otp).digest('hex');
}
// Timing-safe OTP comparison — prevents timing attacks
function _verifyOTP(input, storedHash) {
  try {
    const inputHash = _hashOTP(input);
    return crypto.timingSafeEqual(Buffer.from(inputHash, 'hex'), Buffer.from(storedHash, 'hex'));
  } catch {
    return false;
  }
}

/* Roles that require 2FA */
const MFA_ROLES = new Set(['superadmin', 'admin', 'deputy', 'principal', 'finance']);

/**
 * Build the JWT payload from a user document + school.
 * Single source of truth — all three login paths (password, OTP, force-change) call this.
 *
 * Includes guardianOf[] for parent/guardian roles so that report-card
 * ownership checks (GET /:id and GET /:id/pdf) can verify family links
 * without an extra DB query on every request.
 *
 * @param {Object} user   — lean user document
 * @param {string} schoolId
 * @returns {Object}      — payload passed to sign()
 */
async function _buildTokenPayload(user, schoolId, schoolDoc = null) {
  const role  = user.primaryRole || user.role;
  const payload = {
    userId:   user.id || user._id.toString(),
    schoolId: schoolId,
    email:    user.email,
    role,
    roles:    user.roles || [role],
    tv:       user.tokenVersion ?? 0,  // token version — enables revocation
  };

  /* Demo tenants: mark the token so the auth middleware only pays for the
     expiry lookup on demo sessions, never on ordinary school traffic.
     utils/demo.js isDemoSchoolDoc is THE rule — it also matches the shared
     demo template by slug, which the flag-only test below used to miss.

     The school document must be RESOLVED here, not assumed. A caller that
     passed nothing used to get a token with no `demo` claim at all, and
     middleware/auth.js only runs the expiry gate `if (payload.demo)` — so an
     unresolvable school doc silently produced a token the expiry gate would
     never look at: the same fail-open as the middleware's own tri-state bug,
     one layer further down, at mint time. When the doc cannot be resolved the
     payload now carries `demoUnverified` instead, and the middleware re-reads
     THIS school's demo state on every request that token makes.

     Never the other way round: a school that IS resolved is never marked, so
     ordinary school traffic still costs no query and carries no claim. */
  let resolvedSchoolDoc = schoolDoc || null;
  if (!schoolDoc) {
    try {
      /* One projected read, and only when the caller could not resolve the doc
         itself — every other call site already has it in hand. The projection
         takes the three demo fields plus organizationId, which the
         supplemental lookup below wants anyway, so this is not a second round
         trip on top of the old one. */
      resolvedSchoolDoc = await _model('schools')
        .findOne({ id: schoolId })
        .select('isDemo slug expiresAt organizationId')
        .lean();
    } catch { resolvedSchoolDoc = null; }   // a failed read is not a resolved school
  }
  if (demo.isDemoSchoolDoc(resolvedSchoolDoc)) {
    payload.demo = true;
    payload.demoExpiresAt = resolvedSchoolDoc.expiresAt || null;
  } else if (!resolvedSchoolDoc) {
    payload.demoUnverified = true;
  }

  /* Guardian links travel with the token whenever the account holds a
     parent/guardian role — not only when it is the PRIMARY role. A staff
     member who is also a parent (roles: ['teacher','parent']) must be able
     to switch into the parent face without a second account, and every
     parent-portal read is scoped from these arrays. For a parent-primary
     account this is exactly the old behaviour. */
  const roleList = Array.isArray(user.roles) && user.roles.length ? user.roles : [role];
  const holdsParentRole = roleList.includes('parent') || roleList.includes('guardian');
  if (role === 'parent' || role === 'guardian' || holdsParentRole) {
    payload.guardianOf = Array.isArray(user.guardianOf) ? user.guardianOf : [];
    payload.studentIds = Array.isArray(user.studentIds) ? user.studentIds : (payload.guardianOf || []);
  }
  // Include studentId for student role so portal endpoints can scope data
  if (role === 'student') {
    payload.studentId = user.studentId || null;
  }

  // extraRoles (hod / class_teacher / timetabler / exam_officer / deputy /
  // principal) and departmentId live only on the linked `teachers` record
  // (see teachers.js's TeacherUpdateSchema) — neither was ever copied onto
  // the JWT, so every server-side check gated on req.jwtUser.extraRoles
  // (teaching-assignments.js's HOD-scoped assignment management, lessons.js,
  // weekly-snapshots.js) silently evaluated as "no extra roles" for every
  // real login, regardless of what was actually set on the staff profile.
  // departmentId matters together with extraRoles, not instead of it:
  // teaching-assignments.js's HOD department-scope check is
  // `subject.departmentId !== hodDeptId` — with hodDeptId always undefined
  // (unfixed), that comparison's `&&` chain short-circuits false, meaning
  // an HOD would have been UNRESTRICTED across every department the
  // moment extraRoles alone started working, not correctly scoped to
  // their own. Both must be fixed together for HOD to mean what it says.
  // Non-fatal by the same convention as every other lookup in this
  // function — a failure here must not block login, and most users (no
  // linked teacher record) get nothing added, keeping tokens lean.
  try {
    const teacherPromise = Promise.resolve()
      .then(() => tenantModel('teachers', { schoolId })
        .findOne({ schoolId, $or: [{ userId: payload.userId }, { email: user.email }] })
        .select('extraRoles departmentId').lean())
      .catch(err => {
        console.error('[auth] _buildTokenPayload extraRoles/departmentId lookup failed (non-fatal):', err.message);
        return null;
      });
    /* Reuse the doc resolved above when it carries the field; otherwise read it
       (non-fatal) exactly as before. */
    const schoolPromise = resolvedSchoolDoc && Object.prototype.hasOwnProperty.call(resolvedSchoolDoc, 'organizationId')
      ? Promise.resolve(resolvedSchoolDoc)
      : Promise.resolve()
        .then(() => _model('schools').findOne({ id: schoolId }).select('organizationId').lean())
        .catch(() => null);

    // These reads are independent. Running them serially added two network
    // round trips to every successful password/OTP login.
    const [teacher, school] = await Promise.all([teacherPromise, schoolPromise]);
    if (Array.isArray(teacher?.extraRoles) && teacher.extraRoles.length) {
      payload.extraRoles = teacher.extraRoles;
    }
    if (teacher?.departmentId) {
      payload.departmentId = teacher.departmentId;
    }

    // C9 (D-004, Constitution §10 Stage 4) — orgId only when this school's
    // organization has explicitly opted into multi-school (multiSchoolEnabled:
    // true). Set directly from school.organizationId — NOT gated on a
    // `memberships` doc existing for this user at this school. Found live
    // (real-DB production validation, not a mock): a freshly-invited user
    // never gets an inline Membership record for their OWN home school —
    // only the one-time boot backfill (provisionMemberships()) creates those,
    // so anyone invited after boot had payload.orgId silently never set,
    // which broke _availableSchools (and therefore the School Switcher UI)
    // for them even though _resolveIdentitySchools independently proved they
    // have real multi-school access. membershipId stays best-effort metadata
    // (audit-query filter only, see server/routes/audit.js — nothing
    // authorization-relevant depends on it), looked up but never required.
    // Never fatal — a lookup failure here must not block token issuance.
    if (school?.organizationId) {
      const org = await _model('organizations').findOne({ id: school.organizationId }).select('multiSchoolEnabled').lean();
      if (org?.multiSchoolEnabled) {
        payload.orgId = school.organizationId;
        const membership = await tenantModel('memberships', { schoolId }).findOne({ userId: payload.userId }).select('id').lean();
        if (membership) {
          payload.membershipId = membership.id;
        }
      }
    }
  } catch (err) {
    console.error('[auth] _buildTokenPayload supplemental lookup failed (non-fatal):', err.message);
  }

  // Identity revocation is security-sensitive: never fabricate version zero
  // and never omit the claim on a read failure. Retry once, then fail login.
  if (user.identityId) {
    payload.identityId = user.identityId;
    try {
      payload.itv = await getIdentityTokenVersion(user.identityId);
    } catch {
      payload.itv = await getIdentityTokenVersion(user.identityId);
    }
  }

  return payload;
}

// extraRoles/departmentId are computed once in _buildTokenPayload and land
// on the JWT (req.jwtUser.extraRoles) — real, server-side authorization has
// always seen them correctly. But every login-family response builds its
// `user` object (the one the CLIENT stores and reads, e.g. useRole() in
// LessonsPage.jsx) from the raw `users` collection document, which never
// carries these fields at all (they live on the linked `teachers` record).
// The client-side extraRoles check was consequently always evaluating
// against an empty array — safe-direction (it can only under-show
// capability the server independently and correctly grants), but genuinely
// dead code. Call this on every safeUser right after computing a token
// payload so the two stay in sync — one place, not five copies that can
// drift.
function _attachExtraRoleFields(safeUser, tokenPayload) {
  if (tokenPayload?.extraRoles)   safeUser.extraRoles   = tokenPayload.extraRoles;
  if (tokenPayload?.departmentId) safeUser.departmentId = tokenPayload.departmentId;
  return safeUser;
}

// The avatar is not on the `users` document — it lives in `user_photos`, which
// is why the mobile app showed initials for everyone: the login/verify payload
// never carried a URL for <Image> to load. Same lookup and same URL shape the
// session-exchange route below already uses.
async function _attachPhotoUrl(safeUser, schoolId) {
  const uid = safeUser.id || safeUser._id?.toString();
  const photo = uid
    ? await tenantModel('user_photos', { schoolId })
      .findOne({ userId: uid, schoolId }).lean().catch(() => null)
    : null;
  safeUser.photoUrl = photo
    ? `/api/users/${uid}/photo?schoolId=${encodeURIComponent(schoolId)}`
    : null;
  return safeUser;
}

/**
 * Which schools can this identity actually log into, within one
 * organization? The single source of truth for "eligible schools" used
 * by both school-switching (_availableSchools/switch-school below) and
 * org-first login (auth-org-login, a separate file). Deliberately does
 * NOT consult `memberships` — a Membership grant (e.g. the Link Identity
 * flow, platform.js POST /memberships) records authorization intent but
 * is NOT created alongside a per-school `users` doc, so it cannot answer
 * "can this identity actually log in here." A real `users` doc carrying
 * a matching `identityId` is the only thing that can. The org boundary
 * is pushed into the query itself (schoolId: {$in: orgSchoolIds}), not
 * applied as an application-level post-filter, for defense-in-depth.
 *
 * @param {string} identityId
 * @param {string} orgId
 * @returns {Promise<Array<{schoolId: string, userId: string, slug: string, name: string}>>}
 */
async function _resolveIdentitySchools(identityId, orgId) {
  if (!identityId || !orgId) return [];
  try {
    // isActive: {$ne:false} — found live (real-DB production validation):
    // without this filter, a school an operator has disabled (PATCH
    // .../schools/:id {isActive:false}) still appeared in the org-login
    // picker and was still redeemable via complete-org-login, even though
    // direct login at that school's own subdomain is correctly blocked by
    // tenantMiddleware's isActive check. Same standard the rest of the
    // resolver already applies to the user doc.
    const orgSchools = await _model('schools')
      .find({ organizationId: orgId, isActive: { $ne: false } })
      .select('id name slug')
      .lean();
    if (!orgSchools.length) return [];
    const orgSchoolIds = orgSchools.map(s => s.id);
    const schoolMap = Object.fromEntries(orgSchools.map(s => [s.id, s]));

    const eligibleUsers = await _model('users')
      .find({ identityId, schoolId: { $in: orgSchoolIds }, isActive: { $ne: false } })
      .select('id schoolId')
      .lean();

    return eligibleUsers
      .filter(u => schoolMap[u.schoolId])
      .map(u => ({
        schoolId: u.schoolId,
        userId:   u.id,
        slug:     schoolMap[u.schoolId].slug,
        name:     schoolMap[u.schoolId].name,
      }));
  } catch (err) {
    console.error('[auth] _resolveIdentitySchools lookup failed (non-fatal):', err.message);
    return [];
  }
}

/**
 * C9 (D-004) — other schools this user can switch to without
 * re-authenticating, for the client to render a School Switcher.
 * Only non-empty when the token payload carries both orgId (this
 * user's current school's organization has multiSchoolEnabled: true)
 * and identityId (this account has been linked to a shared identity,
 * C8/MR-001 Phase 0 — unconditional, not gated by cutover). Sourced
 * from _resolveIdentitySchools, not `memberships` — see that function's
 * comment for why a Membership grant alone cannot answer this.
 *
 * @param {Object} payload — a built token payload (from _buildTokenPayload,
 *   or a verified JWT payload — same shape)
 * @returns {Promise<Array<{id: string, name: string}>>}
 */
async function _availableSchools(payload) {
  if (!payload.orgId || !payload.identityId) return [];
  /* Re-check the LIVE opt-in. The orgId claim is only minted while
     multiSchoolEnabled is true, but a JWT issued before an operator turns
     switching off still carries orgId until it expires. Without this read the
     Switch School menu would keep rendering for that session and every click
     would hit switch-school's own 403 ("not enabled"). The menu must exist
     only for organizations that currently have multi-school switched on.
     This is enrichment, not authentication: a read failure degrades to "no
     switcher" and must never fail the login-family response (which by this
     point may already have created a session, consumed an OTP or changed a
     password), the same non-fatal convention _resolveIdentitySchools uses. */
  let orgEnabled = false;
  try {
    const org = await _model('organizations')
      .findOne({ id: payload.orgId })
      .select('multiSchoolEnabled')
      .lean();
    orgEnabled = !!org?.multiSchoolEnabled;
  } catch (err) {
    console.error('[auth] availableSchools org lookup failed (non-fatal):', err.message);
    return [];
  }
  if (!orgEnabled) return [];
  const eligible = await _resolveIdentitySchools(payload.identityId, payload.orgId);
  return eligible
    .filter(s => s.schoolId !== payload.schoolId)
    .map(s => ({ id: s.schoolId, name: s.name }));
}

/* ── Temp password generator (for new user invites) ────── */
function _genTempPassword() {
  const alpha = 'ABCDEFGHJKMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz';
  const nums  = '23456789';
  let chars = '';
  // Use crypto.randomInt — CSPRNG, not Math.random
  for (let i = 0; i < 8; i++) chars += alpha[crypto.randomInt(alpha.length)];
  chars += nums[crypto.randomInt(nums.length)];
  chars += nums[crypto.randomInt(nums.length)];
  chars += '!';
  // Fisher-Yates shuffle using CSPRNG
  const arr = chars.split('');
  for (let i = arr.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr.join('');
}

/* ── Password age check (90-day policy) ─────────────────── */
const PASSWORD_MAX_DAYS = 90;
function _passwordAge(user) {
  const ref = user.passwordChangedAt || user.createdAt;
  if (!ref) return 0;
  return Math.floor((Date.now() - new Date(ref)) / (1000 * 60 * 60 * 24));
}

/* ── Layer 1: IP-level limiter — platform-wide abuse protection ─
   Catches credential-stuffing bots and scanner IPs before they reach
   the DB. Limit is generous enough for a school computer lab — or a
   ~100-person teacher training session on one venue's WiFi — logging in
   simultaneously, but blocks sustained volumetric attacks. Raised from
   100 to 300 alongside index.js's own authLimiter (the outer, MORE
   restrictive per-IP gate this route sits behind): that one was raised
   for the exact same reason, and leaving this one at 100 would have just
   made IT the new bottleneck the moment the outer limiter stopped being
   the tightest.
   Keyed via clientIp() (utils/client-ip.js): req.ip in the current
   DNS-only deployment; cf-connecting-ip only when CLOUDFLARE_PROXYING=true.               ── */
const loginIpLimiter = rateLimit({
  windowMs:       15 * 60 * 1000,
  max:            300,
  standardHeaders: true,
  legacyHeaders:   false,
  skip:           () => process.env.NODE_ENV === 'test',
  keyGenerator:   clientIp, // shared utils/client-ip.js (audit finding 7)
  message:        { error: 'Too many requests from this network. Please try again in 15 minutes.' },
});

/* ── Layer 2: Per-account failure tracker (MongoDB-backed) ──────
   Progressive lockouts: 5→1min  10→15min  20→1hr  30→24hr+alert
   Only failed logins count; cleared on any successful auth.
   Shared across all server instances — survives restarts.        ── */
const SecurityService = require('../services/securityService');

/* POST /api/auth/login
   Body: { email | identifier, password }
   Header: X-School-Slug: demo         (or resolved from subdomain by tenant middleware)
   Returns: { token, user, school } — or, for platform: 'mobile', the same
   payload inside { success, data } with no cookie (students sign in this way).
*/
/* ── Canonical login handler ─────────────────────────────────
   Shared by POST /login (the school is resolved by tenantMiddleware
   from the subdomain or X-School-Slug header) and
   POST /login-credentials (the school is discovered from the
   credentials themselves). Everything after tenant resolution lives
   here exactly once, so the two doors cannot drift on first-login,
   password-expiry, MFA, session, cookie or mobile-token behaviour. */
async function _handleLogin(req, res, { preverifiedUser = null, identity = null, lockChecked = false } = {}) {
  try {
    // NOTE: renamed to userEmail to avoid shadowing the module-level `email` import
    // 'identifier' supports admission-number login for students; falls back to 'email' for staff
    const { email: userEmail, password, identifier } = req.body;
    // typeof first for the identifier too: a non-string identifier/email has no
    // .toLowerCase(), so the very next line threw a TypeError the catch turned
    // into a 500 — a client-input 500. Same 400 envelope as a missing one.
    const rawLoginId = identifier || userEmail;
    if (rawLoginId != null && typeof rawLoginId !== 'string') {
      return res.status(400).json({ error: 'Email or admission number and password required' });
    }
    const loginId = (rawLoginId || '').toLowerCase().trim();
    // typeof password first: a non-string password reaches comparePassword,
    // where bcrypt rejects it; the worker path surfaces that as a 500.
    if (!loginId || typeof password !== 'string' || !password) return res.status(400).json({ error: 'Email or admission number and password required' });

    // Layer 2: per-account lock (progressive: 5→1min, 10→15min, 20→1hr, 30→24hr)
    // The school-less credentials door already performed this exact lock
    // check before resolving the school; avoid the duplicate DB read.
    if (!lockChecked) {
      const retryAfter = await SecurityService.checkAccountLock(req.school.id, loginId);
      if (retryAfter !== null) {
        return res.status(429).json({
          error: 'Too many failed login attempts. Please wait before trying again.',
          retryAfter,
        });
      }
    }

    const User   = tenantModel('users', { schoolId: req.school.id });
    const School = _model('schools');

    // Find user regardless of isActive so we can give a clear pending message
    // Students log in with admission number stored in `username` field; staff use email.
    // The school-less credentials door already proved the password and fetched
    // the full tenant-scoped user; reuse it instead of paying for bcrypt twice.
    const user = preverifiedUser || await User.findOne({
      $or: [
        { email: loginId,    schoolId: req.school.id },
        { username: loginId, schoolId: req.school.id },
      ],
    }).lean();

    if (!user) {
      SecurityService.recordFail(req.school.id, loginId, clientIp(req), req.school).catch(() => {});
      return res.status(401).json({ error: 'Invalid email or password' });
    }

    // If user is inactive, check whether school is pending approval
    if (!user.isActive) {
      const school = await School.findOne({ id: req.school.id }).lean();
      if (school?.status === 'pending') {
        return res.status(403).json({
          error: 'pending_approval',
          message: 'Your school is currently under review. You will receive an email within 24 hours once approved.'
        });
      }
      if (school?.status === 'rejected') {
        return res.status(403).json({
          error: 'rejected',
          message: 'Your school registration was not approved. Please contact support at support@msingi.io.'
        });
      }
      return res.status(403).json({ error: 'Account inactive. Please contact your school administrator.' });
    }

    // C8/MR-001 Phase 3 (ADR-0003, Cutover) — fetch the shared identity
    // ONCE, reused below for both the password check and the mfaEnabled
    // read further down. Disabled by default — see
    // server/utils/identity-cutover.js. `identityLookupAttempted` is
    // tracked SEPARATELY from `identity` itself: a dangling identityId
    // (fetch attempted, resolves null) or an unusable passwordHash must
    // be treated as a credential mismatch, not silently fall back to
    // users.password — falling back would mask exactly the divergence
    // the Phase 2 qa-health gate exists to catch before cutover is ever
    // turned on. Collapsing these into one nullable variable was a real
    // bug caught by this phase's own tests: `identity` alone can't
    // distinguish "never looked up" from "looked up, found nothing."
    const identityLookupAttempted = isIdentityCutoverEnabled() && !!user.identityId;
    if (identityLookupAttempted && !identity) {
      identity = await _model('identities').findOne({ id: user.identityId }).lean();
    }

    const match = preverifiedUser
      ? true
      : identityLookupAttempted
        ? (identity?.passwordHash?.startsWith('$2') ? await comparePassword(password, identity.passwordHash) : false)
        : (user.password?.startsWith('$2') ? await comparePassword(password, user.password) : false); // reject any account that lacks a bcrypt hash

    if (!match) {
      SecurityService.recordFail(req.school.id, loginId, clientIp(req), req.school).catch(() => {});
      return res.status(401).json({ error: 'Invalid email or password' });
    }

    const _userId = user.id || user._id.toString();

    // ── First-login forced change (new user temp password or admin reset) ──
    if (user.mustChangePassword || user.mustChangePwd) {
      SecurityService.clearFail(req.school.id, loginId).catch(() => {});
      if (_isMobileClient(req)) {
        return res.status(403).json({
          success: false,
          error: {
            code: 'PASSWORD_EXPIRED',
            message: 'Your administrator set a temporary password. Change it on the school website, then sign in here.',
          },
        });
      }
      return res.json({
        passwordExpired: true,
        reason: 'first_login',
        // A one-shot ticket, NOT the userId: the password was just proved, so
        // this caller may set a new one once. Nothing else may.
        ticket:     await _mintForceChangeTicket(user, req.school.id),
        schoolId:   req.school.id,
        // Beats detectSchool() on an org portal, where the subdomain is the
        // ORGANISATION slug and /force-change would 404 resolving it.
        schoolSlug: req.school.slug,
        hint:       'Your administrator has set a temporary password. Please choose your own password to continue.'
      });
    }

    // ── 90-day password rotation policy ────────────────────
    // userId uses custom id if available; falls back to MongoDB _id string.
    // The force-change route accepts both via $or lookup.
    const ageDays = _passwordAge(user);
    if (ageDays >= PASSWORD_MAX_DAYS) {
      SecurityService.clearFail(req.school.id, loginId).catch(() => {});
      // Send expiry email (non-blocking, deduplication by day)
      _checkPasswordExpiryAndNotify(user, req.school).catch(() => {});
      if (_isMobileClient(req)) {
        return res.status(403).json({
          success: false,
          error: {
            code: 'PASSWORD_EXPIRED',
            message: 'Your password has expired. Change it on the school website, then sign in here.',
          },
        });
      }
      return res.json({
        passwordExpired: true,
        reason: 'expired',
        // Same one-shot ticket as the first_login branch above.
        ticket:     await _mintForceChangeTicket(user, req.school.id),
        schoolId:   req.school.id,
        schoolSlug: req.school.slug,
        hint:       `Your password is ${ageDays} days old. For your security, please set a new password to continue.`
      });
    }

    // ── Proactive expiry reminder (≤ 7 days left) ──────────
    if (ageDays >= PASSWORD_MAX_DAYS - 7) {
      _checkPasswordExpiryAndNotify(user, req.school).catch(() => {});
    }

    // ── 2FA for privileged roles ─────────────────────────────
    // Applies to: superadmin, admin, deputy, finance
    // Can be disabled per-user with mfaEnabled: false
    // Skipped for the demo school — demo accounts have no real email inboxes
    const userRole   = user.primaryRole || user.role;
    /* utils/demo.js isDemoSchoolDoc is the ONE canonical "is this a demo?"
       rule. Six inline copies of it used to live in this file and they
       drifted apart — one of them matched the template by ID, which
       silently blackholed any real school that id was pointed at. */
    const isDemo     = demo.isDemoSchoolDoc(req.school);
    // C8/MR-001 Phase 3 — mfaEnabled becomes identity-level once cutover
    // is live and this user has one (ADR-0003 Decision 4, Open Question
    // 3 — a deliberate, tested decision, not a silent behavior change).
    const mfaEnabled = identity ? identity.mfaEnabled : user.mfaEnabled;
    if (!isDemo && MFA_ROLES.has(userRole) && mfaEnabled !== false) {
      const otp      = _genOTP();
      const otpHash  = _hashOTP(otp);          // store hash, not plaintext
      const expiry   = new Date(Date.now() + 5 * 60 * 1000).toISOString(); // 5 min
      await tenantModel('users', { schoolId: req.school.id }).updateOne({ _id: user._id }, { mfaOtp: otpHash, mfaExpiry: expiry });

      /* The password is already verified by the time we get here, so there is
         no enumeration left to protect: if the code cannot be delivered, SAY
         SO. This used to be fire-and-forget, and sendLoginOTP reports a failed
         send by RETURNING FALSE, not by rejecting — so the .catch() never
         fired, nothing was logged, and the caller was told "a code has been
         sent" to an inbox that never received one. Same fix in
         _stepUpIfRequired and _completeOrgLoginSession below.
         clearFail moves above the send on purpose: the password was correct,
         so a mail failure must not leave the failed-attempt counter hot. */
      SecurityService.clearFail(req.school.id, loginId).catch(() => {});
      const sent = await email.sendLoginOTP({
        name:        user.name,
        email:       user.email,
        otp,                                   // send plaintext code, store hash
        schoolName:  req.school.name || req.school.slug,
        schoolEmail: req.school.systemEmail || '',
        schoolId:    req.school.id,
      }).catch(err => { console.error('[2FA email]', err.message); return false; });

      if (!sent) {
        console.error(`[auth/login] 2FA email to ${user.email} was NOT delivered — refusing the challenge rather than claiming it was sent.`);
        return res.status(502).json({
          success: false,
          error: {
            code:    'MFA_EMAIL_FAILED',
            message: "We could not email your verification code. Please try again, or ask your administrator to check the school's email settings.",
          },
        });
      }

      return res.json({
        mfaRequired: true,
        userId:      _userId,
        schoolId:    req.school.id,
        // Additive: the app needs the school to finish the challenge when it
        // signed in WITHOUT a school (POST /login-credentials). Web ignores it.
        schoolSlug:  req.school.slug,
        schoolName:  req.school.name || req.school.slug,
        hint:        `A 6-digit code has been sent to ${user.email.replace(/(.{2})(.*)(@.*)/, '$1***$3')}`
      });
    }

    AuditService.log({ action: 'auth.login', actor: { userId: user.id, role: userRole, email: user.email }, schoolId: req.school.id, req });

    const safeUser = _safeUser(user);
    const allRoles = Array.isArray(user.roles) && user.roles.length ? user.roles : [userRole];
    const [, { sessionId, absoluteExpiry }, tokenPayload, , mergedPerms] = await Promise.all([
      tenantModel('users', { schoolId: req.school.id }).updateOne(
        { _id: user._id }, { lastLogin: new Date().toISOString() },
      ),
      SessionService.createSession(
        _userId, req.school.id, userRole,
        clientIp(req),
        req.headers['user-agent'] || '',
      ),
      _buildTokenPayload(user, req.school.id, req.school),
      _attachPhotoUrl(safeUser, req.school.id),
      _loadMergedPermissions(req.school.id, allRoles, user.id),
    ]);
    const token = sign({ ...tokenPayload, sessionId, absoluteExpiry });

    // Check trial expiry and send reminder if needed
    _checkTrialAndNotify(req.school).catch(() => {});

    _attachExtraRoleFields(safeUser, tokenPayload);
    if (mergedPerms !== null) safeUser.permissions = mergedPerms;

    const availableSchools = _isMobileClient(req)
      ? []
      : await _availableSchools(tokenPayload);

    SecurityService.clearFail(req.school.id, loginId).catch(() => {});
    // The app presents platform: 'mobile' and gets the token in the body — no
    // cookies, same contract as /otp/verify (see "Mobile sign-in" below). This
    // is what lets students, who have no email on file, sign in by admission
    // number.
    if (_isMobileClient(req)) {
      return res.json({ success: true, data: { token, user: safeUser, school: req.school, absoluteExpiry } });
    }
    _setAuthCookie(res, token, absoluteExpiry);
    res.json({
      user: safeUser, school: req.school, absoluteExpiry, moduleRegistry: MODULE_REGISTRY,
      ...(availableSchools.length ? { availableSchools } : {}),
    });
  } catch (err) {
    console.error('[auth/login]', err);
    res.status(500).json({ error: 'Login failed' });
  }
}

router.post('/login', loginIpLimiter, tenantMiddleware, _handleLogin);

/* ── POST /api/auth/login-credentials — sign in with no school slug ──
   The mobile shape of login: email (or admission number) + password, and
   the school is discovered from the account instead of being chosen by the
   user first. The tenant-scoped /login stays the primary door — this route
   never replaces it and delegates to the same handler once it knows the
   school.

   Safety rules, each one load-bearing:
     • No enumeration: an unknown account, a wrong password and a locked
       account all cost the same work (the dummy bcrypt compare below) and
       answer the same generic 401.
     • No password oracle: when the credentials happen to exist at more
       than one school, the school list is only returned AFTER the password
       has been proved — a stranger learns nothing.
     • The per-account lock still applies: a locked account cannot walk in
       through this door, and failures through this door still increment the
       same per-school counter (so brute force cannot dodge the lockout by
       omitting the slug).
     • Bounded: at most five accounts are examined; a pathological identifier
       cannot turn login into a scan.
     • One code path: on a single match the request is handed to
       _handleLogin with req.school set, so MFA, password expiry, session
       records, cookies and mobile tokens are identical to /login. */

/* A fixed, never-matching bcrypt hash. Comparing against it when no account
   was found makes "no such email" cost roughly what "wrong password" costs,
   instead of returning in ~1ms and revealing which emails exist. Generated
   once, self-contained (bcrypt hashes carry their salt). */
const TIMING_DUMMY_HASH = '$2a$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy';

/** The same password rule /login applies, including identity cutover. */
async function _candidatePasswordMatches(candidate, password) {
  try {
    if (isIdentityCutoverEnabled() && candidate.identityId) {
      const identity = await _model('identities').findOne({ id: candidate.identityId }).lean();
      return {
        match: identity?.passwordHash?.startsWith('$2')
          ? await comparePassword(password, identity.passwordHash)
          : false,
        identity,
      };
    }
    return {
      match: candidate.password?.startsWith('$2')
        ? await comparePassword(password, candidate.password)
        : false,
      identity: null,
    };
  } catch (err) {
    if (err instanceof PasswordHashInfrastructureError) throw err;
    return { match: false, identity: null };
  }
}

/** Load the full user and prove the credential snapshot still matches. */
async function _loadVerifiedFullUser({ schoolId, candidate, identity, password }) {
  const candidateId = candidate?.id || String(candidate?._id || '');
  const fullUser = await tenantModel('users', { schoolId })
    .findOne(_challengeUserFilter(candidateId)).lean();
  if (!fullUser) return null;

  let verifiedIdentity = identity ?? null;
  if (isIdentityCutoverEnabled() && fullUser.identityId) {
    const currentIdentity = await _model('identities').findOne({ id: fullUser.identityId }).lean();
    if (!currentIdentity?.passwordHash?.startsWith('$2')
      || currentIdentity.passwordHash !== identity?.passwordHash) {
      if (!currentIdentity?.passwordHash?.startsWith('$2')
        || !await comparePassword(password, currentIdentity.passwordHash)) {
        return null;
      }
    }
    verifiedIdentity = currentIdentity;
  } else if (fullUser.identityId !== candidate?.identityId
    || fullUser.password !== candidate?.password) {
    if (!fullUser.password?.startsWith('$2') || !await comparePassword(password, fullUser.password)) {
      return null;
    }
  }

  return { fullUser, identity: verifiedIdentity };
}

async function _timedLogin(timing, key, fn) {
  const started = performance.now();
  try {
    return await fn();
  } finally {
    if (timing) timing[key] = Math.round((performance.now() - started) * 10) / 10;
  }
}

router.post('/login-credentials', loginIpLimiter, async (req, res) => {
  const timing = process.env.AUTH_LOGIN_TIMING === '1' ? {} : null;
  const requestStarted = performance.now();
  try {
    const { email: userEmail, password, identifier } = req.body || {};
    const loginId = String((identifier || userEmail) || '').toLowerCase().trim();
    // typeof password first: a non-string password reaches comparePassword,
    // where bcrypt rejects it; the worker path surfaces that as a 500.
    if (!loginId || typeof password !== 'string' || !password) {
      return res.status(400).json({ error: 'Email or admission number and password required' });
    }

    /* The one legitimate cross-tenant user read: before a school is known
       there is nothing to scope to. It lives in
       services/preauth-account-lookup.js — bounded, projected, and never
       echoed back — so every sign-in door shares the reviewed exception. */
    const projection = 'id schoolId email username password identityId isActive role primaryRole roles';
    const candidates = await _timedLogin(timing, 'searchMs', () => findLoginCandidates(loginId, projection));

    if (!candidates.length) {
      await comparePassword(password, TIMING_DUMMY_HASH).catch(() => false);
      return res.status(401).json({ error: 'Invalid email or password' });
    }

    // Bounded by findLoginCandidates (at most five accounts) and offloaded to
    // the password worker pool, so these comparisons can safely run together.
    // Serialising them made a five-account identifier cost the sum of five
    // cost-12 bcrypt compares — seconds, with no extra traffic.
    const results = await _timedLogin(timing, 'passwordMs', () => Promise.all(
      candidates.map(candidate => _candidatePasswordMatches(candidate, password)),
    ));
    const matches = [];
    for (let i = 0; i < candidates.length; i += 1) {
      if (results[i]?.match) matches.push({ candidate: candidates[i], identity: results[i].identity });
    }

    if (!matches.length) {
      /* Record the failure against every candidate school so the normal
         per-account lock still tightens. No school name is known here. */
      for (const candidate of candidates) {
        SecurityService.recordFail(candidate.schoolId, loginId, clientIp(req), {}).catch(() => {});
      }
      return res.status(401).json({ error: 'Invalid email or password' });
    }

    /* The password proved, so a lockout is now the caller's own business. */
    const lockResults = await _timedLogin(timing, 'lockMs', () => Promise.all(
      matches.map(({ candidate }) => SecurityService.checkAccountLock(candidate.schoolId, loginId)),
    ));
    const retryAfter = lockResults.find(value => value != null);
    if (retryAfter !== undefined) {
      return res.status(429).json({
        error: 'Too many failed login attempts. Please wait before trying again.',
        retryAfter,
      });
    }

    const schools = [];
    const expiredDemo = [];
    const schoolByMatchId = new Map();
    const resolvedSchools = await _timedLogin(timing, 'schoolMs', () => Promise.all(matches.map(async ({ candidate }) => {
      const school = await _findSchool({ id: candidate.schoolId });
      return school ? { school, candidate } : null;
    })));
    for (const resolved of resolvedSchools) {
      if (!resolved) continue;
      const { school, candidate } = resolved;
      if (!school.isActive) continue;
      if (demo.isExpired(school)) { expiredDemo.push(school); continue; }
      schools.push(school);
      schoolByMatchId.set(school.id, candidate);
    }

    if (!schools.length) {
      if (expiredDemo.length) return _rejectExpiredDemo(res, expiredDemo[0]);
      return res.status(401).json({ error: 'Invalid email or password' });
    }

    if (schools.length > 1) {
      /* One password, several schools — the app must not stop to ask which
         one. For mobile we sign in to EVERY school the password proved and
         return the extra sessions alongside the primary one, so switching is
         a local token swap (no second password prompt, no picker). The picker
         remains only for accounts that cannot be signed in silently at a
         school: MFA roles, a forced password change, or a 90-day expiry —
         those are controls a silent session would bypass. */
      if (_isMobileClient(req)) {
        const signedIn = [];
        let credentialValid = 0;
        for (const school of schools) {
          const candidate = schoolByMatchId.get(school.id);
          const verifiedUser = await _loadVerifiedFullUser({
            schoolId: school.id,
            candidate,
            identity: matches.find(m => m.candidate === candidate)?.identity ?? null,
            password,
          });
          if (!verifiedUser) continue;
          credentialValid += 1;
          const { fullUser } = verifiedUser;
          if (!fullUser.isActive) continue;
          if (fullUser.mustChangePassword || fullUser.mustChangePwd) continue;
          if (_passwordAge(fullUser) >= PASSWORD_MAX_DAYS) continue;
          const role = fullUser.primaryRole || fullUser.role;
          const isDemoSchool = demo.isDemoSchoolDoc(school);   // the canonical rule
          if (!isDemoSchool && MFA_ROLES.has(role) && fullUser.mfaEnabled !== false) continue;
          const lastLogin = fullUser.lastLogin || '';
          const session = await _issueMobileSession(req, fullUser, school, {
            action: 'auth.login.credentials',
          });
          signedIn.push({ session, lastLogin });
        }

        if (credentialValid === 0) {
          return res.status(401).json({ error: 'Invalid email or password' });
        }

        if (signedIn.length > 0) {
          // The school used most recently opens first; the rest ride along.
          signedIn.sort((a, b) => String(b.lastLogin).localeCompare(String(a.lastLogin)));
          const [primary, ...others] = signedIn;
          return res.json({
            success: true,
            data: { ...primary.session, linkedSchools: others.map(o => o.session) },
          });
        }
        // Every school needs a step a silent session would skip → picker.
      }

      return res.status(409).json({
        error: 'multiple_schools',
        message: 'This sign-in works at more than one school. Choose one to continue.',
        schools: schools.map(s => ({ id: s.id, slug: s.slug, name: s.name, logoUrl: s.logoUrl ?? null })),
      });
    }

    /* Hand over to the canonical handler with the tenant resolved. The
       password is already proved; fetch the full tenant-scoped user once for
       expiry/MFA/session fields and skip the duplicate bcrypt comparison. */
    req.school = schools[0];
    const verified = matches.find(({ candidate }) => candidate.schoolId === schools[0].id);
    const verifiedUser = await _timedLogin(timing, 'fullUserMs', () => _loadVerifiedFullUser({
      schoolId: schools[0].id,
      candidate: verified?.candidate,
      identity: verified?.identity ?? null,
      password,
    }));
    if (!verifiedUser) return res.status(401).json({ error: 'Invalid email or password' });

    return await _timedLogin(timing, 'handleLoginMs', () => _handleLogin(req, res, {
      preverifiedUser: verifiedUser.fullUser,
      identity: verifiedUser.identity,
      lockChecked: true,
    }));
  } catch (err) {
    console.error('[auth/login-credentials]', err);
    if (err instanceof PasswordHashInfrastructureError) {
      return res.status(503).json({ error: 'Authentication is temporarily unavailable. Please try again.' });
    }
    res.status(500).json({ error: 'Login failed' });
  } finally {
    if (timing) {
      timing.totalMs = Math.round((performance.now() - requestStarted) * 10) / 10;
      console.info('[auth/login-credentials:timing]', JSON.stringify(timing));
    }
  }
});

/* POST /api/auth/verify-otp — complete 2FA login */
const otpLimiter = rateLimit({
  keyGenerator: clientIp, // shared utils/client-ip.js (audit finding 7)
  windowMs: 5 * 60 * 1000,
  max: 10,
  message: { error: 'Too many OTP attempts. Please try again.' },
  skip: () => process.env.NODE_ENV === 'test',
});

router.post('/verify-otp', otpLimiter, tenantMiddleware, async (req, res) => {
  try {
    const { userId, otp } = req.body;
    // typeof first for both: a non-string reaches .trim() below (otp) or the
    // ObjectId / regex path (userId) and throws a TypeError the catch turns
    // into a 500 — a client-input 500, not a server fault.
    if (!userId || typeof userId !== 'string' || typeof otp !== 'string' || !otp) {
      return res.status(400).json({ error: 'userId and otp required' });
    }

    const User  = tenantModel('users', { schoolId: req.school.id });
    const isOid = /^[0-9a-f]{24}$/i.test(userId);
    const userQ  = isOid
      ? { $or: [{ id: userId }, { _id: new mongoose.Types.ObjectId(userId) }], schoolId: req.school.id }
      : { id: userId, schoolId: req.school.id };

    const user = await User.findOne(userQ).lean();
    if (!user || !user.isActive) return res.status(401).json({ error: 'Incorrect code. Please check your email and try again.' });

    if (!user.mfaOtp || !user.mfaExpiry) {
      return res.status(400).json({ error: 'No pending OTP. Please sign in again.' });
    }
    // Per-account wrong-code budget (audit finding 14): keyed by user + the
    // stored hash, so a freshly issued code starts a fresh count.
    const _otpKey = `${user.id || user._id}:${user.mfaOtp}`;
    if (new Date() > new Date(user.mfaExpiry)) {
      _clearOtpAttempts(_otpKey);
      await User.updateOne({ _id: user._id }, { $unset: { mfaOtp: 1, mfaExpiry: 1 } });
      return res.status(400).json({ error: 'Code expired. Please sign in again to get a new code.' });
    }
    // Timing-safe comparison against stored hash
    if (!_verifyOTP(otp.trim(), user.mfaOtp)) {
      const attempt = _registerOtpFail(_otpKey, user.mfaExpiry);
      if (attempt.exhausted) {
        _clearOtpAttempts(_otpKey);
        await User.updateOne({ _id: user._id }, { $unset: { mfaOtp: 1, mfaExpiry: 1 } });
        return res.status(429).json({ error: 'Too many incorrect codes. Please sign in again to get a new code.' });
      }
      return res.status(401).json({ error: 'Incorrect code. Please check your email and try again.' });
    }
    _clearOtpAttempts(_otpKey);

    // Compare-and-consume: only the request that atomically clears the live
    // hash may continue. A client timeout/retry can no longer spend the code
    // and then race a second verifier into "used" while both issue sessions.
    const consumed = await User.findOneAndUpdate(
      { _id: user._id, isActive: true, mfaOtp: user.mfaOtp, ..._dateAfterExpr('mfaExpiry', new Date()) },
      { $unset: { mfaOtp: 1, mfaExpiry: 1 }, $set: { lastLogin: new Date().toISOString() } },
      { returnDocument: 'after' },
    ).lean();
    if (!consumed) return res.status(401).json({ error: 'Incorrect or already used code. Please check your email and try again.' });

    // tenantMiddleware already resolved a projected, session-safe school.
    // Re-reading the full document here previously pulled multi-MB image
    // payloads into every MFA response (measured 5–6s school reads).
    const school = req.school;

    const _otpUserId   = user.id || user._id.toString();
    const _otpUserRole = user.primaryRole || user.role;

    const { sessionId: otpSessionId, absoluteExpiry: otpAbsExpiry } = await SessionService.createSession(
      _otpUserId, user.schoolId, _otpUserRole,
      clientIp(req),
      req.headers['user-agent'] || '',
    );

    const otpTokenPayload = await _buildTokenPayload(user, user.schoolId, school);
    const token = sign({ ...otpTokenPayload, sessionId: otpSessionId, absoluteExpiry: otpAbsExpiry });

    // Attach merged role permissions so sidebar filters correctly (same as regular login)
    const safeUser = _safeUser(user);
    _attachExtraRoleFields(safeUser, otpTokenPayload);
    await _attachPhotoUrl(safeUser, user.schoolId);
    const otpAllRoles = Array.isArray(user.roles) && user.roles.length ? user.roles : [_otpUserRole];
    const otpMergedPerms = await _loadMergedPermissions(user.schoolId, otpAllRoles, user.id);
    if (otpMergedPerms !== null) safeUser.permissions = otpMergedPerms;

    const otpAvailableSchools = _isMobileClient(req)
      ? []
      : await _availableSchools(otpTokenPayload);

    _checkTrialAndNotify(school).catch(() => {});
    // Mobile clients (the app) get the token in the body and NO cookies — see
    // the "Mobile sign-in" section below for why that is also what keeps the
    // CSRF double-submit check out of the app's way. Web keeps the HttpOnly
    // cookie, and its JS still can never read the token.
    if (_isMobileClient(req)) {
      return res.json({ success: true, data: { token, user: safeUser, school, absoluteExpiry: otpAbsExpiry } });
    }

    _setAuthCookie(res, token, otpAbsExpiry);
    res.json({
      user: safeUser, school, absoluteExpiry: otpAbsExpiry, moduleRegistry: MODULE_REGISTRY,
      ...(otpAvailableSchools.length ? { availableSchools: otpAvailableSchools } : {}),
    });
  } catch (err) {
    console.error('[auth/verify-otp]', err);
    res.status(500).json({ error: 'Verification failed' });
  }
});

/* ══════════════════════════════════════════════════════════════
   Mobile sign-in (app only) — PLAN.md §3

   The app has three ways in:
     POST /login         → admission number + password (students)
     POST /otp/request   → a 6-digit code by email (parents, teachers)
     POST /otp/verify    → that code, exchanged for a session
     POST /mobile/google → a Firebase ID token from the device

   Students have no email on file, so the email-code path cannot serve them;
   /login answers a mobile caller with the token in the body instead of the
   web's HttpOnly cookie. Three deliberate properties:

   1. NO COOKIES, EVER. The token comes back in the response body and the app
      keeps it in the device keystore. This is also why the app never trips
      the CSRF double-submit check — utils/csrf.js passes a caller through
      that presents no csrf_token cookie, and the app presents none. That
      defence exists for cookie-authenticated browser requests; the app makes
      none.
   2. NO ACCOUNT ENUMERATION on the email-code path. Requesting a code answers
      identically whether the email exists or not, and a wrong code fails like
      an unknown email. A school's parent list is not something an
      unauthenticated caller gets to probe. (The password path necessarily
      confirms the pair matched — it is the school's own admission number, not
      a directory.)
   3. IDENTICAL CLAIMS. Sessions are built through the same
      _buildTokenPayload → sign() path as web, so tv/itv/absoluteExpiry and
      demo expiry behave the same. Revocation and demo lockout cannot drift
      between the two clients.
   ══════════════════════════════════════════════════════════════ */

const { verifyIdToken: verifyFirebaseIdToken } = require('../utils/firebase');

const MFA_STEP_UP_TTL_MS = 5 * 60 * 1000;

/** Compare either legacy ISO strings or BSON Dates without type-bracketing. */
function _dateAfterExpr(field, cutoff) {
  return {
    $expr: {
      $gt: [
        {
          $cond: [
            { $eq: [{ $type: `$${field}` }, 'date'] },
            `$${field}`,
            { $dateFromString: { dateString: `$${field}`, onError: null, onNull: null } },
          ],
        },
        cutoff,
      ],
    },
  };
}

/* 150 per 15 min, NOT 20: an entire school sits behind one campus NAT IP, and
   the whole point of the app is that every parent uses it — a parents' meeting
   where 40 people request a code at once must not lock the school out. The
   real abuse bounds are per-account (5 codes/hour, 5 verify attempts) and the
   platform-wide authLimiter in index.js, exactly as on the web login. */
const mobileAuthLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 150,
  standardHeaders: true,
  legacyHeaders: false,
  skip: () => process.env.NODE_ENV === 'test',
  keyGenerator: clientIp, // shared utils/client-ip.js (audit finding 7)
  message: { success: false, error: { code: 'RATE_LIMIT', message: 'Too many attempts. Please try again shortly.' } },
});

/** The app identifies itself so web behaviour can never change by accident. */
function _isMobileClient(req) {
  return req.body?.platform === 'mobile' || req.get('x-client-platform') === 'mobile';
}

function _maskEmail(value) {
  return String(value || '').replace(/(.{2})(.*)(@.*)/, '$1***$3');
}

/**
 * Second factor for privileged roles — the decision recorded in PLAN.md §3:
 * Google and the email code are a FIRST factor only, and admin / deputy /
 * principal / finance still complete a code sent to their inbox. Reuses the
 * exact `mfaOtp` fields, `/verify-otp` endpoint and email the password flow
 * already uses, so there is one step-up mechanism rather than two.
 * Returns true when it has already answered the request.
 */
async function _stepUpIfRequired(req, res, user) {
  const role = user.primaryRole || user.role;
  const isDemo = demo.isDemoSchoolDoc(req.school);   // the canonical rule
  if (isDemo || !MFA_ROLES.has(role) || user.mfaEnabled === false) return false;

  const otp = _genOTP();
  await tenantModel('users', { schoolId: req.school.id }).updateOne({ _id: user._id }, { $set: {
    mfaOtp: _hashOTP(otp),
    mfaExpiry: new Date(Date.now() + MFA_STEP_UP_TTL_MS).toISOString(),
  } });

  const sent = await email.sendLoginOTP({
    name: user.name,
    email: user.email,
    otp,
    schoolName: req.school.name || req.school.slug,
    schoolEmail: req.school.systemEmail || '',
    schoolId: req.school.id,
  }).catch(err => { console.error('[2FA email]', err.message); return false; });

  /* Same reasoning as /login's own step-up: the caller reached here by proving
     a first factor, so a failed delivery is not worth hiding — and answering
     "code sent" when it was not leaves them stuck with no code and no way to
     tell why. */
  if (!sent) {
    console.error(`[2FA email] code to ${user.email} was NOT delivered — refusing the step-up.`);
    res.status(502).json({
      success: false,
      error: {
        code:    'MFA_EMAIL_FAILED',
        message: "We could not email your verification code. Please try again, or ask your administrator to check the school's email settings.",
      },
    });
    return true;
  }

  res.json({
    success: true,
    data: {
      mfaRequired: true,
      userId: user.id || user._id.toString(),
      schoolId: req.school.id,
      /* Carried so a school-less sign-in (email code) can finish the step-up:
         /verify-otp is tenant-scoped and the app must say which school the
         second code belongs to. Password logins already carried these. */
      schoolSlug: req.school.slug,
      schoolName: req.school.name || req.school.slug,
      hint: `A 6-digit code has been sent to ${_maskEmail(user.email)}`,
    },
  });
  return true;
}

/** Issue an app session: same claims as web, no cookies, token in the body. */
async function _issueMobileSession(req, user, school, { deviceId = null, action } = {}) {
  const role = user.primaryRole || user.role;
  const userId = user.id || user._id.toString();

  const [{ sessionId, absoluteExpiry }, tokenPayload] = await Promise.all([
    SessionService.createSession(
      userId, school.id, role,
      clientIp(req),
      req.headers['user-agent'] || '',
    ),
    _buildTokenPayload(user, school.id, school),
  ]);
  const token = sign({
    ...tokenPayload,
    sessionId,
    absoluteExpiry,
    platform: 'mobile',
    ...(deviceId ? { deviceId } : {}),
  });

  await tenantModel('users', { schoolId: school.id }).updateOne(
    { _id: user._id },
    { $set: { lastLogin: new Date().toISOString() } },
  );

  AuditService.log({
    action: action || 'auth.mobile.login',
    actor: { userId, role, email: user.email },
    schoolId: school.id,
    req,
  });

  const safeUser = _safeUser(user);
  _attachExtraRoleFields(safeUser, tokenPayload);

  return { token, user: safeUser, school, absoluteExpiry };
}

function _challengeUserFilter(userId) {
  return /^[0-9a-f]{24}$/i.test(String(userId))
    ? { $or: [{ id: userId }, { _id: new mongoose.Types.ObjectId(userId) }] }
    : { id: userId };
}

async function _loadChallengeUsers(challenge) {
  const users = await Promise.all((challenge.accounts || []).map(async (account) => {
    const User = tenantModel('users', { schoolId: account.schoolId });
    return User.findOne(_challengeUserFilter(account.userId)).lean();
  }));
  return users.filter(Boolean);
}

async function _clearChallengeUserCopies(challenge) {
  await Promise.all((challenge.accounts || []).map(account =>
    tenantModel('users', { schoolId: account.schoolId }).updateOne(
      { ..._challengeUserFilter(account.userId), loginOtp: challenge.codeHash },
      { $unset: {
        loginOtp: 1, loginOtpExpiry: 1, loginOtpAttempts: 1, loginOtpSentAt: 1, loginOtpSends: 1,
      } },
    ).catch(() => {})));
}

/* POST /api/auth/otp/request — email a sign-in code (app only) */
router.post('/otp/request', mobileAuthLimiter, tenantMiddleware, async (req, res) => {
  try {
    const email_ = String(req.body?.email || '').trim().toLowerCase();
    if (!email_) {
      return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Email required' } });
    }

    // Property 2: the same answer in every branch below.
    const ok = { success: true, data: { sent: true, expiresInSeconds: LOGIN_OTP_TTL_MS / 1000 } };

    const User = tenantModel('users', { schoolId: req.school.id });
    const user = await User.findOne({ email: email_, schoolId: req.school.id }).lean();

    if (!user || !user.isActive) {
      AuditService.log({ action: 'auth.otp.request_unknown', actor: { userId: 'public', role: 'public', email: email_ }, schoolId: req.school.id, req });
      return res.json(ok);
    }

    const recentSends = Array.isArray(user.loginOtpSends)
      ? user.loginOtpSends.filter(t => Date.now() - new Date(t).getTime() < 60 * 60 * 1000)
      : [];
    const otp = _genOTP();
    const codeHash = _hashOTP(otp);
    const sentAt = new Date();
    const expiresAt = new Date(sentAt.getTime() + LOGIN_OTP_TTL_MS);
    const claimed = await claimEmailCode(
      email_,
      [{ schoolId: req.school.id, userId: user.id || String(user._id) }],
      { codeHash, expiresAt, sentAt },
    );
    if (!claimed) return res.json(ok);

    // Keep the per-user copy for older instances during a drained rollout.
    // The inbox challenge above is authoritative for the new verify routes.
    await User.updateOne({ _id: user._id }, { $set: {
      loginOtp: codeHash,
      loginOtpExpiry: expiresAt,
      loginOtpAttempts: 0,
      loginOtpSentAt: sentAt.toISOString(),
      loginOtpSends: [...recentSends, sentAt.toISOString()],
    } });

    email.sendLoginOTP({
      name: user.name,
      email: user.email,
      otp,
      schoolName: req.school.name || req.school.slug,
      schoolEmail: req.school.systemEmail || '',
      schoolId: req.school.id,
      ttlMinutes: LOGIN_OTP_TTL_MS / 60000,
    }).then(sent => {
      /* The RESPONSE stays deliberately generic (Property 2 above) — an
         unknown address, the resend window, the hourly cap and a delivery
         failure must be indistinguishable to a caller. But a delivery failure
         still has to be visible SOMEWHERE, or unconfigured SMTP looks exactly
         like "no parent has a code waiting". Log only; never answer. */
      if (!sent) console.error(`[auth/otp] code for ${email_} was NOT delivered (SMTP failure or unconfigured).`);
    }).catch(err => console.error('[auth/otp] send failed:', err.message));

    AuditService.log({ action: 'auth.otp.requested', actor: { userId: user.id, role: user.primaryRole || user.role, email: email_ }, schoolId: req.school.id, req });
    return res.json(ok);
  } catch (err) {
    console.error('[auth/otp/request]', err);
    return res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: 'We could not send a code right now.' } });
  }
});

/* POST /api/auth/otp/verify — exchange the code for a session (app only) */
router.post('/otp/verify', mobileAuthLimiter, tenantMiddleware, async (req, res) => {
  try {
    const email_ = String(req.body?.email || '').trim().toLowerCase();
    const code = String(req.body?.code || '').trim();
    const deviceId = typeof req.body?.deviceId === 'string' ? req.body.deviceId.slice(0, 64) : null;

    if (!email_ || !/^\d{6}$/.test(code)) {
      return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Enter the 6-digit code from your email.' } });
    }

    // One failure shape for every reason — an unknown email must be
    // indistinguishable from a wrong code.
    const invalid = { success: false, error: { code: 'INVALID_OTP', message: 'That code isn’t right, or it has expired. Ask for a new one.' } };

    const challenge = await consumeEmailCode(email_, _hashOTP(code), { schoolId: req.school.id });
    if (!challenge) return res.status(401).json(invalid);

    const account = (challenge.accounts || []).find(a => a.schoolId === req.school.id);
    if (!account) return res.status(401).json(invalid);
    const users = await _loadChallengeUsers({ ...challenge, accounts: [account] });
    const user = users[0];
    if (!user || !user.isActive) return res.status(401).json(invalid);

    await _clearChallengeUserCopies(challenge);
    const fresh = _safeUser(user);

    if (await _stepUpIfRequired(req, res, fresh)) {
      AuditService.log({ action: 'auth.otp.step_up_required', actor: { userId: fresh.id, role: fresh.primaryRole || fresh.role, email: email_ }, schoolId: req.school.id, req });
      return;
    }

    const session = await _issueMobileSession(req, fresh, req.school, { deviceId, action: 'auth.otp.login' });
    return res.json({ success: true, data: session });
  } catch (err) {
    console.error('[auth/otp/verify]', err);
    return res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: 'We could not verify that code.' } });
  }
});

/* ══════════════════════════════════════════════════════════════
   School-less email-code sign-in (app only)

   The app's front door asks for one thing: the email the school holds.
   It never asks for a school code, because the SAME inbox can be the key
   to accounts at several schools (a parent with children at two, a teacher
   who is also a guardian). These two routes mirror /login-credentials —
   the school is discovered from the account, never typed by the person:

     POST /mobile/otp/request  → one code, stored on every account that
                                 holds that address
     POST /mobile/otp/verify   → that code → sessions for every school
                                 where the code was issued

   One code for all schools, not one per school: the parent gets one email
   and types six digits once. The email is branded for the school when the
   address belongs to exactly one, and simply "Msingi" when it spans more.

   The same challenge is accepted by the tenant-scoped /otp/verify only when
   that school is one of its account references. Consuming it there still
   spends the one code for every school, so the caller receives only the
   tenant session it explicitly chose. The school-less route is the one that
   returns every linked school session.
   ══════════════════════════════════════════════════════════════ */

router.post('/mobile/otp/request', mobileAuthLimiter, async (req, res) => {
  try {
    const email_ = String(req.body?.email || '').trim().toLowerCase();
    if (!email_) {
      return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Email required' } });
    }

    // Property 2 of the mobile section: one answer in every branch.
    const ok = { success: true, data: { sent: true, expiresInSeconds: LOGIN_OTP_TTL_MS / 1000 } };

    /* Global lookup — there is no tenant yet. Same bounded, projected read
       /login-credentials documents, now through the shared pre-auth service. */
    const accounts = (await findAccountsByEmail(
      email_,
      'id schoolId email name role primaryRole isActive lastLogin loginOtpSentAt loginOtpSends',
    )).filter(account => account.isActive);

    if (!accounts.length) {
      AuditService.log({ action: 'auth.otp.request_unknown', actor: { userId: 'public', role: 'public', email: email_ }, schoolId: null, req });
      return res.json(ok);
    }

    const resolved = [];
    for (const account of accounts) {
      const school = await _findSchool({ id: account.schoolId });
      if (!school || !school.isActive) continue;
      if (demo.isExpired(school)) continue;
      resolved.push({ account, school });
    }
    if (!resolved.length) return res.json(ok);

    const now = Date.now();
    const recentSends = (account) => Array.isArray(account.loginOtpSends)
      ? account.loginOtpSends.filter(t => now - new Date(t).getTime() < 60 * 60 * 1000)
      : [];

    const otp = _genOTP();
    const codeHash = _hashOTP(otp);
    const sentAt = new Date(now);
    const sentAtIso = sentAt.toISOString();
    const expiresAt = new Date(now + LOGIN_OTP_TTL_MS);
    const challengeAccounts = resolved.map(({ account }) => ({
      schoolId: account.schoolId,
      userId: account.id || String(account._id),
    }));
    const claimed = await claimEmailCode(
      email_,
      challengeAccounts,
      { codeHash, expiresAt, sentAt },
    );
    if (!claimed) return res.json(ok);

    /* The inbox challenge is authoritative. These copies keep older instances
       working during a drained rollout; partial copy writes cannot split a
       successful login in the new verify route. */
    await Promise.all(resolved.map(({ account, school }) =>
      tenantModel('users', { schoolId: school.id }).updateOne({ _id: account._id }, { $set: {
        loginOtp: codeHash,
        loginOtpExpiry: expiresAt,
        loginOtpAttempts: 0,
        loginOtpSentAt: sentAtIso,
        loginOtpSends: [...recentSends(account), sentAtIso],
      } })));

    const names = [...new Set(resolved.map(r => r.school.name).filter(Boolean))];
    const primary = resolved[0].school;
    const brandName = names.length === 1 ? (primary.name || primary.slug) : 'Msingi';

    /* A multi-school send passes schoolId: null (platform branding), which
       would bypass _sendAsSchool's demo sandbox check. Respect that rule
       here: when EVERY matching school is a demo tenant, keep the code in
       the database but never send platform mail on its behalf. A mixed set
       still sends, because the real school's account needs the code. */
    const allDemo = resolved.every(({ school }) => demo.isDemoSchoolDoc(school));
    if (allDemo) {
      console.warn(`[auth/mobile/otp] ${email_}: every matching school is a demo tenant — outbound mail suppressed.`);
    } else {
      email.sendLoginOTP({
        name: resolved[0].account.name,
        email: email_,
        otp,
        schoolName: brandName,
        schoolEmail: names.length === 1 ? (primary.systemEmail || '') : '',
        schoolId: names.length === 1 ? primary.id : null,
        ttlMinutes: LOGIN_OTP_TTL_MS / 60000,
      }).then(sent => {
        if (!sent) console.error(`[auth/mobile/otp] code for ${email_} was NOT delivered (SMTP failure or unconfigured).`);
      }).catch(err => console.error('[auth/mobile/otp] send failed:', err.message));
    }

    AuditService.log({ action: 'auth.otp.requested_mobile', actor: { userId: resolved[0].account.id, role: resolved[0].account.primaryRole || resolved[0].account.role, email: email_ }, schoolId: primary.id, req });
    return res.json(ok);
  } catch (err) {
    console.error('[auth/mobile/otp/request]', err);
    return res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: 'We could not send a code right now.' } });
  }
});

router.post('/mobile/otp/verify', mobileAuthLimiter, async (req, res) => {
  try {
    const email_ = String(req.body?.email || '').trim().toLowerCase();
    const code = String(req.body?.code || '').trim();
    const deviceId = typeof req.body?.deviceId === 'string' ? req.body.deviceId.slice(0, 64) : null;

    if (!email_ || !/^\d{6}$/.test(code)) {
      return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Enter the 6-digit code from your email.' } });
    }

    // One failure shape: unknown address, wrong code, expired code, used code.
    const invalid = { success: false, error: { code: 'INVALID_OTP', message: 'That code isn’t right, or it has expired. Ask for a new one.' } };

    const challenge = await consumeEmailCode(email_, _hashOTP(code));
    if (!challenge) return res.status(401).json(invalid);
    const matched = await _loadChallengeUsers(challenge);
    if (!matched.length) return res.status(401).json(invalid);
    await _clearChallengeUserCopies(challenge);

    const signedIn = [];
    const stepUp = [];
    for (const fullUser of matched) {
      if (!fullUser.isActive) continue;
      const school = await _findSchool({ id: fullUser.schoolId });
      if (!school || !school.isActive) continue;
      if (demo.isExpired(school)) continue;

      const role = fullUser.primaryRole || fullUser.role;
      const isDemoSchool = demo.isDemoSchoolDoc(school);   // the canonical rule
      if (!isDemoSchool && MFA_ROLES.has(role) && fullUser.mfaEnabled !== false) {
        // The code was a FIRST factor (PLAN.md §3): privileged roles still
        // complete one more code. Handled below when no silent session exists.
        stepUp.push({ fullUser, school });
        continue;
      }

      const recent = fullUser.lastLogin || '';
      const session = await _issueMobileSession(req, fullUser, school, { deviceId, action: 'auth.otp.login' });
      signedIn.push({ session, lastLogin: recent });
    }

    if (signedIn.length > 0) {
      // Most recently used school first; the rest ride along for switching.
      signedIn.sort((a, b) => String(b.lastLogin).localeCompare(String(a.lastLogin)));
      const [primary, ...others] = signedIn;
      return res.json({
        success: true,
        data: { ...primary.session, linkedSchools: others.map(o => o.session) },
      });
    }

    /* No school could be opened silently and at least one needs the second
       code: send it and answer with the challenge, exactly like /login.
       (When other schools DID open silently we return those sessions and
       leave the privileged school to the password door — a silent session
       must never bypass its step-up.) */
    if (stepUp.length > 0) {
      stepUp.sort((a, b) => String(b.fullUser.lastLogin || '').localeCompare(String(a.fullUser.lastLogin || '')));
      const { fullUser, school } = stepUp[0];
      req.school = school;
      if (await _stepUpIfRequired(req, res, fullUser)) {
        AuditService.log({ action: 'auth.otp.step_up_required', actor: { userId: fullUser.id, role: fullUser.primaryRole || fullUser.role, email: email_ }, schoolId: school.id, req });
        return;
      }
    }

    return res.status(401).json(invalid);
  } catch (err) {
    console.error('[auth/mobile/otp/verify]', err);
    return res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: 'We could not verify that code.' } });
  }
});

/* POST /api/auth/mobile/google — Firebase ID token → session (app only) */
router.post('/mobile/google', mobileAuthLimiter, async (req, res) => {
  try {
    const idToken = String(req.body?.idToken || '');
    const deviceId = typeof req.body?.deviceId === 'string' ? req.body.deviceId.slice(0, 64) : null;
    const requestedSchoolSlug = String(req.body?.schoolSlug || req.headers['x-school-slug'] || '').trim();
    if (!idToken) {
      return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'idToken required' } });
    }

    let decoded;
    try {
      decoded = await verifyFirebaseIdToken(idToken);
    } catch (err) {
      if (err?.code === 'GOOGLE_NOT_CONFIGURED') {
        return res.status(503).json({ success: false, error: { code: 'GOOGLE_NOT_CONFIGURED', message: 'Google sign-in is not available yet.' } });
      }
      return res.status(401).json({ success: false, error: { code: 'GOOGLE_TOKEN_INVALID', message: 'Google sign-in could not be verified. Try again.' } });
    }

    const email_ = String(decoded?.email || '').trim().toLowerCase();
    if (!email_ || decoded.email_verified !== true) {
      return res.status(403).json({ success: false, error: { code: 'GOOGLE_EMAIL_UNVERIFIED', message: 'That Google account has no verified email address.' } });
    }

    /* Google is a school-less first factor, just like the password door. The
       verified email is the only lookup key; the reviewed pre-auth service
       performs the one bounded cross-tenant read. A school slug remains
       optional for older clients, but new app builds never need to ask. */
    let candidates = await findAccountsByEmail(email_, 'schoolId');
    let requestedSchool = null;
    if (requestedSchoolSlug) {
      requestedSchool = await _findSchool({ slug: requestedSchoolSlug });
      if (!requestedSchool) {
        return res.status(404).json({ success: false, error: { code: 'SCHOOL_NOT_FOUND', message: 'School not found.' } });
      }
      candidates = candidates.filter(candidate => candidate.schoolId === requestedSchool.id);
    }

    if (!candidates.length) {
      AuditService.log({ action: 'auth.mobile.google_not_enrolled', actor: { userId: 'public', role: 'public', email: email_ }, schoolId: requestedSchool?.id ?? null, req, details: { googleUid: decoded.uid } });
      return res.status(403).json({ success: false, error: { code: 'NOT_ENROLLED', message: 'This email isn’t on the school’s records yet. Ask the office to add you, then try again.' } });
    }

    const resolved = await Promise.all(candidates.map(async candidate => {
      const school = await _findSchool({ id: candidate.schoolId });
      if (!school?.isActive || demo.isExpired(school)) return null;
      const user = await tenantModel('users', { schoolId: candidate.schoolId })
        .findOne({ _id: candidate._id })
        .lean();
      if (!user?.isActive) return null;

      // Record the provider link for the audit trail, never clobbering an
      // existing mapping (one person can legitimately hold two Google accounts).
      if (!user.googleId && decoded.uid) {
        await tenantModel('users', { schoolId: candidate.schoolId })
          .updateOne({ _id: user._id }, { $set: { googleId: decoded.uid, authProvider: user.authProvider || 'google' } })
          .catch(() => {});
      }
      return { school, user };
    }));
    const accounts = resolved.filter(Boolean);

    if (!accounts.length) {
      AuditService.log({ action: 'auth.mobile.google_not_enrolled', actor: { userId: 'public', role: 'public', email: email_ }, schoolId: requestedSchool?.id ?? null, req, details: { googleUid: decoded.uid } });
      return res.status(403).json({ success: false, error: { code: 'NOT_ENROLLED', message: 'This email isn’t on the school’s records yet. Ask the office to add you, then try again.' } });
    }

    if (accounts.length === 1) {
      const { school, user } = accounts[0];
      req.school = school;
      if (await _stepUpIfRequired(req, res, user)) {
        AuditService.log({ action: 'auth.mobile.google.step_up_required', actor: { userId: user.id, role: user.primaryRole || user.role, email: email_ }, schoolId: school.id, req });
        return;
      }
      const session = await _issueMobileSession(req, user, school, { deviceId, action: 'auth.mobile.google' });
      return res.json({ success: true, data: session });
    }

    /* One Google account, several schools: issue every eligible session and
       return the extras exactly like the mobile password door. Privileged
       roles still require their inbox step-up, so those schools are skipped
       rather than silently bypassing MFA. */
    const signedIn = [];
    const stepUpAccounts = [];
    for (const { school, user } of accounts) {
      req.school = school;
      const role = user.primaryRole || user.role;
      const isDemoSchool = demo.isDemoSchoolDoc(school);   // the canonical rule
      if (!isDemoSchool && MFA_ROLES.has(role) && user.mfaEnabled !== false) {
        stepUpAccounts.push({ school, user });
        continue;
      }
      const session = await _issueMobileSession(req, user, school, { deviceId, action: 'auth.mobile.google' });
      signedIn.push({ session, lastLogin: user.lastLogin || '' });
    }

    if (signedIn.length) {
      signedIn.sort((a, b) => String(b.lastLogin).localeCompare(String(a.lastLogin)));
      const [primary, ...others] = signedIn;
      return res.json({
        success: true,
        data: { ...primary.session, linkedSchools: others.map(o => o.session) },
      });
    }

    // Every matching school needs a second factor. Start with the most recent
    // account and use the canonical step-up response; the app routes the user
    // to the school website to finish, without a school picker.
    stepUpAccounts.sort((a, b) => String(b.user.lastLogin || '').localeCompare(String(a.user.lastLogin || '')));
    const { school, user } = stepUpAccounts[0];
    req.school = school;
    if (await _stepUpIfRequired(req, res, user)) {
      AuditService.log({ action: 'auth.mobile.google.step_up_required', actor: { userId: user.id, role: user.primaryRole || user.role, email: email_ }, schoolId: school.id, req });
      return;
    }

    return res.status(403).json({ success: false, error: { code: 'MFA_REQUIRED', message: 'This account needs one more security check.' } });
  } catch (err) {
    console.error('[auth/mobile/google]', err);
    return res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: 'We could not sign you in with Google.' } });
  }
});

/* ── Merge role_permissions across multiple roles ──────────── */
// Takes the union of actions per module across all roles a user holds.
// deputy is an alias for deputy_principal — normalise before lookup.
async function _loadMergedPermissions(schoolId, roles, userId = null) {
  if (roles.some(r => r === 'superadmin')) return null; // null = full access

  // Normalise aliases
  const keys = [...new Set(roles.map(r => r === 'deputy' ? 'deputy_principal' : r))];

  const RolePerms = tenantModel('role_permissions', { schoolId });
  const docs = await RolePerms.find({ schoolId, roleKey: { $in: keys } }).lean();

  // Union of actions per module across all roles — most permissive wins
  const merged = {};
  for (const doc of docs) {
    for (const [mod, actions] of Object.entries(roleFinance(doc.roleKey, doc.permissions) ?? {})) {
      if (!merged[mod]) merged[mod] = new Set();
      (Array.isArray(actions) ? actions : []).forEach(a => merged[mod].add(a));
    }
  }
  const roleResult = Object.fromEntries(
    Object.entries(merged).map(([mod, set]) => [mod, [...set]])
  );

  // Apply per-user overrides on top of role permissions.
  // 2026-09 fix — this used to be its own `{...roleResult, ...userDoc.
  // permissions}` spread, a second, independent implementation of the
  // exact merge rbac.js's _isAllowed uses for real API authorization.
  // The two drifted: rbac.js was fixed (2026-08, then again 2026-09 to
  // close the bare-coarse-key gap that broke Ann Wanjiku's admissions
  // access) but this sidebar/login-snapshot path never was — a stale
  // per-user override document could silently hide a module here while
  // the backend would still (now correctly) grant it, or vice versa.
  // Reusing rbac.js's _mergeUserOverrides directly, rather than keeping
  // a second copy in sync by hand, is the actual fix: one merge
  // implementation, not two that can quietly disagree again later.
  if (userId) {
    const userDoc = await RolePerms.findOne({ schoolId, userId }).lean();
    if (userDoc?.permissions) {
      return accountFinance(keys, _mergeUserOverrides(roleResult, userDoc.permissions));
    }
  }
  return roleResult;
}

/* GET /api/auth/permissions — return merged live permissions for all user roles.
   Called by the client on mount + window focus to keep the sidebar current
   without requiring a full logout/login after an admin changes Settings.    */
router.get('/permissions', authMiddleware, async (req, res) => {
  try {
    const { userId, schoolId, role, roles } = req.jwtUser;
    // userId: who this browser is signed in as, so a tab still showing someone
    // else can notice (client utils/sessionOwner.js, v5.344.0).
    if (role === 'superadmin' || (Array.isArray(roles) && roles.includes('superadmin'))) {
      return res.json({ permissions: null, userId }); // null = full access, no sidebar filtering
    }
    // Use all roles the user holds so secondary roles are honoured
    const allRoles = Array.isArray(roles) && roles.length ? roles : [role];
    const [permissions, duties] = await Promise.all([
      _loadMergedPermissions(schoolId, allRoles, userId),
      dutiesOf(tenantContext(req), schoolId, userId),
    ]);
    res.json({ permissions: permissions ?? {}, duties, userId });
  } catch (err) {
    console.error('[auth/permissions]', err);
    res.status(500).json({ error: 'Failed to load permissions' });
  }
});

/* ── Password expiry email notification ─────────────────── */
async function _checkPasswordExpiryAndNotify(user, school) {
  const ageDays   = _passwordAge(user);
  const daysLeft  = PASSWORD_MAX_DAYS - ageDays;
  const todayKey  = new Date().toISOString().slice(0, 10);

  // Send at 7, 3, 1 days before expiry and on expiry day
  const notifyAt = [7, 3, 1, 0];
  const milestone = notifyAt.find(n => daysLeft <= n && daysLeft >= n - 1);
  if (milestone === undefined) return;

  const flagField = `pwdReminderSent_${user.id}_${milestone}`;
  if (school[flagField] === todayKey) return; // already sent today

  await _model('schools').updateOne({ id: school.id }, { $set: { [flagField]: todayKey } });
  await email.sendPasswordExpirySoon({
    name:        user.name,
    email:       user.email,
    schoolName:  school.name || school.slug,
    schoolEmail: school.systemEmail || '',
    schoolId:    school.id,
    daysLeft:    Math.max(0, daysLeft)
  });
}

/* POST /api/auth/force-change — change password when 90-day rotation is due
   No JWT required (the user is locked at the password screen), and that is
   deliberate: they have just proved the password but cannot yet hold a
   session.

   Body: { ticket, newPassword }
   The `ticket` is minted ONLY by the login route's passwordExpired branches
   (see utils/password-ticket.js) — single-use, 15 minutes, hashed at rest.
   It is the entire authorization.

   This used to take { userId, schoolId, newPassword } and look the user up by
   that id with no proof of anything, which let an anonymous caller set any
   account's password and receive a session for it. There is no id-based
   lookup left to abuse: the ticket's hash, purpose and expiry are matched by
   the database.
*/
const forceChangeLimiter = rateLimit({
  keyGenerator: clientIp, // shared utils/client-ip.js (audit finding 7)
  windowMs: 15 * 60 * 1000,
  max: 10,
  message: { error: 'Too many attempts. Please try again later.' },
  skip: () => process.env.NODE_ENV === 'test',
});

router.post('/force-change', forceChangeLimiter, tenantMiddleware, async (req, res) => {
  try {
    const { ticket, newPassword } = req.body;
    if (!ticket || !newPassword) return res.status(400).json({ error: 'ticket and newPassword required' });
    // typeof first: a non-string newPassword (number, object) has
    // length === undefined, so `undefined < 8` is false and the old guard
    // passed it to bcrypt.hash, which rejects non-strings ("Illegal
    // arguments") — a client-input 500. Same 400 as a short string.
    if (typeof newPassword !== 'string' || newPassword.length < 8)  return res.status(400).json({ error: 'Password must be at least 8 characters' });

    const sid = req.school?.id;
    if (!sid) return res.status(400).json({ error: 'Could not resolve school from request' });
    const User = tenantModel('users', { schoolId: sid });

    /* The TICKET is the authorization, and the database decides it: the query
       matches on the ticket's hash, its purpose, and an unexpired window, so a
       guessed id, a replayed ticket or one minted for a different purpose
       cannot match. The ticket is minted only in the login route's
       passwordExpired branches, i.e. only after the password was verified.

       This replaced a lookup on a client-supplied `userId`, which authorized
       nothing whatsoever: an anonymous POST with a guessed id set that
       account's password and returned a session for it. */
    const ticketFilter = passwordTicket.ticketFilter(ticket, 'forceChange');
    if (!ticketFilter) {
      return res.status(401).json({ error: 'This password change is no longer valid. Please sign in again.' });
    }
    // schoolId last: tenant scoping must win even if a filter ever grows a
    // schoolId of its own.
    const user = await User.findOne({
      ...ticketFilter,
      schoolId: sid,
    }).lean();
    if (!user) {
      return res.status(401).json({ error: 'This password change is no longer valid. Please sign in again.' });
    }

    const now    = new Date().toISOString();
    const hashed = await bcrypt.hash(newPassword, 12);

    /* Update by whichever field actually matched */
    const updateFilter = user.id
      ? { id: user.id }
      : { _id: user._id };

    await User.updateOne(updateFilter, {
      password:          hashed,
      passwordChangedAt: now,
      mustChangePassword: false,  // clear legacy flag if present
      mustChangePwd:      false,  // clear legacy alias if present
      lastLogin:          now,
      // Single-use: the ticket dies with the password it changed.
      ...passwordTicket.clearTicketSet(),
    });

    const _fcUserId = user.id || user._id.toString();

    // C8/MR-001 Phase 1 (ADR-0003 Decision 3/4) — dual-write the identical
    // hash to the shared credential when this user has one, then revoke
    // sessions on every OTHER device. Ordering matters: revoke BEFORE
    // building the new token payload below, and patch the local `user`
    // object's tokenVersion to match — otherwise the token this route is
    // about to issue would carry the stale pre-revocation `tv` and reject
    // itself on its very next request. (itv needs no such patch —
    // _buildTokenPayload resolves it via a fresh, cache-invalidated
    // getIdentityTokenVersion() call, not from the `user` object.)
    try {
      if (user.identityId) {
        await _model('identities').updateOne(
          { id: user.identityId },
          { $set: { passwordHash: hashed, updatedAt: now } }
        );
      }
      await revokeUserTokens(_fcUserId);
      user.tokenVersion = (user.tokenVersion || 0) + 1;
      if (user.identityId) await revokeIdentityTokens(user.identityId);
    } catch (revokeErr) {
      console.error('[auth/force-change] dual-write/revocation failed (non-fatal):', revokeErr.message);
    }

    const School = _model('schools');
    const school = await School.findOne({ id: user.schoolId }).lean();

    const _fcUserRole = user.primaryRole || user.role;

    const { sessionId: fcSessionId, absoluteExpiry: fcAbsExpiry } = await SessionService.createSession(
      _fcUserId, user.schoolId, _fcUserRole,
      clientIp(req),
      req.headers['user-agent'] || '',
    );

    // Issue JWT
    // Issue JWT. The school doc fetched above MUST ride along: without it
    // _buildTokenPayload can see that this is a demo tenant, so no `demo`
    // claim is minted, so middleware/auth.js never runs the expiry gate and
    // an ENDED demo keeps full access to every authenticated route.
    const fcTokenPayload = await _buildTokenPayload(user, user.schoolId, school);
    const token = sign({ ...fcTokenPayload, sessionId: fcSessionId, absoluteExpiry: fcAbsExpiry });

    // Send security confirmation email (non-blocking)
    email.sendPasswordChanged({
      name:        user.name,
      email:       user.email,
      schoolName:  school?.name || req.school?.name || '',
      schoolEmail: school?.systemEmail || req.school?.systemEmail || '',
      schoolId:    user.schoolId,
    }).catch(() => {});

    const safeUser = _safeUser(user);
    safeUser.passwordChangedAt = now;
    safeUser.mustChangePassword = false;
    _attachExtraRoleFields(safeUser, fcTokenPayload);
    const fcAvailableSchools = await _availableSchools(fcTokenPayload);
    _setAuthCookie(res, token, fcAbsExpiry);
    res.json({
      user: safeUser, school, absoluteExpiry: fcAbsExpiry, moduleRegistry: MODULE_REGISTRY,
      ...(fcAvailableSchools.length ? { availableSchools: fcAvailableSchools } : {}),
    });
  } catch (err) {
    console.error('[auth/force-change]', err);
    res.status(500).json({ error: 'Password change failed' });
  }
});

/* ══════════════════════════════════════════════════════════════
   POST /auth/forgot-password — email a reset link
   POST /auth/reset-password  — spend it

   The caller cannot know the current password (that is the whole point), so
   control of the inbox IS the proof. Requests answer IDENTICALLY whether or
   not the address is enrolled — the same non-enumeration rule /otp/request
   follows — and the link carries a single-use, hour-lived, hashed ticket.

   Reset deliberately does NOT hand back a session. A reset proves control of
   an inbox, not knowledge of the password; making the user sign in with the
   new one confirms it actually worked.
   ══════════════════════════════════════════════════════════════ */
const forgotPasswordLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: clientIp, // shared utils/client-ip.js (audit finding 7)
  message: { success: false, error: { code: 'RATE_LIMITED', message: 'Too many requests. Please try again shortly.' } },
});

// Property 2: one answer, every branch below (school and group portal alike).
const FORGOT_OK = {
  success: true,
  data: { sent: true, message: 'If that address is on this school’s records, a reset link is on its way.' },
};

/* Issue a single-use reset ticket on this user and email the link to that
   user's school sign-in page. `school` is { id, slug, name, systemEmail }. */
async function _sendResetLink(req, user, school) {
  const sid  = school.id;
  const User = tenantModel('users', { schoolId: sid });
  const { token, set } = passwordTicket.issueTicket('reset');
  await User.updateOne({ _id: user._id }, { $set: set });

  /* Built from the school's OWN sign-in host, never PUBLIC_URL — PUBLIC_URL
     is not provisioned in production, which is exactly what made every
     Google redirect_uri relative. See utils/school-url.js. The slug is
     carried too, so the link still resolves if a school has no subdomain. */
  const base = await schoolLoginUrl(sid);
  const resetUrl = `${base}/reset-password?ticket=${encodeURIComponent(token)}`
    + (school.slug ? `&school=${encodeURIComponent(school.slug)}` : '');

  email.sendPasswordReset({
    name:        user.name,
    email:       user.email,
    resetUrl,
    schoolName:  school.name || school.slug || 'your school',
    schoolEmail: school.systemEmail || '',
    schoolId:    sid,
    ttlMinutes:  passwordTicket.PURPOSES.reset.ttlMs / 60000,
  }).then(sent => {
    // The RESPONSE stays generic, but a delivery failure must be visible
    // somewhere or unconfigured SMTP looks exactly like "no such user".
    if (!sent) console.error(`[auth/forgot-password] reset link for ${user.email} was NOT delivered (SMTP failure or unconfigured).`);
  }).catch(err => console.error('[auth/forgot-password] send failed:', err.message));

  AuditService.log({ action: 'auth.forgot_password_requested', actor: { userId: user.id, role: user.primaryRole || user.role, email: user.email }, schoolId: sid, req });
}

/* Group (organisation) portals — e.g. "TIS Group of Schools" at tis.msingi.io.
   Reported 2026-11-12 (v5.265.1): a parent on a group portal asking for a reset
   link got "School 'tis' not found". The portal's slug belongs to the
   organisation, not to any school, so tenantMiddleware (schools only) refused it.

   Same rule the sign-in page uses (public.js /resolve-portal): a slug is a school
   if any school has it; only otherwise is it a group portal, and only for an
   organisation with multiSchoolEnabled. On a group portal the account is the
   shared identity (identities: orgId + email) that /org-login checks. We send the
   ordinary reset link for one of that identity's school accounts; /reset-password
   already writes the new hash to the identity too, so the new password works on
   the group portal and (identity cutover) at each of its schools.
   Answers exactly like the school path whatever happens — no enumeration. */
async function _forgotPasswordGroupPortal(req, res, next) {
  try {
    const parts = (req.hostname || '').split('.');
    const subdomain = parts.length >= 3 && !['www', 'app'].includes(parts[0]) ? parts[0] : '';
    const slug = String(req.body?.orgSlug || req.headers['x-school-slug'] || subdomain).trim().toLowerCase();
    if (!slug) return next();
    if (await _model('schools').findOne({ slug }).select('id').lean()) return next(); // a school: normal path
    const org = await _model('organizations').findOne({ slug }).select('id slug multiSchoolEnabled').lean();
    if (!org?.multiSchoolEnabled) return next();                                      // not a group portal either

    const email_ = String(req.body?.email || '').trim().toLowerCase();
    if (!email_) {
      return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Email required' } });
    }

    const identity = await _model('identities').findOne({ orgId: org.id, email: email_, status: 'active' }).lean();
    const target   = identity ? (await _resolveIdentitySchools(identity.id, org.id))[0] : null;
    const user = target
      ? await tenantModel('users', { schoolId: target.schoolId }).findOne({ id: target.userId, schoolId: target.schoolId }).lean()
      : null;
    if (!user || user.isActive === false) {
      AuditService.log({ action: 'auth.forgot_password_unknown', actor: { userId: 'public', role: 'public', email: email_ }, schoolId: org.id, req });
      return res.json(FORGOT_OK);
    }
    const school = await _model('schools').findOne({ id: target.schoolId }).select('id slug name systemEmail').lean();
    await _sendResetLink(req, user, school || { id: target.schoolId, slug: target.slug, name: target.name });
    return res.json(FORGOT_OK);
  } catch (err) {
    console.error('[auth/forgot-password group portal]', err);
    return res.json(FORGOT_OK);
  }
}

router.post('/forgot-password', forgotPasswordLimiter, _forgotPasswordGroupPortal, tenantMiddleware, async (req, res) => {
  const email_ = String(req.body?.email || '').trim().toLowerCase();
  if (!email_) {
    return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Email required' } });
  }

  try {
    const sid  = req.school?.id;
    const User = tenantModel('users', { schoolId: sid });
    const user = await User.findOne({ email: email_, schoolId: sid }).lean();

    if (!user || !user.isActive) {
      AuditService.log({ action: 'auth.forgot_password_unknown', actor: { userId: 'public', role: 'public', email: email_ }, schoolId: sid, req });
      return res.json(FORGOT_OK);
    }

    await _sendResetLink(req, user, req.school);
    return res.json(FORGOT_OK);
  } catch (err) {
    console.error('[auth/forgot-password]', err);
    // Answer identically even here: an error only on the enrolled-address path
    // would itself be an existence oracle.
    return res.json(FORGOT_OK);
  }
});

/* The reset link carries the school's slug (&school=), because it is built
   from the school's sign-in host. For a school in an organisation that host
   is the ORGANISATION portal: on tis.msingi.io the browser sends
   X-School-Slug: tis, which tenantMiddleware cannot resolve as a school, so
   the request died with "School 'tis' not found" before the ticket was read.
   Pin the school the link names before tenant resolution; the ticket remains
   the only thing that authorises the reset. */
async function _pinResetSchool(req, res, next) {
  let slug;
  let school = null;
  try {
    /* Presence is checked with hasOwnProperty, not ??: a body of
       { school: null } is a malformed link, not an absent one, and must not
       fall through to the organisation slug in the header. */
    const raw = Object.prototype.hasOwnProperty.call(req.body || {}, 'school')
      ? req.body.school
      : req.query?.school;
    if (raw === undefined) {
      slug = undefined;   // no link slug: resolve from the host, as before
    } else {
      slug = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
      /* A link that names a school must name a live one. Falling through
         would hand the request back to tenantMiddleware, which answers with
         the ORGANISATION slug from the header ("School 'tis' not found") - the
         exact error this route exists to fix - and unknown, inactive and
         malformed slugs must all answer alike, or 404/403-vs-401 becomes a
         school-slug oracle on a public endpoint. 40 is the sanitiser's cap. */
      school = slug && slug.length <= 40
        ? await _model('schools').findOne({ slug, isActive: true }).select('slug').lean()
        : null;
    }
  } catch (err) {
    return next(err);
  }
  // Dispatch outside the try: a synchronous throw from downstream must not
  // be re-caught and re-dispatched as this middleware's error.
  if (slug === undefined) return next();
  if (!school) {
    return res.status(401).json({ success: false, error: { code: 'RESET_LINK_INVALID', message: 'This reset link is invalid or has expired. Please request a new one.' } });
  }
  req.headers['x-school-slug'] = school.slug;
  return next();
}

router.post('/reset-password', forgotPasswordLimiter, _pinResetSchool, tenantMiddleware, async (req, res) => {
  try {
    const { ticket, newPassword } = req.body;
    const sid = req.school?.id;
    if (!sid) {
      return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Could not resolve school from request.' } });
    }
    if (!ticket || !newPassword) {
      return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'ticket and newPassword required' } });
    }
    // typeof first: a non-string newPassword has length === undefined, so
    // `undefined < 8` is false and the old guard passed it to bcrypt.hash,
    // which rejects non-strings ("Illegal arguments") — a client-input 500.
    // Same 400 (same envelope) as a short string.
    if (typeof newPassword !== 'string' || newPassword.length < 8) {
      return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Password must be at least 8 characters' } });
    }

    const User = tenantModel('users', { schoolId: sid });
    // The ticket's hash, purpose and expiry are matched by the database.
    // A missing or mistyped ticket yields no filter; spreading that would
    // query by schoolId alone and select an arbitrary user. Fail closed.
    const ticketFilter = passwordTicket.ticketFilter(ticket, 'reset');
    if (!ticketFilter) {
      return res.status(401).json({ success: false, error: { code: 'RESET_LINK_INVALID', message: 'This reset link is invalid or has expired. Please request a new one.' } });
    }
    // schoolId last: tenant scoping must win even if a filter ever grows a
    // schoolId of its own.
    const user = await User.findOne({ ...ticketFilter, schoolId: sid }).lean();
    if (!user) {
      return res.status(401).json({ success: false, error: { code: 'RESET_LINK_INVALID', message: 'This reset link is invalid or has expired. Please request a new one.' } });
    }
    if (!user.isActive) {
      return res.status(403).json({ success: false, error: { code: 'ACCOUNT_INACTIVE', message: 'This account is not active. Please contact your school office.' } });
    }

    const now    = new Date().toISOString();
    const hashed = await bcrypt.hash(newPassword, 12);
    const updateFilter = user.id ? { id: user.id } : { _id: user._id };

    await User.updateOne(updateFilter, {
      password:           hashed,
      passwordChangedAt:  now,
      mustChangePassword: false,
      mustChangePwd:      false,
      loginOtp:           null,
      loginOtpExpiry:     null,
      ...passwordTicket.clearTicketSet(),
    });

    const _rpUserId = user.id || user._id.toString();

    /* A reset is the strongest signal an account may have been compromised, so
       every existing session on every device is revoked — the same ordering
       force-change uses. Dual-write keeps the shared credential in step. */
    try {
      if (user.identityId) {
        await _model('identities').updateOne(
          { id: user.identityId },
          { $set: { passwordHash: hashed, updatedAt: now } },
        );
      }
      await revokeUserTokens(_rpUserId);
      if (user.identityId) await revokeIdentityTokens(user.identityId);
    } catch (revokeErr) {
      console.error('[auth/reset-password] dual-write/revocation failed (non-fatal):', revokeErr.message);
    }

    email.sendPasswordChanged({
      name:       user.name,
      email:      user.email,
      schoolName: req.school?.name || '',
      schoolEmail: req.school?.systemEmail || '',
      schoolId:   sid,
    }).catch(() => {});

    AuditService.log({ action: 'auth.password_reset', actor: { userId: _rpUserId, role: user.primaryRole || user.role, email: user.email }, schoolId: sid, req });

    return res.json({ success: true, data: { reset: true, message: 'Your password has been changed. You can now sign in.' } });
  } catch (err) {
    console.error('[auth/reset-password]', err);
    return res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: 'Could not reset the password. Please try again.' } });
  }
});

/* ── POST /auth/ping — lightweight keepalive for "Stay signed in" ───────────
   Called ONLY when the user clicks "Stay signed in" after 29 min of inactivity.
   Real API calls already update lastActivity via authMiddleware._touchActivity.
   Never issues a new JWT — the 8-hour token stays valid throughout.          */
router.post('/ping', authMiddleware, async (req, res) => {
  try {
    const { userId, sessionId, absoluteExpiry } = req.jwtUser;

    // Absolute session check (authMiddleware already checks, but be explicit here too)
    if (absoluteExpiry && new Date(absoluteExpiry) < new Date()) {
      return res.status(401).json({
        error: 'SESSION_ABSOLUTE_EXPIRED',
        message: 'Your session has been active for 8 hours. Please sign in again.',
      });
    }

    // Validate session status (catches admin revocation in near-real-time)
    if (sessionId) {
      const session = await SessionService.refreshSession(sessionId, userId);
      if (!session) {
        return res.status(401).json({
          error: 'SESSION_REVOKED',
          message: 'This session has been terminated. Please sign in again.',
        });
      }
    }

    return res.json({ success: true, absoluteExpiry: absoluteExpiry ?? null });
  } catch (err) {
    console.error('[auth/ping]', err);
    return res.status(500).json({ error: 'Ping failed' });
  }
});

/* ── POST /auth/logout — explicit logout ────────────────────── */
router.post('/logout', authMiddleware, async (req, res) => {
  try {
    const { sessionId } = req.jwtUser;
    await SessionService.terminateCurrentSession(sessionId);
    res.clearCookie('token', { httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'strict' });
    clearCsrfCookie(res);
    return res.json({ success: true });
  } catch (err) {
    console.error('[auth/logout]', err);
    res.clearCookie('token', { httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'strict' });
    clearCsrfCookie(res);
    return res.json({ success: true }); // client clears session regardless
  }
});

/* ── GET /auth/sessions — list user's own active sessions ──── */
router.get('/sessions', authMiddleware, async (req, res) => {
  try {
    const { userId, schoolId } = req.jwtUser;
    const sessions = await SessionService.listSessions(userId, schoolId);
    return res.json({ success: true, data: sessions });
  } catch (err) {
    console.error('[auth/sessions GET]', err);
    return res.status(500).json({ error: 'Failed to list sessions' });
  }
});

/* ── DELETE /auth/sessions/:id — terminate a specific session ─ */
router.delete('/sessions/:id', authMiddleware, async (req, res) => {
  try {
    const { userId, schoolId } = req.jwtUser;
    const terminated = await SessionService.terminateSession(req.params.id, userId, schoolId);
    if (!terminated) return res.status(404).json({ error: 'Session not found or already terminated' });
    return res.json({ success: true });
  } catch (err) {
    console.error('[auth/sessions DELETE]', err);
    return res.status(500).json({ error: 'Failed to terminate session' });
  }
});

/* ── POST /auth/sessions/revoke-all — admin revokes all sessions for a user ─ */
router.post('/sessions/revoke-all', authMiddleware, async (req, res) => {
  try {
    const { role, userId: actorId, schoolId } = req.jwtUser;
    const { userId: targetUserId } = req.body;
    if (!targetUserId) return res.status(400).json({ error: 'userId required' });

    // Only admin/superadmin can revoke other users; users can revoke themselves
    if (!['admin', 'superadmin'].includes(role) && actorId !== targetUserId) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    await SessionService.revokeAllUserSessions(targetUserId, schoolId, actorId);
    return res.json({ success: true });
  } catch (err) {
    console.error('[auth/sessions revoke-all]', err);
    return res.status(500).json({ error: 'Failed to revoke sessions' });
  }
});

/* ── Trial expiry check & email reminder ─────────────────── */
async function _checkTrialAndNotify(school) {
  if (!school?.trialEnds || !school.adminEmail) return;
  const now      = new Date();
  const ends     = new Date(school.trialEnds);
  const daysLeft = Math.ceil((ends - now) / (1000 * 60 * 60 * 24));

  // Only send at exactly 7, 3, 1 days left and on expiry day (0)
  const notifyDays = [7, 3, 1, 0];
  if (!notifyDays.includes(daysLeft)) return;

  // Avoid sending twice on same day
  const todayKey = new Date().toISOString().slice(0, 10); // YYYY-MM-DD
  const lastKey  = school[`trialReminderSent_${daysLeft}`];
  if (lastKey === todayKey) return;

  // Mark sent
  await _model('schools').updateOne(
    { id: school.id },
    { $set: { [`trialReminderSent_${daysLeft}`]: todayKey } }
  );

  await email.sendTrialReminder({
    adminName:   school.adminName || school.name,
    adminEmail:  school.adminEmail,
    schoolName:  school.name,
    schoolEmail: school.systemEmail || '',
    schoolId:    school.id,
    plan:        school.plan || 'standard',
    daysLeft,
    trialEnds:   ends.toLocaleDateString('en-GB', { day:'numeric', month:'long', year:'numeric' })
  });
}

/* ══════════════════════════════════════════════════════════════
   GOOGLE OAUTH 2.0 (no passport.js — native fetch)
   Flow: GET /google?slug=xxx → Google → /google/callback → JWT
   Required env vars:
     GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, PUBLIC_URL
   ══════════════════════════════════════════════════════════════ */

router.get('/google', (req, res) => {
  const clientId    = process.env.GOOGLE_CLIENT_ID;
  const publicUrl   = process.env.PUBLIC_URL || '';
  if (!clientId) return res.status(503).json({ error: 'Google login is not configured on this server.' });

  const redirectUri = `${publicUrl}/api/auth/google/callback`;
  const scope       = 'openid email profile';
  const state       = Buffer.from(JSON.stringify({ slug: req.query.slug || '' })).toString('base64url');

  const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  url.searchParams.set('client_id',     clientId);
  url.searchParams.set('redirect_uri',  redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope',         scope);
  url.searchParams.set('state',         state);
  url.searchParams.set('access_type',   'online');
  url.searchParams.set('prompt',        'select_account');

  res.redirect(url.toString());
});

router.get('/google/callback', async (req, res) => {
  const clientId     = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
  const publicUrl    = process.env.PUBLIC_URL || '';

  if (!clientId || !clientSecret) {
    return res.redirect(`${publicUrl}/login?error=google_not_configured`);
  }

  const { code, state, error: oauthError } = req.query;
  if (oauthError || !code) {
    return res.redirect(`${publicUrl}/login?error=google_denied`);
  }

  let stateData = {};
  try { stateData = JSON.parse(Buffer.from(state || '', 'base64url').toString()); } catch {}

  try {
    // Exchange code for tokens
    const redirectUri = `${publicUrl}/api/auth/google/callback`;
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

    // Fetch user profile
    const profileRes = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
      headers: { Authorization: `Bearer ${tokens.access_token}` },
    });
    const profile = await profileRes.json();
    const { email, name, sub: googleId } = profile;
    if (!email) throw new Error('No email in Google profile');

    // Resolve school from state slug or tenant middleware fallback
    const slug = stateData.slug;
    const Schools = _model('schools');
    const school  = slug
      ? await Schools.findOne({ slug: { $regex: new RegExp(`^${escapeRegex(slug)}$`, 'i') }, isActive: true }).lean()
      : null;
    if (!school) {
      return res.redirect(`${publicUrl}/login?error=school_not_found&hint=${encodeURIComponent('Include your school slug in the login URL')}`);
    }

    // Find or create user
    const User = tenantModel('users', { schoolId: school.id });
    let user = await User.findOne({ email: email.toLowerCase(), schoolId: school.id }).lean();

    if (!user) {
      // Auto-provision Google-auth users as inactive teachers — admin must activate before they can sign in.
      // isActive: false prevents open registration: anyone with a Google account knowing the school slug
      // could otherwise gain immediate teacher access.
      const now = new Date().toISOString();
      const newUser = {
        id:            `goo_${Date.now().toString(36)}`,
        schoolId:      school.id,
        name:          name || email.split('@')[0],
        email:         email.toLowerCase(),
        role:          'teacher',
        roles:         ['teacher'],
        googleId,
        authProvider:  'google',
        isActive:      false,
        mustChangePassword: false,
        createdAt:     now,
        updatedAt:     now,
      };
      const createdUser = await User.create(newUser);
      user = newUser;
      // C8/MR-001 Phase 0 (ADR-0003, Shadow) — non-blocking, self-healing,
      // same convention as onboard.js's immediate org provisioning.
      try {
        await provisionIdentityForUser(createdUser);
      } catch (err) {
        console.error('[auth/google] identity provisioning failed (will self-heal at next restart):', err.message);
      }
    } else {
      // Update Google ID if first time using OAuth
      if (!user.googleId) {
        await User.updateOne({ id: user.id }, { $set: { googleId, authProvider: 'google', lastLogin: new Date().toISOString() } });
      } else {
        await User.updateOne({ id: user.id }, { $set: { lastLogin: new Date().toISOString() } });
      }
    }

    if (!user.isActive) {
      return res.redirect(`${publicUrl}/login?error=account_inactive`);
    }

    /* Cross-model review R3#4: an OAuth sign-in is a real login - mint a
       session row and carry sessionId + absoluteExpiry like every password
       login, so the token is liveness-checked, bounded by the absolute cap,
       visible in listSessions and killable by sign-out. Before this the
       OAuth token carried neither claim and lived to JWT exp. */
    const _sess = await SessionService.createSession(
      user.id || String(user._id), school.id, user.primaryRole || user.role,
      clientIp(req),
      req.headers['user-agent'] || '',
    );
    const token = sign({ ...(await _buildTokenPayload(user, school.id, school)), sessionId: _sess.sessionId, absoluteExpiry: _sess.absoluteExpiry });
    // Issue a short-lived exchange code — JWT never appears in the URL or logs.
    // Named exchangeCode (not `code`) to avoid shadowing the `code` from
    // req.query destructured at the top of this handler (line ~1303) — a
    // same-block const redeclaration would throw a TDZ ReferenceError at
    // runtime, silently routing every successful Google sign-in to
    // google_failed.
    const exchangeCode = _issueExchangeCode(token);
    res.redirect(`${publicUrl}/login?code=${exchangeCode}&school=${encodeURIComponent(school.slug)}&provider=google`);
  } catch (err) {
    console.error('[auth/google/callback]', err);
    res.redirect(`${publicUrl}/login?error=google_failed`);
  }
});

/* ══════════════════════════════════════════════════════════════
   MICROSOFT OAUTH 2.0 (Azure AD / personal accounts)
   Required env vars:
     MICROSOFT_CLIENT_ID, MICROSOFT_CLIENT_SECRET, PUBLIC_URL
   ══════════════════════════════════════════════════════════════ */

router.get('/microsoft', (req, res) => {
  const clientId  = process.env.MICROSOFT_CLIENT_ID;
  const publicUrl = process.env.PUBLIC_URL || '';
  if (!clientId) return res.status(503).json({ error: 'Microsoft login is not configured on this server.' });

  const redirectUri = `${publicUrl}/api/auth/microsoft/callback`;
  const state       = Buffer.from(JSON.stringify({ slug: req.query.slug || '' })).toString('base64url');

  const url = new URL('https://login.microsoftonline.com/common/oauth2/v2.0/authorize');
  url.searchParams.set('client_id',     clientId);
  url.searchParams.set('redirect_uri',  redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope',         'openid email profile User.Read');
  url.searchParams.set('state',         state);
  url.searchParams.set('prompt',        'select_account');

  res.redirect(url.toString());
});

router.get('/microsoft/callback', async (req, res) => {
  const clientId     = process.env.MICROSOFT_CLIENT_ID;
  const clientSecret = process.env.MICROSOFT_CLIENT_SECRET;
  const publicUrl    = process.env.PUBLIC_URL || '';

  if (!clientId || !clientSecret) {
    return res.redirect(`${publicUrl}/login?error=microsoft_not_configured`);
  }

  const { code, state, error: oauthError } = req.query;
  if (oauthError || !code) return res.redirect(`${publicUrl}/login?error=microsoft_denied`);

  let stateData = {};
  try { stateData = JSON.parse(Buffer.from(state || '', 'base64url').toString()); } catch {}

  try {
    const redirectUri = `${publicUrl}/api/auth/microsoft/callback`;
    const tokenRes = await fetch('https://login.microsoftonline.com/common/oauth2/v2.0/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code, client_id: clientId, client_secret: clientSecret,
        redirect_uri: redirectUri, grant_type: 'authorization_code',
        scope: 'openid email profile User.Read',
      }),
    });
    const tokens = await tokenRes.json();
    if (!tokens.access_token) throw new Error('No access token from Microsoft');

    const profileRes = await fetch('https://graph.microsoft.com/v1.0/me', {
      headers: { Authorization: `Bearer ${tokens.access_token}` },
    });
    const profile = await profileRes.json();
    const email = (profile.mail || profile.userPrincipalName || '').toLowerCase();
    const name  = profile.displayName || email.split('@')[0];
    const msId  = profile.id;
    if (!email) throw new Error('No email in Microsoft profile');

    const Schools = _model('schools');
    const school  = stateData.slug
      ? await Schools.findOne({ slug: { $regex: new RegExp(`^${escapeRegex(stateData.slug)}$`, 'i') }, isActive: true }).lean()
      : null;
    if (!school) return res.redirect(`${publicUrl}/login?error=school_not_found`);

    const User = tenantModel('users', { schoolId: school.id });
    let user = await User.findOne({ email, schoolId: school.id }).lean();

    if (!user) {
      // Same as Google: provision inactive — admin must activate before first sign-in.
      const now = new Date().toISOString();
      const newUser = {
        id:           `ms_${Date.now().toString(36)}`,
        schoolId:     school.id,
        name, email,
        role:         'teacher',
        roles:        ['teacher'],
        microsoftId:  msId,
        authProvider: 'microsoft',
        isActive:     false,
        mustChangePassword: false,
        createdAt:    now,
        updatedAt:    now,
      };
      const createdUser = await User.create(newUser);
      user = newUser;
      // C8/MR-001 Phase 0 (ADR-0003, Shadow) — non-blocking, self-healing,
      // same convention as onboard.js's immediate org provisioning.
      try {
        await provisionIdentityForUser(createdUser);
      } catch (err) {
        console.error('[auth/microsoft] identity provisioning failed (will self-heal at next restart):', err.message);
      }
    } else {
      await User.updateOne({ id: user.id }, { $set: { microsoftId: msId, lastLogin: new Date().toISOString() } });
    }

    if (!user.isActive) return res.redirect(`${publicUrl}/login?error=account_inactive`);

    /* Same R3#4 fix as the Google callback above: a real session row, and
       sessionId + absoluteExpiry claims on the token. */
    const _sess = await SessionService.createSession(
      user.id || String(user._id), school.id, user.primaryRole || user.role,
      clientIp(req),
      req.headers['user-agent'] || '',
    );
    const token = sign({ ...(await _buildTokenPayload(user, school.id, school)), sessionId: _sess.sessionId, absoluteExpiry: _sess.absoluteExpiry });
    // Same rename as the Google callback above — avoid shadowing the `code`
    // from `req.query` destructured at the top of this handler (TDZ bug).
    const exchangeCode = _issueExchangeCode(token);
    res.redirect(`${publicUrl}/login?code=${exchangeCode}&school=${encodeURIComponent(school.slug)}&provider=microsoft`);
  } catch (err) {
    console.error('[auth/microsoft/callback]', err);
    res.redirect(`${publicUrl}/login?error=microsoft_failed`);
  }
});

/* GET /api/auth/me — verify token + return current user */
router.get('/me', authMiddleware, async (req, res) => {
  try {
    // PROJECTED. `/me` is called on every app boot and on every token refresh;
    // an unprojected school read pulls logoBase64/loginBgBase64 (1-2MB+ each)
    // and was measured at 5-6s per request on a school with a real upload.
    // tenant.js's _findSchool already fixed this for tenant resolution — this
    // handler was missed. Keep every other school field; drop only the blobs,
    // which are served by /api/public/school-asset/* instead.
    const User = tenantModel('users', tenantContext(req));
    const userSelect = `-${USER_SECRET_FIELDS.join(' -')}`;
    const [user, school] = await Promise.all([
      User.findOne({ id: req.jwtUser.userId, schoolId: req.jwtUser.schoolId }).select(userSelect).lean(),
      _model('schools').findOne({ id: req.jwtUser.schoolId })
        .select('-logoBase64 -faviconBase64 -loginBgBase64 -bannerBase64').lean(),
    ]);
    if (!user) return res.status(404).json({ error: 'User not found' });

    const safeUser = _safeUser(user);
    _attachExtraRoleFields(safeUser, req.jwtUser); // already-verified JWT — same values _buildTokenPayload put there at login, no extra DB round trip needed
    res.json({ user: safeUser, school });
  } catch (err) {
    res.status(500).json({ error: 'Failed to get user' });
  }
});

/* POST /api/auth/change-password */
router.post('/change-password', authMiddleware, async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body;
    // typeof first: non-string values pass a falsy check and later reject
    // inside comparePassword/bcrypt — a client-input 500.
    if (!currentPassword || !newPassword) return res.status(400).json({ error: 'Both passwords required' });
    if (typeof currentPassword !== 'string') return res.status(400).json({ error: 'Both passwords required' });
    // typeof first: a non-string newPassword would be waved through by
    // `undefined < 8` and reject in bcrypt.hash — a client-input 500.
    if (typeof newPassword !== 'string' || newPassword.length < 8) return res.status(400).json({ error: 'New password must be at least 8 characters' });

    const User = tenantModel('users', tenantContext(req));
    const user = await User.findOne({ id: req.jwtUser.userId, schoolId: req.jwtUser.schoolId }).lean();
    if (!user) return res.status(404).json({ error: 'User not found' });

    // C8/MR-001 Phase 3 (ADR-0003, Cutover) — same identity-fetch-and-use
    // pattern as /login, including the identityLookupAttempted tracking
    // that keeps a dangling identityId from silently falling back to
    // users.password — see the matching comment in /login above.
    const identityLookupAttempted = isIdentityCutoverEnabled() && !!user.identityId;
    let identity = null;
    if (identityLookupAttempted) {
      identity = await _model('identities').findOne({ id: user.identityId }).lean();
    }

    const match = identityLookupAttempted
      ? (identity?.passwordHash?.startsWith('$2') ? await comparePassword(currentPassword, identity.passwordHash) : false)
      : (user.password?.startsWith('$2') ? await comparePassword(currentPassword, user.password) : false);
    if (!match) return res.status(401).json({ error: 'Current password incorrect' });

    const hashed = await bcrypt.hash(newPassword, 12);
    await User.updateOne({ id: req.jwtUser.userId, schoolId: req.jwtUser.schoolId }, {
      password: hashed,
      passwordChangedAt: new Date().toISOString(),
      mustChangePassword: false
    });

    // C8/MR-001 Phase 1 (ADR-0003 Decision 3/4) — dual-write the identical
    // hash (never re-hash — bcrypt is salted per call) to the shared
    // credential when this user has one, then revoke sessions. Always
    // revoke this school's tokens (closes a pre-existing gap: password
    // change never revoked anything before this); also revoke the shared
    // identity's tokens across every school when identityId is set.
    try {
      if (user.identityId) {
        await _model('identities').updateOne(
          { id: user.identityId },
          { $set: { passwordHash: hashed, updatedAt: new Date().toISOString() } }
        );
      }
      await revokeUserTokens(req.jwtUser.userId);
      if (user.identityId) await revokeIdentityTokens(user.identityId);
    } catch (revokeErr) {
      console.error('[auth/change-password] dual-write/revocation failed (non-fatal):', revokeErr.message);
    }

    // Send security confirmation email (non-blocking)
    const School = _model('schools');
    const school = await School.findOne({ id: req.jwtUser.schoolId }).lean();
    email.sendPasswordChanged({
      name:        user.name,
      email:       user.email,
      schoolName:  school?.name || '',
      schoolEmail: school?.systemEmail || '',
      schoolId:    req.jwtUser.schoolId,
    }).catch(() => {});

    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to change password' });
  }
});

/* ══════════════════════════════════════════════════════════════
   POST /api/auth/exchange
   Converts a short-lived OAuth exchange code into a full session.
   The code is single-use and expires after 30 seconds.
   Returns { token, user, school } — same shape as the login endpoint.
   ══════════════════════════════════════════════════════════════ */
const exchangeLimiter = rateLimit({
  keyGenerator: clientIp, // shared utils/client-ip.js (audit finding 7)
  windowMs:        5 * 60 * 1000,  // 5 minutes
  max:             10,              // 10 attempts per IP — each OAuth login uses exactly 1
  standardHeaders: true,
  legacyHeaders:   false,
  message: { error: 'Too many exchange attempts. Please try again in a few minutes.' },
  skip:            () => process.env.NODE_ENV === 'test',
});

router.post('/exchange', exchangeLimiter, async (req, res) => {
  try {
    const { code } = req.body;
    if (!code || typeof code !== 'string') {
      return res.status(400).json({ error: 'Exchange code required' });
    }

    // Single-use: delete the entry immediately regardless of outcome
    const entry = _exchangeCodes.get(code);
    _exchangeCodes.delete(code);

    if (!entry) {
      return res.status(410).json({ error: 'Exchange code not found or already used' });
    }
    if (entry.expiresAt < Date.now()) {
      return res.status(410).json({ error: 'Exchange code expired. Please sign in again.' });
    }

    // Verify the token is still cryptographically valid
    const payload = verify(entry.token);
    if (!payload) {
      return res.status(401).json({ error: 'Exchange token invalid' });
    }

    // PR59 re-review F3: mirror authMiddleware - a session revoked (or
    // impersonation ended) between callback and exchange must not mint a
    // cookie. DB error fails closed (() => false), like the middleware 401.
    if (payload.sessionId && !payload.impersonated && typeof SessionService.isSessionAlive === 'function') {
      const alive = await SessionService.isSessionAlive(payload.sessionId).catch(() => false);
      if (!alive) {
        return res.status(401).json({ error: 'Session has been revoked. Please sign in again.' });
      }
    }

    // Build the full session response — mirrors GET /api/auth/me
    // payload.schoolId comes from a cryptographically verified JWT (verify()
    // above), so it's an equally valid tenant context even without req.jwtUser.
    const User    = tenantModel('users', { schoolId: payload.schoolId });
    const Photos  = tenantModel('user_photos', { schoolId: payload.schoolId });
    const Schools = _model('schools');

    const [user, photo, school] = await Promise.all([
      User.findOne({ id: payload.userId, schoolId: payload.schoolId }).lean(),
      Photos.findOne({ userId: payload.userId, schoolId: payload.schoolId }).lean(),
      Schools.findOne({ id: payload.schoolId }).lean(),
    ]);

    if (!user || !school) {
      return res.status(404).json({ error: 'User or school not found' });
    }
    if (user.isActive === false) {
      return res.status(401).json({ error: 'Account is inactive' });
    }

    const safeUser = _safeUser(user);
    _attachExtraRoleFields(safeUser, payload);
    safeUser.photoUrl = photo
      ? `/api/users/${user.id}/photo?schoolId=${encodeURIComponent(payload.schoolId)}`
      : null;

    const exchangeAvailableSchools = await _availableSchools(payload);

    // Mirror the token's absoluteExpiry into the cookie (all other login
    // sites pass it; legacy tokens without the claim keep the 8h default).
    _setAuthCookie(res, entry.token, payload.absoluteExpiry);
    return res.json({
      user: safeUser, school, moduleRegistry: MODULE_REGISTRY,
      ...(exchangeAvailableSchools.length ? { availableSchools: exchangeAvailableSchools } : {}),
    });
  } catch (err) {
    console.error('[auth/exchange]', err);
    res.status(500).json({ error: 'Exchange failed' });
  }
});

/* ══════════════════════════════════════════════════════════════
   POST /api/auth/switch-school — C9 (D-004, Constitution §10 Stage 4)

   Switches the caller's active school context without a full
   re-login. Mints a fresh token server-side and hands back only a
   short-lived exchange code — reuses the existing OAuth exchange
   machinery (_issueExchangeCode / POST /exchange) rather than a new
   token-delivery mechanism, since the browser has one HttpOnly cookie
   per origin (not per tab — see Constitution §7's corrected text).

   Provably inert today: fails closed at the multiSchoolEnabled check
   below for every organization that hasn't explicitly opted in
   (currently all of them — see _buildTokenPayload).
   ══════════════════════════════════════════════════════════════ */
const switchSchoolLimiter = rateLimit({
  keyGenerator: clientIp, // shared utils/client-ip.js (audit finding 7)
  windowMs: 5 * 60 * 1000,
  max: 20,
  message: { error: 'Too many school-switch attempts. Please try again in a few minutes.' },
  skip: () => process.env.NODE_ENV === 'test',
});

router.post('/switch-school', authMiddleware, switchSchoolLimiter, async (req, res) => {
  try {
    // PLAT-01 remediation — an impersonated session is locked to the one
    // school it was granted for. This route mints a completely fresh
    // token (line ~1399 below) via the same _buildTokenPayload() call
    // impersonation itself uses — which means it would NOT carry forward
    // impersonated/impersonationId/sessionId, silently dropping the PLAT-03
    // attribution on the very next action taken. Preserving that context
    // through this path would mean duplicating the impersonation-session
    // machinery here too — more surface area for the exact "another route
    // added later, forgot to check" drift this whole remediation exists to
    // close. Blocking outright is the one-line, unambiguous alternative:
    // a legitimate reason to look at a second school is a new, separately
    // authorized, separately reasoned, separately audited impersonation
    // grant for THAT school — never a silent hop from one to another.
    // Inert for a genuinely dormant feature today (switch-school itself
    // fails closed below for every org that hasn't opted into
    // multiSchoolEnabled — currently none have), but cheap to close now
    // rather than the moment that changes.
    if (req.jwtUser.impersonated) {
      return res.status(403).json({ error: 'An impersonated session cannot switch schools. Start a new impersonation session for the other school instead.' });
    }

    const { schoolId: targetSchoolId } = req.body;
    if (!targetSchoolId || typeof targetSchoolId !== 'string') {
      return res.status(400).json({ error: 'schoolId is required' });
    }
    if (targetSchoolId === req.jwtUser.schoolId) {
      return res.status(400).json({ error: 'Already in that school context' });
    }

    const userId = req.jwtUser.userId;

    // Every real per-school account minted since identity provisioning
    // (ADR-0003 Phase 0, unconditional, not gated by cutover) carries
    // identityId on the JWT. Its absence means this account predates
    // identity provisioning or was never backfilled — fail closed rather
    // than fall back to the userId-matching bug this replaces (see below).
    const identityId = req.jwtUser.identityId;
    if (!identityId) {
      return res.status(404).json({ error: 'You do not have access to that school.' });
    }

    // The target school's organization must have explicitly opted into
    // multi-school (Constitution §10 Stage 3) — the sole activation
    // lever for this entire endpoint.
    const Schools = _model('schools');
    const Orgs    = _model('organizations');
    const targetSchool = await Schools.findOne({ id: targetSchoolId }).lean();
    if (!targetSchool) return res.status(404).json({ error: 'School not found.' });

    const targetOrg = targetSchool.organizationId
      ? await Orgs.findOne({ id: targetSchool.organizationId }).lean()
      : null;
    if (!targetOrg?.multiSchoolEnabled) {
      return res.status(403).json({ error: 'School switching is not enabled for this organization.' });
    }

    // Same-organization boundary (Constitution §6) — never allow
    // switching across organizations, mirroring POST /memberships'
    // existing cross-org 409. Checked fresh against the DB rather than
    // trusting the caller's current token, since an older still-valid
    // token may predate this org's multiSchoolEnabled activation and
    // therefore may not carry orgId at all.
    const currentSchool = await Schools.findOne({ id: req.jwtUser.schoolId }).lean();
    if (!currentSchool || currentSchool.organizationId !== targetSchool.organizationId) {
      return res.status(409).json({ error: 'Cross-organization switching is not supported.' });
    }

    // Resolve via the shared identity-based resolver (auth.js, above),
    // not a Membership grant or a userId match — see that function's
    // comment. This was previously TargetUsers.findOne({id: userId,
    // schoolId: targetSchoolId}), which matched the CURRENT session's
    // userId against the TARGET school's users.id — but every per-school
    // account gets its own independently-generated id (confirmed across
    // every user-creation path), so that lookup could never succeed for
    // a real two-school account. Fixed here: the correct target-school
    // userId comes from the resolver's own result, never from the
    // session's current userId.
    const eligible = await _resolveIdentitySchools(identityId, targetOrg.id);
    const match    = eligible.find(s => s.schoolId === targetSchoolId);
    if (!match) {
      return res.status(404).json({ error: 'No account exists for you at that school yet.' });
    }

    // Re-fetch fresh rather than trust the resolver's snapshot verbatim —
    // catches deactivation in the gap between resolution and mint.
    const TargetUsers = tenantModel('users', { schoolId: targetSchoolId });
    const targetUser  = await TargetUsers.findOne({ id: match.userId, schoolId: targetSchoolId, isActive: { $ne: false } }).lean();
    if (!targetUser) {
      return res.status(404).json({ error: 'No account exists for you at that school yet.' });
    }

    const { sessionId, absoluteExpiry } = await SessionService.createSession(
      targetUser.id, targetSchoolId, targetUser.primaryRole || targetUser.role,
      clientIp(req),
      req.headers['user-agent'] || '',
    );

    // The target school doc resolved above rides along, for the same reason as
    // /force-change: without it no `demo` claim is minted and the expiry gate
    // silently does not run for the token this route is about to hand out.
    const token = sign({ ...(await _buildTokenPayload(targetUser, targetSchoolId, targetSchool)), sessionId, absoluteExpiry });
    const exchangeCode = _issueExchangeCode(token);

    // NOTE: AuditService.log()'s internal org/membership enrichment looks
    // up memberships.findOne({userId: actor.userId, schoolId}) — using
    // the CURRENT (source) school's userId against the TARGET schoolId,
    // which will not match a native target-school membership doc (keyed
    // on the target school's own userId). Non-fatal, enrichment-only:
    // orgId/membershipId simply stay null on this specific action's audit
    // entry. Not fixed here — using the target-school id as `actor.userId`
    // would make the stored actor identity inconsistent with actor.role/
    // actor.email (still the source session), a worse tradeoff than a
    // blank enrichment field for a non-security, display-only gap.
    AuditService.log({
      action: 'auth.school_switch',
      actor:  { userId, role: req.jwtUser.role, email: req.jwtUser.email },
      schoolId: targetSchoolId,
      target: { type: 'school', id: targetSchoolId, label: targetSchool.name },
      details: { fromSchoolId: req.jwtUser.schoolId },
      req,
    });

    res.json({ code: exchangeCode });
  } catch (err) {
    console.error('[auth/switch-school]', err);
    res.status(500).json({ error: 'School switch failed' });
  }
});

/* ══════════════════════════════════════════════════════════════
   Organization-first login (org-shared-slug login)

   User visits an organization's single URL, authenticates once, and
   either lands directly in their one school or picks from several —
   completing the Organization/Identity/Membership layer's intended
   behavior (PLATFORM_ARCHITECTURE_EVOLUTION_v1.md §15), not a new one.

   One gate: organizations.multiSchoolEnabled — JWT orgId/membershipId +
   C9 switching AND the org-slug public login surface (both the page
   AND the credential check below), per-org, platform-admin togglable.
   Originally split into two separate flags (this one plus a
   since-removed orgSlugLoginEnabled) so enabling switching could never
   silently expose the public login endpoint too. Collapsed into one
   (ADR-0007 amendment) once real usage showed the split added an
   activation step without adding real safety: multiSchoolEnabled is
   already a deliberate, rare, platform-admin-only action, and the
   single-eligible-school fast path below means a person whose org has
   2+ schools but who only has an account at one of them never sees a
   picker or learns the others exist — the "public surface" risk
   doesn't scale with org size, only with how many schools *that
   identity* can reach.

   2026-07-21 correction: this route ALSO required the platform-global
   IDENTITY_CUTOVER_ENABLED env var, on top of multiSchoolEnabled — an
   asymmetry with GET /api/public/resolve-portal (which only ever
   checked multiSchoolEnabled). That meant an org whose admin had
   turned multiSchoolEnabled on got a fully-rendered, branded org-login
   PAGE (resolve-portal succeeded) that could never actually complete a
   sign-in (this route 404'd "Portal not found" on every attempt,
   indistinguishable from a wrong password) until a platform operator
   separately flipped a global env var most schools have no way to know
   exists — confirmed live, blocking a real customer. Dual-write
   (ADR-0003 Phase 1, unconditional, already shipped) keeps
   identities.passwordHash correct regardless of cutover, so the extra
   gate was never protecting correctness here — it was a deliberately
   conservative circuit breaker on a *different* thing (whether
   single-school POST /login trusts identities over users.password),
   applied to this route too "just in case," with no actual dependency
   requiring it. Removed. This route now gates on multiSchoolEnabled
   only, matching resolve-portal exactly — see ADR-0007 correction 7.

   Unlike switch-school (an already-authenticated user re-scoping,
   handed off via the OAuth exchange-code mechanism), org-login and
   complete-org-login are first-time credential entry — same shape as
   POST /login and POST /verify-otp, both of which mint the token and
   set the HttpOnly cookie directly in the same response. Following
   that existing, proven pattern here rather than introducing a second
   one: no exchange code anywhere in this section.
   ══════════════════════════════════════════════════════════════ */
const orgLoginLimiter = rateLimit({
  keyGenerator: clientIp, // shared utils/client-ip.js (audit finding 7)
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  skip: () => process.env.NODE_ENV === 'test',
  message: { error: 'Too many login attempts. Please try again in 15 minutes.' },
});

/* Single-use, ~2-minute picker codes — a Map SEPARATE from
   _exchangeCodes above. Entries here are never a signed JWT, only a
   server-computed, server-locked allowlist of {schoolId, userId} pairs
   an already-password-verified identity may redeem from. Structurally
   incapable of being handed to POST /exchange (different Map, entirely
   different entry shape) — the class of bug this guards against is a
   partially-verified "identity confirmed, no school chosen yet" code
   ever being redeemable as if it were a full session. 120s TTL (a human
   clicking a picker), not the 30s used for machine-immediate OAuth/
   switch-school codes. */
const _orgPickCodes = new Map();
function _issueOrgPickCode(entry) {
  const code = crypto.randomBytes(32).toString('hex');
  _orgPickCodes.set(code, { ...entry, expiresAt: Date.now() + 120_000 });
  for (const [k, v] of _orgPickCodes) {
    if (v.expiresAt <= Date.now()) _orgPickCodes.delete(k);
  }
  return code;
}

/* POST /api/auth/org-login
   Body: { orgSlug, email, password }
   Not tenantMiddleware-gated — no school is known yet; this route
   resolves the organization itself, independently. */
router.post('/org-login', orgLoginLimiter, async (req, res) => {
  try {
    const { orgSlug, email: rawEmail, password } = req.body;
    // typeof first for orgSlug/email: a non-string has no .toLowerCase(), so
    // the normalisation below (or the org slug lookup) threw a TypeError the
    // catch turned into a 500 — a client-input 500, not a server fault.
    if (typeof orgSlug !== 'string' || typeof rawEmail !== 'string') {
      return res.status(400).json({ error: 'orgSlug, email, and password are required' });
    }
    const email = (rawEmail || '').toLowerCase().trim();
    // typeof password first: a non-string password reaches comparePassword,
    // where bcrypt rejects it; the worker path surfaces that as a 500.
    if (!orgSlug || !email || typeof password !== 'string' || !password) {
      return res.status(400).json({ error: 'orgSlug, email, and password are required' });
    }

    // Same not-found shape whether the slug matches nothing, matches an
    // org that hasn't opted in, or any other negative — no existence
    // leakage via response-shape difference (mirrors resolve-portal,
    // including now echoing the caller's own slug in the message, same
    // as resolve-portal's `Portal '${slug}' not found` — safe, since
    // it's only echoing input the caller already supplied).
    const NOT_FOUND = () => res.status(404).json({ error: `Portal '${orgSlug}' not found` });

    const Org = _model('organizations');
    const org = await Org.findOne({ slug: orgSlug.toLowerCase() }).lean();
    if (!org?.multiSchoolEnabled) {
      return NOT_FOUND();
    }

    // Layer 2 lockout, reused unmodified — orgId passed in the schoolId
    // slot, which SecurityService accepts fine (_key() is just a string
    // composite, not schema-bound to a real school).
    const retryAfter = await SecurityService.checkAccountLock(org.id, email);
    if (retryAfter !== null) {
      return res.status(429).json({
        error: 'Too many failed login attempts. Please wait before trying again.',
        retryAfter,
      });
    }

    // status:'active' excludes collision_pending identities by
    // construction — never matches this query, never a separate branch,
    // so "not found," "collision_pending," and "wrong password" all
    // produce the byte-identical response below (closes the enumeration
    // side-channel a collision_pending state would otherwise open).
    const Identities = _model('identities');
    const identity = await Identities.findOne({ orgId: org.id, email, status: 'active' }).lean();
    const match = identity?.passwordHash?.startsWith('$2')
      ? await comparePassword(password, identity.passwordHash)
      : false;

    if (!match) {
      SecurityService.recordFail(org.id, email, clientIp(req), org).catch(() => {});
      return res.status(401).json({ error: 'Invalid email or password' });
    }
    SecurityService.clearFail(org.id, email).catch(() => {});

    const eligible = await _resolveIdentitySchools(identity.id, org.id);
    if (eligible.length === 0) {
      return res.status(403).json({ error: 'No school access found for this account in this organization.' });
    }

    if (eligible.length > 1) {
      const code = _issueOrgPickCode({
        identityId: identity.id,
        orgId: org.id,
        allowedSchools: eligible,
      });
      return res.json({
        schools: eligible.map(s => ({ id: s.schoolId, name: s.name, slug: s.slug })),
        code,
      });
    }

    // Exactly one eligible school — complete the session now, identical
    // shape to the single-school POST /login below this point.
    const target = eligible[0];
    const TargetUsers = tenantModel('users', { schoolId: target.schoolId });
    const user = await TargetUsers.findOne({ id: target.userId, schoolId: target.schoolId, isActive: { $ne: false } }).lean();
    if (!user) {
      return res.status(403).json({ error: 'No school access found for this account in this organization.' });
    }

    const Schools = _model('schools');
    const school = await Schools.findOne({ id: target.schoolId }).lean();
    return await _completeOrgLoginSession(req, res, user, school, identity);
  } catch (err) {
    console.error('[auth/org-login]', err);
    res.status(500).json({ error: 'Login failed' });
  }
});

/* POST /api/auth/complete-org-login
   Body: { code, schoolId }
   Redeems a picker code from org-login's 2+-eligible-schools branch. */
router.post('/complete-org-login', orgLoginLimiter, async (req, res) => {
  try {
    const { code, schoolId } = req.body;
    if (!code || !schoolId) {
      return res.status(400).json({ error: 'code and schoolId are required' });
    }

    const entry = _orgPickCodes.get(code);
    _orgPickCodes.delete(code); // single-use regardless of outcome

    if (!entry || entry.expiresAt <= Date.now()) {
      return res.status(400).json({ error: 'This selection has expired. Please sign in again.' });
    }

    // The hard security boundary: the server never trusts the client's
    // school choice beyond selecting from the set it already locked in
    // at org-login time. `match.userId` — never anything client-supplied
    // — is what gets used below.
    const match = entry.allowedSchools.find(s => s.schoolId === schoolId);
    if (!match) {
      return res.status(403).json({ error: 'That school is not available for this account.' });
    }

    // TOCTOU re-check: re-fetch the school fresh and confirm it still
    // belongs to the org the identity was authenticated against — closes
    // the narrow window (up to 120s) where a platform admin could
    // re-parent the school to a different organization between org-login
    // and this redemption.
    const Schools = _model('schools');
    const school = await Schools.findOne({ id: schoolId }).lean();
    if (!school || school.organizationId !== entry.orgId) {
      return res.status(403).json({ error: 'That school is not available for this account.' });
    }

    // Re-fetch the specific user doc fresh via the userId captured at
    // mint time — never re-derived from anything client-supplied —
    // catching deactivation in the gap since org-login ran.
    const TargetUsers = tenantModel('users', { schoolId });
    const user = await TargetUsers.findOne({ id: match.userId, schoolId, isActive: { $ne: false } }).lean();
    if (!user) {
      return res.status(403).json({ error: 'That school is not available for this account.' });
    }

    const Identities = _model('identities');
    const identity = await Identities.findOne({ id: entry.identityId }).lean();

    return await _completeOrgLoginSession(req, res, user, school, identity);
  } catch (err) {
    console.error('[auth/complete-org-login]', err);
    res.status(500).json({ error: 'Login failed' });
  }
});

/* Shared terminal step for org-login (1-eligible fast path) and
   complete-org-login (post-picker) — MFA branch mirrors POST /login's
   exactly (same MFA_ROLES set, same mfaOtp/mfaExpiry write, same
   response shape, handed off to the EXISTING, unmodified
   POST /verify-otp — no parallel OTP-verification logic here), then
   mints the token and sets the cookie directly, matching /login's and
   /verify-otp's own pattern (no exchange code — see section header). */
async function _completeOrgLoginSession(req, res, user, school, identity) {
  const userRole = user.primaryRole || user.role;
  const isDemo   = demo.isDemoSchoolDoc(school);   // the canonical rule (utils/demo.js)
  const mfaEnabled = identity ? identity.mfaEnabled : user.mfaEnabled;

  if (!isDemo && MFA_ROLES.has(userRole) && mfaEnabled !== false) {
    const otp     = _genOTP();
    const otpHash = _hashOTP(otp);
    const expiry  = new Date(Date.now() + 5 * 60 * 1000).toISOString();
    await tenantModel('users', { schoolId: school.id }).updateOne({ _id: user._id }, { mfaOtp: otpHash, mfaExpiry: expiry });

    const sent = await email.sendLoginOTP({
      name:        user.name,
      email:       user.email,
      otp,
      schoolName:  school.name || school.slug,
      schoolEmail: school.systemEmail || '',
      schoolId:    school.id,
    }).catch(err => { console.error('[org-login 2FA email]', err.message); return false; });

    if (!sent) {
      console.error(`[org-login 2FA email] code to ${user.email} was NOT delivered — refusing the challenge.`);
      return res.status(502).json({
        success: false,
        error: {
          code:    'MFA_EMAIL_FAILED',
          message: "We could not email your verification code. Please try again, or ask your administrator to check the school's email settings.",
        },
      });
    }

    return res.json({
      mfaRequired: true,
      userId:      user.id || user._id.toString(),
      schoolId:    school.id,
      schoolSlug:  school.slug,
      hint:        `A 6-digit code has been sent to ${user.email.replace(/(.{2})(.*)(@.*)/, '$1***$3')}`,
    });
  }

  await tenantModel('users', { schoolId: school.id }).updateOne({ _id: user._id }, { lastLogin: new Date().toISOString() });
  AuditService.log({ action: 'auth.login', actor: { userId: user.id, role: userRole, email: user.email }, schoolId: school.id, details: { via: 'org_login' }, req });

  const { sessionId, absoluteExpiry } = await SessionService.createSession(
    user.id, school.id, userRole,
    clientIp(req),
    req.headers['user-agent'] || '',
  );

  const tokenPayload = await _buildTokenPayload(user, school.id, school);
  const token = sign({ ...tokenPayload, sessionId, absoluteExpiry });

  const safeUser = _safeUser(user);
  _attachExtraRoleFields(safeUser, tokenPayload);
  const allRoles = Array.isArray(user.roles) && user.roles.length ? user.roles : [userRole];
  const mergedPerms = await _loadMergedPermissions(school.id, allRoles, user.id);
  if (mergedPerms !== null) safeUser.permissions = mergedPerms;

  const availableSchools = await _availableSchools(tokenPayload);

  _checkTrialAndNotify(school).catch(() => {});
  _setAuthCookie(res, token, absoluteExpiry);
  res.json({
    user: safeUser, school, absoluteExpiry, moduleRegistry: MODULE_REGISTRY,
    ...(availableSchools.length ? { availableSchools } : {}),
  });
}

// Exposed for platform.js's impersonate route so an impersonated session
// gets an identically-shaped JWT (orgId/membershipId/identityId/itv) and
// availableSchools list to a real login — same lightweight in-process reuse
// convention as qa-health.js's _identityMigrationStatus (no HTTP round trip,
// same server, lazily required to avoid loading auth.js's dependency graph
// into every module that merely requires platform.js).
router._buildTokenPayload    = _buildTokenPayload;
router._availableSchools     = _availableSchools;
router._loadMergedPermissions = _loadMergedPermissions; // test-only access, same pattern as the two exports above

/* Child linking (parent-portal POST /link/confirm) re-issues a session after
   it grants access to a new child: the child lists are baked into the token at
   sign-in, so without a fresh token the parent would be linked on the server
   and still refused by every child endpoint until they signed out and back in.
   Exported rather than duplicated so there is ONE place that decides what a
   mobile session contains. */
router._issueMobileSession = _issueMobileSession;

module.exports = router;
