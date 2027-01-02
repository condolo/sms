/* ============================================================
   Msingi — /api/assessment
   Structured CA / HW / MT / ET assessment system.

   Sub-routes:
     /config          — weights, template, instances (admin)
     /schedule        — date ranges per assessment (admin)
     /types           — assessment type CRUD (admin)
     /grade-scales    — grading boundary scales CRUD (admin)
     /marks           — mark entry & retrieval (teachers)
     /report          — computed report card data
     /reminders       — upcoming/overdue assessment alerts
   ============================================================ */

'use strict';

const express  = require('express');
const { v4: uuidv4 } = require('uuid');
const { z }    = require('zod');
const { patchOf } = require('../utils/zod-patch');
const { csvCell } = require('../utils/csv');

const { authMiddleware } = require('../middleware/auth');
const { moduleGate }     = require('../middleware/module-gate');
const { rbac, hasExplicitSubGrant } = require('../middleware/rbac');
const { planGate }       = require('../middleware/plan');
const { _model }         = require('../utils/model');
const { tenantModel, tenantContext } = require('../utils/tenant-model');
const { notLeavers } = require('../utils/student-status');
const { teacherIdForms } = require('../utils/teacher-id-forms');
const { ok, created, E, parsePagination, paginate } = require('../utils/response');
const email              = require('../utils/email');
const { mergeConfig, resolveCurrentPeriod } = require('./academic-config');
const { aggregateAssessmentMarks, computeFinalScores } = require('../utils/academic-calc');
const { isYearArchived, firstArchivedYear } = require('../utils/archival');
const { canWriteSubject, unassignedPairs } = require('../utils/subject-scope');
const { isElective, electiveMarkProblem, isInCurriculum, pairsNotInCurriculum, enrolledStudentIds } = require('../utils/elective-scope');
const handover = require('../utils/session-handover');
const { restrictToTaught, taughtSubjectIds, taughtPairs } = require('../utils/teaching-scope');
const ScopeEngine         = require('../utils/scopeEngine');
const { includeUnstamped } = require('../utils/unstamped-records');
const { scopeMiddleware } = require('../middleware/scopeMiddleware');
const { MARK_STATES }     = require('../utils/mark-states');
const PDFDocument         = require('pdfkit');
const { sanitisePdfStr }  = require('../utils/sanitisePdf');
const { _buildEnrollmentAnalytics } = require('./class-subjects');
const { resolveRcTemplate } = require('../utils/rc-template-scale');

/* A class on a Kindergarten template (rc_templates) is marked only with competency
   indicators, for the subjects in its template (indicator-marks.js). Numeric marks for it
   never reach the Kindergarten report card, so they are refused (v5.290.0). */
const KG_NUMERIC_REFUSED = "is a Kindergarten class: it is marked with competency indicators, only for the subjects in its Kindergarten template (Exams → Kindergarten Templates). Scores can't be entered for it here.";
async function _kgClassIds(schoolId, classIds) {
  const out = [];
  for (const classId of [...new Set(classIds)]) if (await resolveRcTemplate(schoolId, classId)) out.push(classId);
  return out;
}

const { studentClassProblems } = require('../utils/mark-students');
const { movedAway } = require('../utils/stream-class-move');
const { assessmentNames, nameIn, codeOf, codeClash, withFormerName, yearId } = require('../utils/assessment-names');

const router = express.Router();
const PLAN   = planGate('grades');
const MODGATE = moduleGate('grades');

/* ── Constants ──────────────────────────────────────────────── */

const DEFAULT_ASSESSMENT_TYPES = ['CA', 'HW', 'MT', 'ET'];  // kept for migration
const TERM_NUMBERS             = [1, 2, 3];

const DEFAULT_WEIGHTS   = { CA: 20, HW: 10, MT: 30, ET: 40 };
const DEFAULT_INSTANCES = { CA: 2, HW: 2 };

const VALID_COLORS = ['violet','purple','amber','red','blue','emerald','sky','orange','rose','teal','indigo','cyan'];

/** Default assessment types — used to seed schools with no customTypes yet */
const DEFAULT_CUSTOM_TYPES = [
  { key: 'CA', label: 'Continuous Assessment', weight: 20, instances: 2, color: 'violet' },
  { key: 'HW', label: 'Homework / Assignment',  weight: 10, instances: 2, color: 'purple' },
  { key: 'MT', label: 'Mid-Term Exam',           weight: 30, instances: 1, color: 'amber'  },
  { key: 'ET', label: 'End-Term Exam',           weight: 40, instances: 1, color: 'red'    },
];

/* ── Helpers ─────────────────────────────────────────────────── */

function _ok(res, data, meta)    { return ok(res, data, meta); }
function _err(res, msg, code=400){ return res.status(code).json({ error: msg }); }

/** Validate that a weights object sums to 100. Returns { valid, total }. */
function validateWeights(weights) {
  const total = Object.values(weights).reduce((s, n) => s + Number(n), 0);
  return { valid: Math.abs(total - 100) < 0.01, total: Math.round((total + Number.EPSILON) * 100) / 100 };
}

/** Fetch or create the assessment config doc for a school/year */
async function _getConfig(schoolId, academicYearId) {
  const Config = tenantModel('assessment_config', { schoolId });
  let doc = await Config.findOne({ schoolId, academicYearId }).lean();
  if (!doc) {
    doc = {
      id:             uuidv4(),
      schoolId,
      academicYearId,
      weights:        { ...DEFAULT_WEIGHTS },
      instances:      { ...DEFAULT_INSTANCES },
      customTypes:    DEFAULT_CUSTOM_TYPES.map(t => ({ ...t })),
      subjectTeacherCommentsEnabled: true,
    };
    await Config.create(doc);
  }
  if (doc.subjectTeacherCommentsEnabled === undefined) doc.subjectTeacherCommentsEnabled = true;
  // Migrate: synthesize customTypes from legacy weights/instances if field is missing
  if (!doc.customTypes || doc.customTypes.length === 0) {
    const w    = doc.weights   || DEFAULT_WEIGHTS;
    const inst = doc.instances || DEFAULT_INSTANCES;
    doc.customTypes = DEFAULT_ASSESSMENT_TYPES.map(key => ({
      key,
      label:     DEFAULT_CUSTOM_TYPES.find(d => d.key === key)?.label ?? key,
      weight:    w[key] ?? 0,
      instances: inst[key] ?? 1,
      color:     DEFAULT_CUSTOM_TYPES.find(d => d.key === key)?.color ?? 'sky',
    }));
  }
  return doc;
}

/** A schedule entry's name as that term's readers know it. */
async function _entryName(req, entry) {
  const names = await assessmentNames(tenantContext(req), req.jwtUser.schoolId);
  return names.label(entry) || names.code(entry);
}

/** Build label from type + instance. Single-instance types use key only. */
function _label(type, instance) {
  return (!instance || instance <= 1) ? type : `${type} ${instance}`;
}

/* A requested academicYearId must also match any record stored with
   academicYearId: null — the Config screen's Assessment Schedule form
   (and, historically, the Markbook mark-entry payload — see the dual-mode
   lookup in PUT /marks below) has never required or sent a year, so
   EVERY real assessment_schedule document in production carries
   academicYearId: null (confirmed directly against the live database,
   2026-09-30 — 8 of 8 documents, no exceptions). A strict equality filter
   against a real yearId therefore matches nothing at all: the Markbook's
   "Assessment" dropdown, the reminders panel, and the marks grid/summary
   all read empty the moment the caller has a real academic year
   selected — which is always, since that's the whole point of the
   selector. Treating a stored null as "applies to every year" (the same
   backward-compatible posture this file's own mark-save path already
   uses) fixes the read side to match. */
function _yearFilterPart(academicYearId) {
  return academicYearId
    ? { $or: [{ academicYearId }, { academicYearId: null }, { academicYearId: { $exists: false } }] }
    : {};
}

/** Sync legacy weights/instances fields from customTypes for backward compat */
function _syncLegacyFields(customTypes) {
  const weights   = Object.fromEntries(customTypes.map(t => [t.key, t.weight]));
  const instances = Object.fromEntries(
    customTypes.filter(t => t.instances > 1).map(t => [t.key, t.instances])
  );
  return { weights, instances };
}

/* ══════════════════════════════════════════════════════════════
   CONFIG  —  GET / PATCH /api/assessment/config

   RBAC note (2026-09): every route from here through GET/POST/PUT/
   DELETE /grade-scales and POST /reminders/notify was previously
   gated on rbac('settings', ...) — a genuinely different RBAC
   resource from 'exams'/'grades'/'assessment'/'report_cards'.
   Granting a role full access to the exam/report-card modules (e.g.
   the built-in 'exams_officer' role, which holds assessment:RCUD by
   default — repairPermissions.js) never grants 'settings', so these
   config screens stayed 403 no matter how much exam/grades access was
   granted. Found live: an admin gave a teacher the Exams Officer role
   with full exam/report-card access, and that account still hit
   "Your role does not have 'read' permission on 'settings'" the
   moment the Exams page loaded (GET /config fires unconditionally on
   mount, not just when opening the Configuration tab). Fixed by
   switching every one of these to rbac('assessment', ...) — the same
   resource /schedule/:id/lock and /unlock already correctly used.
   ══════════════════════════════════════════════════════════════ */

/**
 * GET /api/assessment/config
 * Returns the school's assessment configuration (weights, template, instances).
 * Falls back to defaults if not yet configured.
 * namesForTerm (+ namesForYear): each type's code and label as used in that
 * term (utils/assessment-names.js). Without it the types come as saved.
 */
router.get('/config', authMiddleware, PLAN, MODGATE, rbac('assessment', 'read', 'setup_read'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const { academicYearId } = req.query;
    const [doc, defaultScale] = await Promise.all([
      _getConfig(schoolId, academicYearId || null),
      tenantModel('grade_boundaries', tenantContext(req)).findOne({ schoolId, isDefault: true }).lean(),
    ]);
    const term = Number(req.query.namesForTerm);
    const customTypes = term
      ? (await assessmentNames(tenantContext(req), schoolId)).types(doc.customTypes, { academicYearId: req.query.namesForYear || null, termNumber: term })
      : doc.customTypes;
    return _ok(res, {
      ...doc,
      customTypes,
      gradeScale: defaultScale ? { id: defaultScale.id, name: defaultScale.name, bands: defaultScale.bands } : null,
    });
  } catch (err) {
    console.error('[assessment/config GET]', err);
    return E.serverError(res);
  }
});

/**
 * PATCH /api/assessment/config
 * Update weights and/or instance counts.
 *
 * Body (all optional):
 *   weights:        { CA, HW, MT, ET }  — must sum to 100
 *   instances:      { CA: number, HW: number }  — min 1, max 10
 *   subjectTeacherCommentsEnabled: boolean — RC7 capability toggle; when
 *     false, Mark Entry stops collecting the field and Report Cards'
 *     Subject Teacher Comments section renders zero trace (no header, no
 *     placeholder rows) rather than an empty section
 *   academicYearId: string
 */
/* The Subject Teacher Comments switch sits in Report Cards → Settings, so it follows
   that page's own row; weights and everything else follow Configuration. */
const _commentsSwitch = rbac('settings', 'update', 'academics'), _configure = rbac('assessment', 'update', 'lock');
const _configAccess = (req, res, next) => {
  const keys = Object.keys(req.body || {});
  return (keys.length === 1 && keys[0] === 'subjectTeacherCommentsEnabled' ? _commentsSwitch : _configure)(req, res, next);
};
router.patch('/config', authMiddleware, PLAN, MODGATE, _configAccess, /* rbac: see _configAccess */ async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const { academicYearId, weights, instances, subjectTeacherCommentsEnabled } = req.body;

    const update = {};

    // ── Validate weights ──
    if (weights) {
      const cfg  = await _getConfig(schoolId, academicYearId || null);
      const keys = cfg.customTypes.map(t => t.key);
      const w = {};
      for (const t of keys) {
        const val = Number(weights[t]);
        if (isNaN(val) || val < 0) {
          return _err(res, `Weight for "${t}" must be a non-negative number`);
        }
        w[t] = val;
      }
      const { valid, total } = validateWeights(w);
      if (!valid) {
        return _err(res, `Assessment weights must sum to 100%. Current total: ${total}%`);
      }
      update.weights = w;
    }

    // ── Validate instances (CA/HW only) ──
    if (instances) {
      const inst = {};
      for (const t of ['CA', 'HW']) {
        if (instances[t] !== undefined) {
          const n = Number(instances[t]);
          if (!Number.isInteger(n) || n < 1 || n > 10) {
            return _err(res, `instances.${t} must be an integer between 1 and 10`);
          }
          inst[t] = n;
        }
      }
      update.instances = inst;
    }

    // ── Validate subjectTeacherCommentsEnabled ──
    if (subjectTeacherCommentsEnabled !== undefined) {
      if (typeof subjectTeacherCommentsEnabled !== 'boolean') {
        return _err(res, 'subjectTeacherCommentsEnabled must be a boolean');
      }
      update.subjectTeacherCommentsEnabled = subjectTeacherCommentsEnabled;
    }

    if (Object.keys(update).length === 0) {
      return _err(res, 'No valid fields to update');
    }

    const Config = tenantModel('assessment_config', tenantContext(req));
    const doc = await Config.findOneAndUpdate(
      { schoolId, academicYearId: academicYearId || null },
      { $set: update },
      { new: true, upsert: true, setDefaultsOnInsert: true }
    ).lean();

    return _ok(res, doc);
  } catch (err) {
    console.error('[assessment/config PATCH]', err);
    return E.serverError(res);
  }
});

/* ══════════════════════════════════════════════════════════════
   SCHEDULE  —  GET / PUT /api/assessment/schedule
   ══════════════════════════════════════════════════════════════ */

const ScheduleEntrySchema = z.object({
  termNumber:     z.number().int().min(1).max(3),
  assessmentType: z.string().min(1).max(20),
  instance:       z.number().int().min(1).max(10).default(1),
  label:          z.string().max(100).optional(),
  dateFrom:       z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD'),
  dateTo:         z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD'),
  academicYearId: z.string().optional(),
  // Per assessment: whether teachers are asked for a comment alongside marks in the Markbook.
  commentsEnabled: z.boolean().optional(),
});

/**
 * GET /api/assessment/schedule
 * Returns all assessment date ranges for the school.
 */
router.get('/schedule', authMiddleware, PLAN, MODGATE, rbac('assessment', 'read', 'setup_read'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const filter = { schoolId, ..._yearFilterPart(req.query.academicYearId) };
    if (req.query.termNumber)     filter.termNumber     = Number(req.query.termNumber);

    const docs = await tenantModel('assessment_schedule', tenantContext(req)).find(filter)
      .sort({ termNumber: 1, assessmentType: 1, instance: 1 }).limit(200).lean();
    return _ok(res, (await assessmentNames(tenantContext(req), schoolId)).rows(docs));
  } catch (err) {
    console.error('[assessment/schedule GET]', err);
    return E.serverError(res);
  }
});

/**
 * PUT /api/assessment/schedule
 * Upsert a single schedule entry.
 * Body: ScheduleEntrySchema
 */
router.put('/schedule', authMiddleware, PLAN, MODGATE, rbac('assessment', 'update', 'lock'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const parsed = ScheduleEntrySchema.safeParse(req.body);
    if (!parsed.success) {
      return _err(res, parsed.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; '));
    }
    const d = { ...parsed.data, assessmentType: parsed.data.assessmentType.toUpperCase() };

    // Validate assessmentType against school's configured types
    const schedCfg  = await _getConfig(schoolId, null);
    const validSched = new Set(schedCfg.customTypes.map(t => t.key));
    if (!validSched.has(d.assessmentType)) {
      return _err(res, `Invalid assessment type "${d.assessmentType}". Configured types: ${schedCfg.customTypes.map(codeOf).join(', ')}`);
    }

    if (d.dateFrom > d.dateTo) {
      return _err(res, 'dateFrom must be on or before dateTo');
    }

    const label = d.label || _label(d.assessmentType, d.instance);
    const Schedule = tenantModel('assessment_schedule', tenantContext(req));
    const naturalKey = { schoolId, termNumber: d.termNumber, assessmentType: d.assessmentType, instance: d.instance };

    let doc;
    if (d.academicYearId) {
      // Explicit year given (e.g. scheduling ahead for next year) — exact
      // match/create for that year only, unchanged behavior, never touches
      // a legacy null-tagged row under this same key.
      doc = await Schedule.findOneAndUpdate(
        { ...naturalKey, academicYearId: d.academicYearId },
        {
          $set: { dateFrom: d.dateFrom, dateTo: d.dateTo, label, ...(d.commentsEnabled === undefined ? {} : { commentsEnabled: d.commentsEnabled }) },
          $setOnInsert: { id: uuidv4(), schoolId, academicYearId: d.academicYearId },
        },
        { new: true, upsert: true }
      ).lean();
    } else {
      // Default to the school's current academic year instead of ever
      // persisting another null. Every one of the 8 live schedule documents
      // (checked directly) had a null academicYearId — the root cause of
      // the Markbook's "none scheduled" bug (v5.166.0). Legacy null rows
      // keep matching reads via _yearFilterPart's own fallback; this stops
      // NEW rows from joining them — and adopts/backfills an existing
      // legacy row for this same key the moment it's saved again, same
      // precedent as POST /marks' own adoption logic, so re-saving an old
      // entry doesn't upsert a duplicate instead of updating it.
      const years = await tenantModel('academic_years', tenantContext(req)).find({ schoolId }).lean();
      const { year } = resolveCurrentPeriod(years);
      const resolvedYearId = year?.id ?? null;

      const existing = await Schedule.findOne({ ...naturalKey, academicYearId: null }).lean();
      doc = await Schedule.findOneAndUpdate(
        { ...naturalKey, academicYearId: existing ? null : resolvedYearId },
        {
          $set: { dateFrom: d.dateFrom, dateTo: d.dateTo, label, academicYearId: resolvedYearId, ...(d.commentsEnabled === undefined ? {} : { commentsEnabled: d.commentsEnabled }) },
          $setOnInsert: { id: uuidv4(), schoolId },
        },
        { new: true, upsert: true }
      ).lean();
    }

    return _ok(res, doc);
  } catch (err) {
    console.error('[assessment/schedule PUT]', err);
    return E.serverError(res);
  }
});

/**
 * DELETE /api/assessment/schedule/:id
 */
router.delete('/schedule/:id', authMiddleware, PLAN, MODGATE, rbac('assessment', 'update', 'lock'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const doc = await tenantModel('assessment_schedule', tenantContext(req)).findOneAndDelete({ id: req.params.id, schoolId });
    if (!doc) return E.notFound(res, 'Schedule entry not found');
    return _ok(res, { id: req.params.id, deleted: true });
  } catch (err) {
    console.error('[assessment/schedule DELETE]', err);
    return E.serverError(res);
  }
});

/* Roles allowed to lock/unlock schedule entries */
const LOCK_ROLES = new Set(['admin', 'superadmin', 'deputy_principal', 'exams_officer', 'principal']);

/**
 * POST /api/assessment/schedule/:id/lock
 * Lock a schedule entry so no further marks can be entered.
 * Body: { note? }
 */
router.post('/schedule/:id/lock', authMiddleware, PLAN, MODGATE, rbac('assessment', 'update', 'lock'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;

    const Sched = tenantModel('assessment_schedule', tenantContext(req));
    const entry = await Sched.findOne({ id: req.params.id, schoolId }).lean();
    if (!entry) return E.notFound(res, 'Schedule entry not found');
    if (entry.isLocked) return _err(res, 'This schedule entry is already locked.');

    const user = await tenantModel('users', tenantContext(req)).findOne({ id: userId, schoolId }).select('name').lean();
    const now  = new Date().toISOString();
    const note = (req.body.note || '').trim();

    const doc = await Sched.findOneAndUpdate(
      { id: req.params.id, schoolId },
      {
        $set: {
          isLocked:     true,
          lockedBy:     userId,
          lockedByName: user?.name ?? userId,
          lockedAt:     now,
          lockedNote:   note,
        },
      },
      { new: true }
    ).lean();

    await tenantModel('assessment_audit_log', tenantContext(req)).create({
      id:              uuidv4(),
      schoolId,
      scheduleId:      req.params.id,
      action:          'SCHEDULE_LOCKED',
      performedBy:     userId,
      performedByName: user?.name ?? userId,
      performedAt:     now,
      note,
    }).catch(() => {});

    console.log(`[ASSESSMENT] Schedule "${entry.label}" locked by ${userId}`);
    return _ok(res, doc);
  } catch (err) {
    console.error('[assessment/schedule/:id/lock]', err);
    return E.serverError(res);
  }
});

/**
 * POST /api/assessment/schedule/:id/unlock
 * Unlock a locked schedule entry. Requires a reason.
 * Body: { reason }
 */
router.post('/schedule/:id/unlock', authMiddleware, PLAN, MODGATE, rbac('assessment', 'update', 'lock'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;

    const reason = (req.body.reason || '').trim();
    if (!reason) return _err(res, 'A reason is required when unlocking a schedule entry.');

    const Sched = tenantModel('assessment_schedule', tenantContext(req));
    const entry = await Sched.findOne({ id: req.params.id, schoolId }).lean();
    if (!entry) return E.notFound(res, 'Schedule entry not found');
    if (!entry.isLocked) return _err(res, 'This schedule entry is not locked.');

    const user = await tenantModel('users', tenantContext(req)).findOne({ id: userId, schoolId }).select('name').lean();
    const now  = new Date().toISOString();

    const doc = await Sched.findOneAndUpdate(
      { id: req.params.id, schoolId },
      {
        $set: {
          isLocked:        false,
          unlockedBy:      userId,
          unlockedByName:  user?.name ?? userId,
          unlockedAt:      now,
          unlockReason:    reason,
        },
        $unset: { lockedBy: '', lockedByName: '', lockedAt: '', lockedNote: '' },
      },
      { new: true }
    ).lean();

    await tenantModel('assessment_audit_log', tenantContext(req)).create({
      id:              uuidv4(),
      schoolId,
      scheduleId:      req.params.id,
      action:          'SCHEDULE_UNLOCKED',
      performedBy:     userId,
      performedByName: user?.name ?? userId,
      performedAt:     now,
      note:            reason,
    }).catch(() => {});

    console.log(`[ASSESSMENT] Schedule "${entry.label}" unlocked by ${userId}: ${reason}`);
    return _ok(res, doc);
  } catch (err) {
    console.error('[assessment/schedule/:id/unlock]', err);
    return E.serverError(res);
  }
});

/* ══════════════════════════════════════════════════════════════
   ASSESSMENT TYPES  —  /api/assessment/types
   Full CRUD for the school's assessment type definitions.
   Stored in assessment_config.customTypes (global config, academicYearId: null).
   Changes sync back to legacy weights/instances fields for backward compat.
   ══════════════════════════════════════════════════════════════ */

const TypeSchema = z.object({
  key:       z.string().min(1).max(10).regex(/^[A-Z0-9_]+$/, 'Key must be uppercase letters, digits, or underscores'),
  // What people see instead of the key (v5.347.0). Saved only when it differs.
  code:      z.string().min(1).max(10).regex(/^[A-Z0-9_]+$/, 'Type must be uppercase letters, digits, or underscores').optional(),
  label:     z.string().min(1).max(100).trim(),
  weight:    z.number().min(0).max(100),
  instances: z.number().int().min(1).max(10).default(1),
  color:     z.string().refine(v => VALID_COLORS.includes(v), { message: `Color must be one of: ${VALID_COLORS.join(', ')}` }),
});

/* How a changed code or label applies (PUT /types, per type): to every term,
   or from one term on, earlier terms keeping the name given in `earlier`. */
const RenameSchema = z.union([
  z.object({ allTerms: z.literal(true) }),
  z.object({
    academicYearId: z.string().min(1),
    termNumber:     z.number().int().min(1).max(3),
    earlier:        TypeSchema.pick({ label: true }).extend({ code: TypeSchema.shape.key }),
  }),
]);

/**
 * GET /api/assessment/types
 * Returns the school's configured assessment types array.
 */
router.get('/types', authMiddleware, PLAN, MODGATE, rbac('assessment', 'read', 'setup_read'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const cfg = await _getConfig(schoolId, null);
    return _ok(res, cfg.customTypes);
  } catch (err) {
    console.error('[assessment/types GET]', err);
    return E.serverError(res);
  }
});

/**
 * POST /api/assessment/types
 * Add a new assessment type to the school's configuration.
 * Body: { key, label, weight, instances, color }
 */
router.post('/types', authMiddleware, PLAN, MODGATE, rbac('assessment', 'update', 'lock'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const input  = { ...req.body, key: (req.body.key || '').toUpperCase().trim() };
    const parsed = TypeSchema.safeParse(input);
    if (!parsed.success) {
      return _err(res, parsed.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; '));
    }
    const newType = parsed.data;

    const Config = tenantModel('assessment_config', tenantContext(req));
    const cfg    = await _getConfig(schoolId, null);

    if (cfg.customTypes.some(t => t.key === newType.key)) {
      return _err(res, `Assessment type "${newType.key}" already exists`);
    }
    if (cfg.customTypes.length >= 20) {
      return _err(res, 'Maximum of 20 assessment types allowed');
    }

    delete newType.code;   // a new type is called by its key
    const updated              = [...cfg.customTypes, newType];
    const clash = codeClash(updated);
    if (clash) return _err(res, clash);
    const { weights, instances } = _syncLegacyFields(updated);

    const doc = await Config.findOneAndUpdate(
      { schoolId, academicYearId: null },
      { $set: { customTypes: updated, weights, instances } },
      { new: true, upsert: true }
    ).lean();

    return created(res, doc.customTypes);
  } catch (err) {
    console.error('[assessment/types POST]', err);
    return E.serverError(res);
  }
});

/**
 * PUT /api/assessment/types
 * Replace the entire customTypes array (bulk save for edits).
 * Body: { customTypes: [{ key, code?, label, weight, instances, color, rename? }, ...] }
 * Weights must sum to exactly 100. `key` is the stored link to marks; `code`
 * is what people see. Former names are worked out here from `rename`, never
 * taken from the client; a caller that sends no `code` keeps the saved one.
 */
router.put('/types', authMiddleware, PLAN, MODGATE, rbac('assessment', 'update', 'lock'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const raw = req.body.customTypes;
    if (!Array.isArray(raw) || raw.length === 0) {
      return _err(res, 'customTypes must be a non-empty array');
    }
    if (raw.length > 20) {
      return _err(res, 'Maximum of 20 assessment types allowed');
    }

    const validated = [];
    const renamed   = [];
    const keys      = new Set();
    const saved     = new Map((await _getConfig(schoolId, null)).customTypes.map(t => [t.key, t]));
    const years     = raw.some(i => i?.rename && !i.rename.allTerms)
      ? await tenantModel('academic_years', tenantContext(req)).find({ schoolId }).lean()
      : [];
    for (const item of raw) {
      const input  = { ...item, key: (item.key || '').toUpperCase().trim() };
      const parsed = TypeSchema.safeParse(input);
      if (!parsed.success) {
        return _err(res, `Type "${input.key}": ${parsed.error.issues.map(i => i.message).join('; ')}`);
      }
      if (keys.has(parsed.data.key)) {
        return _err(res, `Duplicate key: "${parsed.data.key}"`);
      }
      keys.add(parsed.data.key);

      const prev = saved.get(parsed.data.key);
      const { code = codeOf(prev) ?? parsed.data.key, ...type } = parsed.data;
      if (code !== type.key) type.code = code;
      let former = prev?.formerNames || [];
      if (item.rename) {
        const r = RenameSchema.safeParse(item.rename);
        if (!r.success) return _err(res, `Type "${code}": choose the term the new name starts from, and the name earlier terms keep.`);
        if (r.data.allTerms) former = [];
        else {
          if (!years.some(y => yearId(y) === r.data.academicYearId && y.startDate)) {
            return _err(res, `Type "${code}": that academic year was not found, or has no start date.`);
          }
          former = withFormerName(prev || type, years, r.data, r.data.earlier);
        }
        renamed.push({ key: type.key, from: prev ? { code: codeOf(prev), label: prev.label } : null, to: { code, label: type.label }, ...r.data });
      }
      if (former.length) type.formerNames = former;
      validated.push(type);
    }
    const clash = codeClash(validated);
    if (clash) return _err(res, clash);

    const { valid, total } = validateWeights(Object.fromEntries(validated.map(t => [t.key, t.weight])));
    if (!valid) {
      return _err(res, `Assessment weights must sum to 100%. Current total: ${total}%`);
    }

    const { weights, instances } = _syncLegacyFields(validated);
    const Config = tenantModel('assessment_config', tenantContext(req));
    const doc = await Config.findOneAndUpdate(
      { schoolId, academicYearId: null },
      { $set: { customTypes: validated, weights, instances } },
      { new: true, upsert: true }
    ).lean();
    if (renamed.length) {
      await tenantModel('assessment_audit_log', tenantContext(req)).create({
        id: uuidv4(), schoolId, action: 'TYPES_RENAMED', performedBy: req.jwtUser.userId,
        performedAt: new Date().toISOString(), renamed,
      }).catch(() => {});
    }

    return _ok(res, doc.customTypes);
  } catch (err) {
    console.error('[assessment/types PUT]', err);
    return E.serverError(res);
  }
});

/**
 * GET /api/assessment/types/earlier-names?academicYearId&termNumber
 * What each type was called before that term: the name on the latest published
 * report card of an earlier term, or the saved name if none was published.
 */
router.get('/types/earlier-names', authMiddleware, PLAN, MODGATE, rbac('assessment', 'update', 'lock'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const termNumber = Number(req.query.termNumber);
    const [cfg, years] = await Promise.all([
      _getConfig(schoolId, null),
      tenantModel('academic_years', tenantContext(req)).find({ schoolId }).lean(),
    ]);
    const year = years.find(y => yearId(y) === req.query.academicYearId);
    if (!year || ![1, 2, 3].includes(termNumber)) return _err(res, 'Choose an academic year and term.');
    const start = y => String(y.startDate || '');
    const earlierYears = years.filter(y => start(y) < start(year)).map(yearId);
    const snaps = await tenantModel('report_card_snapshots', tenantContext(req))
      .find({
        schoolId, superseded: { $ne: true }, status: 'published',
        $or: [{ academicYearId: yearId(year), termNumber: { $lt: termNumber } }, { academicYearId: { $in: earlierYears } }],
      })
      .select('assessmentWeights publishedAt').sort({ publishedAt: -1 }).limit(50).lean();
    const out = {};
    for (const t of cfg.customTypes) {
      const w = snaps.flatMap(s => s.assessmentWeights || []).find(x => x.assessmentType === t.key);
      const before = termNumber > 1
        ? { academicYearId: yearId(year), termNumber: termNumber - 1 }
        : { academicYearId: [...years].filter(y => start(y) < start(year)).sort((a, b) => start(b).localeCompare(start(a))).map(yearId)[0], termNumber: 3 };
      const now = before.academicYearId ? nameIn(t, years, before) : { code: codeOf(t), label: t.label };
      // A name the school already set for those terms wins over the published one.
      out[t.key] = w && !t.formerNames?.length ? { code: w.code || w.assessmentType, label: w.label || now.label, published: true } : { ...now, published: false };
    }
    return _ok(res, out);
  } catch (err) {
    console.error('[assessment/types/earlier-names GET]', err);
    return E.serverError(res);
  }
});

/**
 * DELETE /api/assessment/types/:key
 * Remove an assessment type.
 * Rejected with 409 if any assessment_marks exist for this type.
 */
router.delete('/types/:key', authMiddleware, PLAN, MODGATE, rbac('assessment', 'update', 'lock'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const key = req.params.key.toUpperCase();

    const cfg    = await _getConfig(schoolId, null);
    const exists = cfg.customTypes.some(t => t.key === key);
    if (!exists) return E.notFound(res, `Assessment type "${key}" not found`);

    if (cfg.customTypes.length <= 1) {
      return _err(res, 'Cannot delete the last assessment type');
    }

    // Guard: check for existing marks using this type
    const markCount = await tenantModel('assessment_marks', tenantContext(req)).countDocuments({ schoolId, assessmentType: key });
    if (markCount > 0) {
      return _err(
        res,
        `Cannot delete "${codeOf(cfg.customTypes.find(t => t.key === key))}" — ${markCount} mark${markCount === 1 ? '' : 's'} exist for this type. Remove all marks first or reassign them.`,
        409
      );
    }

    const updated              = cfg.customTypes.filter(t => t.key !== key);
    const { weights, instances } = _syncLegacyFields(updated);
    const Config = tenantModel('assessment_config', tenantContext(req));
    const doc = await Config.findOneAndUpdate(
      { schoolId, academicYearId: null },
      { $set: { customTypes: updated, weights, instances } },
      { new: true }
    ).lean();

    return _ok(res, doc.customTypes);
  } catch (err) {
    console.error('[assessment/types DELETE]', err);
    return E.serverError(res);
  }
});

/* ══════════════════════════════════════════════════════════════
   GRADE SCALES  —  /api/assessment/grade-scales
   Full CRUD for the school's grading boundary definitions.
   Stored in the grade_boundaries collection.
   Each document is one named scale (e.g. "Standard KCSE", "Primary").
   A school can have many scales; exactly one can be isDefault=true.
   Scales can optionally be scoped to a section (sectionId).
   ══════════════════════════════════════════════════════════════ */

const BandSchema = z.object({
  min:    z.number().min(0).max(100),
  // 2026-10-27, direct request — widened from 10 for Cambridge Primary/
  // Lower Secondary grades expressed as words ("Outstanding",
  // "Unclassified", …) rather than single letters.
  grade:  z.string().min(1).max(20).trim(),
  points: z.number().min(0).max(100).optional().default(0),
  label:  z.string().max(100).trim().optional().default(''),
});

const GradeScaleSchema = z.object({
  name:        z.string().min(1).max(100).trim(),
  description: z.string().max(300).trim().optional().default(''),
  sectionId:   z.string().optional().nullable(),
  isDefault:   z.boolean().optional().default(false),
  bands:       z.array(BandSchema).min(1).max(30),
});

/** Convert a percentage score to a grade letter using this scale's bands.
 *  Returns { grade, points, label } or null if no matching band. */
function _applyGradeScale(score, bands) {
  if (!bands || !bands.length || score == null) return null;
  const sorted = [...bands].sort((a, b) => b.min - a.min);
  const band   = sorted.find(b => score >= b.min);
  return band ? { grade: band.grade, points: band.points ?? 0, label: band.label ?? '' } : null;
}

/**
 * GET /api/assessment/grade-scales
 * Returns all grading scales for the school.
 * Query param: sectionId (optional filter)
 */
router.get('/grade-scales', authMiddleware, PLAN, MODGATE, rbac('assessment', 'read', 'setup_read'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const filter = { schoolId };
    if (req.query.sectionId) filter.sectionId = req.query.sectionId;

    const docs = await tenantModel('grade_boundaries', tenantContext(req))
      .find(filter)
      .sort({ isDefault: -1, name: 1 })
      .limit(50)
      .lean();
    return _ok(res, docs);
  } catch (err) {
    console.error('[assessment/grade-scales GET]', err);
    return E.serverError(res);
  }
});

/**
 * POST /api/assessment/grade-scales
 * Create a new grading scale.
 * If isDefault:true, clears isDefault on all other school-wide (or same-section) scales.
 */
router.post('/grade-scales', authMiddleware, PLAN, MODGATE, rbac('assessment', 'update', 'lock'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const parsed = GradeScaleSchema.safeParse(req.body);
    if (!parsed.success) {
      return _err(res, parsed.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; '));
    }
    const d = parsed.data;

    // Validate bands: check for duplicate grade letters and overlapping mins
    const gradeKeys = d.bands.map(b => b.grade.toUpperCase());
    if (new Set(gradeKeys).size !== gradeKeys.length) {
      return _err(res, 'Grade letters must be unique within a scale');
    }
    const mins = d.bands.map(b => b.min);
    if (new Set(mins).size !== mins.length) {
      return _err(res, 'Band minimum scores must be unique');
    }
    // Lowest band must start at 0 so every score resolves to a grade
    if (!d.bands.some(b => b.min === 0)) {
      return _err(res, 'At least one band must start at 0 (to cover the lowest possible score)');
    }

    const Scales = tenantModel('grade_boundaries', tenantContext(req));

    // If this scale is being set as default, clear previous default for the same scope
    if (d.isDefault) {
      const scopeFilter = { schoolId };
      if (d.sectionId) scopeFilter.sectionId = d.sectionId;
      else scopeFilter.$or = [{ sectionId: null }, { sectionId: { $exists: false } }];
      await Scales.updateMany(scopeFilter, { $set: { isDefault: false } });
    }

    const doc = await Scales.create({
      id:          uuidv4(),
      schoolId,
      name:        d.name,
      description: d.description,
      sectionId:   d.sectionId ?? null,
      isDefault:   d.isDefault,
      bands:       d.bands,
      createdBy:   userId,
      updatedBy:   userId,
    });

    // If this is the school's first scale, automatically make it default
    const count = await Scales.countDocuments({ schoolId });
    if (count === 1 && !d.isDefault) {
      await Scales.updateOne({ id: doc.id }, { $set: { isDefault: true } });
      doc.isDefault = true;
    }

    return created(res, doc.toObject ? doc.toObject() : doc);
  } catch (err) {
    console.error('[assessment/grade-scales POST]', err);
    return E.serverError(res);
  }
});

/**
 * PUT /api/assessment/grade-scales/:id
 * Update an existing scale's name, description, bands, sectionId, or isDefault.
 */
router.put('/grade-scales/:id', authMiddleware, PLAN, MODGATE, rbac('assessment', 'update', 'lock'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const Scales = tenantModel('grade_boundaries', tenantContext(req));
    const existing = await Scales.findOne({ id: req.params.id, schoolId }).lean();
    if (!existing) return E.notFound(res, 'Grade scale not found');

    const parsed = patchOf(GradeScaleSchema).safeParse(req.body);
    if (!parsed.success) {
      return _err(res, parsed.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; '));
    }
    const d = parsed.data;

    // Validate bands if provided
    if (d.bands) {
      const gradeKeys = d.bands.map(b => b.grade.toUpperCase());
      if (new Set(gradeKeys).size !== gradeKeys.length) {
        return _err(res, 'Grade letters must be unique within a scale');
      }
      const mins = d.bands.map(b => b.min);
      if (new Set(mins).size !== mins.length) {
        return _err(res, 'Band minimum scores must be unique');
      }
      if (!d.bands.some(b => b.min === 0)) {
        return _err(res, 'At least one band must start at 0');
      }
    }

    // If setting as default, clear others in same scope
    if (d.isDefault === true) {
      const scopeId  = d.sectionId !== undefined ? d.sectionId : existing.sectionId;
      const scopeFilter = { schoolId, id: { $ne: req.params.id } };
      if (scopeId) scopeFilter.sectionId = scopeId;
      else scopeFilter.$or = [{ sectionId: null }, { sectionId: { $exists: false } }];
      await Scales.updateMany(scopeFilter, { $set: { isDefault: false } });
    }

    const update = { updatedBy: userId };
    if (d.name        !== undefined) update.name        = d.name;
    if (d.description !== undefined) update.description = d.description;
    if (d.sectionId   !== undefined) update.sectionId   = d.sectionId ?? null;
    if (d.isDefault   !== undefined) update.isDefault   = d.isDefault;
    if (d.bands       !== undefined) update.bands       = d.bands;

    const doc = await Scales.findOneAndUpdate(
      { id: req.params.id, schoolId },
      { $set: update },
      { new: true }
    ).lean();

    return _ok(res, doc);
  } catch (err) {
    console.error('[assessment/grade-scales PUT]', err);
    return E.serverError(res);
  }
});

/**
 * DELETE /api/assessment/grade-scales/:id
 * Delete a grade scale.
 * Cannot delete the last scale for a school.
 * Cannot delete the default scale if there are others — must re-assign default first.
 */
router.delete('/grade-scales/:id', authMiddleware, PLAN, MODGATE, rbac('assessment', 'update', 'lock'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const Scales = tenantModel('grade_boundaries', tenantContext(req));
    const doc = await Scales.findOne({ id: req.params.id, schoolId }).lean();
    if (!doc) return E.notFound(res, 'Grade scale not found');

    const total = await Scales.countDocuments({ schoolId });
    if (total <= 1) {
      return _err(res, 'Cannot delete the last grade scale. Add another scale before deleting this one.');
    }
    if (doc.isDefault) {
      return _err(
        res,
        'Cannot delete the default scale. Set another scale as default first, then delete this one.',
        409
      );
    }

    await Scales.deleteOne({ id: req.params.id, schoolId });
    return _ok(res, { id: req.params.id, deleted: true });
  } catch (err) {
    console.error('[assessment/grade-scales DELETE]', err);
    return E.serverError(res);
  }
});

/* ══════════════════════════════════════════════════════════════
   MARKS  —  /api/assessment/marks
   ══════════════════════════════════════════════════════════════ */

const MarkSchema = z.object({
  studentId:      z.string().min(1),
  subjectId:      z.string().min(1),
  classId:        z.string().min(1),
  academicYearId: z.string().optional(),
  termNumber:     z.number().int().min(1).max(3),
  assessmentType: z.string().min(1).max(20),
  instance:       z.number().int().min(1).max(10).default(1),
  rawScore:       z.number().min(0).max(100).optional(),
  // Mark state — present/ABS/MIS/EXM/INC, shared with the (now legacy)
  // exam_results vocabulary (server/utils/mark-states.js), since the
  // Markbook is becoming the one place every assessment type's marks are
  // entered, including absent/exempted/incomplete cases that previously
  // only the Exams → Results screen could represent.
  markState:      z.enum(MARK_STATES).default('present'),
  label:          z.string().max(100).optional(),
  isPublished:    z.boolean().default(true),
  // Optimistic concurrency (mirrors exam_results/ResultSchema's _v — see
  // POST /api/exams/:id/results). Optional: omitting it skips the version
  // check entirely, same "no behavior change until a client sends it"
  // contract as the exam-results endpoint.
  _v:             z.number().int().min(0).optional(),
}).superRefine((d, ctx) => {
  if (d.markState === 'present' && d.rawScore == null) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['rawScore'], message: 'rawScore is required when markState is "present"' });
  }
});

const BulkMarkSchema = z.object({
  marks: z.array(MarkSchema).min(1).max(1000),
});

/**
 * GET /api/assessment/marks
 * List marks with flexible filters.
 *
 * Query params: studentId, subjectId, classId, termNumber,
 *               academicYearId, assessmentType, isPublished
 */
router.get('/marks', authMiddleware, PLAN, MODGATE, rbac('grades', 'read'), scopeMiddleware, async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const filter = { schoolId };

    if (req.query.studentId)      filter.studentId      = req.query.studentId;
    if (req.query.subjectId)      filter.subjectId      = req.query.subjectId;
    if (req.query.classId)        filter.classId        = req.query.classId;
    if (req.query.termNumber)     filter.termNumber     = Number(req.query.termNumber);
    Object.assign(filter, _yearFilterPart(req.query.academicYearId));
    if (req.query.assessmentType) filter.assessmentType = req.query.assessmentType.toUpperCase();
    if (req.query.isPublished !== undefined) {
      filter.isPublished = req.query.isPublished === 'true';
    }

    // The request itself, before any scope: what a class teacher may read
    // for their own stream (below).
    const requested = structuredClone(filter);

    // Data scope — same mechanism GET /analytics already uses below;
    // this route had none at all before, so any grades:read holder could
    // list every mark in the school regardless of class/stream assignment.
    ScopeEngine.applyToFilter(req, 'assessment', filter);
    await includeUnstamped(req, filter);   // marks saved before the class had streams
    // Class and stream scope does not narrow by subject: only the subjects this caller teaches.
    await restrictToTaught(req, filter);

    // v5.315.3 — a class teacher (form or assistant form teacher of a
    // stream) also reads EVERY subject's marks for their own stream. The
    // report card is the class teacher's, and report generation already
    // gives them every subject's average; the per-assessment columns come
    // from this route, so they showed "—" for every subject the class
    // teacher does not teach (reported live, Mascit, 2026-12-17). Reading
    // only: what they may WRITE is still decided by canWriteSubject.
    const homeroomStreamIds = req.scope ? await ScopeEngine.resolveHomeroomStreamIds(req) : [];
    let finalFilter = homeroomStreamIds.length
      ? { $or: [filter, { ...requested, streamId: { $in: homeroomStreamIds } }] }
      : filter;
    // Part-time handover (v5.340.0): a session teacher also sees the marks of the learners handed
    // to them for that subject — and only those — even without a teaching assignment in the class.
    if (req.scope && requested.subjectId) {
      const handed = await handover.myStudentIds(req, requested.subjectId);
      const ids = requested.studentId ? handed.filter(id => id === requested.studentId) : handed;
      if (ids.length) finalFilter = { $or: [finalFilter, { ...requested, studentId: { $in: ids } }] };
    }

    const docs = await tenantModel('assessment_marks', tenantContext(req)).find(finalFilter)
      .sort({ termNumber: 1, assessmentType: 1, instance: 1 }).limit(5000).lean();
    return _ok(res, docs);
  } catch (err) {
    console.error('[assessment/marks GET]', err);
    return E.serverError(res);
  }
});

/**
 * GET /api/assessment/mark-list — "MarkList" (2026-10-18)
 * Raised directly: an exam officer had to open the Markbook one subject
 * at a time to see whose marks were still missing for a sitting. This
 * shows every subject for a class/stream/sitting as columns in one
 * table — a student not enrolled in an elective shows blank, one who is
 * enrolled but has no mark yet shows MISSING.
 *
 * Access: a plain caller sees only the subjects THEY teach for this
 * class (and, for a compulsory subject taught in only one of its
 * streams, only that stream's students — same per-subject stream
 * precision restrictToTaught already enforces elsewhere, not just a
 * class-level check). The `reports__mark_list_school_wide` grant (or an
 * already-unrestricted floor role) widens to every subject and every
 * stream — see moduleRegistry.js's own comment on that sub-permission.
 */
/**
 * Shared by GET /mark-list (JSON, on-screen) and GET /mark-list/export
 * (CSV download) — one computation, called twice, so the downloaded file
 * can never drift from what the screen just showed. Throws { status,
 * message } for the route to turn into an error response.
 */
/* ── Part-time handover (v5.340.0, utils/session-handover.js) ──────
   GET /handovers/mine                 the caller's handed-over learners this term
   GET /handovers?classId=&subjectId=  learners of a class handed to a session teacher
                                       for a subject — the class's teacher sees them read-only */
router.get('/handovers/mine', authMiddleware, PLAN, MODGATE, rbac('grades', 'read'), async (req, res) => {
  try {
    return _ok(res, await handover.myHandovers(req));
  } catch (err) { console.error('[assessment/handovers/mine GET]', err); return E.serverError(res); }
});

router.get('/handovers', authMiddleware, PLAN, MODGATE, rbac('grades', 'read'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const classId = typeof req.query.classId === 'string' ? req.query.classId : null;
    const subjectId = typeof req.query.subjectId === 'string' ? req.query.subjectId : null;
    if (!classId || !subjectId) return _err(res, 'classId and subjectId are required');
    const students = await tenantModel('students', tenantContext(req)).find({ schoolId, classId, status: require('../utils/student-status').stillHere() }).select('id').lean();
    if (!students.length) return _ok(res, []);
    const map = await handover.handovers(tenantContext(req), schoolId, { studentIds: students.map(s => s.id), subjectIds: [subjectId] });
    return _ok(res, [...map.values()].map(h => ({ studentId: h.studentId, teacherName: h.teacherName })));
  } catch (err) { console.error('[assessment/handovers GET]', err); return E.serverError(res); }
});

async function _computeMarkList(req) {
  const { schoolId } = req.jwtUser;
  const { classId, streamId, termNumber, assessmentType, academicYearId } = req.query;
  const instance = req.query.instance ? Number(req.query.instance) : 1;
  if (!classId || !termNumber || !assessmentType) {
    throw { status: 400, message: 'classId, termNumber and assessmentType are required' };
  }

  // Deliberately the SAME narrow floor resolveAssessmentScope itself
  // uses (ASSESSMENT_FLOOR_ROLES) — NOT the generic ScopeEngine.
  // isUnrestricted check. A 'school'-level role for most OTHER modules
  // (exams_officer, admissions_officer, finance, hr, timetabler,
  // discipline_committee) gets req.scope === null generically, which
  // would make isUnrestricted(req,'assessment') true regardless of
  // this floor — silently handing them the whole-school view with no
  // grant needed, exactly the opposite of "controlled from Settings"
  // this permission exists for, and inconsistent with the Markbook's
  // own roster route (classes.js's assessmentScope branch), which
  // already narrows these same roles down to their own teaching
  // assignments via this identical floor.
  const { role, roles: jwtRoles = [] } = req.jwtUser;
  const effectiveRole = role || jwtRoles[0] || '';
  const naturallyUnrestricted = ScopeEngine.ASSESSMENT_FLOOR_ROLES.has(effectiveRole);
  const wholeSchoolGranted = !naturallyUnrestricted
    && await hasExplicitSubGrant(req, 'reports', 'mark_list_school_wide', 'read');
  const isWholeSchoolView = naturallyUnrestricted || wholeSchoolGranted;

  // Per-subject scope: subjectId -> Set(streamId) | a sentinel meaning
  // "every stream" (elective, or a whole-class compulsory grant).
  // taughtPairs returns null to mean "management — sees everything"
  // (isManagement's own MANAGEMENT_ROLES set, which also includes hod,
  // a role outside ASSESSMENT_FLOOR_ROLES above) — that null must stay
  // "unrestricted", never get coerced into an empty pairs list, or hod
  // would see every subject filtered down to zero instead of all of them.
  const ALL_STREAMS = '__all__';
  let subjectScope = null; // null = unrestricted (whole-school view)
  if (!isWholeSchoolView) {
    const pairs = await taughtPairs(req);
    if (pairs !== null) {
      subjectScope = new Map();
      for (const p of pairs.filter(p => p.classId === classId)) {
        const set = subjectScope.get(p.subjectId) ?? new Set();
        set.add(p.streamId || ALL_STREAMS);
        subjectScope.set(p.subjectId, set);
      }
    }
  }

  const ClassSubjects = tenantModel('class_subjects', tenantContext(req));
  let links = await ClassSubjects.find({ schoolId, classId }).select('subjectId isCompulsoryForClass').lean();
  if (subjectScope) links = links.filter(l => subjectScope.has(l.subjectId));

  const subjectIds = links.map(l => l.subjectId);
  const Subjects = tenantModel('subjects', tenantContext(req));
  const subjectDocs = await Subjects.find({ schoolId, id: { $in: subjectIds } }).select('id code name').lean();
  const subjectInfo = Object.fromEntries(subjectDocs.map(s => [s.id, s]));
  const subjects = links
    .map(l => ({
      id: l.subjectId,
      code: subjectInfo[l.subjectId]?.code || subjectInfo[l.subjectId]?.name || l.subjectId,
      name: subjectInfo[l.subjectId]?.name || '',
      isCompulsory: l.isCompulsoryForClass !== false,
    }))
    .sort((a, b) => a.code.localeCompare(b.code));

  const Students = tenantModel('students', tenantContext(req));
  // Same default every other roster (classes.js/streams.js GET /:id/students)
  // already enforces: a deactivated student must not appear here either.
  // This only ever excluded withdrawn/graduated, so a suspended, inactive,
  // or transferred student still showed up in this missing-marks overview
  // even though they're correctly hidden from Attendance, the Markbook
  // itself, and the Report Cards picker — the exact gap those routes'
  // own fix comments already describe, just never carried over here.
  const studentFilter = { schoolId, classId, status: 'active' };
  if (streamId) studentFilter.streamId = streamId;
  const students = await Students.find(studentFilter)
    .select('id firstName lastName admissionNumber streamId')
    .sort({ firstName: 1, lastName: 1 }).lean();

  // Elective enrollment, resolved once per elective subject in play.
  const electiveEnrollment = {};
  for (const subj of subjects) {
    if (!subj.isCompulsory) electiveEnrollment[subj.id] = await enrolledStudentIds(req, subj.id);
  }

  // Raised directly: "I don't want to see marks in report or markbook
  // yet it's missing in MarkList" — academic-calc.js's own
  // aggregateAssessmentMarks (what Report Cards actually reads) filters
  // isPublished:true; this route didn't, so a future isPublished:false
  // mark (none exist on live data today — checked directly — but the
  // field exists precisely for this) would show as present here while
  // silently excluded from the report card's own grade. Same filter,
  // so "present here" and "counted there" can never diverge.
  const Marks = tenantModel('assessment_marks', tenantContext(req));
  const marks = await Marks.find({
    schoolId, classId, subjectId: { $in: subjectIds },
    termNumber: Number(termNumber), assessmentType: String(assessmentType).toUpperCase(), instance,
    isPublished: true,
    ..._yearFilterPart(academicYearId),
  }).select('studentId subjectId rawScore markState').lean();
  const markByKey = Object.fromEntries(marks.map(m => [`${m.studentId}::${m.subjectId}`, m]));

  const cells = {};
  for (const stu of students) {
    cells[stu.id] = {};
    for (const subj of subjects) {
      const inScope = subjectScope
        ? (subjectScope.get(subj.id)?.has(ALL_STREAMS) || subjectScope.get(subj.id)?.has(stu.streamId))
        : true;
      const enrolled = inScope && (subj.isCompulsory ? true : (electiveEnrollment[subj.id]?.has(stu.id) ?? false));
      if (!enrolled) { cells[stu.id][subj.id] = null; continue; }
      const mark = markByKey[`${stu.id}::${subj.id}`];
      cells[stu.id][subj.id] = mark
        ? { rawScore: mark.rawScore, markState: mark.markState }
        : { rawScore: null, markState: 'MISSING' };
    }
  }

  return {
    students: students.map(s => ({ id: s.id, name: `${s.firstName} ${s.lastName}`.trim(), admissionNo: s.admissionNumber || '' })),
    subjects: subjects.map(({ id, code, name }) => ({ id, code, name })),
    cells,
    isWholeSchoolView,
  };
}

router.get('/mark-list', authMiddleware, PLAN, MODGATE, rbac('grades', 'read', 'mark_list'), scopeMiddleware, async (req, res) => {
  try {
    return _ok(res, await _computeMarkList(req));
  } catch (err) {
    if (err?.status) return res.status(err.status).json({ success: false, error: { code: 'VALIDATION_ERROR', message: err.message } });
    console.error('[assessment/mark-list GET]', err);
    return E.serverError(res);
  }
});

/**
 * GET /api/assessment/mark-list/export — the same data as GET /mark-list,
 * as a CSV (opens directly in Excel). Calls the identical shared
 * computation above — never its own, separately-written query — so the
 * downloaded file can't drift from what the screen just showed.
 */
/* Shared csvCell (utils/csv.js) — identical cell semantics to every
   other export writer (audit finding 7). */
const _csvEscape = csvCell;

router.get('/mark-list/export', authMiddleware, PLAN, MODGATE, rbac('grades', 'read', 'mark_list'), rbac('grades', 'read', 'export'), scopeMiddleware, async (req, res) => {
  try {
    const { students, subjects, cells } = await _computeMarkList(req);
    const headers = ['Student', 'Admission No', ...subjects.map(s => s.code)];
    const lines = [headers.map(_csvEscape).join(',')];
    for (const stu of students) {
      const row = [stu.name, stu.admissionNo];
      for (const subj of subjects) {
        const cell = cells[stu.id]?.[subj.id];
        if (!cell) { row.push(''); continue; }
        row.push(cell.markState === 'MISSING' ? 'MISSING' : cell.markState !== 'present' ? cell.markState : cell.rawScore);
      }
      lines.push(row.map(_csvEscape).join(','));
    }
    const csv = '﻿' + lines.join('\r\n'); // BOM for Excel
    const stamp = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="msingi_mark_list_${stamp}.csv"`);
    return res.send(csv);
  } catch (err) {
    if (err?.status) return res.status(err.status).json({ success: false, error: { code: 'VALIDATION_ERROR', message: err.message } });
    console.error('[assessment/mark-list/export GET]', err);
    return E.serverError(res);
  }
});

/**
 * POST /api/assessment/marks
 * Enter or update a single mark (upsert by student+subject+term+type+instance).
 */
router.post('/marks', authMiddleware, PLAN, MODGATE, rbac('grades', 'create', 'enter_marks'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const rawParsed = MarkSchema.safeParse(req.body);
    if (!rawParsed.success) {
      return _err(res, rawParsed.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; '));
    }
    const d = {
      ...rawParsed.data,
      assessmentType: rawParsed.data.assessmentType.toUpperCase(),
      // A non-present state carries no score — nulled server-side so a
      // stale client-supplied rawScore can never masquerade as a real mark.
      rawScore: rawParsed.data.markState === 'present' ? rawParsed.data.rawScore : null,
    };

    // Guard: reject writes to archived academic years
    if (d.academicYearId && await isYearArchived(schoolId, d.academicYearId)) {
      return _err(res, 'This academic year is locked — marks cannot be added or modified.', 403);
    }

    // Resolve the student's stream once — needed both for the scope check
    // below (a teacher whose only assignment for this class+subject is
    // scoped to ONE stream — a compulsory subject, see teaching-
    // assignments.js — must not be able to write marks for a different
    // stream's student) and to denormalize streamId onto the mark itself,
    // same as classId, so reads can be scoped the same way later.
    const markStudent = await tenantModel('students', tenantContext(req))
      .findOne({ schoolId, id: d.studentId }).select('streamId').lean();

    const gone = await movedAway(tenantContext(req), [d]);
    if (gone) return _err(res, gone, 409);

    // Guard: the student exists here and is (or was) in this class.
    const [studentProblem] = await studentClassProblems(tenantContext(req), schoolId, [{ studentId: d.studentId, classId: d.classId }]);
    if (studentProblem) {
      return studentProblem.problem === 'not_found'
        ? _err(res, 'This student is not in this school.', 400)
        : _err(res, 'This student is not in this class, now or in an earlier year, so marks cannot be entered for them here.', 400);
    }

    // Guard: curriculum integrity — this subject must actually be part of
    // this class's curriculum (class_subjects), compulsory or elective,
    // before anything else is checked. Applies to EVERY role including
    // management: "is this subject even taught in this class" is a fact
    // about the curriculum, not about who's allowed to write marks for
    // it. Reported directly: as admin, a subject never added to a
    // class's curriculum still accepted marks for the whole class.
    if (!(await isInCurriculum(req, d.classId, d.subjectId))) {
      return _err(res, 'This subject is not part of this class\'s curriculum — add it in Curriculum first.', 400);
    }

    if ((await _kgClassIds(schoolId, [d.classId])).length) {
      return _err(res, `This class ${KG_NUMERIC_REFUSED}`, 400);
    }

    // Guard: subject-teacher scoping (RC6) — unconditional (see subject-scope.js)
    // Electives: teaching and enrolment are checked per student, not by stream.
    // Part-time handover (v5.340.0, utils/session-handover.js): a learner whose subject is taught
    // in a part-time session has their marks entered by that session's teacher — not the class's.
    const ho = await handover.splitByHandover(req, [{ classId: d.classId, subjectId: d.subjectId, studentId: d.studentId }]);
    if (ho.others.length) return _err(res, handover.othersMessage(ho.others), 403);
    if (!ho.mine.length) {
      const electiveProblem = await electiveMarkProblem(req, [{ classId: d.classId, subjectId: d.subjectId, studentId: d.studentId }]);
      if (electiveProblem) return _err(res, electiveProblem, 403);
      if (!(await isElective(req, d.classId, d.subjectId)) && !(await canWriteSubject(req, d.classId, d.subjectId, markStudent?.streamId))) {
        return _err(res, 'You are not assigned to teach this subject in this class.', 403);
      }
    }

    // Load config once (shared for type validation + permission check)
    const markConfig = await _getConfig(schoolId, d.academicYearId || null);

    // Validate assessmentType against school's configured types
    const validMarkKeys = new Set(markConfig.customTypes.map(t => t.key));
    if (!validMarkKeys.has(d.assessmentType)) {
      return _err(res, `Invalid assessment type "${d.assessmentType}". Configured types: ${markConfig.customTypes.map(codeOf).join(', ')}`);
    }

    // MT and ET marks are entered the same way CA and HW are: by the subject teacher this
    // route already checked above (canWriteSubject / isElective). There used to be a second,
    // admin/deputy-only gate here for MT and ET specifically, behind a markConfig.teacherExamEntry
    // toggle — but that toggle was never written anywhere (no route, no Settings screen), so it
    // could never be true, and the gate blocked every teacher, for every school, unconditionally.
    // The Markbook owns marks for every assessment type alike; moderation (mark_submissions), not
    // an entry-time role check, is the intended safeguard for exam-type marks.

    // Guard: reject if the relevant schedule entry is locked by admin, if
    // this specific mark is already locked (post-approval), or if its
    // mark_submissions record is under review (submitted/approved but not
    // yet locked). /marks/bulk — the Markbook grid's own save path — has
    // always had the first two checks; this single-mark route had none of
    // them at all, a real gap now that the Markbook is the only mark-entry
    // surface. Kept separate from /marks/bulk's own (near-identical) guards
    // rather than factored out, since the two routes' data shapes differ
    // (one mark vs an array) enough that a shared helper would need its own
    // array-wrapping boilerplate at each call site anyway.
    //
    // All three checks below are scoped with _yearFilterPart, matching the
    // bulk route's own upsert-matching precedent a few lines down. Found
    // during a full exam-config → Markbook → report-card flow audit: none
    // of the three originally filtered by academicYearId at all, so a lock
    // or a submitted/approved review set on ONE academic year's window
    // silently blocked mark entry for every OTHER year sharing the same
    // termNumber+assessmentType+instance — which is every year, since
    // terms/types repeat annually by design. A school that had ever locked
    // or reviewed, say, Term 2 CA1 in one year would find Term 2 CA1 mark
    // entry permanently blocked the following year, with no obviously
    // related cause ("locked by admin" pointing at a schedule entry for a
    // year nobody was looking at).
    const lockedScheduleEntry = await tenantModel('assessment_schedule', tenantContext(req)).findOne({
      schoolId, isLocked: true, assessmentType: d.assessmentType, termNumber: d.termNumber,
      ..._yearFilterPart(d.academicYearId || null),
    }).lean();
    if (lockedScheduleEntry) {
      return _err(res, `"${await _entryName(req, lockedScheduleEntry)}" for Term ${lockedScheduleEntry.termNumber} has been locked by admin. Mark entry is not allowed until it is unlocked.`, 403);
    }

    const label = d.label || _label(d.assessmentType, d.instance);
    const Marks = tenantModel('assessment_marks', tenantContext(req));
    const naturalKey = {
      schoolId,
      studentId:      d.studentId,
      subjectId:      d.subjectId,
      termNumber:     d.termNumber,
      assessmentType: d.assessmentType,
      instance:       d.instance,
    };

    // Submit-for-review no longer blocks editing (2026-10-13 workflow
    // redesign) — a teacher has full autonomy over marks/comments until
    // the report card is actually published. isLocked below is set
    // automatically AT PUBLISH time (report-cards.js), not by a review
    // step; this is the only gate that still applies pre-publish.
    const lockedExisting = await Marks.findOne({ ...naturalKey, isLocked: true, ..._yearFilterPart(d.academicYearId || null) }).lean();
    if (lockedExisting) {
      return _err(res, 'This mark is locked — the report card for this term has been published. Ask an admin to unlock it for a correction.', 403);
    }

    // Which existing document (if any) this save should land on. Every mark
    // entered before this fix was saved with academicYearId: null (the
    // Markbook UI never sent one — see ExamsPage.jsx/report-cards.js's
    // comments on the same gap). Matching on the real academicYearId alone
    // would silently miss that legacy row and upsert:true would then INSERT
    // A DUPLICATE for the same student/subject/term/type/instance instead of
    // updating it — real data corruption on the very first re-save after
    // this fix ships. So: match the real-year row if one already exists
    // (the normal case for anything saved after this fix), else adopt the
    // legacy null-tagged row for this same key if one exists (this is what
    // backfills it), else fall through to a genuine new upsert.
    const existing = d.academicYearId
      ? await Marks.findOne({ ...naturalKey, $or: [{ academicYearId: d.academicYearId }, { academicYearId: null }] })
          .sort({ academicYearId: -1 }) // real year (truthy) sorts before null
          .lean()
      : await Marks.findOne({ ...naturalKey, academicYearId: null }).lean();

    const matchFilter = existing
      ? { ...naturalKey, academicYearId: existing.academicYearId ?? null }
      : { ...naturalKey, academicYearId: d.academicYearId || null };

    const doc = await Marks.findOneAndUpdate(
      matchFilter,
      {
        $set: {
          rawScore:      d.rawScore,
          markState:     d.markState,
          classId:       d.classId,
          streamId:      markStudent?.streamId ?? null,
          label,
          isPublished:   d.isPublished,
          updatedBy:     userId,
          // Backfills a legacy null-tagged row the moment it's touched
          // again; a no-op $set when it already matches.
          academicYearId: d.academicYearId || null,
        },
        $setOnInsert: {
          id:        uuidv4(),
          schoolId,
          createdBy: userId,
        },
      },
      { new: true, upsert: true }
    ).lean();

    return created(res, doc);
  } catch (err) {
    console.error('[assessment/marks POST]', err);
    return E.serverError(res);
  }
});

/**
 * POST /api/assessment/marks/bulk
 * Bulk upsert marks — used for class-wide mark entry.
 * Body: { marks: [...] }
 */
router.post('/marks/bulk', authMiddleware, PLAN, MODGATE, rbac('grades', 'create', 'enter_marks'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const bulkParsed = BulkMarkSchema.safeParse(req.body);
    if (!bulkParsed.success) {
      return _err(res, bulkParsed.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; '));
    }
    const marks = bulkParsed.data.marks.map(d => ({
      ...d,
      assessmentType: d.assessmentType.toUpperCase(),
      rawScore: d.markState === 'present' ? d.rawScore : null,
    }));

    // Guard: reject if any mark targets an archived academic year
    const yearIds = marks.map(d => d.academicYearId).filter(Boolean);
    if (yearIds.length > 0) {
      const lockedYid = await firstArchivedYear(schoolId, yearIds);
      if (lockedYid) {
        return _err(res, `Academic year "${lockedYid}" is locked — marks cannot be added or modified.`, 403);
      }
    }

    // Resolve every submitted student's stream once — needed both for the
    // scope check below (a teacher whose only assignment for a class+
    // subject is scoped to ONE stream must not write marks for a different
    // stream's student) and to denormalize streamId onto each mark.
    const bulkStudentIds = [...new Set(marks.map(d => d.studentId))];
    const bulkStudentDocs = await tenantModel('students', tenantContext(req))
      .find({ schoolId, id: { $in: bulkStudentIds } }).select('id streamId').lean();
    const streamByStudent = Object.fromEntries(bulkStudentDocs.map(s => [s.id, s.streamId ?? null]));

    // Guard: every student exists here and is (or was) in the mark's class.
    // The whole batch is refused, as for the curriculum check, naming the students.
    const gone = await movedAway(tenantContext(req), marks);
    if (gone) return _err(res, gone, 409);
    const studentProblems = await studentClassProblems(tenantContext(req), schoolId, [...new Map(marks.map(d => [`${d.studentId}|${d.classId}`, { studentId: d.studentId, classId: d.classId }])).values()]);
    if (studentProblems.length) {
      const missing = studentProblems.filter(p => p.problem === 'not_found').map(p => p.studentId);
      const moved   = studentProblems.filter(p => p.problem === 'other_class').map(p => p.studentId);
      const parts = [];
      if (missing.length) parts.push(`not in this school: ${missing.slice(0, 10).join(', ')}${missing.length > 10 ? ` and ${missing.length - 10} more` : ''}`);
      if (moved.length) parts.push(`not in this class, now or in an earlier year: ${moved.slice(0, 10).join(', ')}${moved.length > 10 ? ` and ${moved.length - 10} more` : ''}`);
      return _err(res, `Nothing was saved. Students ${parts.join('; ')}. Reload the class list and try again.`, 400);
    }

    // Guard: subject-teacher scoping (RC6) — unconditional (see subject-scope.js);
    // one query for every distinct {classId, subjectId, streamId} triple in
    // the batch. Deduped by triple, not just {classId, subjectId} — within one class+
    // subject, 7i and 7ii can have different assigned teachers, so the same
    // pair can be assigned for one stream and not the other.
    const distinctPairs = [...new Map(
      marks.map(d => {
        const streamId = streamByStudent[d.studentId] ?? null;
        return [`${d.classId}::${d.subjectId}::${streamId}`, { classId: d.classId, subjectId: d.subjectId, streamId }];
      })
    ).values()];
    // Guard: curriculum integrity — every {classId, subjectId} pair in this
    // batch must actually be part of that class's curriculum. Applies to
    // every role including management — see the single-mark route's
    // identical guard above for why.
    const uncurriculumPairs = await pairsNotInCurriculum(req, [...new Map(
      distinctPairs.map(p => [`${p.classId}::${p.subjectId}`, { classId: p.classId, subjectId: p.subjectId }])
    ).values()]);
    if (uncurriculumPairs.length > 0) {
      return _err(res, `Not part of this class's curriculum — add in Curriculum first: ${uncurriculumPairs.map(p => p.subjectId).join(', ')}`, 400);
    }

    if ((await _kgClassIds(schoolId, distinctPairs.map(p => p.classId))).length) {
      return _err(res, `This class ${KG_NUMERIC_REFUSED}`, 400);
    }

    // Elective pairs are checked by enrolment and teaching (elective-scope.js), not by stream.
    const electiveKeys = new Set();
    for (const p of distinctPairs) {
      if (await isElective(req, p.classId, p.subjectId)) electiveKeys.add(`${p.classId}::${p.subjectId}`);
    }
    // Part-time handover (v5.340.0): marks for learners handed to this caller skip the class's
    // teaching checks; marks for learners handed to someone else are refused; the rest are
    // checked exactly as before.
    const ho = await handover.splitByHandover(req, marks);
    if (ho.others.length) return _err(res, handover.othersMessage(ho.others), 403);
    const checked = ho.rest;
    const checkedPairs = distinctPairs.filter(p => checked.some(m => m.classId === p.classId && m.subjectId === p.subjectId && (streamByStudent[m.studentId] ?? null) === p.streamId));
    const electiveProblem = await electiveMarkProblem(req, checked);
    if (electiveProblem) return _err(res, electiveProblem, 403);
    const denied = await unassignedPairs(req, checkedPairs.filter(p => !electiveKeys.has(`${p.classId}::${p.subjectId}`)));
    if (denied.length > 0) {
      return _err(res, `You are not assigned to teach: ${denied.map(p => p.subjectId).join(', ')}`, 403);
    }

    // Load config once for type validation + permission check
    const bulkConfig = await _getConfig(schoolId, marks[0]?.academicYearId || null);
    const validBulkKeys = new Set(bulkConfig.customTypes.map(t => t.key));

    // Validate all assessment types against school's configured types
    const invalidMark = marks.find(d => !validBulkKeys.has(d.assessmentType));
    if (invalidMark) {
      return _err(res, `Invalid assessment type "${invalidMark.assessmentType}". Configured types: ${bulkConfig.customTypes.map(codeOf).join(', ')}`);
    }

    // MT and ET marks are entered the same way CA and HW are: by the subject teacher
    // (unassignedPairs / electiveMarkProblem, checked above). See the single-mark route's
    // own comment for why the former admin/deputy-only gate here was removed.

    // Guard: reject if the relevant schedule entry is locked by admin.
    // academicYearId included in the key (via _yearFilterPart per entry) —
    // same fix as the single-mark route's identical check, and for the
    // same reason: without it, a lock set on ONE year's window blocked
    // entry for every OTHER year sharing the same termNumber+assessmentType.
    const schedOr = [...new Set(marks.map(d => `${d.assessmentType}__${d.termNumber}__${d.academicYearId || ''}`))].map(k => {
      const [assessmentType, termNumber, academicYearId] = k.split('__');
      return { assessmentType, termNumber: Number(termNumber), ..._yearFilterPart(academicYearId || null) };
    });
    const lockedScheduleEntry = await tenantModel('assessment_schedule', tenantContext(req)).findOne({
      schoolId,
      isLocked: true,
      $or: schedOr,
    }).lean();
    if (lockedScheduleEntry) {
      return _err(
        res,
        `"${await _entryName(req, lockedScheduleEntry)}" for Term ${lockedScheduleEntry.termNumber} has been locked by admin. Mark entry is not allowed until it is unlocked.`,
        403
      );
    }

    const Marks = tenantModel('assessment_marks', tenantContext(req));

    // Optimistic concurrency (mirrors exams.js's POST /:id/results — same
    // pattern, applied here because this endpoint, not exam_results, is
    // the one live mark-entry UI (ExamsPage's Markbook) actually calls).
    // Composite key since uniqueness here is a 6-field tuple, not a bare
    // studentId. Fetch existing docs once, split submitted marks into
    // conflicts (stale _v) and writable; conflicts are never sent to
    // bulkWrite — encoding _v into an upsert filter would make a stale
    // version silently create a duplicate instead of correctly failing to
    // match. Omitting _v (as older clients do) skips the check entirely.
    //
    // Widened deliberately: every mark saved before this fix has
    // academicYearId: null (the Markbook UI never sent one — see
    // ExamsPage.jsx/report-cards.js's comments on the same gap). Matching
    // only on the real year would miss that legacy row entirely and
    // upsert:true below would INSERT A DUPLICATE instead of updating it —
    // so for any mark that now carries a real academicYearId, this also
    // looks for its legacy null-tagged twin so _findExisting() can adopt
    // (and backfill) it instead of orphaning it.
    const _markKey = d => `${d.studentId}|${d.subjectId}|${d.termNumber}|${d.assessmentType}|${d.instance}|${d.academicYearId || ''}`;
    const existingMarks = await Marks.find({
      schoolId,
      $or: marks.flatMap(d => {
        const base = {
          studentId:      d.studentId,
          subjectId:      d.subjectId,
          termNumber:     d.termNumber,
          assessmentType: d.assessmentType,
          instance:       d.instance,
        };
        return d.academicYearId
          ? [{ ...base, academicYearId: d.academicYearId }, { ...base, academicYearId: null }]
          : [{ ...base, academicYearId: null }];
      }),
    }).lean();
    const existingMarkMap = Object.fromEntries(existingMarks.map(m => [_markKey(m), m]));
    // Real-year match first (the normal case for anything saved after this
    // fix); falls back to the legacy null-tagged twin so it gets adopted
    // (and backfilled) instead of orphaned into a duplicate row.
    const _findExisting = d =>
      existingMarkMap[_markKey(d)]
      ?? (d.academicYearId ? existingMarkMap[_markKey({ ...d, academicYearId: null })] : undefined);

    /* Locked marks (set automatically when a report card is published).
       The Markbook grid saves every filled cell of the assessment it shows,
       so after a Mid-Term publish locked HW 1, a teacher entering HW 2 sent
       HW 1's unchanged values too — and the whole save was refused with
       "the report card has been published" (reported by a school running
       HW/CA more than once a term, 2026-11-13). A locked mark sent back
       UNCHANGED is now skipped; only an attempt to CHANGE one is refused.
       Uses the same existing-mark lookup as below, so a locked legacy row
       saved without an academicYearId is caught too (the old check matched
       the incoming year exactly and missed it). */
    const _sameValue = (d, m) => {
      const state = d.markState || 'present';
      if (state !== (m.markState || 'present')) return false;
      if (state !== 'present') return true;
      return m.rawScore != null && Math.abs(Number(m.rawScore) - Number(d.rawScore)) < 1e-9;
    };
    const lockedChanged = [];
    const toWrite = [];
    let skippedLocked = 0;
    for (const d of marks) {
      const existing = _findExisting(d);
      if (existing?.isLocked) {
        if (_sameValue(d, existing)) { skippedLocked++; continue; }
        lockedChanged.push(d);
        continue;
      }
      toWrite.push(d);
    }
    if (lockedChanged.length) {
      const labels = [...new Set(lockedChanged.map(d => _label(d.assessmentType, d.instance)))].join(', ');
      return _err(res, `${labels} ${lockedChanged.length === 1 ? 'is' : 'are'} locked — the report card for this term has been published. Nothing was saved. Ask an admin to unlock it for a correction; other assessments can still be entered.`, 403);
    }

    const conflicts = [];
    const writableMarks = [];
    for (const d of toWrite) {
      const existing = _findExisting(d);
      if (existing && d._v != null && Number(d._v) !== (existing._v ?? 0)) {
        conflicts.push({
          studentId:       d.studentId,
          subjectId:       d.subjectId,
          assessmentType:  d.assessmentType,
          instance:        d.instance,
          yourVersion:     Number(d._v),
          currentVersion:  existing._v ?? 0,
          currentRawScore: existing.rawScore,
        });
        continue;
      }
      writableMarks.push(d);
    }

    const ops = writableMarks.map(d => {
      const existing = _findExisting(d);
      return {
        updateOne: {
          filter: {
            schoolId,
            studentId:      d.studentId,
            subjectId:      d.subjectId,
            termNumber:     d.termNumber,
            assessmentType: d.assessmentType,
            instance:       d.instance,
            // Target whichever document actually exists (its own real
            // academicYearId, or the legacy null tag) rather than the
            // incoming value — matching on d.academicYearId alone when only
            // a null-tagged legacy row exists would upsert:true a duplicate.
            academicYearId: existing ? (existing.academicYearId ?? null) : (d.academicYearId || null),
          },
          update: {
            $set: {
              rawScore:    d.rawScore,
              markState:   d.markState,
              classId:     d.classId,
              streamId:    streamByStudent[d.studentId] ?? null,
              label:       d.label || _label(d.assessmentType, d.instance),
              isPublished: d.isPublished !== false,
              updatedBy:   userId,
              // Backfills a legacy null-tagged row the moment it's touched
              // again; a no-op $set when it's already correctly tagged.
              academicYearId: d.academicYearId || null,
            },
            $setOnInsert: {
              id:        uuidv4(),
              schoolId,
              createdBy: userId,
            },
            $inc: { _v: 1 },
          },
          upsert: true,
        },
      };
    });

    const result = ops.length
      ? await Marks.bulkWrite(ops, { ordered: false })
      : { upsertedCount: 0, modifiedCount: 0 };
    return _ok(res, {
      upserted:  result.upsertedCount,
      modified:  result.modifiedCount,
      total:     marks.length,
      skippedLocked,
      conflicts,
    }, null, 201);
  } catch (err) {
    console.error('[assessment/marks/bulk POST]', err);
    return E.serverError(res);
  }
});

/**
 * DELETE /api/assessment/marks/:id
 */
router.delete('/marks/:id', authMiddleware, PLAN, MODGATE, rbac('grades', 'delete', 'enter_marks'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const Marks = tenantModel('assessment_marks', tenantContext(req));

    // Same RC6 subject-teacher guard as POST /marks — this route had none
    // at all before, so any grades:delete holder could remove any mark in
    // the school regardless of subject assignment, even with enforcement
    // turned on for every other write path. Closed here using the exact
    // same helper, not a new mechanism, since it's the natural counterpart
    // to the write-side check that already existed for POST.
    const target = await Marks.findOne({ id: req.params.id, schoolId }).select('classId subjectId streamId studentId').lean();
    if (!target) return E.notFound(res, 'Mark not found');
    // Saved before the class had streams: the student's stream now decides (v5.282.1).
    const targetStream = target.streamId || (await tenantModel('students', tenantContext(req))
      .findOne({ schoolId, id: target.studentId, classId: target.classId }).select('streamId').lean())?.streamId;
    const ho = await handover.splitByHandover(req, [{ classId: target.classId, subjectId: target.subjectId, studentId: target.studentId }]);
    if (ho.others.length) return _err(res, handover.othersMessage(ho.others), 403);
    if (!ho.mine.length && !(await canWriteSubject(req, target.classId, target.subjectId, targetStream))) {
      return _err(res, 'You are not assigned to teach this subject in this class.', 403);
    }

    const doc = await Marks.findOneAndDelete({ id: req.params.id, schoolId });
    if (!doc) return E.notFound(res, 'Mark not found');
    return _ok(res, { id: req.params.id, deleted: true });
  } catch (err) {
    console.error('[assessment/marks DELETE]', err);
    return E.serverError(res);
  }
});

/* ══════════════════════════════════════════════════════════════
   REPORT CARD  —  GET /api/assessment/report
   ══════════════════════════════════════════════════════════════ */

/**
 * GET /api/assessment/report
 * Compute each subject's current weighted score for a student or an entire
 * class, via academic-calc.js's aggregateAssessmentMarks/computeFinalScores
 * — the same single source of truth report-cards.js uses, so this endpoint
 * can never drift from what a published report card actually shows.
 *
 * Query params (one required):
 *   studentId     — single student report (classId resolved from the
 *                    student's own record when omitted)
 *   classId       — class-wide report (all students in class)
 *   academicYearId — filter to academic year
 *   termNumber     — 1|2|3 → scores computed from that term's marks only
 *                    omit  → marks from every term are averaged per type
 *
 * Response (per student):
 *   subjects: [{ subjectId, subject, avgPct, grade, examCount }]
 */
router.get('/report', authMiddleware, PLAN, MODGATE, rbac('grades', 'read'), scopeMiddleware, async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    let { studentId, classId, academicYearId, termNumber } = req.query;

    if (!studentId && !classId) {
      return _err(res, 'studentId or classId is required');
    }

    // aggregateAssessmentMarks requires classId; resolve it from the
    // student's own record when the route was called with studentId only.
    // streamId is resolved alongside it either way — needed for the scope
    // check below, since a teacher whose only assignment for this class is
    // scoped to ONE stream must not pull a report for a different stream's
    // student.
    let studentStreamId = null;
    if (!classId && studentId) {
      const studentDoc = await tenantModel('students', tenantContext(req))
        .findOne({ schoolId, id: studentId }).select('classId streamId').lean();
      classId = studentDoc?.classId || null;
      studentStreamId = studentDoc?.streamId || null;
    } else if (classId && studentId) {
      const studentDoc = await tenantModel('students', tenantContext(req))
        .findOne({ schoolId, id: studentId }).select('streamId').lean();
      studentStreamId = studentDoc?.streamId || null;
    }

    // Data scope — this route had no check at all before; any grades:read
    // holder could pull any class's/student's computed report.
    // v5.315.3 — the class teacher of this student's stream sees the whole
    // report (every subject), the same as on the report card.
    const homeroomStreamIds = (req.scope && studentId && studentStreamId)
      ? await ScopeEngine.resolveHomeroomStreamIds(req) : [];
    const isStudentsClassTeacher = homeroomStreamIds.includes(studentStreamId);
    if (classId && !isStudentsClassTeacher && !ScopeEngine.isClassInScope(req, 'assessment', classId, studentStreamId)) {
      return _err(res, 'This class is not in your assigned scope.', 403);
    }

    // Load config (weights, template) + default grade scale in parallel
    const [config, defaultScale, academicCfg] = await Promise.all([
      _getConfig(schoolId, academicYearId || null),
      tenantModel('grade_boundaries', tenantContext(req)).findOne({ schoolId, isDefault: true }).lean(),
      tenantModel('academic_config', tenantContext(req)).findOne({ schoolId }).lean(),
    ]);

    const customTypes = (await assessmentNames(tenantContext(req), schoolId)).types(
      (config.customTypes && config.customTypes.length > 0) ? config.customTypes : DEFAULT_CUSTOM_TYPES,
      { academicYearId, termNumber },
    );
    const assessmentWeights = customTypes.map(t => ({
      assessmentType: t.key,
      label:          t.label || t.key,
      weight:         t.weight ?? 0,
    }));
    // Prefer grade_boundaries default scale over legacy academic_config.gradingSchema
    const gradingSchema = defaultScale?.bands ?? mergeConfig(academicCfg).gradingSchema;

    let finalScores = {};
    if (classId) {
      const aggregated = await aggregateAssessmentMarks(
        schoolId, classId,
        termNumber ? Number(termNumber) : null,
        academicYearId || null,
        studentId || null,
      );
      if (Object.keys(aggregated).length > 0) {
        finalScores = computeFinalScores(aggregated, {}, assessmentWeights, gradingSchema);
      }
    }

    // Resolve subject display names for every subjectId referenced
    const allSubjectIds = new Set();
    for (const report of Object.values(finalScores)) {
      for (const sub of Object.keys(report.subjects || {})) allSubjectIds.add(sub);
    }
    const subjectDocs = allSubjectIds.size
      ? await tenantModel('subjects', tenantContext(req))
          .find({ schoolId, id: { $in: [...allSubjectIds] } }).select('id name').lean()
      : [];
    const subjectNameMap = Object.fromEntries(subjectDocs.map(s => [s.id, s.name]));

    const _flattenSubjects = (subjectsObj) => Object.entries(subjectsObj || {}).map(([subjectId, data]) => ({
      subjectId,
      subject:   subjectNameMap[subjectId] ?? subjectId,
      avgPct:    data.finalScore ?? null,
      grade:     data.grade ?? null,
      examCount: Object.keys(data.breakdown || {}).length,
    }));

    // Only the subjects this caller teaches (null = management, unrestricted).
    const taught = isStudentsClassTeacher ? null : await taughtSubjectIds(req, classId);
    const students = Object.values(finalScores).map(r => ({
      studentId: r.studentId,
      classId,
      subjects:  _flattenSubjects(r.subjects).filter(x => !taught || taught.has(x.subjectId)),
    }));

    // Attach config so frontend knows weights, types, and grade scale used
    const result = {
      config: {
        weights:        Object.fromEntries(assessmentWeights.map(w => [w.assessmentType, w.weight])),
        customTypes,
        instances:      config.instances || DEFAULT_INSTANCES,
        gradeScale:     defaultScale ? { id: defaultScale.id, name: defaultScale.name, bands: defaultScale.bands } : null,
      },
      students,
    };

    // If single student, unwrap for convenience
    if (studentId) {
      return _ok(res, {
        ...result,
        student: students.find(s => s.studentId === studentId) || { studentId, classId: classId || null, subjects: [] },
      });
    }

    return _ok(res, result);
  } catch (err) {
    console.error('[assessment/report GET]', err);
    return E.serverError(res);
  }
});

/* ══════════════════════════════════════════════════════════════
   ANALYTICS  —  GET /api/assessment/analytics
   (2026-09 — replaces the Reports page's Academic tab, which called
   GET /marks/summary with no classId and always got rejected — see
   CHANGELOG.md. That endpoint's shape — one class's per-student grid —
   was never the right one for this anyway; this is school-wide,
   subject-grouped, and role-scoped from the start.)

   Whole-school (or whole-class, if classId given) average-per-subject,
   with an optional comparison against the previous term or the same
   term last year. Source: assessment_marks (the Continuous Assessment
   module — CA/HW/MT/ET-style marks — NOT the separate formal Exams
   module's exam_results, a deliberate choice for this view).

   Visibility: a management-tier role (see scopeEngine.js) sees the
   whole school; anyone else sees only the classes they hold a
   teaching_assignments record for (`scope: 'assigned'` in the
   response — the client uses this to label the view correctly rather
   than implying "whole school" to someone who isn't seeing it).
   Passing a classId outside that scope is rejected the same way every
   other scoped module already handles it (ScopeEngine.applyToFilter).

   Query params:
     classId          — optional, narrows to one class (still subject
                         to scope above)
     subjectId         — optional, narrows to one subject
     academicYearId, termNumber — the "current" period; both default to
                         the live-resolved current period when omitted
     compareTo         — 'previousTerm' (default) | 'previousYear' | 'none'
   ══════════════════════════════════════════════════════════════ */

/* Given the school's academic_years (sorted by startDate) and a
   {year, termNumber} anchor, resolves the comparison period:
     'previousTerm' — termNumber-1 in the same year; the same year's
                       last term is used when the anchor is term 1... i.e.
                       falls back to the previous YEAR's last term.
     'previousYear' — the previous year's SAME termNumber (null if that
                       year doesn't have that many terms).
   Returns null when there is no earlier period to compare against
   (e.g. the school's very first recorded year/term). */
function _resolvePreviousPeriod(sortedYears, year, termNumber, mode) {
  if (!year || !termNumber || mode === 'none') return null;
  const yearIdx = sortedYears.findIndex(y => (y.id ?? String(y._id)) === (year.id ?? String(year._id)));

  if (mode === 'previousYear') {
    const prevYear = yearIdx > 0 ? sortedYears[yearIdx - 1] : null;
    if (!prevYear) return null;
    const terms = Array.isArray(prevYear.terms) ? prevYear.terms : [];
    if (termNumber > terms.length) return null; // that year didn't run this many terms
    return { year: prevYear, termNumber };
  }

  // 'previousTerm' (default)
  if (termNumber > 1) return { year, termNumber: termNumber - 1 };
  const prevYear = yearIdx > 0 ? sortedYears[yearIdx - 1] : null;
  if (!prevYear) return null;
  const terms = Array.isArray(prevYear.terms) ? prevYear.terms : [];
  if (terms.length === 0) return null;
  return { year: prevYear, termNumber: terms.length };
}

function _periodLabel(p) {
  if (!p) return null;
  const yearId = p.year.id ?? String(p.year._id);
  return { academicYearId: yearId, academicYearName: p.year.name ?? yearId, termNumber: p.termNumber };
}

/* One aggregation, faceted into per-subject rows and a school/class-wide
   overall — avoids a second round trip for the "overall" KPI row. */
// Score bands for the distribution histogram — a $bucket boundary is the
// band's lower bound, inclusive; 101 as the final boundary is what makes a
// perfect 100 fall into the 90–100 band rather than being dropped by
// $bucket's exclusive-upper-bound-of-last-explicit-boundary behavior.
const _DISTRIBUTION_BOUNDARIES = [0, 40, 50, 60, 70, 80, 90, 101];
const _DISTRIBUTION_LABELS     = ['0–39', '40–49', '50–59', '60–69', '70–79', '80–89', '90–100'];

// Concern-flagging thresholds (2026-11) — mirror, field for field, the
// methodology stated in Trinitas International School's own Mid-Term
// Examination Analysis report ("How the figures were worked out"): a
// fixed editorial convention from that report, not a school-configurable
// setting — deliberately independent of `passMark` (academic_config,
// defaults 40), which stays exactly what it was for `passRate` everywhere
// else in this file.
const CONCERN_SCORE_FLOOR            = 50; // "below 50" everywhere below
const SUBJECT_CONCERN_MEAN_FLOOR     = 60; // subject mean < 60 ⇒ concern
const SUBJECT_CONCERN_SHARE_PCT      = 30; // ≥30% of scores < 50 ⇒ concern
const LEARNER_PRIORITY_AVG_FLOOR     = 50; // overall average < 50 ⇒ Priority
const LEARNER_PRIORITY_SUBJECT_COUNT = 6;  // below 50 in ≥6 subjects ⇒ Priority
const LEARNER_WATCH_SUBJECT_COUNT_MIN = 4; // below 50 in 4-5 subjects ⇒ Watch
const LEARNER_WATCH_SUBJECT_COUNT_MAX = 5;

async function _aggregateAnalyticsPeriod(Marks, baseFilter, academicYearId, termNumber, passMark) {
  if (!academicYearId || !termNumber) {
    return { bySubject: [], byClass: [], byStream: [], byStudent: [], byClassSubject: [], byStudentSubject: [], distribution: [], overall: null };
  }
  // rawScore is null for a non-present mark state (ABS/MIS/EXM/INC — see
  // POST /marks: "non-present mark state carries no score, nulled server-
  // side"), a real and expected value, not a data error. Live-confirmed
  // this crashed the WHOLE analytics endpoint with a 500 the moment any
  // matched mark had one: $bucket's groupBy has no branch for null and no
  // default was specified, so the entire $facet aggregation threw rather
  // than just omitting that one mark from the histogram.
  const filter = { ...baseFilter, ..._yearFilterPart(academicYearId), termNumber, rawScore: { $ne: null } };
  const _byDimension = (field) => ([
    { $group: {
        _id: `$${field}`,
        avgPct:     { $avg: '$rawScore' },
        count:      { $sum: 1 },
        passCount:  { $sum: { $cond: [{ $gte: ['$rawScore', passMark] }, 1, 0] } },
        belowCount: { $sum: { $cond: [{ $lt: ['$rawScore', CONCERN_SCORE_FLOOR] }, 1, 0] } },
    }},
    { $project: {
        [field]:    '$_id', _id: 0,
        avgPct:     { $round: ['$avgPct', 1] },
        count:      1,
        passRate:   { $round: [{ $multiply: [{ $divide: ['$passCount', '$count'] }, 100] }, 1] },
        belowShare: { $round: [{ $multiply: [{ $divide: ['$belowCount', '$count'] }, 100] }, 1] },
    }},
  ]);
  // Compound-key grouping — needed only for concern flagging: Subject-of-
  // concern needs {classId,subjectId} (which classes flagged which
  // subjects); Learner-of-concern needs {studentId,subjectId} (how many of
  // a student's subjects are below 50). No passRate at this grain (nothing
  // reads it); same already-matched documents as every other facet below —
  // "free", same cost precedent as byStream/byStudent.
  const _byDimensionPair = (f1, f2) => ([
    { $group: {
        _id: { [f1]: `$${f1}`, [f2]: `$${f2}` },
        avgPct:     { $avg: '$rawScore' },
        count:      { $sum: 1 },
        belowCount: { $sum: { $cond: [{ $lt: ['$rawScore', CONCERN_SCORE_FLOOR] }, 1, 0] } },
    }},
    { $project: {
        [f1]: `$_id.${f1}`, [f2]: `$_id.${f2}`, _id: 0,
        avgPct:     { $round: ['$avgPct', 1] },
        count:      1,
        belowShare: { $round: [{ $multiply: [{ $divide: ['$belowCount', '$count'] }, 100] }, 1] },
    }},
  ]);
  const [result] = await Marks.aggregate([
    { $match: filter },
    { $facet: {
        bySubject: _byDimension('subjectId'),
        byClass:   _byDimension('classId'),
        // `streamId` is denormalized from the STUDENT's own field onto
        // every mark (see students.js) — null whenever that student's
        // class has no stream structure at all, regardless of subject.
        // Cheap to always compute here (same already-matched documents,
        // no extra query); the caller decides whether it's meaningful to
        // return (see _buildAnalyticsReport — only once a specific class
        // is selected, since bare stream names are ambiguous across
        // classes/grades otherwise).
        byStream:  _byDimension('streamId'),
        // Per-student — only meaningful once the caller has ALSO scoped
        // to one subject (a bare per-student average would blend
        // unrelated subjects together), which _buildAnalyticsReport
        // enforces by only reading this facet off a SEPARATE, subject-
        // scoped call, never off the main unscoped one.
        byStudent: _byDimension('studentId'),
        byClassSubject:   _byDimensionPair('classId', 'subjectId'),
        byStudentSubject: _byDimensionPair('studentId', 'subjectId'),
        distribution: [
          { $bucket: { groupBy: '$rawScore', boundaries: _DISTRIBUTION_BOUNDARIES, output: { count: { $sum: 1 } } } },
        ],
        overall: [
          { $group: {
              _id: null,
              avgPct:    { $avg: '$rawScore' },
              count:     { $sum: 1 },
              passCount: { $sum: { $cond: [{ $gte: ['$rawScore', passMark] }, 1, 0] } },
              minScore:  { $min: '$rawScore' },
              maxScore:  { $max: '$rawScore' },
              // $stdDevPop (not $percentile — version-dependent, MongoDB 7.0+,
              // unconfirmed here) — long-standard since MongoDB 3.2. Median
              // needs the raw scores regardless, so it's computed in JS below
              // from this same push rather than a second query.
              stdDev:    { $stdDevPop: '$rawScore' },
              scores:    { $push: '$rawScore' },
          }},
          { $project: {
              _id: 0, count: 1, minScore: 1, maxScore: 1, scores: 1,
              avgPct:    { $round: ['$avgPct', 1] },
              passRate:  { $round: [{ $multiply: [{ $divide: ['$passCount', '$count'] }, 100] }, 1] },
              stdDev:    { $round: ['$stdDev', 1] },
          }},
        ],
    }},
  ]);

  const overallRaw = result?.overall?.[0] ?? null;
  let overall = null;
  if (overallRaw) {
    const { scores = [], ...rest } = overallRaw;
    const sorted = [...scores].sort((a, b) => a - b);
    const mid    = sorted.length ? Math.floor((sorted.length - 1) / 2) : null;
    const median = sorted.length === 0 ? null
      : sorted.length % 2 === 1 ? sorted[mid]
      : Math.round(((sorted[mid] + sorted[mid + 1]) / 2) * 10) / 10;
    overall = { ...rest, median };
  }

  const distribution = (result?.distribution ?? [])
    .map(b => ({ band: _DISTRIBUTION_LABELS[_DISTRIBUTION_BOUNDARIES.indexOf(b._id)] ?? String(b._id), count: b.count }))
    .sort((a, b) => _DISTRIBUTION_LABELS.indexOf(a.band) - _DISTRIBUTION_LABELS.indexOf(b.band));

  return {
    bySubject: result?.bySubject ?? [], byClass: result?.byClass ?? [],
    byStream: result?.byStream ?? [], byStudent: result?.byStudent ?? [],
    byClassSubject: result?.byClassSubject ?? [], byStudentSubject: result?.byStudentSubject ?? [],
    distribution, overall,
  };
}

/* Shared builder — both the JSON (/analytics) and the PDF
   (/analytics/export.pdf) routes render from this exact same scoped
   aggregation, so the exported PDF can never show different numbers
   than the screen it was exported from. Throws an Error with
   `.status = 400` for the one caller-facing validation case (an
   academicYearId that doesn't match this school); every other route
   just lets that propagate to its own catch block. */
async function _buildAnalyticsReport(req) {
  const { schoolId } = req.jwtUser;
  const ctx = tenantContext(req);
  const { classId: qClassId, subjectId, streamId: qStreamId, studentSubjectId, academicYearId: qYearId, termNumber: qTermNumber } = req.query;
  const compareTo = ['previousTerm', 'previousYear', 'none'].includes(req.query.compareTo)
    ? req.query.compareTo : 'previousTerm';

  // Explicit, Settings-configurable override — a role/person who is
  // otherwise scoped to their own section/assigned classes (section_head,
  // a teacher, etc.) can be granted whole-school Assessment Analytics
  // without changing their base grades access anywhere else at all.
  // hasExplicitSubGrant (no coarse-grant fallback), same posture as
  // mark-submissions.js's review gate and timetable.js's Scheduling
  // Engine sub — ticking this ONE row in Settings is the only thing
  // that grants it. Already-unrestricted callers (admin/principal/etc,
  // per ScopeEngine's own assessment floor) get nothing new from this —
  // it only ever widens, never narrows.
  const naturallyUnrestricted = ScopeEngine.isUnrestricted(req, 'assessment');
  const grantedWholeSchool = !naturallyUnrestricted
    && await hasExplicitSubGrant(req, 'reports', 'academic_analytics_school_wide', 'read');
  const isWholeSchoolView = naturallyUnrestricted || grantedWholeSchool;

  const [years, academicCfg] = await Promise.all([
    tenantModel('academic_years', ctx).find({ schoolId }).sort({ startDate: 1 }).lean(),
    tenantModel('academic_config', ctx).findOne({ schoolId }).select('passMark').lean(),
  ]);
  const passMark = academicCfg?.passMark ?? 40;

  let currentYear, currentTermNumber;
  if (qYearId) {
    currentYear = years.find(y => (y.id ?? String(y._id)) === qYearId);
    if (!currentYear) {
      const err = new Error(`academicYearId "${qYearId}" does not match any academic year for this school`);
      err.status = 400;
      throw err;
    }
    currentTermNumber = qTermNumber ? Number(qTermNumber) : resolveCurrentPeriod(years).termNumber;
  } else {
    const current = resolveCurrentPeriod(years);
    currentYear = current.year;
    currentTermNumber = qTermNumber ? Number(qTermNumber) : current.termNumber;
  }

  // A brand-new school with no academic years configured yet — same
  // "don't error, just return an empty picture" treatment
  // resolveAcademicPeriod() gives every other caller of this pattern.
  if (!currentYear || !currentTermNumber) {
    return {
      scope: isWholeSchoolView ? 'whole_school' : 'assigned',
      currentPeriod: null, previousPeriod: null, passMark,
      overall: null, distribution: [], subjects: [], classes: [], streams: [], students: [], availableClasses: [],
      subjectsOfConcern: [], learnersOfConcern: [],
    };
  }

  const currentYearId = currentYear.id ?? String(currentYear._id);
  const previous = _resolvePreviousPeriod(years, currentYear, currentTermNumber, compareTo);

  /* Base filter — classId scoping happens BEFORE ScopeEngine.applyToFilter
     so an explicitly-requested classId outside the caller's scope is
     rejected (replaced with an impossible match), not silently widened. */
  const baseFilter = { schoolId, isPublished: true };
  if (qClassId) baseFilter.classId = qClassId;
  // Same reasoning/ordering as qClassId just above — applied before
  // ScopeEngine so an out-of-scope stream request is rejected outright,
  // never silently widened to "every stream."
  if (qStreamId) baseFilter.streamId = qStreamId;
  if (grantedWholeSchool) {
    // Explicit override — the class/section scope ScopeEngine would
    // otherwise apply (and restrictToTaught's further narrowing to only
    // subjects THIS caller personally teaches) are both skipped: that's
    // the entire point of this grant.
  } else {
    ScopeEngine.applyToFilter(req, 'assessment', baseFilter);
  }
  if (subjectId) baseFilter.subjectId = subjectId;
  // Analytics totals are built only from the subjects this caller teaches
  // — unless explicitly granted the whole-school view above.
  if (!grantedWholeSchool) await restrictToTaught(req, baseFilter);

  const Marks = tenantModel('assessment_marks', ctx);
  // Students who have left don't count in this year's figures; a past year keeps them.
  const previousYearId = previous ? (previous.year.id ?? String(previous.year._id)) : null;
  const here = (yearId) => notLeavers(ctx, schoolId, { academicYearId: yearId });
  const [hereNow, hereBefore] = await Promise.all([here(currentYearId), previous ? here(previousYearId) : {}]);
  const [currentAgg, previousAgg] = await Promise.all([
    _aggregateAnalyticsPeriod(Marks, { ...baseFilter, ...hereNow }, currentYearId, currentTermNumber, passMark),
    previous ? _aggregateAnalyticsPeriod(Marks, { ...baseFilter, ...hereBefore }, previousYearId, previous.termNumber, passMark) : Promise.resolve({ bySubject: [], byClass: [], byStream: [], byStudent: [], byClassSubject: [], byStudentSubject: [], distribution: [], overall: null }),
  ]);

  // Resolve subject display names for everything either period touched
  const allSubjectIds = new Set([...currentAgg.bySubject.map(r => r.subjectId), ...previousAgg.bySubject.map(r => r.subjectId)]);
  const subjectDocs = allSubjectIds.size
    ? await tenantModel('subjects', ctx).find({ schoolId, id: { $in: [...allSubjectIds] } }).select('id name').lean()
    : [];
  const subjectNameMap = Object.fromEntries(subjectDocs.map(s => [s.id, s.name]));
  const prevBySubject = Object.fromEntries(previousAgg.bySubject.map(r => [r.subjectId, r]));

  // Subject "of concern" — mirrors the source report's own Subject Ranking
  // Table "Status" column exactly: a subject (school-wide mean, blended
  // across every class that takes it) whose mean is below
  // SUBJECT_CONCERN_MEAN_FLOOR, or whose share of scores under
  // CONCERN_SCORE_FLOOR is at or above SUBJECT_CONCERN_SHARE_PCT, is
  // flagged. Deliberately NOT applied at the class or stream grain
  // (removed after review, 2026-11): blending every subject's scores
  // together before testing the SAME subject-shaped threshold produces a
  // meaningless signal — a class with one genuinely weak subject among
  // several strong ones could dodge the flag on the average alone, or a
  // class with several mediocre-but-fine subjects could trip it. The
  // source report never flags at the whole-class/whole-stream grain
  // either — only (subject) or (subject, class), which `subjectsOfConcern`
  // below covers correctly.
  const _isConcern = (cur) => cur.avgPct < SUBJECT_CONCERN_MEAN_FLOOR || (cur.belowShare ?? 0) >= SUBJECT_CONCERN_SHARE_PCT;

  const subjects = currentAgg.bySubject
    .map(cur => {
      const prev = prevBySubject[cur.subjectId] ?? null;
      return {
        subjectId: cur.subjectId,
        subject:   subjectNameMap[cur.subjectId] ?? cur.subjectId,
        current:   { avgPct: cur.avgPct, count: cur.count, passRate: cur.passRate },
        previous:  prev ? { avgPct: prev.avgPct, count: prev.count, passRate: prev.passRate } : null,
        delta:     prev ? Math.round((cur.avgPct - prev.avgPct) * 10) / 10 : null,
        belowShare: cur.belowShare ?? 0,
        concern:    _isConcern(cur),
      };
    })
    .sort((a, b) => a.current.avgPct - b.current.avgPct); // weakest subject first

  // Performance by class — same current-vs-previous shape as subjects.
  // Resolved independently of the filter-dropdown's classDocs below
  // (a different, picker-specific scope) so a class can never go
  // unnamed just because it fell outside that scope's own resolution.
  const allClassIds  = new Set([...currentAgg.byClass.map(r => r.classId), ...previousAgg.byClass.map(r => r.classId)]);
  // A class referenced on a mark may predate the UUID-`id` migration and
  // exist only as a Mongo _id (live-confirmed: 15 of 40 classes in one
  // real school have no `id` field at all, and their old marks store that
  // legacy _id string directly as classId) — matching on `id` alone
  // silently misses them, which is exactly what showed a raw ObjectId
  // string instead of a class name in Performance by Class. Match both
  // forms and index the result by both too.
  let classNameMap = {};
  if (allClassIds.size) {
    const mongoose = require('mongoose');
    const idList = [...allClassIds];
    const objectIdForms = idList.filter(v => mongoose.Types.ObjectId.isValid(v) && String(v).length === 24);
    const or = [{ id: { $in: idList } }];
    if (objectIdForms.length) or.push({ _id: { $in: objectIdForms } });
    const classNameDocs = await tenantModel('classes', ctx).find({ schoolId, $or: or }).select('id name').lean();
    for (const c of classNameDocs) {
      if (c.id) classNameMap[c.id] = c.name;
      classNameMap[String(c._id)] = c.name;
    }
  }
  const prevByClass  = Object.fromEntries(previousAgg.byClass.map(r => [r.classId, r]));

  const classes = currentAgg.byClass
    .map(cur => {
      const prev = prevByClass[cur.classId] ?? null;
      return {
        classId:   cur.classId,
        className: classNameMap[cur.classId] ?? cur.classId,
        current:   { avgPct: cur.avgPct, count: cur.count, passRate: cur.passRate },
        previous:  prev ? { avgPct: prev.avgPct, count: prev.count, passRate: prev.passRate } : null,
        delta:     prev ? Math.round((cur.avgPct - prev.avgPct) * 10) / 10 : null,
      };
    })
    .sort((a, b) => a.current.avgPct - b.current.avgPct); // weakest class first

  // Classes available to filter by — every class in the school for an
  // unrestricted (leadership) caller, or only the caller's assigned
  // classes otherwise. Names resolved so the client never needs a
  // second "my classes" call just to populate this dropdown.
  // resolveClassPickerScope() folds any stream-only assignment (a
  // compulsory subject taught per-stream — see teaching-assignments.js)
  // into its parent class before scoping `classes` itself, which — unlike
  // `assessment` above — has no streamId field of its own to match a
  // stream-scoped grant against (see scopeEngine.js's MODULE_SCOPE
  // comment on `classes`); without this, a teacher whose only assignments
  // were stream-scoped got an empty availableClasses list here despite
  // real, valid assignments — the same bug classes.js's own GET / had.
  // Uses a request-local scope, restored right after, since scopeMiddleware
  // caches req.scope per userId::schoolId for other routes to read as-is.
  // grantedWholeSchool skips the picker-scope resolution entirely and
  // just lists every class — same reasoning as the baseFilter above.
  let classDocs;
  if (grantedWholeSchool) {
    classDocs = await tenantModel('classes', ctx).find({ schoolId }).select('id name').lean();
  } else {
    const originalScope = req.scope;
    req.scope = await ScopeEngine.resolveClassPickerScope(req);
    const classesFilter = ScopeEngine.applyToFilter(req, 'classes', { schoolId });
    req.scope = originalScope;
    classDocs = await tenantModel('classes', ctx).find(classesFilter).select('id name').lean();
  }

  // Performance by stream — only meaningful once a specific class is
  // selected: a bare stream name like "A" or "Stream 1" is ambiguous
  // across different classes/grades, so this is a drill-down INTO one
  // class, not a flat cross-school list. Security note: `baseFilter`
  // was already correctly narrowed to this caller's own stream(s) (if
  // any) by ScopeEngine.applyToFilter above — `assessment` is
  // `streamAware` — so this facet inherits that scoping for free; it
  // does not need its own RBAC check.
  const NO_STREAM_KEY = '__no_stream__';
  let streams = [];
  if (qClassId) {
    const streamDocs = await tenantModel('streams', ctx).find({ schoolId, classId: qClassId }).select('id name').lean();
    const streamNameMap = Object.fromEntries(streamDocs.map(s => [s.id, s.name]));
    const prevByStream = Object.fromEntries(previousAgg.byStream.map(r => [r.streamId ?? NO_STREAM_KEY, r]));
    streams = currentAgg.byStream
      .map(cur => {
        const prev = prevByStream[cur.streamId ?? NO_STREAM_KEY] ?? null;
        return {
          streamId: cur.streamId ?? null,
          // `streamId` is null for every mark belonging to a student
          // whose class has NO stream structure at all (see students.js)
          // — a large, real bucket for most schools, not a rare gap, so
          // it gets an explicit label rather than showing blank.
          stream:   cur.streamId ? (streamNameMap[cur.streamId] || cur.streamId) : 'No Stream',
          current:  { avgPct: cur.avgPct, count: cur.count, passRate: cur.passRate },
          previous: prev ? { avgPct: prev.avgPct, count: prev.count, passRate: prev.passRate } : null,
          delta:    prev ? Math.round((cur.avgPct - prev.avgPct) * 10) / 10 : null,
        };
      })
      .sort((a, b) => a.current.avgPct - b.current.avgPct); // weakest stream first
  }

  // Performance by student — only meaningful once scoped to BOTH a
  // class and a single subject (a bare per-student average would blend
  // unrelated subjects). Deliberately a SEPARATE aggregation call
  // against {...baseFilter, subjectId: studentSubjectId} rather than
  // reusing the main currentAgg/previousAgg above — those must stay
  // subject-UNSCOPED so the Subjects table (and its own filter dropdown)
  // never collapses to one entry; see the client's own comment on why
  // plain `subjectId` is never sent server-side for that purpose.
  let students = [];
  if (qClassId && studentSubjectId) {
    const studentFilter = { ...baseFilter, subjectId: studentSubjectId };
    const [studentCurrentAgg, studentPreviousAgg] = await Promise.all([
      _aggregateAnalyticsPeriod(Marks, { ...studentFilter, ...hereNow }, currentYearId, currentTermNumber, passMark),
      previous
        ? _aggregateAnalyticsPeriod(Marks, { ...studentFilter, ...hereBefore }, previousYearId, previous.termNumber, passMark)
        : Promise.resolve({ byStudent: [] }),
    ]);
    const allStudentIds = new Set([...studentCurrentAgg.byStudent.map(r => r.studentId), ...studentPreviousAgg.byStudent.map(r => r.studentId)]);
    const studentDocs = allStudentIds.size
      ? await tenantModel('students', ctx).find({ schoolId, id: { $in: [...allStudentIds] } }).select('id firstName lastName admissionNumber').lean()
      : [];
    const studentInfoMap = Object.fromEntries(studentDocs.map(s => [s.id, s]));
    const prevByStudent = Object.fromEntries(studentPreviousAgg.byStudent.map(r => [r.studentId, r]));
    students = studentCurrentAgg.byStudent
      .map(cur => {
        const info = studentInfoMap[cur.studentId];
        const prev = prevByStudent[cur.studentId] ?? null;
        return {
          studentId:   cur.studentId,
          studentName: info ? `${info.firstName} ${info.lastName}`.trim() : cur.studentId,
          admissionNo: info?.admissionNumber || '',
          current:     { avgPct: cur.avgPct, count: cur.count, passRate: cur.passRate },
          previous:    prev ? { avgPct: prev.avgPct, count: prev.count, passRate: prev.passRate } : null,
          delta:       prev ? Math.round((cur.avgPct - prev.avgPct) * 10) / 10 : null,
        };
      })
      .sort((a, b) => a.current.avgPct - b.current.avgPct); // weakest student first
  }

  // Subjects of concern — school-wide rollup, current period only (a
  // point-in-time flag list, like the source report, not a trend).
  // Flags at the {classId,subjectId} grain (byClassSubject), then groups
  // flagged rows by subjectId. Reuses subjectNameMap/classNameMap built
  // above — byClassSubject's id sets are subsets of bySubject's/byClass's
  // (same $match, finer grouping), so no new name-lookup query is needed.
  // Ranked by classesFlaggedCount desc, then worstBelowShare desc — a
  // deterministic, explainable ordering, not a reproduction of the source
  // report's own hand-curated P1-P5 priority labels (which weren't a
  // clean function of classes-flagged alone, confirmed by inspecting the
  // report itself — English/Music both flagged 6 classes but ranked P1/P3).
  const flaggedClassSubjects = (currentAgg.byClassSubject ?? [])
    .filter(_isConcern);
  const bySubjectConcern = new Map();
  for (const row of flaggedClassSubjects) {
    if (!bySubjectConcern.has(row.subjectId)) bySubjectConcern.set(row.subjectId, []);
    bySubjectConcern.get(row.subjectId).push({
      classId: row.classId,
      className: classNameMap[row.classId] ?? row.classId,
      avgPct: row.avgPct,
      belowShare: row.belowShare ?? 0,
    });
  }
  const subjectsOfConcern = [...bySubjectConcern.entries()]
    .map(([subjectId, classesFlagged]) => {
      classesFlagged.sort((a, b) => a.avgPct - b.avgPct); // weakest class first
      return {
        subjectId,
        subject: subjectNameMap[subjectId] ?? subjectId,
        classesFlaggedCount: classesFlagged.length,
        classesFlagged,
        worstBelowShare: Math.max(...classesFlagged.map(c => c.belowShare)),
      };
    })
    .sort((a, b) => b.classesFlaggedCount - a.classesFlaggedCount || b.worstBelowShare - a.worstBelowShare);

  // Learners of concern — same methodology as the source report:
  //   Priority: overall average < 50, OR below 50 in ≥6 subjects.
  //   Watch:    below 50 in 4-5 subjects, OR below 50 in BOTH English
  //             and Mathematics specifically.
  // "English"/"Mathematics" have no dedicated field anywhere in this
  // codebase (subjects.js's SubjectSchema has no isCore/category —
  // confirmed) — resolved here by a first-match name/code pattern against
  // this period's own `subjects` list; the "both core subjects" Watch path
  // simply never fires (no false positive, no crash) when a school's
  // subjects aren't named that way, since the belowCount-based paths above
  // it are unaffected by this.
  const englishSubject = subjects.find(s => /\benglish\b/i.test(s.subject));
  const mathSubject     = subjects.find(s => /\bmath(s|ematics)?\b/i.test(s.subject));
  const coreSubjectIds  = englishSubject && mathSubject ? [englishSubject.subjectId, mathSubject.subjectId] : [];

  const studentSubjectRows = currentAgg.byStudentSubject ?? [];
  const byStudentConcern = new Map();
  for (const row of studentSubjectRows) {
    if (!byStudentConcern.has(row.studentId)) byStudentConcern.set(row.studentId, []);
    byStudentConcern.get(row.studentId).push(row);
  }
  const concernStudentIds = [...byStudentConcern.keys()];
  const concernStudentDocs = concernStudentIds.length
    ? await tenantModel('students', ctx).find({ schoolId, id: { $in: concernStudentIds } }).select('id firstName lastName admissionNumber classId').lean()
    : [];
  const concernStudentInfoMap = Object.fromEntries(concernStudentDocs.map(s => [s.id, s]));

  const learnersOfConcern = concernStudentIds
    .map(studentId => {
      const rows = byStudentConcern.get(studentId);
      const subjectsBelow = rows.filter(r => r.avgPct < CONCERN_SCORE_FLOOR);
      const overallAvg = Math.round((rows.reduce((s, r) => s + r.avgPct, 0) / rows.length) * 10) / 10;
      const belowCount = subjectsBelow.length;
      const hasBothCoreBelow = coreSubjectIds.length === 2
        && coreSubjectIds.every(id => subjectsBelow.some(r => r.subjectId === id));

      let level = null;
      if (overallAvg < LEARNER_PRIORITY_AVG_FLOOR || belowCount >= LEARNER_PRIORITY_SUBJECT_COUNT) {
        level = 'priority';
      } else if (
        (belowCount >= LEARNER_WATCH_SUBJECT_COUNT_MIN && belowCount <= LEARNER_WATCH_SUBJECT_COUNT_MAX)
        || hasBothCoreBelow
      ) {
        level = 'watch';
      }
      if (!level) return null;

      const info = concernStudentInfoMap[studentId];
      return {
        studentId,
        studentName: info ? `${info.firstName} ${info.lastName}`.trim() : studentId,
        admissionNo: info?.admissionNumber || '',
        classId:     info?.classId ?? null,
        className:   info?.classId ? (classNameMap[info.classId] ?? info.classId) : '',
        level,
        overallAvg,
        subjectCount: rows.length,
        belowCount,
        subjectsBelow: subjectsBelow.map(r => subjectNameMap[r.subjectId] ?? r.subjectId).sort(),
      };
    })
    .filter(Boolean)
    .sort((a, b) => {
      if (a.level !== b.level) return a.level === 'priority' ? -1 : 1; // Priority first
      return a.overallAvg - b.overallAvg; // weakest average first within each tier
    });

  return {
    scope:            isWholeSchoolView ? 'whole_school' : 'assigned',
    currentPeriod:    _periodLabel({ year: currentYear, termNumber: currentTermNumber }),
    previousPeriod:   _periodLabel(previous),
    passMark,
    overall:          currentAgg.overall,
    distribution:     currentAgg.distribution,
    subjects,
    classes,
    streams,
    students,
    availableClasses: classDocs.map(c => ({ id: c.id ?? String(c._id), name: c.name })),
    subjectsOfConcern,
    learnersOfConcern,
  };
}

router.get('/analytics', authMiddleware, PLAN, MODGATE, rbac('grades', 'read'), scopeMiddleware, async (req, res) => {
  try {
    return _ok(res, await _buildAnalyticsReport(req));
  } catch (err) {
    if (err.status === 400) return E.badRequest(res, err.message);
    console.error('[assessment/analytics GET]', err);
    return E.serverError(res);
  }
});

/* ══════════════════════════════════════════════════════════════
   ANALYTICS PDF EXPORT  —  GET /api/assessment/analytics/export.pdf
   Same data the Assessment Analytics screen shows (via the shared
   _buildAnalyticsReport above), plus the per-class subject-enrollment
   coverage from class-subjects.js's /enrollment-analytics, rendered
   as one printable report — so leadership can hand this to a board
   meeting or a parent without screenshotting the dashboard.
   ══════════════════════════════════════════════════════════════ */

/* Draws a simple header+rows table starting at (x, y), wrapping to a
   new page (with the header re-drawn) whenever a row would overflow
   the bottom margin. Returns the y position just after the table. */
function _drawAnalyticsTable(doc, { x, y, width, margin, columns, rows, emptyText }) {
  const HEAD_H = 18;
  const ROW_H  = 15;

  function drawHeader(headY) {
    doc.rect(x, headY, width, HEAD_H).fillColor('#1e293b').fill();
    doc.font('Helvetica-Bold').fontSize(7.5).fillColor('#ffffff');
    let cx = x;
    columns.forEach(c => {
      doc.text(c.label, cx + 4, headY + 5, { width: c.w - 8, align: c.align || 'left', lineBreak: false });
      cx += c.w;
    });
  }

  if (y + HEAD_H > doc.page.height - margin) { doc.addPage(); y = margin; }
  drawHeader(y);
  y += HEAD_H;

  if (!rows.length) {
    doc.font('Helvetica').fontSize(8).fillColor('#94a3b8')
      .text(emptyText || 'No data for this period.', x + 4, y + 4, { width: width - 8 });
    return doc.y + 8;
  }

  doc.font('Helvetica').fontSize(8);
  rows.forEach((row, i) => {
    if (y + ROW_H > doc.page.height - margin) {
      doc.addPage();
      y = margin;
      drawHeader(y);
      y += HEAD_H;
      doc.font('Helvetica').fontSize(8);
    }
    doc.rect(x, y, width, ROW_H).fillColor(i % 2 === 0 ? '#f8fafc' : '#ffffff').fill();
    let cx = x;
    columns.forEach(c => {
      doc.fillColor(c.color ? c.color(row) : '#1e293b')
        .text(String(c.value(row) ?? '—'), cx + 4, y + 4, { width: c.w - 8, align: c.align || 'left', lineBreak: false });
      cx += c.w;
    });
    y += ROW_H;
  });
  return y + 8;
}

// Same 8-hue categorical palette and hash as the client's
// AssessmentAnalyticsPage.jsx subjectColor() — kept in lock-step so a
// subject's bar is the same color on screen and in the exported PDF,
// per direct request ("colors consistent per subject everywhere").
const _SUBJECT_PALETTE = ['#2a78d6', '#eb6834', '#1baf7a', '#eda100', '#e87ba4', '#008300', '#6250d6', '#e34948'];
function _subjectColor(key) {
  if (!key) return _SUBJECT_PALETTE[0];
  let hash = 0;
  for (let i = 0; i < key.length; i++) hash = (hash * 31 + key.charCodeAt(i)) >>> 0;
  return _SUBJECT_PALETTE[hash % _SUBJECT_PALETTE.length];
}

function _truncatePdfLabel(s, max) {
  if (!s) return '';
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/* Draws a bar chart (gridlines + bars + labels) starting at (x, y).
   Labels rotate -40° once there are enough bars that horizontal labels
   would collide — same threshold the client's chart uses. Returns the y
   position just after the chart (including room for rotated labels). */
function _drawPdfBarChart(doc, { x, y, width, data, maxValue = 100, colorFor, margin }) {
  if (!data.length) return y;
  const CHART_H  = 110;
  const LABEL_H  = data.length > 8 ? 55 : 16;
  const AXIS_LBL_W = 20;
  const plotX = x + AXIS_LBL_W;
  const plotW = width - AXIS_LBL_W;
  const top = y;
  const plotBottom = top + CHART_H;

  if (plotBottom + LABEL_H > doc.page.height - margin) { doc.addPage(); y = margin; }
  const chartTop = y;
  const bottom = chartTop + CHART_H;

  // Gridlines + y-axis labels at 0/25/50/75/100(%).
  doc.font('Helvetica').fontSize(6).fillColor('#94a3b8');
  [0, 25, 50, 75, 100].forEach(pct => {
    const gy = bottom - (pct / 100) * CHART_H;
    doc.moveTo(plotX, gy).lineTo(plotX + plotW, gy).strokeColor('#e2e8f0').lineWidth(0.4).stroke();
    doc.text(String(pct), x, gy - 3, { width: AXIS_LBL_W - 4, align: 'right', lineBreak: false });
  });

  const GAP = 3;
  const barW = Math.max(3, (plotW - GAP * (data.length - 1)) / data.length);
  const rotate = data.length > 8;

  data.forEach((d, i) => {
    const bx = plotX + i * (barW + GAP);
    const val = Math.max(0, Math.min(maxValue, d.value ?? 0));
    const barH = (val / maxValue) * CHART_H;
    doc.rect(bx, bottom - barH, barW, barH).fillColor(colorFor ? colorFor(d) : '#3b82f6').fill();

    doc.font('Helvetica').fontSize(5.5).fillColor('#64748b');
    const label = _truncatePdfLabel(d.label, rotate ? 16 : 8);
    if (rotate) {
      doc.save();
      doc.translate(bx + barW / 2, bottom + 3);
      doc.rotate(-40);
      doc.text(label, 0, 0, { lineBreak: false });
      doc.restore();
    } else {
      doc.text(label, bx - GAP, bottom + 3, { width: barW + GAP * 2, align: 'center', lineBreak: false });
    }
  });

  return bottom + LABEL_H;
}

router.get('/analytics/export.pdf', authMiddleware, PLAN, MODGATE, rbac('grades', 'read'), scopeMiddleware, async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const [report, school] = await Promise.all([
      _buildAnalyticsReport(req),
      _model('schools').findOne({ id: schoolId }).lean(),
    ]);
    // Same per-class subject-enrollment coverage the caller would see from
    // class-subjects.js's own route — req.scope was already resolved for
    // THIS caller by the scopeMiddleware above, so this reuses it rather
    // than re-deriving a second time.
    const enrollment = await _buildEnrollmentAnalytics(req);

    const schoolName = sanitisePdfStr(school?.name ?? 'School');
    const generatedAt = new Date().toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' });

    const doc     = new PDFDocument({ margin: 40, size: 'A4' });
    const buffers = [];
    doc.on('data', chunk => buffers.push(chunk));
    doc.on('end', () => {
      const pdf = Buffer.concat(buffers);
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', 'attachment; filename="assessment-analytics.pdf"');
      res.setHeader('Content-Length', pdf.length);
      res.send(pdf);
    });

    const margin   = 40;
    const pageW    = doc.page.width;
    const contentW = pageW - margin * 2;
    let y = margin;

    // ── Header ──────────────────────────────────────────────────
    doc.font('Helvetica-Bold').fontSize(15).fillColor('#000').text(schoolName, margin, y, { width: contentW, align: 'center' });
    y = doc.y + 2;
    doc.font('Helvetica-Bold').fontSize(12).fillColor('#1e293b').text('Assessment Analytics Report', margin, y, { width: contentW, align: 'center' });
    y = doc.y + 2;
    const periodLine = report.currentPeriod
      ? `${sanitisePdfStr(report.currentPeriod.academicYearName)} · Term ${report.currentPeriod.termNumber}`
        + (report.previousPeriod ? `  —  vs ${sanitisePdfStr(report.previousPeriod.academicYearName)} · Term ${report.previousPeriod.termNumber}` : '')
      : 'No academic year configured';
    doc.font('Helvetica').fontSize(9).fillColor('#475569').text(periodLine, margin, y, { width: contentW, align: 'center' });
    y = doc.y + 1;
    doc.font('Helvetica').fontSize(8).fillColor('#94a3b8')
      .text(`${report.scope === 'whole_school' ? 'Whole school' : 'Assigned classes only'}  ·  Generated ${generatedAt}`, margin, y, { width: contentW, align: 'center' });
    y = doc.y + 10;
    doc.moveTo(margin, y).lineTo(pageW - margin, y).strokeColor('#e2e8f0').lineWidth(0.5).stroke();
    y += 14;

    if (!report.currentPeriod) {
      doc.font('Helvetica').fontSize(10).fillColor('#64748b')
        .text('No academic year is configured yet for this school.', margin, y, { width: contentW, align: 'center' });
      doc.end();
      return;
    }

    // ── KPI summary ─────────────────────────────────────────────
    const o = report.overall ?? {};
    const kpis = [
      ['Marks Entered', (o.count ?? 0).toLocaleString()],
      ['Overall Avg Score', o.avgPct != null ? `${o.avgPct}%` : '—'],
      ['Avg Pass Rate', o.passRate != null ? `${o.passRate}%` : '—'],
      ['Median Score', o.median != null ? `${o.median}%` : '—'],
      ['Lowest Score', o.minScore != null ? `${o.minScore}%` : '—'],
      ['Highest Score', o.maxScore != null ? `${o.maxScore}%` : '—'],
      ['Std. Deviation', o.stdDev != null ? String(o.stdDev) : '—'],
      ['Subjects Tracked', String(report.subjects.length)],
    ];
    doc.font('Helvetica-Bold').fontSize(10).fillColor('#1e293b').text('Summary', margin, y);
    y = doc.y + 4;
    const kpiColW = contentW / 2;
    kpis.forEach(([label, value], i) => {
      const col = i % 2, row = Math.floor(i / 2);
      const kx = margin + col * kpiColW;
      const ky = y + row * 14;
      doc.font('Helvetica').fontSize(8.5).fillColor('#64748b').text(`${label}:`, kx, ky, { continued: false, width: kpiColW * 0.6, lineBreak: false });
      doc.font('Helvetica-Bold').fontSize(8.5).fillColor('#1e293b').text(value, kx + kpiColW * 0.6, ky, { width: kpiColW * 0.4 - 4, align: 'right', lineBreak: false });
    });
    y += Math.ceil(kpis.length / 2) * 14 + 12;

    // ── Score Distribution ──────────────────────────────────────
    if (report.distribution.length) {
      doc.font('Helvetica-Bold').fontSize(10).fillColor('#1e293b').text('Score Distribution', margin, y);
      y = doc.y + 6;
      y = _drawPdfBarChart(doc, {
        x: margin, y, width: contentW, margin,
        data: report.distribution.map(b => ({ label: b.band, value: b.count })),
        maxValue: Math.max(1, ...report.distribution.map(b => b.count)),
        colorFor: () => '#3b82f6',
      });
      y += 10;
    }

    // ── Average Score % by Subject / by Class ──────────────────
    // Same subjectColor() hash as the on-screen chart and every
    // subject-keyed bar on this page — identical palette, identical
    // hash, so a subject's bar is the same color here and on screen.
    if (report.subjects.length) {
      doc.font('Helvetica-Bold').fontSize(10).fillColor('#1e293b').text('Average Score % by Subject', margin, y);
      y = doc.y + 6;
      const sorted = [...report.subjects].sort((a, b) => a.current.avgPct - b.current.avgPct);
      y = _drawPdfBarChart(doc, {
        x: margin, y, width: contentW, margin,
        data: sorted.map(s => ({ label: s.subject, value: s.current.avgPct, subjectId: s.subjectId })),
        colorFor: d => _subjectColor(d.subjectId),
      });
      y += 10;
    }

    if (report.classes.length) {
      doc.font('Helvetica-Bold').fontSize(10).fillColor('#1e293b').text('Average Score % by Class', margin, y);
      y = doc.y + 6;
      const sorted = [...report.classes].sort((a, b) => a.current.avgPct - b.current.avgPct);
      y = _drawPdfBarChart(doc, {
        x: margin, y, width: contentW, margin,
        data: sorted.map(c => ({ label: c.className, value: c.current.avgPct })),
        colorFor: () => '#3b82f6',
      });
      y += 10;
    }

    // ── Subject Performance Breakdown ──────────────────────────
    const pctColor = (v) => (v == null ? '#94a3b8' : v >= 80 ? '#059669' : v >= 50 ? '#b45309' : '#dc2626');
    doc.font('Helvetica-Bold').fontSize(10).fillColor('#1e293b').text('Subject Performance Breakdown', margin, y);
    y = doc.y + 4;
    y = _drawAnalyticsTable(doc, {
      x: margin, y, width: contentW, margin,
      columns: [
        { label: 'SUBJECT', w: contentW * 0.32, value: r => sanitisePdfStr(r.subject) },
        { label: 'ENTRIES', w: contentW * 0.15, value: r => r.current.count, align: 'right' },
        { label: 'AVG %',   w: contentW * 0.17, value: r => `${r.current.avgPct}%`, align: 'right', color: r => pctColor(r.current.avgPct) },
        { label: 'CHANGE',  w: contentW * 0.17, value: r => r.delta == null ? '—' : `${r.delta > 0 ? '+' : ''}${r.delta}%`, align: 'right' },
        { label: 'PASS RATE', w: contentW * 0.19, value: r => `${r.current.passRate}%`, align: 'right' },
      ],
      rows: report.subjects,
      emptyText: 'No assessment marks recorded yet for this period.',
    });
    y += 10;

    // ── Performance by Class ───────────────────────────────────
    doc.font('Helvetica-Bold').fontSize(10).fillColor('#1e293b').text('Performance by Class', margin, y);
    y = doc.y + 4;
    y = _drawAnalyticsTable(doc, {
      x: margin, y, width: contentW, margin,
      columns: [
        { label: 'CLASS',   w: contentW * 0.32, value: r => sanitisePdfStr(r.className) },
        { label: 'ENTRIES', w: contentW * 0.15, value: r => r.current.count, align: 'right' },
        { label: 'AVG %',   w: contentW * 0.17, value: r => `${r.current.avgPct}%`, align: 'right', color: r => pctColor(r.current.avgPct) },
        { label: 'CHANGE',  w: contentW * 0.17, value: r => r.delta == null ? '—' : `${r.delta > 0 ? '+' : ''}${r.delta}%`, align: 'right' },
        { label: 'PASS RATE', w: contentW * 0.19, value: r => `${r.current.passRate}%`, align: 'right' },
      ],
      rows: report.classes,
      emptyText: 'No assessment marks recorded yet for this period.',
    });
    y += 10;

    // ── Subjects of Concern ─────────────────────────────────────
    // Same gating as the on-screen section: nothing shown when the list
    // is empty, never a different number than the screen.
    if (report.subjectsOfConcern.length) {
      doc.font('Helvetica-Bold').fontSize(10).fillColor('#1e293b').text('Subjects of Concern', margin, y);
      y = doc.y + 2;
      doc.font('Helvetica').fontSize(7.5).fillColor('#94a3b8')
        .text(`A subject is flagged in a class when its mean is below ${SUBJECT_CONCERN_MEAN_FLOOR}%, or ${SUBJECT_CONCERN_SHARE_PCT}% or more of its scores are below ${CONCERN_SCORE_FLOOR}%.`, margin, y, { width: contentW });
      y = doc.y + 6;
      y = _drawAnalyticsTable(doc, {
        x: margin, y, width: contentW, margin,
        columns: [
          { label: 'SUBJECT',         w: contentW * 0.28, value: r => sanitisePdfStr(r.subject) },
          { label: 'CLASSES FLAGGED', w: contentW * 0.18, value: r => r.classesFlaggedCount, align: 'right' },
          { label: 'WORST CLASS',     w: contentW * 0.22, value: r => sanitisePdfStr(r.classesFlagged[0]?.className ?? '—') },
          { label: 'WORST AVG %',     w: contentW * 0.16, value: r => `${r.classesFlagged[0]?.avgPct ?? '—'}%`, align: 'right', color: r => pctColor(r.classesFlagged[0]?.avgPct) },
          { label: 'BELOW 50%',       w: contentW * 0.16, value: r => `${r.worstBelowShare}%`, align: 'right', color: () => '#dc2626' },
        ],
        rows: report.subjectsOfConcern,
        emptyText: 'No subjects flagged this period.',
      });
      y += 10;
    }

    // ── Average Score % by Stream / Performance by Stream ──────
    // Only present when the report was requested for a specific class
    // (see _buildAnalyticsReport — bare stream names are ambiguous
    // across classes/grades otherwise) — same gating as the on-screen
    // section, so this never shows different numbers than the screen.
    if (report.streams.length) {
      doc.font('Helvetica-Bold').fontSize(10).fillColor('#1e293b').text('Average Score % by Stream', margin, y);
      y = doc.y + 6;
      const sortedStreams = [...report.streams].sort((a, b) => a.current.avgPct - b.current.avgPct);
      y = _drawPdfBarChart(doc, {
        x: margin, y, width: contentW, margin,
        data: sortedStreams.map(s => ({ label: s.stream, value: s.current.avgPct })),
        colorFor: () => '#3b82f6',
      });
      y += 10;

      doc.font('Helvetica-Bold').fontSize(10).fillColor('#1e293b').text('Performance by Stream', margin, y);
      y = doc.y + 2;
      doc.font('Helvetica').fontSize(7.5).fillColor('#94a3b8')
        .text('"No Stream" covers every student whose class has no stream structure at all, not a particular subject.', margin, y, { width: contentW });
      y = doc.y + 6;
      y = _drawAnalyticsTable(doc, {
        x: margin, y, width: contentW, margin,
        columns: [
          { label: 'STREAM',   w: contentW * 0.32, value: r => sanitisePdfStr(r.stream) },
          { label: 'ENTRIES',  w: contentW * 0.15, value: r => r.current.count, align: 'right' },
          { label: 'AVG %',    w: contentW * 0.17, value: r => `${r.current.avgPct}%`, align: 'right', color: r => pctColor(r.current.avgPct) },
          { label: 'CHANGE',   w: contentW * 0.17, value: r => r.delta == null ? '—' : `${r.delta > 0 ? '+' : ''}${r.delta}%`, align: 'right' },
          { label: 'PASS RATE', w: contentW * 0.19, value: r => `${r.current.passRate}%`, align: 'right' },
        ],
        rows: report.streams,
        emptyText: 'No assessment marks recorded yet for this period.',
      });
      y += 10;
    }

    // ── Learners of Concern ─────────────────────────────────────
    if (report.learnersOfConcern.length) {
      doc.font('Helvetica-Bold').fontSize(10).fillColor('#1e293b').text('Learners of Concern', margin, y);
      y = doc.y + 2;
      doc.font('Helvetica').fontSize(7.5).fillColor('#94a3b8')
        .text(`Priority: overall average below ${LEARNER_PRIORITY_AVG_FLOOR}%, or below 50 in ${LEARNER_PRIORITY_SUBJECT_COUNT} or more subjects. Watch: below 50 in ${LEARNER_WATCH_SUBJECT_COUNT_MIN}-${LEARNER_WATCH_SUBJECT_COUNT_MAX} subjects, or below 50 in both core subjects.`, margin, y, { width: contentW });
      y = doc.y + 6;
      y = _drawAnalyticsTable(doc, {
        x: margin, y, width: contentW, margin,
        columns: [
          { label: 'LEARNER',  w: contentW * 0.22, value: r => sanitisePdfStr(r.studentName) },
          { label: 'CLASS',    w: contentW * 0.16, value: r => sanitisePdfStr(r.className) },
          { label: 'LEVEL',    w: contentW * 0.12, value: r => r.level === 'priority' ? 'Priority' : 'Watch', color: r => (r.level === 'priority' ? '#dc2626' : '#b45309') },
          { label: 'AVG %',    w: contentW * 0.12, value: r => `${r.overallAvg}%`, align: 'right', color: r => pctColor(r.overallAvg) },
          { label: 'BELOW 50', w: contentW * 0.12, value: r => r.belowCount, align: 'right' },
          { label: 'SUBJECTS', w: contentW * 0.26, value: r => sanitisePdfStr(_truncatePdfLabel(r.subjectsBelow.join(', '), 40)) },
        ],
        rows: report.learnersOfConcern,
        emptyText: 'No learners flagged this period.',
      });
      y += 10;
    }

    // ── Subject Enrollment Coverage by Class ───────────────────
    const enrollmentRows = (enrollment.classes ?? []).flatMap(c =>
      c.subjects.map(s => ({ ...s, className: c.className, unenrolledStudents: c.unenrolledStudents }))
    );
    doc.font('Helvetica-Bold').fontSize(10).fillColor('#1e293b').text('Subject Enrollment Coverage by Class', margin, y);
    y = doc.y + 2;
    doc.font('Helvetica').fontSize(7.5).fillColor('#94a3b8')
      .text('A compulsory subject includes every student in the class; an elective counts the students enrolled in it.', margin, y, { width: contentW });
    y = doc.y + 6;
    y = _drawAnalyticsTable(doc, {
      x: margin, y, width: contentW, margin,
      columns: [
        { label: 'CLASS',    w: contentW * 0.22, value: r => sanitisePdfStr(r.className) },
        { label: 'SUBJECT',  w: contentW * 0.38, value: r => sanitisePdfStr(r.subject) },
        { label: 'TYPE',     w: contentW * 0.14, value: r => r.isCompulsory ? 'Compulsory' : 'Elective' },
        { label: 'ENROLLED', w: contentW * 0.14, value: r => `${r.enrolled}/${r.rosterSize}`, align: 'right' },
        { label: 'COVERAGE', w: contentW * 0.12, value: r => r.enrollmentPct != null ? `${r.enrollmentPct}%` : '—', align: 'right' },
      ],
      rows: enrollmentRows,
      emptyText: 'No curriculum/enrollment data available.',
    });

    const unenrolledTotal = (enrollment.classes ?? []).reduce((s, c) => s + c.unenrolledStudents, 0);
    if (unenrolledTotal > 0) {
      y += 6;
      if (y > doc.page.height - margin - 14) { doc.addPage(); y = margin; }
      doc.font('Helvetica-Bold').fontSize(8.5).fillColor('#dc2626')
        .text(`${unenrolledTotal} active student${unenrolledTotal !== 1 ? 's take' : ' takes'} no subjects across the classes above.`, margin, y, { width: contentW });
    }

    doc.end();
  } catch (err) {
    if (err.status === 400) return E.badRequest(res, err.message);
    console.error('[assessment/analytics/export.pdf GET]', err);
    return E.serverError(res);
  }
});

/* ══════════════════════════════════════════════════════════════
   REMINDERS  —  GET /api/assessment/reminders
   ══════════════════════════════════════════════════════════════ */

/**
 * GET /api/assessment/reminders
 * Returns upcoming and overdue assessments for the calling teacher
 * (or all assessments if admin).
 *
 * An assessment is:
 *   - "upcoming"  if dateFrom is within the next 7 days (not yet open)
 *   - "open"      if today is between dateFrom and dateTo
 *   - "overdue"   if dateTo has passed and marks are incomplete
 *   - "completed" if dateTo has passed and marks are entered
 *
 * Query params:
 *   academicYearId
 *   classId        — scope to specific class
 *   subjectId      — scope to specific subject
 *   days           — days ahead to look for upcoming (default: 7)
 */
router.get('/reminders', authMiddleware, PLAN, MODGATE, rbac('grades', 'read', 'reminders'), async (req, res) => {
  try {
    const { schoolId, userId, role } = req.jwtUser;
    const { academicYearId, classId, subjectId } = req.query;
    const daysAhead = Number(req.query.days) || 7;

    // Opt-in pagination. Existing callers send no page/limit and still get
    // the complete flat array; clients that do send them get the same array
    // plus standard pagination metadata.
    const paged = Object.prototype.hasOwnProperty.call(req.query, 'page')
      || Object.prototype.hasOwnProperty.call(req.query, 'limit');
    const { page, limit, skip } = paged ? parsePagination(req.query) : { page: 1, limit: 0, skip: 0 };

    // UTC, not local midnight: a +03:00 school would otherwise read "yesterday"
    // and flip today's deadline to overdue a day early.
    const todayStr   = new Date().toISOString().slice(0, 10);
    const futureStr  = new Date(Date.now() + daysAhead * 86400000).toISOString().slice(0, 10);

    // 'deputy_principal' is the canonical role key (repairPermissions.js);
    // 'deputy' is kept for schools that created it as a custom role.
    const OVERSIGHT = new Set(['admin', 'superadmin', 'principal', 'deputy_principal', 'deputy']);
    const overseeing = OVERSIGHT.has(role);

    const Assignments = tenantModel('teaching_assignments', tenantContext(req));
    const Students    = tenantModel('students', tenantContext(req));
    const Marks       = tenantModel('assessment_marks', tenantContext(req));
    const Classes     = tenantModel('classes', tenantContext(req));
    const Subjects    = tenantModel('subjects', tenantContext(req));

    /* A schedule entry is school-wide (type + instance + term, no class), so
       "missing" only means anything against the classes this teacher actually
       teaches. Oversight roles keep the school-wide date view.

       A teacher can hold several assignments for one class+subject (one per
       stream), so collapse to the pairs the marks grid actually writes:
       classId + subjectId. A homeroom-only row has no subject and cannot
       carry a mark; it is not a reminder target. */
    let targets = null;
    if (!overseeing) {
      const own = await Assignments.find({ schoolId, teacherId: { $in: await teacherIdForms(userId, schoolId) } }).lean();
      const seen = new Set();
      targets = own.filter((a) => {
        if (!a.classId || !a.subjectId) return false;
        if (classId && a.classId !== classId) return false;
        if (subjectId && a.subjectId !== subjectId) return false;
        const key = `${a.classId}::${a.subjectId}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
      if (!targets.length) return _ok(res, [], paged ? paginate(page, limit, 0) : null);
    }

    const targetClassIds = [...new Set([
      ...(targets ? targets.map((t) => t.classId) : []),
      ...(classId ? [classId] : []),
    ].filter(Boolean))];
    const targetSubjectIds = [...new Set([
      ...(targets ? targets.map((t) => t.subjectId) : []),
      ...(subjectId ? [subjectId] : []),
    ].filter(Boolean))];

    // Counts used to be fetched with one countDocuments() per schedule x
    // target pair (50 schedules x 20 targets = 1000 sequential DB round
    // trips — easily >10s while still returning 200). Fetch every count we
    // need in two aggregations and join in memory instead.
    const markMatchParts = [{ schoolId }, _yearFilterPart(academicYearId)]
      .filter((part) => part && Object.keys(part).length);
    if (targets) {
      markMatchParts.push({ $or: targets.map((t) => ({ classId: t.classId, subjectId: t.subjectId })) });
    }
    if (classId)   markMatchParts.push({ classId });
    if (subjectId) markMatchParts.push({ subjectId });
    const markMatch = markMatchParts.length === 1 ? markMatchParts[0] : { $and: markMatchParts };

    const rosterCache = new Map();
    const rosterOf = async (id) => {
      if (!rosterCache.has(id)) {
        rosterCache.set(id, await Students.countDocuments({ schoolId, classId: id, status: 'active' }));
      }
      return rosterCache.get(id);
    };

    const [markRows, classDocs, subjectDocs] = await Promise.all([
      Marks.aggregate([
        { $match: markMatch },
        { $group: {
            _id: {
              termNumber:     '$termNumber',
              assessmentType: '$assessmentType',
              instance:       '$instance',
              academicYearId: { $ifNull: ['$academicYearId', null] },
              classId:        { $ifNull: ['$classId', null] },
              subjectId:      { $ifNull: ['$subjectId', null] },
            },
            count: { $sum: 1 },
        } },
      ]),
      targetClassIds.length
        ? Classes.find({ schoolId, id: { $in: targetClassIds } }).select('id name').lean().catch(() => [])
        : [],
      targetSubjectIds.length
        ? Subjects.find({ schoolId, id: { $in: targetSubjectIds } }).select('id name').lean().catch(() => [])
        : [],
    ]);

    const baseKey = (termNumber, assessmentType, instance, academicYearId) =>
      JSON.stringify([termNumber ?? null, assessmentType ?? null, instance ?? null, academicYearId ?? null]);
    const groupsByBase = new Map();
    for (const row of markRows) {
      const key = baseKey(row._id.termNumber, row._id.assessmentType, row._id.instance, row._id.academicYearId);
      if (!groupsByBase.has(key)) groupsByBase.set(key, []);
      groupsByBase.get(key).push(row);
    }
    const enteredFor = (base, classFilter, subjectFilter) => {
      const groups = groupsByBase.get(baseKey(base.termNumber, base.assessmentType, base.instance, base.academicYearId)) || [];
      let total = 0;
      for (const group of groups) {
        if (classFilter && (group._id.classId ?? null) !== classFilter) continue;
        if (subjectFilter && (group._id.subjectId ?? null) !== subjectFilter) continue;
        total += group.count;
      }
      return total;
    };

    // Names for the rows, so the app can show "Form 1A · Mathematics" and
    // navigate to the right class/subject without a second round trip.
    const classNameById  = Object.fromEntries(classDocs.map((c) => [c.id, c.name]));
    const subjectNameById = Object.fromEntries(subjectDocs.map((s) => [s.id, s.name]));

    const schedules = (await assessmentNames(tenantContext(req), schoolId)).rows(await tenantModel('assessment_schedule', tenantContext(req))
      .find({ schoolId, ..._yearFilterPart(academicYearId) }).lean());

    const reminders = [];
    for (const sched of schedules) {
      const base = {
        schoolId,
        termNumber:     sched.termNumber,
        assessmentType: sched.assessmentType,
        instance:       sched.instance,
        academicYearId: sched.academicYearId || null,
      };

      const statusFor = (missing) => {
        const past = sched.dateTo < todayStr;
        if (past) return targets && missing === 0 ? 'completed' : 'overdue';
        if (sched.dateFrom <= todayStr) return 'open';
        if (sched.dateFrom <= futureStr) return 'upcoming';
        return null;
      };

      if (targets) {
        for (const t of targets) {
          const expected = await rosterOf(t.classId);
          const entered  = enteredFor(base, t.classId, t.subjectId);
          const missing  = Math.max(0, expected - entered);
          const status   = statusFor(missing);
          if (!status) continue;

          reminders.push({
            scheduleId:     sched.id,
            termNumber:     sched.termNumber,
            assessmentType: sched.assessmentType,
            typeCode:       sched.typeCode,
            instance:       sched.instance,
            label:          sched.label,
            dateFrom:       sched.dateFrom,
            dateTo:         sched.dateTo,
            status,
            marksEntered:   entered,
            missingCount:   missing,
            expectedCount:  expected,
            academicYearId: sched.academicYearId,
            // The app needs these to open the class's marks sheet directly.
            classId:        t.classId,
            className:      classNameById[t.classId] ?? null,
            subjectId:      t.subjectId,
            subject:        subjectNameById[t.subjectId] ?? null,
          });
        }
        continue;
      }

      // Oversight (admin/principal): one school-wide row per schedule.
      // With no class/subject filter, sum every group under this base —
      // the old countDocuments(filter) did the same.
      const entered = enteredFor(base, classId || null, subjectId || null);
      const status  = statusFor(null);
      if (!status) continue;

      reminders.push({
        scheduleId:     sched.id,
        termNumber:     sched.termNumber,
        assessmentType: sched.assessmentType,
        typeCode:       sched.typeCode,
        instance:       sched.instance,
        label:          sched.label,
        dateFrom:       sched.dateFrom,
        dateTo:         sched.dateTo,
        status,
        marksEntered:   entered,
        missingCount:   null,
        expectedCount:  null,
        academicYearId: sched.academicYearId,
        classId:        classId || null,
        className:      classId ? (classNameById[classId] ?? null) : null,
        subjectId:      subjectId || null,
        subject:        subjectId ? (subjectNameById[subjectId] ?? null) : null,
      });
    }

    // Overdue first, then open, then upcoming, then what is already done.
    // Within a bucket: earliest deadline, then class name so the several
    // class rows for one schedule read in a stable order.
    const ORDER = { overdue: 0, open: 1, upcoming: 2, completed: 3 };
    reminders.sort((a, b) =>
      (ORDER[a.status] - ORDER[b.status])
      || (a.dateFrom === b.dateFrom ? 0 : a.dateFrom > b.dateFrom ? 1 : -1)
      || String(a.className ?? '').localeCompare(String(b.className ?? '')));

    if (paged) {
      return _ok(res, reminders.slice(skip, skip + limit), paginate(page, limit, reminders.length));
    }
    return _ok(res, reminders);
  } catch (err) {
    console.error('[assessment/reminders GET]', err);
    return E.serverError(res);
  }
});

/* ══════════════════════════════════════════════════════════════
   SEND REMINDERS  —  POST /api/assessment/reminders/notify
   Trigger email + in-app notifications for overdue/open assessments.
   Typically called by a cron job but can also be triggered manually by admin.
   ══════════════════════════════════════════════════════════════ */

router.post('/reminders/notify', authMiddleware, PLAN, MODGATE, rbac('grades', 'update', 'reminders'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const { academicYearId } = req.body;

    const today     = new Date().toISOString().slice(0, 10);
    const upcoming  = new Date();
    upcoming.setDate(upcoming.getDate() + 3);
    const upcomingStr = upcoming.toISOString().slice(0, 10);

    // Schedules that are open, overdue, or opening within 3 days
    const schedules = (await assessmentNames(tenantContext(req), schoolId)).rows(await tenantModel('assessment_schedule', tenantContext(req)).find({
      schoolId,
      ..._yearFilterPart(academicYearId),
      dateFrom: { $lte: upcomingStr },
    }).lean());

    if (!schedules.length) return _ok(res, { sent: 0, message: 'No assessments in reminder window' });

    // Load school info for email branding
    const school = await _model('schools').findOne({ id: schoolId }).lean();

    // Load all teachers for this school
    const teachers = await tenantModel('users', tenantContext(req)).find({ schoolId, role: 'teacher' }).limit(200).lean();

    let notified = 0;
    /* One quota probe per request, however many teachers/schedules there are. */
    let quotaBlockedProbe = null;
    for (const sched of schedules) {
      const status =
        sched.dateTo < today    ? 'overdue'  :
        sched.dateFrom <= today ? 'open'     : 'upcoming';

      const statusMsg = {
        upcoming: `📅 Upcoming: ${sched.label} opens on ${sched.dateFrom}`,
        open:     `✏️  Open now: ${sched.label} — marks due by ${sched.dateTo}`,
        overdue:  `⚠️  Overdue: ${sched.label} closed on ${sched.dateTo} — please enter marks immediately`,
      }[status];

      // Create in-app notifications
      for (const teacher of teachers) {
        await tenantModel('notifications', tenantContext(req)).create({
          id:        uuidv4(),
          schoolId,
          userId:    teacher.id,
          type:      'assessment_reminder',
          title:     `Assessment Reminder — ${sched.label}`,
          body:      statusMsg,
          status,
          scheduleId: sched.id,
          read:       false,
          createdAt:  new Date().toISOString(),
        }).catch(() => {}); // non-fatal

        // Send email if teacher has email
        if (teacher.email && email.sendAssessmentReminder) {
          const sent = await email.sendAssessmentReminder({
            name:        teacher.name,
            email:       teacher.email,
            assessment:  sched.label,
            termNumber:  sched.termNumber,
            dateFrom:    sched.dateFrom,
            dateTo:      sched.dateTo,
            status,
            schoolName:  school?.name || schoolId,
            schoolEmail: school?.systemEmail || '',
            schoolId,
          }).catch(e => { console.error('[assessment/reminders/notify] email failed:', e.message); return false; });

          /* Quota fallback: if the platform-sender allowance is out the
             email is refused by design — push the reminder on the app
             instead (the in-app notification above already exists for
             the teacher to land on). */
          if (sent === false) {
            if (!quotaBlockedProbe) {
              const { _platformQuotaBlocked } = require('../utils/notify-dispatch');
              quotaBlockedProbe = _platformQuotaBlocked(schoolId);
            }
            if (await quotaBlockedProbe) {
              const push = require('../utils/push');
              await push.sendToUsers({
                schoolId, userIds: [teacher.id],
                title: `Assessment Reminder — ${sched.label}`, body: statusMsg,
                data: { type: 'notification', eventKey: 'assessment_reminder', quotaFallback: 'true' },
              }).catch(() => {});
            }
          }
        }
        notified++;
      }
    }

    return _ok(res, { sent: notified, assessments: schedules.length });
  } catch (err) {
    console.error('[assessment/reminders/notify POST]', err);
    return E.serverError(res);
  }
});

/* ── Class mark-entry summary ───────────────────────────────── */

/**
 * GET /api/assessment/marks/summary
 * Returns for each student in a class: which assessments have marks entered.
 * Useful for showing the teacher a completion grid.
 *
 * Query: classId (required), subjectId, termNumber, academicYearId
 */
router.get('/marks/summary', authMiddleware, PLAN, MODGATE, rbac('grades', 'read'), scopeMiddleware, async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const { classId, subjectId, termNumber, academicYearId, streamId } = req.query;

    if (!classId) return _err(res, 'classId is required');

    // Data scope — this route had no check at all before; any grades:read
    // holder could pull the completion grid for any class in the school.
    // streamId is optional (this route predates any client passing one —
    // confirmed unused today, client.js's marksSummary() has no caller) but
    // accepted so a stream-only-scoped teacher can narrow to their own
    // stream instead of being denied outright, same as GET /report's
    // studentStreamId handling just above.
    if (!ScopeEngine.isClassInScope(req, 'assessment', classId, streamId)) {
      return _err(res, 'This class is not in your assigned scope.', 403);
    }

    const filter = { schoolId, classId, ..._yearFilterPart(academicYearId) };
    if (subjectId)      filter.subjectId      = subjectId;
    if (termNumber)     filter.termNumber     = Number(termNumber);
    if (streamId)       filter.streamId       = streamId;

    // classId is required (enforced above) — bounded to one class, safe ceiling
    await restrictToTaught(req, filter);
    const marks = await tenantModel('assessment_marks', tenantContext(req)).find(filter).limit(5000).lean();

    // Group by studentId → assessmentType+instance → rawScore
    const grid = {};
    for (const m of marks) {
      grid[m.studentId] = grid[m.studentId] || {};
      const key = `${m.assessmentType}${m.instance}`;
      grid[m.studentId][key] = m.rawScore;
    }

    return _ok(res, grid);
  } catch (err) {
    console.error('[assessment/marks/summary GET]', err);
    return E.serverError(res);
  }
});

module.exports = router;
module.exports.getConfig          = _getConfig;
module.exports.DEFAULT_CUSTOM_TYPES = DEFAULT_CUSTOM_TYPES;
