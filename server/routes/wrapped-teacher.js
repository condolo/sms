/* ============================================================
   Msingi — Teacher Wrapped + Class Summary routes (Phase 3)

   GET /api/wrapped/teacher/me  — the caller's OWN private teacher deck.
                                 Never another teacher's: there is no
                                 route that names a teacher id, so one
                                 teacher cannot be fetched by another.
   GET /api/wrapped/class/:classId — aggregate-only class summary for
                                 the class's form teacher / a subject
                                 teacher of that class / management
                                 (head, admin, section head).

   Aggregate only: the class payload carries no per-student rows, and
   a cohort under 5 is suppressed entirely by the service. Teacher
   decks are private by default (plan §2); a school can switch the
   teacher recap off from the school document (wrappedTeachers===false
   or featureFlags.wrapped_teachers===false) and every deck then 403s.
   ============================================================ */
'use strict';

const express            = require('express');
const { authMiddleware } = require('../middleware/auth');
const { planGate }       = require('../middleware/plan');
const { moduleGate }     = require('../middleware/module-gate');
const { ok, E }          = require('../utils/response');
const { tenantModel, tenantContext } = require('../utils/tenant-model');
const { _model }         = require('../utils/model');
const { teacherIdForms } = require('../utils/teacher-id-forms');
const wrappedTeacher     = require('../services/wrappedTeacherService');

const router = express.Router();
const PLAN   = planGate('reports');      // recaps are reporting-derived; 'reports' is on every plan
const MODGATE = moduleGate('reports');   // follows the school's own Reports on/off switch

/* Roles that may open a class summary for ANY class. Mirrors the
   management tier the report/mark scopes already use, plus
   section_head (plan §3 names it explicitly). */
const CLASS_DECK_MANAGEMENT = new Set([
  'admin', 'superadmin', 'principal', 'deputy_principal', 'deputy', 'hod', 'head_of_school', 'section_head',
]);

/* Portal roles never have a teacher face. */
const PORTAL_ROLES = new Set(['parent', 'guardian', 'student']);

function _effectiveRoles(req) {
  const role  = req.jwtUser?.role ?? '';
  const roles = Array.isArray(req.jwtUser?.roles) ? req.jwtUser.roles : [];
  return new Set([role, ...roles]);
}

/* Private opt-in (plan §13): the teacher recap is opt-in and an admin
   can disable it. Fail-open on an absent flag — same posture as
   moduleGate — but an explicit false anywhere on the school document
   closes it for everyone. */
async function _teacherDeckDisabled(req) {
  try {
    const school = await _model('schools').findOne({ id: req.jwtUser.schoolId })
      .select('wrappedTeachers featureFlags').lean();
    if (!school) return false;
    if (school.wrappedTeachers === false) return true;
    if (school.featureFlags && school.featureFlags.wrapped_teachers === false) return true;
    return false;
  } catch { return false; }
}

/* Form teacher (or assistant) of any stream in this class, or holds a
   teaching assignment in it. Management passes above this. */
async function _teachesClass(req, classId) {
  const forms = await teacherIdForms(req.jwtUser.userId, req.jwtUser.schoolId);
  if (!forms.length) return false;
  const [formStreams, assignments] = await Promise.all([
    tenantModel('streams', tenantContext(req))
      .find({ schoolId: req.jwtUser.schoolId, classId, $or: [{ formTeacherId: { $in: forms } }, { assistantFormTeacherId: { $in: forms } }] })
      .select('id').lean(),
    tenantModel('teaching_assignments', tenantContext(req))
      .find({ schoolId: req.jwtUser.schoolId, classId, teacherId: { $in: forms } })
      .select('id').lean(),
  ]);
  return formStreams.length > 0 || assignments.length > 0;
}

/* GET /api/wrapped/teacher/me */
router.get('/teacher/me', authMiddleware, PLAN, MODGATE, async (req, res) => {
  try {
    const roles = _effectiveRoles(req);
    if ([...PORTAL_ROLES].some(r => roles.has(r))) {
      return E.forbidden(res, 'This recap is for teacher accounts only.');
    }
    const isTeacherFace = roles.has('teacher') || roles.has('staff');
    if (!isTeacherFace) {
      /* Management may open their own deck too (a head who also wants
         their year in review) — it simply computes against whatever
         records carry their name. */
      const mgmt = [...CLASS_DECK_MANAGEMENT].some(r => roles.has(r));
      if (!mgmt) return E.forbidden(res, 'This endpoint is for teacher accounts only.');
    }
    if (await _teacherDeckDisabled(req)) {
      return E.forbidden(res, 'Teacher recaps are switched off for this school.');
    }

    const q = req.query || {};
    const period = {
      periodType: q.periodType === 'year' ? 'year' : 'term',
      academicYearId: typeof q.academicYearId === 'string' ? q.academicYearId.slice(0, 100) : null,
      termId: typeof q.termId === 'string' ? q.termId.slice(0, 100) : null,
    };

    const deck = await wrappedTeacher.getOrBuildTeacher({
      teacherUserId: req.jwtUser.userId,
      period,
      ctx: tenantContext(req),
    });
    if (deck?.error) return E.badRequest(res, deck.error);
    return ok(res, deck);
  } catch (err) {
    console.error('[wrapped/teacher/me]', err);
    return E.serverError(res);
  }
});

/* GET /api/wrapped/class/:classId — aggregate-only class summary. */
// rbac: class-scoped by design — only the class's own form teacher / a subject
// teacher of that class / management may read this aggregate, enforced in the
// handler below. No module+action permission expresses "a class summary for a
// class you teach" (same posture as behaviour.js's participant-scoped /replies),
// and inventing one would be a gate that never denies anyone.
router.get('/class/:classId', authMiddleware, PLAN, MODGATE, async (req, res) => { // rbac: class-scoped form/subject teachers or management only — enforced below; no module key expresses "teaches this class"
  try {
    const classId = String(req.params.classId || '').slice(0, 100);
    if (!classId) return E.badRequest(res, 'classId is required.');

    const roles = _effectiveRoles(req);
    const isManagement = [...CLASS_DECK_MANAGEMENT].some(r => roles.has(r));
    if (!isManagement && !(await _teachesClass(req, classId))) {
      /* Another teacher's class: denied, and told nothing about it. */
      return E.forbidden(res, 'You can only view a class summary for a class you teach.');
    }

    const q = req.query || {};
    const period = {
      periodType: q.periodType === 'year' ? 'year' : 'term',
      academicYearId: typeof q.academicYearId === 'string' ? q.academicYearId.slice(0, 100) : null,
      termId: typeof q.termId === 'string' ? q.termId.slice(0, 100) : null,
    };

    const deck = await wrappedTeacher.getOrBuildClass({ classId, period, ctx: tenantContext(req) });
    if (deck?.error) return E.badRequest(res, deck.error);
    return ok(res, deck);
  } catch (err) {
    console.error('[wrapped/class]', err);
    return E.serverError(res);
  }
});

module.exports = router;
