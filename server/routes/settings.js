/* ============================================================
   Msingi — Settings Routes
   GET  /api/settings              — current user account info
   PUT  /api/settings              — update display name / change password
   GET  /api/settings/school       — school profile (admin only)
   PUT  /api/settings/school       — update school profile (admin only)
   GET  /api/settings/users        — list users in school (admin only)
                                   (optional ?page/&limit/&role/&q for
                                   server-side filtering + pagination)
   POST /api/settings/users/invite — invite a new user (admin only)
   PUT  /api/settings/users/:id    — update user role/details (admin only)
   DELETE /api/settings/users/:id              — remove user from school (admin only)
   POST   /api/settings/users/:id/reset-password — assign temp password (admin only)
   ============================================================ */
const express  = require('express');
const mongoose = require('mongoose');
const bcrypt   = require('bcryptjs');
const crypto   = require('crypto');
const nodemailer = require('nodemailer');
const { authMiddleware }    = require('../middleware/auth');
const { _model }            = require('../utils/model');
const { tenantModel, tenantContext } = require('../utils/tenant-model');
const { safeUser, USER_SECRET_FIELDS } = require('../utils/safe-user');
const { parsePagination, strParam } = require('../utils/response');
const { escapeRegex } = require('../utils/escape-regex');
const { fullFinanceEnabled } = require('../utils/full-finance');
const { staffPerformanceEnabled, isStaffPerformance, noteStaffChange } = require('../utils/staff-performance');
const { learnerTypesEnabled } = require('../utils/learner-type');
const { normalizePublicEnquiryConfig } = require('../utils/admission-requirements');
const { revokeUserTokens, revokeIdentityTokens } = require('../utils/token-version');
const emailUtil             = require('../utils/email');
const demo                  = require('../utils/demo');
const schoolAssetCache      = require('../utils/school-asset-cache');
const publicSchoolCache     = require('../utils/public-school-cache');
const { encrypt, smtpEncryptReady } = require('../utils/smtpEncrypt');
const { DEFAULTS: NOTIF_DEFAULTS, EVENT_REGISTRY, GROUPS: NOTIF_GROUPS } = require('../utils/notif-settings');
const { listTemplatesForSchool, setTemplateOverride, resetTemplateOverride } = require('../utils/notificationTemplates');
const { CATEGORIES: MESSAGE_TEMPLATE_CATEGORIES, CATEGORY_ORDER: MESSAGE_TEMPLATE_CATEGORY_ORDER } = require('../config/notificationTemplates');
const { rbac, hasPermission, invalidatePermCache, hasExplicitSubGrant, _mergeUserOverrides, _loadPerms, _loadUserPerms } = require('../middleware/rbac');
const { EXPLICIT_SUB_KEYS, FINANCE_SUB_GRANTS, ROLE_FLOOR_SUB_KEYS } = require('../middleware/explicit-sub');
const { invalidateModuleConfigCache } = require('../middleware/module-gate');
const { invalidateScopeCache, invalidateScopeCacheForRole } = require('../middleware/scopeMiddleware');
const AuditService           = require('../services/audit');
const { generateLinkCode, hashLinkCode, linkCodeExpiry } = require('../utils/link-codes');
const SessionService         = require('../services/sessionService');
const { peekAdmissionCounter, setAdmissionCounter } = require('../utils/counters');
const { MODULE_REGISTRY, MODULE_KEYS, ROW_BOXES, isRetiredRow, moduleActions } = require('../config/moduleRegistry');
const {
  BUILTIN_RESPONSIBILITY_LABELS,
  LEGACY_RESPONSIBILITY_RENAMES,
} = require('../config/staffResponsibilities');
const { provisionIdentityForUser } = require('../utils/provision-identities');
const { isIdentityCutoverEnabled } = require('../utils/identity-cutover');
const { validateAssignableRole, SYSTEM_ROLES } = require('../utils/role-validation');

/* Mongo projection that keeps every credential/OTP field off the wire. */
const USER_SECRET_PROJECTION = Object.fromEntries(USER_SECRET_FIELDS.map((field) => [field, 0]));

const router = express.Router();

/* ── Role helpers ───────────────────────────────────────────── */
function _isSuperAdmin(req) {
  const r  = req.jwtUser?.role  || '';
  const rs = req.jwtUser?.roles || [];
  return r === 'superadmin' || rs.includes('superadmin');
}

/* ── Permission-management authorization (security review, 2026-09) ──
   Closes a real gap: role/per-user permission writes were gated by the
   same generic rbac('settings','update') as trivial fields (logo, SMTP),
   with no check that the acting admin's own grants actually cover what
   they're handing out — an admin could grant a role (or themselves, via
   a per-user override) something they don't hold, up to and including
   another role's full permission set. moduleRegistry.js already listed
   a 'settings__permissions' sub-permission ("Manage Roles & Permissions")
   — it existed in the registry/UI but was never actually checked
   anywhere server-side; this wires it up rather than inventing a new one.

   Floor: admin/superadmin only — matches this route's own header comment
   ("PUT /api/settings/school — admin only") and preserves every real
   school's current ability to manage permissions without any action
   needed. A school that separately customized some OTHER role to hold
   plain settings:update (for unrelated things like logo/SMTP) will no
   longer be able to use that same grant to also edit permissions — that
   narrowing is the intended fix, not a regression: permission management
   now needs its own explicit grant, exactly as asked. */
const PERMISSIONS_FLOOR = new Set(['admin', 'superadmin']);
async function _canManagePermissions(req) {
  const effectiveRoles = new Set([req.jwtUser?.role, ...(req.jwtUser?.roles ?? [])]);
  if ([...effectiveRoles].some(r => PERMISSIONS_FLOOR.has(r))) return true;
  return hasExplicitSubGrant(req, 'settings', 'permissions', 'update');
}

/* ── Self-escalation guard (security review, 2026-09) ──
   "Do not let an actor grant permissions they do not hold, or create a
   higher-privilege administrator." Computes the ACTOR's own effective
   permissions (role + per-user override merge — the exact same
   resolution _isAllowed() uses to decide what the actor themselves can
   do) and caps any candidate grant to that ceiling. A non-superadmin
   actor can therefore configure any role's permissions freely, but can
   never hand out more than they themselves currently hold — including
   editing their own role upward, or basing a new custom role on one with
   more authority than they have (see POST /custom-roles below, where
   this same cap makes the baseRole choice itself impossible to abuse:
   whatever baseRole names, the copied permissions are still capped to
   the actor's own ceiling before they're ever saved).
   Superadmin is exempt — same unconditional authority _isSuperRole()
   gives it everywhere else in this codebase. */
async function _actorEffectivePerms(req) {
  const { schoolId, userId, role, roles = [] } = req.jwtUser;
  const rolePerms = await _loadPerms(schoolId, role);
  const userPerms = await _loadUserPerms(schoolId, userId);
  const perms = userPerms ? _mergeUserOverrides(rolePerms, userPerms) : { ...rolePerms };
  // An admin holds every v5.279.0 role-floor row by role (see explicit-sub.js),
  // so may grant them; nobody else can pass one on without holding it explicitly.
  if ([role, ...roles].includes('admin')) {
    for (const key of ROLE_FLOOR_SUB_KEYS) perms[key] = ['read', 'create', 'update', 'delete'];
  }
  return perms;
}
function _actorEffectiveAllows(actorPerms, key, action) {
  if (Array.isArray(actorPerms[key])) return actorPerms[key].includes(action);
  // An explicit finance sub-permission is never inherited from the general
  // finance grant (hasExplicitSubGrant has no fallback either), so a user
  // can't hand on a right they don't explicitly hold.
  if (EXPLICIT_SUB_KEYS.has(key) || ROLE_FLOOR_SUB_KEYS.has(key)) return false;
  const mod = key.includes('__') ? key.split('__')[0] : key;
  return Array.isArray(actorPerms[mod]) && actorPerms[mod].includes(action);
}
// Returns { capped, overGrants: [{key, action}] } — capped never exceeds
// what actorPerms itself allows; overGrants lists exactly what was
// requested but denied, for a clear error message rather than a silent
// partial grant.
function _capToActorCeiling(candidatePerms, actorPerms) {
  const capped = {};
  const overGrants = [];
  for (const [key, actions] of Object.entries(candidatePerms)) {
    if (!Array.isArray(actions)) { capped[key] = actions; continue; }
    capped[key] = actions.filter(a => {
      const ok = _actorEffectiveAllows(actorPerms, key, a);
      if (!ok) overGrants.push({ key, action: a });
      return ok;
    });
  }
  return { capped, overGrants };
}

function _uid() {
  // Use crypto.randomBytes for the random suffix — CSPRNG
  return Date.now().toString(36) + crypto.randomBytes(4).toString('hex');
}
function _genTempPassword() {
  const alpha = 'ABCDEFGHJKMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz';
  const nums  = '23456789';
  let chars = '';
  // CSPRNG — no Math.random()
  for (let i = 0; i < 8; i++) chars += alpha[crypto.randomInt(alpha.length)];
  chars += nums[crypto.randomInt(nums.length)];
  chars += nums[crypto.randomInt(nums.length)];
  chars += '!';
  // Fisher-Yates shuffle with CSPRNG
  const arr = chars.split('');
  for (let i = arr.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr.join('');
}

/* ── Derive backend API permissions from the V/E/D matrix ─── */
// Used when a custom role's module-permissions are saved to also update role_permissions.
// Persists BOTH the coarse module-level union (permissions.<mod>, unchanged —
// every rbac(mod, action) call site that doesn't pass a subKey keeps working
// exactly as before) AND each individual sub-level grant
// (permissions.<mod>__<sub>, e.g. "hr__leave_view": ["read"]) so routes that
// opt into finer-grained checks via rbac(mod, action, subKey) can grant one
// sub-feature (e.g. viewing leave requests) without also granting sibling
// sub-features under the same module (e.g. payroll) that happen to share the
// same module-level key.
/* One ticked row → the actions it gives. A row that shows only some boxes gives
   only those, whatever older saves hold (a "D" once ticked on "View Exams" must
   not allow deleting). Edit or Delete without a View box includes seeing. */
function _cellActions(key, cell) {
  if (isRetiredRow(key)) return [];
  const boxes = ROW_BOXES[key] ?? 'VED';
  const e = !!cell.e && boxes.includes('E'), d = !!cell.d && boxes.includes('D');
  const actions = [];
  if (boxes.includes('V') ? cell.v : (e || d)) actions.push('read');
  if (e) actions.push('create', 'update');
  if (d) actions.push('delete');
  return actions;
}

function _deriveApiPerms(byRoleCell) {
  const perms = {};
  for (const mod of MODULE_KEYS) {
    const actions = new Set();
    for (const [key, cell] of Object.entries(byRoleCell ?? {})) {
      if (!key.startsWith(`${mod}__`)) continue;
      let subActions = _cellActions(key, cell);

      // Explicit finance sub-permissions (finance__term_billing,
      // finance__early_payment, finance__activities) each support only the
      // 2 actions their real routes actually check (FINANCE_SUB_GRANTS —
      // the same source the backfill and the self-escalation ceiling check
      // below both use), never the generic V/E/D model's full 4. Clamping
      // here means a stray D checkbox (or an 'update' implied by E for
      // term_billing, which has no update concept at all) never generates
      // a grant request for an action nothing — not even an admin — can
      // ever hold, which is exactly what was tripping the ceiling check
      // on every save, for every role, the moment any of these 3 rows had
      // any checkbox set (2026-10-13).
      if (FINANCE_SUB_GRANTS[key]) subActions = subActions.filter(a => FINANCE_SUB_GRANTS[key].includes(a));

      perms[key] = subActions; // sub-level grant, e.g. perms['hr__leave_view']
      moduleActions(key, subActions).forEach(a => actions.add(a));

      // hr.js's 4 workflow-config routes check the literal string
      // 'manage_workflow' in the COARSE 'hr' array — deliberately a
      // separate, more restrictive grant from general hr RCUD (Governance
      // Spec §0), not something the standard mod__sub subKey check could
      // safely express here: that mechanism falls back to the coarse
      // module grant whenever no sub-specific array exists for a role,
      // which would silently hand every hr:update-holding role
      // workflow-config access the moment this shipped, before any role
      // was individually re-saved (Priority-0 audit finding, 2026-09).
      // Special-cased instead: only the explicit 'workflow' sub's Edit
      // checkbox ever adds/removes this literal string, and only for the
      // one role actually being saved — no fallback, no implicit grant.
      if (key === 'hr__workflow' && cell.e) actions.add('manage_workflow');
    }
    perms[mod] = [...actions]; // always include — empty array means no access, module hidden from sidebar
  }
  return perms;
}

/* ── Derive a Per-User OVERRIDE delta (NOT a full definition) ───
   Role Architecture Audit 2026-08 §2d / the Per-User override bug.
   _deriveApiPerms above is correct for a ROLE: a role's saved doc is
   meant to be the complete definition of what that role can do, so it
   iterates every registered module and writes an explicit empty array
   for anything not granted. Reusing it for a per-user override was the
   bug — Per-User's own toggle() only ever writes the ONE mod__sub key
   an admin actually touched into perms.byUser[userId], but the old
   code ran that sparse object through _deriveApiPerms anyway, which
   then dutifully wrote an explicit [] for every OTHER module too. At
   merge time (rbac.js) that empty array fully replaced the role's own
   grant for every untouched module — one single override silently
   erased everyone's inherited access to everything else.
   This derives ONLY the keys actually present in the input — no
   iteration over MODULE_KEYS, no manufactured empties for anything the
   admin didn't touch. The coarse module-level union for any affected
   module is intentionally NOT computed here — this function has no
   visibility into the role's OTHER sub-key grants for that module, so
   any union it computed here would only ever reflect the touched
   key(s), reintroducing the same wipeout at module-grain instead of
   school-grain. That recomputation happens once, correctly, at
   resolution time in rbac.js's _mergeUserOverrides, which does have
   the role's full grant in view.

   KNOWN LIMITATION (2026-09): the hr__workflow special case in
   _deriveApiPerms above (which adds the literal 'manage_workflow'
   string to the COARSE hr array) is NOT mirrored here or in rbac.js's
   _mergeUserOverrides. A per-user override toggling the "Configure
   Leave/Payroll Approval Workflow" checkbox produces a normal
   perms.byUser[user]['hr__workflow'] sub-array, but nothing ever reads
   that key back into 'manage_workflow' for this one user specifically
   — hr.js's routes only ever check the coarse 'hr' array, which
   per-user overrides deliberately never touch (see above). This fails
   SAFE (the override silently does nothing for this one permission,
   never grants unintended access) but does mean per-user
   grant/revoke of workflow-config specifically isn't supported yet —
   only role-level. Extending it correctly needs the same special case
   added to rbac.js's _mergeUserOverrides, which has the full
   role-grant context this function deliberately doesn't. */
function _deriveUserOverridePerms(byUserCell) {
  const perms = {};
  for (const [key, cell] of Object.entries(byUserCell ?? {})) {
    let subActions = _cellActions(key, cell);
    // Same clamp as _deriveApiPerms above, for the same reason — see its comment.
    if (FINANCE_SUB_GRANTS[key]) subActions = subActions.filter(a => FINANCE_SUB_GRANTS[key].includes(a));
    perms[key] = subActions;
  }
  return perms;
}

/* ── Allowed fields for school update ──────────────────────── */
const SCHOOL_UPDATABLE = [
  'name', 'tagline', 'email', 'phone', 'address', 'website',
  'country', 'principalName', // principalName — read by report-card cover pages; see SettingsPage.jsx's own field
  'currency', 'timezone', 'academicYear', 'academicYearStartMonth', 'termsPerYear',
  'termDates',   // [{term,label,startDate,endDate}] — per-term billing trigger dates
  'houses', 'shortName', 'primaryColor', 'accentColor', 'themePreset', 'logoUrl', 'modulePermissions',
  'moduleConfig',
  'mpesa',
  'hiddenSystemRoles',   // array of system role keys hidden from invite form / R&P sidebar
  'roleLabels',          // { [systemRoleKey]: displayLabel } — school's own rename of a
                          // built-in role's DISPLAY NAME only (e.g. teacher -> "Educator").
                          // Purely cosmetic: never touched by rbac.js/scopeEngine.js, which
                          // still address every role by its unchanging machine key — the same
                          // separation staffType/role already has (see role-validation.js).
  'emergencyOnlineMode', // boolean — when true timetable embeds teacher meeting links for students
  'portalConfig',        // object — student/parent portal visibility toggles
  'admissionConfig',     // object — prefix, padding, yearInPrefix for admission numbers
  'staffResponsibilities', // [{value,label}] — configurable HR responsibility options per school
  'loginBgUrl',           // login page background image URL
];

/* School fields the public directory/profile renders. A save touching any
   of them must drop the 60s public payload cache so an opt-in toggle, an
   About edit or a branding change is visible on the very next request. */
const PUBLIC_SCHOOL_CACHE_FIELDS = [
  'admissionConfig', 'name', 'shortName', 'tagline', 'logoUrl', 'faviconUrl',
  'primaryColor', 'accentColor', 'city', 'country', 'address', 'phone',
  'website', 'type',
];

/* ── GET /api/settings/modules — return the full module registry ─
   Returns the same structure as MODULE_REGISTRY (key, label, section, subs).
   Used by the R&P UI so the module list is always in sync with the server. */
router.get('/modules', authMiddleware, async (req, res) => { // rbac: public reference data (the registry itself), no per-school sensitivity
  // Its rows mean nothing until the school switches Staff Performance & Development on.
  const on = await isStaffPerformance(req.jwtUser.schoolId).catch(() => false);
  const shown = MODULE_REGISTRY.filter(m => m.key !== 'staff_performance' || (on && req.query.strict === '1'));
  // An app loaded before v5.336.0 ticks rows it does not know for some roles, so
  // it is not told about the strict ones; it keeps what is saved for them.
  const data = req.query.strict === '1' ? shown : shown.map(m => ({ ...m, subs: m.subs?.filter(s => !s.strict) }));
  return res.json({ success: true, data });
});

/* ══════════════════════════════════════════════════════════════
   ACCOUNT — current user
   ══════════════════════════════════════════════════════════════ */

/* GET /api/settings — return current user's profile */
router.get('/', authMiddleware, async (req, res) => { // rbac: self-scoped to the caller's own account (req.jwtUser.userId)
  try {
    const { userId, schoolId } = req.jwtUser;
    const Users = tenantModel('users', tenantContext(req));
    const isOid = /^[a-f\d]{24}$/i.test(userId);
    const filter = isOid
      ? { $or: [{ id: userId }, { _id: new mongoose.Types.ObjectId(userId) }], schoolId }
      : { id: userId, schoolId };
    const user  = await Users.findOne(filter).lean();
    if (!user) return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'User not found' } });
    // One shared boundary: never serialize passwords, PINs or OTP hashes.
    res.json({ success: true, data: safeUser(user) });
  } catch (err) {
    console.error('[settings] GET / error:', err);
    res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: 'Failed to fetch account' } });
  }
});

/* PUT /api/settings — update display name or change password */
router.put('/', authMiddleware, async (req, res) => { // rbac: self-scoped to the caller's own account — name/password change only
  try {
    const Users = tenantModel('users', tenantContext(req));
    const { name, currentPassword, newPassword } = req.body;

    /* ── Password change ── */
    if (newPassword) {
      if (!currentPassword) {
        return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Current password is required.' } });
      }
      // typeof first: a non-string password reaches bcrypt.compare/hash,
      // which rejects non-strings — a client-input 500, not a server fault.
      if (typeof currentPassword !== 'string' || typeof newPassword !== 'string') {
        return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Both passwords must be text.' } });
      }
      if (newPassword.length < 8) {
        return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'New password must be at least 8 characters.' } });
      }
      const user = await Users.findOne({ id: req.jwtUser.userId, schoolId: req.jwtUser.schoolId }).lean();
      if (!user) return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'User not found' } });

      // C8/MR-001 Phase 3 (ADR-0003, Cutover) — same identity-fetch-and-use
      // pattern as auth.js's /login and /change-password, including the
      // identityLookupAttempted tracking that keeps a dangling identityId
      // from silently falling back to users.password.
      const identityLookupAttempted = isIdentityCutoverEnabled() && !!user.identityId;
      let identity = null;
      if (identityLookupAttempted) {
        identity = await _model('identities').findOne({ id: user.identityId }).lean();
      }

      let ok;
      if (identityLookupAttempted) {
        ok = identity?.passwordHash?.startsWith('$2') ? await bcrypt.compare(currentPassword, identity.passwordHash) : false;
      } else {
        // Support both field names during migration — compare against whichever is present
        const storedHash = user.password || user.passwordHash || '';
        ok = await bcrypt.compare(currentPassword, storedHash);
      }
      if (!ok) return res.status(400).json({ success: false, error: { code: 'INVALID_PASSWORD', message: 'Current password is incorrect.' } });
      const hash = await bcrypt.hash(newPassword, 12);
      const now  = new Date().toISOString();
      // Normalise to `password` (canonical field used by auth.js); remove legacy `passwordHash`
      // Reset 90-day rotation clock so the new password doesn't immediately expire
      await Users.updateOne({ id: req.jwtUser.userId }, {
        $set:   { password: hash, passwordChangedAt: now, updatedAt: now },
        $unset: { passwordHash: '' },
      });

      // C8/MR-001 Phase 1 (ADR-0003 Decision 3/4) — dual-write the identical
      // hash (never re-hash) to the shared credential when this user has
      // one, note: `identities.passwordHash` is a same-named but distinct
      // field on a different collection from the legacy `users.passwordHash`
      // just $unset above. Always revoke this school's tokens (closes a
      // pre-existing gap); also revoke the shared identity's tokens across
      // every school when identityId is set.
      try {
        if (user.identityId) {
          await _model('identities').updateOne(
            { id: user.identityId },
            { $set: { passwordHash: hash, updatedAt: now } }
          );
        }
        await revokeUserTokens(req.jwtUser.userId);
        if (user.identityId) await revokeIdentityTokens(user.identityId);
      } catch (revokeErr) {
        console.error('[settings] PUT / dual-write/revocation failed (non-fatal):', revokeErr.message);
      }

      AuditService.log({
        action: 'auth.password_changed', actor: req.jwtUser, schoolId: req.jwtUser.schoolId,
        target: { type: 'user', id: req.jwtUser.userId, label: req.jwtUser.email },
        details: { via: 'settings_self_service' }, req,
      });

      return res.json({ success: true, message: 'Password updated.' });
    }

    /* ── Name update ── */
    if (name !== undefined) {
      // typeof first: a non-string name has no .trim() and used to throw
      // straight into the catch — a client-input 500 on this route.
      if (typeof name !== 'string') {
        return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Name must be text.' } });
      }
      if (!name.trim()) return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Name cannot be empty.' } });
      await Users.updateOne({ id: req.jwtUser.userId }, { $set: { name: name.trim(), updatedAt: new Date().toISOString() } });
      return res.json({ success: true, message: 'Name updated.' });
    }

    res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'No updatable fields provided.' } });
  } catch (err) {
    console.error('[settings] PUT / error:', err);
    res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: 'Failed to update account' } });
  }
});

/* ══════════════════════════════════════════════════════════════
   SCHOOL PROFILE
   ══════════════════════════════════════════════════════════════ */

/* GET /api/settings/school */
router.get('/school', authMiddleware, async (req, res) => { // rbac: inline admin-vs-non-admin field restriction below
  try {
    const Schools = _model('schools');
    const school  = await Schools.findOne({ id: req.jwtUser.schoolId }).lean();
    if (!school) return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'School not found' } });

    // Restrict fields for non-admin users
    const role = req.jwtUser?.role || '';
    const roles = req.jwtUser?.roles || [];
    const isAdmin = role === 'superadmin' || role === 'admin' || roles.includes('superadmin') || roles.includes('admin');

    if (!isAdmin) {
      // Return only regional and public branding configurations
      const safe = {
        id: school.id,
        name: school.name,
        shortName: school.shortName || school.name,
        tagline: school.tagline || null,
        logoUrl: school.logoUrl || null,
        faviconUrl: school.faviconUrl || null,
        primaryColor: school.primaryColor || '#4f46e5',
        accentColor: school.accentColor || '#7c3aed',
        themePreset: school.themePreset || null,
        currency: school.currency || 'KES',
        currencySymbol: school.currencySymbol || 'KSh',
        timezone: school.timezone || 'Africa/Nairobi',
        country: school.country || null,
        academicYear: school.academicYear || null,
        termsPerYear: school.termsPerYear || null,
        houses: school.houses || [],
        staffResponsibilities: school.staffResponsibilities || [],
        roleLabels: school.roleLabels || {},
        learnerTypesEnabled: learnerTypesEnabled(school.admissionConfig),
        fullFinanceEnabled: fullFinanceEnabled(school),
        staffPerformanceEnabled: staffPerformanceEnabled(school),
      };
      return res.json({ success: true, data: safe });
    }

    // Strip internal fields and never expose the encrypted SMTP password.
    // bannerBase64 is only ever served by /api/public/school-asset/banner;
    // keeping the raw blob out of settings responses avoids multi-MB JSON.
    const { _id, __v, smtpPassEnc, bannerBase64, ...safe } = school;
    // Expose a safe boolean so the UI knows a password is saved without seeing it
    safe.smtpPassSaved = !!smtpPassEnc;
    safe.learnerTypesEnabled = learnerTypesEnabled(school.admissionConfig);
    safe.fullFinanceEnabled = fullFinanceEnabled(school);
    safe.staffPerformanceEnabled = staffPerformanceEnabled(school);
    /* How much of the platform sender's daily allowance this school has
       left (v5.297.3). A school without its own SMTP sends through the
       platform account, capped per day — the admin needs to see the
       counter, not discover it from a silently undelivered message.
       This is an ENRICHMENT of the settings payload: it must never be
       able to break the page, so it is read in its own try/catch. */
    try {
      safe.platformQuota = await emailUtil.platformQuotaState(req.jwtUser.schoolId);
    } catch (err) {
      console.error('[settings] GET /school platformQuota error:', err.message);
      safe.platformQuota = null;
    }
    res.json({ success: true, data: safe });
  } catch (err) {
    console.error('[settings] GET /school error:', err);
    res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: 'Failed to fetch school settings' } });
  }
});

/* PUT /api/settings/school — admin only */
/* PUT /school saves several Settings sections (v5.275.0): each field belongs to one,
   and the caller needs Edit on every section the request touches. */
const SCHOOL_FIELD_SECTION = {
  modulePermissions: 'permissions', roleLabels: 'permissions', hiddenSystemRoles: 'permissions',
  moduleConfig: 'modules',
};
async function _schoolSectionsAllowed(req) {
  const fields = SCHOOL_UPDATABLE.filter(k => req.body?.[k] !== undefined);
  const sections = new Set(fields.map(k => SCHOOL_FIELD_SECTION[k] || 'school'));
  for (const sec of sections) {
    // Roles & Permissions is strict: the explicit grant (or admin), never the coarse one.
    const ok = sec === 'permissions'
      ? await _canManagePermissions(req)
      : await hasPermission(req, 'settings', 'update', sec);
    if (!ok) return sec;
  }
  return null;
}
const SECTION_LABEL = { school: 'School', permissions: 'Roles & Permissions', modules: 'Modules' };

router.put('/school', authMiddleware, rbac('settings', 'update'), async (req, res) => { // rbac: coarse floor here, then per-section checks below (_schoolSectionsAllowed)
  try {
    const deniedSection = await _schoolSectionsAllowed(req);
    if (deniedSection) {
      return res.status(403).json({ success: false, error: { code: 'FORBIDDEN', message: `You don't have permission to change the ${SECTION_LABEL[deniedSection] || deniedSection} settings.` } });
    }
    // roleLabels — a display-name override for a BUILT-IN role only (a
    // custom role already has its own real `label` field, no override
    // mechanism needed for those). Only recognized system role keys and
    // non-empty, sane-length strings are accepted; anything else is
    // dropped from the write rather than failing the whole save, same
    // tolerance every other free-shape settings object here gets.
    // staffResponsibilities — a school-customizable list of organizational
    // tags (Settings → Staff Roles & Responsibilities), stored on
    // teacher.extraRoles, NOT a real account role. Found live: several
    // authorization checks (teaching-assignments.js, lessons.js,
    // weekly-snapshots.js) merge extraRoles into the same set as
    // user.role/roles, so a custom responsibility whose value happens to
    // equal a real SYSTEM_ROLES key would silently grant that role's
    // access to anyone merely tagged with it — the exact bug the built-in
    // 'deputy'/'principal' values caused before being renamed (see
    // server/config/staffResponsibilities.js). This is the authoritative
    // guard against a school ever recreating that by hand with a custom
    // entry — client-side (StaffResponsibilitiesPanel) has the same check
    // for immediate feedback, but that alone is trivially bypassed.
    if (req.body.staffResponsibilities !== undefined) {
      const list = req.body.staffResponsibilities;
      if (!Array.isArray(list)) {
        return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'staffResponsibilities must be an array.' } });
      }
      /* Self-heal persisted LEGACY BUILT-INS before the security guard.
         A school that saved "Timetabler" back when its value was the real
         'timetabler' role key could otherwise never save ANY settings
         change: the whole PUT was rejected on sight, with the offending
         record invisible in the UI. Rename only when the label still
         matches that built-in — a hand-typed custom entry with a colliding
         value and a different label stays rejected below, which is the
         guard's actual job. */
      const normalized = list.map(r => {
        if (!r || typeof r.value !== 'string') return r;
        const canonical = LEGACY_RESPONSIBILITY_RENAMES[r.value];
        if (!canonical) return r;
        const builtinLabel = BUILTIN_RESPONSIBILITY_LABELS[canonical];
        if (r.label && builtinLabel && r.label.trim().toLowerCase() !== builtinLabel.toLowerCase()) return r;
        return { ...r, value: canonical };
      });
      const reserved = normalized.filter(r => r && typeof r.value === 'string' && SYSTEM_ROLES.has(r.value));
      if (reserved.length) {
        return res.status(400).json({
          success: false,
          error: {
            code: 'VALIDATION_ERROR',
            message: `"${reserved[0].label ?? reserved[0].value}" can't be used as a responsibility name — "${reserved[0].value}" is reserved for a real system role. Pick a different name.`,
          },
        });
      }
      req.body.staffResponsibilities = normalized;
    }

    if (req.body.roleLabels !== undefined) {
      const raw = req.body.roleLabels;
      const clean = {};
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        for (const [roleKey, label] of Object.entries(raw)) {
          if (!SYSTEM_ROLES.has(roleKey)) continue; // superadmin is never in SYSTEM_ROLES — see role-validation.js
          if (typeof label !== 'string') continue;
          const trimmed = label.trim().slice(0, 60);
          if (trimmed) clean[roleKey] = trimmed;
        }
      }
      req.body.roleLabels = clean;
    }

    const Schools = _model('schools');
    const update  = {};
    SCHOOL_UPDATABLE.forEach(k => {
      if (req.body[k] !== undefined) update[k] = req.body[k];
    });

    /* Public enquiry copy: validate/normalise on write so the stored record
       is bounded and matches what the public form renders (trimmed, heading
       single-line <=120, intro LF <=1200, flag only when true). Legacy raw
       values still resolve defensively via resolvePublicEnquiryConfig. */
    if (update.admissionConfig !== undefined) {
      if (!update.admissionConfig || typeof update.admissionConfig !== 'object' || Array.isArray(update.admissionConfig)) {
        return res.status(400).json({
          success: false,
          error: { code: 'VALIDATION_ERROR', message: 'admissionConfig must be an object.' },
        });
      }
      if (update.admissionConfig.publicEnquiry !== undefined) {
        const rawEnquiry = update.admissionConfig.publicEnquiry;
        if (!rawEnquiry || typeof rawEnquiry !== 'object' || Array.isArray(rawEnquiry)) {
          return res.status(400).json({
            success: false,
            error: { code: 'VALIDATION_ERROR', message: 'admissionConfig.publicEnquiry must be an object.' },
          });
        }
        update.admissionConfig = {
          ...update.admissionConfig,
          publicEnquiry: normalizePublicEnquiryConfig(rawEnquiry),
        };
      }
    }

    /* Branding colours: the same validation platform.js applies on its own
       school-branding endpoint (audit finding 9) — hex6, or cleared when
       blank. Without it a typo'd colour reached the login page verbatim.
       Reviewer reconciliation F8: an explicit null clears; ANY other
       non-string (number, object, bool) is a client error and 400s — it
       used to fall through the typeof check to '' -> null -> 200. */
    for (const k of ['primaryColor', 'accentColor']) {
      if (update[k] === undefined) continue;
      if (update[k] === null) { update[k] = null; continue; }
      if (typeof update[k] !== 'string') {
        return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: `${k} must be a hex color string like #059669` } });
      }
      const color = update[k].trim();
      if (color === '') update[k] = null;
      else if (!/^#[0-9a-fA-F]{6}$/.test(color)) {
        return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: `${k} must be a hex color like #059669` } });
      } else update[k] = color;
    }
    if (!Object.keys(update).length) {
      return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'No updatable fields provided.' } });
    }
    // Paybill payments find their school by this number alone, so no two schools may hold it (v5.334.0).
    if (update.mpesa?.shortCode) {
      const shortCode = String(update.mpesa.shortCode).trim();
      update.mpesa = { ...update.mpesa, shortCode };
      const taken = shortCode && await Schools.findOne({ 'mpesa.shortCode': shortCode, id: { $ne: req.jwtUser.schoolId }, isDemo: { $ne: true } }).select('id').lean();
      if (taken && taken.id !== req.jwtUser.schoolId) {
        return res.status(409).json({ success: false, error: { code: 'PAYBILL_IN_USE', message: 'Another school on Msingi already uses this Paybill number, so its payments could reach the wrong school. Nothing was saved. Check the number, or contact Msingi support.' } });
      }
    }

    // ── Permission-management authorization + self-escalation guard ──
    // Validated BEFORE any write to this request — a rejected permission
    // change must never leave unrelated fields (school name, logo, etc.)
    // from the SAME request partially saved, and must never apply some
    // roles'/users' grants while rejecting others. See _canManagePermissions
    // and _capToActorCeiling's own comments for the full rationale.
    let cappedByRole = null, cappedByUser = null;
    const permAuditBefore = { byRole: {}, byUser: {} };
    if (update.modulePermissions?.byRole || update.modulePermissions?.byUser) {
      if (!(await _canManagePermissions(req))) {
        return res.status(403).json({ success: false, error: { code: 'FORBIDDEN', message: 'You do not have permission to manage Roles & Permissions.' } });
      }

      const isSuper = _isSuperAdmin(req);
      const actorPerms = isSuper ? null : await _actorEffectivePerms(req);
      const overGrants = [];

      if (update.modulePermissions?.byRole) {
        // Only superadmin is exempt from being WRITTEN here — its own
        // role_permissions doc is never touched via this route (matches
        // the original skip), independent of the ceiling check above,
        // which governs every OTHER role a non-superadmin actor edits.
        const SKIP_ROLES = new Set(['superadmin']);
        cappedByRole = {};
        for (const [roleKey, rolePerms] of Object.entries(update.modulePermissions.byRole)) {
          if (SKIP_ROLES.has(roleKey)) continue;
          const derived = _deriveApiPerms(rolePerms);
          if (isSuper) { cappedByRole[roleKey] = derived; continue; }
          const { capped, overGrants: og } = _capToActorCeiling(derived, actorPerms);
          og.forEach(g => overGrants.push({ ...g, target: `role:${roleKey}` }));
          cappedByRole[roleKey] = capped;
        }
      }

      if (update.modulePermissions?.byUser) {
        const userIds = Object.keys(update.modulePermissions.byUser);
        const realUsers = userIds.length
          ? await tenantModel('users', tenantContext(req)).find({ schoolId: req.jwtUser.schoolId, id: { $in: userIds }, isActive: { $ne: false } }).select('id').lean()
          : [];
        const realUserIds = new Set(realUsers.map(u => u.id));
        let unknownUserIds = userIds.filter(id => !realUserIds.has(id));

        // Dual ID forms — a handful of legacy accounts were created with no
        // `id` (UUID) field at all, only Mongo's own _id (found 2026-09-29:
        // 2 real, active users at a live school, each with an existing
        // Per-User permission override keyed by that _id string, since it
        // was the only identifier available when the override was first
        // saved). Without this fallback, the `id`-only check above can
        // never validate that key — silently blocking EVERY future
        // permission save for the WHOLE school, not just that one row,
        // with a cryptic raw ObjectId in the error and no way for an admin
        // to self-serve a fix.
        if (unknownUserIds.length) {
          const oidCandidates = unknownUserIds.filter(id => /^[a-f\d]{24}$/i.test(id));
          if (oidCandidates.length) {
            const byOid = await tenantModel('users', tenantContext(req))
              .find({ schoolId: req.jwtUser.schoolId, _id: { $in: oidCandidates.map(id => new mongoose.Types.ObjectId(id)) }, isActive: { $ne: false } })
              .select('_id').lean();
            const foundOids = new Set(byOid.map(u => String(u._id)));
            unknownUserIds = unknownUserIds.filter(id => !foundOids.has(id));
          }
        }

        if (unknownUserIds.length) {
          return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: `Not a real, active user in this school: ${unknownUserIds.join(', ')}` } });
        }
        cappedByUser = {};
        for (const [userId, userPerms] of Object.entries(update.modulePermissions.byUser)) {
          const derived = _deriveUserOverridePerms(userPerms);
          if (!Object.keys(derived).length) continue; // nothing explicitly touched for this user
          if (isSuper) { cappedByUser[userId] = derived; continue; }
          const { capped, overGrants: og } = _capToActorCeiling(derived, actorPerms);
          og.forEach(g => overGrants.push({ ...g, target: `user:${userId}` }));
          cappedByUser[userId] = capped;
        }
      }

      if (overGrants.length) {
        return res.status(422).json({
          success: false,
          error: {
            code: 'VALIDATION_ERROR',
            message: `You can't grant a permission you don't hold yourself: ${overGrants.map(g => `${g.target} → ${g.key}:${g.action}`).join(', ')}`,
          },
        });
      }

      // Before-state snapshot for the audit diff — exactly the roles/
      // users this request touches, fetched before any write happens.
      const touchedRoleKeys = cappedByRole ? Object.keys(cappedByRole) : [];
      const touchedUserIds  = cappedByUser ? Object.keys(cappedByUser) : [];
      const [beforeRoleDocs, beforeUserDocs] = await Promise.all([
        touchedRoleKeys.length ? tenantModel('role_permissions', tenantContext(req)).find({ schoolId: req.jwtUser.schoolId, roleKey: { $in: touchedRoleKeys } }).lean() : [],
        touchedUserIds.length  ? tenantModel('role_permissions', tenantContext(req)).find({ schoolId: req.jwtUser.schoolId, userId:  { $in: touchedUserIds } }).lean()  : [],
      ]);
      beforeRoleDocs.forEach(d => { permAuditBefore.byRole[d.roleKey] = d.permissions ?? {}; });
      beforeUserDocs.forEach(d => { permAuditBefore.byUser[d.userId] = d.permissions ?? {}; });
    }

    update.updatedAt = new Date().toISOString();
    const result = await Schools.updateOne({ id: req.jwtUser.schoolId }, { $set: update });
    if (result.matchedCount === 0) {
      return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'School not found' } });
    }
    if (update.moduleConfig !== undefined) {
      invalidateModuleConfigCache(req.jwtUser.schoolId);
    }
    // moduleConfig gates modules (e.g. Admissions) whose enabled state is
    // part of the public profile's enquiryEnabled flag, so it must drop the
    // public payload cache alongside the module-config cache above.
    if (update.moduleConfig !== undefined
        || PUBLIC_SCHOOL_CACHE_FIELDS.some((k) => update[k] !== undefined)) {
      publicSchoolCache.clear();
    }

    // Sync role_permissions — using the pre-validated, ceiling-capped
    // values computed above, never the raw request body.
    if (cappedByRole) {
      const syncOps = [];
      for (const [roleKey, derived] of Object.entries(cappedByRole)) {
        // Use per-field $set so modules not in MODS (e.g. library, hostel, transport added
        // via migration) are preserved rather than overwritten with empty arrays.
        const permFields = Object.fromEntries(
          Object.entries(derived).map(([mod, actions]) => [`permissions.${mod}`, actions])
        );
        syncOps.push(tenantModel('role_permissions', tenantContext(req)).updateOne(
          { schoolId: req.jwtUser.schoolId, roleKey },
          { $set: { ...permFields, updatedAt: new Date().toISOString() } },
          { upsert: true }
        ));
      }
      if (syncOps.length) {
        await Promise.all(syncOps);
        invalidatePermCache(req.jwtUser.schoolId);
      }
    }

    // Sync per-user permission overrides — written to role_permissions with
    // userId instead of roleKey. rbac.js merges these on top of the
    // person's role permissions at read time (_mergeUserOverrides).
    // Uses _deriveUserOverridePerms, NOT _deriveApiPerms — see that
    // function's own comment. This must stay a sparse delta: only the
    // exact mod__sub keys this admin actually touched get written, never
    // a manufactured empty array for every module they didn't touch.
    if (cappedByUser) {
      const userOps = [];
      for (const [userId, derived] of Object.entries(cappedByUser)) {
        const permFields = Object.fromEntries(
          Object.entries(derived).map(([key, actions]) => [`permissions.${key}`, actions])
        );
        userOps.push(tenantModel('role_permissions', tenantContext(req)).updateOne(
          { schoolId: req.jwtUser.schoolId, userId },
          { $set: { ...permFields, updatedAt: new Date().toISOString() } },
          { upsert: true }
        ));
      }
      if (userOps.length) {
        await Promise.all(userOps);
        invalidatePermCache(req.jwtUser.schoolId);
      }
    }

    const fresh = await Schools.findOne({ id: req.jwtUser.schoolId }).lean();
    const { _id, __v, smtpPassEnc, bannerBase64, ...safe } = fresh;

    const changedFields = Object.keys(update).filter(k => k !== 'updatedAt');
    const touchesPermissions = update.modulePermissions !== undefined;
    const touchesModuleConfig = update.moduleConfig !== undefined;
    AuditService.log({
      action: 'settings.school_updated', actor: req.jwtUser, schoolId: req.jwtUser.schoolId,
      target: { type: 'school', id: req.jwtUser.schoolId, label: fresh.name },
      details: { changedFields, touchesPermissions, touchesModuleConfig },
      ...((touchesPermissions || touchesModuleConfig) ? { severity: 'warn' } : {}), req,
    });

    // Dedicated, detailed permission-change audit entry — real before/
    // after values per role/user touched, not just a boolean flag. Only
    // fires when a permission write actually happened (cappedByRole/User
    // stay null when the request didn't touch modulePermissions at all).
    if (cappedByRole || cappedByUser) {
      AuditService.log({
        action: 'settings.permissions_changed', actor: req.jwtUser, schoolId: req.jwtUser.schoolId,
        target: { type: 'permissions', id: req.jwtUser.schoolId, label: fresh.name },
        details: {
          byRole: Object.fromEntries(Object.entries(cappedByRole ?? {}).map(([k, v]) => [k, { before: permAuditBefore.byRole[k] ?? {}, after: v }])),
          byUser: Object.fromEntries(Object.entries(cappedByUser ?? {}).map(([k, v]) => [k, { before: permAuditBefore.byUser[k] ?? {}, after: v }])),
        },
        severity: 'warn', req,
      });
    }

    res.json({ success: true, data: safe });
  } catch (err) {
    console.error('[settings] PUT /school error:', err);
    res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: 'Failed to update school settings' } });
  }
});

/* ── Shared image-upload helper ─────────────────────────────── */
function _validateBase64Image(b64, maxKB) {
  if (!/^data:image\/(jpeg|jpg|png|webp|gif|svg\+xml);base64,/.test(b64)) {
    return 'Invalid image. Use JPEG, PNG, WebP, GIF, or SVG.';
  }
  const data = b64.split(',')[1] || '';
  const sizeBytes = Math.ceil(data.length * 0.75);
  if (sizeBytes > maxKB * 1024) {
    return `Image too large. Maximum size is ${maxKB} KB.`;
  }
  return null;
}

/* PUT /api/settings/school/logo — upload school logo (admin only) */
router.put('/school/logo', authMiddleware, rbac('settings', 'update', 'school'), async (req, res) => {
  try {
    const { logoBase64 } = req.body;
    if (!logoBase64) return res.status(400).json({ error: 'logoBase64 is required.' });
    const err = _validateBase64Image(logoBase64, 500);
    if (err) return res.status(400).json({ error: err });

    const Schools = _model('schools');
    const logoUrl = `/api/public/school-asset/logo?slug=${req.jwtUser.schoolId}`;
    await Schools.updateOne(
      { id: req.jwtUser.schoolId },
      { $set: { logoBase64, logoUrl, updatedAt: new Date().toISOString() } }
    );
    emailUtil.invalidateLogoCache(req.jwtUser.schoolId);
    schoolAssetCache.invalidate(req.jwtUser.schoolId, 'logo');
    publicSchoolCache.clear();
    AuditService.log({
      action: 'settings.school_updated', actor: req.jwtUser, schoolId: req.jwtUser.schoolId,
      target: { type: 'school', id: req.jwtUser.schoolId },
      details: { field: 'logo', op: 'uploaded' }, req,
    });
    res.json({ success: true, logoUrl });
  } catch (err) {
    console.error('[settings] PUT /school/logo:', err);
    res.status(500).json({ error: 'Failed to upload logo.' });
  }
});

/* DELETE /api/settings/school/logo — clear school logo (admin only) */
router.delete('/school/logo', authMiddleware, rbac('settings', 'update', 'school'), async (req, res) => {
  try {
    const Schools = _model('schools');
    await Schools.updateOne(
      { id: req.jwtUser.schoolId },
      { $unset: { logoBase64: '', logoUrl: '' }, $set: { updatedAt: new Date().toISOString() } }
    );
    emailUtil.invalidateLogoCache(req.jwtUser.schoolId);
    schoolAssetCache.invalidate(req.jwtUser.schoolId, 'logo');
    publicSchoolCache.clear();
    AuditService.log({
      action: 'settings.school_updated', actor: req.jwtUser, schoolId: req.jwtUser.schoolId,
      target: { type: 'school', id: req.jwtUser.schoolId },
      details: { field: 'logo', op: 'removed' }, req,
    });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to remove logo.' });
  }
});

/* PUT /api/settings/school/favicon — upload school favicon (admin only) */
router.put('/school/favicon', authMiddleware, rbac('settings', 'update', 'school'), async (req, res) => {
  try {
    const { faviconBase64 } = req.body;
    if (!faviconBase64) return res.status(400).json({ error: 'faviconBase64 is required.' });
    const err = _validateBase64Image(faviconBase64, 150);
    if (err) return res.status(400).json({ error: err });

    const Schools = _model('schools');
    const faviconUrl = `/api/public/school-asset/favicon?slug=${req.jwtUser.schoolId}`;
    await Schools.updateOne(
      { id: req.jwtUser.schoolId },
      { $set: { faviconBase64, faviconUrl, updatedAt: new Date().toISOString() } }
    );
    schoolAssetCache.invalidate(req.jwtUser.schoolId, 'favicon');
    publicSchoolCache.clear();
    AuditService.log({
      action: 'settings.school_updated', actor: req.jwtUser, schoolId: req.jwtUser.schoolId,
      target: { type: 'school', id: req.jwtUser.schoolId },
      details: { field: 'favicon', op: 'uploaded' }, req,
    });
    res.json({ success: true, faviconUrl });
  } catch (err) {
    console.error('[settings] PUT /school/favicon:', err);
    res.status(500).json({ error: 'Failed to upload favicon.' });
  }
});

/* DELETE /api/settings/school/favicon — clear school favicon (admin only) */
router.delete('/school/favicon', authMiddleware, rbac('settings', 'update', 'school'), async (req, res) => {
  try {
    const Schools = _model('schools');
    await Schools.updateOne(
      { id: req.jwtUser.schoolId },
      { $unset: { faviconBase64: '', faviconUrl: '' }, $set: { updatedAt: new Date().toISOString() } }
    );
    schoolAssetCache.invalidate(req.jwtUser.schoolId, 'favicon');
    publicSchoolCache.clear();
    AuditService.log({
      action: 'settings.school_updated', actor: req.jwtUser, schoolId: req.jwtUser.schoolId,
      target: { type: 'school', id: req.jwtUser.schoolId },
      details: { field: 'favicon', op: 'removed' }, req,
    });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to remove favicon.' });
  }
});

/* PUT /api/settings/school/login-bg — upload login page background image (admin only) */
router.put('/school/login-bg', authMiddleware, rbac('settings', 'update', 'school'), async (req, res) => {
  try {
    const { loginBgBase64 } = req.body;
    if (!loginBgBase64) return res.status(400).json({ error: 'loginBgBase64 is required.' });
    const err = _validateBase64Image(loginBgBase64, 2048);
    if (err) return res.status(400).json({ error: err });

    const Schools   = _model('schools');
    const loginBgUrl = `/api/public/school-asset/login-bg?slug=${req.jwtUser.schoolId}`;
    await Schools.updateOne(
      { id: req.jwtUser.schoolId },
      { $set: { loginBgBase64, loginBgUrl, updatedAt: new Date().toISOString() } }
    );
    schoolAssetCache.invalidate(req.jwtUser.schoolId, 'login-bg');
    AuditService.log({
      action: 'settings.school_updated', actor: req.jwtUser, schoolId: req.jwtUser.schoolId,
      target: { type: 'school', id: req.jwtUser.schoolId },
      details: { field: 'loginBg', op: 'uploaded' }, req,
    });
    res.json({ success: true, loginBgUrl });
  } catch (err) {
    console.error('[settings] PUT /school/login-bg:', err);
    res.status(500).json({ error: 'Failed to upload login background.' });
  }
});

/* DELETE /api/settings/school/login-bg — clear login background (admin only) */
router.delete('/school/login-bg', authMiddleware, rbac('settings', 'update', 'school'), async (req, res) => {
  try {
    const Schools = _model('schools');
    await Schools.updateOne(
      { id: req.jwtUser.schoolId },
      { $unset: { loginBgBase64: '', loginBgUrl: '' }, $set: { updatedAt: new Date().toISOString() } }
    );
    schoolAssetCache.invalidate(req.jwtUser.schoolId, 'login-bg');
    AuditService.log({
      action: 'settings.school_updated', actor: req.jwtUser, schoolId: req.jwtUser.schoolId,
      target: { type: 'school', id: req.jwtUser.schoolId },
      details: { field: 'loginBg', op: 'removed' }, req,
    });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to remove login background.' });
  }
});

/* PUT /api/settings/school/banner — upload public school page banner image (admin only) */
router.put('/school/banner', authMiddleware, rbac('settings', 'update', 'school'), async (req, res) => {
  try {
    const { bannerBase64 } = req.body || {};
    if (!bannerBase64) return res.status(400).json({ error: 'bannerBase64 is required.' });
    const err = _validateBase64Image(bannerBase64, 2048);
    if (err) return res.status(400).json({ error: err });

    const Schools = _model('schools');
    const bannerUrl = `/api/public/school-asset/banner?slug=${req.jwtUser.schoolId}`;
    await Schools.updateOne(
      { id: req.jwtUser.schoolId },
      { $set: { bannerBase64, bannerUrl, updatedAt: new Date().toISOString() } }
    );
    schoolAssetCache.invalidate(req.jwtUser.schoolId, 'banner');
    publicSchoolCache.clear();
    AuditService.log({
      action: 'settings.school_updated', actor: req.jwtUser, schoolId: req.jwtUser.schoolId,
      target: { type: 'school', id: req.jwtUser.schoolId },
      details: { field: 'banner', op: 'uploaded' }, req,
    });
    res.json({ success: true, bannerUrl });
  } catch (err) {
    console.error('[settings] PUT /school/banner:', err);
    res.status(500).json({ error: 'Failed to upload banner image.' });
  }
});

/* DELETE /api/settings/school/banner — clear public school page banner image (admin only) */
router.delete('/school/banner', authMiddleware, rbac('settings', 'update', 'school'), async (req, res) => {
  try {
    const Schools = _model('schools');
    await Schools.updateOne(
      { id: req.jwtUser.schoolId },
      { $unset: { bannerBase64: '', bannerUrl: '' }, $set: { updatedAt: new Date().toISOString() } }
    );
    schoolAssetCache.invalidate(req.jwtUser.schoolId, 'banner');
    publicSchoolCache.clear();
    AuditService.log({
      action: 'settings.school_updated', actor: req.jwtUser, schoolId: req.jwtUser.schoolId,
      target: { type: 'school', id: req.jwtUser.schoolId },
      details: { field: 'banner', op: 'removed' }, req,
    });
    res.json({ success: true });
  } catch (err) {
    console.error('[settings] DELETE /school/banner:', err);
    res.status(500).json({ error: 'Failed to remove banner image.' });
  }
});

/* ══════════════════════════════════════════════════════════════
   USER MANAGEMENT
   ══════════════════════════════════════════════════════════════ */

/* GET /api/settings/users — list users in this school (admin only)
   ?status=removed returns ONLY deactivated accounts instead of active
   ones — a soft-deleted user (DELETE /users/:id) never disappears from
   the database, but was previously invisible from EVERY list view, which
   is exactly what made a stuck email address look like it had vanished
   without a trace. Default (no param) keeps the original active-only
   behavior so nothing else that depends on this route changes.

   OPTIONAL server-side filtering + pagination (page, limit, role, q).
   These are opt-in: a caller that passes none of them keeps receiving the
   full, unpaginated list exactly as before, so the route's other consumers
   (HR's staff picker, Inventory's requisitions) are untouched. When they
   ARE used the response gains a `pagination` block and a `stats` block
   (active/removed totals and a per-role breakdown) — the numbers behind
   the KPI row in Settings → Users. */
router.get('/users', authMiddleware, rbac('settings', 'read'), // also read by HR and Inventory to pick approvers — the coarse grant on purpose (v5.275.0); changes to users need the Users section
  async (req, res) => {
  try {
    const wantRemoved = req.query.status === 'removed';
    const Users = tenantModel('users', tenantContext(req));

    const filter = {
      schoolId: req.jwtUser.schoolId,
      isActive: wantRemoved ? false : { $ne: false },
    };

    // Free-text search over name + email. The term is regex-escaped (see
    // utils/escape-regex.js) so an unbalanced "[" can't crash the query and
    // a pattern can't make the database walk far more than intended.
    const term = strParam(req.query.q)?.trim();
    if (term) {
      const rx = new RegExp(escapeRegex(term), 'i');
      filter.$or = [{ name: rx }, { email: rx }];
    }
    const role = strParam(req.query.role);
    if (role) filter.role = role;

    const wantsPaged = req.query.page !== undefined
      || req.query.limit !== undefined
      || req.query.q    !== undefined
      || req.query.role !== undefined;

    const projection = USER_SECRET_PROJECTION;

    // Normalize: ensure every user document has a string `id` field so
    // the frontend can reliably use it for PUT/DELETE without falling back
    // to the ObjectId _id (which the server routes also need to handle).
    const _safe = rows => rows.map(u => ({ ...u, id: u.id || u._id?.toString() }));

    if (!wantsPaged) {
      const users = await Users.find(filter, projection).sort({ name: 1 }).lean();
      return res.json({ success: true, data: _safe(users) });
    }

    const { page, limit } = parsePagination(req.query);
    const skip  = (page - 1) * limit;

    const [users, total, roleAgg, removedTotal] = await Promise.all([
      Users.find(filter, projection).sort({ name: 1 }).skip(skip).limit(limit).lean(),
      Users.countDocuments(filter),
      // Role breakdown is always computed over ACTIVE accounts, never over
      // the current filter — the KPI row describes the school, while the
      // table describes the current filter. Removed accounts get their own
      // counter instead.
      Users.aggregate([
        { $match: { schoolId: req.jwtUser.schoolId, isActive: { $ne: false } } },
        { $group: { _id: '$role', count: { $sum: 1 } } },
      ]),
      Users.countDocuments({ schoolId: req.jwtUser.schoolId, isActive: false }),
    ]);

    const byRole = {};
    for (const row of roleAgg) {
      const key = typeof row._id === 'string' && row._id ? row._id : 'unknown';
      byRole[key] = row.count;
    }

    return res.json({
      success: true,
      data: _safe(users),
      pagination: { page, limit, total, pages: Math.ceil(total / limit) || 1 },
      stats: {
        activeTotal: Object.values(byRole).reduce((a, b) => a + b, 0),
        removedTotal: removedTotal,
        byRole,
      },
    });
  } catch (err) {
    console.error('[settings] GET /users error:', err);
    res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: 'Failed to fetch users' } });
  }
});

/* POST /api/settings/users/invite — invite a user to this school (admin only) */
router.post('/users/invite', authMiddleware, rbac('settings', 'create', 'users'), async (req, res) => {
  try {
    const { name, email: userEmail, role = 'teacher', staffId } = req.body;
    if (!userEmail) return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Email is required.' } });

    const roleCheck = await validateAssignableRole(req, role, tenantModel, tenantContext, _isSuperAdmin);
    if (!roleCheck.ok) {
      return res.status(roleCheck.status).json({ success: false, error: { code: roleCheck.status === 403 ? 'FORBIDDEN' : 'VALIDATION_ERROR', message: roleCheck.message } });
    }

    const Users = tenantModel('users', tenantContext(req));
    const existing = await Users.findOne({ schoolId: req.jwtUser.schoolId, email: userEmail.toLowerCase().trim() }).lean();
    if (existing) {
      // A soft-deleted (isActive:false) account still owns this email
      // forever — it was previously reported as a flat "already exists"
      // with no way to tell it apart from a genuinely active duplicate,
      // and the account itself is invisible in the default GET /users
      // list, so an admin had no way to find or resolve it. Name the real
      // cause and point at the fix (reactivate) instead of a dead end.
      if (existing.isActive === false) {
        return res.status(409).json({
          success: false,
          error: {
            code: 'INACTIVE_ACCOUNT_EXISTS',
            message: `A removed account for ${existing.email} still exists (removed ${existing.updatedAt?.slice(0, 10) || 'previously'}). Reactivate it from Settings → Users → Removed instead of inviting again.`,
            userId: existing.id || existing._id?.toString(),
          },
        });
      }
      return res.status(409).json({ success: false, error: { code: 'CONFLICT', message: 'A user with this email already exists in this school.' } });
    }

    // Block if this email belongs to a teacher profile — but only when NOT coming
    // from the HR "Create Login Account" flow (which passes staffId to signal it's
    // an intentional account creation for a known staff member).
    if (!staffId) {
      const existingTeacher = await tenantModel('teachers', tenantContext(req)).findOne({ schoolId: req.jwtUser.schoolId, email: userEmail.toLowerCase().trim() }).lean();
      if (existingTeacher) {
        const tName = [existingTeacher.firstName, existingTeacher.lastName].filter(Boolean).join(' ');
        return res.status(409).json({
          success: false,
          error: {
            code: 'CONFLICT',
            message: `${tName} already has a teacher profile with this email. To grant login access go to HR → select the staff member → Create Login Account.`,
          },
        });
      }
    }

    const tempPassword = _genTempPassword();
    const hash = await bcrypt.hash(tempPassword, 12);
    const now  = new Date().toISOString();
    const newUser = {
      id:            _uid(),
      schoolId:      req.jwtUser.schoolId,
      name:          (name || userEmail.split('@')[0]).trim(),
      email:         userEmail.toLowerCase().trim(),
      role,
      roles:         [role],
      password:          hash,   // canonical field — must match auth.js
      passwordChangedAt: now,    // 90-day clock starts from account creation
      isActive:          true,
      createdAt:         now,
      updatedAt:         now,
    };

    const createdUser = await Users.create(newUser);

    // "Create Login Account" flow (HR passes staffId for an existing staff
    // member) — link the new login back to the staff record it's for.
    // Nothing else ever sets teachers.userId after the teacher was first
    // created (that original bind only fires if a matching-email user
    // already existed at THAT moment — see teachers.js POST's "required
    // for timetable slot resolution" comment); without this, a teacher
    // who gets a login through this flow keeps userId: null forever, and
    // every lookup that depends on it (GET /timetable/my chief among
    // them) falls back to weaker, more fragile matching for them
    // indefinitely instead of just working.
    if (staffId) {
      try {
        await tenantModel('teachers', tenantContext(req)).updateOne(
          { schoolId: req.jwtUser.schoolId, id: staffId },
          { $set: { userId: createdUser.id } }
        );
        // Any teaching_assignments created before this login existed were
        // keyed by teacher.id, the only identifier available at that time
        // (see teaching-assignments.js's canonicalTeacherId comment) — every
        // scope check (Attendance/Markbook/Lessons) matches teacherId
        // against the login's OWN id from here on, so those rows stay
        // invisible to this teacher forever unless re-keyed now. Confirmed
        // live: exactly this gap, 181 rows across 4 schools, traced to this
        // flow (and timetable.js's own lazy self-heal) never doing this.
        await tenantModel('teaching_assignments', tenantContext(req)).updateMany(
          { schoolId: req.jwtUser.schoolId, teacherId: staffId },
          { $set: { teacherId: createdUser.id } }
        );
      } catch (linkErr) {
        console.warn('[settings] teacher userId backlink (non-fatal):', linkErr.message);
      }
    }

    // C8/MR-001 Phase 0 (ADR-0003, Shadow) — non-blocking, self-healing.
    try {
      await provisionIdentityForUser(createdUser);
    } catch (err) {
      console.error('[settings] identity provisioning failed (will self-heal at next restart):', err.message);
    }

    // Send welcome email (non-fatal)
    try {
      const Schools = _model('schools');
      const school  = await Schools.findOne({ id: req.jwtUser.schoolId }).lean();
      await emailUtil.sendWelcomeCredentials({
        email:       userEmail,
        name:        newUser.name,
        schoolName:  school?.name  || 'Your School',
        schoolEmail: school?.systemEmail || school?.email || '',
        schoolId:    req.jwtUser.schoolId,
        tempPassword,
        role,
        slug:        school?.slug,
      });
    } catch (emailErr) {
      console.warn('[settings] invite email failed (non-fatal):', emailErr.message);
    }

    AuditService.log({
      action: 'user.created', actor: req.jwtUser, schoolId: req.jwtUser.schoolId,
      target: { type: 'user', id: newUser.id, label: newUser.email },
      details: { role, via: 'invite' }, req,
    });

    const safe = safeUser(newUser);
    res.status(201).json({ success: true, data: { user: safe, tempPassword } });
  } catch (err) {
    console.error('[settings] POST /users/invite error:', err);
    res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: 'Failed to invite user' } });
  }
});

/* POST /api/settings/users/bulk-invite — create login accounts for multiple staff (admin only) */
router.post('/users/bulk-invite', authMiddleware, rbac('settings', 'create', 'users'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const { staff } = req.body;
    if (!Array.isArray(staff) || staff.length === 0) {
      return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'staff array is required.' } });
    }
    if (staff.length > 100) {
      return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Maximum 100 staff per batch.' } });
    }

    const Users   = tenantModel('users', tenantContext(req));
    const Schools = _model('schools');
    const school  = await Schools.findOne({ id: schoolId }).lean();
    const now     = new Date().toISOString();

    let created = 0, skipped = 0;
    const errors = [];

    await Promise.all(staff.map(async s => {
      const email = (s.email ?? '').toLowerCase().trim();
      if (!email) { skipped++; return; }
      try {
        const existing = await Users.findOne({ schoolId, email }).lean();
        if (existing) { skipped++; return; }

        const role = s.role || 'teacher';
        // Same shared validator every role-assigning route uses — see
        // utils/role-validation.js's doc comment for why this was missing here.
        const roleCheck = await validateAssignableRole(req, role, tenantModel, tenantContext, _isSuperAdmin);
        if (!roleCheck.ok) { errors.push({ email: s.email, message: roleCheck.message }); return; }

        const tempPassword = _genTempPassword();
        const hash = await bcrypt.hash(tempPassword, 10);
        const name = (s.name || email.split('@')[0]).trim();

        const createdUser = await Users.create({
          id: _uid(), schoolId,
          name, email, role, roles: [role],
          password: hash, passwordChangedAt: now,
          isActive: true, mustChangePassword: true,
          createdAt: now, updatedAt: now, createdBy: userId,
        });

        // Same teacher.userId FK gap as /users/invite's staffId-linked
        // path (see that route's comment) — bulk-invite doesn't carry a
        // staffId per row, so match by email instead, and only touch a
        // teacher record that isn't already linked to something else.
        try {
          await tenantModel('teachers', tenantContext(req)).updateOne(
            { schoolId, email, userId: { $in: [null, undefined] } },
            { $set: { userId: createdUser.id } }
          );
        } catch { /* non-fatal */ }

        // C8/MR-001 Phase 0 (ADR-0003, Shadow) — non-blocking, self-healing.
        try {
          await provisionIdentityForUser(createdUser);
        } catch (err) {
          console.error('[settings] bulk-invite identity provisioning failed (will self-heal at next restart):', err.message);
        }

        // Send welcome email (non-fatal)
        try {
          await emailUtil.sendWelcomeCredentials({
            email, name,
            schoolName:  school?.name  || 'Your School',
            schoolEmail: school?.systemEmail || school?.email || '',
            schoolId,
            tempPassword, role,
            slug: school?.slug,
          });
        } catch { /* non-fatal */ }

        created++;
      } catch (e) {
        errors.push({ email: s.email, message: e.message });
      }
    }));

    console.log(`[settings] Bulk invite: ${created} created, ${skipped} skipped, ${errors.length} errors — by ${userId}`);
    AuditService.log({
      action: 'user.bulk_created', actor: req.jwtUser, schoolId,
      target: { type: 'user', id: null },
      details: { created, skipped, errorCount: errors.length }, req,
    });
    res.status(201).json({ success: true, data: { created, skipped, errors } });
  } catch (err) {
    console.error('[settings] POST /users/bulk-invite error:', err);
    res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: 'Failed to bulk invite staff.' } });
  }
});

/* PUT /api/settings/users/:id — update user role (admin only) */
router.put('/users/:id', authMiddleware, rbac('settings', 'update', 'users'), async (req, res) => {
  try {
    const { role, name, sectionAssigned, guardianOf } = req.body;
    const update = { updatedAt: new Date().toISOString() };
    if (name)  update.name = name.trim();
    if (role) {
      // Previously a locally-defined BUILTIN_UPDATE_ROLES list that had
      // silently drifted from POST /users/invite's own list (this one was
      // missing 'principal', invite's was missing 'guardian' — neither had
      // both). Now the same shared validator every role-assigning route
      // uses, closing that drift for good.
      const roleCheck = await validateAssignableRole(req, role, tenantModel, tenantContext, _isSuperAdmin);
      if (!roleCheck.ok) {
        return res.status(roleCheck.status).json({ success: false, error: { code: roleCheck.status === 403 ? 'FORBIDDEN' : 'VALIDATION_ERROR', message: roleCheck.message } });
      }
      update.role  = role;
      update.roles = [role];
    }
    // Section head: which section they oversee — validate against school's sections collection
    if (sectionAssigned !== undefined) {
      if (sectionAssigned === null || sectionAssigned === '') {
        update.sectionAssigned = null;
      } else if (typeof sectionAssigned === 'string' && sectionAssigned.length <= 50) {
        const Sections = tenantModel('sections', tenantContext(req));
        const exists = await Sections.findOne(
          { schoolId: req.jwtUser.schoolId, key: sectionAssigned },
          { _id: 1 }
        ).lean();
        update.sectionAssigned = exists ? sectionAssigned : null;
      } else {
        update.sectionAssigned = null;
      }
    }
    // Parent/guardian: link to student IDs they are responsible for
    if (Array.isArray(guardianOf)) {
      update.guardianOf = guardianOf.filter(id => typeof id === 'string');
    }

    const Users  = tenantModel('users', tenantContext(req));
    const isOidPut = /^[0-9a-f]{24}$/i.test(req.params.id);
    const putFilter = isOidPut
      ? { schoolId: req.jwtUser.schoolId, $or: [{ id: req.params.id }, { _id: req.params.id }] }
      : { id: req.params.id, schoolId: req.jwtUser.schoolId };

    // Fetch the pre-update role when it's changing — needed for both the
    // teacher-staffType cascade below (unchanged) and the audit trail.
    const priorUser = role
      ? await Users.findOne(putFilter, { id: 1, email: 1, role: 1 }).lean()
      : null;

    const result = await Users.updateOne(putFilter, { $set: update });
    if (result.matchedCount === 0) {
      return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'User not found' } });
    }

    // Role changed — cascade to linked teacher record + revoke tokens immediately
    if (role) {
      try {
        if (priorUser) {
          const Teachers = tenantModel('teachers', tenantContext(req));
          const linked = { schoolId: req.jwtUser.schoolId, $or: [{ userId: priorUser.id }, { email: priorUser.email }] };
          const staffBefore = await Teachers.findOne(linked).lean();
          await Teachers.updateOne(linked, { $set: { staffType: role, updatedAt: new Date().toISOString() } });
          await noteStaffChange(tenantContext(req), staffBefore, { staffType: role }, { by: req.jwtUser.userId, source: 'login_role' });
        }
      } catch (cascErr) {
        console.warn('[settings] teacher staffType cascade (non-fatal):', cascErr.message);
      }
      // Revoke against the CANONICAL app id, never the raw route param.
      // putFilter above accepts either `id` or a Mongo `_id`, but
      // revokeUserTokens() increments `{ id: userId }` and keys its cache by
      // that same value — passing an _id would match no document and leave
      // the old token valid (with its old role claim) for its full 7-day
      // life. priorUser is the pre-update fetch, so it carries the real id.
      const revokeId = priorUser?.id ?? req.params.id;
      revokeUserTokens(revokeId).catch(err =>
        console.warn('[settings] token revocation (non-fatal):', err.message)
      );
      // Scope (scopeMiddleware.js — which records within a permitted module
      // this person can see, e.g. their assigned classIds) is a SEPARATE
      // 5-minute cache from the token itself, keyed by userId::schoolId.
      // Revoking the token forces a fresh JWT with the new role on their
      // next request, but if they were already 'assigned'/'section'-level
      // scoped before AND after this change (moving between two different
      // scoped roles, not to/from an unrestricted one), a stale scope
      // entry from before the change could still serve for up to 5 more
      // minutes despite the token already being correct. Drop it under
      // every identifier form this person might be cached under, same
      // defensive reasoning as invalidateScopeCacheForRole's own comment.
      invalidateScopeCache(revokeId, req.jwtUser.schoolId);
      if (priorUser?._id) invalidateScopeCache(String(priorUser._id), req.jwtUser.schoolId);
      if (priorUser && priorUser.role !== role) {
        AuditService.log({
          action: 'user.role_changed', actor: req.jwtUser, schoolId: req.jwtUser.schoolId,
          target: { type: 'user', id: priorUser.id, label: priorUser.email },
          details: { oldRole: priorUser.role, newRole: role, via: 'settings' }, req,
        });
      }
    }

    const updated = await Users.findOne(putFilter, USER_SECRET_PROJECTION).lean();
    res.json({ success: true, data: updated });
  } catch (err) {
    console.error('[settings] PUT /users/:id error:', err);
    res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: 'Failed to update user' } });
  }
});

/* DELETE /api/settings/users/:id — remove user (admin only) */
router.delete('/users/:id', authMiddleware, rbac('settings', 'delete', 'users'), async (req, res) => {
  try {
    // Prevent self-deletion
    if (req.params.id === req.jwtUser.userId) {
      return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'You cannot remove your own account.' } });
    }
    const Users  = tenantModel('users', tenantContext(req));
    // Support both custom id field and MongoDB _id so accounts created
    // outside the normal invite flow (seed scripts, direct DB writes) can
    // still be removed through the UI.
    const isOidDel = /^[0-9a-f]{24}$/i.test(req.params.id);
    const delFilter = isOidDel
      ? { schoolId: req.jwtUser.schoolId, $or: [{ id: req.params.id }, { _id: req.params.id }] }
      : { id: req.params.id, schoolId: req.jwtUser.schoolId };

    // Fetch user before deactivating so we can cascade to linked teacher record
    const targetUser = await Users.findOne(delFilter, { id: 1, email: 1 }).lean();
    if (!targetUser) {
      return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'User not found' } });
    }

    // Soft-delete: mark isActive = false
    await Users.updateOne(
      delFilter,
      { $set: { isActive: false, updatedAt: new Date().toISOString() } }
    );

    // Cascade: deactivate linked teacher record so they stop appearing in timetable/assignments
    try {
      await tenantModel('teachers', tenantContext(req)).updateOne(
        { schoolId: req.jwtUser.schoolId, $or: [{ userId: targetUser.id }, { email: targetUser.email }] },
        { $set: { status: 'inactive', updatedAt: new Date().toISOString() } }
      );
    } catch (cascErr) {
      console.warn('[settings] teacher deactivation cascade (non-fatal):', cascErr.message);
    }

    // Revoke all outstanding tokens so session ends immediately.
    // targetUser.id is the canonical app id — the route accepts either that
    // or a Mongo `_id` (delFilter above), but revokeUserTokens() increments
    // `{ id: userId }` and caches under that key, so an _id would silently
    // match nothing and leave the removed user's session alive.
    revokeUserTokens(targetUser.id).catch(err =>
      console.warn('[settings] token revocation on delete (non-fatal):', err.message)
    );

    AuditService.log({
      action: 'user.deactivated', actor: req.jwtUser, schoolId: req.jwtUser.schoolId,
      target: { type: 'user', id: targetUser.id, label: targetUser.email }, req,
    });

    res.json({ success: true, message: 'User removed.' });
  } catch (err) {
    console.error('[settings] DELETE /users/:id error:', err);
    res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: 'Failed to remove user' } });
  }
});

/* POST /api/settings/users/:id/reactivate — undo a DELETE (admin only).
   Before this route existed there was NO way back: a soft-deleted user's
   email was invisible in GET /users (which filters isActive:true) yet
   still blocked a fresh invite with that same email forever (see the
   INACTIVE_ACCOUNT_EXISTS case in POST /invite above) — a permanent,
   silent dead end an admin had no way to discover or fix themselves.
   Issues a fresh temp password rather than restoring the old one (we
   don't know how long the account sat deactivated, or who else might
   have seen the old credentials) and forces a change on next login. */
router.post('/users/:id/reactivate', authMiddleware, rbac('settings', 'update', 'users'), async (req, res) => {
  try {
    const Users  = tenantModel('users', tenantContext(req));
    const isOid  = /^[0-9a-f]{24}$/i.test(req.params.id);
    const filter = isOid
      ? { schoolId: req.jwtUser.schoolId, $or: [{ id: req.params.id }, { _id: req.params.id }] }
      : { id: req.params.id, schoolId: req.jwtUser.schoolId };

    const target = await Users.findOne(filter).lean();
    if (!target) return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'User not found.' } });
    if (target.isActive !== false) {
      return res.status(409).json({ success: false, error: { code: 'CONFLICT', message: 'This account is already active.' } });
    }

    const tempPassword = _genTempPassword();
    const hash = await bcrypt.hash(tempPassword, 12);
    const now  = new Date().toISOString();

    await Users.updateOne(filter, {
      $set: { isActive: true, password: hash, passwordChangedAt: now, mustChangePassword: true, updatedAt: now },
    });

    // Symmetric inverse of DELETE's cascade: only touch a teacher record
    // this SAME deactivation put to sleep — never resurrect a status that
    // was set independently (e.g. a replacement staff record created
    // after this account was removed, which may already be 'active' for
    // its own reasons and must not be clobbered here).
    try {
      await tenantModel('teachers', tenantContext(req)).updateOne(
        { schoolId: req.jwtUser.schoolId, status: 'inactive', $or: [{ userId: target.id }, { email: target.email }] },
        { $set: { status: 'active', updatedAt: now } }
      );
    } catch (cascErr) {
      console.warn('[settings] teacher reactivation cascade (non-fatal):', cascErr.message);
    }

    const targetId = target.id || target._id?.toString();
    try {
      if (target.identityId) {
        await _model('identities').updateOne(
          { id: target.identityId },
          { $set: { passwordHash: hash, status: 'active', updatedAt: now } }
        );
      }
    } catch (idErr) {
      console.warn('[settings] reactivate identity dual-write (non-fatal):', idErr.message);
    }

    AuditService.log({
      action: 'user.reactivated', actor: req.jwtUser, schoolId: req.jwtUser.schoolId,
      target: { type: 'user', id: targetId, label: target.email }, req,
    });

    const school = await _model('schools').findOne({ id: req.jwtUser.schoolId }).lean();
    let emailSent = false;
    try {
      await emailUtil.sendWelcomeCredentials({
        email:       target.email,
        name:        target.name || target.email,
        schoolName:  school?.name || 'Your School',
        schoolEmail: school?.systemEmail || school?.email || '',
        schoolId:    req.jwtUser.schoolId,
        tempPassword,
        role:        target.role,
        slug:        school?.slug,
      });
      emailSent = true;
    } catch (emailErr) {
      console.warn('[settings] reactivate email failed:', emailErr.message);
    }

    res.json({ success: true, data: { password: tempPassword, name: target.name || target.email, email: target.email, emailSent } });
  } catch (err) {
    console.error('[settings] POST /users/:id/reactivate error:', err);
    res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: 'Failed to reactivate user' } });
  }
});

/* ══════════════════════════════════════════════════════════════
   POST /api/settings/users/:id/reset-password
   Admin sets a usable password for a user.
   Body (optional): { password: string }  — if omitted, a strong random
   password is generated.  No forced change on login; the 90-day platform
   rotation policy handles expiry.
   ══════════════════════════════════════════════════════════════ */
router.post('/users/:id/reset-password', authMiddleware, rbac('settings', 'update', 'users'), async (req, res) => {
  const { id } = req.params;
  const { password: customPwd } = req.body;
  const schoolId = req.jwtUser.schoolId;

  /* Validate custom password if provided */
  if (customPwd !== undefined && customPwd !== null && customPwd !== '') {
    if (typeof customPwd !== 'string' || customPwd.length < 8) {
      return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Password must be at least 8 characters.' } });
    }
  }

  try {
    const User   = tenantModel('users', tenantContext(req));
    const School = _model('schools');

    /* Support both custom `id` field and MongoDB `_id` (for users created
       outside the invite flow who may only have _id set) */
    const isOid     = /^[0-9a-f]{24}$/i.test(id);
    const userQuery = isOid
      ? { schoolId, $or: [{ id }, { _id: id }] }
      : { id, schoolId };

    const target = await User.findOne(userQuery).lean();
    if (!target) {
      return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'User not found.' } });
    }

    /* Non-superadmin cannot reset another admin/superadmin's password */
    if (!_isSuperAdmin(req) && (target.role === 'admin' || target.role === 'superadmin')) {
      return res.status(403).json({ success: false, error: { code: 'FORBIDDEN', message: 'Cannot reset password for another admin.' } });
    }

    /* Use custom password if provided, otherwise generate a strong random one */
    const newPassword = (customPwd && customPwd.trim()) ? customPwd.trim() : _genTempPassword();
    const hash        = await bcrypt.hash(newPassword, 12);
    const now         = new Date().toISOString();

    /* Update by whichever field actually matched.
       - Remove legacy mustChangePwd / mustChangePassword flags
       - Reset the 90-day rotation clock from now */
    const updateFilter = target.id
      ? { id: target.id, schoolId }
      : { _id: target._id, schoolId };
    await User.updateOne(
      updateFilter,
      {
        $set:   { password: hash, passwordChangedAt: now, updatedAt: now },
        $unset: { mustChangePwd: 1, mustChangePassword: 1 },
      }
    );

    // C8/MR-001 Phase 1 (ADR-0003 Decision 3/4) — dual-write to the TARGET
    // user's shared credential when they have one, then revoke the
    // TARGET's sessions (not the admin performing the reset). Always
    // revoke this school's tokens (closes a pre-existing gap); also
    // revoke the shared identity's tokens across every school when
    // identityId is set.
    const _resetTargetId = target.id || target._id.toString();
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
      console.error('[settings] reset-password dual-write/revocation failed (non-fatal):', revokeErr.message);
    }

    AuditService.log({
      action: 'user.password_reset_by_admin', actor: req.jwtUser, schoolId,
      target: { type: 'user', id: _resetTargetId, label: target.email }, req,
    });

    /* Attempt email — non-fatal */
    const school = await School.findOne({ id: schoolId }).lean();
    let emailSent = false;
    try {
      await emailUtil.sendWelcomeCredentials({
        email:       target.email,
        name:        target.name  || target.email,
        schoolName:  school?.name || 'Your School',
        schoolEmail: school?.systemEmail || school?.email || '',
        schoolId,
        tempPassword: newPassword,
        role:         target.role,
        slug:         school?.slug,
      });
      emailSent = true;
    } catch (emailErr) {
      console.warn('[settings] reset-password email failed:', emailErr.message);
    }

    return res.json({
      success: true,
      data: {
        password:  newPassword,
        name:      target.name  || target.email,
        email:     target.email,
        emailSent,
      },
    });
  } catch (err) {
    console.error('[settings] POST /users/:id/reset-password error:', err);
    return res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: 'Failed to set password.' } });
  }
});

/* ══════════════════════════════════════════════════════════════
   PLAT-01 remediation — the school-side half of impersonation
   revocation. platform.js has the platform-operator-side route for
   the same action (POST /api/platform/impersonation-sessions/:id/
   revoke) — this is deliberately a second, independent route rather
   than one shared route, because the two callers authenticate
   completely differently (platformSession cookie vs. this school's
   own normal login) and the authorization question is different too:
   "is this operator allowed to end ANY impersonation" vs. "is this
   admin allowed to end a session targeting THEIR OWN school". A school
   admin can only ever discover and revoke a session scoped to their
   own schoolId — checked explicitly below, not merely implied by the
   route being under /settings.
   ══════════════════════════════════════════════════════════════ */

/* POST /api/settings/impersonation/:sessionId/revoke — end an active
   impersonation session targeting this school right now. The real
   admin calls this from their OWN normal login (impersonation mints a
   second, separate token for the same identity — it never locks the
   real admin out of logging in themselves), typically after seeing
   the notification or Audit Log entry it's referenced in. */
router.post('/impersonation/:sessionId/revoke', authMiddleware, rbac('settings', 'update', 'users'), async (req, res) => {
  try {
    const { sessionId } = req.params;
    const session = await SessionService.getImpersonationSession(sessionId);
    // Same 404 whether the id is unknown or belongs to another school —
    // never confirm/deny a session id's existence for a tenant this
    // caller has no business knowing about.
    if (!session || session.schoolId !== req.jwtUser.schoolId) {
      return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Impersonation session not found.' } });
    }
    if (session.status !== 'active') {
      return res.status(409).json({ success: false, error: { code: 'CONFLICT', message: `This session is already ${session.status}.` } });
    }

    const revoked = await SessionService.revokeImpersonationSession(
      sessionId,
      { userId: req.jwtUser.userId, role: req.jwtUser.role, email: req.jwtUser.email },
      'Ended by school administrator',
    );
    if (!revoked) {
      return res.status(409).json({ success: false, error: { code: 'CONFLICT', message: 'This session is already ended.' } });
    }

    AuditService.log({
      action: 'platform.impersonate_revoked',
      actor: req.jwtUser,
      schoolId: req.jwtUser.schoolId,
      target: { type: 'school', id: req.jwtUser.schoolId, label: null },
      details: { impersonationId: sessionId, endedBy: 'school_admin' },
      req,
    });

    return res.json({ success: true });
  } catch (err) {
    console.error('[settings] POST /impersonation/:sessionId/revoke error:', err);
    return res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: 'Failed to end impersonation session.' } });
  }
});

/* ══════════════════════════════════════════════════════════════
   NOTIFICATION SETTINGS
   GET  /api/settings/notifications — return per-event channel config
   PUT  /api/settings/notifications — save per-event channel config
   ══════════════════════════════════════════════════════════════ */

/* GET /api/settings/notifications */
router.get('/notifications', authMiddleware, rbac('settings', 'read', 'notifications'), async (req, res) => {
  try {
    const School = _model('schools');
    const school = await School.findOne(
      { id: req.jwtUser.schoolId },
      { notificationSettings: 1 }
    ).lean();

    // Merge saved settings with defaults so the response always has
    // the full event list (new events added to registry appear immediately)
    const saved   = school?.notificationSettings ?? {};
    const merged  = {};
    for (const [key, def] of Object.entries(NOTIF_DEFAULTS)) {
      const mergedEvt = { frequency: 'immediate', ...def, ...(saved[key] ?? {}) };
      // Normalise every DECLARED channel to a boolean. The Settings
      // toggle reads `evCfg[ch] ?? false`, so a saved null / '' / 0 /
      // 'false' (only false-of-false is meaningful to isEnabled) would
      // show as OFF in the UI while dispatch still fires it. Using
      // `!== false` — the same rule isEnabled() applies — makes the
      // toggle and the dispatcher agree, and keeps a legacy corrupt
      // value from silently promising the school it disabled a channel.
      const registryEntry = EVENT_REGISTRY[key];
      for (const ch of Object.keys(registryEntry?.channels ?? {})) {
        mergedEvt[ch] = mergedEvt[ch] !== false;
      }
      merged[key] = mergedEvt;
    }

    // registry/groups travel with every response so the client renders the
    // event list, labels, and "coming soon" state live from this single
    // source of truth instead of hand-copying it — a client-side duplicate
    // of this exact registry previously existed and had already drifted
    // (a disabled-toggle bug that silently never fired).
    res.json({ data: merged, registry: EVENT_REGISTRY, groups: NOTIF_GROUPS });
  } catch (err) {
    console.error('[settings] GET /notifications error:', err);
    res.status(500).json({ error: 'Failed to load notification settings' });
  }
});

/* PUT /api/settings/notifications */
router.put('/notifications', authMiddleware, rbac('settings', 'update', 'notifications'), async (req, res) => {
  try {
    const updates = req.body;
    if (typeof updates !== 'object' || updates === null) {
      return res.status(400).json({ error: 'Invalid notification settings payload' });
    }

    // Validate: only known event keys, only boolean channel values.
    // Two guards that look alike but are not:
    //   • `key in EVENT_REGISTRY` would be true for 'constructor',
    //     'toString' and '__proto__' — those are Object.prototype
    //     members, not events. hasOwnProperty.call keeps a POSTed
    //     prototype key out of the school's saved document.
    //   • a channel must be one the event actually DECLARES. push is
    //     a first-class settable channel, but only for events with a
    //     real delivery path; a push value posted for an event that
    //     has no push key is dropped, so it can never resurface in
    //     the UI or in isEnabled()'s lookups as a phantom setting.
    // Always-on events are never stored (always true at runtime).
    const sanitised = {};
    for (const [key, channels] of Object.entries(updates)) {
      if (!Object.prototype.hasOwnProperty.call(EVENT_REGISTRY, key)) continue;  // unknown/proto → skip
      const registryChannels = EVENT_REGISTRY[key].channels ?? {};
      if (EVENT_REGISTRY[key].alwaysOn) continue;  // always-on → not stored
      if (typeof channels !== 'object' || channels === null) continue;
      const cleanChannels = {};
      for (const ch of ['email', 'inApp', 'push']) {
        if (!Object.prototype.hasOwnProperty.call(registryChannels, ch)) continue;  // undeclared → skip
        if (typeof channels[ch] === 'boolean') {
          cleanChannels[ch] = channels[ch];
        }
      }
      if (channels.frequency === 'daily_digest' || channels.frequency === 'immediate') {
        cleanChannels.frequency = channels.frequency;
      }
      if (Object.keys(cleanChannels).length) {
        sanitised[key] = cleanChannels;
      }
    }

    await _model('schools').updateOne(
      { id: req.jwtUser.schoolId },
      { $set: { notificationSettings: sanitised, updatedAt: new Date().toISOString() } }
    );

    res.json({ success: true, data: sanitised });
  } catch (err) {
    console.error('[settings] PUT /notifications error:', err);
    res.status(500).json({ error: 'Failed to save notification settings' });
  }
});

/* ══════════════════════════════════════════════════════════════
   NOTIFICATION MESSAGE TEMPLATES
   GET    /api/settings/notification-templates      — every template, this school's
                                                        current effective + default text
   PUT    /api/settings/notification-templates/:key — save this school's own wording
   DELETE /api/settings/notification-templates/:key — reset to the built-in default

   Reported directly: "the school wants to own the message, not sent
   by system 'from hidden' somewhere" — distinct from GET/PUT
   /notifications above, which only toggles whether an event fires at
   all. This is about the WORDING of the ones that do.
   ══════════════════════════════════════════════════════════════ */
router.get('/notification-templates', authMiddleware, rbac('settings', 'read', 'message_templates'), async (req, res) => {
  try {
    const templates = await listTemplatesForSchool(req.jwtUser.schoolId);
    res.json({ data: templates, categories: MESSAGE_TEMPLATE_CATEGORIES, categoryOrder: MESSAGE_TEMPLATE_CATEGORY_ORDER });
  } catch (err) {
    console.error('[settings] GET /notification-templates error:', err);
    res.status(500).json({ error: 'Failed to load notification templates' });
  }
});

router.put('/notification-templates/:key', authMiddleware, rbac('settings', 'update', 'message_templates'), async (req, res) => {
  try {
    const { subject, body } = req.body || {};
    await setTemplateOverride(req.jwtUser.schoolId, req.params.key, { subject, body }, req.jwtUser.userId);
    res.json({ success: true });
  } catch (err) {
    if (/^Unknown notification template key/.test(err.message)) {
      return res.status(404).json({ error: err.message });
    }
    if (/is required|characters or fewer/.test(err.message)) {
      return res.status(400).json({ error: err.message });
    }
    console.error('[settings] PUT /notification-templates/:key error:', err);
    res.status(500).json({ error: 'Failed to save notification template' });
  }
});

router.delete('/notification-templates/:key', authMiddleware, rbac('settings', 'update', 'message_templates'), async (req, res) => {
  try {
    await resetTemplateOverride(req.jwtUser.schoolId, req.params.key);
    res.json({ success: true });
  } catch (err) {
    if (/^Unknown notification template key/.test(err.message)) {
      return res.status(404).json({ error: err.message });
    }
    console.error('[settings] DELETE /notification-templates/:key error:', err);
    res.status(500).json({ error: 'Failed to reset notification template' });
  }
});

/* ══════════════════════════════════════════════════════════════
   CUSTOM SMTP
   POST   /api/settings/school/smtp         — save SMTP config (encrypts pass)
   POST   /api/settings/school/smtp/test    — test connection (no save)
   DELETE /api/settings/school/smtp         — remove custom SMTP config
   ══════════════════════════════════════════════════════════════ */

/* POST /api/settings/school/smtp — save custom SMTP credentials */
router.post('/school/smtp', authMiddleware, rbac('settings', 'update', 'school'), async (req, res) => {
  if (!smtpEncryptReady()) {
    return res.status(503).json({ success: false, error: { code: 'SMTP_ENCRYPT_NOT_CONFIGURED', message: 'SMTP_ENCRYPTION_KEY is not set on the server. Contact the platform administrator.' } });
  }
  const { smtpEnabled, smtpHost, smtpPort, smtpSecure, smtpUser, smtpPass, smtpFromName, smtpFromEmail } = req.body;
  const schoolId = req.jwtUser.schoolId;

  try {
    const Schools = _model('schools');
    const school  = await Schools.findOne({ id: schoolId }, { smtpPassEnc: 1 }).lean();
    if (!school) return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'School not found.' } });

    const update = {
      smtpEnabled:   !!smtpEnabled,
      smtpHost:      (smtpHost || '').trim(),
      smtpPort:      parseInt(smtpPort, 10) || 587,
      smtpSecure:    !!smtpSecure,
      smtpUser:      (smtpUser || '').trim(),
      smtpFromName:  (smtpFromName || '').trim(),
      smtpFromEmail: (smtpFromEmail || '').trim(),
      updatedAt:     new Date().toISOString(),
    };

    // Only update the encrypted password if a new one is provided
    if (smtpPass && smtpPass.trim()) {
      update.smtpPassEnc = encrypt(smtpPass.trim());
    } else if (!school.smtpPassEnc) {
      return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'SMTP password is required.' } });
    }

    // A fresh save means "try again" — clear any previously-recorded
    // failure so the Settings badge doesn't keep showing a stale error
    // from before this fix, and let the next real send speak for itself.
    await Schools.updateOne({ id: schoolId }, { $set: update, $unset: { smtpLastError: 1, smtpLastErrorAt: 1 } });
    emailUtil.invalidateSmtpCache(schoolId);
    // Details deliberately exclude smtpUser/smtpHost/password — audit_logs
    // isn't a secrets store, just a "something changed" trail.
    AuditService.log({
      action: 'settings.school_updated', actor: req.jwtUser, schoolId,
      target: { type: 'school', id: schoolId },
      details: { field: 'smtp', op: 'configured', enabled: update.smtpEnabled }, req,
    });
    return res.json({ success: true, message: 'SMTP settings saved.' });
  } catch (err) {
    console.error('[settings] POST /school/smtp error:', err);
    return res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: 'Failed to save SMTP settings.' } });
  }
});

/* POST /api/settings/school/smtp/test — test connection without saving */
router.post('/school/smtp/test', authMiddleware, rbac('settings', 'update', 'school'), async (req, res) => {
  if (!smtpEncryptReady()) {
    return res.status(503).json({ success: false, error: { code: 'SMTP_ENCRYPT_NOT_CONFIGURED', message: 'SMTP_ENCRYPTION_KEY is not set on the server.' } });
  }

  const { smtpHost, smtpPort, smtpSecure, smtpUser, smtpPass, smtpFromEmail, sendTo, keepPassword } = req.body;
  const schoolId = req.jwtUser.schoolId;
  /* Legacy masked placeholder. Retained only for old clients; the current
     client sends an explicit `keepPassword: true` flag and a blank password
     instead, so a real password that happens to be "••••••••" is no longer
     mistaken for "use the saved one". */
  const PASS_PLACEHOLDER = '••••••••'; // ••••••••

  if (!smtpHost || !smtpUser) {
    return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'smtpHost and smtpUser are required.' } });
  }

  /* Demo tenants never send real mail — not even a "does my SMTP work"
     test. This route builds its OWN nodemailer transporter from
     caller-supplied values and calls sendMail directly, so it never
     passes through _sendAsSchool: the demo sandbox, the platform
     sender's daily cap and the email-failure log are ALL bypassed. The
     demo tenant's logins are published
     (admin@demo.msingi.io / Demo2025!) and its admin holds
     settings:FULL, so without this guard the route was an open relay to
     any address an operator cared to type.

     demoSandboxAllows() fails CLOSED: a school whose document cannot be
     read is also refused rather than sent to. */
  if (!(await demo.demoSandboxAllows(schoolId))) {
    console.warn(`[settings] SMTP test refused for demo tenant ${schoolId}`);
    return res.status(403).json({
      success: false,
      error: {
        code: 'DEMO_SANDBOX',
        message: 'Sending a test email is disabled for the demo school. Demo tenants use fictional data and are never allowed to send real mail.',
      },
    });
  }

  let pass = smtpPass;
  if (keepPassword === true || smtpPass === PASS_PLACEHOLDER) {
    // Client is using the masked placeholder — load the real password from DB
    try {
      if (!smtpPass) {
        return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'No password supplied — enter your password to test.' } });
      }
      const Schools = _model('schools');
      const school  = await Schools.findOne({ id: schoolId }, { smtpPassEnc: 1 }).lean();
      if (!school?.smtpPassEnc) {
        return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'No saved SMTP password. Enter your password to test.' } });
      }
      const { decrypt: _dec } = require('../utils/smtpEncrypt');
      pass = _dec(school.smtpPassEnc);
    } catch (e) {
      return res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: 'Failed to load saved SMTP password.' } });
    }
  }

  if (!pass) {
    return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'smtpPass is required.' } });
  }

  try {
    const t = nodemailer.createTransport({
      host:   smtpHost.trim(),
      port:   parseInt(smtpPort, 10) || 587,
      secure: !!smtpSecure,
      auth:   { user: smtpUser.trim(), pass },
      connectionTimeout: 10_000,
      greetingTimeout:   10_000,
      socketTimeout:     15_000,
    });

    await t.verify();

    const to   = (sendTo || smtpUser).trim();
    const from = smtpFromEmail
      ? `"Msingi SMTP Test" <${smtpFromEmail.trim()}>`
      : `"Msingi SMTP Test" <${smtpUser.trim()}>`;
    await t.sendMail({
      from, to,
      subject: '✅ Msingi — Custom SMTP test successful',
      html: `<p>Your custom SMTP settings are working correctly.</p>
             <p><strong>Host:</strong> ${smtpHost} &nbsp; <strong>Port:</strong> ${smtpPort} &nbsp; <strong>User:</strong> ${smtpUser}</p>
             <p>All school emails will be sent from this address going forward.</p>`,
    });

    /* The test email PROVES the school's SMTP works, so the recorded
       failure is stale and must go. It used to survive a successful
       test: only a real send through _sendAsSchool cleared it, so the
       admin was told "sends are BLOCKED" forever even after the
       credentials were fixed — and the panel pointed at this button as
       the remedy. The badge and the banner now reflect the truth. */
    try {
      await _model('schools').updateOne(
        { id: schoolId },
        {
          $set:   { smtpLastSuccessAt: new Date().toISOString(), updatedAt: new Date().toISOString() },
          $unset: { smtpLastError: 1, smtpLastErrorAt: 1 },
        },
      );
    } catch (err) {
      /* The test email WAS delivered. A failed bookkeeping write must not
         turn a successful test into a 500 — the badge is refreshed on
         the next read. */
      console.error('[settings] SMTP test succeeded but the outcome could not be recorded:', err.message);
    }

    return res.json({ success: true, message: `Test email sent to ${to}. Check your inbox.` });
  } catch (err) {
    const msg = err.message || 'Unknown SMTP error';
    console.warn(`[settings] SMTP test failed for school ${schoolId}: ${msg}`);
    return res.status(400).json({ success: false, error: { code: 'SMTP_TEST_FAILED', message: msg } });
  }
});

/* DELETE /api/settings/school/smtp — remove custom SMTP config entirely */
router.delete('/school/smtp', authMiddleware, rbac('settings', 'update', 'school'), async (req, res) => {
  try {
    await _model('schools').updateOne(
      { id: req.jwtUser.schoolId },
      {
        $unset: { smtpEnabled:1, smtpHost:1, smtpPort:1, smtpSecure:1,
                  smtpUser:1, smtpPassEnc:1, smtpFromName:1, smtpFromEmail:1,
                  smtpLastError:1, smtpLastErrorAt:1, smtpLastSuccessAt:1 },
        $set:   { updatedAt: new Date().toISOString() },
      }
    );
    emailUtil.invalidateSmtpCache(req.jwtUser.schoolId);
    AuditService.log({
      action: 'settings.school_updated', actor: req.jwtUser, schoolId: req.jwtUser.schoolId,
      target: { type: 'school', id: req.jwtUser.schoolId },
      details: { field: 'smtp', op: 'removed' }, req,
    });
    return res.json({ success: true, message: 'Custom SMTP configuration removed. Emails will now route through the Msingi platform.' });
  } catch (err) {
    console.error('[settings] DELETE /school/smtp error:', err);
    return res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: 'Failed to remove SMTP config.' } });
  }
});

/* POST /api/settings/school/smtp/retry — clear the cached transporter and
   force a fresh resolve on the next send.

   Why this exists: the per-school transporter is cached for 60 minutes. A
   decrypt failure (server-side SMTP_ENCRYPTION_KEY was missing or rotated)
   used to poison that cache, so a school stayed on the platform sender long
   after the key was fixed. The cache poison is gone, but an admin still needs
   a one-tap "re-check now" that doesn't force them to re-enter their SMTP
   password (which they may not remember or be able to retrieve) just to clear
   a stale state. This only clears the in-memory cache — it does NOT touch the
   saved config, so it's always safe. */
router.post('/school/smtp/retry', authMiddleware, rbac('settings', 'update', 'school'), async (req, res) => {
  const schoolId = req.jwtUser.schoolId;
  try {
    emailUtil.invalidateSmtpCache(schoolId);
    AuditService.log({
      action: 'settings.school_updated', actor: req.jwtUser, schoolId,
      target: { type: 'school', id: schoolId },
      details: { field: 'smtp', op: 'retry' }, req,
    });
    return res.json({ success: true, message: 'SMTP cache cleared. The next email will re-check your custom configuration.' });
  } catch (err) {
    console.error('[settings] POST /school/smtp/retry error:', err);
    return res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: 'Failed to clear SMTP cache.' } });
  }
});

/* GET /api/settings/school/smtp/failures — this school's recent email
   failures, newest first. The Settings SMTP panel renders these under the
   "Custom SMTP failed" banner so an admin sees WHAT failed and WHEN,
   not just that something did. `smtpLastError` on GET /school already
   carries the latest error; this is the history behind it.

   `via` says which sender was involved (v5.297.3):
     custom              — the school's own SMTP failed. Nothing was sent
                          through the platform account.
     platform            — the school has no SMTP of its own, so the
                          platform sender was used and it failed.
     platform-quota      — the platform sender's daily allowance for this
                          school was used up; the message was not sent.
     platform-quota-error— the allowance could not be checked, so the
                          message was not sent (fail closed, loudly). */
router.get('/school/smtp/failures', authMiddleware, rbac('settings', 'read', 'school'), async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit, 10) || 20, 100);
    const rows = await tenantModel('email_failures', tenantContext(req))
      .find({ scope: req.jwtUser.schoolId })
      .sort({ lastAt: -1 })
      .limit(limit)
      .lean();
    return res.json({
      success: true,
      data: rows.map(r => ({
        id:       r.id,
        subject:  r.subject,
        error:    r.error,
        via:      r.via,
        count:    r.count || 1,
        to:       r.to || null,
        firstAt:  r.firstAt,
        lastAt:   r.lastAt,
      })),
    });
  } catch (err) {
    console.error('[settings] GET /school/smtp/failures error:', err);
    return res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: 'Failed to fetch email failures.' } });
  }
});

/* ══════════════════════════════════════════════════════════════
   CUSTOM ROLES
   GET    /api/settings/custom-roles        — list school's custom roles
   POST   /api/settings/custom-roles        — create a new custom role
   DELETE /api/settings/custom-roles/:key   — delete a custom role
   ══════════════════════════════════════════════════════════════ */

// Data-visibility choice for a custom role — independent of `baseRole`
// (which only seeds the STARTING permission checkboxes; see scopeMiddleware.js
// for the full story on why the two must not be conflated). 'school' sees
// every record in the module; 'assigned' is scoped to classes actually
// assigned via teaching_assignments, like a teacher — appropriate only for
// custom roles that really do teach/co-teach a subset of classes.
const CUSTOM_ROLE_SCOPE_LEVELS = new Set(['school', 'assigned']);

// Role Architecture Audit 2026-08 §5: this used to be its own locally-
// defined list, independently maintained from role-validation.js's
// SYSTEM_ROLES — exactly the kind of drift that file's own header
// comment exists to end ("One list, one validator... so a fourth copy
// can't quietly reintroduce this gap somewhere else"). It had drifted:
// missing 'principal' entirely, so a school could create a custom role
// literally keyed 'principal' and collide with the real system role's
// role_permissions document. Sourced from SYSTEM_ROLES now instead of
// a parallel copy. 'superadmin' is added on top — SYSTEM_ROLES
// deliberately excludes it (per that file's own comment, it's never
// ASSIGNABLE via these school-level routes) but it must still be
// reserved from custom-role key reuse for the same collision reason
// as every other real system role.
const BUILT_IN_ROLE_KEYS = new Set([...SYSTEM_ROLES, 'superadmin']);

router.get('/custom-roles', authMiddleware, rbac('settings', 'read'), // reference data read by HR, Attendance, Behaviour, Inventory, Report Cards and the Users invite form — deliberately the coarse grant (v5.275.0)
  async (req, res) => {
  try {
    const roles = await tenantModel('custom_roles', tenantContext(req)).find({ schoolId: req.jwtUser.schoolId }).sort({ createdAt: 1 }).lean();
    res.json({ success: true, data: roles });
  } catch (err) {
    console.error('[settings] GET /custom-roles:', err);
    res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: 'Failed to fetch custom roles' } });
  }
});

router.post('/custom-roles', authMiddleware, rbac('settings', 'create', 'permissions'), async (req, res) => {
  try {
    // Same dedicated capability as PUT /school's permission writes — a
    // new role's starting permissions are a permission grant, not a
    // display-metadata change. See _canManagePermissions' own comment.
    if (!(await _canManagePermissions(req))) {
      return res.status(403).json({ success: false, error: { code: 'FORBIDDEN', message: 'You do not have permission to manage Roles & Permissions.' } });
    }

    const { label, color = '#6366f1', baseRole = 'teacher', scopeLevel = 'school' } = req.body;
    if (!label?.trim()) return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Label is required.' } });
    if (!CUSTOM_ROLE_SCOPE_LEVELS.has(scopeLevel)) {
      return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: `scopeLevel must be one of: ${[...CUSTOM_ROLE_SCOPE_LEVELS].join(', ')}` } });
    }

    // Derive a stable snake_case key from the label
    const key = label.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 40);
    if (!key) return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Label must contain alphanumeric characters.' } });

    if (BUILT_IN_ROLE_KEYS.has(key)) {
      return res.status(409).json({ success: false, error: { code: 'CONFLICT', message: `'${key}' is a reserved role name.` } });
    }

    const { schoolId, userId } = req.jwtUser;
    const CustomRoles = tenantModel('custom_roles', tenantContext(req));
    const existing = await CustomRoles.findOne({ schoolId, key }).lean();
    if (existing) return res.status(409).json({ success: false, error: { code: 'CONFLICT', message: `A role with key '${key}' already exists.` } });

    // baseRole must be a real role this school actually has — a built-in
    // system role or one of its own existing custom roles, never an
    // arbitrary string (data integrity; the security guarantee against
    // abuse comes from the ceiling cap right below, not from this check
    // alone — capping makes it safe even if baseRole names a real but
    // more-privileged role like 'admin').
    if (baseRole !== 'superadmin' && !BUILT_IN_ROLE_KEYS.has(baseRole)) {
      const baseIsCustom = await CustomRoles.findOne({ schoolId, key: baseRole }).lean();
      if (!baseIsCustom) return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: `baseRole '${baseRole}' does not exist for this school.` } });
    }

    // Copy API-level permissions from baseRole's role_permissions doc —
    // then cap to the ACTOR's own ceiling (security review, 2026-09): a
    // non-superadmin actor can never create a role with more authority
    // than they themselves hold, regardless of which baseRole they name
    // ('admin', even 'superadmin' if such a doc existed) — the exact
    // "create a higher-privilege administrator" path the review flagged.
    const RolePerms = tenantModel('role_permissions', tenantContext(req));
    const baseDoc   = await RolePerms.findOne({ schoolId, roleKey: baseRole }).lean();
    const basePerms = baseDoc?.permissions ?? {};
    const finalPerms = _isSuperAdmin(req) ? basePerms : _capToActorCeiling(basePerms, await _actorEffectivePerms(req)).capped;

    const now = new Date().toISOString();

    // Upsert a role_permissions doc for this custom role
    await RolePerms.updateOne(
      { schoolId, roleKey: key },
      { $set: { id: `rp_${key}_${schoolId}`, schoolId, roleKey: key, permissions: finalPerms, updatedAt: now } },
      { upsert: true }
    );

    // Create the custom_roles record
    const doc = await CustomRoles.create({
      id: _uid(), schoolId, key, label: label.trim(), color, baseRole, scopeLevel,
      createdAt: now, createdBy: userId, updatedAt: now,
    });

    invalidatePermCache(schoolId);
    AuditService.log({
      action: 'settings.custom_role_created', actor: req.jwtUser, schoolId,
      target: { type: 'custom_role', id: key, label: label.trim() },
      details: { baseRole, scopeLevel, permissions: finalPerms }, req,
      severity: 'warn',
    });
    res.status(201).json({ success: true, data: doc.toObject ? doc.toObject() : doc });
  } catch (err) {
    console.error('[settings] POST /custom-roles:', err);
    res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: 'Failed to create custom role' } });
  }
});

router.put('/custom-roles/:key', authMiddleware, rbac('settings', 'update', 'permissions'), async (req, res) => {
  try {
    // Strict Roles & Permissions check (v5.275.0): editing or deleting a custom role
    // changes what its holders can do, exactly like the role matrix — the same
    // explicit grant creating one already required, not the coarse settings grant.
    if (!(await _canManagePermissions(req))) {
      return res.status(403).json({ success: false, error: { code: 'FORBIDDEN', message: 'You do not have permission to manage Roles & Permissions.' } });
    }
    const { key } = req.params;
    const { schoolId } = req.jwtUser;
    const { label, color, scopeLevel } = req.body;

    if (scopeLevel !== undefined && !CUSTOM_ROLE_SCOPE_LEVELS.has(scopeLevel)) {
      return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: `scopeLevel must be one of: ${[...CUSTOM_ROLE_SCOPE_LEVELS].join(', ')}` } });
    }

    const patch = { updatedAt: new Date().toISOString() };
    if (label?.trim())      patch.label      = label.trim();
    if (color)               patch.color      = color;
    if (scopeLevel !== undefined) patch.scopeLevel = scopeLevel;

    const doc = await tenantModel('custom_roles', tenantContext(req)).findOneAndUpdate(
      { schoolId, key },
      { $set: patch },
      { new: true }
    ).lean();
    if (!doc) return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Custom role not found.' } });

    // A scopeLevel change affects every user currently holding this role, not
    // just whoever's session happens to be active — drop the shared 5-minute
    // scope cache for all of them so the fix is visible on their next request
    // instead of silently lagging up to CACHE_TTL_MS behind the admin's save.
    if (patch.scopeLevel !== undefined) {
      await invalidateScopeCacheForRole(schoolId, key);
    }

    AuditService.log({
      action: 'settings.custom_role_updated', actor: req.jwtUser, schoolId,
      target: { type: 'custom_role', id: key, label: doc.label },
      details: { changedFields: Object.keys(patch).filter(k => k !== 'updatedAt') }, req,
    });

    res.json({ success: true, data: doc });
  } catch (err) {
    console.error('[settings] PUT /custom-roles/:key:', err);
    res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: 'Failed to update custom role' } });
  }
});

router.delete('/custom-roles/:key', authMiddleware, rbac('settings', 'delete', 'permissions'), async (req, res) => {
  try {
    // Strict Roles & Permissions check (v5.275.0): editing or deleting a custom role
    // changes what its holders can do, exactly like the role matrix — the same
    // explicit grant creating one already required, not the coarse settings grant.
    if (!(await _canManagePermissions(req))) {
      return res.status(403).json({ success: false, error: { code: 'FORBIDDEN', message: 'You do not have permission to manage Roles & Permissions.' } });
    }
    const { key } = req.params;
    const { schoolId } = req.jwtUser;

    const CustomRoles = tenantModel('custom_roles', tenantContext(req));
    const deleted = await CustomRoles.findOneAndDelete({ schoolId, key });
    if (!deleted) return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Custom role not found.' } });

    // Remove role_permissions doc
    await tenantModel('role_permissions', tenantContext(req)).deleteOne({ schoolId, roleKey: key });

    // Strip the role's column from school.modulePermissions.byRole
    await _model('schools').updateOne(
      { id: schoolId },
      { $unset: { [`modulePermissions.byRole.${key}`]: '' }, $set: { updatedAt: new Date().toISOString() } }
    );

    invalidatePermCache(schoolId);
    AuditService.log({
      action: 'settings.custom_role_deleted', actor: req.jwtUser, schoolId,
      target: { type: 'custom_role', id: key, label: deleted.label }, req,
    });
    res.json({ success: true, message: `Role '${key}' deleted.` });
  } catch (err) {
    console.error('[settings] DELETE /custom-roles/:key:', err);
    res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: 'Failed to delete custom role' } });
  }
});

/* ══════════════════════════════════════════════════════════════
   ADMISSION COUNTER  (admin only)
   GET  /api/settings/admission-counter  — peek current seq + next preview
   PUT  /api/settings/admission-counter  — set counter for migrations
   ══════════════════════════════════════════════════════════════ */
router.get('/admission-counter', authMiddleware, rbac('settings', 'read', 'school'), async (req, res) => {
  try {
    const Schools  = _model('schools');
    const school   = await Schools.findOne({ id: req.jwtUser.schoolId }, { admissionConfig: 1 }).lean();
    const cfg      = school?.admissionConfig || {};
    const result   = await peekAdmissionCounter(req.jwtUser.schoolId, cfg);
    return res.json({ success: true, data: result });
  } catch (err) {
    console.error('[settings] GET /admission-counter:', err);
    return res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: 'Failed to read counter.' } });
  }
});

router.put('/admission-counter', authMiddleware, rbac('settings', 'update', 'school'), async (req, res) => {
  try {
    const value = parseInt(req.body.value, 10);
    if (isNaN(value) || value < 0) {
      return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'value must be a non-negative integer.' } });
    }
    const Schools = _model('schools');
    const school  = await Schools.findOne({ id: req.jwtUser.schoolId }, { admissionConfig: 1 }).lean();
    const cfg     = school?.admissionConfig || {};
    const result  = await setAdmissionCounter(req.jwtUser.schoolId, value, cfg, true);
    return res.json({ success: true, data: result });
  } catch (err) {
    console.error('[settings] PUT /admission-counter:', err);
    return res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: 'Failed to set counter.' } });
  }
});

/* ══════════════════════════════════════════════════════════════
   CHILD-LINK CODES — the office side of the parent app's flow 03

   POST /api/settings/link-codes   issue a code for ONE student
   GET  /api/settings/link-codes   what has been issued, and what happened

   The parent app can see a child's records the moment a code is redeemed,
   so issuing one is an access decision, not a lookup: it is admin-gated,
   audited on both ends (here and in parent-portal on redemption), single
   use, and revocable. The plaintext code is returned exactly ONCE — it is
   read out or printed by the office, and it can never be recovered from
   the server afterwards, only re-issued.
   ══════════════════════════════════════════════════════════════ */

/* POST /api/settings/link-codes  { studentId, relationship? } */
router.post('/link-codes', authMiddleware, rbac('settings', 'update', 'users'), async (req, res) => {
  try {
    const { schoolId, userId, role } = req.jwtUser;
    const studentId    = String(req.body?.studentId || '');
    const relationship = req.body?.relationship === 'co-guardian' ? 'co-guardian' : 'primary';

    if (!studentId) {
      return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'studentId is required.' } });
    }

    const Students = tenantModel('students', tenantContext(req));
    const student = await Students.findOne({ id: studentId, schoolId })
      .select('id firstName lastName className admissionNumber').lean();
    if (!student) {
      return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Student not found.' } });
    }

    const Codes = tenantModel('child_link_codes', tenantContext(req));
    const now = new Date();

    // One live code per child: re-issuing supersedes the previous one rather
    // than leaving two working keys to the same records. A code already in
    // someone's hand stops working the moment a new one is printed, which is
    // exactly what the office needs when a slip goes missing.
    const superseded = await Codes.updateMany(
      { schoolId, studentId, status: 'issued' },
      { $set: { status: 'superseded', updatedAt: now.toISOString() } },
    ).catch(() => ({ modifiedCount: 0 }));

    const code = generateLinkCode();
    const doc = {
      id:          `lnk_${crypto.randomUUID()}`,
      schoolId,
      studentId,
      studentName: `${student.firstName || ''} ${student.lastName || ''}`.trim(),
      codeHash:    hashLinkCode(code),
      relationship,
      status:      'issued',
      issuedByUserId: userId,
      issuedByRole:   role,
      issuedAt:    now.toISOString(),
      expiresAt:   linkCodeExpiry(now),
      usedByUserId: null,
      usedAt:      null,
    };
    await Codes.create(doc);

    AuditService.log({
      action: 'settings.link_code_issued',
      actor: { userId, role },
      schoolId,
      req,
      details: { studentId, relationship, codeId: doc.id, superseded: superseded?.modifiedCount ?? 0 },
    });

    return res.status(201).json({
      success: true,
      data: {
        id: doc.id,
        // The ONLY time this is ever sent. The response says so, because an
        // operator who assumes they can look it up again will lose it.
        code,
        plaintextShownOnce: true,
        student: { id: student.id, name: doc.studentName, className: student.className || null, admissionNumber: student.admissionNumber || null },
        relationship,
        expiresAt: doc.expiresAt,
      },
    });
  } catch (err) {
    console.error('[settings] POST /link-codes:', err);
    return res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: 'Failed to issue a link code.' } });
  }
});

/* GET /api/settings/link-codes?studentId=&status=&limit= */
router.get('/link-codes', authMiddleware, rbac('settings', 'read', 'users'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const limit = Math.min(Number(req.query.limit) || 50, 200);
    const query = { schoolId };
    if (req.query.studentId) query.studentId = String(req.query.studentId);
    if (req.query.status)    query.status = String(req.query.status);

    const Codes = tenantModel('child_link_codes', tenantContext(req));
    const rows = await Codes.find(query).sort({ issuedAt: -1 }).limit(limit)
      // Projection, not a post-filter: the hash must not be able to leave this
      // process by accident when someone adds a field later.
      .select('id studentId studentName relationship status issuedByUserId issuedAt expiresAt usedByUserId usedAt -codeHash')
      .lean();

    // Expiry is derived on read, so a code never looks "live" after its window
    // simply because nothing has swept the collection yet.
    const now = new Date();
    return res.json({
      success: true,
      data: rows.map(r => ({
        ...r,
        expired: Boolean(r.expiresAt && new Date(r.expiresAt) < now),
        live: r.status === 'issued' && !(r.expiresAt && new Date(r.expiresAt) < now),
      })),
    });
  } catch (err) {
    console.error('[settings] GET /link-codes:', err);
    return res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: 'Failed to load link codes.' } });
  }
});

module.exports = router;
module.exports._deriveApiPerms = _deriveApiPerms; // test-only access, same pattern as behaviour.js's resetBehaviourPoints
module.exports._deriveUserOverridePerms = _deriveUserOverridePerms; // test-only access
