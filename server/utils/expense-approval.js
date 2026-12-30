'use strict';
/* ============================================================
   Msingi — who approves an expense (v5.330.0)

   finance_config.approvalSteps: [{ assigneeType: 'role'|'user', assigneeValue, minAmount }]
   in the order the school wants them. A step applies to an expense of at least
   its amount, so "bursar for all, principal from 10,000" is two steps. No step
   that applies means no approval.

   expense.approval keeps its own copy of the steps, so changing the rules never
   changes what an expense already waiting needs:
     { steps, at, round, submittedBy, submittedAt, log: [{ round, step, by, byName, decision, note, at }] }

   Who may decide is worked out when it is asked, never stored:
   - the people the step names, who are active and can open Finance;
   - never whoever entered or last changed the expense, nor anyone who already
     approved an earlier step of it;
   - when that leaves nobody, an Admin, under the same two rules.
   ============================================================ */
const { _model } = require('./model');
const { tenantModel } = require('./tenant-model');
const { resolveStep } = require('./workflow-config');
const { effectivePerms, _loadPerms } = require('../middleware/rbac');
const { FAMILY_ROLES } = require('./family-finance');
const { SYSTEM_ROLES } = require('./role-validation');
const { createSystemMessage } = require('./notify-dispatch');

const ADMINS = ['admin', 'superadmin'];
const rolesOf = u => [...new Set([u.role, ...(u.roles || [])].filter(Boolean))];
const STAFF_ROLES = [...SYSTEM_ROLES].filter(r => !FAMILY_ROLES.has(r) && r !== 'superadmin');
const USER_FIELDS = 'id name email role roles';

const stepsFor = (rules, total) => (rules || []).filter(s => total >= (s.minAmount || 0));

async function _opensFinance(schoolId, u) {
  const roles = rolesOf(u);
  if (roles.some(r => ADMINS.includes(r))) return true;
  const perms = await effectivePerms({ jwtUser: { schoolId, userId: u.id, role: u.role, roles } });
  return perms === true || (Array.isArray(perms.finance) && perms.finance.includes('read'));
}
async function _keep(list, test) {
  const yes = await Promise.all(list.map(test));
  return list.filter((_, n) => yes[n]);
}

/** Everyone a step names who could act on it today. `seen` (a Map) saves asking again within one request. */
async function peopleAt(ctx, step, seen = new Map()) {
  const key = `${step.assigneeType}:${step.assigneeValue}`;
  if (!seen.has(key)) seen.set(key, _peopleAt(ctx, step));
  return seen.get(key);
}
async function _peopleAt(ctx, step) {
  const found = await resolveStep(ctx, ctx.schoolId, step);
  if (!found.length) return [];
  // resolveStep leaves out the second roles a person may hold, which their rights depend on.
  const full = await tenantModel('users', ctx).find({ schoolId: ctx.schoolId, id: { $in: found.map(u => u.id) } }).select(USER_FIELDS).lean();
  return _keep(full, u => _opensFinance(ctx.schoolId, u));
}

const _admins = ctx => tenantModel('users', ctx).find({ schoolId: ctx.schoolId, isActive: { $ne: false }, $or: [{ role: { $in: ADMINS } }, { roles: { $in: ADMINS } }] }).select(USER_FIELDS).lean();

/** { people, standIn } who may decide the step this expense is waiting at. */
async function decidersOf(ctx, expense, seen) {
  const a = expense.approval, step = a?.steps?.[a.at];
  if (expense.status !== 'pending' || !step) return { people: [], standIn: false };
  const barred = new Set([expense.createdBy, a.submittedBy, ...a.log.filter(l => l.round === a.round).map(l => l.by)]);
  const people = (await peopleAt(ctx, step, seen)).filter(u => !barred.has(u.id));
  return people.length ? { people, standIn: false } : { people: await standIns(ctx, barred), standIn: true };
}

/** Admins who step in when everyone a step names is barred from it. */
const standIns = async (ctx, barred) => (await _admins(ctx)).filter(u => !barred.has(u.id));

async function roleLabels(ctx) {
  const [school, custom] = await Promise.all([
    _model('schools').findOne({ id: ctx.schoolId }).select('roleLabels').lean(),
    tenantModel('custom_roles', ctx).find({ schoolId: ctx.schoolId }).select('key label').lean(),
  ]);
  const own = new Map(custom.map(r => [r.key, r.label]));
  return { custom, label: key => school?.roleLabels?.[key] || own.get(key) || (key === 'hr' ? 'HR' : key.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase())) };
}

/** Roles and people an Admin may put in a step: only those who can open Finance. */
async function approverOptions(ctx) {
  const { schoolId } = ctx;
  const [{ custom, label }, users] = await Promise.all([
    roleLabels(ctx),
    tenantModel('users', ctx).find({ schoolId, isActive: { $ne: false }, role: { $nin: [...FAMILY_ROLES] } }).select(USER_FIELDS).sort({ name: 1 }).lean(),
  ]);
  const keys = [...new Set([...STAFF_ROLES, ...custom.map(r => r.key)])];
  const roles = await _keep(keys, async k => k === 'admin' || ((await _loadPerms(schoolId, k)).finance || []).includes('read'));
  const people = await _keep(users, u => _opensFinance(schoolId, u));
  return {
    roles: roles.map(key => ({ key, label: label(key), people: users.filter(u => rolesOf(u).includes(key)).length })).sort((a, b) => a.label.localeCompare(b.label)),
    users: people.map(u => ({ id: u.id, name: u.name || u.email, role: label(u.role) })),
  };
}

/** Steps with the words to show for each, looked up now. */
async function labelled(ctx, steps) {
  if (!steps.length) return [];
  const ids = steps.filter(s => s.assigneeType === 'user').map(s => s.assigneeValue);
  const [{ label }, users] = await Promise.all([roleLabels(ctx), ids.length ? tenantModel('users', ctx).find({ schoolId: ctx.schoolId, id: { $in: ids } }).select('id name').lean() : []]);
  return steps.map(s => ({ ...s, label: s.assigneeType === 'role' ? label(s.assigneeValue) : users.find(u => u.id === s.assigneeValue)?.name || 'Someone who left' }));
}

/** Sends an expense for approval (again, when `previous` is given), or null when none is needed. */
async function startApproval(ctx, rules, total, userId, previous = null) {
  const steps = await labelled(ctx, stepsFor(rules, total).map(({ assigneeType, assigneeValue, minAmount }) => ({ assigneeType, assigneeValue, minAmount: minAmount || 0 })));
  if (!steps.length) return null;
  return { steps, at: 0, round: (previous?.round || 0) + 1, submittedBy: userId, submittedAt: new Date().toISOString(), log: previous?.log || [] };
}

/** Best effort: a message that cannot be sent never stops the approval itself. */
async function tell(ctx, userIds, senderId, subject, body) {
  for (const recipientUserId of new Set(userIds.filter(id => id && id !== senderId))) {
    try {
      await createSystemMessage({ ctx, schoolId: ctx.schoolId, eventKey: 'expense_approval', senderId, recipientUserId, subject, body, coalesceKey: `expense_approval:${recipientUserId}:${subject}` });
    } catch (err) { console.error('[expense approval message]', err.message); }
  }
}

module.exports = { stepsFor, peopleAt, decidersOf, standIns, approverOptions, labelled, startApproval, tell };
