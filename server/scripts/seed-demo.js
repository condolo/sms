/* ============================================================
   Msingi — Demo School Seed Script
   Creates / refreshes the `demo` school with users for every
   role so visitors can explore the platform at demo.msingi.io

   Idempotent: safe to run on every server start.
   Runs after DB connection is confirmed.

   Demo credentials (all roles):
     admin@demo.msingi.io      / Demo2025!  — Admin
     principal@demo.msingi.io  / Demo2025!  — Deputy Principal
     teacher@demo.msingi.io    / Demo2025!  — Teacher
     finance@demo.msingi.io    / Demo2025!  — Finance Officer
     parent@demo.msingi.io     / Demo2025!  — Parent / Guardian
     student@demo.msingi.io    / Demo2025!  — Student
   ============================================================ */
const mongoose = require('mongoose');
const bcrypt   = require('bcryptjs');

const DEMO_SLUG     = 'demo';
const DEMO_PASSWORD = 'Demo2025!';
const { seedDemoData } = require('./seed-demo-data');
const { seedMobileScenarios } = require('./seed-demo-scenarios');

// Was a locally duplicated copy of this factory, missing the `id: false`
// schema option the canonical one (server/utils/model.js) carries. Found
// live, the hard way: seedDemo() runs first thing at every server start —
// before any HTTP route ever touches a given collection name — so its
// schema (missing id:false) won the mongoose.models[name] cache race for
// 'academic_years' specifically (nothing else reaches that collection
// this early), silently discarding every real `id: uuidv4()` any later
// route tried to set on a new academic year for the rest of that
// process's life — reproduced directly: a fresh, isolated schema without
// id:false really does drop a UUID id field on .create(), because
// Mongoose's own default `id` virtual (undisabled) intercepts the
// assignment before strict:false's arbitrary-path storage gets it.
// Using the one shared factory everywhere removes the drift entirely
// instead of just matching its options by hand a second time.
const { _model } = require('../utils/model');
const { MODULE_KEYS } = require('../config/moduleRegistry');
const { ROLE_DEFAULTS } = require('../utils/repairPermissions');
const { withFinanceSubGrants } = require('../middleware/explicit-sub');

/* ── Users to provision ── */
const DEMO_USERS = [
  { id: 'u_demo_admin',      name: 'Demo Admin',          email: 'admin@demo.msingi.io',      role: 'admin'            },
  { id: 'u_demo_principal',  name: 'Demo Principal',      email: 'principal@demo.msingi.io',  role: 'deputy_principal' },
  { id: 'u_demo_teacher',    name: 'Demo Teacher',        email: 'teacher@demo.msingi.io',    role: 'teacher'          },
  { id: 'u_demo_finance',    name: 'Demo Finance',        email: 'finance@demo.msingi.io',    role: 'finance'          },
  { id: 'u_demo_parent',     name: 'Demo Parent',         email: 'parent@demo.msingi.io',     role: 'parent'           },
  { id: 'u_demo_student',    name: 'Demo Student',        email: null,                         role: 'student',  username: 'demo-student', studentId: 'std_demo_1' },
];

async function seedDemo() {
  if (process.env.NODE_ENV === 'production' && !process.env.ALLOW_DEMO_SEED) {
    console.log('[seed-demo] Skipped — NODE_ENV=production. Set ALLOW_DEMO_SEED=1 to force.');
    return;
  }
  if (!mongoose.connection || mongoose.connection.readyState !== 1) {
    console.warn('[seed-demo] DB not connected — skipping.');
    return;
  }

  const School = _model('schools');
  const User   = _model('users');
  const AY     = _model('academic_years');
  const Perm   = _model('role_permissions');
  const Sec    = _model('sections');

  const now       = new Date().toISOString();
  const trialEnds = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString();
  const schoolId  = 'sch_demo';

  /* ── 1. Upsert demo school — ALWAYS force enterprise via $set ── */
  await School.updateOne({ slug: DEMO_SLUG }, {
    $set: {
      id: schoolId, slug: DEMO_SLUG,
      name: 'Msingi Demo School', shortName: 'Demo',
      tagline: 'Every child seen, every term',
      type: 'private', country: 'Kenya', city: 'Nairobi',
      plan: 'family', addOns: [], isActive: true, status: 'active',
      /* The shared template is PERMANENT and is NOT a demo tenant. It is
         the school every demo tenant is cloned from
         (services/demoService.js provisionDemo), it carries no expiresAt,
         and the platform refuses to delete it — so `isDemo` must stay
         falsy here.

         Setting it true (as this file briefly did) put the template into
         the demo LIFECYCLE: one operator call to
         POST /api/platform/schools/sch_demo/extend-demo wrote expiresAt
         onto it, middleware/tenant.js then answered 403 DEMO_EXPIRED to
         every demo-school request, and 30 days later sweep()'s purge
         deleted the entire demo school — irreversible, and nothing
         refills it. It also removed the template from the nightly backup
         set (utils/backup-cron.js:129, scripts/check-backups.js:25 both
         select isDemo: {$ne: true}).

         Suppression of the template's outbound mail is NOT lost: it is
         matched by its SLUG (utils/demo.js isDemoSchoolDoc), which
         seed-demo.js writes below and onboard.js/platform.js keep unique
         and reserved. The flag is what would have made it a tenant. */
      isDemo: false,
      curriculum: ['cbc', 'cambridge'], sections: ['primary', 'secondary'],
      primaryColor: '#4f46e5', accentColor: '#7c3aed',
      trialEnds, currency: 'KES', currencySymbol: 'KSh',
      timezone: 'Africa/Nairobi',
      adminName: 'Demo Admin', adminEmail: 'admin@demo.msingi.io',
      updatedAt: now,
    },
    $setOnInsert: { createdAt: now },
  }, { upsert: true });

  /* ── 1a. Hard verification — read plan back from DB immediately ── */
  // Catches wrong-document matches, auth errors, or silent write failures
  const saved = await School.findOne({ slug: DEMO_SLUG }).lean();
  if (!saved) {
    throw new Error(`CRITICAL: demo school document not found after upsert (slug='${DEMO_SLUG}')`);
  }
  if (saved.plan !== 'family') {
    throw new Error(
      `CRITICAL: demo school plan is '${saved.plan}' after upsert — expected 'family'. ` +
      `DB schoolId: '${saved.id}'. This means the $set did not persist — check MongoDB write concern.`
    );
  }
  console.log(`[seed-demo] ✅ Plan verified: '${saved.plan}' (schoolId: ${saved.id})`);

  /* ── 1b. Invalidate plan cache — no try/catch, must succeed ── */
  // plan.js is always required by route files before seedDemo() runs, so this is always available
  const { invalidatePlanCache } = require('../middleware/plan');
  invalidatePlanCache(schoolId);
  console.log(`[seed-demo] ✅ Plan cache cleared — '${saved.plan}' plan is live immediately`);

  /* ── 2. Hash the shared demo password once ── */
  const hashed = await bcrypt.hash(DEMO_PASSWORD, 10);

  /* ── 3. Upsert each demo user ── */
  await Promise.all(DEMO_USERS.map(u => {
    const fields = {
      id: u.id, schoolId, name: u.name,
      password: hashed,
      role: u.role, primaryRole: u.role, roles: [u.role],
      isActive: true, mustChangePassword: false,
      passwordChangedAt: now, updatedAt: now,
    };
    // Only set email if provided — student users log in by username, not email
    if (u.email)     fields.email     = u.email;
    if (u.username)  fields.username  = u.username;
    if (u.studentId) fields.studentId = u.studentId;
    return User.updateOne({ id: u.id }, {
      $set: fields,
      $setOnInsert: { createdAt: now },
    }, { upsert: true });
  }));
  console.log(`[seed-demo] ✅ ${DEMO_USERS.length} demo users provisioned`);

  /* ── 4. Academic year ── */
  const year = new Date().getFullYear();
  await AY.updateOne({ id: `ay_${schoolId}_${year}` }, {
    $set: {
      id: `ay_${schoolId}_${year}`, schoolId,
      name: `${year}–${year + 1}`, isCurrent: true,
      startDate: `${year}-01-01`, endDate: `${year}-12-31`,
      terms: [
        { id: 't1_demo', name: 'Term 1', startDate: `${year}-01-08`, endDate: `${year}-04-05`, isCurrent: false },
        { id: 't2_demo', name: 'Term 2', startDate: `${year}-04-28`, endDate: `${year}-08-09`, isCurrent: true  },
        { id: 't3_demo', name: 'Term 3', startDate: `${year}-09-01`, endDate: `${year}-11-30`, isCurrent: false },
      ],
    }
  }, { upsert: true });

  /* ── 5. Sections ── */
  const SECTIONS = [
    { key: 'primary',   name: 'Primary',   color: '#3b82f6', code: 'PRI', order: 1 },
    { key: 'secondary', name: 'Secondary', color: '#8b5cf6', code: 'SEC', order: 2 },
  ];
  await Promise.all(SECTIONS.map(s =>
    Sec.updateOne({ id: `sec_${s.key}_${schoolId}` }, {
      $set: { id: `sec_${s.key}_${schoolId}`, schoolId, sectionHeadId: null, ...s }
    }, { upsert: true })
  ));

  /* ── 6. Role permissions ── */
  const FULL = ['read', 'create', 'update', 'delete'];
  const RCU  = ['read', 'create', 'update'];
  const R    = ['read'];

  /* The admin row is derived from the canonical module registry rather than
     a hand-maintained list: a hardcoded list silently drifts behind new
     modules (analytics, library, transport, hostel, medical, inventory,
     growth_profile, elearning…), leaving the demo admin 403ing on whole
     sections of its own dashboard. `hr` additionally carries
     'manage_workflow', matching repairPermissions.js's admin default —
     without it Settings → HR approval-workflow config disappears. */
  const adminPerms = Object.fromEntries(MODULE_KEYS.map(m => [m, FULL]));
  adminPerms.hr = [...FULL, 'manage_workflow'];

  /* Demo users must be able to explore the whole product, so each role's
     grant set is the canonical server default (repairPermissions.js
     ROLE_DEFAULTS — the same source onboard.js is tested against) with the
     demo-specific extras below layered on top. Those extras never remove a
     canonical module, they only add demo conveniences, so a new module can
     never leave a demo portal 403ing again. */
  const canonical = (role, demoOverrides) => ({ ...(ROLE_DEFAULTS[role] || {}), ...demoOverrides });

  const PERMS = {
    admin: adminPerms,
    deputy_principal: canonical('deputy_principal', {
      students: R, teachers: R, classes: RCU, attendance: RCU, finance: R, behaviour: RCU,
      exams: RCU, grades: RCU, admissions: R, timetable: RCU, messages: RCU, settings: R,
      assessment: RCU, report_cards: RCU, lessons: FULL, analytics: R, events: R,
    }),
    // classes/events create are demo-only: they let the teacher persona walk the
    // mobile Create Event / Create Class flows. Real schools grant these themselves.
    teacher: canonical('teacher', {
      students: R, teachers: R, classes: ['read', 'create'], attendance: RCU, finance: [], behaviour: RCU,
      exams: RCU, grades: RCU, admissions: [], timetable: R, messages: RCU, settings: [],
      assessment: RCU, report_cards: R, lessons: FULL, events: ['read', 'create'],
    }),
    finance: canonical('finance', {
      students: R, teachers: [], classes: [], attendance: [], finance: FULL, behaviour: [],
      exams: [], grades: [], admissions: R, timetable: [], messages: R, settings: [],
      assessment: [], report_cards: [], events: R,
    }),
    parent: canonical('parent', {
      students: R, teachers: [], classes: [], attendance: R, finance: R, behaviour: R,
      exams: [], grades: R, admissions: [], timetable: R, messages: RCU, settings: [],
      assessment: R, report_cards: R, lessons: R, events: R,
    }),
    student: canonical('student', {
      students: R, teachers: [], classes: R, attendance: R, finance: R, behaviour: R,
      exams: R, grades: R, admissions: [], timetable: R, messages: RCU, settings: [],
      assessment: R, report_cards: R, lessons: R, events: R,
    }),
  };

  await Promise.all(Object.entries(PERMS).map(([roleKey, permissions]) =>
    Perm.updateOne({ id: `rp_${roleKey}_${schoolId}` }, {
      // Run the same derivation onboarding uses (middleware/explicit-sub.js):
      // a role that holds `finance: ['read','create']` must also carry
      // finance__term_billing, or the explicit checks refuse it. Without this
      // the demo seed rewrote the whole permissions object on every boot and
      // silently deleted the sub-grants the startup backfill had just added —
      // so a restart put Term Billing back behind a 403 every time.
      $set: { id: `rp_${roleKey}_${schoolId}`, schoolId, roleKey, permissions: withFinanceSubGrants(permissions) },
    }, { upsert: true })
  ));

  console.log('[seed-demo] ✅ Demo school fully provisioned — plan: family');

  // Seed realistic demo data (students, teachers, behaviour, finance, timetable, admissions)
  await seedDemoData();

  /* ── Link demo student & parent users to real student records ── */
  try {
    const Students = _model('students');
    const firstStudent = await Students.findOne({ schoolId }).sort({ admissionNumber: 1 }).lean();
    if (firstStudent) {
      // Student demo user: link studentId — keep username as 'demo-student' (quick-login alias)
      await User.updateOne({ id: 'u_demo_student' }, {
        $set: {
          studentId: firstStudent.id,
          username:  'demo-student',  // fixed alias — quick-login always sends this
          email:     null,            // student logins use username not email
        },
      });
      // Parent demo user: link to first student
      await User.updateOne({ id: 'u_demo_parent' }, {
        $set: {
          studentIds: [firstStudent.id],
          guardianOf: [firstStudent.id],
        },
      });
      // Mark student record as having portal accounts
      await Students.updateOne({ id: firstStudent.id }, {
        $set: { hasPortalAccount: true, hasParentAccount: true },
      });
      console.log(`[seed-demo] ✅ Portal accounts linked — student: ${firstStudent.admissionNumber} (login alias: demo-student)`);
    }
  } catch (err) {
    console.warn('[seed-demo] Portal account linking failed:', err.message);
  }

  /* ── Mobile test scenarios — MUST run last ──
     Overwrites which student `demo-student` / `parent@demo.msingi.io` point
     at, so it has to land after the dynamic link above. Adds the accounts
     and the weekly-snapshot / messages / lesson-coverage rows the mobile app
     branches on. See DEMO-SCENARIOS.md for the persona login sheet. */
  await seedMobileScenarios();
}

module.exports = { seedDemo };
