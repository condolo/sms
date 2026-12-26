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

/* Default wording for the public enquiry form (Settings → Admissions &
   Payments → Public Enquiry Form). Schools can override `heading` and
   `intro` per school under admissionConfig.publicEnquiry; blank or
   non-string values fall back to these defaults so the form never renders
   empty. The client carries the same fallback strings for older payloads. */
const DEFAULT_PUBLIC_ENQUIRY_HEADING = 'Enquire about a place';
const DEFAULT_PUBLIC_ENQUIRY_INTRO =
  'Tell us a little about your child and we will get back to you. Nothing here is required — share only what you are comfortable with, but leave a phone number or email so we can reach you.';
const PUBLIC_ENQUIRY_HEADING_MAX = 120;
const PUBLIC_ENQUIRY_INTRO_MAX = 1200;

function _cleanPublicEnquiryText(value, fallback, max, { singleLine = false } = {}) {
  if (typeof value !== 'string') return fallback;
  let text = value.replace(/\r\n?/g, '\n').trim();
  if (!text) return fallback;
  if (singleLine) text = text.replace(/\s+/g, ' ').trim();
  return text.slice(0, max);
}

/**
 * resolvePublicEnquiryConfig(admissionConfig)
 * The public enquiry form is OPT-IN per school (2026-11). Absent config —
 * every school that has never opened the new Settings card — means OFF:
 * an unauthenticated form that writes into a school's admissions pipeline
 * must never appear for a school that did not ask for it. Only an explicit
 * `admissionConfig.publicEnquiry.enabled === true` exposes it. Same "one
 * place decides the default" rule as resolveRequiredFields.
 *
 * `heading` and `intro` are the per-school copy shown at the top of the
 * public /enquire/:slug page, capped at 120 and 1200 chars. Headings are
 * flattened to one line; the intro keeps line breaks with CRLF normalised
 * to LF. Blank/non-string values use the default wording.
 *
 * `useSchoolDescription: true` makes the intro use the school's own
 * public description instead of custom intro text: the Public School
 * Page's `publicProfile.about` first, then the school's `tagline`
 * (passed via the optional `school` argument), then the default wording.
 * The heading is never replaced.
 */
function resolvePublicEnquiryConfig(admissionConfig, school = null) {
  const configured = admissionConfig?.publicEnquiry || {};
  let intro = _cleanPublicEnquiryText(
    configured.intro, DEFAULT_PUBLIC_ENQUIRY_INTRO, PUBLIC_ENQUIRY_INTRO_MAX,
  );
  if (configured.useSchoolDescription === true) {
    const about = resolvePublicProfileConfig(admissionConfig).about;
    const tagline = school && typeof school.tagline === 'string'
      ? school.tagline.replace(/\s+/g, ' ').trim()
      : '';
    intro = _cleanPublicEnquiryText(
      about || tagline, DEFAULT_PUBLIC_ENQUIRY_INTRO, PUBLIC_ENQUIRY_INTRO_MAX,
    );
  }
  return {
    enabled: configured.enabled === true,
    heading: _cleanPublicEnquiryText(
      configured.heading, DEFAULT_PUBLIC_ENQUIRY_HEADING, PUBLIC_ENQUIRY_HEADING_MAX, { singleLine: true },
    ),
    intro,
  };
}

/**
 * normalizePublicEnquiryConfig(value)
 * Canonical stored shape for `admissionConfig.publicEnquiry` on save:
 * heading/intro are trimmed, normalised (single-line heading, LF intro) and
 * clamped to their limits; empty or non-string text is omitted so the public
 * resolver falls back to the default wording. `enabled` is always a boolean
 * and `useSchoolDescription` is stored only when explicitly true, matching
 * the read-time rules in resolvePublicEnquiryConfig.
 */
function normalizePublicEnquiryConfig(value) {
  const src = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const out = { enabled: src.enabled === true };
  const heading = _cleanPublicEnquiryText(
    src.heading, '', PUBLIC_ENQUIRY_HEADING_MAX, { singleLine: true },
  );
  if (heading) out.heading = heading;
  const intro = _cleanPublicEnquiryText(src.intro, '', PUBLIC_ENQUIRY_INTRO_MAX);
  if (intro) out.intro = intro;
  if (src.useSchoolDescription === true) out.useSchoolDescription = true;
  return out;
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
 * (the Settings textarea enforces the same cap client-side). CRLF and lone
 * CR are normalised to LF in one pass so the page's whitespace-pre-line
 * rendering is identical however the text was pasted in.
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
    about: typeof p?.about === 'string' ? p.about.replace(/\r\n?/g, '\n').trim().slice(0, 1200) : '',
    banner: resolvePublicProfileBanner(p?.banner),
  };
}

module.exports = {
  DEFAULT_REQUIRED_FIELDS,
  resolveRequiredFields,
  validateRequiredAdmissionFields,
  resolvePublicEnquiryConfig,
  normalizePublicEnquiryConfig,
  DEFAULT_PUBLIC_ENQUIRY_HEADING,
  DEFAULT_PUBLIC_ENQUIRY_INTRO,
  PUBLIC_ENQUIRY_HEADING_MAX,
  PUBLIC_ENQUIRY_INTRO_MAX,
  resolvePublicProfileConfig,
  resolvePublicProfileBanner,
  PUBLIC_BANNER_MODES,
  PUBLIC_BANNER_GRADIENTS,
};
