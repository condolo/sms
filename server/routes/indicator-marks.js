/* ============================================================
   Msingi — /api/indicator-marks
   Competency-band indicator scores (Kindergarten / early-childhood),
   parallel to assessment.js's /marks for ordinary numeric CA/HW/MT/ET
   marks — a different shape (many indicators per subject, not one
   number), so not forced into assessment_marks.

   Scope/RBAC mirrors assessment.js's /marks exactly: canWriteSubject/
   isElective (subject-teacher scoping, unconditional), year-archival
   guard, isLocked. Submit-for-review was wired here on 2026-10-13 and
   REMOVED the same day as part of a deliberate workflow redesign — a
   teacher has full autonomy over indicator marks until the report card
   is actually published; isLocked is now set automatically AT PUBLISH
   time (report-cards.js's /kg/publish), reusing the KG_INDICATORS_TYPE
   sentinel on the mark_submissions doc it creates directly in 'locked'
   state, so the pre-existing unlock-request/approve/24h-auto-relock
   machinery (mark-submissions.js) still works for a rare post-publish
   correction — see that file's own header. Deliberately NOT wired to
   assessment_schedule locking — that is a separate, unrelated concern
   (the exam office's whole-window lock) nobody has asked for here.

   There is no "classType: kindergarten" field anywhere in this
   codebase, by design — see rc-template-scale.js's header comment.
   This route (and every other KG-aware route) treats "does this class
   use indicator entry?" as answered SOLELY by resolveRcTemplate's
   explicit-classIds-or-section-default resolution, confirmed by a
   full-codebase audit (2026-10-13). POST /bulk now RE-VERIFIES the
   submitted templateId against resolveRcTemplate(schoolId, classId)
   rather than trusting any templateId that merely exists somewhere in
   the school — closes a real gap the audit found: a client could
   previously submit marks against a template belonging to a different
   class in the same school.

   Indicator TEXT moved OUT of the template (2026-10-19, direct
   request): "whoever is setting the template is like an admin, he
   doesn't know all the indicators per subject, and these indicators
   vary depending on what content was set, so they can't be static."
   The template (rc_templates) still decides WHICH subjects use
   indicator-based entry and the performance bands/scoring structure —
   that's genuinely school-wide, admin-owned config, same as
   assessment_config's weights/types for the numeric Markbook. But the
   indicators THEMSELVES are now owned by the subject teacher, scoped
   per {classId, subjectId, termNumber[, academicYearId]} in the new
   indicator_definitions collection below (GET/POST/PUT/DELETE
   /definitions) — managed directly from the Markbook, not Settings,
   and free to differ term to term as the actual content taught
   changes. POST /bulk's score-vs-maxScore validation now reads this
   collection instead of template.subjects[].indicators. */
'use strict';

const express  = require('express');
const { z }    = require('zod');
const { v4: uuidv4 } = require('uuid');

const { authMiddleware } = require('../middleware/auth');
const { moduleGate }     = require('../middleware/module-gate');
const { rbac, hasExplicitSubGrant } = require('../middleware/rbac');
const { teacherIdForms } = require('../utils/teacher-id-forms');
const AuditService       = require('../services/audit');
const { planGate }       = require('../middleware/plan');
const { tenantModel, tenantContext } = require('../utils/tenant-model');
const { ok, E, fail }     = require('../utils/response');
const { canWriteSubject, unassignedPairs, isManagement } = require('../utils/subject-scope');
const { classSubjectRow, isElective, isInCurriculum, electiveMarkProblem, pairsNotInCurriculum, canTeachElective } = require('../utils/elective-scope');
const handover = require('../utils/session-handover');
const { isYearArchived } = require('../utils/archival');
const ScopeEngine         = require('../utils/scopeEngine');
const { includeUnstamped } = require('../utils/unstamped-records');
const { restrictToTaught } = require('../utils/teaching-scope');
const { scopeMiddleware } = require('../middleware/scopeMiddleware');
const { resolveRcTemplate, effectiveBandsForSubjectId, isBandOnlySubject } = require('../utils/rc-template-scale');

const { movedAway } = require('../utils/stream-class-move');

const router  = express.Router();
const PLAN    = planGate('grades');
const MODGATE = moduleGate('grades');

/* Mirrors academic-calc.js's _yearFilterPart exactly — a requested
   academicYearId must also match a record stored with no year at all,
   same backward-compat posture used everywhere else marks are read. */
function _yearFilterPart(academicYearId) {
  return academicYearId
    ? { $or: [{ academicYearId }, { academicYearId: null }, { academicYearId: { $exists: false } }] }
    : {};
}

const IndicatorMarkSchema = z.object({
  studentId:      z.string().min(1),
  classId:        z.string().min(1),
  subjectId:      z.string().min(1),
  templateId:     z.string().min(1),
  indicatorId:    z.string().min(1),
  bandId:         z.string().nullish(),
  // Required for ordinary numeric entry; a band-only subject sends no
  // score at all (the teacher only picks a band) — the server resolves
  // it from the picked band's own points below, never trusting a
  // client-supplied number for one of these marks even if it sent one.
  score:          z.number().min(0).optional(),
  termNumber:     z.number().int().min(1).max(3),
  academicYearId: z.string().nullish(),
  isPublished:    z.boolean().default(true),
  // `cycle` (2026-11) — optional, one of the school's configured
  // assessment-type keys (e.g. 'MT'/'ET'). Omitted = the original,
  // single-set-of-marks-per-term behavior, unchanged. An explicit cycle
  // keeps that cycle's marks (and the class-wide lock/publish operations
  // that touch them) completely independent of any other cycle's — see
  // report-cards.js's PublishSchema comment for the full mechanism this
  // reuses.
  cycle:          z.string().max(50).trim().optional(),
});

const BulkIndicatorMarkSchema = z.object({
  marks: z.array(IndicatorMarkSchema).min(1).max(500),
});

/**
 * GET /api/indicator-marks
 * List indicator marks. Query: studentId, classId, subjectId, templateId, termNumber, academicYearId.
 */
router.get('/', authMiddleware, PLAN, MODGATE, rbac('grades', 'read'), scopeMiddleware, async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const filter = { schoolId };
    if (req.query.studentId)  filter.studentId  = req.query.studentId;
    if (req.query.classId)    filter.classId    = req.query.classId;
    if (req.query.subjectId)  filter.subjectId  = req.query.subjectId;
    if (req.query.templateId) filter.templateId = req.query.templateId;
    if (req.query.termNumber) filter.termNumber = Number(req.query.termNumber);
    // Default (no ?cycle=) matches only the legacy/default cycle — see
    // IndicatorMarkSchema's own comment on `cycle`.
    filter.cycle = req.query.cycle ? String(req.query.cycle) : null;
    Object.assign(filter, _yearFilterPart(req.query.academicYearId));

    // Same data-scope posture as assessment.js's GET /marks — a plain
    // grades:read holder is narrowed to their own class/stream scope and
    // the subjects they actually teach, not every mark in the school.
    ScopeEngine.applyToFilter(req, 'assessment', filter);
    await includeUnstamped(req, filter);   // marks saved before the class had streams
    await restrictToTaught(req, filter);

    const docs = await tenantModel('indicator_marks', tenantContext(req)).find(filter)
      .sort({ subjectId: 1, indicatorId: 1 }).limit(5000).lean();
    return ok(res, docs);
  } catch (err) {
    console.error('[indicator-marks GET]', err);
    return E.serverError(res);
  }
});

/**
 * POST /api/indicator-marks/bulk
 * Upsert many indicator marks at once — the Markbook's per-student save
 * (one subject's full set of indicators for one student in a single
 * request). Natural key: studentId+subjectId+indicatorId+termNumber
 * (+academicYearId, _yearFilterPart-tolerant like everywhere else).
 */
router.post('/bulk', authMiddleware, PLAN, MODGATE, rbac('grades', 'create', 'enter_marks'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const parsed = BulkIndicatorMarkSchema.safeParse(req.body);
    if (!parsed.success) {
      return E.validation(res, parsed.error.issues.map(i => ({ field: i.path.join('.'), message: i.message })));
    }
    const { marks } = parsed.data;

    // Guard: reject writes to archived academic years — same check every
    // other mark-writing route in this codebase uses.
    const yearIds = [...new Set(marks.map(d => d.academicYearId).filter(Boolean))];
    for (const yId of yearIds) {
      if (await isYearArchived(schoolId, yId)) {
        return E.badRequest(res, 'This academic year is locked — marks cannot be added or modified.');
      }
    }

    const gone = await movedAway(tenantContext(req), marks);
    if (gone) return E.conflict(res, gone);

    // Guard: subject-teacher scoping (RC6) — unconditional, same as
    // assessment.js's /marks/bulk. Resolve each student's stream first
    // (a teacher scoped to one stream of a class must not write marks
    // for a different stream's student).
    const studentIds = [...new Set(marks.map(d => d.studentId))];
    const studentDocs = await tenantModel('students', tenantContext(req))
      .find({ schoolId, id: { $in: studentIds } }).select('id streamId').lean();
    const streamByStudent = Object.fromEntries(studentDocs.map(s => [s.id, s.streamId ?? null]));

    const distinctPairs = [...new Map(
      marks.map(d => {
        const streamId = streamByStudent[d.studentId] ?? null;
        return [`${d.classId}::${d.subjectId}::${streamId}`, { classId: d.classId, subjectId: d.subjectId, streamId }];
      })
    ).values()];
    // Guard: curriculum integrity — same as assessment.js's /marks/bulk
    // (same bug class, reported directly against the ordinary Markbook):
    // every {classId, subjectId} pair must actually be in that class's
    // curriculum, for every role including management.
    const uncurriculumPairs = await pairsNotInCurriculum(req, [...new Map(
      distinctPairs.map(p => [`${p.classId}::${p.subjectId}`, { classId: p.classId, subjectId: p.subjectId }])
    ).values()]);
    if (uncurriculumPairs.length > 0) {
      return E.badRequest(res, `Not part of this class's curriculum — add in Curriculum first: ${uncurriculumPairs.map(p => p.subjectId).join(', ')}`);
    }

    const electiveKeys = new Set();
    for (const p of distinctPairs) {
      if (await isElective(req, p.classId, p.subjectId)) electiveKeys.add(`${p.classId}::${p.subjectId}`);
    }
    // Part-time handover (v5.340.0, utils/session-handover.js) — same rule as /assessment/marks/bulk.
    const ho = await handover.splitByHandover(req, marks);
    if (ho.others.length) return E.forbidden(res, handover.othersMessage(ho.others));
    const checkedPairs = distinctPairs.filter(p => ho.rest.some(m => m.classId === p.classId && m.subjectId === p.subjectId && (streamByStudent[m.studentId] ?? null) === p.streamId));
    const electiveProblem = await electiveMarkProblem(req, ho.rest);
    if (electiveProblem) return E.forbidden(res, electiveProblem);
    const denied = await unassignedPairs(req, checkedPairs.filter(p => !electiveKeys.has(`${p.classId}::${p.subjectId}`)));
    if (denied.length > 0) {
      return E.forbidden(res, `You are not assigned to teach: ${denied.map(p => p.subjectId).join(', ')}`);
    }

    // Guard: the submitted templateId must be the template actually
    // ASSIGNED to this mark's class — resolved the exact same way the
    // Markbook's own "does this class use indicator entry?" check does
    // (rc-template-scale.js's resolveRcTemplate: explicit classIds, else
    // the class's section default). Previously this route only checked
    // that templateId existed SOMEWHERE in the school, not that it
    // belonged to the class being written for — subject-teacher scoping
    // above still gates WHO can write, but not which template a class's
    // marks get attributed to; a client could otherwise submit marks
    // against a template belonging to a different class in the same
    // school. Resolved once per distinct classId in the batch.
    const classIds = [...new Set(marks.map(d => d.classId))];
    const resolvedByClass = {};
    for (const classId of classIds) {
      resolvedByClass[classId] = await resolveRcTemplate(schoolId, classId);
    }

    // Validate every score against its OWN indicator's maxScore — not a
    // universal 10, confirmed per the schema's own header comment.
    // Indicator identity/maxScore now comes from indicator_definitions
    // (teacher-managed, per class+subject+term), not the template —
    // see this file's header, 2026-10-19.
    const defKeys = [...new Set(marks.map(d => `${d.classId}::${d.subjectId}::${d.termNumber}::${d.academicYearId || ''}::${d.cycle || ''}`))];
    const maxScoreByIndicator = {};
    for (const key of defKeys) {
      const [classId, subjectId, termNumber, academicYearId, cycle] = key.split('::');
      const defs = await tenantModel('indicator_definitions', tenantContext(req)).find({
        schoolId, classId, subjectId, termNumber: Number(termNumber), cycle: cycle || null, ..._yearFilterPart(academicYearId || null),
      }).select('id maxScore').lean();
      for (const def of defs) maxScoreByIndicator[`${key}::${def.id}`] = def.maxScore ?? 10;
    }
    for (const d of marks) {
      const template = resolvedByClass[d.classId];
      if (!template || template.id !== d.templateId) {
        return E.badRequest(res, `Template "${d.templateId}" is not the assigned Kindergarten template for class "${d.classId}".`);
      }
      const key = `${d.classId}::${d.subjectId}::${d.termNumber}::${d.academicYearId || ''}::${d.cycle || ''}`;
      const maxScore = maxScoreByIndicator[`${key}::${d.indicatorId}`];
      if (maxScore === undefined) {
        return E.badRequest(res, `Unknown indicator "${d.indicatorId}" — add it in the Markbook first.`);
      }
      // Band-only subject: no number is ever typed or trusted from the
      // client — resolve the mark's score server-side from the band's
      // own points, the moment the mark is saved, so every existing
      // reader downstream (kg-report.js, the PDF/portal renderers) keeps
      // reading a plain `score` number without needing to know where it
      // came from. The legacy per-indicator maxScore check below simply
      // doesn't apply here (the ceiling is the band set's own max, a
      // subject-wide constant kg-report.js already accounts for).
      if (isBandOnlySubject(template, d.subjectId)) {
        if (!d.bandId) return E.badRequest(res, 'A band must be selected for this indicator.');
        const bands = effectiveBandsForSubjectId(template, d.subjectId);
        const band = bands.find(b => b.id === d.bandId);
        if (!band) return E.badRequest(res, `Band "${d.bandId}" does not belong to this subject's performance bands.`);
        d.score = band.defaultScore;
        continue;
      }
      if (d.score == null) {
        return E.badRequest(res, 'score is required for this indicator.');
      }
      if (d.score > maxScore) {
        return E.badRequest(res, `Score ${d.score} exceeds this indicator's maximum of ${maxScore}.`);
      }
    }

    // Guard: reject if any target mark is locked (post-approval lock) —
    // same mechanism assessment.js's /marks/bulk uses. Submit-for-review
    // no longer blocks editing (2026-10-13 workflow redesign) — isLocked
    // is now set automatically AT PUBLISH time (report-cards.js's
    // /kg/publish), not by a review step; this is the only pre-publish
    // gate that still applies.
    const lockedSample = await tenantModel('indicator_marks', tenantContext(req)).findOne({
      schoolId,
      isLocked: true,
      $or: marks.map(d => ({
        studentId:      d.studentId,
        subjectId:      d.subjectId,
        indicatorId:    d.indicatorId,
        termNumber:     d.termNumber,
        academicYearId: d.academicYearId || null,
        cycle:          d.cycle || null,
      })),
    }).lean();
    if (lockedSample) {
      return E.forbidden(res, 'This mark is locked — the report card for this term has been published. Ask an administrator to unlock it for a correction.');
    }

    const now = new Date().toISOString();
    const Marks = tenantModel('indicator_marks', tenantContext(req));
    const results = [];
    for (const d of marks) {
      const filter = {
        schoolId, studentId: d.studentId, subjectId: d.subjectId, indicatorId: d.indicatorId,
        termNumber: d.termNumber, cycle: d.cycle || null, ..._yearFilterPart(d.academicYearId || null),
      };
      const existing = await Marks.findOne(filter).lean();
      const streamId = streamByStudent[d.studentId] ?? null;
      if (existing) {
        await Marks.updateOne({ _id: existing._id }, {
          $set: {
            score: d.score, bandId: d.bandId ?? null, classId: d.classId, templateId: d.templateId,
            streamId, academicYearId: d.academicYearId || null, isPublished: d.isPublished,
            updatedAt: now, updatedBy: userId,
          },
        });
        results.push({ id: existing.id, action: 'updated' });
      } else {
        const doc = {
          id: uuidv4(), schoolId, studentId: d.studentId, classId: d.classId, streamId,
          subjectId: d.subjectId, templateId: d.templateId, indicatorId: d.indicatorId,
          bandId: d.bandId ?? null, score: d.score, termNumber: d.termNumber, cycle: d.cycle || null,
          academicYearId: d.academicYearId || null, isPublished: d.isPublished,
          createdAt: now, updatedAt: now, createdBy: userId, updatedBy: userId,
        };
        await Marks.create(doc);
        results.push({ id: doc.id, action: 'created' });
      }
    }

    return ok(res, { saved: results.length, results });
  } catch (err) {
    console.error('[indicator-marks POST/bulk]', err);
    return E.serverError(res);
  }
});

/* ══════════════════════════════════════════════════════════════
   INDICATOR DEFINITIONS — /api/indicator-marks/definitions
   Teacher-managed, per {classId, subjectId, termNumber[, academicYearId]}
   — see this file's header, 2026-10-19. The template still gates WHICH
   subjects use indicator entry and the performance bands; this is the
   indicator TEXT itself.
   ══════════════════════════════════════════════════════════════ */

const IndicatorDefinitionSchema = z.object({
  classId:        z.string().min(1),
  subjectId:      z.string().min(1),
  termNumber:     z.number().int().min(1).max(3),
  academicYearId: z.string().nullish(),
  text:           z.string().min(1).max(400).trim(),
  maxScore:       z.number().min(1).max(1000).default(10),
  order:          z.number().int().min(0).optional(),
  // See IndicatorMarkSchema's own comment on `cycle`.
  cycle:          z.string().max(50).trim().optional(),
});

/** Whether the caller may manage (add/edit/delete) this class+subject's
 *  indicators — same rights as writing marks for it (canWriteSubject/
 *  isElective+canTeachElective), but NOT stream-scoped: indicators are
 *  class-wide, same scope the template's own subject assignment uses,
 *  so a teacher assigned to just one stream of a whole-class subject
 *  must still be able to manage it. Returns an error message, or null
 *  when allowed. */
/* Who may add, edit or delete a class+subject's indicators (v5.277.1):
     • the subject's own teacher (any id form of their login — the Mascit
       lesson: assignments are not always keyed by the login id);
     • management roles;
     • anyone given full Exams rights in Settings: "Enter / Edit Marks"
       (grades → enter_marks) with Delete ticked. Asked for directly: "any
       admin who has full rights of the exam module". */
async function _hasFullExamRights(req) {
  return hasExplicitSubGrant(req, 'grades', 'enter_marks', 'delete');
}
async function _indicatorManageDenial(req, classId, subjectId) {
  // Curriculum and the management/full-rights check are independent. Run
  // them together instead of paying two serial DB/cache round trips.
  const [curriculumRow, fullRights] = await Promise.all([
    classSubjectRow(req, classId, subjectId),
    isManagement(req) ? true : _hasFullExamRights(req),
  ]);
  if (!curriculumRow) {
    return 'This subject is not part of this class\'s curriculum - add it in Curriculum first.';
  }
  if (fullRights) return null;
  const { schoolId, userId } = req.jwtUser;
  // teacherIdForms performs user + teacher lookups. A request may pass this
  // gate more than once (read, then a write); resolve the forms once.
  let doc;
  try {
    if (!req._indicatorTeacherIdForms) {
      req._indicatorTeacherIdForms = teacherIdForms(userId, schoolId);
    }
    const teacherIds = await req._indicatorTeacherIdForms;
    doc = await tenantModel('teaching_assignments', tenantContext(req))
      .findOne({ schoolId, teacherId: { $in: teacherIds }, classId, subjectId }).select('id').lean();
  } catch (err) {
    // Fail closed with a useful 403 instead of a generic 500. An assignment
    // lookup failure must never be interpreted as permission to read/write.
    console.error('[indicator-marks] assignment verification failed:', err.message);
    return 'Unable to verify your subject assignment. Please try again.';
  }
  if (doc) return null;
  // Use the already-cached curriculum row directly. Calling isElective()
  // here repeated the lookup on the live path and made the denial branch
  // needlessly fragile; the row already carries isCompulsoryForClass.
  return curriculumRow.isCompulsoryForClass === false
    ? 'You are not assigned to teach this elective in this class.'
    : 'You are not assigned to teach this subject in this class.';
}

/** Whether this class+subject+term's indicator marks are already
 *  locked (post-publish) — the structure feeding a frozen mark set
 *  must freeze too, same posture the numeric Markbook's assessment
 *  types have via schedule-entry locking.
 *  `cycle` (2026-11) scopes this to the SAME cycle only — a lock on
 *  Mid-Term's marks must never block editing/entering End-Term's
 *  indicators or marks. */
async function _indicatorsLocked(req, schoolId, classId, subjectId, termNumber, academicYearId, cycle = null) {
  const locked = await tenantModel('indicator_marks', tenantContext(req)).findOne({
    schoolId, classId, subjectId, termNumber, cycle: cycle || null, isLocked: true, ..._yearFilterPart(academicYearId || null),
  }).lean();
  return !!locked;
}

/**
 * GET /api/indicator-marks/definitions
 * List indicators for one class+subject+term(+cycle) — what the
 * Markbook renders and scores against.
 */
router.get('/definitions', authMiddleware, PLAN, MODGATE, rbac('grades', 'read'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const { classId, subjectId, termNumber, academicYearId, cycle } = req.query;
    if (!classId || !subjectId || !termNumber) {
      return E.badRequest(res, 'classId, subjectId and termNumber are required');
    }

    // Audit finding (2026-11): this route checked only the coarse
    // grades:read permission — any staff account holding it could read
    // another teacher's indicator TEXT (not scores, but still real
    // curriculum content) for ANY class/subject in the school just by
    // supplying arbitrary classId/subjectId query params, with no per-
    // class teaching check at all. _indicatorManageDenial is the exact
    // same {curriculum + (elective-teach OR management OR teaching_
    // assignment)} gate every write route below it already enforces for
    // this collection — reusing it here for the read closes the gap with
    // no new scoping path to maintain.
    const readDenial = await _indicatorManageDenial(req, classId, subjectId);
    if (readDenial) return E.forbidden(res, readDenial);

    // Default (no ?cycle=) matches only the legacy/default cycle — see
    // IndicatorMarkSchema's own comment on `cycle`.
    const filter = {
      schoolId, classId, subjectId, termNumber: Number(termNumber),
      cycle: cycle ? String(cycle) : null, ..._yearFilterPart(academicYearId),
    };
    const docs = await tenantModel('indicator_definitions', tenantContext(req)).find(filter)
      .sort({ order: 1, createdAt: 1 }).limit(200).lean();
    return ok(res, docs);
  } catch (err) {
    console.error('[indicator-marks GET/definitions]', err);
    return E.serverError(res);
  }
});

/**
 * POST /api/indicator-marks/definitions
 * Add one indicator for this class+subject+term.
 */
router.post('/definitions', authMiddleware, PLAN, MODGATE, rbac('grades', 'create', 'enter_marks'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const parsed = IndicatorDefinitionSchema.safeParse(req.body);
    if (!parsed.success) {
      return E.validation(res, parsed.error.issues.map(i => ({ field: i.path.join('.'), message: i.message })));
    }
    const d = parsed.data;

    if (d.academicYearId && await isYearArchived(schoolId, d.academicYearId)) {
      return E.badRequest(res, 'This academic year is locked — indicators cannot be added or modified.');
    }
    if (!(await isInCurriculum(req, d.classId, d.subjectId))) {
      return E.badRequest(res, 'This subject is not part of this class\'s curriculum — add it in Curriculum first.');
    }
    const denial = await _indicatorManageDenial(req, d.classId, d.subjectId);
    if (denial) return E.forbidden(res, denial);

    // The class must actually resolve to a competency template with this
    // subject assigned — indicators can't exist for a subject the admin
    // hasn't marked as indicator-based in Kindergarten Templates.
    const template = await resolveRcTemplate(schoolId, d.classId);
    if (!template || !(template.subjects ?? []).some(s => s.subjectId === d.subjectId)) {
      return E.badRequest(res, 'This class/subject is not assigned a Kindergarten/competency template — add it in Kindergarten Templates first.');
    }

    if (await _indicatorsLocked(req, schoolId, d.classId, d.subjectId, d.termNumber, d.academicYearId, d.cycle)) {
      return E.forbidden(res, 'Indicators are locked — the report card for this term has been published. Ask an administrator to unlock it for a correction.');
    }

    const existingCount = await tenantModel('indicator_definitions', tenantContext(req)).countDocuments({
      schoolId, classId: d.classId, subjectId: d.subjectId, termNumber: d.termNumber, cycle: d.cycle || null, ..._yearFilterPart(d.academicYearId || null),
    });

    const now = new Date().toISOString();
    const doc = {
      id: uuidv4(), schoolId, classId: d.classId, subjectId: d.subjectId,
      termNumber: d.termNumber, academicYearId: d.academicYearId || null, cycle: d.cycle || null,
      text: d.text, maxScore: d.maxScore, order: d.order ?? existingCount,
      createdAt: now, updatedAt: now, createdBy: userId, updatedBy: userId,
    };
    await tenantModel('indicator_definitions', tenantContext(req)).create(doc);
    return ok(res, doc, null, 201);
  } catch (err) {
    console.error('[indicator-marks POST/definitions]', err);
    return E.serverError(res);
  }
});

const CopyFromSectionSchema = z.object({
  classId:        z.string().min(1),
  subjectId:      z.string().min(1),
  termNumber:     z.number().int().min(1).max(3),
  academicYearId: z.string().nullish(),
  cycle:          z.string().max(50).trim().optional(),
});

/**
 * POST /api/indicator-marks/definitions/copy-from-section
 *
 * Direct request, 2026-10-24: a school may model its Kindergarten
 * section as several separate CLASSES (KG1, KG2, KG3, Playgroup — each
 * with its own streams underneath), not one class with several streams.
 * Streams of one class already share the same indicator_definitions
 * rows for free (classId-scoped, never streamId-scoped — see this
 * file's header), but sibling CLASSES in the same section are genuinely
 * separate classId's, so a teacher opening KG2's Science got a blank
 * list even after KG1's Science was already fully typed in.
 *
 * Pre-fill, then independent — NOT a live-shared list: this copies the
 * sibling class's current indicator text into brand-new rows owned by
 * the destination class. Editing KG2's copy afterward never touches
 * KG1's originals, since the two age groups may genuinely need to
 * diverge (confirmed direction — a Playgroup indicator and a KG3
 * indicator for "Numeracy" are not assumed to always match).
 *
 * Deliberately a no-op (200, copied:0), never an error, when the
 * destination already has indicators (never overwrites real teacher
 * input) or no sibling class has anything yet to copy — the client
 * calls this automatically whenever a class/subject/term's indicator
 * list loads empty, so a plain "first ever indicator for this school"
 * case must fall through silently to the normal empty state.
 */
router.post('/definitions/copy-from-section', authMiddleware, PLAN, MODGATE, rbac('grades', 'create', 'enter_marks'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const parsed = CopyFromSectionSchema.safeParse(req.body);
    if (!parsed.success) {
      return E.validation(res, parsed.error.issues.map(i => ({ field: i.path.join('.'), message: i.message })));
    }
    const { classId, subjectId, termNumber, academicYearId, cycle } = parsed.data;

    if (academicYearId && await isYearArchived(schoolId, academicYearId)) {
      return E.badRequest(res, 'This academic year is locked — indicators cannot be added or modified.');
    }
    if (!(await isInCurriculum(req, classId, subjectId))) {
      return E.badRequest(res, 'This subject is not part of this class\'s curriculum — add it in Curriculum first.');
    }
    const denial = await _indicatorManageDenial(req, classId, subjectId);
    if (denial) return E.forbidden(res, denial);

    // Same guard POST /definitions enforces — the destination class/
    // subject must actually be on indicator-based entry before anything
    // is written into indicator_definitions for it. The Markbook never
    // mounts this route for a non-KG class/subject, but the route itself
    // must not rely on that; a direct call with an arbitrary classId/
    // subjectId is the exact case this closes.
    const template = await resolveRcTemplate(schoolId, classId);
    if (!template || !(template.subjects ?? []).some(s => s.subjectId === subjectId)) {
      return E.badRequest(res, 'This class/subject is not assigned a Kindergarten/competency template — add it in Kindergarten Templates first.');
    }

    if (await _indicatorsLocked(req, schoolId, classId, subjectId, termNumber, academicYearId, cycle)) {
      return E.forbidden(res, 'Indicators are locked — the report card for this term has been published. Ask an administrator to unlock it for a correction.');
    }

    const Defs = tenantModel('indicator_definitions', tenantContext(req));

    // Never overwrite real input — only ever fills a genuinely blank list
    // (within THIS cycle — a sibling class's copy must never leak into a
    // different cycle than the one the teacher is actually working in).
    const alreadyHas = await Defs.countDocuments({
      schoolId, classId, subjectId, termNumber, cycle: cycle || null, ..._yearFilterPart(academicYearId || null),
    });
    if (alreadyHas > 0) return ok(res, { copied: 0, reason: 'destination already has indicators' });

    const cls = await tenantModel('classes', tenantContext(req)).findOne({ schoolId, id: classId }).select('sectionKey').lean();
    if (!cls?.sectionKey) return ok(res, { copied: 0, reason: 'class has no section' });

    const siblingClasses = await tenantModel('classes', tenantContext(req))
      .find({ schoolId, sectionKey: cls.sectionKey, id: { $ne: classId } }).select('id').lean();
    const siblingIds = siblingClasses.map(c => c.id);
    if (siblingIds.length === 0) return ok(res, { copied: 0, reason: 'no sibling classes in this section' });

    // Strictly the same subject + term(+year) + CYCLE — never a different
    // subject's indicators, never a different term's or cycle's. Earliest-
    // created sibling set wins as the source, so the first teacher to type
    // these in for the section becomes the one everyone else's blank list
    // pre-fills from.
    const candidates = await Defs.find({
      schoolId, classId: { $in: siblingIds }, subjectId, termNumber, cycle: cycle || null, ..._yearFilterPart(academicYearId || null),
    }).sort({ createdAt: 1 }).lean();
    if (candidates.length === 0) return ok(res, { copied: 0, reason: 'no sibling indicators yet for this subject/term/cycle' });

    const sourceClassId = candidates[0].classId;
    const sourceDefs = candidates.filter(d => d.classId === sourceClassId);

    const now = new Date().toISOString();
    const copies = sourceDefs.map((d, i) => ({
      id: uuidv4(), schoolId, classId, subjectId, termNumber, academicYearId: academicYearId || null, cycle: cycle || null,
      text: d.text, maxScore: d.maxScore, order: d.order ?? i,
      createdAt: now, updatedAt: now, createdBy: userId, updatedBy: userId,
    }));
    await Defs.insertMany(copies);
    return ok(res, { copied: copies.length, sourceClassId });
  } catch (err) {
    console.error('[indicator-marks POST/definitions/copy-from-section]', err);
    return E.serverError(res);
  }
});

const CopyFromCycleSchema = z.object({
  classId:        z.string().min(1),
  subjectId:      z.string().min(1),
  termNumber:     z.number().int().min(1).max(3),
  academicYearId: z.string().nullish(),
  cycle:          z.string().max(50).trim().optional(),
});

/**
 * POST /api/indicator-marks/definitions/copy-from-cycle
 *
 * Direct request, 2026-11: schools starting a second assessment cycle
 * within the same term (Mid-Term, then End-of-Term) need the End-Term
 * Markbook to open with the Mid-Term indicator list as an editable
 * starting point, not blank — the competency content taught rarely
 * changes between the two checkpoints of the same term, only the
 * scores do.
 *
 * Does one of two genuinely different things, in this order:
 *
 * 1. ADOPT (relabel in place, not copy) any UNCLAIMED legacy data for
 *    this class+subject+term — rows with no `cycle` field at all,
 *    which is exactly what every indicator/mark entered before this
 *    feature existed looks like. The Kindergarten Markbook already
 *    required picking an Assessment (e.g. "MT") before this route
 *    existed, so every already-entered indicator/mark was, in the
 *    teacher's own terms, entered "under" whichever assessment was
 *    selected at the time — just never recorded. The FIRST cycle to
 *    touch that unclaimed legacy bucket after this ships adopts it by
 *    relabelling the existing rows' `cycle` field in place (both
 *    indicator_definitions AND indicator_marks, together) — not by
 *    copying. This is deliberate and load-bearing: a copy would create
 *    NEW indicator ids that the teacher's already-entered marks don't
 *    reference, making every real score they already typed appear to
 *    vanish the moment they next open this class/subject under that
 *    cycle. Relabelling changes no ids, so every existing mark stays
 *    exactly where it is, just now explicitly tagged.
 *
 * 2. Otherwise (the legacy bucket was already adopted by a different
 *    cycle, or there was never any legacy data at all): COPY — exactly
 *    `copy-from-section`'s own contract (see its header), except the
 *    source is a DIFFERENT CYCLE of the SAME class+subject+term(+year)
 *    instead of a sibling class. Copies are brand-new rows with their
 *    own id, owned by the destination cycle — editing or deleting them
 *    afterward never touches the source cycle's rows, nor anything
 *    already frozen into a published report from it. Marks are
 *    deliberately NOT copied here (unlike the adopt path) — a new
 *    cycle's scores start blank; only the indicator text carries over.
 *
 * Deliberately a no-op (200, copied:0/adopted:0), never an error, when
 * the destination cycle already has indicators (never overwrites real
 * teacher input) or there is nothing anywhere yet to adopt or copy —
 * the client calls this automatically whenever a class/subject/term/
 * cycle's indicator list loads empty.
 */
router.post('/definitions/copy-from-cycle', authMiddleware, PLAN, MODGATE, rbac('grades', 'create', 'enter_marks'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const parsed = CopyFromCycleSchema.safeParse(req.body);
    if (!parsed.success) {
      return E.validation(res, parsed.error.issues.map(i => ({ field: i.path.join('.'), message: i.message })));
    }
    const { classId, subjectId, termNumber, academicYearId, cycle } = parsed.data;

    if (academicYearId && await isYearArchived(schoolId, academicYearId)) {
      return E.badRequest(res, 'This academic year is locked — indicators cannot be added or modified.');
    }
    if (!(await isInCurriculum(req, classId, subjectId))) {
      return E.badRequest(res, 'This subject is not part of this class\'s curriculum — add it in Curriculum first.');
    }
    const denial = await _indicatorManageDenial(req, classId, subjectId);
    if (denial) return E.forbidden(res, denial);

    const template = await resolveRcTemplate(schoolId, classId);
    if (!template || !(template.subjects ?? []).some(s => s.subjectId === subjectId)) {
      return E.badRequest(res, 'This class/subject is not assigned a Kindergarten/competency template — add it in Kindergarten Templates first.');
    }

    if (await _indicatorsLocked(req, schoolId, classId, subjectId, termNumber, academicYearId, cycle)) {
      return E.forbidden(res, 'Indicators are locked — the report card for this term has been published. Ask an administrator to unlock it for a correction.');
    }

    const Defs = tenantModel('indicator_definitions', tenantContext(req));
    const Marks = tenantModel('indicator_marks', tenantContext(req));
    const destCycle = cycle || null;

    // Never overwrite real input — only ever fills (or adopts into) a
    // genuinely blank destination cycle.
    const alreadyHas = await Defs.countDocuments({
      schoolId, classId, subjectId, termNumber, cycle: destCycle, ..._yearFilterPart(academicYearId || null),
    });
    if (alreadyHas > 0) return ok(res, { copied: 0, adopted: 0, reason: 'destination cycle already has indicators' });

    // ── Step 1: adopt unclaimed legacy data, if any (see header) ──
    const legacyFilter = { schoolId, classId, subjectId, termNumber, cycle: null, ..._yearFilterPart(academicYearId || null) };
    const legacyDefCount = await Defs.countDocuments(legacyFilter);
    if (legacyDefCount > 0) {
      const now = new Date().toISOString();
      await Defs.updateMany(legacyFilter, { $set: { cycle: destCycle, updatedAt: now, updatedBy: userId } });
      await Marks.updateMany(legacyFilter, { $set: { cycle: destCycle } });
      return ok(res, { copied: 0, adopted: legacyDefCount });
    }

    // ── Step 2: no legacy left unclaimed — genuine copy from another
    //    cycle. Most-recently-updated cycle wins as the source — the
    //    cycle most recently worked on is the one a teacher starting a
    //    new cycle almost always means to build from.
    const candidates = await Defs.find({
      schoolId, classId, subjectId, termNumber,
      cycle: { $ne: destCycle },
      ..._yearFilterPart(academicYearId || null),
    }).sort({ updatedAt: -1 }).lean();
    if (candidates.length === 0) return ok(res, { copied: 0, adopted: 0, reason: 'no other cycle has indicators yet for this subject/term' });

    const sourceCycle = candidates[0].cycle ?? null;
    const sourceDefs = candidates.filter(d => (d.cycle ?? null) === sourceCycle);

    const now = new Date().toISOString();
    const copies = sourceDefs.map((d, i) => ({
      id: uuidv4(), schoolId, classId, subjectId, termNumber, academicYearId: academicYearId || null, cycle: destCycle,
      text: d.text, maxScore: d.maxScore, order: d.order ?? i,
      createdAt: now, updatedAt: now, createdBy: userId, updatedBy: userId,
    }));
    await Defs.insertMany(copies);
    return ok(res, { copied: copies.length, adopted: 0, sourceCycle });
  } catch (err) {
    console.error('[indicator-marks POST/definitions/copy-from-cycle]', err);
    return E.serverError(res);
  }
});

/**
 * PUT /api/indicator-marks/definitions/:id
 * Edit an indicator's text/maxScore/order.
 */
router.put('/definitions/:id', authMiddleware, PLAN, MODGATE, rbac('grades', 'update', 'enter_marks'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const existing = await tenantModel('indicator_definitions', tenantContext(req)).findOne({ id: req.params.id, schoolId }).lean();
    if (!existing) return E.notFound(res, 'Indicator not found');

    const denial = await _indicatorManageDenial(req, existing.classId, existing.subjectId);
    if (denial) return E.forbidden(res, denial);
    if (await _indicatorsLocked(req, schoolId, existing.classId, existing.subjectId, existing.termNumber, existing.academicYearId, existing.cycle)) {
      return E.forbidden(res, 'Indicators are locked — the report card for this term has been published. Ask an administrator to unlock it for a correction.');
    }

    const BodySchema = z.object({
      text:     z.string().min(1).max(400).trim().optional(),
      maxScore: z.number().min(1).max(1000).optional(),
      order:    z.number().int().min(0).optional(),
    });
    const parsed = BodySchema.safeParse(req.body);
    if (!parsed.success) {
      return E.validation(res, parsed.error.issues.map(i => ({ field: i.path.join('.'), message: i.message })));
    }

    const doc = await tenantModel('indicator_definitions', tenantContext(req)).findOneAndUpdate(
      { id: req.params.id, schoolId },
      { $set: { ...parsed.data, updatedAt: new Date().toISOString(), updatedBy: userId } },
      { new: true },
    ).lean();
    return ok(res, doc);
  } catch (err) {
    console.error('[indicator-marks PUT/definitions/:id]', err);
    return E.serverError(res);
  }
});

/**
 * DELETE /api/indicator-marks/definitions/:id[?withScores=true]
 * Indicators are the subject teacher's own (see header), so deleting one
 * needs the same right as editing it — grades:update plus
 * _indicatorManageDenial — not grades:delete, which teachers don't hold
 * (v5.277.1: teachers could add and edit indicators but never delete one).
 * If scores are already recorded against it, the first call answers 409
 * INDICATOR_HAS_SCORES with the count; repeating it with ?withScores=true
 * deletes the indicator and those scores together. Never once locked.
 */
router.delete('/definitions/:id', authMiddleware, PLAN, MODGATE, rbac('grades', 'update', 'enter_marks'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const existing = await tenantModel('indicator_definitions', tenantContext(req)).findOne({ id: req.params.id, schoolId }).lean();
    if (!existing) return E.notFound(res, 'Indicator not found');

    const denial = await _indicatorManageDenial(req, existing.classId, existing.subjectId);
    if (denial) return E.forbidden(res, denial);
    if (await _indicatorsLocked(req, schoolId, existing.classId, existing.subjectId, existing.termNumber, existing.academicYearId, existing.cycle)) {
      return E.forbidden(res, 'Indicators are locked — the report card for this term has been published. Ask an administrator to unlock it for a correction.');
    }

    // Scoped by indicatorId alone, which is already cycle-specific (a
    // copied indicator gets its own fresh id — see copy-from-cycle), so
    // this naturally never counts a different cycle's marks.
    const markCount = await tenantModel('indicator_marks', tenantContext(req)).countDocuments({ schoolId, indicatorId: req.params.id });
    if (markCount > 0 && req.query.withScores !== 'true') {
      return fail(res, 'INDICATOR_HAS_SCORES',
        `${markCount} student score${markCount === 1 ? ' is' : 's are'} recorded against "${existing.text}". Deleting it also deletes ${markCount === 1 ? 'that score' : 'those scores'}.`,
        409, { scoreCount: markCount });
    }
    if (markCount > 0) {
      await tenantModel('indicator_marks', tenantContext(req)).deleteMany({ schoolId, indicatorId: req.params.id });
    }

    await tenantModel('indicator_definitions', tenantContext(req)).findOneAndDelete({ id: req.params.id, schoolId });
    AuditService.log({
      action: 'indicator.deleted', actor: req.jwtUser, schoolId, req,
      target: { type: 'indicator', id: req.params.id, label: existing.text },
      details: { classId: existing.classId, subjectId: existing.subjectId, termNumber: existing.termNumber, scoresDeleted: markCount },
    });
    return ok(res, { id: req.params.id, deleted: true, scoresDeleted: markCount });
  } catch (err) {
    console.error('[indicator-marks DELETE/definitions/:id]', err);
    return E.serverError(res);
  }
});

module.exports = router;
