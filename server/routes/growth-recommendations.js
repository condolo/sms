/* ============================================================
   Msingi — /api/growth-recommendations  &  /api/growth-aspirations

   Recommendations: written by staff for a student.
     Author name is denormalized at write time (author may later
     leave the school — name stays on the record permanently).

   Aspirations: self-edited by the student (or admin on behalf).
     One document per student (upsert pattern).

   Plan: standard | RBAC: growth_profile:{read,create,delete}
   ============================================================ */
const express = require('express');
const { z }   = require('zod');
const { v4: uuidv4 } = require('uuid');

const { authMiddleware } = require('../middleware/auth');
const { rbac, hasExplicitSubGrant } = require('../middleware/rbac');
const { planGate }       = require('../middleware/plan');
const { tenantModel, tenantContext } = require('../utils/tenant-model');
const { ok, created, paginate, parsePagination, E } = require('../utils/response');
const { forbiddenForSelfServiceRole, GROWTH_PROFILE_STAFF_ROLES } = require('../utils/self-service-scope');

const router = express.Router();
const PLAN   = planGate('growth_profile');

/* ── Validation ─────────────────────────────────────────────── */
const RecommendationSchema = z.object({
  studentId:   z.string().min(1),
  authorId:    z.string().optional(),
  authorName:  z.string().max(200).trim().optional(),   // denormalized at creation
  authorRole:  z.string().max(100).trim().optional(),   // e.g. "Class Teacher", "Head of Dept"
  type:        z.enum(['academic','character','leadership','general']).default('general'),
  content:     z.string().min(10).max(5000).trim(),
  isConfidential: z.boolean().default(false),           // if true, only admin/staff can see
});

const AspirationsSchema = z.object({
  careerInterests:       z.array(z.string().max(100)).max(10).default([]),
  universityAspirations: z.array(z.string().max(200)).max(5).default([]),
  personalStatement:     z.string().max(4000).trim().optional(),
  futureGoals:           z.string().max(2000).trim().optional(),
  intendedCourses:       z.array(z.string().max(200)).max(5).default([]),
  targetCountries:       z.array(z.string().max(100)).max(5).default([]),
});

function _validate(schema, data) {
  const r = schema.safeParse(data);
  if (!r.success) return { error: r.error.issues.map(i => ({ field: i.path.join('.'), message: i.message })) };
  return { data: r.data };
}

/* ══════════════════════════════════════════════════════════════
   RECOMMENDATIONS
   ══════════════════════════════════════════════════════════════ */

/* ── GET /api/growth-recommendations ───────────────────────── */
router.get('/', authMiddleware, PLAN, rbac('growth_profile', 'read'), async (req, res) => {
  try {
    const { schoolId, role, userId } = req.jwtUser;
    const { page, limit, skip } = parsePagination(req.query);

    const filter = { schoolId, deletedAt: { $exists: false } };
    if (req.query.studentId) filter.studentId = req.query.studentId;
    if (req.query.authorId)  filter.authorId  = req.query.authorId;
    if (req.query.type)      filter.type      = req.query.type;

    // Students and parents cannot see confidential recommendations
    const restrictedRoles = ['student', 'parent', 'guardian'];
    if (restrictedRoles.includes(role)) {
      filter.isConfidential = { $ne: true };
    }

    const [docs, total] = await Promise.all([
      tenantModel('growth_recommendations', tenantContext(req)).find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).select('-__v').lean(),
      tenantModel('growth_recommendations', tenantContext(req)).countDocuments(filter),
    ]);
    return ok(res, docs, paginate(page, limit, total));
  } catch (err) { console.error('[growth-recommendations GET]', err); return E.serverError(res); }
});

/* ── GET /api/growth-recommendations/:id ───────────────────── */
router.get('/:id', authMiddleware, PLAN, rbac('growth_profile', 'read'), async (req, res) => {
  try {
    const { schoolId, role } = req.jwtUser;
    const doc = await tenantModel('growth_recommendations', tenantContext(req)).findOne({ id: req.params.id, schoolId, deletedAt: { $exists: false } }).select('-__v').lean();
    if (!doc) return E.notFound(res, 'Recommendation not found');

    // Hide confidential recommendations from restricted roles
    const restrictedRoles = ['student', 'parent', 'guardian'];
    if (restrictedRoles.includes(role) && doc.isConfidential) {
      return E.forbidden(res, 'This recommendation is confidential');
    }
    return ok(res, doc);
  } catch (err) { console.error('[growth-recommendations GET/:id]', err); return E.serverError(res); }
});

/* ── POST /api/growth-recommendations ──────────────────────── */
router.post('/', authMiddleware, PLAN, rbac('growth_profile', 'create', 'recommendations'), async (req, res) => {
  try {
    const { schoolId, userId, role } = req.jwtUser;

    // Only staff can write recommendations
    // v5.279.0: or "Recommendations" ticked under Growth Profile (strict).
    if (!GROWTH_PROFILE_STAFF_ROLES.includes(role) && !(await hasExplicitSubGrant(req, 'growth_profile', 'recommendations', 'create'))) {
      return E.forbidden(res, 'Needs a teaching role, or Edit on Growth Profile → Recommendations.');
    }

    const { data, error } = _validate(RecommendationSchema, req.body);
    if (error) return E.validation(res, error);

    const doc = await tenantModel('growth_recommendations', tenantContext(req)).create({
      ...data,
      id:        uuidv4(),
      schoolId,
      authorId:  data.authorId || userId,      // default to the writing user
      createdBy: userId,
      updatedBy: userId,
    });
    return created(res, doc.toObject ? doc.toObject() : doc);
  } catch (err) { console.error('[growth-recommendations POST]', err); return E.serverError(res); }
});

/* ── DELETE /api/growth-recommendations/:id ──────────────────────
   Soft-delete only (Governance Spec §2) — matches growth-records.js/
   growth-projects.js and the pre-existing behaviour_incidents pattern. */
router.delete('/:id', authMiddleware, PLAN, rbac('growth_profile', 'delete', 'recommendations'), async (req, res) => {
  try {
    const { schoolId, userId, role } = req.jwtUser;

    // Only admin/superadmin or the original author can delete a recommendation
    const doc = await tenantModel('growth_recommendations', tenantContext(req)).findOne({ id: req.params.id, schoolId, deletedAt: { $exists: false } }).lean();
    if (!doc) return E.notFound(res, 'Recommendation not found');

    // v5.279.0: Admin, or Delete on "Recommendations" ticked (strict), may delete anyone's.
    const isAdmin  = ['admin', 'superadmin'].includes(role) || await hasExplicitSubGrant(req, 'growth_profile', 'recommendations', 'delete');
    const isAuthor = doc.authorId === userId || doc.createdBy === userId;
    if (!isAdmin && !isAuthor) {
      return E.forbidden(res, 'You can only delete recommendations you wrote');
    }

    await tenantModel('growth_recommendations', tenantContext(req)).findOneAndUpdate(
      { id: req.params.id, schoolId },
      { deletedAt: new Date().toISOString(), deletedBy: userId },
    ).lean();
    return ok(res, { id: req.params.id, deleted: true });
  } catch (err) { console.error('[growth-recommendations DELETE/:id]', err); return E.serverError(res); }
});

/* ══════════════════════════════════════════════════════════════
   ASPIRATIONS  — served from /api/growth-recommendations/aspirations/:studentId
   Note: NOT a separate router mount. Aspirations live on this router
   under the /aspirations/:studentId sub-path.
   ══════════════════════════════════════════════════════════════ */

/* ── GET /api/growth-aspirations/:studentId ────────────────── */
router.get('/aspirations/:studentId', authMiddleware, PLAN, rbac('growth_profile', 'read', 'aspirations'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const { studentId } = req.params;

    const student = await tenantModel('students', tenantContext(req)).findOne({ id: studentId, schoolId }).select('id').lean();
    if (!student) return E.notFound(res, 'Student not found');
    if (forbiddenForSelfServiceRole(req, student)) return E.forbidden(res, 'You can only view your own aspirations.');

    const doc = await tenantModel('growth_aspirations', tenantContext(req)).findOne({ schoolId, studentId }).select('-__v').lean();
    // Return empty object if not yet set — not a 404
    return ok(res, doc ?? { studentId, careerInterests: [], universityAspirations: [], intendedCourses: [], targetCountries: [] });
  } catch (err) { console.error('[growth-aspirations GET]', err); return E.serverError(res); }
});

/* ── PUT /api/growth-aspirations/:studentId ────────────────── */
// Students can only edit their own aspirations; staff can edit any
// student's (per this file's header comment). The 'aspirations' subKey
// on both routes above/below is what makes that student self-edit grant
// safely scoped to JUST this route — see
// repairPermissions.js's ROLE_DEFAULTS.student growth_profile comment
// for the full reasoning (a flat, non-subKey'd grant here would also
// satisfy growth-records.js's/growth-projects.js's unrelated write
// routes). forbiddenForSelfServiceRole is what actually restricts a
// student/parent to their OWN studentId — RBAC alone only establishes
// THAT a student may call this route at all, never WHICH studentId.
router.put('/aspirations/:studentId', authMiddleware, PLAN, rbac('growth_profile', 'update', 'aspirations'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const { studentId } = req.params;

    const student = await tenantModel('students', tenantContext(req)).findOne({ id: studentId, schoolId }).select('id').lean();
    if (!student) return E.notFound(res, 'Student not found');
    if (forbiddenForSelfServiceRole(req, student)) return E.forbidden(res, 'You can only edit your own aspirations.');

    const { data, error } = _validate(AspirationsSchema, req.body);
    if (error) return E.validation(res, error);

    const now = new Date().toISOString();
    const doc = await tenantModel('growth_aspirations', tenantContext(req)).findOneAndUpdate(
      { schoolId, studentId },
      {
        ...data,
        schoolId,
        studentId,
        updatedBy:  userId,
        updatedAt:  now,
        $setOnInsert: { id: uuidv4(), createdBy: userId, createdAt: now },
      },
      { upsert: true, new: true, runValidators: false }
    ).lean();
    return ok(res, doc);
  } catch (err) { console.error('[growth-aspirations PUT]', err); return E.serverError(res); }
});

module.exports = router;
