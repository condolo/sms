/* ============================================================
   Demo tenant helpers — shared constants and small utilities.

   A demo tenant is a real school document with `isDemo: true` and an
   `expiresAt` date. Everything (auth, middleware, sweep, platform console)
   reads these two fields rather than a separate collection, so a demo
   converts to a paid tenant by clearing the flag — no data move.

   `isDemoSchoolDoc` below is THE one implementation of "is this school a
   demo?" — every module requires it from here instead of writing its own
   copy. Five separate copies existed and drifted apart; see the comment
   above the function for the rule and the reason it is deliberately narrow.
   ============================================================ */
'use strict';

const crypto = require('crypto');
const { _model } = require('./model');
const { appUrl } = require('./app-url');

const TRIAL_DAYS         = Math.max(1, parseInt(process.env.DEMO_TRIAL_DAYS || '7', 10));
const EXTENSION_DAYS     = Math.max(1, parseInt(process.env.DEMO_EXTENSION_DAYS || '7', 10));
const MAX_EXTENSIONS     = Math.max(0, parseInt(process.env.DEMO_MAX_EXTENSIONS || '2', 10));
const PURGE_AFTER_DAYS   = Math.max(1, parseInt(process.env.DEMO_PURGE_AFTER_DAYS || '30', 10));
/* The shared demo template's slug. seed-demo.js has always written it,
   and auth.js already special-cased it in three places — but the email
   sandbox (utils/demo.js -> utils/email.js) and the crons did not, so the
   shared template was never suppressed and sent real mail through the
   platform sender (25 emails in production before Zoho blocked it).

   NOTE: deliberately NOT matched by `id`. Making the template's ID part of
   the demo rule is what makes the rule able to blackhole a REAL school:
   the id was read from DEMO_TEMPLATE_SCHOOL_ID, an env var, so one
   deployment that pointed it at a live school silently excluded that
   school from email, snapshots, invoices and push. The slug is written by
   seed-demo.js, reserved by onboard.js and enforced unique by
   platform.js — it cannot be repurposed the way an id can. */
const DEMO_SLUG = 'demo';

/* Password alphabet avoids 0/O/1/l/I so credentials survive being read
   aloud or retyped from an email. 14 chars ≈ 83 bits of entropy. */
const PASSWORD_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%';

function generatePassword(length = 14) {
  const bytes = crypto.randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i += 1) out += PASSWORD_ALPHABET[bytes[i] % PASSWORD_ALPHABET.length];
  return out;
}

function shortId(length = 6) {
  return crypto.randomBytes(16).toString('hex').slice(0, length);
}

function slugifySchool(name) {
  return String(name || 'school')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .slice(0, 28) || 'school';
}

function makeDemoSlug(name) {
  return `demo-${slugifySchool(name)}-${shortId(4)}`;
}

function addDays(date, days) {
  const d = new Date(date);
  d.setDate(d.getDate() + days);
  return d;
}

/* ── THE canonical "is this school a demo?" rule ──────────────────
   There were five copies of this question in the codebase (utils/demo.js,
   routes/auth.js in five places, middleware/tenant.js, plan-cron.js,
   weekly-snapshot-cron.js) and they drifted apart. This is the only one
   now: every caller requires this file instead of re-implementing the
   expression. `demo-suppression.test.js` pins the rule AND pins that
   auth.js delegates to it, so a sixth copy cannot appear quietly.

   The rule is deliberately NARROW: the isDemo flag, or the shared demo
   template's slug. An `id === DEMO_TEMPLATE_SCHOOL_ID` clause used to sit
   here as well; it is gone, because DEMO_TEMPLATE_SCHOOL_ID is an env var
   and a deployment that pointed it at a real school would have silently
   blackholed that school from email, snapshots, invoices and push. */
function isDemoSchoolDoc(school) {
  return !!(school && (school.isDemo || school.slug === DEMO_SLUG));
}

/* ── The shared demo TEMPLATE ────────────────────────────────────
   `sch_demo` / slug `demo` is not a tenant: it is the school every demo
   tenant is cloned FROM (demoService.provisionDemo), seed-demo.js
   recreates it on every boot, and platform.js refuses to delete it. It
   is permanent by design, so it must NEVER become eligible for the demo
   lifecycle — no expiresAt, no demoExpired, no purge. Every lifecycle
   entry point (extend / expire / sweep / purge) excludes it. */
function isSharedDemoTemplate(doc) {
  return !!(doc && doc.slug === DEMO_SLUG);
}

/* Mongo filter: "a school that is NOT the shared template". $nor rather
   than `{slug: {$ne: 'demo'}}` so a document with no slug at all is not
   dragged in. */
function notSharedDemoTemplateFilter() {
  return { $nor: [{ slug: DEMO_SLUG }] };
}

/* Mongo filter: "a school that is NOT a demo" - the exact negation of
   isDemoSchoolDoc(), for the places that must EXCLUDE demos with a
   query rather than with a document. Four files hand-rolled this filter
   with slightly different rules (one of them did not exclude clones at
   all), and a query that disagrees with the document rule is how a demo
   tenant ends up in a production list. $nor rather than
   {isDemo:{$ne:true},slug:{$ne:'demo'}} so a document with no slug at
   all is not dragged in and a document with isDemo:false is not
   excluded by the $ne form. */
function notDemoSchoolFilter() {
  return { $nor: [{ isDemo: true }, { slug: DEMO_SLUG }] };
}
/* Mongo filter for the demo-lifecycle sweep: a demo TENANT, which the
   shared template is not. Built from DEMO_SLUG - the same constant the
   doc-level predicate above uses - so the query and the document can
   never disagree about what a demo is. */
function demoLifecycleFilter() {
  return { isDemo: true, ...notSharedDemoTemplateFilter() };
}

function daysLeft(school) {
  if (!school?.expiresAt) return null;
  return Math.ceil((new Date(school.expiresAt).getTime() - Date.now()) / 86400000);
}

/* The shared template never expires. It matches isDemoSchoolDoc (its slug
   is `demo`) and some deployments have already written an expiresAt onto
   it, so both predicates refuse it explicitly rather than relying on the
   field being absent — a template treated as expired would 403 DEMO_EXPIRED
   every demo-school request, and a template treated as purge-due would be
   deleted 30 days later. */
function isExpired(school) {
  if (isSharedDemoTemplate(school)) return false;
  return isDemoSchoolDoc(school) && school.expiresAt && new Date(school.expiresAt) < new Date();
}

function isPurgeDue(school) {
  if (isSharedDemoTemplate(school)) return false;
  if (!isDemoSchoolDoc(school) || !school.expiresAt) return false;
  return addDays(new Date(school.expiresAt), PURGE_AFTER_DAYS) < new Date();
}

/* Small cache: demo checks run inside email sending and every authenticated
   request, which can be hot. 30s is plenty for a flag that changes at most
   daily. */
const _demoCache = new Map(); // schoolId -> { isDemo, expiresAt, known, at }
const DEMO_CACHE_TTL = 30 * 1000;

/* `known` is the difference between "this school is NOT a demo" and "we
   could not find out". The two used to be the same value ({isDemo:false}),
   which made every consumer FAIL OPEN — including the email sandbox, where
   a transient `schools` read failure meant the shared demo template was
   allowed to send real platform mail. */
async function getDemoState(schoolId) {
  if (!schoolId) return { isDemo: false, slug: null, expiresAt: null, known: true, at: Date.now() };
  const hit = _demoCache.get(schoolId);
  if (hit && Date.now() - hit.at < DEMO_CACHE_TTL) return hit;
  try {
    const doc = await _model('schools').findOne({ id: schoolId }, { isDemo: 1, slug: 1, expiresAt: 1 }).lean();
    /* The slug travels with the state because the shared TEMPLATE is
       identified by its slug and NOT by its flag - it is written with
       isDemo:false. Without the slug a consumer cannot tell "this is
       the permanent template" from "this is an ordinary school", which
       is how the template ended up able to expire. */
    const state = {
      isDemo: isDemoSchoolDoc(doc),
      slug: doc?.slug || null,
      expiresAt: doc?.expiresAt || null,
      known: true,
      at: Date.now(),
    };
    _demoCache.set(schoolId, state);
    return state;
  } catch (err) {
    console.error(`[demo] Could not read the demo state for ${schoolId}: ${err.message}`);
    /* The slug is unknown here, so it is null - the state SHAPE is the
       same on every path, and `known:false` is what tells a consumer
       this answer is not an answer. */
    return { isDemo: false, slug: null, expiresAt: null, known: false, at: Date.now() };
  }
}

async function isDemoSchool(schoolId) {
  return (await getDemoState(schoolId)).isDemo;
}

/* ── The mail-sandbox decision, as a TRI-STATE ────────────────────
   "Should this school's outbound mail be suppressed?"

   There is no honest two-valued answer: a school document that cannot be
   read is neither "a demo" nor "not a demo". Collapsing the two is how the
   sandbox ended up failing OPEN — the catch above used to return
   {isDemo:false}, and utils/email.js read that as "send it".

     ALLOW     — confirmed not a demo. Send.
     SUPPRESS  — confirmed a demo (or the shared template). Do not send.
     UNKNOWN   — the school could not be read. DO NOT SEND: an unverifiable
                 sender must not become a bypass.

   `schoolId` absent means platform-level mail (5xx alerts, registration,
   prospect outreach), which carries no school and must keep working —
   that is ALLOW, not UNKNOWN. */
const DEMO_SANDBOX = { ALLOW: 'allow', SUPPRESS: 'suppress', UNKNOWN: 'unknown' };

async function demoSandboxVerdict(schoolId) {
  if (!schoolId) return DEMO_SANDBOX.ALLOW;
  const state = await getDemoState(schoolId);
  if (!state.known) return DEMO_SANDBOX.UNKNOWN;
  return state.isDemo ? DEMO_SANDBOX.SUPPRESS : DEMO_SANDBOX.ALLOW;
}
/* Fails closed, in words, for callers that must not send. A demo tenant
   MUST suppress; a school that cannot be read MUST also suppress (the
   safe default when the answer is unavailable); only a confirmed
   ordinary school is allowed. */
async function demoSandboxAllows(schoolId) {
  return (await demoSandboxVerdict(schoolId)) !== DEMO_SANDBOX.ALLOW
    ? false
    : true;
}

/* The three states, named. known:false means the school's record
   could not be read - which is NOT the same as "not a demo", and NOT the
   same as "expired". A caller that must decide something security-
   relevant has to be able to tell them apart, so the unreadable case
   gets its own predicate instead of being folded into the expired one. */
function isDemoStateUnverifiable(state) {
  return !!(state && state.known === false);
}

function isDemoStateExpired(state) {
  /* The shared TEMPLATE never expires. It is identified by its slug,
     not by its flag (it is written isDemo:false), so a state that
     carries the template's slug is refused here - otherwise a template
     that somehow acquired an expiresAt would lock the whole demo
     tenant out, with no code path to reopen it. */
  if (!state) return false;
  if (state.slug === DEMO_SLUG) return false;
  return !!(state.isDemo && state.expiresAt && new Date(state.expiresAt) < new Date());
}

function invalidateDemoCache(schoolId) {
  if (schoolId) _demoCache.delete(schoolId);
  else _demoCache.clear();
}

function loginUrlFor(slug) {
  /* The shared base URL, not a local copy. This used to fall back to
     'http://localhost:3005' while every other module fell back to the
     real site — so a deployment missing APP_URL would have emailed demo
     tenants a link that only resolves on the server itself. */
  return `${appUrl()}/login?school=${encodeURIComponent(slug)}`;
}

/* Role logins created for every demo tenant. One shared password per
   tenant (never a global one), so the email can list every role without
   exploding into six different secrets. */
const DEMO_ROLE_LOGINS = [
  { key: 'admin',            username: 'admin',    label: 'Administrator',        role: 'admin' },
  { key: 'deputy_principal', username: 'principal', label: 'Deputy Principal',    role: 'deputy_principal' },
  { key: 'teacher',          username: 'teacher',  label: 'Teacher',              role: 'teacher' },
  { key: 'finance',          username: 'finance',  label: 'Finance Officer',      role: 'finance' },
  { key: 'parent',           username: 'parent',   label: 'Parent / Guardian',    role: 'parent' },
  { key: 'student',          username: 'student',  label: 'Student',              role: 'student' },
];

module.exports = {
  TRIAL_DAYS,
  EXTENSION_DAYS,
  MAX_EXTENSIONS,
  PURGE_AFTER_DAYS,
  DEMO_SLUG,
  DEMO_ROLE_LOGINS,
  generatePassword,
  shortId,
  slugifySchool,
  makeDemoSlug,
  addDays,
  /* The canonical demo rule. THE ONLY implementation — every other
     module requires this instead of writing its own. */
  isDemoSchoolDoc,
  isSharedDemoTemplate,
  notSharedDemoTemplateFilter,
  notDemoSchoolFilter,
  demoLifecycleFilter,
  isExpired,
  isPurgeDue,
  daysLeft,
  isDemoSchool,
  getDemoState,
  isDemoStateExpired,
  isDemoStateUnverifiable,
  /* The tri-state the mail sandbox must consume. `isDemoSchool` (boolean)
     is kept for the callers that only need the positive case and can
     afford to fail open; anything that may SEND real mail must use
     demoSandboxVerdict / demoSandboxAllows, which fail CLOSED. */
  DEMO_SANDBOX,
  demoSandboxVerdict,
  demoSandboxAllows,
  invalidateDemoCache,
  loginUrlFor,
};
