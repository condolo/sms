/* ============================================================
   Msingi — /api/staff-performance  Foundations (v5.357.0)

   The school's switch, line managers, job descriptions and role history.
   Everything but the switch answers 403 while the school has it off.
   Permission row, strict, held by Admin: staff_performance__structure. A general
   HR tick never opens it. Rules live in utils/staff-performance.js.
   ============================================================ */
'use strict';
const express = require('express');
const { z } = require('zod');

const { authMiddleware } = require('../middleware/auth');
const { moduleGate } = require('../middleware/module-gate');
const { planGate } = require('../middleware/plan');
const { adminOrSub } = require('../middleware/explicit-sub');
const { _model } = require('../utils/model');
const { tenantModel, tenantContext } = require('../utils/tenant-model');
const { ok, fail, E } = require('../utils/response');
const { same } = require('../utils/edit-clash');
const { together } = require('../utils/invoice-settle');
const { staffRecordFor } = require('../utils/meeting-links');
const { parse, PastDay, isAdmin } = require('../utils/finance-kit');
const AuditService = require('../services/audit');
const {
  requireStaffPerformance, staffKey, staffName, findStaff, isWorking, historyRows, makesLoop,
} = require('../utils/staff-performance');

const router = express.Router();
router.use(authMiddleware, planGate('staff_performance'), moduleGate('hr'));
const ON = requireStaffPerformance;

const Id = z.string().min(1).max(100);
const ManagerSchema = z.object({
  // `was`: the manager on screen when the choice was made, so two people's changes never overwrite each other.
  staff: z.array(z.object({ id: Id, was: Id.nullable() })).min(1, 'Choose at least one person').max(200),
  lineManagerId: Id.nullable(),
  effectiveDate: PastDay.nullish(),
});
const JobSchema = z.object({ jobDescription: z.string().trim().max(5000), was: z.string().max(6000) });

const handle = (label, fn) => async (req, res) => {
  try { await fn(req, res, tenantContext(req)); }
  catch (err) { console.error(`[staff-performance ${label}]`, err); if (!res.headersSent) E.serverError(res); }
};
const log = (req, action, target, details) => AuditService.log({ action: `staff_performance.${action}`, actor: req.jwtUser, schoolId: req.jwtUser.schoolId, target, details, req });

/** The staff record of the person asking, or null. */
async function myStaffKey(req, ctx) {
  const { userId, schoolId } = req.jwtUser;
  const or = [{ id: userId }];
  if (/^[a-f\d]{24}$/i.test(userId)) or.push({ _id: userId });
  const user = await tenantModel('users', ctx).findOne({ $or: or }).select('id email').lean();
  return staffKey(await staffRecordFor(ctx, schoolId, user));
}

/* ── The switch ─────────────────────────────────────────────── */
router.put('/switch', /* rbac: dynamic, Admin only (checked first below) */ handle('PUT /switch', async (req, res) => {
  if (!isAdmin(req.jwtUser)) return E.forbidden(res, 'Only an Admin can switch this on or off');
  const data = parse(z.object({ enabled: z.boolean() }), req.body, res);
  if (!data) return;
  const { schoolId, userId } = req.jwtUser;
  await _model('schools').updateOne({ id: schoolId }, { $set: { 'staffPerformance.enabled': data.enabled, 'staffPerformance.changedAt': new Date().toISOString(), 'staffPerformance.changedBy': userId } });
  log(req, 'switched', { type: 'school', id: schoolId, label: 'Staff Performance & Development' }, { enabled: data.enabled });
  return ok(res, { enabled: data.enabled });
}));

/* ── Line managers ──────────────────────────────────────────── */
router.get('/structure', ON, adminOrSub('staff_performance', 'structure', 'read'), handle('GET /structure', async (req, res, ctx) => {
  const [all, departments] = await Promise.all([
    tenantModel('teachers', ctx).find({}).select('id title firstName lastName email staffType departmentId status deletedAt lineManagerId').lean(),
    tenantModel('departments', ctx).find({}).select('id name').lean(),
  ]);
  const people = new Map(all.map(t => [staffKey(t), t])), dept = new Map(departments.map(d => [d.id, d.name]));
  const rows = all.filter(isWorking).map(t => {
    const manager = t.lineManagerId ? people.get(t.lineManagerId) : null;
    return {
      id: staffKey(t), name: staffName(t), staffType: t.staffType || null, departmentName: dept.get(t.departmentId) ?? null,
      lineManagerId: t.lineManagerId || null, lineManagerName: manager ? staffName(manager) : null,
      managerLeft: !!t.lineManagerId && !(manager && isWorking(manager)),
    };
  }).sort((a, b) => a.name.localeCompare(b.name));
  return ok(res, rows);
}));

router.put('/line-manager', ON, adminOrSub('staff_performance', 'structure', 'update'), handle('PUT /line-manager', async (req, res, ctx) => {
  const data = parse(ManagerSchema, req.body, res);
  if (!data) return;
  const ids = data.staff.map(s => s.id);
  if (new Set(ids).size !== ids.length) return E.badRequest(res, 'The same person is listed twice');

  const Teachers = tenantModel('teachers', ctx);
  const all = await Teachers.find({}).select('id title firstName lastName email status deletedAt lineManagerId').lean();
  const people = new Map(all.map(t => [staffKey(t), t]));
  const chosen = data.staff.map(s => ({ ...s, doc: people.get(s.id) }));
  if (chosen.some(s => !s.doc || !isWorking(s.doc))) return E.notFound(res, 'One of these people is no longer on the staff list. Open the page again.');
  const manager = data.lineManagerId ? people.get(data.lineManagerId) : null;
  if (data.lineManagerId && !(manager && isWorking(manager))) return E.badRequest(res, 'Choose a line manager who currently works here');
  if (ids.includes(data.lineManagerId)) return E.badRequest(res, `${staffName(manager)} cannot be their own line manager`);
  if (makesLoop(all.map(t => ({ key: staffKey(t), lineManagerId: t.lineManagerId })), ids, data.lineManagerId)) {
    return E.badRequest(res, `${staffName(manager)} already reports to someone you chose, directly or through others. Change that first.`);
  }
  if (!isAdmin(req.jwtUser) && ids.includes(await myStaffKey(req, ctx))) return E.forbidden(res, 'You cannot choose your own line manager. Ask an Administrator.');
  const clash = () => fail(res, 'CHANGED', 'Someone else changed a line manager after you opened this page. Nothing was saved. Look again, then make your change.', 409);
  if (chosen.some(s => !same(s.doc.lineManagerId, s.was))) return clash();

  const todo = chosen.filter(s => !same(s.doc.lineManagerId, data.lineManagerId));
  const rows = (await Promise.all(todo.map(s => historyRows(ctx, s.doc, { lineManagerId: data.lineManagerId },
    { by: req.jwtUser.userId, source: 'line_managers', effectiveDate: data.effectiveDate ?? null })))).flat();
  // The change and its history are saved together, or not at all.
  const saved = !todo.length || await together(async session => {
    for (const s of todo) {
      const r = await Teachers.updateOne({ _id: s.doc._id, lineManagerId: s.doc.lineManagerId ?? null },
        { $set: { lineManagerId: data.lineManagerId, updatedBy: req.jwtUser.userId }, $inc: { _v: 1 } }, { session });
      if (!r.matchedCount) throw Object.assign(new Error('changed meanwhile'), { changed: true });
    }
    await tenantModel('staff_role_history', ctx).insertMany(rows, { session });
    return true;
  }).catch(err => { if (err.changed) return false; throw err; });
  if (!saved) return clash();
  for (const s of todo) log(req, 'line_manager_changed', { type: 'teacher', id: s.id, label: staffName(s.doc) }, { from: s.doc.lineManagerId ?? null, to: data.lineManagerId });
  return ok(res, { changed: todo.length });
}));

/* ── One person: job description and role history ───────────── */
router.get('/staff/:id', ON, adminOrSub('staff_performance', 'structure', 'read'), handle('GET /staff/:id', async (req, res, ctx) => {
  const t = await findStaff(ctx, req.params.id);
  if (!t) return E.notFound(res, 'Staff member not found');
  const history = await tenantModel('staff_role_history', ctx).find({ staffId: staffKey(t) }).sort({ changedAt: -1 }).limit(200).lean();
  const users = await tenantModel('users', ctx).find({ id: { $in: [...new Set(history.map(h => h.changedBy).filter(Boolean))] } }).select('id name').lean();
  const who = new Map(users.map(u => [u.id, u.name]));
  log(req, 'history_viewed', { type: 'teacher', id: staffKey(t), label: staffName(t) });
  return ok(res, {
    id: staffKey(t), name: staffName(t), jobDescription: t.jobDescription || '',
    history: history.map(({ _id, __v, schoolId, ...h }) => ({ ...h, changedByName: who.get(h.changedBy) ?? null })),
  });
}));

router.put('/staff/:id/job-description', ON, adminOrSub('staff_performance', 'structure', 'update'), handle('PUT /staff/:id/job-description', async (req, res, ctx) => {
  const data = parse(JobSchema, req.body, res);
  if (!data) return;
  const t = await findStaff(ctx, req.params.id);
  if (!t) return E.notFound(res, 'Staff member not found');
  const unchanged = same(t.jobDescription, data.was);
  const r = unchanged && await tenantModel('teachers', ctx).updateOne({ _id: t._id, jobDescription: t.jobDescription ?? null },
    { $set: { jobDescription: data.jobDescription, updatedBy: req.jwtUser.userId }, $inc: { _v: 1 } });
  if (!r || !r.matchedCount) return fail(res, 'CHANGED', 'Someone else changed this job description while you were writing. Yours was not saved.', 409);
  log(req, 'job_description_changed', { type: 'teacher', id: staffKey(t), label: staffName(t) });
  return ok(res, { jobDescription: data.jobDescription });
}));

module.exports = router;
