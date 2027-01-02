/* ============================================================
   Msingi — Admission Field Requirements (2026-09, per-school)

   WHY THIS EXISTS
   dateOfBirth, gender, and "at least one parent with an email" were
   hardcoded as required across three places that must never drift
   apart — the Admissions application form, the student bulk-import
   CSV, and the enroll guard — because different schools legitimately
   run different admission processes. A boarding school taking
   enquiries months before a family finalizes guardianship, or a
   school that collects DOB at interview rather than at enquiry, has
   no way to say so; the platform decided for them. This makes each
   requirement a per-school Settings toggle instead.

   WHERE IT'S STORED
   school.admissionConfig.requiredFields (a plain sub-object,
   alongside the existing prefix/padding/yearInPrefix admission-number
   settings — same object, same Settings → School Profile save path,
   nothing new to wire up server-side for persistence).

   DEFAULT — UNCHANGED BEHAVIOUR FOR EVERY EXISTING SCHOOL
   Every key defaults to `true` (required) when absent, so a school
   that has never opened this setting sees IDENTICAL behaviour to
   before this feature existed. Only an explicit `false` relaxes a
   requirement. resolveRequiredFields() is the only place this
   default lives — every caller goes through it rather than each
   re-implementing "absent means true".

   guardianEmailRequired only has an effect when guardianRequired is
   also (still) true and at least one parent is actually named — it
   does not, by itself, make a parent mandatory. Turning it off means
   a named parent's email becomes optional again (phone-only is
   accepted), which also means that parent may never be able to get
   their own portal login later (students.js's per-parent account
   creation needs the email) — a school choosing to relax this should
   understand that trade-off; the Settings UI says so.
   ============================================================ */
'use strict';

const DEFAULT_REQUIRED_FIELDS = Object.freeze({
  dateOfBirth:           true,
  gender:                true,
  guardianRequired:      true,  // at least one parent (mother/father, or legacy parentName) must be named
  guardianEmailRequired: true,  // a named parent must have an email on file
});

/**
 * resolveRequiredFields(admissionConfig)
 * `admissionConfig` is the school document's own `admissionConfig`
 * object (may be undefined/null, or missing `requiredFields` entirely
 * — both mean "use the defaults", not "require nothing").
 * Returns a complete { dateOfBirth, gender, guardianRequired,
 * guardianEmailRequired } object — every key always present.
 */
function resolveRequiredFields(admissionConfig) {
  const configured = admissionConfig?.requiredFields || {};
  return {
    dateOfBirth:           configured.dateOfBirth           !== false,
    gender:                configured.gender                !== false,
    guardianRequired:      configured.guardianRequired       !== false,
    guardianEmailRequired: configured.guardianEmailRequired !== false,
  };
}

/**
 * validateRequiredAdmissionFields(row, requiredFields)
 * Checks dateOfBirth/gender against the resolved per-school config.
 * `requiredFields` should already be resolved (pass the result of
 * resolveRequiredFields() — this function does not apply defaults
 * itself, so a caller must not skip that step).
 * Returns a zod-issue-shaped error array, or null if ok.
 */
function validateRequiredAdmissionFields(row, requiredFields) {
  const errors = [];
  if (requiredFields.dateOfBirth && !row.dateOfBirth) {
    errors.push({ field: 'dateOfBirth', message: 'Date of Birth is required' });
  }
  if (requiredFields.gender && !row.gender) {
    errors.push({ field: 'gender', message: 'Gender is required' });
  }
  return errors.length ? errors : null;
}

/**
 * resolvePublicEnquiryConfig(admissionConfig)
 * The public enquiry form is OPT-IN per school (2026-11). Absent config —
 * every school that has never opened the new Settings card — means OFF:
 * an unauthenticated form that writes into a school's admissions pipeline
 * must never appear for a school that did not ask for it. Only an explicit
 * `admissionConfig.publicEnquiry.enabled === true` exposes it. Same "one
 * place decides the default" rule as resolveRequiredFields.
 */
function resolvePublicEnquiryConfig(admissionConfig) {
  const configured = admissionConfig?.publicEnquiry || {};
  return { enabled: configured.enabled === true };
}

/**
 * resolvePublicProfileConfig(admissionConfig)
 * The public school page (and its directory listing at /schools) is
 * ON BY DEFAULT for active schools (2026-12): a school is published
 * unless it explicitly opts out with
 * `admissionConfig.publicProfile.enabled === false`. Only an explicit
 * false disables it — absent, null, a string, a number or an array with
 * no false entry all stay enabled, matching the directory's
 * `{ $ne: false }` query so a listed card can never 404 when opened.
 * An array-shaped publicProfile containing an object with
 * `enabled: false` disables it too: Mongo's `$ne: false` on an array
 * path matches only when NO element equals false.
 * `about` is the school's own public description, capped at 1200 chars
 * (the Settings textarea enforces the same cap client-side). CRLF is
 * normalised to LF so the page's whitespace-pre-line rendering is
 * identical however the text was pasted in.
 *
 * `banner` is the public landing page's hero background choice:
 *   mode     'gradient' (default) | 'image'
 *   gradient one of PUBLIC_BANNER_GRADIENTS ('brand' uses the school's
 *            own primary/accent colours; the rest are curated palettes)
 * Any other value falls back to the safe default ('gradient' / 'brand'),
 * so a malformed or legacy config can never reach the page with an
 * arbitrary CSS value. The uploaded image itself lives on the school
 * doc as bannerBase64/bannerUrl (mirrors login-bg) and is served by
 * GET /api/public/school-asset/banner — never inlined here.
 */
const PUBLIC_BANNER_MODES = new Set(['gradient', 'image']);
const PUBLIC_BANNER_GRADIENTS = new Set(['brand', 'midnight', 'forest', 'sunset', 'ocean']);

function resolvePublicProfileBanner(raw) {
  const b = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    mode: PUBLIC_BANNER_MODES.has(b.mode) ? b.mode : 'gradient',
    gradient: PUBLIC_BANNER_GRADIENTS.has(b.gradient) ? b.gradient : 'brand',
  };
}

function resolvePublicProfileConfig(admissionConfig) {
  const p = admissionConfig?.publicProfile;
  const entries = Array.isArray(p) ? p : [p];
  return {
    enabled: !entries.some((entry) => entry && typeof entry === 'object' && entry.enabled === false),
    about: typeof p?.about === 'string' ? p.about.replace(/\r\n/g, '\n').trim().slice(0, 1200) : '',
    banner: resolvePublicProfileBanner(p?.banner),
  };
}

module.exports = {
  DEFAULT_REQUIRED_FIELDS,
  resolveRequiredFields,
  validateRequiredAdmissionFields,
  resolvePublicEnquiryConfig,
  resolvePublicProfileConfig,
  resolvePublicProfileBanner,
  PUBLIC_BANNER_MODES,
  PUBLIC_BANNER_GRADIENTS,
};
