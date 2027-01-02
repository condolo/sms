'use strict';
/* ============================================================
   Msingi — My Growth and My Team: who may open what (v5.358.0)

   Access is a real link, not a role: yourself, or your line manager. HR (its own
   ticked row) and Admins may only LOOK, and must give a reason. Everyone else is
   told the person was not found.
   ============================================================ */
const { tenantModel } = require('./tenant-model');
const { staffRecordFor } = require('./meeting-links');
const { findStaffLogin } = require('./staff-removal');
const { FAMILY_ROLES } = require('./family-finance');
const { staffKey, staffName, isWorking } = require('./staff-performance');

const COLLECTIONS = { recognition: 'staff_recognition', objectives: 'perf_objectives', plans: 'staff_plans', checkins: 'staff_checkins' };

/** The working staff record of the person asking, or null (families, and staff who left). */
async function myStaff(req, ctx) {
  const { userId, schoolId, role, roles = [] } = req.jwtUser;
  if ([role, ...roles].filter(Boolean).every(r => FAMILY_ROLES.has(r))) return null;
  const or = [{ id: userId }];
  if (/^[a-f\d]{24}$/i.test(userId)) or.push({ _id: userId });
  const t = await staffRecordFor(ctx, schoolId, await tenantModel('users', ctx).findOne({ $or: or }).select('id email').lean());
  return t && isWorking(t) ? t : null;
}

async function byKey(ctx, key) {
  const Teachers = tenantModel('teachers', ctx);
  return (await Teachers.findOne({ id: key }).lean()) || (/^[a-f\d]{24}$/i.test(key) ? Teachers.findOne({ _id: key }).lean() : null);
}

/** { person, as: 'employee' | 'manager', me } or null. */
async function link(req, ctx, key) {
  const me = await myStaff(req, ctx);
  if (!me) return null;
  const mine = staffKey(me);
  if (key === mine) return { person: me, as: 'employee', me };
  const person = await byKey(ctx, key);
  return person && isWorking(person) && person.lineManagerId === mine ? { person, as: 'manager', me } : null;
}

/** The published role expectations that fit someone: their staff type, and any responsibility they hold. */
const fits = (f, t) => (!!t.staffType && f.staffTypes.includes(t.staffType)) || f.responsibilities.some(r => (t.extraRoles || []).includes(r));
const published = ctx => tenantModel('perf_frameworks', ctx).find({ status: 'published' }).sort({ name: 1 }).lean();

const tidy = ({ _id, __v, schoolId, staffId, ...d }) => d;

/** Everything recorded about one person. The same for everyone who may open it: nothing is kept from the employee. */
async function growthRecord(ctx, schoolId, person) {
  const staffId = staffKey(person);
  const find = (c, sort) => tenantModel(c, ctx).find({ staffId }).sort(sort).limit(200).lean();
  const [recognition, objectives, goals, checkins, frameworks, department, manager, login] = await Promise.all([
    find(COLLECTIONS.recognition, { date: -1, createdAt: -1 }), find(COLLECTIONS.objectives, { createdAt: -1 }),
    find(COLLECTIONS.plans, { createdAt: -1 }), find(COLLECTIONS.checkins, { date: -1 }), published(ctx),
    person.departmentId ? tenantModel('departments', ctx).findOne({ id: person.departmentId }).select('name').lean() : null,
    person.lineManagerId ? byKey(ctx, person.lineManagerId) : null, findStaffLogin(ctx, schoolId, person),
  ]);
  return {
    person: {
      id: staffId, name: staffName(person), staffType: person.staffType || null, departmentName: department?.name ?? null,
      jobDescription: person.jobDescription || '', lineManagerName: manager && isWorking(manager) ? staffName(manager) : null,
      hasLogin: !!login.user && login.user.isActive !== false,
    },
    expectations: frameworks.filter(f => fits(f, person)).map(f => ({ id: f.id, name: f.name, version: f.version, areas: f.areas, checkInWeeks: f.checkInWeeks })),
    recognition: recognition.map(tidy), objectives: objectives.map(tidy), goals: goals.map(tidy), checkins: checkins.map(tidy),
  };
}

module.exports = { COLLECTIONS, myStaff, byKey, link, fits, published, growthRecord };
