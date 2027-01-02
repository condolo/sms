/* ============================================================
   Msingi — /api/subjects
   School-editable subject registry, grouped by department.
   Subjects feed into Grades, Exams, Timetable, Report Cards.
   ============================================================ */
const express = require('express');
const { z }   = require('zod');
const { patchOf } = require('../utils/zod-patch');
const { v4: uuidv4 } = require('uuid');

const { authMiddleware } = require('../middleware/auth');
const { rbac }           = require('../middleware/rbac');
const { moduleGate }     = require('../middleware/module-gate');
const { tenantModel, tenantContext } = require('../utils/tenant-model');
const { ok, created, fail, E } = require('../utils/response');

const router = express.Router();
const MODGATE = moduleGate('subjects');
router.use(authMiddleware, MODGATE);

/* ── Validation ─────────────────────────────────────────────── */
const SubjectSchema = z.object({
  name:         z.string().min(1).max(100).trim(),
  code:         z.string().min(1).max(20).trim().toUpperCase(),
  shortName:    z.string().max(50).trim().optional(),
  departmentId: z.string().min(1),
  sections:     z.array(z.string().min(1)).optional().default(['all']),
  isCompulsory: z.boolean().optional().default(false),
  color:        z.string().regex(/^#[0-9A-Fa-f]{6}$/).optional().nullable(),
  order:        z.number().int().min(0).optional().default(0),
  description:  z.string().max(500).optional(),
  // The kind of room lessons of this subject need (v5.268.0), e.g. 'lab' for the sciences.
  // Same types as the rooms registry (routes/rooms.js). Empty/null = any room. Read by the
  // timetable generator.
  requiredRoomType: z.preprocess(v => (v === '' ? null : v), z.enum(['classroom', 'lab', 'hall', 'sports', 'library', 'other']).nullable().optional()),
});

function _v(data) {
  const r = patchOf(SubjectSchema).required({ name: true, code: true, departmentId: true }).safeParse(data);
  return r.success ? { data: r.data } : { error: r.error.issues.map(i => i.message).join('; ') };
}

/* POST creates a row, so it runs the FULL schema: .default()s fire
   (sections ['all'], isCompulsory false, order 0). _v (patchOf) strips
   defaults by design - right for PUT merges, wrong for creation
   (zod-4 reviewer #3). */
function _vCreate(data) {
  const r = SubjectSchema.safeParse(data);
  return r.success ? { data: r.data } : { error: r.error.issues.map(i => i.message).join('; ') };
}

/* ── GET /api/subjects — list (optionally filtered) ────────── */
router.get('/', authMiddleware, async (req, res) => { // rbac: intentionally open to every authenticated user — reference data
  try {
    const { schoolId } = req.jwtUser;
    // Reported directly: a deleted (soft-deleted, isActive:false) subject
    // is permanently untraceable from here with no way to see, reactivate,
    // or distinguish it from one that never existed — ?includeInactive=true
    // is the escape hatch (Catalog's own "Show inactive" toggle), default
    // behavior (every other caller) is unchanged.
    const filter = req.query.includeInactive === 'true' ? { schoolId } : { schoolId, isActive: { $ne: false } };
    if (req.query.departmentId) filter.departmentId = req.query.departmentId;
    if (req.query.section)      filter.sections     = req.query.section;
    if (req.query.isCompulsory) filter.isCompulsory = req.query.isCompulsory === 'true';

    const docs = await tenantModel('subjects', tenantContext(req))
      .find(filter)
      .sort({ order: 1, name: 1 })
      .limit(500)
      .select('-__v')
      .lean();

    // ?withClassCurriculum=classId — attach whether each subject is in the class curriculum
    // Used by the curriculum editor to show "in curriculum / not in curriculum" state per subject.
    if (req.query.withClassCurriculum) {
      const classId = req.query.withClassCurriculum;
      // Fetch without .select() so the stored `id` UUID field is not filtered out.
      // (The schema uses id:false which makes Mongoose treat .select('id') as the
      //  disabled virtual, silently dropping the real stored id field from lean results.)
      const links = await tenantModel('class_subjects', tenantContext(req))
        .find({ schoolId, classId, isActive: { $ne: false } })
        .lean();
      const linkMap = Object.fromEntries(links.map(l => [l.subjectId, l]));
      return ok(res, docs.map(d => ({
        ...d,
        inCurriculum:         !!linkMap[d.id],
        isCompulsoryForClass: linkMap[d.id]?.isCompulsoryForClass ?? false,
        // Prefer the stored UUID id; fall back to _id string for legacy docs
        classSubjectId:       linkMap[d.id]
          ? (linkMap[d.id].id ?? linkMap[d.id]._id?.toString() ?? null)
          : null,
      })));
    }

    return ok(res, docs);
  } catch (err) { console.error('[subjects GET /]', err); return E.serverError(res); }
});

/* ── GET /api/subjects/:id ─────────────────────────────────── */
router.get('/:id', authMiddleware, async (req, res) => { // rbac: intentionally open to every authenticated user — reference data
  try {
    const { schoolId } = req.jwtUser;
    const doc = await tenantModel('subjects', tenantContext(req)).findOne({ id: req.params.id, schoolId }).select('-__v').lean();
    if (!doc) return E.notFound(res, 'Subject not found');
    return ok(res, doc);
  } catch (err) { console.error('[subjects GET /:id]', err); return E.serverError(res); }
});

/* ── POST /api/subjects — create ───────────────────────────── */
router.post('/', authMiddleware, rbac('subjects', 'create', 'create'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const { data, error } = _vCreate(req.body);
    if (error) return E.badRequest(res, error);

    // Verify department belongs to this school
    const dept = await tenantModel('departments', tenantContext(req)).findOne({ id: data.departmentId, schoolId }).lean();
    if (!dept) return E.badRequest(res, 'Department not found in this school');

    // Code uniqueness within school — ACTIVE subjects only (reported
    // directly: a deleted subject's code blocked re-creating one with the
    // same code forever, with the deleted record itself invisible from
    // GET / and so untraceable/un-fixable from the UI). A school reusing a
    // retired subject's code is legitimate; two simultaneously-active
    // subjects sharing one is not.
    const dup = await tenantModel('subjects', tenantContext(req)).findOne({ schoolId, code: data.code, isActive: { $ne: false } }).lean();
    if (dup) return E.conflict(res, `Subject code '${data.code}' already exists`);

    // Reported 2026-11-17 (Trinity): re-adding a deleted subject gave
    // "Internal server error". "Delete" only deactivates a subject, and the
    // database keeps ONE subject per code per school (index sub_school_code),
    // so the insert below always failed for a retired code. Creating a second
    // subject would also cut it off from the old one's marks, timetable,
    // class curriculum and teacher assignments (all keyed by subject id).
    // Instead, point the admin at the deleted subject so it can be
    // reactivated — with everything still linked to it.
    const retired = await tenantModel('subjects', tenantContext(req)).findOne({ schoolId, code: data.code, isActive: false }).lean();
    if (retired) {
      return fail(res, 'INACTIVE_SUBJECT_EXISTS',
        `A deleted subject "${retired.name}" already uses the code ${data.code}. Reactivate it instead — its marks, timetable and class links are kept.`,
        409, { subjectId: retired.id, subjectName: retired.name });
    }

    const doc = await tenantModel('subjects', tenantContext(req)).create({
      ...data,
      id:           uuidv4(),
      schoolId,
      departmentId: data.departmentId,
      isActive:     true,
      createdBy:    userId,
      updatedBy:    userId,
    });
    return created(res, doc.toObject());
  } catch (err) {
    // Duplicate code that slipped past the checks above (e.g. two saves at
    // once): say so plainly instead of "Internal server error".
    if (err && err.code === 11000) return E.conflict(res, 'Another subject already uses this code.');
    console.error('[subjects POST /]', err); return E.serverError(res);
  }
});

/* ── PUT /api/subjects/:id — update ────────────────────────── */
router.put('/:id', authMiddleware, rbac('subjects', 'update', 'edit'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const { data, error } = _v(req.body);
    if (error) return E.badRequest(res, error);

    if (data.departmentId) {
      const dept = await tenantModel('departments', tenantContext(req)).findOne({ id: data.departmentId, schoolId }).lean();
      if (!dept) return E.badRequest(res, 'Department not found in this school');
    }

    if (data.code) {
      // Same ACTIVE-only scoping as POST / above — see its comment.
      const conflict = await tenantModel('subjects', tenantContext(req)).findOne({
        schoolId, code: data.code, id: { $ne: req.params.id }, isActive: { $ne: false },
      }).lean();
      if (conflict) return E.conflict(res, `Subject code '${data.code}' already used`);
      // A deleted subject still holds its code (one code per school in the
      // database), so this edit would otherwise fail with a server error.
      const retired = await tenantModel('subjects', tenantContext(req)).findOne({
        schoolId, code: data.code, id: { $ne: req.params.id }, isActive: false,
      }).lean();
      if (retired) return E.conflict(res, `The code ${data.code} belongs to the deleted subject "${retired.name}". Reactivate that subject, or choose a different code.`);
    }

    const doc = await tenantModel('subjects', tenantContext(req)).findOneAndUpdate(
      { id: req.params.id, schoolId },
      { ...data, updatedBy: userId },
      { new: true },
    );
    if (!doc) return E.notFound(res, 'Subject not found');
    return ok(res, doc.toObject());
  } catch (err) {
    // Duplicate code that slipped past the checks above (e.g. two saves at
    // once): say so plainly instead of "Internal server error".
    if (err && err.code === 11000) return E.conflict(res, 'Another subject already uses this code.');
    console.error('[subjects PUT /:id]', err); return E.serverError(res);
  }
});

/* ── DELETE /api/subjects/:id — soft-delete ────────────────── */
router.delete('/:id', authMiddleware, rbac('subjects', 'delete', 'delete'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const doc = await tenantModel('subjects', tenantContext(req)).findOneAndUpdate(
      { id: req.params.id, schoolId },
      { isActive: false, updatedBy: userId },
      { new: true },
    );
    if (!doc) return E.notFound(res, 'Subject not found');
    return ok(res, { message: 'Subject deactivated' });
  } catch (err) { console.error('[subjects DELETE /:id]', err); return E.serverError(res); }
});

/* ── PATCH /api/subjects/:id/reactivate ────────────────────── */
router.patch('/:id/reactivate', authMiddleware, rbac('subjects', 'update', 'edit'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    // Same active-only code check as POST/PUT above — another subject may
    // have since taken this code while this one was inactive.
    const existing = await tenantModel('subjects', tenantContext(req)).findOne({ id: req.params.id, schoolId }).lean();
    if (!existing) return E.notFound(res, 'Subject not found');
    const conflict = await tenantModel('subjects', tenantContext(req)).findOne({
      schoolId, code: existing.code, id: { $ne: req.params.id }, isActive: { $ne: false },
    }).lean();
    if (conflict) return E.conflict(res, `Subject code '${existing.code}' is now used by another active subject — change its code before reactivating.`);

    const doc = await tenantModel('subjects', tenantContext(req)).findOneAndUpdate(
      { id: req.params.id, schoolId },
      { isActive: true, updatedBy: userId },
      { new: true },
    );
    return ok(res, doc.toObject());
  } catch (err) { console.error('[subjects PATCH /:id/reactivate]', err); return E.serverError(res); }
});

module.exports = router;
