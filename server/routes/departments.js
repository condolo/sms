/* ============================================================
   Msingi — /api/departments
   School-editable department registry. Each department owns a
   set of subjects and may have a Head of Department (HoD).
   ============================================================ */
const express = require('express');
const { z }   = require('zod');
const { patchOf } = require('../utils/zod-patch');
const { v4: uuidv4 } = require('uuid');

const { authMiddleware } = require('../middleware/auth');
const { rbac }           = require('../middleware/rbac');
const { tenantModel, tenantContext } = require('../utils/tenant-model');
const { ok, created, E, parsePagination } = require('../utils/response');

const router = express.Router();

/* ── Validation ─────────────────────────────────────────────── */
const DeptSchema = z.object({
  name:        z.string().min(1).max(100).trim(),
  code:        z.string().min(1).max(20).trim().toUpperCase(),
  color:       z.string().regex(/^#[0-9A-Fa-f]{6}$/).optional().default('#6366F1'),
  hodId:       z.string().optional().nullable(),
  hodName:     z.string().optional().nullable(),
  description: z.string().max(500).optional(),
  order:       z.number().int().min(0).optional().default(0),
});

function _v(data) {
  const r = patchOf(DeptSchema).required({ name: true, code: true }).safeParse(data);
  return r.success ? { data: r.data } : { error: r.error.issues.map(i => i.message).join('; ') };
}

/* POST creates a row, so it runs the FULL schema: .default()s fire
   (color '#6366F1', order 0). _v (patchOf) strips defaults by design -
   right for PUT merges, wrong for creation (zod-4 reviewer #3). */
function _vCreate(data) {
  const r = DeptSchema.safeParse(data);
  return r.success ? { data: r.data } : { error: r.error.issues.map(i => i.message).join('; ') };
}

/* ── GET /api/departments — list all + embedded subject counts ─ */
router.get('/', authMiddleware, async (req, res) => { // rbac: intentionally open to every authenticated user — reference data
  try {
    const { schoolId } = req.jwtUser;
    const Dept    = tenantModel('departments', tenantContext(req));
    const Subject = tenantModel('subjects', tenantContext(req));

    const [depts, subjects] = await Promise.all([
      Dept.find({ schoolId, isActive: { $ne: false } })
          .sort({ order: 1, name: 1 }).limit(200).select('-__v').lean(),
      Subject.find({ schoolId, isActive: { $ne: false } })
             .select('departmentId').lean(),
    ]);

    // Embed subject count per department
    const counts = {};
    subjects.forEach(s => { counts[s.departmentId] = (counts[s.departmentId] || 0) + 1; });

    const result = depts.map(d => ({ ...d, subjectCount: counts[d.id] ?? 0 }));
    return ok(res, result);
  } catch (err) { console.error('[departments GET /]', err); return E.serverError(res); }
});

/* ── GET /api/departments/:id ──────────────────────────────── */
router.get('/:id', authMiddleware, async (req, res) => { // rbac: intentionally open to every authenticated user — reference data
  try {
    const { schoolId } = req.jwtUser;
    const doc = await tenantModel('departments', tenantContext(req)).findOne({ id: req.params.id, schoolId }).select('-__v').lean();
    if (!doc) return E.notFound(res, 'Department not found');
    return ok(res, doc);
  } catch (err) { console.error('[departments GET /:id]', err); return E.serverError(res); }
});

/* ── POST /api/departments — create ────────────────────────── */
// Uses the 'subjects' rbac key, not a separate 'departments' one — the
// registry's own subjects.create sub is literally labelled "Create
// Subject / Department" (server/config/moduleRegistry.js), and the
// sibling class-subjects.js/student-subjects.js routes already write
// under 'subjects'. 'departments' was never a registered module key
// (zero role_permissions grant anywhere, not even for admin), so this
// also fixes a real "nobody could ever manage departments" gap.
router.post('/', authMiddleware, rbac('subjects', 'create', 'create'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const { data, error } = _vCreate(req.body);
    if (error) return E.badRequest(res, error);

    const Dept = tenantModel('departments', tenantContext(req));
    const dup  = await Dept.findOne({ schoolId, code: data.code }).lean();
    // Re-adding a DELETED department (2026-11-17): delete only deactivates,
    // the code stays taken (index dept_school_code) and the department was
    // invisible, so admins hit "already exists" with nothing to fix. Bring
    // the same department back with the new details instead — subjects that
    // pointed at it reconnect, nothing is duplicated.
    if (dup && dup.isActive === false) {
      /* Restore merges into the EXISTING row: re-parse with _v (patchOf) so
         create-defaults (color/order from _vCreate) never clobber stored
         values the request omitted (adversarial review F3). */
      const { data: patchData } = _v(req.body);
      const restored = await Dept.findOneAndUpdate(
        { id: dup.id, schoolId },
        { ...patchData, isActive: true, updatedBy: userId },
        { new: true },
      ).lean();
      return ok(res, { ...restored, restored: true });
    }
    if (dup) return E.conflict(res, `Department code '${data.code}' already exists`);

    const doc = await Dept.create({
      ...data, id: uuidv4(), schoolId, isActive: true,
      createdBy: userId, updatedBy: userId,
    });
    return created(res, doc.toObject());
  } catch (err) { console.error('[departments POST /]', err); return E.serverError(res); }
});

/* ── PUT /api/departments/:id — update ─────────────────────── */
router.put('/:id', authMiddleware, rbac('subjects', 'update', 'edit'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const { data, error } = _v(req.body);
    if (error) return E.badRequest(res, error);

    // Code uniqueness (exclude self)
    if (data.code) {
      const conflict = await tenantModel('departments', tenantContext(req)).findOne({
        schoolId, code: data.code, id: { $ne: req.params.id },
      }).lean();
      if (conflict) return E.conflict(res, `Department code '${data.code}' already used`);
    }

    const doc = await tenantModel('departments', tenantContext(req)).findOneAndUpdate(
      { id: req.params.id, schoolId },
      { ...data, updatedBy: userId },
      { new: true },
    );
    if (!doc) return E.notFound(res, 'Department not found');
    return ok(res, doc.toObject());
  } catch (err) { console.error('[departments PUT /:id]', err); return E.serverError(res); }
});

/* ── DELETE /api/departments/:id — soft-delete ─────────────── */
router.delete('/:id', authMiddleware, rbac('subjects', 'delete', 'delete'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;

    // Block if subjects still active in this department
    const subjectCount = await tenantModel('subjects', tenantContext(req)).countDocuments({
      schoolId, departmentId: req.params.id, isActive: { $ne: false },
    });
    if (subjectCount > 0) {
      return E.badRequest(res, `Cannot delete — ${subjectCount} active subject(s) still in this department. Move or deactivate them first.`);
    }

    const doc = await tenantModel('departments', tenantContext(req)).findOneAndUpdate(
      { id: req.params.id, schoolId },
      { isActive: false, updatedBy: userId },
      { new: true },
    );
    if (!doc) return E.notFound(res, 'Department not found');
    return ok(res, { message: 'Department deactivated' });
  } catch (err) { console.error('[departments DELETE /:id]', err); return E.serverError(res); }
});

module.exports = router;
