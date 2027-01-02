/* ============================================================
   Msingi — /api/lessons   (Lessons & Syllabus Tracker)
   Live curriculum coverage tracking per teacher per class.

   Collections:
     syllabus_topics   — shared curriculum per subject (schoolId + subjectId + academicYear)
     lesson_coverage   — per-teacher-per-class coverage records

   Plan:  standard
   RBAC:  lessons:{read, create, update, delete}

   Key design decisions:
   • Topics are SHARED per subject — any teacher of Maths sees the same
     curriculum. Creating/editing a topic is visible to all teachers of
     that subject in the school.
   • Coverage is PER TEACHER PER CLASS — each teacher independently marks
     what they have covered for each of their assigned classes.
   • Co-teacher sync: when teacher A covers a topic for class X, teacher B
     of the same subject + class X also sees it as covered (shared coverage
     for the same class-subject pair).
   • Copy from colleague: copy another teacher's topics for the same subject.
   ============================================================ */
'use strict';

const express         = require('express');
const { z }           = require('zod');
const { patchOf } = require('../utils/zod-patch');
const { csvCell } = require('../utils/csv');
const { v4: uuidv4 }  = require('uuid');

const { authMiddleware }  = require('../middleware/auth');
const { moduleGate }     = require('../middleware/module-gate');
const { scopeMiddleware } = require('../middleware/scopeMiddleware');
const ScopeEngine         = require('../utils/scopeEngine');
const { rbac, hasPermission, hasExplicitSubGrant } = require('../middleware/rbac');
const { planGate }       = require('../middleware/plan');
const { _model }         = require('../utils/model');
const { tenantModel, tenantContext } = require('../utils/tenant-model');
const { teacherIdForms } = require('../utils/teacher-id-forms');
const { timetableReaderFor } = require('../utils/timetable-publish');
const { ok, created, paginate, parsePagination, E, fail } = require('../utils/response');
const { resolveAcademicPeriod } = require('../utils/academic-period');
const { resolveTeacher } = require('../utils/resolveTeacher');
const { coverageStreamFilter, leafProgress } = require('../utils/topic-coverage');
const { buildCoverageReport, findAssignments: findCoverageAssignments, toCsv: coverageCsv, renderCoverageHtml, renderCoveragePdf } = require('../utils/coverage-report');
const { htmlToPdfBufferOrFallback } = require('../utils/html-to-pdf');
const AuditService = require('../services/audit');
const { extractDocxRows, extractLessonBlocks } = require('../utils/lesson-plan-docx-parser');
const { extractCsvLessonBlocks } = require('../utils/lesson-plan-csv-parser');
const {
  getTopicAndSubtopic, resolveLessonDate, matchByName,
  resolveStreamFromAssignments, computeContentHash,
} = require('../utils/lesson-plan-import-resolver');

const router = express.Router();
const PLAN   = planGate('lessons');
const MODGATE = moduleGate('lessons');

/* ── Role helpers ────────────────────────────────────────────── */
// 'acting_deputy'/'head_of_school' are teacher.extraRoles responsibility
// tags (see server/config/staffResponsibilities.js), not real account
// roles — listed explicitly alongside the real 'deputy'/'deputy_principal'/
// 'principal' role keys so a teacher tagged with that responsibility
// keeps the same admin-level lessons access as before those tag values
// were renamed off of the exact strings SYSTEM_ROLES uses.
const MANAGE_ROLES = new Set(['superadmin', 'admin', 'deputy_principal', 'principal', 'section_head', 'teacher', 'hod', 'deputy', 'acting_deputy', 'head_of_school']);

function _eff(req) {
  const role       = req.jwtUser?.role       ?? '';
  const roles      = req.jwtUser?.roles      ?? [];
  const extraRoles = req.jwtUser?.extraRoles ?? [];
  return new Set([role, ...roles, ...extraRoles]);
}

function isTeacher(req) {
  const eff = _eff(req);
  return eff.has('teacher') || eff.has('hod');
}

function isAdmin(req) {
  const eff = _eff(req);
  return eff.has('admin') || eff.has('superadmin') || eff.has('principal') || eff.has('deputy') || eff.has('deputy_principal')
    || eff.has('acting_deputy') || eff.has('head_of_school'); // extraRoles responsibility tags — see MANAGE_ROLES comment above
}

function isHodOrAdmin(req) {
  const eff = _eff(req);
  return isAdmin(req) || eff.has('hod') || eff.has('section_head');
}

/* Settings → Lesson Plan → "Manage All Lesson Plans (any teacher)" (lessons__plans_all),
   v5.298.0. v5.279.0 added this row but wired it only into the old
   routes/lesson-plans.js, which no screen called; here, the live plan routes, it
   was never checked, so ticking it changed nothing. Strict (no fallback to the
   general Lessons grant): View sees every teacher's plans and the Overview,
   Edit changes them, Delete deletes them. The leadership roles above keep their
   access by role exactly as before. Resolved once per request. */
function _plansAllGrant(req) {
  if (!req._plansAllGrant) {
    // Started inside .then() so a lookup that throws synchronously also lands in
    // .catch and degrades to "no grant", never a 500 on a teacher's own plans.
    req._plansAllGrant = Promise.resolve()
      .then(() => Promise.all(['read', 'update', 'delete']
        .map(a => hasExplicitSubGrant(req, 'lessons', 'plans_all', a))))
      .then(([read, update, del]) => ({ read: read || update || del, update, delete: del }))
      .catch(err => {
        console.error('[lessons] plans_all check failed:', err.message);
        return { read: false, update: false, delete: false };
      });
  }
  return req._plansAllGrant;
}
async function _canSeeAllPlans(req)    { return isHodOrAdmin(req) || (await _plansAllGrant(req)).read; }
async function _canEditAllPlans(req)   { return isAdmin(req)      || (await _plansAllGrant(req)).update; }
async function _canDeleteAllPlans(req) { return isAdmin(req)      || (await _plansAllGrant(req)).delete; }

/* ── Validation ─────────────────────────────────────────────── */
const SubtopicSchema = z.object({
  id:    z.string().optional(),
  title: z.string().min(1).max(200).trim(),
  order: z.number().int().min(0).default(0),
});

const TopicSchema = z.object({
  // Class scoping (2026-09): a real teacher report — updating "English"
  // topics for a Year 7 stream made them immediately visible as ready-to-
  // teach in Year 8 too. Root cause confirmed against real data: topics
  // were scoped ONLY by {subjectId, academicYear} — "English" is a
  // single subject record shared by every grade that teaches it, so its
  // topics were never separated by class in the first place; this was
  // never related to the lessonPlanSharing toggle (confirmed unset for
  // every real school). classId is now required for every NEW topic.
  // Existing (pre-migration) topics keep classId unset rather than being
  // force-migrated — GET /topics and GET /coverage treat an unset classId
  // as "legacy, still shown for every class" so nothing a real school
  // already relies on disappears; only newly created topics are actually
  // scoped, and an existing topic can be assigned a class later via PUT.
  classId:      z.string().min(1),
  // Security Baseline Register (2026-09-30) — POST/PUT /topics had no
  // class-ownership check at all, unlike GET /topics and GET /coverage
  // (which already run ScopeEngine.isClassInScope): any account with the
  // coarse lessons:create/update permission could write a topic for ANY
  // class in the school, not just one they actually teach. streamId is
  // never persisted on the topic (topics have no per-stream identity —
  // see the module header) — it exists purely so a stream-only-scoped
  // teacher (no whole-class grant) is correctly recognized as in-scope
  // for their own stream, the same streamAware check GET /coverage and
  // POST /coverage already rely on.
  // null is what a whole-class assignment (no stream) sends back from
  // GET /my-classes; it means "no stream", the same as omitting it.
  streamId:     z.string().nullish().transform(v => v || undefined),
  subjectId:    z.string().min(1),
  subjectName:  z.string().max(200).trim().optional(),
  academicYear: z.string().max(20).trim().optional(),
  title:        z.string().min(1).max(300).trim(),
  description:  z.string().max(1000).trim().optional(),
  order:        z.number().int().min(0).default(0),
  subtopics:    z.array(SubtopicSchema).optional().default([]),
});

const CoverageSchema = z.object({
  teacherId:    z.string().optional(),   // admin can submit on behalf
  classId:      z.string().min(1),
  // Set only when the submitting teacher's assignment for this class-
  // subject is stream-scoped (a subject taught separately per stream —
  // see teaching-assignments.js). Omitted, coverage stays shared across
  // the whole class exactly as before this field existed.
  streamId:     z.string().optional(),
  subjectId:    z.string().min(1),
  topicId:      z.string().min(1),       // syllabus_topics.id
  subtopicId:   z.string().optional(),   // id within topic.subtopics
  coveredAt:    z.string().optional(),   // ISO date — defaults to now
  notes:        z.string().max(500).trim().optional(),
  // Per-student coverage (v5.277.0). Omitted = the whole class/stream, as
  // always. Given = covered only for these students (one record each).
  studentIds:   z.array(z.string().min(1)).max(300).optional(),
});

/* Requested by Trinitas + Trinity (2026-09): a real, per-lesson lesson-plan
   document — Topic/Subtopic picked from this same subject's syllabus_topics
   (a subject with none yet cannot be planned for, by construction, since
   topicId is required and validated against a real topic below), plus
   differentiation/assessment/homework/reflection. Distinct from — and
   never auto-linked to — lesson_coverage: a plan is what a teacher intends
   to teach, coverage is what's actually been taught; conflating the two
   would let planning a future lesson silently mark it "covered" today. */
const LessonPlanSchema = z.object({
  teacherId:   z.string().optional(),   // admin can submit on behalf, same as CoverageSchema
  classId:     z.string().min(1),
  streamId:    z.string().optional(),   // stream-scoped planning — see _streamFilterPart
  subjectId:   z.string().min(1),
  date:        z.string().min(1),       // ISO date ('YYYY-MM-DD') of this specific lesson
  academicYearId: z.string().optional(),
  termId:         z.string().optional(),
  topicId:     z.string().min(1),
  subtopicId:  z.string().optional(),
  objectives:  z.string().max(2000).trim().optional().default(''),
  activities:  z.string().max(5000).trim().optional().default(''), // 5000 since v5.312.0 (was 2000)
  resources:   z.string().max(1000).trim().optional().default(''),
  remarks:     z.string().max(1000).trim().optional().default(''),
  differentiation: z.object({
    low:    z.string().max(1000).trim().optional().default(''),
    middle: z.string().max(1000).trim().optional().default(''),
    high:   z.string().max(1000).trim().optional().default(''),
  }).optional().default({ low: '', middle: '', high: '' }),
  assessment:  z.string().max(2000).trim().optional().default(''),
  homework:    z.string().max(1000).trim().optional().default(''),
  // Filled in after the lesson is actually taught — by the subject teacher
  // only (see PUT /plans/:id's ownership check), so it's fine for this to
  // arrive empty on create and be filled in later via update.
  reflection:  z.object({
    wentWell:    z.string().max(1000).trim().optional().default(''),
    betterIf:    z.string().max(1000).trim().optional().default(''),
    improvement: z.string().max(1000).trim().optional().default(''),
  }).optional().default({ wentWell: '', betterIf: '', improvement: '' }),
  // Per-school custom fields (Settings → Lesson Plan → Template). Self-contained
  // — {key, label, value} rather than {key, value} looked up against the
  // CURRENT template — so a school renaming or removing a custom field
  // later never rewrites or orphans data already recorded on this specific
  // plan. The client is expected to send the label from the template it
  // just fetched; the server trusts it rather than re-resolving, the same
  // way it trusts teacherName/subjectName snapshots elsewhere in this file.
  customFields: z.array(z.object({
    key:   z.string().min(1).max(60),
    label: z.string().min(1).max(120),
    value: z.string().max(2000).trim().optional().default(''),
  })).max(20).optional().default([]),
});

// Update: every field optional, no nested defaults — a bare {} would
// otherwise inject empty differentiation/reflection objects that then blow
// away previously-saved values when merged naively. The PUT handler merges
// differentiation/reflection field-by-field against the existing doc
// instead of replacing them wholesale.
const LessonPlanUpdateSchema = z.object({
  classId:     z.string().min(1).optional(),
  streamId:    z.string().optional(),
  subjectId:   z.string().min(1).optional(),
  date:        z.string().min(1).optional(),
  academicYearId: z.string().optional(),
  termId:         z.string().optional(),
  topicId:     z.string().min(1).optional(),
  subtopicId:  z.string().optional(),
  objectives:  z.string().max(2000).trim().optional(),
  activities:  z.string().max(5000).trim().optional(),
  resources:   z.string().max(1000).trim().optional(),
  remarks:     z.string().max(1000).trim().optional(),
  differentiation: z.object({
    low:    z.string().max(1000).trim().optional(),
    middle: z.string().max(1000).trim().optional(),
    high:   z.string().max(1000).trim().optional(),
  }).partial().optional(),
  assessment:  z.string().max(2000).trim().optional(),
  homework:    z.string().max(1000).trim().optional(),
  reflection:  z.object({
    wentWell:    z.string().max(1000).trim().optional(),
    betterIf:    z.string().max(1000).trim().optional(),
    improvement: z.string().max(1000).trim().optional(),
  }).partial().optional(),
  customFields: z.array(z.object({
    key:   z.string().min(1).max(60),
    label: z.string().min(1).max(120),
    value: z.string().max(2000).trim().optional().default(''),
  })).max(20).optional(),
});

/* ═══════════════════════════════════════════════════════════════
   LESSON PLAN TEMPLATE  (per-school field customization, 2026-09)

   Requested directly, after the fixed-schema version shipped: schools
   want to enable/disable/relabel/require each built-in field, and add
   their own extra fields — configured by whoever holds the new
   lessons__template permission (Settings → Roles & Permissions →
   Lessons), not hardcoded to admin.

   BUILTIN_FIELDS is the fixed registry of the 12 content fields the
   original template already has real Zod validation, PDF rendering, and
   a dedicated document shape for (`differentiation.low` etc.) — a school
   can hide/relabel/require any of these, but never delete or rename its
   `key`/`path`, since that's what every other part of this file (and the
   PDF renderer) still reads/writes directly. CUSTOM fields, by contrast,
   have no fixed path at all — they live in the `customFields` array
   (see LessonPlanSchema above) as self-contained {key,label,value}
   triples, so removing a custom field from the template never touches
   data already recorded under it on existing plans.
   ═══════════════════════════════════════════════════════════════ */
const BUILTIN_FIELDS = [
  { key: 'objectives',              path: 'objectives',              defaultLabel: 'Lesson Objectives',       group: 'lesson' },
  { key: 'activities',              path: 'activities',              defaultLabel: 'Learning Activities',     group: 'lesson' },
  { key: 'resources',               path: 'resources',               defaultLabel: 'Resources / References',  group: 'lesson' },
  { key: 'remarks',                 path: 'remarks',                 defaultLabel: 'Remarks',                 group: 'lesson' },
  { key: 'diff_low',                path: 'differentiation.low',     defaultLabel: 'Low Ability',              group: 'differentiation' },
  { key: 'diff_middle',             path: 'differentiation.middle',  defaultLabel: 'Middle Ability',           group: 'differentiation' },
  { key: 'diff_high',               path: 'differentiation.high',    defaultLabel: 'High Ability',             group: 'differentiation' },
  { key: 'assessment',              path: 'assessment',              defaultLabel: 'Assessment & Evaluation',  group: 'assessment' },
  { key: 'homework',                path: 'homework',                defaultLabel: 'Lesson / Week Assignment', group: 'homework' },
  { key: 'reflection_went_well',    path: 'reflection.wentWell',     defaultLabel: 'What went well',           group: 'reflection' },
  { key: 'reflection_better_if',    path: 'reflection.betterIf',     defaultLabel: 'Even better if',           group: 'reflection' },
  { key: 'reflection_improvement',  path: 'reflection.improvement',  defaultLabel: 'Areas for improvement',    group: 'reflection' },
];
const BUILTIN_KEYS = new Set(BUILTIN_FIELDS.map(f => f.key));

function _defaultTemplate() {
  return {
    fields: BUILTIN_FIELDS.map((f, i) => ({
      key: f.key, path: f.path, group: f.group, builtin: true,
      label: f.defaultLabel, enabled: true, required: false, order: i,
    })),
  };
}

// Merge a school's saved template with the current BUILTIN_FIELDS registry
// — a field added to BUILTIN_FIELDS after a school last saved its template
// appears with defaults (same "backfill missing keys, never overwrite
// existing ones" discipline as _mergePerms on the client). Custom fields
// are carried through as-is; a stale builtin no longer in the registry is
// dropped (never happens today — BUILTIN_FIELDS has never shrunk — but
// keeps this correct if it ever does).
function _mergeTemplate(saved) {
  const savedFields = Array.isArray(saved?.fields) ? saved.fields : [];
  const byKey = Object.fromEntries(savedFields.map(f => [f.key, f]));
  const builtins = BUILTIN_FIELDS.map((f, i) => ({
    key: f.key, path: f.path, group: f.group, builtin: true,
    label:    byKey[f.key]?.label    ?? f.defaultLabel,
    enabled:  byKey[f.key]?.enabled  ?? true,
    required: byKey[f.key]?.required ?? false,
    order:    byKey[f.key]?.order    ?? i,
  }));
  const customs = savedFields
    .filter(f => !BUILTIN_KEYS.has(f.key))
    .map(f => ({
      key: f.key, path: null, group: 'custom', builtin: false,
      label: f.label, enabled: f.enabled !== false, required: !!f.required,
      order: f.order ?? 999,
    }));
  return { fields: [...builtins, ...customs].sort((a, b) => a.order - b.order) };
}

const TemplateFieldSchema = z.object({
  key:      z.string().min(1).max(60),
  label:    z.string().min(1).max(120).trim(),
  enabled:  z.boolean().optional().default(true),
  required: z.boolean().optional().default(false),
  order:    z.number().int().min(0).optional().default(0),
});
const TemplateSchema = z.object({ fields: z.array(TemplateFieldSchema).max(32) });

function _getByPath(obj, path) {
  return path.split('.').reduce((o, k) => (o == null ? o : o[k]), obj);
}

// Server-side enforcement of the template's own `required` flags — the
// client (LessonPlanSlideOver) already blocks submission for a missing
// required field, but that alone is advisory only: a direct API call, or a
// client with a stale cached template, could otherwise still create/save a
// plan missing something this school has marked required. `planLike` only
// needs to have the same shape POST/PUT's own validated `data` already
// does (objectives/activities/.../differentiation/reflection/customFields)
// — this never touches the DB itself, callers pass in whatever the
// resulting document state would be (see POST's own call for "check the
// incoming data", PUT's for "check the MERGED final state" so a partial
// edit can never un-satisfy a field that was already filled in).
function _missingRequiredFields(planLike, template) {
  const missing = [];
  for (const f of template.fields) {
    if (!f.enabled || !f.required) continue;
    if (f.builtin) {
      const val = _getByPath(planLike, f.path);
      if (!val || !String(val).trim()) missing.push(f.label);
    } else {
      const cf = (planLike.customFields || []).find(c => c.key === f.key);
      if (!cf || !cf.value || !String(cf.value).trim()) missing.push(f.label);
    }
  }
  return missing;
}

/* ── GET /api/lessons/template ─ this school's field config ─── */
router.get('/template', authMiddleware, PLAN, MODGATE, rbac('lessons', 'read'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const school = await _model('schools').findOne({ id: schoolId }, { lessonPlanTemplate: 1 }).lean();
    return ok(res, _mergeTemplate(school?.lessonPlanTemplate));
  } catch (err) { console.error('[lessons/template GET]', err); return E.serverError(res); }
});

/* ── PUT /api/lessons/template ─ configure fields for this school ─
   Gated by hasExplicitSubGrant (no coarse-grant fallback) — same
   mechanism as hr__workflow/report_cards__workflow: this configures what
   every teacher in the school sees on every future lesson plan, a
   materially more sensitive action than plain lessons:update, so holding
   ordinary "Edit Lesson Plan" must not silently imply it. admin/
   superadmin/principal/deputy_principal bypass unconditionally (same
   floor as isAdmin() elsewhere in this file). */
const TEMPLATE_FLOOR = new Set(['admin', 'superadmin', 'principal', 'deputy_principal', 'deputy', 'acting_deputy', 'head_of_school']);
router.put('/template', authMiddleware, PLAN, MODGATE, rbac('lessons', 'update', 'template'), async (req, res) => {
  try {
    const { schoolId, userId, role, roles = [] } = req.jwtUser;
    const effectiveRoles = new Set([role, ...roles]);
    const isFloor = [...effectiveRoles].some(r => TEMPLATE_FLOOR.has(r));
    if (!isFloor && !(await hasExplicitSubGrant(req, 'lessons', 'template', 'update'))) {
      return E.forbidden(res, 'You do not have permission to configure the Lesson Plan template.');
    }

    const { data, error } = _validate(TemplateSchema, req.body);
    if (error) return E.validation(res, error);

    // Builtins keep their real path/group/builtin flag regardless of what
    // the client sent for those — only label/enabled/required/order are
    // ever actually editable for a builtin. A key that isn't in
    // BUILTIN_FIELDS is treated as a new/existing custom field instead.
    const seenKeys = new Set();
    const fields = data.fields.map((f, i) => {
      if (seenKeys.has(f.key)) throw Object.assign(new Error(`Duplicate field key "${f.key}"`), { status: 422 });
      seenKeys.add(f.key);
      const builtin = BUILTIN_FIELDS.find(b => b.key === f.key);
      if (builtin) {
        return { key: builtin.key, path: builtin.path, group: builtin.group, builtin: true, label: f.label, enabled: f.enabled, required: f.required, order: f.order ?? i };
      }
      return { key: f.key, path: null, group: 'custom', builtin: false, label: f.label, enabled: f.enabled, required: f.required, order: f.order ?? i };
    });

    await _model('schools').updateOne({ id: schoolId }, { $set: { lessonPlanTemplate: { fields, updatedBy: userId, updatedAt: new Date().toISOString() } } });
    return ok(res, _mergeTemplate({ fields }));
  } catch (err) {
    if (err.status === 422) return E.validation(res, [{ field: 'fields', message: err.message }]);
    console.error('[lessons/template PUT]', err); return E.serverError(res);
  }
});

/* ═══════════════════════════════════════════════════════════════
   LESSON PLAN SHARING SETTINGS  (per-school, 2026-09)

   User's explicit design intent: "some schools want each teacher to have
   their own lesson plan, some schools don't mind if the same lesson plan
   is used across [streams] within the same class" — a per-school toggle,
   not a fixed platform behavior. Default 'own' preserves today's exact
   behavior (GET /plans is always the caller's own records — untouched by
   this feature). 'shared_within_class' additionally lets a teacher see
   and copy a COLLEAGUE's plan for the same class+subject (any stream) via
   GET /plans/shareable + POST /plans/:id/copy below — copying always
   creates a new, independently-owned plan; it never grants write access
   to someone else's plan, and never auto-applies a colleague's plan to
   another stream without that stream's own teacher explicitly copying it.

   Reuses the SAME lessons__template grant as the field-customization
   settings above rather than a new sub-permission — both are "configure
   how lesson plans work at this school" actions of the same sensitivity.
   ═══════════════════════════════════════════════════════════════ */
const SharingSettingsSchema = z.object({ mode: z.enum(['own', 'shared_within_class']) });

router.get('/sharing-settings', authMiddleware, PLAN, MODGATE, rbac('lessons', 'read'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const school = await _model('schools').findOne({ id: schoolId }, { lessonPlanSharing: 1 }).lean();
    return ok(res, { mode: school?.lessonPlanSharing?.mode ?? 'own' });
  } catch (err) { console.error('[lessons/sharing-settings GET]', err); return E.serverError(res); }
});

router.put('/sharing-settings', authMiddleware, PLAN, MODGATE, rbac('lessons', 'update', 'template'), async (req, res) => {
  try {
    const { schoolId, userId, role, roles = [] } = req.jwtUser;
    const effectiveRoles = new Set([role, ...roles]);
    const isFloor = [...effectiveRoles].some(r => TEMPLATE_FLOOR.has(r));
    if (!isFloor && !(await hasExplicitSubGrant(req, 'lessons', 'template', 'update'))) {
      return E.forbidden(res, 'You do not have permission to configure Lesson Plan sharing.');
    }
    const { data, error } = _validate(SharingSettingsSchema, req.body);
    if (error) return E.validation(res, error);

    await _model('schools').updateOne({ id: schoolId }, { $set: { lessonPlanSharing: { mode: data.mode, updatedBy: userId, updatedAt: new Date().toISOString() } } });
    return ok(res, { mode: data.mode });
  } catch (err) { console.error('[lessons/sharing-settings PUT]', err); return E.serverError(res); }
});

// Monday of the week containing `dateStr` — computed at read time from the
// lesson's own date rather than stored, so there's one source of truth
// instead of a separately-typed "Week" field that can drift from the date.
//
// Parses and manipulates entirely in UTC — deliberately never `new
// Date(dateStr + 'T00:00:00')` (LOCAL midnight) followed by
// `.toISOString()` (always UTC): in any server timezone AHEAD of UTC
// (this app's actual deployment, Africa/Nairobi, UTC+3, very much
// included), local midnight is the PREVIOUS day in UTC, so that
// combination silently returns a date one day too early. Found via this
// exact symptom in a Jest test running in the sandbox's own Nairobi
// timezone — not a hypothetical: `_weekStartOf('2026-09-21')` (a Monday)
// was returning '2026-09-20' (a Sunday) before this fix. Parsing with an
// explicit 'Z' and using the UTC-suffixed getters/setters throughout
// means the date string is only ever interpreted as itself, never
// shifted by wall-clock/timezone conversion.
function _weekStartOf(dateStr) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return null;
  const day = d.getUTCDay(); // 0=Sun..6=Sat
  d.setUTCDate(d.getUTCDate() + ((day === 0 ? -6 : 1) - day));
  return d.toISOString().slice(0, 10);
}

function _validate(schema, data) {
  const r = schema.safeParse(data);
  if (!r.success) return { error: r.error.issues.map(i => ({ field: i.path.join('.'), message: i.message })) };
  return { data: r.data };
}

/* ── Helper: get teacher's assignments ─────────────────────── */
async function _teacherAssignments(schoolId, teacherId) {
  const rows = await tenantModel('teaching_assignments', { schoolId })
    .find({ schoolId, teacherId: { $in: await teacherIdForms(teacherId, schoolId) } })
    .select('classId className subjectId subjectName streamId streamName')
    .lean();
  return _collapseAssignments(rows);
}

/* ── Helper: one row per assignment identity ─────────────────
   A teaching assignment is identified by teacher+class+subject+stream —
   the exact identity POST /api/teaching-assignments guards with a
   "already assigned" conflict, and the identity the coverage and plan
   writers key on. Nothing enforces it in the database (no unique index),
   so a school whose rows arrived by restore, bulk import or an older
   seeder can hold two rows for one identity; POST's own guard then reads
   the first match while my-classes mapped every one of them, printing the
   same class twice with half-filled and half-populated labels. Collapsing
   here means every consumer of this helper — the class overview, the
   dashboard counts, the topic scope checks — sees one row per identity,
   keeping whichever row carries the most names, since a sparse row says
   nothing the rich one doesn't already. */
function _collapseAssignments(rows) {
  const byIdentity = new Map();
  for (const row of rows) {
    const key = `${row.classId}|${row.subjectId}|${row.streamId ?? ''}`;
    const kept = byIdentity.get(key);
    if (!kept) { byIdentity.set(key, row); continue; }
    const score = (r) => (r.className ? 1 : 0) + (r.subjectName ? 1 : 0) + (r.streamName ? 1 : 0);
    if (score(row) > score(kept)) byIdentity.set(key, row);
  }
  return [...byIdentity.values()];
}

/* ── Helper: the name to sign a coverage mark or plan with ───
   The JWT has never carried a `name` claim (see auth.js's
   _buildTokenPayload — userId/schoolId/email/role/roles/tv), so
   `req.jwtUser.name` was undefined on every request and every mark and
   plan stored a permanently blank teacher name. Resolved at write time
   rather than from the token, the same way hr.js's POST /leave and
   inventory.js's POST /requisitions closed the identical hole: an
   existing session's token can't be amended, so a claim added today would
   stay absent until that user signed out, silently writing '' for days.
   The staff record wins because that is the name the rest of lessons
   prints — title plus given and family names, "Ms. Lilian Wairimu" — and
   a login with no staff profile behind it, which is what an admin marking
   coverage in the school's own name is, falls back to its display name. */
async function _teacherNameFor(req, teacherId) {
  const { schoolId, email } = req.jwtUser;
  const staff = await resolveTeacher(teacherId, email, schoolId, 'title firstName lastName')
    .catch(() => null);
  const professional = [staff?.title, staff?.firstName, staff?.lastName].filter(Boolean).join(' ');
  if (professional) return professional;
  const user = await tenantModel('users', tenantContext(req))
    .findOne({ id: teacherId, schoolId }).select('name').lean().catch(() => null);
  return user?.name || '';
}

/* ── Helper: coverage IDENTITY for one class-subject-[stream] ──
   For writing: which record a tick is saved as. The same optional-field
   pattern subtopicId uses. For READING ticks use coverageStreamFilter
   (utils/topic-coverage.js): a whole-class tick counts for every stream. */
function _streamFilterPart(streamId) {
  return streamId ? { streamId } : { streamId: { $exists: false } };
}

/* ── Per-student coverage (v5.277.0) ─────────────────────────────
   Requested by Mascit Lab Academy: in a tuition-style class, three
   students can be at three different points of the syllabus. A coverage
   record with a `studentId` is covered for THAT student only; a record
   without one is covered for the whole class/stream (every record written
   before this existed). Two rules keep the two kinds apart everywhere:
     • CLASS_LEVEL — class/stream progress, HOD summaries, reminders and
       every class-level upsert read only records with no studentId, so an
       individual mark never passes for whole-class coverage;
     • _forStudentPart(id) — a single student's progress (their dashboard,
       their parent's, their weekly snapshot) counts the whole-class records
       plus that student's own. */
const CLASS_LEVEL = Object.freeze({ studentId: { $exists: false } });
function _forStudentPart(studentId) {
  return { $or: [{ studentId: { $exists: false } }, { studentId }] };
}

/* ── Helper: class-scoped topic filter (2026-09 class-scoping fix) ──
   Deliberately INCLUSIVE, unlike _streamFilterPart above: a topic with no
   classId at all is a pre-migration/legacy record, shown for every class
   rather than hidden, so nothing a school already relies on disappears
   the moment class-scoping shipped. Only topics created after that point
   are ever actually scoped to one class. When classId itself isn't
   supplied by the caller (e.g. a not-yet-updated client), this is a
   no-op — the caller gets the old, unscoped behavior rather than an
   error, since omitting classId is a caller choice, not a claim about
   which class a topic belongs to. */
function _topicClassFilterPart(classId) {
  return classId ? { $or: [{ classId }, { classId: { $exists: false } }] } : {};
}

/* ── Helper: build coverage map for a set of class-subjects ─── */
async function _coverageMap(schoolId, classId, subjectId, academicYear) {
  const filter = { schoolId, classId, subjectId };
  if (academicYear) filter.academicYear = academicYear;
  const records = await tenantModel('lesson_coverage', { schoolId }).find(filter).lean();
  // Map: topicId_subtopicId → record (or topicId → record for full topic)
  const map = {};
  records.forEach(r => {
    const key = r.subtopicId ? `${r.topicId}__${r.subtopicId}` : r.topicId;
    map[key] = r;
  });
  return map;
}

/* ═══════════════════════════════════════════════════════════════
   TOPIC ROUTES
   ═══════════════════════════════════════════════════════════════ */

/* ── GET /api/lessons/topics ─ list topics for a subject ────── */
router.get('/topics', authMiddleware, PLAN, MODGATE, async (req, res) => { // rbac: intentionally open to every authenticated user — curriculum reference data
  try {
    const { schoolId } = req.jwtUser;
    const { subjectId, academicYear, classId } = req.query;
    if (!subjectId) return E.validation(res, [{ field: 'subjectId', message: 'subjectId is required' }]);

    const filter = { schoolId, subjectId, ..._topicClassFilterPart(classId) };
    if (academicYear) filter.academicYear = academicYear;

    const topics = await tenantModel('syllabus_topics', tenantContext(req))
      .find(filter)
      .sort({ order: 1, createdAt: 1 })
      .lean();

    return ok(res, topics);
  } catch (err) { console.error('[lessons/topics GET]', err); return E.serverError(res); }
});

/* ── GET /api/lessons/topics/diagnostic ─ admin: where every topic was saved (read-only) ──
   A class view shows a topic only when its subjectId, classId and academicYear
   all match that view. This lists every topic in the school with those keys,
   newest first, plus every subject record and class record, so a topic that
   "disappeared" can be traced to the record it was saved under. Nothing is
   changed. Optional ?subject= filters subject records by name. */
router.get('/topics/diagnostic', authMiddleware, PLAN, MODGATE, async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    if (!isAdmin(req)) return E.forbidden(res, 'Topic diagnostics are for school leadership only.');

    const subjectFilter = (req.query.subject || '').trim();
    const classFilter   = (req.query.classId || '').trim();
    const format        = req.query.format === 'csv' ? 'csv' : 'json';
    // Dates are school-local days (Africa/Nairobi, UTC+3): dateFrom starts at
    // 00:00 on that day, dateTo runs to the end of its day, both inclusive.
    const fromMs = req.query.dateFrom ? new Date(`${req.query.dateFrom}T00:00:00+03:00`).getTime() : null;
    const toMs   = req.query.dateTo   ? new Date(`${req.query.dateTo}T23:59:59.999+03:00`).getTime() : null;

    const [allTopics, subjects, classes, users] = await Promise.all([
      tenantModel('syllabus_topics', tenantContext(req)).find({ schoolId }).sort({ createdAt: -1 }).limit(10000).lean(),
      tenantModel('subjects', tenantContext(req)).find({ schoolId }).select('id name code departmentId').lean(),
      tenantModel('classes', tenantContext(req)).find({ schoolId }).select('id name status').lean(),
      tenantModel('users', tenantContext(req)).find({ schoolId }).select('id name').lean(),
    ]);

    const subjectById = Object.fromEntries(subjects.map(s => [s.id, s]));
    const classById   = Object.fromEntries(classes.map(c => [c.id, c]));
    const userNameById = Object.fromEntries(users.map(u => [u.id, u.name]));
    const matchSubject = (s) => !subjectFilter || (s.name || '').toLowerCase().includes(subjectFilter.toLowerCase());

    // Stream is deliberately not a filter: a topic is saved against the class,
    // not the stream (see TopicSchema), so there is no stream to filter on.
    const topics = allTopics
      .filter(t => !classFilter || t.classId === classFilter)
      .filter(t => {
        if (fromMs == null && toMs == null) return true;
        const at = t.createdAt ? new Date(t.createdAt).getTime() : null;
        if (at == null) return false;
        return (fromMs == null || at >= fromMs) && (toMs == null || at <= toMs);
      })
      .map(t => ({
        id:                t.id,
        title:             t.title,
        createdAt:         t.createdAt ?? null,
        createdBy:         t.createdBy ?? null,
        createdByName:     (t.createdBy && userNameById[t.createdBy]) || (t.createdBy ? '(user not found)' : null),
        subjectId:         t.subjectId ?? null,
        subjectNameSaved:  t.subjectName ?? null,
        subjectRecordName: subjectById[t.subjectId]?.name ?? '(no subject record with this subjectId)',
        classId:           t.classId ?? null,
        className:         t.classId ? (classById[t.classId]?.name ?? '(no class record with this classId)') : '(no class recorded: saved before class scoping)',
        academicYear:      t.academicYear ?? null,
      }));

    if (format === 'csv') {
      const cell = csvCell; // shared utils/csv.js cell (audit finding 7)
      const header = ['Added (Africa/Nairobi)', 'Topic', 'Subject record', 'Subject name saved', 'Class', 'Academic year', 'Subject ID', 'Class ID', 'Created by (name)', 'Created by (user ID)', 'Topic ID'];
      const lines = topics.map(t => [
        t.createdAt ? new Date(t.createdAt).toLocaleString('en-GB', { timeZone: 'Africa/Nairobi' }) : '',
        t.title, t.subjectRecordName, t.subjectNameSaved, t.className, t.academicYear,
        t.subjectId, t.classId, t.createdByName, t.createdBy, t.id,
      ].map(cell).join(','));
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="topic-diagnostic.csv"');
      return res.send('﻿' + [header.map(cell).join(','), ...lines].join('\r\n'));
    }

    return ok(res, {
      topics,
      subjects: subjects.filter(matchSubject).map(s => ({ id: s.id, name: s.name, code: s.code ?? null, departmentId: s.departmentId ?? null })),
      classes:  classes.map(c => ({ id: c.id, name: c.name, status: c.status ?? null })),
    });
  } catch (err) { console.error('[lessons/topics/diagnostic GET]', err); return E.serverError(res); }
});

/* ── POST /api/lessons/topics/assign-class ─ admin: give class-less topics a class ──
   Topics saved before class scoping (2026-09-28) have no classId, so every
   class sees them. This lets school leadership assign the class each one
   belongs to. Only topics that currently have no class are changed, so an
   existing assignment can never be overwritten here. Each change is audited.
   Body: { assignments: [{ topicId, classId }] } */
router.post('/topics/assign-class', authMiddleware, PLAN, MODGATE, async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    if (!isAdmin(req)) return E.forbidden(res, 'Assigning topics to classes is for school leadership only.');

    const assignments = Array.isArray(req.body?.assignments) ? req.body.assignments : [];
    if (!assignments.length) return E.validation(res, [{ field: 'assignments', message: 'At least one assignment is required' }]);
    if (assignments.length > 500) return E.validation(res, [{ field: 'assignments', message: 'At most 500 assignments per request' }]);
    const badRow = assignments.find(a => !a?.topicId || !a?.classId);
    if (badRow) return E.validation(res, [{ field: 'assignments', message: 'Every assignment needs a topicId and a classId' }]);

    // The class must exist in this school.
    const classIds = [...new Set(assignments.map(a => a.classId))];
    const classes = await tenantModel('classes', tenantContext(req)).find({ schoolId, id: { $in: classIds } }).select('id name').lean();
    const classById = Object.fromEntries(classes.map(c => [c.id, c]));
    const unknown = classIds.filter(id => !classById[id]);
    if (unknown.length) return E.validation(res, [{ field: 'classId', message: `No class with id ${unknown.join(', ')} in this school` }]);

    const Topics = tenantModel('syllabus_topics', tenantContext(req));
    const noClass = { $or: [{ classId: { $exists: false } }, { classId: null }] };
    const assigned = [];
    const skipped  = [];

    for (const a of assignments) {
      const topic = await Topics.findOne({ id: a.topicId, schoolId }).select('id title classId subjectId').lean();
      if (!topic) { skipped.push({ topicId: a.topicId, reason: 'not found in this school' }); continue; }
      if (topic.classId) { skipped.push({ topicId: a.topicId, reason: 'already has a class' }); continue; }

      const result = await Topics.updateOne(
        { id: a.topicId, schoolId, ...noClass },
        { $set: { classId: a.classId, updatedBy: userId } },
      );
      if (!result?.modifiedCount) { skipped.push({ topicId: a.topicId, reason: 'changed by someone else, not assigned' }); continue; }

      assigned.push({ topicId: a.topicId, classId: a.classId });
      AuditService.log({
        action: 'lessons.topic.assign_class',
        actor: req.jwtUser,
        schoolId,
        target: { type: 'topic', id: a.topicId, label: topic.title },
        details: { classId: a.classId, className: classById[a.classId].name, subjectId: topic.subjectId },
        req,
      });
    }

    return ok(res, { assigned: assigned.length, skipped });
  } catch (err) { console.error('[lessons/topics/assign-class POST]', err); return E.serverError(res); }
});

/* ── POST /api/lessons/topics ─ create topic ────────────────── */
router.post('/topics', authMiddleware, PLAN, MODGATE, rbac('lessons', 'create', 'create'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const { data, error } = _validate(TopicSchema, req.body);
    if (error) return E.validation(res, error);

    // Same class-ownership check as POST /coverage — see TopicSchema's own
    // comment on streamId for why this was missing here.
    if (!isAdmin(req)) {
      const _originalScope = req.scope;
      req.scope = await ScopeEngine.resolveLessonsScope(req);
      const _inScope = ScopeEngine.isClassInScope(req, 'lessons', data.classId, data.streamId);
      req.scope = _originalScope;
      if (!_inScope) return E.forbidden(res, 'This class is not in your teaching assignments.');
    }

    // Resolve subject name if not provided
    let subjectName = data.subjectName;
    if (!subjectName) {
      const sub = await tenantModel('subjects', tenantContext(req)).findOne({ id: data.subjectId, schoolId }).select('name').lean();
      subjectName = sub?.name ?? '';
    }

    // Get academic year from school if not provided
    let academicYear = data.academicYear;
    if (!academicYear) {
      const school = await _model('schools').findOne({ id: schoolId }, { academicYear: 1 }).lean();
      academicYear = school?.academicYear ?? String(new Date().getFullYear());
    }

    // Assign subtopic IDs if missing
    const subtopics = (data.subtopics || []).map((st, i) => ({
      id:    st.id || uuidv4(),
      title: st.title,
      order: st.order ?? i,
    }));

    const doc = await tenantModel('syllabus_topics', tenantContext(req)).create({
      id: uuidv4(),
      schoolId,
      classId:      data.classId,
      subjectId:    data.subjectId,
      subjectName,
      academicYear,
      title:        data.title,
      description:  data.description || '',
      order:        data.order,
      subtopics,
      createdBy:    userId,
      updatedBy:    userId,
    });

    return created(res, doc.toObject ? doc.toObject() : doc);
  } catch (err) { console.error('[lessons/topics POST]', err); return E.serverError(res); }
});

/* ── PUT /api/lessons/topics/:id ─ update topic ─────────────── */
router.put('/topics/:id', authMiddleware, PLAN, MODGATE, rbac('lessons', 'update', 'edit'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const { data, error } = _validate(patchOf(TopicSchema), req.body);
    if (error) return E.validation(res, error);

    const existingForScope = await tenantModel('syllabus_topics', tenantContext(req))
      .findOne({ id: req.params.id, schoolId }).select('classId subjectId').lean();
    if (!existingForScope) return E.notFound(res, 'Topic not found');

    // Same class-ownership check as POST — see TopicSchema's own comment on
    // streamId. classId here comes from the EXISTING document, never the
    // request body (the client stopped sending classId on edit entirely as
    // of the "editing silently re-scoped a topic" fix — see LessonsPage.jsx)
    // — using a client-supplied value here would reopen that exact hole.
    // A legacy (classId-unset) topic isn't owned by any one class, so the
    // bar is "do you teach this SUBJECT anywhere" instead of "is this exact
    // class in your assignments".
    if (!isAdmin(req)) {
      let inScope;
      if (existingForScope.classId) {
        const _originalScope = req.scope;
        req.scope = await ScopeEngine.resolveLessonsScope(req);
        inScope = ScopeEngine.isClassInScope(req, 'lessons', existingForScope.classId, data.streamId);
        req.scope = _originalScope;
      } else {
        const assignments = await _teacherAssignments(schoolId, userId);
        inScope = assignments.some(a => a.subjectId === existingForScope.subjectId);
      }
      if (!inScope) return E.forbidden(res, 'This class is not in your teaching assignments.');
    }

    // streamId is never persisted on a topic (see TopicSchema's comment) —
    // it exists in the request purely for the scope check above.
    delete data.streamId;

    const update = { ...data, updatedBy: userId };
    // Ensure subtopic IDs
    if (update.subtopics) {
      update.subtopics = update.subtopics.map((st, i) => ({
        id:    st.id || uuidv4(),
        title: st.title,
        order: st.order ?? i,
      }));
    }

    const doc = await tenantModel('syllabus_topics', tenantContext(req)).findOneAndUpdate(
      { id: req.params.id, schoolId },
      update,
      { new: true, runValidators: false }
    ).lean();
    if (!doc) return E.notFound(res, 'Topic not found');
    return ok(res, doc);
  } catch (err) { console.error('[lessons/topics PUT/:id]', err); return E.serverError(res); }
});

/* ── DELETE /api/lessons/topics/:id ─ delete topic ──────────── */
router.delete('/topics/:id', authMiddleware, PLAN, MODGATE, rbac('lessons', 'delete', 'delete'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;

    // Same class-ownership check as POST/PUT above — deleting curriculum
    // data for a class the caller doesn't teach is at least as serious as
    // writing to it. See PUT /topics/:id's identical comment for the
    // legacy (classId-unset) fallback rationale. Deliberately no streamId
    // fallback here (unlike POST/PUT): removing a topic affects every
    // stream in the class at once, so a stream-only assignment (no
    // whole-class grant) isn't enough authority to delete it — the higher
    // bar for the more destructive action is intentional, not an omission.
    if (!isAdmin(req)) {
      const existingForScope = await tenantModel('syllabus_topics', tenantContext(req))
        .findOne({ id: req.params.id, schoolId }).select('classId subjectId').lean();
      if (!existingForScope) return E.notFound(res, 'Topic not found');
      let inScope;
      if (existingForScope.classId) {
        const _originalScope = req.scope;
        req.scope = await ScopeEngine.resolveLessonsScope(req);
        inScope = ScopeEngine.isClassInScope(req, 'lessons', existingForScope.classId);
        req.scope = _originalScope;
      } else {
        const assignments = await _teacherAssignments(schoolId, userId);
        inScope = assignments.some(a => a.subjectId === existingForScope.subjectId);
      }
      if (!inScope) return E.forbidden(res, 'This class is not in your teaching assignments.');
    }

    const doc = await tenantModel('syllabus_topics', tenantContext(req)).findOneAndDelete({ id: req.params.id, schoolId });
    if (!doc) return E.notFound(res, 'Topic not found');
    // Also remove coverage records for this topic
    await tenantModel('lesson_coverage', tenantContext(req)).deleteMany({ schoolId, topicId: req.params.id });
    return ok(res, { id: req.params.id, deleted: true });
  } catch (err) { console.error('[lessons/topics DELETE/:id]', err); return E.serverError(res); }
});

/* ── POST /api/lessons/topics/reorder ─ reorder topics ─────── */
router.post('/topics/reorder', authMiddleware, PLAN, MODGATE, rbac('lessons', 'update', 'edit'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    // Body: { subjectId, academicYear, order: [{ id, order }] }
    const { subjectId, academicYear, order } = req.body;
    if (!subjectId || !Array.isArray(order)) return E.validation(res, [{ field: 'order', message: 'order array is required' }]);

    await Promise.all(order.map(({ id, order: o }) =>
      tenantModel('syllabus_topics', tenantContext(req)).updateOne({ id, schoolId, subjectId }, { order: o, updatedBy: userId })
    ));
    return ok(res, { reordered: order.length });
  } catch (err) { console.error('[lessons/topics/reorder POST]', err); return E.serverError(res); }
});

/* ── POST /api/lessons/topics/copy-from ─ copy from colleague ─ */
/*
  Copy syllabus topics from another teacher's records for the
  same subject/academicYear. Used when a co-teacher has already
  populated the curriculum.
  Body: { fromTeacherId, subjectId, academicYear }
  Since topics are now SHARED (not per-teacher), this copies topics
  from another school's syllabus or another academic year.
*/
router.post('/topics/copy-from', authMiddleware, PLAN, MODGATE, rbac('lessons', 'create', 'create'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const { fromAcademicYear, toAcademicYear, subjectId } = req.body;
    if (!fromAcademicYear || !toAcademicYear || !subjectId) {
      return E.validation(res, [{ field: 'fromAcademicYear', message: 'fromAcademicYear, toAcademicYear, and subjectId are required' }]);
    }
    if (fromAcademicYear === toAcademicYear) {
      return E.validation(res, [{ field: 'fromAcademicYear', message: 'Cannot copy from same academic year' }]);
    }

    const sourceDocs = await tenantModel('syllabus_topics', tenantContext(req))
      .find({ schoolId, subjectId, academicYear: fromAcademicYear })
      .lean();

    if (!sourceDocs.length) return ok(res, { copied: 0, message: 'No topics found in source year' });

    // Check if target already has topics
    const existing = await tenantModel('syllabus_topics', tenantContext(req)).countDocuments({ schoolId, subjectId, academicYear: toAcademicYear });
    if (existing > 0) return E.conflict(res, `Target year already has ${existing} topic(s). Delete them first or choose a different year.`);

    const newDocs = sourceDocs.map(src => ({
      ...src,
      _id:          undefined,
      id:           uuidv4(),
      academicYear: toAcademicYear,
      subtopics:    (src.subtopics || []).map(st => ({ ...st, id: uuidv4() })),
      createdBy:    userId,
      updatedBy:    userId,
      createdAt:    new Date(),
      updatedAt:    new Date(),
    }));

    await tenantModel('syllabus_topics', tenantContext(req)).insertMany(newDocs);
    return ok(res, { copied: newDocs.length });
  } catch (err) { console.error('[lessons/topics/copy-from POST]', err); return E.serverError(res); }
});

/* ═══════════════════════════════════════════════════════════════
   COVERAGE ROUTES
   ═══════════════════════════════════════════════════════════════ */

/* ── GET /api/lessons/my-classes ─ teacher's class overview ─── */
/*
  Returns each of the teacher's assigned class-subject pairs
  enriched with coverage percentage for the current academic year.
*/
router.get('/my-classes', authMiddleware, PLAN, MODGATE, async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;

    // Get academic year from school
    const school = await _model('schools').findOne({ id: schoolId }, { academicYear: 1 }).lean();
    const academicYear = school?.academicYear ?? String(new Date().getFullYear());

    // Teacher's assignments
    const assignments = await _teacherAssignments(schoolId, userId);
    if (!assignments.length) return ok(res, []);

    // For each assignment, calculate coverage
    const results = await Promise.all(assignments.map(async (a) => {
      // Total subtopic items for this subject/year
      const topics = await tenantModel('syllabus_topics', tenantContext(req))
        .find({ schoolId, subjectId: a.subjectId, academicYear, ..._topicClassFilterPart(a.classId) })
        .select('id subtopics')
        .lean();

      // Ticks that count for this assignment (utils/topic-coverage.js): its
      // own stream's, plus the whole class's. Leaf items, not records.
      const ticks = await tenantModel('lesson_coverage', tenantContext(req))
        .find({
          schoolId, classId: a.classId, subjectId: a.subjectId, academicYear, ...coverageStreamFilter(a.streamId), ...CLASS_LEVEL,
        })
        .select('topicId subtopicId')
        .lean();
      const { totalItems, coveredItems } = leafProgress(topics, ticks);

      const pct = totalItems > 0 ? Math.round((coveredItems / totalItems) * 100) : 0;

      return {
        classId:     a.classId,
        className:   a.className,
        streamId:    a.streamId ?? null,
        streamName:  a.streamName ?? null,
        subjectId:   a.subjectId,
        subjectName: a.subjectName,
        totalTopics: topics.length,
        totalItems,
        coveredItems,
        pct,
        academicYear,
      };
    }));

    return ok(res, results);
  } catch (err) { console.error('[lessons/my-classes GET]', err); return E.serverError(res); }
});

/* ── GET /api/lessons/roster ─ students coverage can be marked for (v5.277.0)
   ?classId&subjectId[&streamId]. Same scope check as GET /coverage. The
   roster follows the subject: an elective → this class's students enrolled
   in it (any stream); otherwise the class's students, narrowed to the
   stream when the assignment is stream-scoped. Active students only. */
router.get('/roster', authMiddleware, PLAN, MODGATE, scopeMiddleware, async (req, res) => { // rbac: Lessons scope check below — same as GET /coverage
  try {
    const { schoolId } = req.jwtUser;
    const { classId, subjectId, streamId } = req.query;
    if (!classId || !subjectId) return E.validation(res, [{ field: 'classId', message: 'classId and subjectId are required' }]);

    const _originalScope = req.scope;
    req.scope = await ScopeEngine.resolveLessonsScope(req);
    const _inScope = ScopeEngine.isClassInScope(req, 'lessons', classId, streamId);
    req.scope = _originalScope;
    if (!_inScope) return E.forbidden(res, 'This class is not in your teaching assignments.');

    const link = await tenantModel('class_subjects', tenantContext(req))
      .findOne({ schoolId, classId, subjectId, isActive: { $ne: false } }).select('isCompulsoryForClass').lean();
    const elective = !!link && link.isCompulsoryForClass === false;

    const filter = { schoolId, classId, status: 'active' };
    if (elective) {
      const rows = await tenantModel('student_subjects', tenantContext(req)).find({ schoolId, subjectId }).select('studentId').lean();
      filter.id = { $in: rows.map(r => r.studentId) };
    } else if (streamId) {
      filter.streamId = streamId;
    }
    const students = await tenantModel('students', tenantContext(req))
      .find(filter).select('id firstName lastName admissionNumber streamId').lean();
    students.sort((a, b) => `${a.firstName} ${a.lastName}`.localeCompare(`${b.firstName} ${b.lastName}`));
    return ok(res, { elective, students: students.map(st => ({
      id: st.id, name: [st.firstName, st.lastName].filter(Boolean).join(' '), admissionNumber: st.admissionNumber || '',
    })) });
  } catch (err) { console.error('[lessons/roster GET]', err); return E.serverError(res); }
});

/* ── GET /api/lessons/coverage ─ detailed coverage for class ── */
/*
  Returns topics with coverage markers for a given classId + subjectId
  [+ streamId]. Used by the teacher drill-down view.
  Query: classId, subjectId, streamId (optional), academicYear (optional)
*/
router.get('/coverage', authMiddleware, PLAN, MODGATE, scopeMiddleware, async (req, res) => { // rbac: scopeMiddleware above + intentionally open — curriculum reference data
  try {
    const { schoolId } = req.jwtUser;
    // ?studentId: show the syllabus as that one student has covered it —
    // whole-class marks plus their individual ones (v5.277.0).
    const { classId, subjectId, streamId, academicYear, studentId: viewStudentId } = req.query;
    if (!classId || !subjectId) {
      return E.validation(res, [{ field: 'classId', message: 'classId and subjectId are required' }]);
    }

    // Validate classId (and, if provided, streamId) is within teacher's
    // scope before doing work. `lessons` is streamAware, so a stream-only-
    // scoped teacher (no whole-class grant at all) is correctly allowed
    // through for their own stream — previously this denied them
    // outright regardless of streamId, since the module wasn't
    // streamAware yet.
    // Uses Lessons' own narrower floor (resolveLessonsScope), not the
    // generic req.scope scopeMiddleware just populated — see that
    // function's own comment for why (exams_officer/admissions_officer/
    // finance/hr/timetabler/discipline_committee are 'school'-level for
    // their own module but have no business seeing every class's lesson
    // plans/coverage just because of that). Restored right after, same
    // discipline as attendance.js's own equivalent override.
    const _originalScope = req.scope;
    req.scope = await ScopeEngine.resolveLessonsScope(req);
    const _inScope = ScopeEngine.isClassInScope(req, 'lessons', classId, streamId);
    req.scope = _originalScope;
    if (!_inScope) {
      return E.forbidden(res, 'This class is not in your teaching assignments.');
    }

    const school = await _model('schools').findOne({ id: schoolId }, { academicYear: 1 }).lean();
    const year = academicYear || school?.academicYear || String(new Date().getFullYear());

    const [topics, coverageRecords] = await Promise.all([
      tenantModel('syllabus_topics', tenantContext(req))
        .find({ schoolId, subjectId, academicYear: year, ..._topicClassFilterPart(classId) })
        .sort({ order: 1, createdAt: 1 })
        .lean(),
      tenantModel('lesson_coverage', tenantContext(req))
        .find({ schoolId, classId, subjectId, academicYear: year, ...coverageStreamFilter(streamId) })
        .lean(),
    ]);

    // One student's mark saved before the class had streams: listed to a
    // stream only for the students now in it, never another stream's.
    const unstamped = streamId ? [...new Set(coverageRecords.filter(r => r.studentId && !r.streamId).map(r => r.studentId))] : [];
    const inStream = new Set(unstamped.length
      ? (await tenantModel('students', tenantContext(req)).find({ schoolId, id: { $in: unstamped }, streamId }).select('id').lean()).map(s => s.id)
      : []);

    // Build coverage lookup. Whole-class records decide "covered"; records
    // for individual students are listed per item (studentCoverage) and, in
    // a single-student view, count for that student too.
    const covered = {};
    const byStudent = {};
    coverageRecords.forEach(r => {
      const key = r.subtopicId ? `${r.topicId}__${r.subtopicId}` : r.topicId;
      const entry = { coveredAt: r.coveredAt, notes: r.notes, id: r.id, teacherName: r.teacherName };
      if (r.studentId) {
        if (streamId && !r.streamId && !inStream.has(r.studentId)) return;
        (byStudent[key] = byStudent[key] || []).push({ ...entry, studentId: r.studentId, studentName: r.studentName || '' });
        if (viewStudentId && r.studentId === viewStudentId && !covered[key]) covered[key] = { ...entry, studentId: r.studentId, individual: true };
      } else if (streamId && !r.streamId) {
        // Ticked for the whole class; the stream's own tick wins when both exist.
        if (!covered[key] || covered[key].individual) covered[key] = { ...entry, wholeClass: true };
      } else {
        covered[key] = entry;
      }
    });

    // Enrich topics with coverage
    const enriched = topics.map(t => {
      const topicKey = t.id;
      const enrichedSubtopics = (t.subtopics || []).map(st => ({
        ...st,
        covered:   !!covered[`${t.id}__${st.id}`],
        coverage:  covered[`${t.id}__${st.id}`] || null,
        studentCoverage: byStudent[`${t.id}__${st.id}`] || [],
      }));

      const hasSubs  = enrichedSubtopics.length > 0;
      const allDone  = hasSubs && enrichedSubtopics.every(s => s.covered);
      const someDone = hasSubs && enrichedSubtopics.some(s => s.covered);
      const topicCov = !hasSubs ? (covered[topicKey] || null) : null;

      return {
        ...t,
        subtopics:   enrichedSubtopics,
        covered:     hasSubs ? allDone : !!topicCov,
        partial:     hasSubs ? (someDone && !allDone) : false,
        coverage:    topicCov,
        studentCoverage: !hasSubs ? (byStudent[topicKey] || []) : [],
      };
    });

    return ok(res, { topics: enriched, academicYear: year, studentId: viewStudentId || null });
  } catch (err) { console.error('[lessons/coverage GET]', err); return E.serverError(res); }
});

/* ── POST /api/lessons/coverage ─ mark topic/subtopic covered ─ */
router.post('/coverage', authMiddleware, PLAN, MODGATE, rbac('lessons', 'create', 'coverage'), scopeMiddleware, async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const { data, error } = _validate(CoverageSchema, req.body);
    if (error) return E.validation(res, error);

    // Security Baseline Register — this route had NO class-ownership check
    // at all: any authenticated teacher could mark coverage for a class/
    // subject they don't teach (only *deleting* a record was ever
    // restricted to your own — see DELETE below). Admins retain the
    // existing "submit on behalf of another teacher" ability for any
    // class; a non-admin teacher must actually hold the assignment for
    // this exact class[-stream] they're submitting for.
    // Lessons' own narrower floor (resolveLessonsScope) — see GET
    // /coverage's identical comment above for why the generic req.scope
    // isn't trusted here.
    if (!isAdmin(req)) {
      const _originalScope = req.scope;
      req.scope = await ScopeEngine.resolveLessonsScope(req);
      const _inScope = ScopeEngine.isClassInScope(req, 'lessons', data.classId, data.streamId);
      req.scope = _originalScope;
      if (!_inScope) return E.forbidden(res, 'This class is not in your teaching assignments.');
    }

    // Teachers can only submit for themselves unless admin
    const effectiveTeacherId = (isAdmin(req) && data.teacherId) ? data.teacherId : userId;

    const school = await _model('schools').findOne({ id: schoolId }, { academicYear: 1 }).lean();
    const academicYear = school?.academicYear ?? String(new Date().getFullYear());

    // Validate topic exists (and belongs to this class, per the 2026-09
    // class-scoping fix — a Year 7-scoped topic must not be markable as
    // covered against a Year 8 class just because they share a subjectId)
    const topic = await tenantModel('syllabus_topics', tenantContext(req))
      .findOne({ id: data.topicId, schoolId, subjectId: data.subjectId, ..._topicClassFilterPart(data.classId) }).lean();
    if (!topic) return E.notFound(res, 'Topic not found');

    // If subtopicId provided, validate it belongs to the topic. Keep the
    // matched subtopic: its TITLE is denormalized onto the coverage row below,
    // exactly like the topic's. Without it every subtopic-based row (and so
    // every Weekly Snapshot line) rendered the topic name and nothing else —
    // three leaves of one topic read as three identical "Cell biology" rows.
    let subtopic = null;
    if (data.subtopicId) {
      subtopic = (topic.subtopics || []).find(st => st.id === data.subtopicId) || null;
      if (!subtopic) return E.notFound(res, 'Subtopic not found on this topic');
    }

    const teacherName = await _teacherNameFor(req, effectiveTeacherId);

    // Upsert — prevent duplicate coverage records for same class-subject-
    // [stream-]topic-subtopic. streamId is part of the identity now, same
    // as subtopicId already was: a stream-scoped assignment's coverage
    // never merges with a sibling stream's or a whole-class total.
    const filter = {
      schoolId,
      classId:    data.classId,
      subjectId:  data.subjectId,
      topicId:    data.topicId,
      academicYear,
      ...(data.subtopicId ? { subtopicId: data.subtopicId } : { subtopicId: { $exists: false } }),
      ..._streamFilterPart(data.streamId),
    };

    const update = {
      $setOnInsert: { id: uuidv4(), createdBy: userId, ...(data.streamId ? { streamId: data.streamId } : {}) },
      $set: {
        teacherId:   effectiveTeacherId,
        teacherName,
        className:   data.classId,   // will be enriched below
        subjectName: topic.subjectName || '',
        topicTitle:  topic.title,
        subtopicTitle: subtopic?.title || '',
        coveredAt:   data.coveredAt || new Date().toISOString(),
        notes:       data.notes || '',
        updatedBy:   userId,
      },
    };

    // Enrich with className
    const cls = await tenantModel('classes', tenantContext(req)).findOne({ id: data.classId, schoolId }).select('name').lean();
    if (cls) update.$set.className = cls.name;

    const Coverage = tenantModel('lesson_coverage', tenantContext(req));
    const studentIds = [...new Set(data.studentIds || [])];
    if (studentIds.length) {
      // Only students of this class (and of this stream, for a stream-
      // scoped assignment) — never a student the teacher doesn't teach.
      const stuFilter = { schoolId, id: { $in: studentIds }, classId: data.classId };
      if (data.streamId) stuFilter.streamId = data.streamId;
      const students = await tenantModel('students', tenantContext(req))
        .find(stuFilter).select('id firstName lastName').lean();
      if (students.length !== studentIds.length) {
        return E.validation(res, [{ field: 'studentIds', message: `Some selected students are not in this ${data.streamId ? 'stream' : 'class'}.` }]);
      }
      const records = [];
      for (const st of students) {
        const studentName = [st.firstName, st.lastName].filter(Boolean).join(' ');
        records.push(await Coverage.findOneAndUpdate(
          { ...filter, studentId: st.id },
          { $setOnInsert: { ...update.$setOnInsert, id: uuidv4(), studentId: st.id }, $set: { ...update.$set, studentName } },
          { new: true, upsert: true, runValidators: false },
        ).lean());
      }
      return ok(res, { students: records.length, records });
    }

    const doc = await Coverage.findOneAndUpdate({ ...filter, ...CLASS_LEVEL }, update, { new: true, upsert: true, runValidators: false }).lean();
    return ok(res, doc);
  } catch (err) { console.error('[lessons/coverage POST]', err); return E.serverError(res); }
});

/* ── Unticking from a stream (v5.283.0) ─────────────────────────
   The stream's own tick is deleted (own records only, unless admin). A
   whole-class tick also covers the other streams, so it is never deleted
   from here: it stops counting for this stream (notForStreams). Any
   teacher of the subject in this stream may do that, whoever ticked it. */
/* Taking back one's own tick needs only the coverage row. Leadership may take back
   anyone's, with the Lesson Plan delete right that always asked for (v5.355.0). */
async function _mayUntickAny(req) { return isAdmin(req) && await hasPermission(req, 'lessons', 'delete'); }

async function _untickForStream(req, { classId, subjectId, topicId, streamId, subtopicPart, academicYear }) {
  const { schoolId, userId } = req.jwtUser;
  const admin = await _mayUntickAny(req);
  const Coverage = tenantModel('lesson_coverage', tenantContext(req));
  const item = { schoolId, classId, subjectId, topicId, ...subtopicPart, ...(academicYear ? { academicYear } : {}), ...CLASS_LEVEL };

  const own = await Coverage.deleteMany({ ...item, streamId, ...(admin ? {} : { teacherId: userId }) });

  const teaches = admin
    ? !!(await tenantModel('streams', tenantContext(req)).findOne({ schoolId, id: streamId }).select('id').lean())
    : (await _teacherAssignments(schoolId, userId)).some(a => a.classId === classId && a.subjectId === subjectId && (!a.streamId || a.streamId === streamId));
  const left = teaches
    ? await Coverage.updateMany(
        { ...item, streamId: { $exists: false }, notForStreams: { $ne: streamId } },
        { $addToSet: { notForStreams: streamId }, $set: { updatedBy: userId } },
      )
    : null;
  return (own?.deletedCount || 0) + (left?.modifiedCount || 0);
}

/* ── DELETE /api/lessons/coverage/:id ─ unmark coverage ───────
   ?streamId = unticked from that stream's card. */
router.delete('/coverage/:id', authMiddleware, PLAN, MODGATE, rbac('lessons', 'delete', 'coverage'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const { streamId } = req.query;
    const filter = { id: req.params.id, schoolId };
    const tick = await tenantModel('lesson_coverage', tenantContext(req)).findOne(filter).lean();
    if (!tick) return E.notFound(res, 'Coverage record not found');

    if (streamId && !tick.studentId) {
      if (tick.streamId && tick.streamId !== streamId) return E.notFound(res, 'Coverage record not found');
      const changed = await _untickForStream(req, {
        classId: tick.classId, subjectId: tick.subjectId, topicId: tick.topicId, streamId: String(streamId), academicYear: tick.academicYear,
        subtopicPart: { subtopicId: tick.subtopicId || null },   // null also matches a missing field
      });
      if (!changed) return E.notFound(res, 'Coverage record not found');
      return ok(res, { id: req.params.id, deleted: true });
    }

    // Teachers can only delete their own records
    if (!(await _mayUntickAny(req))) {
      filter.teacherId = userId;
      // A whole-class tick also covers the other streams: a teacher of one
      // stream only (a page open since before v5.283.0) must not delete it.
      if (!tick.studentId && !tick.streamId && tick.teacherId === userId) {
        const mine = (await _teacherAssignments(schoolId, userId)).filter(a => a.classId === tick.classId && a.subjectId === tick.subjectId);
        if (mine.length && mine.every(a => a.streamId)) {
          return E.conflict(res, 'This was ticked for the whole class. Refresh the page, then untick it for your stream.');
        }
      }
    }

    const doc = await tenantModel('lesson_coverage', tenantContext(req)).findOneAndDelete(filter);
    if (!doc) return E.notFound(res, 'Coverage record not found');
    return ok(res, { id: req.params.id, deleted: true });
  } catch (err) { console.error('[lessons/coverage DELETE/:id]', err); return E.serverError(res); }
});

/* ── DELETE /api/lessons/coverage (bulk unmark for class-subject-[stream-]topic) */
router.delete('/coverage', authMiddleware, PLAN, MODGATE, rbac('lessons', 'delete', 'coverage'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const { classId, subjectId, streamId, topicId, subtopicId, studentId } = req.query;
    if (!classId || !subjectId || !topicId) {
      return E.validation(res, [{ field: 'classId', message: 'classId, subjectId, and topicId are required' }]);
    }

    if (streamId && !studentId) {
      const deleted = await _untickForStream(req, {
        classId, subjectId, topicId, streamId: String(streamId), subtopicPart: subtopicId ? { subtopicId } : {},
      });
      return ok(res, { deleted });
    }

    // ?studentId removes one student's individual mark; without it only the
    // whole-class mark goes — students marked individually keep theirs.
    const filter = { schoolId, classId, subjectId, topicId, ..._streamFilterPart(streamId), ...(studentId ? { studentId } : CLASS_LEVEL) };
    if (subtopicId) filter.subtopicId = subtopicId;
    if (!(await _mayUntickAny(req))) filter.teacherId = userId;

    const result = await tenantModel('lesson_coverage', tenantContext(req)).deleteMany(filter);
    return ok(res, { deleted: result.deletedCount });
  } catch (err) { console.error('[lessons/coverage DELETE bulk]', err); return E.serverError(res); }
});

/* ═══════════════════════════════════════════════════════════════
   LESSON PLAN ROUTES  (Trinitas + Trinity, 2026-09)
   One lesson plan document per lesson (class[-stream]-subject-date).
   A teacher plans several in one sitting for a whole week, but each
   saves as its own record — there is no separate "week" entity.
   ═══════════════════════════════════════════════════════════════ */

/* Term/year display label for a resolved {academicYearId, termId} pair —
   term NUMBER is derived from array position, same convention
   academic-config.js's _resolveCurrentPeriod already uses (terms have no
   stored name, just start/end dates in order). */
async function _periodLabel(schoolId, ctx, academicYearId, termId) {
  if (!academicYearId) return '';
  const year = await tenantModel('academic_years', ctx).findOne({ schoolId, id: academicYearId }).select('name terms').lean();
  if (!year) return '';
  const terms = Array.isArray(year.terms) ? year.terms : [];
  const idx = terms.findIndex(t => t.id === termId);
  return idx >= 0 ? `Term ${idx + 1}, ${year.name || ''}`.trim() : (year.name || '');
}

function _enrichPlan(doc, periodLabel) {
  return { ...doc, weekStart: _weekStartOf(doc.date), termYearLabel: periodLabel ?? '' };
}

/* ── GET /api/lessons/plans ─ list (own by default; admin/HOD can filter by teacher) */
router.get('/plans', authMiddleware, PLAN, MODGATE, rbac('lessons', 'read'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const { classId, subjectId, streamId, teacherId, dateFrom, dateTo, topicId } = req.query;

    const filter = { schoolId };
    if (classId)    filter.classId    = classId;
    if (subjectId)  filter.subjectId  = subjectId;
    if (topicId)    filter.topicId    = topicId;
    // A plan made for the whole class belongs to each of its streams too (v5.283.0).
    if (streamId) filter.$or = [{ streamId }, { streamId: { $exists: false } }, { streamId: null }];
    else if (streamId !== undefined) Object.assign(filter, _streamFilterPart(undefined));
    if (dateFrom || dateTo) {
      filter.date = {};
      if (dateFrom) filter.date.$gte = dateFrom;
      if (dateTo)   filter.date.$lte = dateTo;
    }

    // Non-admin/HOD: always their own, regardless of what teacherId was
    // asked for — this is a personal planning record, not shared reference
    // data like syllabus topics, so it doesn't get the "intentionally open"
    // treatment those routes use.
    if (!(await _canSeeAllPlans(req))) {
      filter.teacherId = userId;
    } else if (teacherId) {
      filter.teacherId = teacherId;
    }

    const docs = await tenantModel('lesson_plans', tenantContext(req)).find(filter).sort({ date: -1, createdAt: -1 }).lean();

    const yearIds = [...new Set(docs.map(d => d.academicYearId).filter(Boolean))];
    const labels = {};
    await Promise.all(yearIds.map(async yid => {
      const sample = docs.find(d => d.academicYearId === yid);
      labels[yid + '__' + (sample.termId || '')] = await _periodLabel(schoolId, tenantContext(req), yid, sample.termId);
    }));

    const enriched = docs.map(d => _enrichPlan(d, labels[(d.academicYearId || '') + '__' + (d.termId || '')]));
    return ok(res, enriched);
  } catch (err) { console.error('[lessons/plans GET]', err); return E.serverError(res); }
});

/* ── GET /api/lessons/plans/shareable ─ a colleague's plan, same class+subject ──
   Empty (not an error) whenever sharing is off — a client checking
   availability just sees nothing to offer. GET /plans itself is
   completely untouched by this: it still only ever returns the caller's
   own records, exactly as before this feature existed. */
router.get('/plans/shareable', authMiddleware, PLAN, MODGATE, rbac('lessons', 'read'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const { classId, subjectId } = req.query;
    if (!classId || !subjectId) {
      return E.validation(res, [{ field: 'classId', message: 'classId and subjectId are required.' }]);
    }

    const school = await _model('schools').findOne({ id: schoolId }, { lessonPlanSharing: 1 }).lean();
    if ((school?.lessonPlanSharing?.mode ?? 'own') !== 'shared_within_class') return ok(res, []);

    if (!isAdmin(req)) {
      const assignments = await _importAssignments(schoolId, userId, classId, subjectId);
      if (!assignments.length) return E.forbidden(res, 'This class is not in your teaching assignments.');
    }

    const docs = await tenantModel('lesson_plans', tenantContext(req))
      .find({ schoolId, classId, subjectId, teacherId: { $ne: userId } })
      .select('id teacherId teacherName classId className streamId streamName subjectId subjectName date topicTitle subtopicTitle objectives')
      .sort({ date: -1 })
      .lean();
    return ok(res, docs);
  } catch (err) { console.error('[lessons/plans/shareable GET]', err); return E.serverError(res); }
});

/* ── POST /api/lessons/plans/:id/copy ─ adopt a colleague's plan as your own ──
   Creates a brand-new, independently-owned plan with the source's content
   — never modifies the source, never grants write access to it, and never
   auto-applies to a stream the copying teacher isn't actually assigned to.
   "review and publish for his or her stream" (the user's own phrasing) —
   the copy is a normal editable draft from here, not a shared live
   document. Gated by plain lessons:create (mirrors the existing
   /topics/copy-from precedent — copying is just an alternate way to
   populate a normal create, not a bulk/sensitive action). */
router.post('/plans/:id/copy', authMiddleware, PLAN, MODGATE, rbac('lessons', 'create', 'create'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const { targetStreamId, date: dateOverride } = req.body || {};

    const school = await _model('schools').findOne({ id: schoolId }, { lessonPlanSharing: 1 }).lean();
    if ((school?.lessonPlanSharing?.mode ?? 'own') !== 'shared_within_class' && !isAdmin(req)) {
      return E.forbidden(res, 'Lesson plan sharing is not enabled for this school.');
    }

    const source = await tenantModel('lesson_plans', tenantContext(req)).findOne({ id: req.params.id, schoolId }).lean();
    if (!source) return E.notFound(res, 'Lesson plan not found');

    let streamName = '';
    if (!isAdmin(req)) {
      const assignments = await _importAssignments(schoolId, userId, source.classId, source.subjectId);
      if (targetStreamId) {
        const match = assignments.find(a => a.streamId === targetStreamId);
        if (!match) return E.forbidden(res, 'You are not assigned to that stream for this class+subject.');
        streamName = match.streamName ?? '';
      } else if (!assignments.some(a => !a.streamId)) {
        return E.forbidden(res, 'You are not assigned to this class+subject as a whole class — specify targetStreamId.');
      }
    }

    // The copy belongs to whoever duplicated it, not to the author of the
    // plan they copied — teacherId below is the caller, and the name has to
    // agree with it or the shared plan reads as signed by the wrong person.
    const teacherName = await _teacherNameFor(req, userId);

    const doc = await tenantModel('lesson_plans', tenantContext(req)).create({
      id: uuidv4(),
      schoolId,
      teacherId: userId,
      teacherName,
      classId: source.classId,
      className: source.className ?? '',
      ...(targetStreamId ? { streamId: targetStreamId, streamName } : {}),
      subjectId: source.subjectId,
      subjectName: source.subjectName ?? '',
      date: dateOverride || source.date,
      academicYearId: source.academicYearId,
      termId: source.termId,
      ...(source.topicId ? { topicId: source.topicId } : {}),
      topicTitle: source.topicTitle || '',
      ...(source.subtopicId ? { subtopicId: source.subtopicId } : {}),
      ...(source.subtopicTitle ? { subtopicTitle: source.subtopicTitle } : {}),
      objectives: source.objectives || '',
      activities: source.activities || '',
      resources: source.resources || '',
      remarks: source.remarks || '',
      differentiation: source.differentiation || { low: '', middle: '', high: '' },
      assessment: source.assessment || '',
      homework: source.homework || '',
      reflection: { wentWell: '', betterIf: '', improvement: '' },
      customFields: [],
      fieldLabels: source.fieldLabels || {},
      copiedFrom: { planId: source.id, teacherId: source.teacherId, teacherName: source.teacherName ?? '' },
      createdBy: userId,
      updatedBy: userId,
    });
    const plain = doc.toObject ? doc.toObject() : doc;
    return created(res, _enrichPlan(plain, ''));
  } catch (err) { console.error('[lessons/plans/:id/copy POST]', err); return E.serverError(res); }
});

/* ── GET /api/lessons/plans/week-status ─ timetable-aware reminder ─
   Requested directly (2026-09): "once teachers timetable is connected the
   system is aware how many lessons a week needs to be planned for, and
   reminds the teacher [of] the lessons not planned for."

   teaching_assignments only says WHO teaches WHAT — it has no day/period
   granularity, so it can't answer "how many lessons a week". The
   TIMETABLE is the actual source of truth for that: real, recurring
   day/period slots (timetable.js's SlotSchema). This route walks the
   caller's own real 'lesson'-type timetable slots, resolves each one to
   an actual calendar date within the requested week, and cross-references
   lesson_plans for that same window — self-service only (this is "your
   own reminder", not an oversight tool; matches /my-classes' own scope).

   Placed BEFORE GET /plans/:id so Express doesn't match "week-status" as
   an :id param. */
router.get('/plans/week-status', authMiddleware, PLAN, MODGATE, rbac('lessons', 'read'), async (req, res) => {
  try {
    const { schoolId, userId, email } = req.jwtUser;
    // Local date getters (not toISOString, which is always UTC) — this
    // server's real deployment timezone (Africa/Nairobi, UTC+3) means
    // `new Date().toISOString()` reports YESTERDAY's date for the first 3
    // hours of every local day. Same underlying bug class this whole
    // route's date math was just fixed for below — see _weekStartOf's own
    // comment for the full story and how it was actually found.
    const _now = new Date();
    const todayLocal = `${_now.getFullYear()}-${String(_now.getMonth() + 1).padStart(2, '0')}-${String(_now.getDate()).padStart(2, '0')}`;
    const requestedDate = req.query.weekStart || todayLocal;
    const weekStart = _weekStartOf(requestedDate);
    if (!weekStart) return E.validation(res, [{ field: 'weekStart', message: 'Invalid date' }]);
    const weekEnd = (() => {
      const d = new Date(`${weekStart}T00:00:00Z`);
      d.setUTCDate(d.getUTCDate() + 6);
      return d.toISOString().slice(0, 10);
    })();

    // timetable.teacherId has been written under two different identities
    // historically in this codebase (the teachers-collection id and the
    // account userId — see teacher-portal.js's identical $or, and
    // DEVELOPER_GUIDE.md §51 for the full finding). Matching both here,
    // rather than picking one, is the same pragmatic answer already
    // established elsewhere — not a fix for that deeper inconsistency,
    // which stays out of scope for this route same as it did there.
    const teacher = await resolveTeacher(userId, email, schoolId).catch(() => null);
    const teacherIdOr = [{ teacherId: userId }, ...(teacher?.id && teacher.id !== userId ? [{ teacherId: teacher.id }] : [])];

    // Teachers plan from the published timetable; editors from the draft (utils/timetable-publish.js).
    const Timetable = await timetableReaderFor(req);
    const slots = await Timetable.find({ schoolId, isActive: true, type: 'lesson', $or: teacherIdOr })
      .select('classId streamId subjectId day').lean();

    const DAY_INDEX = { monday: 0, tuesday: 1, wednesday: 2, thursday: 3, friday: 4, saturday: 5, sunday: 6 };
    function dateForDay(day) {
      const d = new Date(`${weekStart}T00:00:00Z`);
      d.setUTCDate(d.getUTCDate() + (DAY_INDEX[day] ?? 0));
      return d.toISOString().slice(0, 10);
    }

    // Dedupe to distinct {classId, subjectId, streamId, date} — a double
    // period on the same day for the same class-subject is ONE lesson to
    // plan, matching lesson_plans' own date-level (not period-level)
    // granularity. A slot with no subjectId (shouldn't normally happen for
    // type:'lesson', but real data drifts) can't be matched to a plan at
    // all, so it's skipped rather than counted as permanently unplannable.
    // A whole-class lesson still on the timetable, of a teacher since moved to
    // one stream (v5.282.0), is that stream's lesson. With several streams,
    // or any whole-class assignment, it stays a whole-class lesson.
    const myRows = await tenantModel('teaching_assignments', tenantContext(req))
      .find({ schoolId, $or: teacherIdOr }).select('classId subjectId streamId').lean();
    const onlyStream = (classId, subjectId) => {
      const of = new Set(myRows.filter(a => a.classId === classId && a.subjectId === subjectId).map(a => a.streamId || ''));
      return of.size === 1 ? ([...of][0] || null) : null;
    };
    const requiredMap = new Map();
    for (const s of slots) {
      if (!s.subjectId) continue;
      const date = dateForDay(s.day);
      const streamId = s.streamId || onlyStream(s.classId, s.subjectId);
      const key = `${s.classId}__${s.subjectId}__${streamId || ''}__${date}`;
      requiredMap.set(key, { classId: s.classId, subjectId: s.subjectId, streamId, date, day: s.day });
    }
    const required = [...requiredMap.values()];

    const LessonPlans = tenantModel('lesson_plans', tenantContext(req));
    const plans = await LessonPlans.find({ schoolId, $or: teacherIdOr, date: { $gte: weekStart, $lte: weekEnd } })
      .select('classId subjectId streamId date').lean();
    const plannedKeys = new Set(plans.map(p => `${p.classId}__${p.subjectId || ''}__${p.streamId || ''}__${p.date}`));
    // A plan made for the whole class that day covers each of its streams.
    const isPlanned = (r) => plannedKeys.has(`${r.classId}__${r.subjectId}__${r.streamId || ''}__${r.date}`)
      || plannedKeys.has(`${r.classId}__${r.subjectId}____${r.date}`);

    const classIds   = [...new Set(required.map(r => r.classId))];
    const subjectIds = [...new Set(required.map(r => r.subjectId))];
    const streamIds  = [...new Set(required.map(r => r.streamId).filter(Boolean))];
    const [classes, subjects, streams] = await Promise.all([
      classIds.length   ? tenantModel('classes', tenantContext(req)).find({ schoolId, id: { $in: classIds } }).select('id name').lean()     : [],
      subjectIds.length ? tenantModel('subjects', tenantContext(req)).find({ schoolId, id: { $in: subjectIds } }).select('id name').lean()   : [],
      streamIds.length  ? tenantModel('streams', tenantContext(req)).find({ schoolId, id: { $in: streamIds } }).select('id name').lean()     : [],
    ]);
    const classMap = Object.fromEntries(classes.map(c => [c.id, c.name]));
    const subjectMap = Object.fromEntries(subjects.map(s => [s.id, s.name]));
    const streamMap = Object.fromEntries(streams.map(s => [s.id, s.name]));

    const byAssignment = {};
    required.forEach(r => {
      const gKey = `${r.classId}__${r.subjectId}__${r.streamId || ''}`;
      if (!byAssignment[gKey]) {
        byAssignment[gKey] = {
          classId: r.classId, className: classMap[r.classId] || '',
          subjectId: r.subjectId, subjectName: subjectMap[r.subjectId] || '',
          streamId: r.streamId, streamName: r.streamId ? (streamMap[r.streamId] || '') : null,
          required: 0, planned: 0, unplannedDates: [],
        };
      }
      byAssignment[gKey].required++;
      if (isPlanned(r)) byAssignment[gKey].planned++;
      else byAssignment[gKey].unplannedDates.push(r.date);
    });
    const assignments = Object.values(byAssignment).sort((a, b) => a.className.localeCompare(b.className));

    const unplanned = required
      .filter(r => !isPlanned(r))
      .map(r => ({
        ...r, className: classMap[r.classId] || '', subjectName: subjectMap[r.subjectId] || '',
        streamName: r.streamId ? (streamMap[r.streamId] || '') : null,
      }))
      .sort((a, b) => a.date.localeCompare(b.date));

    return ok(res, {
      weekStart, weekEnd,
      totalRequired: required.length,
      totalPlanned: required.length - unplanned.length,
      assignments,
      unplanned,
    });
  } catch (err) { console.error('[lessons/plans/week-status GET]', err); return E.serverError(res); }
});

/* ── GET /api/lessons/plans/:id ─ single record ─────────────── */
router.get('/plans/:id', authMiddleware, PLAN, MODGATE, rbac('lessons', 'read'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const doc = await tenantModel('lesson_plans', tenantContext(req)).findOne({ id: req.params.id, schoolId }).lean();
    if (!doc) return E.notFound(res, 'Lesson plan not found');
    if (doc.teacherId !== userId && !(await _canSeeAllPlans(req))) return E.forbidden(res, 'This is not your lesson plan.');

    const periodLabel = await _periodLabel(schoolId, tenantContext(req), doc.academicYearId, doc.termId);
    return ok(res, _enrichPlan(doc, periodLabel));
  } catch (err) { console.error('[lessons/plans GET/:id]', err); return E.serverError(res); }
});

/* ── POST /api/lessons/plans ─ create ───────────────────────── */
router.post('/plans', authMiddleware, PLAN, MODGATE, rbac('lessons', 'create', 'create'), scopeMiddleware, async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const { data, error } = _validate(LessonPlanSchema, req.body);
    if (error) return E.validation(res, error);

    // Same ownership rule as POST /coverage: a non-admin can only plan for
    // a class[-stream] they actually teach; admin retains submit-on-behalf.
    // Lessons' own narrower floor (resolveLessonsScope) — see GET
    // /coverage's comment for why the generic req.scope isn't trusted here.
    if (!isAdmin(req)) {
      const _originalScope = req.scope;
      req.scope = await ScopeEngine.resolveLessonsScope(req);
      const _inScope = ScopeEngine.isClassInScope(req, 'lessons', data.classId, data.streamId);
      req.scope = _originalScope;
      if (!_inScope) return E.forbidden(res, 'This class is not in your teaching assignments.');
    }
    const effectiveTeacherId = (isAdmin(req) && data.teacherId) ? data.teacherId : userId;

    // The precondition Trinitas/Trinity asked for — "topics must be
    // updated first" — isn't a separate check, it falls out of topicId
    // being required and validated here: a subject with zero topics has
    // nothing a client picker could have sent.
    const topic = await tenantModel('syllabus_topics', tenantContext(req))
      .findOne({ id: data.topicId, schoolId, subjectId: data.subjectId, ..._topicClassFilterPart(data.classId) }).lean();
    if (!topic) return E.notFound(res, 'Topic not found for this subject — add topics under Lesson Plan → Topics first.');
    if (data.subtopicId && !(topic.subtopics || []).some(st => st.id === data.subtopicId)) {
      return E.notFound(res, 'Subtopic not found on this topic');
    }

    const period = await resolveAcademicPeriod(schoolId, tenantContext(req), { academicYearId: data.academicYearId, termId: data.termId });
    if (period.error) return E.badRequest(res, period.error);

    const [cls, subject, stream] = await Promise.all([
      tenantModel('classes', tenantContext(req)).findOne({ id: data.classId, schoolId }).select('name').lean(),
      tenantModel('subjects', tenantContext(req)).findOne({ id: data.subjectId, schoolId }).select('name').lean(),
      data.streamId ? tenantModel('streams', tenantContext(req)).findOne({ id: data.streamId, schoolId }).select('name').lean() : null,
    ]);

    const teacherName = await _teacherNameFor(req, effectiveTeacherId);

    // Snapshot the EFFECTIVE label for every builtin field at creation time
    // — a school renaming "Remarks" to "Notes" next term must never rewrite
    // what this specific plan displays as, the same "retrievable for later
    // reference" guarantee customFields' own {key,label,value} shape gives
    // custom fields. The PDF/detail view read fieldLabels, never the live
    // template, for exactly this record.
    const schoolDoc = await _model('schools').findOne({ id: schoolId }, { lessonPlanTemplate: 1 }).lean();
    const template = _mergeTemplate(schoolDoc?.lessonPlanTemplate);
    const fieldLabels = Object.fromEntries(template.fields.filter(f => f.builtin).map(f => [f.key, f.label]));

    const missing = _missingRequiredFields(data, template);
    if (missing.length) return E.validation(res, missing.map(label => ({ field: label, message: `"${label}" is required` })));

    const doc = await tenantModel('lesson_plans', tenantContext(req)).create({
      id: uuidv4(),
      schoolId,
      teacherId:   effectiveTeacherId,
      teacherName,
      classId:     data.classId,
      className:   cls?.name ?? '',
      ...(data.streamId ? { streamId: data.streamId, streamName: stream?.name ?? '' } : {}),
      subjectId:   data.subjectId,
      subjectName: subject?.name ?? '',
      date:        data.date,
      academicYearId: period.academicYearId,
      termId:         period.termId,
      topicId:     data.topicId,
      topicTitle:  topic.title,
      ...(data.subtopicId ? { subtopicId: data.subtopicId, subtopicTitle: (topic.subtopics || []).find(st => st.id === data.subtopicId)?.title ?? '' } : {}),
      objectives:  data.objectives,
      activities:  data.activities,
      resources:   data.resources,
      remarks:     data.remarks,
      differentiation: data.differentiation,
      assessment:  data.assessment,
      homework:    data.homework,
      reflection:  data.reflection,
      customFields: data.customFields,
      fieldLabels,
      createdBy:   userId,
      updatedBy:   userId,
    });

    const plain = doc.toObject ? doc.toObject() : doc;
    const periodLabel = await _periodLabel(schoolId, tenantContext(req), plain.academicYearId, plain.termId);
    return created(res, _enrichPlan(plain, periodLabel));
  } catch (err) { console.error('[lessons/plans POST]', err); return E.serverError(res); }
});

/* ── PUT /api/lessons/plans/:id ─ update (incl. Reflection) ─── */
router.put('/plans/:id', authMiddleware, PLAN, MODGATE, rbac('lessons', 'update', ['edit', 'plans_all']), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const { data, error } = _validate(LessonPlanUpdateSchema, req.body);
    if (error) return E.validation(res, error);

    const existing = await tenantModel('lesson_plans', tenantContext(req)).findOne({ id: req.params.id, schoolId }).lean();
    if (!existing) return E.notFound(res, 'Lesson plan not found');
    // Reflection is the subject teacher's own — no HOD/admin edit carve-out,
    // matching "Reflection = its the subject teacher" exactly. Admin keeps
    // the same override every other lessons.js write route already has.
    if (existing.teacherId !== userId && !(await _canEditAllPlans(req))) return E.forbidden(res, 'This is not your lesson plan.');

    const update = { ...data, updatedBy: userId };
    if (data.differentiation) update.differentiation = { ...existing.differentiation, ...data.differentiation };
    if (data.reflection)      update.reflection      = { ...existing.reflection,      ...data.reflection };

    // Check the RESULTING merged state, not just the incoming diff — a
    // partial edit (e.g. only filling in Reflection weeks later) must never
    // appear to un-satisfy a required field that was already filled in at
    // creation, but it also must never be usable to sneak past a required
    // field this school added to the template after this plan was created.
    const schoolDocForReq = await _model('schools').findOne({ id: schoolId }, { lessonPlanTemplate: 1 }).lean();
    const templateForReq = _mergeTemplate(schoolDocForReq?.lessonPlanTemplate);
    const missing = _missingRequiredFields({ ...existing, ...update }, templateForReq);
    if (missing.length) return E.validation(res, missing.map(label => ({ field: label, message: `"${label}" is required` })));

    // Re-validate topic/subtopic only if the caller actually changed them —
    // avoids a redundant lookup on the common case (editing Reflection
    // weeks later, topicId untouched).
    if (data.topicId && data.topicId !== existing.topicId) {
      const topic = await tenantModel('syllabus_topics', tenantContext(req))
        .findOne({ id: data.topicId, schoolId, subjectId: existing.subjectId, ..._topicClassFilterPart(existing.classId) }).lean();
      if (!topic) return E.notFound(res, 'Topic not found');
      update.topicTitle = topic.title;
      if (data.subtopicId) {
        const st = (topic.subtopics || []).find(s => s.id === data.subtopicId);
        if (!st) return E.notFound(res, 'Subtopic not found on this topic');
        update.subtopicTitle = st.title;
      }
    }

    const doc = await tenantModel('lesson_plans', tenantContext(req)).findOneAndUpdate(
      { id: req.params.id, schoolId }, update, { new: true, runValidators: false }
    ).lean();

    const periodLabel = await _periodLabel(schoolId, tenantContext(req), doc.academicYearId, doc.termId);
    return ok(res, _enrichPlan(doc, periodLabel));
  } catch (err) { console.error('[lessons/plans PUT/:id]', err); return E.serverError(res); }
});

/* ── DELETE /api/lessons/plans/:id ──────────────────────────── */
router.delete('/plans/:id', authMiddleware, PLAN, MODGATE, rbac('lessons', 'delete', ['delete', 'plans_all']), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const filter = { id: req.params.id, schoolId };
    if (!(await _canDeleteAllPlans(req))) filter.teacherId = userId; // same "own records only" rule as DELETE /coverage/:id

    const doc = await tenantModel('lesson_plans', tenantContext(req)).findOneAndDelete(filter);
    if (!doc) return E.notFound(res, 'Lesson plan not found');
    return ok(res, { id: req.params.id, deleted: true });
  } catch (err) { console.error('[lessons/plans DELETE/:id]', err); return E.serverError(res); }
});

/* ── GET /api/lessons/plans/:id/pdf ─ printable/exportable copy ─
   "Should be something like the template, but picked from the system's
   own school settings" — the school's own name/logo (Settings → School),
   not Trinitas's literal letterhead, so this renders correctly for every
   school that turns the feature on, not just the two that asked for it. */
router.get('/plans/:id/pdf', authMiddleware, PLAN, MODGATE, rbac('lessons', 'read'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const plan = await tenantModel('lesson_plans', tenantContext(req)).findOne({ id: req.params.id, schoolId }).lean();
    if (!plan) return E.notFound(res, 'Lesson plan not found');
    if (plan.teacherId !== userId && !(await _canSeeAllPlans(req))) return E.forbidden(res, 'This is not your lesson plan.');

    const [school, periodLabel] = await Promise.all([
      _model('schools').findOne({ id: schoolId }, { name: 1, logoUrl: 1 }).lean(),
      _periodLabel(schoolId, tenantContext(req), plan.academicYearId, plan.termId),
    ]);

    let PDFDocument;
    try { PDFDocument = require('pdfkit'); }
    catch { return res.status(501).json({ error: 'pdfkit not installed. Run: npm install pdfkit' }); }

    const { fetchImageBuf, _buildLessonPlanPDF } = require('../utils/lesson-plan-pdf');
    const schoolLogo = await fetchImageBuf(school?.logoUrl).catch(() => null);

    const pdfDoc  = new PDFDocument({ margin: 40, size: 'A4' });
    const buffers = [];
    pdfDoc.on('data', chunk => buffers.push(chunk));
    pdfDoc.on('end', () => {
      const pdf = Buffer.concat(buffers);
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `inline; filename="lesson-plan-${plan.id}.pdf"`);
      res.setHeader('Content-Length', pdf.length);
      res.send(pdf);
    });

    _buildLessonPlanPDF(pdfDoc, _enrichPlan(plan, periodLabel), school, { schoolLogo });
    pdfDoc.end();
  } catch (err) { console.error('[lessons/plans/:id/pdf GET]', err); return E.serverError(res); }
});

/* ═══════════════════════════════════════════════════════════════
   ADMIN / HOD / PORTAL SUMMARY ROUTES
   ═══════════════════════════════════════════════════════════════ */

/* ── GET /api/lessons/summary ─ school-wide overview (admin/HOD) */
/*
  Returns all teaching assignments enriched with coverage %.
  Used by admin/HOD overview grid.
*/
router.get('/summary', authMiddleware, PLAN, MODGATE, async (req, res) => { // rbac: isHodOrAdmin() below — real custom guard
  try {
    // Fix: this route was documented "admin/HOD" (see comment above) but had
    // no actual enforcement — any authenticated user, including students,
    // could pull the full school-wide teacher coverage overview. Reuses the
    // same isHodOrAdmin() guard /pending-teachers already uses below.
    // "Manage All Lesson Plans" (View) opens the Overview too: it is the screen
    // every teacher's plans are reached from (v5.298.0).
    if (!(await _canSeeAllPlans(req))) return E.forbidden(res, 'HOD or admin access required');

    const { schoolId } = req.jwtUser;
    const { academicYear: yearQ, subjectId, classId, departmentId } = req.query;

    const school = await _model('schools').findOne({ id: schoolId }, { academicYear: 1 }).lean();
    const academicYear = yearQ || school?.academicYear || String(new Date().getFullYear());

    // Same selection as the export (utils/coverage-report.js): names filled from
    // their records (v5.287.0); department = the subject's current one, since
    // assignments rarely carry it (v5.288.0). Only plain strings are used as filters.
    const str = (v) => (typeof v === 'string' ? v.trim() : '');
    const assignments = await findCoverageAssignments(tenantContext(req), schoolId, {
      subjectId: str(subjectId), classId: str(classId), departmentId: str(departmentId),
    });

    // Aggregate topics count per subject[-class] — grouped by classId too
    // (not just subjectId) so a Year 7-scoped topic set never inflates a
    // Year 8 row's total, matching the same class-scoping fix as GET
    // /coverage above.
    const topicsFor = {};   // key → topics
    const uniqueSubjectClass = [...new Set(assignments.map(a => `${a.subjectId}__${a.classId}`))];
    await Promise.all(uniqueSubjectClass.map(async key => {
      const [sid, cid] = key.split('__');
      const topics = await tenantModel('syllabus_topics', tenantContext(req))
        .find({ schoolId, subjectId: sid, academicYear, ..._topicClassFilterPart(cid) }).select('id subtopics').lean();
      topicsFor[key] = topics;
    }));

    // Ticks that count per class-subject[-stream]: utils/topic-coverage.js.
    const progress = {};
    await Promise.all(assignments.map(async a => {
      const ticks = await tenantModel('lesson_coverage', tenantContext(req)).find({
        schoolId, classId: a.classId, subjectId: a.subjectId, academicYear, ...coverageStreamFilter(a.streamId), ...CLASS_LEVEL,
      }).select('topicId subtopicId').lean();
      progress[`${a.classId}__${a.subjectId}__${a.streamId ?? ''}`] = leafProgress(topicsFor[`${a.subjectId}__${a.classId}`] || [], ticks);
    }));

    const rows = assignments.map(a => {
      const { totalItems, coveredItems } = progress[`${a.classId}__${a.subjectId}__${a.streamId ?? ''}`];
      const pct = totalItems > 0 ? Math.round((coveredItems / totalItems) * 100) : 0;
      return {
        teacherId:   a.teacherId,
        teacherName: a.teacherName,
        classId:     a.classId,
        className:   a.className,
        streamId:    a.streamId ?? null,
        streamName:  a.streamName ?? null,
        subjectId:   a.subjectId,
        subjectName: a.subjectName,
        departmentId:   a.departmentId ?? null,
        departmentName: a.departmentName || null,
        totalItems,
        coveredItems,
        pct,
        academicYear,
      };
    });

    return ok(res, rows);
  } catch (err) { console.error('[lessons/summary GET]', err); return E.serverError(res); }
});

/* ── GET /api/lessons/coverage-report ─ export (admin/HOD) ── v5.287.0, v5.288.0
   Filters, all optional and combinable (none = the whole school): teacherId,
   classId, streamId (needs classId; also lists the class's whole-class
   assignments), subjectId, departmentId (the subject's current department).
   ?topics=1 adds each topic and subtopic. ?format=csv|pdf. Same people and same
   figures as GET /summary (utils/coverage-report.js). Read-only; audited.
   A PDF with every topic is limited to PDF_TOPIC_ROWS class-subjects: it is
   printed by one shared Chromium on a small server; the CSV has no limit. */
const PDF_TOPIC_ROWS = 150;
router.get('/coverage-report', authMiddleware, PLAN, MODGATE, async (req, res) => { // rbac: isHodOrAdmin() below — real custom guard, same as GET /summary
  try {
    if (!isHodOrAdmin(req)) return E.forbidden(res, 'HOD or admin access required');
    const { schoolId, userId } = req.jwtUser;
    const str = (v) => (typeof v === 'string' ? v.trim() : '');
    const filters = {
      teacherId: str(req.query.teacherId), classId: str(req.query.classId), streamId: str(req.query.streamId),
      subjectId: str(req.query.subjectId), departmentId: str(req.query.departmentId),
    };
    const format    = str(req.query.format);
    const withTopics = req.query.topics === '1' || req.query.topics === 'true';

    if (filters.streamId && !filters.classId) return E.validation(res, [{ field: 'streamId', message: 'A stream needs its class' }]);
    if (!['csv', 'pdf'].includes(format)) return E.validation(res, [{ field: 'format', message: 'format must be csv or pdf' }]);

    const ctx = tenantContext(req);
    const school = await _model('schools').findOne({ id: schoolId }, { name: 1, academicYear: 1 }).lean();
    const academicYear = str(req.query.academicYear) || school?.academicYear || String(new Date().getFullYear());

    const { rows } = await buildCoverageReport(ctx, schoolId, { ...filters, academicYear, withTopics });
    if (!rows.length) return E.notFound(res, 'No teaching assignments match these filters.');
    if (format === 'pdf' && withTopics && rows.length > PDF_TOPIC_ROWS) {
      return fail(res, 'TOO_LARGE', `This is ${rows.length} class-subjects. A PDF listing every topic can hold up to ${PDF_TOPIC_ROWS}: narrow the filters, untick List every topic, or download Excel (CSV), which has no limit.`, 422);
    }

    // Names for the heading come from the rows (every row shares a filtered value).
    const first = rows[0];
    const parts = [];
    if (filters.departmentId) parts.push(`Department: ${first.departmentName || '(department not found)'}`);
    if (filters.classId) parts.push(`Class: ${first.className}${filters.streamId ? ` · ${rows.find(r => !r.wholeClass)?.streamName || 'Stream'}` : ''}`);
    if (filters.subjectId) parts.push(`Subject: ${first.subjectName}`);
    if (filters.teacherId) parts.push(`Teacher: ${first.teacherName}`);
    const scopeLabel = parts.length ? parts.join(' · ') : 'Whole school';
    const slug = scopeLabel.replace(/(Department|Class|Subject|Teacher): /g, '')
      .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 80) || 'report';
    const filename = `lesson-coverage-${slug}-${academicYear.replace(/[^0-9A-Za-z-]+/g, '-')}.${format}`;

    AuditService.log({
      action: 'lessons.coverage_exported', actor: req.jwtUser, schoolId,
      target: { type: 'coverage_report', id: filters.teacherId || filters.classId || filters.subjectId || filters.departmentId || schoolId, label: scopeLabel },
      details: { format, withTopics, ...Object.fromEntries(Object.entries(filters).filter(([, v]) => v)), academicYear, rows: rows.length },
      req,
    });

    if (format === 'csv') {
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      return res.send(coverageCsv({ rows, academicYear }, { withTopics }));
    }

    const requester = await tenantModel('users', ctx).findOne({ schoolId, id: userId }).select('name').lean().catch(() => null);
    const data = { school, scopeLabel, academicYear, rows, withTopics, generatedByName: requester?.name || null };
    const pdf = await htmlToPdfBufferOrFallback(renderCoverageHtml(data), () => renderCoveragePdf(data));
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Content-Length', pdf.length);
    return res.send(pdf);
  } catch (err) { console.error('[lessons/coverage-report GET]', err); return E.serverError(res); }
});

/* ── GET /api/lessons/class-summary/:classId ─ student/parent portal */
/*
  Returns per-subject coverage for a class.
  Used in student and parent dashboards.
*/
router.get('/class-summary/:classId', authMiddleware, PLAN, MODGATE, async (req, res) => { // rbac: intentionally open — used by student/parent dashboards, see comment above
  try {
    const { schoolId } = req.jwtUser;
    const { classId } = req.params;
    const { academicYear: yearQ, studentId: summaryStudentId } = req.query;

    const school = await _model('schools').findOne({ id: schoolId }, { academicYear: 1 }).lean();
    const academicYear = yearQ || school?.academicYear || String(new Date().getFullYear());
    // ?studentId = that student's own progress (whole-class marks plus their
    // individual ones); otherwise whole-class marks only.
    // A student's progress also follows their own stream (utils/topic-coverage.js).
    let whoPart = CLASS_LEVEL;
    if (summaryStudentId) {
      const st = await tenantModel('students', tenantContext(req)).findOne({ schoolId, id: String(summaryStudentId) }).select('streamId').lean();
      whoPart = { $and: [_forStudentPart(String(summaryStudentId)), coverageStreamFilter(st?.streamId)] };
    }

    // Get subjects taught in this class via teaching assignments
    const assignments = await tenantModel('teaching_assignments', tenantContext(req))
      .find({ schoolId, classId })
      .select('subjectId subjectName teacherName')
      .lean();

    const uniqueBySubject = Object.values(
      assignments.reduce((acc, a) => { acc[a.subjectId] = a; return acc; }, {})
    );

    const rows = await Promise.all(uniqueBySubject.map(async (a) => {
      const topics = await tenantModel('syllabus_topics', tenantContext(req))
        .find({ schoolId, subjectId: a.subjectId, academicYear, ..._topicClassFilterPart(classId) })
        .select('id title subtopics order')
        .sort({ order: 1 })
        .lean();

      let totalItems = 0;
      topics.forEach(t => { totalItems += t.subtopics?.length ? t.subtopics.length : 1; });

      const coverageRecords = await tenantModel('lesson_coverage', tenantContext(req))
        .find({ schoolId, classId, subjectId: a.subjectId, academicYear, ...whoPart })
        .lean();

      const coveredKeys = new Set(coverageRecords.map(r =>
        r.subtopicId ? `${r.topicId}__${r.subtopicId}` : r.topicId
      ));

      // Enrich topics for the portal view
      const enrichedTopics = topics.map(t => {
        if (t.subtopics?.length) {
          const coveredSubs = t.subtopics.filter(st => coveredKeys.has(`${t.id}__${st.id}`)).length;
          return {
            title:    t.title,
            total:    t.subtopics.length,
            covered:  coveredSubs,
            pct:      Math.round((coveredSubs / t.subtopics.length) * 100),
          };
        }
        return {
          title:   t.title,
          total:   1,
          covered: coveredKeys.has(t.id) ? 1 : 0,
          pct:     coveredKeys.has(t.id) ? 100 : 0,
        };
      });

      const pct = totalItems > 0
        ? Math.round((enrichedTopics.reduce((n, t) => n + t.covered, 0) / totalItems) * 100)
        : 0;

      return {
        subjectId:   a.subjectId,
        subjectName: a.subjectName,
        teacherName: a.teacherName,
        totalItems,
        coveredItems: enrichedTopics.reduce((n, t) => n + t.covered, 0),
        pct,
        topics:      enrichedTopics,
        academicYear,
      };
    }));

    return ok(res, rows);
  } catch (err) { console.error('[lessons/class-summary GET]', err); return E.serverError(res); }
});

/* ── GET /api/lessons/pending-teachers ─ HOD: who hasn't updated */
/*
  Returns teachers who have uncovered topics for the current week.
  Used by HOD escalation view and reminder system.
*/
router.get('/pending-teachers', authMiddleware, PLAN, MODGATE, async (req, res) => { // rbac: isHodOrAdmin() below — real custom guard
  try {
    if (!isHodOrAdmin(req)) return E.forbidden(res, 'HOD or admin access required');
    const { schoolId } = req.jwtUser;
    const { academicYear: yearQ, subjectId, departmentId } = req.query;

    const school = await _model('schools').findOne({ id: schoolId }, { academicYear: 1 }).lean();
    const academicYear = yearQ || school?.academicYear || String(new Date().getFullYear());

    let assignFilter = { schoolId };
    if (subjectId)    assignFilter.subjectId    = subjectId;
    if (departmentId) assignFilter.departmentId = departmentId;

    const assignments = await tenantModel('teaching_assignments', tenantContext(req)).find(assignFilter).lean();

    // Group by teacher
    const byTeacher = {};
    assignments.forEach(a => {
      if (!byTeacher[a.teacherId]) {
        byTeacher[a.teacherId] = { teacherId: a.teacherId, teacherName: a.teacherName, classes: [] };
      }
      byTeacher[a.teacherId].classes.push({ classId: a.classId, className: a.className, streamId: a.streamId ?? null, streamName: a.streamName ?? null, subjectId: a.subjectId, subjectName: a.subjectName });
    });

    // Check coverage completeness per teacher. Each class-subject-[stream]
    // entry counts its OWN coverage — a teacher 100% done on one stream
    // and 0% on a sibling stream must still show as pending overall, not
    // be averaged/masked by a shared count that was never split per
    // stream to begin with.
    const results = await Promise.all(Object.values(byTeacher).map(async (t) => {
      let totalItems = 0, coveredItems = 0;
      await Promise.all(t.classes.map(async (c) => {
        const topics = await tenantModel('syllabus_topics', tenantContext(req))
          .find({ schoolId, subjectId: c.subjectId, academicYear, ..._topicClassFilterPart(c.classId) })
          .select('id subtopics').lean();
        const ticks = await tenantModel('lesson_coverage', tenantContext(req)).find({
          schoolId, classId: c.classId, subjectId: c.subjectId, academicYear, ...coverageStreamFilter(c.streamId), ...CLASS_LEVEL,
        }).select('topicId subtopicId').lean();
        const p = leafProgress(topics, ticks);
        totalItems += p.totalItems;
        coveredItems += p.coveredItems;
      }));

      const pct = totalItems > 0 ? Math.round((coveredItems / totalItems) * 100) : 100;
      return { ...t, totalItems, coveredItems, pct, hasPending: pct < 100 };
    }));

    return ok(res, results.filter(t => t.hasPending));
  } catch (err) { console.error('[lessons/pending-teachers GET]', err); return E.serverError(res); }
});

/* ═══════════════════════════════════════════════════════════════
   LESSON PLAN IMPORT  (.docx / .csv, 2026-09)

   Two-step, explicit-commit only — PREVIEW never writes a lesson_plans
   document; it resolves entities and classifies every row so the
   operator can review before anything is created. Gated by its own
   lessons__import permission (hasExplicitSubGrant, no coarse lessons:
   create fallback) — bulk-creating many plans from a document is a
   materially different, higher-blast-radius action than authoring one
   through the form, same reasoning as lessons__template.

   Teacher/class/subject/stream are all explicit pre-selection (query
   params referencing real records this teacher is actually assigned to)
   — never inferred from document text. Topic/Subtopic ARE free text on
   the created plan (topicId/subtopicId are left unset for imported
   plans) — approved decision: imports are not blocked on a pre-existing
   syllabus_topics entry, and the existing manual-entry topic picker is
   untouched (POST /plans's required-topicId behavior is unchanged).

   Idempotency: see computeContentHash in utils/lesson-plan-import-
   resolver.js for why date alone is NOT the identity key (double
   periods are real, confirmed directly by the user) — identity is
   (teacherId, classId, subjectId, streamId, date) + content hash. Same
   identity + same hash → duplicate (skipped, safe to re-run). Same
   identity + different hash → conflict (skipped, surfaced for a human
   decision — never silently overwritten, never silently duplicated).
   ═══════════════════════════════════════════════════════════════ */

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const importDocxBody = express.raw({ type: DOCX_MIME, limit: '10mb' });
const importCsvBody  = express.text({ type: 'text/csv', limit: '5mb' });

// Security review (2026-09) finding: unlike every other write route in
// this file, /import/commit originally trusted the shape of client-
// submitted rows outright (no _validate call) — a row's `differentiation`
// could arrive as a non-object, string fields had no length cap, and
// `date` had no guaranteed type before being used in a comparison and a
// DB filter. Same field limits as LessonPlanSchema; a row that fails this
// is reported as 'invalid' with the real reason, exactly like a bad date
// already was — never a 500, never silently coerced.
const ImportRowSchema = z.object({
  sourceRowRef: z.string().min(1).max(200),
  streamId:     z.string().max(100).optional(),
  streamName:   z.string().max(200).optional(),
  date:         z.string().min(1).max(20),
  topicTitle:    z.string().max(300).trim().optional().default(''),
  subtopicTitle: z.string().max(300).trim().optional().default(''),
  objectives: z.string().max(2000).trim().optional().default(''),
  activities: z.string().max(5000).trim().optional().default(''),
  resources:  z.string().max(1000).trim().optional().default(''),
  remarks:    z.string().max(1000).trim().optional().default(''),
  differentiation: z.object({
    low:    z.string().max(1000).trim().optional().default(''),
    middle: z.string().max(1000).trim().optional().default(''),
    high:   z.string().max(1000).trim().optional().default(''),
  }).optional().default({ low: '', middle: '', high: '' }),
  assessment: z.string().max(2000).trim().optional().default(''),
  homework:   z.string().max(1000).trim().optional().default(''),
});

async function _hasBulkImportGrant(req) {
  const effectiveRoles = new Set([req.jwtUser?.role, ...(req.jwtUser?.roles ?? [])]);
  if ([...effectiveRoles].some(r => TEMPLATE_FLOOR.has(r))) return true;
  return hasExplicitSubGrant(req, 'lessons', 'import', 'create');
}

// Real teaching_assignments rows for (teacherId, classId, subjectId) — the
// only legitimate source of which stream(s) an import may target. Whole-
// class (no stream split) assignments come back with streamId undefined.
async function _importAssignments(schoolId, teacherId, classId, subjectId) {
  const rows = await tenantModel('teaching_assignments', { schoolId })
    .find({ schoolId, teacherId: { $in: await teacherIdForms(teacherId, schoolId) }, classId, subjectId })
    .select('classId subjectId streamId streamName')
    .lean();
  /* Collapsed for the same reason as _teacherAssignments, and it matters
     more here: _resolveStreamTargets decides "one stream" versus "more than
     one — say which" by counting these rows, so a single duplicated
     stream-scoped assignment reads as two different streams and the import
     fails as ambiguous while naming the same stream twice. */
  return _collapseAssignments(rows);
}

/* Resolves which stream(s) this import targets. Returns
   { streamTargets: [{streamId, streamName}], error }. Never guesses:
   explicit streamIds are validated against real assignments; with none
   given, auto-resolves ONLY the single-stream and whole-class cases —
   anything ambiguous is an error naming the real choices, per "no stream
   is assumed" (multi-stream requires the operator to say so explicitly). */
async function _resolveStreamTargets(assignments, streamIdsParam) {
  if (streamIdsParam) {
    const requested = streamIdsParam.split(',').map(s => s.trim()).filter(Boolean);
    const targets = [];
    const invalid = [];
    for (const sid of requested) {
      const match = assignments.find(a => a.streamId === sid);
      if (match) targets.push({ streamId: match.streamId, streamName: match.streamName });
      else invalid.push(sid);
    }
    if (invalid.length) return { error: `Not a real stream you teach for this class+subject: ${invalid.join(', ')}` };
    return { streamTargets: targets };
  }

  const withStream = assignments.filter(a => a.streamId);
  const wholeClass = assignments.find(a => !a.streamId);
  if (withStream.length === 0 && wholeClass) return { streamTargets: [{ streamId: null, streamName: null }] };
  if (withStream.length === 1) return { streamTargets: [{ streamId: withStream[0].streamId, streamName: withStream[0].streamName }] };
  if (withStream.length > 1) {
    return {
      error: 'You teach more than one stream of this class+subject — specify which stream(s) this document is for.',
      availableStreams: withStream.map(a => ({ streamId: a.streamId, streamName: a.streamName })),
    };
  }
  return { error: 'No teaching assignment found for this class+subject.' };
}

async function _resolveImportTerm(schoolId, academicYearId, termId) {
  const year = await tenantModel('academic_years', { schoolId }).findOne({ schoolId, id: academicYearId }).lean();
  if (!year) return { error: `academicYearId "${academicYearId}" does not match any academic year for this school.` };
  const term = (year.terms || []).find(t => t.id === termId);
  if (!term) return { error: `termId "${termId}" does not match any term in academic year "${year.name}".` };
  if (!term.startDate || !term.endDate) return { error: `Term "${term.name || termId}" has no start/end date configured — set this under Settings → Academic Config first.` };
  return { term, academicYear: year };
}

/* Builds one candidate row per (parsed block × target stream) — never
   auto-fans a single lesson across streams unless the operator explicitly
   selected more than one, matching "no silently copying to another
   stream" (multi-stream is an explicit choice, not an assumption). */
function _buildImportRows(blocks, streamTargets, { schoolId, teacherId, classId, subjectId, term }) {
  const rows = [];
  blocks.forEach((block, blockIdx) => {
    const { topicTitle, subtopicTitle } = getTopicAndSubtopic(block);
    const dateResult = resolveLessonDate(block.dateRaw, term);

    streamTargets.forEach(target => {
      const row = {
        sourceRowRef: `block:${blockIdx}${target.streamId ? `:stream:${target.streamId}` : ''}`,
        streamId: target.streamId, streamName: target.streamName,
        topicTitle, subtopicTitle,
        objectives: block.objectivesRaw || '', activities: block.activitiesRaw || '',
        resources: block.resourcesRaw || '', remarks: block.remarksRaw || '',
        differentiation: block.differentiation || { low: '', middle: '', high: '' },
        assessment: block.assessmentRaw || '', homework: block.homeworkRaw || '',
        dateRaw: block.dateRaw || '',
      };

      if (dateResult.error) {
        row.status = 'invalid';
        row.error = dateResult.error;
        rows.push(row);
        return;
      }
      row.date = dateResult.date;
      row.contentHash = computeContentHash(row);
      rows.push(row);
    });
  });
  return rows;
}

// Attaches duplicate/conflict/ready status by checking real existing
// lesson_plans — mutates each already-dated row in place.
//
// Matched by sourceRowRef (this exact position in the source document),
// NOT by date+identity alone — a genuine double period is a second,
// independent lesson block (its own sourceRowRef) at the same date, and
// must never be compared against a sibling block just because they share
// a date. sourceRowRef is what makes "re-run the same file" and "fix one
// lesson's typo and re-upload" both resolve correctly: unchanged blocks
// keep matching their own prior row and are (correctly) duplicates;
// a changed block's hash no longer matches its own prior row and
// surfaces as a conflict; a block that never existed in a prior import
// (different sourceRowRef, even at a shared date) is simply new.
// Known limitation: inserting/removing a lesson earlier in the document
// shifts every later block's position-based sourceRowRef, so a
// resubmission after doing that will not match its old rows — accepted,
// since the source format has no other stable per-lesson identifier.
async function _classifyAgainstExisting(rows, ctx) {
  const { schoolId, teacherId, classId, subjectId } = ctx;
  const datedRows = rows.filter(r => r.status !== 'invalid');
  if (!datedRows.length) return;

  const existing = await tenantModel('lesson_plans', { schoolId }).find({
    schoolId, teacherId, classId, subjectId,
    date: { $in: [...new Set(datedRows.map(r => r.date))] },
  }).select('id date streamId topicTitle subtopicTitle importBatch.sourceRowRef importBatch.contentHash').lean();

  datedRows.forEach(row => {
    const match = existing.find(e => e.date === row.date && e.importBatch?.sourceRowRef === row.sourceRowRef);
    if (!match) { row.status = 'ready'; return; }
    if (match.importBatch?.contentHash === row.contentHash) {
      row.status = 'duplicate';
      row.existingPlanId = match.id;
    } else {
      row.status = 'conflict';
      row.existingPlanId = match.id;
      row.existingTopicTitle = match.topicTitle;
    }
  });
}

/* ── POST /api/lessons/plans/import/preview ─ parse + resolve, no writes ── */
router.post('/plans/import/preview', authMiddleware, PLAN, MODGATE, importDocxBody, importCsvBody, async (req, res) => {
  try {
    if (!(await _hasBulkImportGrant(req))) return E.forbidden(res, 'You do not have permission to bulk-import lesson plans.');

    const { schoolId, userId } = req.jwtUser;
    const { classId, subjectId, academicYearId, termId, streamIds, teacherId: teacherIdParam } = req.query;
    if (!classId || !subjectId || !academicYearId || !termId) {
      return E.validation(res, [{ field: 'classId', message: 'classId, subjectId, academicYearId, and termId are all required (pre-selected before upload).' }]);
    }
    const effectiveTeacherId = (isAdmin(req) && teacherIdParam) ? teacherIdParam : userId;

    // Ownership check: real teaching_assignments rows for THIS exact
    // teacher+class+subject, queried once and reused below to resolve the
    // stream target(s) too. Not ScopeEngine.isClassInScope here — that
    // check needs a specific streamId up front to correctly recognize a
    // stream-scoped assignment (a class a teacher only teaches one stream
    // of never appears in scope.classIds by design — see
    // scopeMiddleware.js's _loadAssigned), which isn't known yet at this
    // point in the flow (resolving it is the very next step, from these
    // same assignment rows) — checking "at least one real assignment
    // exists for this class+subject" against the same underlying
    // teaching_assignments data achieves the identical guarantee without
    // a second, differently-shaped query.
    const assignments = await _importAssignments(schoolId, effectiveTeacherId, classId, subjectId);
    if (!isAdmin(req) && !assignments.length) return E.forbidden(res, 'This class is not in your teaching assignments.');

    const termResult = await _resolveImportTerm(schoolId, academicYearId, termId);
    if (termResult.error) return E.badRequest(res, termResult.error);

    const streamResult = await _resolveStreamTargets(assignments, streamIds);
    if (streamResult.error) return fail(res, 'BAD_REQUEST', streamResult.error, 400, { availableStreams: streamResult.availableStreams });

    let blocks, parseWarnings;
    if (Buffer.isBuffer(req.body)) {
      // Real incident: a teacher's client sent a .pdf with this route's
      // docx Content-Type (the client only checked for ".csv"; anything
      // else defaulted to "assume .docx" — fixed separately in
      // LessonsPage.jsx). express.raw() only filters by header, not real
      // content, so a mismatched file reaches here as a Buffer regardless
      // — JSZip.loadAsync then throws on non-ZIP bytes, and an uncaught
      // throw here escaped to the generic 500 handler below with no useful
      // message. A Content-Type header is never trustworthy on its own;
      // this is the actual content-sniffing check.
      let tableRows;
      try {
        tableRows = await extractDocxRows(req.body);
      } catch (parseErr) {
        return E.badRequest(res, `This doesn't look like a valid Word (.docx) document (${parseErr.message}). If you meant to upload a .csv, check the file extension; otherwise re-save it as .docx before uploading.`);
      }
      ({ blocks, warnings: parseWarnings } = extractLessonBlocks(tableRows));
    } else if (typeof req.body === 'string' && req.body) {
      ({ blocks, warnings: parseWarnings } = extractCsvLessonBlocks(req.body));
    } else {
      return E.badRequest(res, `Unsupported or missing file body — send Content-Type: ${DOCX_MIME} or text/csv.`);
    }
    if (!blocks.length) return fail(res, 'BAD_REQUEST', 'No lesson blocks could be read from this file.', 400, { warnings: parseWarnings });

    const rows = _buildImportRows(blocks, streamResult.streamTargets, { schoolId, teacherId: effectiveTeacherId, classId, subjectId, term: termResult.term });
    await _classifyAgainstExisting(rows, { schoolId, teacherId: effectiveTeacherId, classId, subjectId });

    // Same required-field rules manual entry already enforces (this
    // school's own lessonPlanTemplate) — applied to imports too, decided
    // directly rather than left as a silent inconsistency: a school that
    // requires "Objectives" for a plan typed by hand requires it for one
    // that arrived by import just as much. Only touches rows that were
    // otherwise 'ready' — a row already invalid/duplicate/conflict keeps
    // that status, since a missing-field note would be redundant there.
    const schoolDocForReq = await _model('schools').findOne({ id: schoolId }, { lessonPlanTemplate: 1 }).lean();
    const templateForReq = _mergeTemplate(schoolDocForReq?.lessonPlanTemplate);
    rows.forEach(row => {
      if (row.status !== 'ready') return;
      const missing = _missingRequiredFields(row, templateForReq);
      if (missing.length) {
        row.status = 'invalid';
        row.error = `Missing required field${missing.length !== 1 ? 's' : ''}: ${missing.join(', ')}`;
      }
    });

    const batchId = uuidv4();
    const summary = rows.reduce((acc, r) => { acc[r.status] = (acc[r.status] || 0) + 1; return acc; }, {});
    return ok(res, { batchId, rows, warnings: parseWarnings, summary });
  } catch (err) { console.error('[lessons/plans/import/preview POST]', err); return E.serverError(res); }
});

/* ── POST /api/lessons/plans/import/commit ─ the only route that writes ── */
router.post('/plans/import/commit', authMiddleware, PLAN, MODGATE, async (req, res) => {
  try {
    if (!(await _hasBulkImportGrant(req))) return E.forbidden(res, 'You do not have permission to bulk-import lesson plans.');

    const { schoolId, userId } = req.jwtUser;
    const { batchId, sourceFileName, classId, subjectId, academicYearId, termId, teacherId: teacherIdParam, rows } = req.body || {};
    if (!batchId || !classId || !subjectId || !academicYearId || !termId || !Array.isArray(rows) || !rows.length) {
      return E.validation(res, [{ field: 'rows', message: 'batchId, classId, subjectId, academicYearId, termId, and a non-empty rows array are required.' }]);
    }
    const effectiveTeacherId = (isAdmin(req) && teacherIdParam) ? teacherIdParam : userId;

    // Re-validate every row's streamId against real assignments server-
    // side — never trust a streamId the client sends back unexamined,
    // even though the preview step already checked it once. Same
    // ownership reasoning as the preview route above: checked directly
    // against teaching_assignments rather than ScopeEngine.isClassInScope
    // (which needs a specific streamId up front — not yet known/relevant
    // here, since a commit batch can mix whole-class and per-stream rows).
    const assignments = await _importAssignments(schoolId, effectiveTeacherId, classId, subjectId);
    if (!isAdmin(req) && !assignments.length) return E.forbidden(res, 'This class is not in your teaching assignments.');
    const validStreamIds = new Set(assignments.filter(a => a.streamId).map(a => a.streamId));
    const allowWholeClass = assignments.some(a => !a.streamId);

    const termResult = await _resolveImportTerm(schoolId, academicYearId, termId);
    if (termResult.error) return E.badRequest(res, termResult.error);
    const { term } = termResult;

    const [cls, subject] = await Promise.all([
      tenantModel('classes', tenantContext(req)).findOne({ id: classId, schoolId }).select('name').lean(),
      tenantModel('subjects', tenantContext(req)).findOne({ id: subjectId, schoolId }).select('name').lean(),
    ]);
    const streamNameById = Object.fromEntries(assignments.filter(a => a.streamId).map(a => [a.streamId, a.streamName]));

    const teacherName = await _teacherNameFor(req, effectiveTeacherId);

    const schoolDoc = await _model('schools').findOne({ id: schoolId }, { lessonPlanTemplate: 1 }).lean();
    const template = _mergeTemplate(schoolDoc?.lessonPlanTemplate);
    const fieldLabels = Object.fromEntries(template.fields.filter(f => f.builtin).map(f => [f.key, f.label]));

    const importedAt = new Date().toISOString();
    const created = [];
    const skippedDuplicate = [];
    const conflicts = [];
    const invalid = [];

    for (const rawRow of rows) {
      const { data: row, error: rowError } = _validate(ImportRowSchema, rawRow);
      if (rowError) {
        invalid.push({ sourceRowRef: typeof rawRow?.sourceRowRef === 'string' ? rawRow.sourceRowRef : '(unknown)', error: rowError.map(e => e.message).join('; ') });
        continue;
      }
      if (row.streamId && !validStreamIds.has(row.streamId)) {
        invalid.push({ sourceRowRef: row.sourceRowRef, error: 'streamId is not a real stream you teach for this class+subject.' });
        continue;
      }
      if (!row.streamId && !allowWholeClass && validStreamIds.size > 0) {
        invalid.push({ sourceRowRef: row.sourceRowRef, error: 'This class+subject is stream-split — a streamId is required.' });
        continue;
      }
      if (row.date < term.startDate || row.date > term.endDate) {
        invalid.push({ sourceRowRef: row.sourceRowRef, error: `date "${row.date}" is outside the selected term.` });
        continue;
      }
      // Same required-field rules manual entry enforces — checked again
      // here (not just in preview) since commit must never trust the
      // client to only resubmit what preview blessed.
      const missingRequired = _missingRequiredFields(row, template);
      if (missingRequired.length) {
        invalid.push({ sourceRowRef: row.sourceRowRef, error: `Missing required field${missingRequired.length !== 1 ? 's' : ''}: ${missingRequired.join(', ')}` });
        continue;
      }

      // Matched by sourceRowRef, not date+identity alone — see
      // _classifyAgainstExisting's comment for why: a double period is a
      // second, independent block at the same date and must never be
      // compared against its sibling just because they share a date.
      const contentHash = computeContentHash(row);
      const existing = await tenantModel('lesson_plans', tenantContext(req)).findOne({
        schoolId, teacherId: effectiveTeacherId, classId, subjectId, date: row.date, 'importBatch.sourceRowRef': row.sourceRowRef,
      }).select('id importBatch.contentHash').lean();

      if (existing) {
        if (existing.importBatch?.contentHash === contentHash) {
          skippedDuplicate.push({ sourceRowRef: row.sourceRowRef, existingPlanId: existing.id });
        } else {
          conflicts.push({ sourceRowRef: row.sourceRowRef, existingPlanId: existing.id });
        }
        continue;
      }

      const doc = await tenantModel('lesson_plans', tenantContext(req)).create({
        id: uuidv4(),
        schoolId,
        teacherId: effectiveTeacherId,
        teacherName,
        classId,
        className: cls?.name ?? '',
        ...(row.streamId ? { streamId: row.streamId, streamName: streamNameById[row.streamId] ?? row.streamName ?? '' } : {}),
        subjectId,
        subjectName: subject?.name ?? '',
        date: row.date,
        academicYearId,
        termId,
        topicTitle: row.topicTitle || '',
        ...(row.subtopicTitle ? { subtopicTitle: row.subtopicTitle } : {}),
        objectives: row.objectives || '',
        activities: row.activities || '',
        resources: row.resources || '',
        remarks: row.remarks || '',
        differentiation: row.differentiation || { low: '', middle: '', high: '' },
        assessment: row.assessment || '',
        homework: row.homework || '',
        reflection: { wentWell: '', betterIf: '', improvement: '' },
        customFields: [],
        fieldLabels,
        importBatch: { batchId, sourceFileName: sourceFileName || '', sourceRowRef: row.sourceRowRef || '', contentHash, importedBy: userId, importedAt },
        createdBy: userId,
        updatedBy: userId,
      });
      created.push({ sourceRowRef: row.sourceRowRef, id: doc.id });
    }

    if (created.length > 0) {
      AuditService.log({
        action: 'lessons.plans_imported', actor: req.jwtUser, schoolId,
        target: { type: 'import', id: batchId, label: `Lesson plan import — ${subject?.name ?? subjectId}, ${cls?.name ?? classId}` },
        details: { batchId, sourceFileName: sourceFileName || '', created: created.length, skippedDuplicate: skippedDuplicate.length, conflicts: conflicts.length, invalid: invalid.length },
        req,
      });
    }

    return ok(res, { batchId, created, skippedDuplicate, conflicts, invalid });
  } catch (err) { console.error('[lessons/plans/import/commit POST]', err); return E.serverError(res); }
});

module.exports = router;
// test-only access — Role Architecture Audit 2026-08.
module.exports.isHodOrAdmin = isHodOrAdmin;
module.exports.isAdmin = isAdmin;
module.exports.isTeacher = isTeacher;
