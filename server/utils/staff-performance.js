'use strict';
/* ============================================================
   Msingi — Staff Performance & Development: what every part shares (v5.357.0)

   OFF for every school until an Admin turns it on (schools.staffPerformance.enabled).
   While off, its routes answer 403, nothing is recorded and no screen shows it.
   Turning it off later hides it and keeps what was recorded.

   Every record of this module names a person by their STAFF RECORD (staffKey),
   because some staff have no login. For the staff record behind a login use
   staffRecordFor (utils/meeting-links.js).
   ============================================================ */
const mongoose = require('mongoose');
const { v4: uuidv4 } = require('uuid');
const { _model } = require('./model');
const { tenantModel } = require('./tenant-model');
const { same } = require('./edit-clash');
const { fail } = require('./response');

/* ── The switch ─────────────────────────────────────────────── */
const staffPerformanceEnabled = school => school?.staffPerformance?.enabled === true;
async function isStaffPerformance(schoolId) {
  return staffPerformanceEnabled(await _model('schools').findOne({ id: schoolId }).select('staffPerformance').lean());
}
/** Middleware, after authMiddleware. */
async function requireStaffPerformance(req, res, next) {
  try {
    if (await isStaffPerformance(req.jwtUser.schoolId)) return next();
    return fail(res, 'STAFF_PERFORMANCE_OFF', 'Staff Performance & Development is not switched on for this school. An Admin can switch it on in Settings → Modules.', 403);
  } catch (err) {
    console.error('[staff-performance]', err);
    return fail(res, 'SERVER_ERROR', 'Could not check whether this is switched on', 500);
  }
}

/* ── Who a record is about ──────────────────────────────────── */
/** A staff record's one key. Old records have no `id`, only Mongo's _id. */
const staffKey = t => (t ? t.id || (t._id && String(t._id)) || null : null);
const staffName = t => [t?.title, t?.firstName, t?.lastName].filter(Boolean).join(' ') || t?.email || 'Staff member';
const isOid = v => /^[a-f\d]{24}$/i.test(v);

/** The staff record for a stored id: the record's id, its _id, or the person's login id. */
async function findStaff(ctx, anyId) {
  if (typeof anyId !== 'string' || !anyId) return null;
  const Teachers = tenantModel('teachers', ctx);
  return (await Teachers.findOne({ id: anyId }).lean())
    || (isOid(anyId) ? await Teachers.findOne({ _id: new mongoose.Types.ObjectId(anyId) }).lean() : null)
    || Teachers.findOne({ userId: anyId }).lean();
}

/** People who have left are kept but are nobody's manager and need none. */
const isWorking = t => !t.deletedAt && !['inactive', 'terminated'].includes(t.status);

/* ── Role history ───────────────────────────────────────────── */
/* Only what the school approved to keep. Nothing personal (status, leave, pay) is here. */
const HISTORY_FIELDS = ['staffType', 'extraRoles', 'departmentId', 'contractType', 'lineManagerId'];
const _plain = v => (Array.isArray(v) ? [...v].sort() : v ?? null);

/** The history rows for what differs between a staff record before and after a save. */
async function historyRows(ctx, before, after, { by, source, effectiveDate = null }) {
  const fields = HISTORY_FIELDS.filter(f => Object.hasOwn(after, f) && !same(_plain(before[f]), _plain(after[f])));
  if (!fields.length) return [];
  // The names as they are today: a department or a manager may be gone when this is read.
  const label = async (field, id) => {
    if (!id) return null;
    if (field === 'lineManagerId') { const t = await findStaff(ctx, id); return t ? staffName(t) : null; }
    if (field === 'departmentId') return (await tenantModel('departments', ctx).findOne({ id }).select('name').lean())?.name ?? null;
    return null;
  };
  const changedAt = new Date().toISOString();
  return Promise.all(fields.map(async field => ({
    id: uuidv4(), schoolId: ctx.schoolId, staffId: staffKey(before), field,
    from: _plain(before[field]), to: _plain(after[field]),
    fromLabel: await label(field, before[field]), toLabel: await label(field, after[field]),
    effectiveDate, source, changedAt, changedBy: by ?? null,
  })));
}

/**
 * Keeps the history of a staff edit made elsewhere (the HR form, a login's role).
 * Never throws: the edit itself is already saved and must not be reported as failed.
 */
async function noteStaffChange(ctx, before, after, opts) {
  try {
    if (!before || !after || !(await isStaffPerformance(ctx.schoolId))) return;
    const rows = await historyRows(ctx, before, after, opts);
    if (rows.length) await tenantModel('staff_role_history', ctx).insertMany(rows);
  } catch (err) {
    console.error('[staff-performance] role history not recorded:', err.message);
  }
}

/* ── Leaving ────────────────────────────────────────────────── */
/** Is there anything here that must outlive the staff record? Asked whether or not the switch is on. */
async function hasPerformanceRecords(ctx, teacher) {
  const key = staffKey(teacher);
  const [history, manages, ...kept] = await Promise.all([
    tenantModel('staff_role_history', ctx).countDocuments({ staffId: key }),
    tenantModel('teachers', ctx).countDocuments({ lineManagerId: key }),
    tenantModel('perf_objectives', ctx).countDocuments({ staffId: key }),
    tenantModel('staff_plans', ctx).countDocuments({ staffId: key }),
    tenantModel('staff_checkins', ctx).countDocuments({ staffId: key }),
    tenantModel('staff_recognition', ctx).countDocuments({ staffId: key }),
  ]);
  return kept.some(n => n > 0) || history > 0 || manages > 0 || !!teacher.lineManagerId || !!teacher.jobDescription;
}

/** How many working staff still report to this person. 0 while switched off: nobody could move them. */
async function activeReports(ctx, teacher) {
  const rows = await tenantModel('teachers', ctx).find({ lineManagerId: staffKey(teacher) }).select('status deletedAt').lean();
  const n = rows.filter(isWorking).length;
  return n && await isStaffPerformance(ctx.schoolId) ? n : 0;
}

/** Would `managerId` end up under one of `staffIds`? `people` is the whole school's [{ key, lineManagerId }]. */
function makesLoop(people, staffIds, managerId) {
  const moving = new Set(staffIds), up = new Map(people.map(p => [p.key, p.lineManagerId]));
  const seen = new Set();
  for (let at = managerId; at && !seen.has(at); at = up.get(at)) {
    if (moving.has(at)) return true;
    seen.add(at);
  }
  return false;
}

module.exports = {
  staffPerformanceEnabled, isStaffPerformance, requireStaffPerformance,
  staffKey, staffName, findStaff, isWorking,
  HISTORY_FIELDS, historyRows, noteStaffChange, hasPerformanceRecords, activeReports, makesLoop,
};
