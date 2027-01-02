/* ============================================================
   Msingi — /api/staff-growth  Expectations and growth (v5.358.0)

   My Growth, My Team, and People & Growth. Nothing here is scored, ranked or sent
   to anyone. 403 while the school has Staff Performance & Development off.
     yourself / your line manager   by a real link (utils/staff-growth.js)
     staff_performance__frameworks  write and publish role expectations
     staff_performance__people      progress by group; open one record, with a reason
     staff_performance__recognition see all recognition; recognise anyone
   Every change answers with the fresh record, so a screen need not open it again:
   each opening of someone else's record is kept in the audit trail.
   ============================================================ */
'use strict';
const express = require('express');
const { z } = require('zod');
const { v4: uuidv4 } = require('uuid');

const { authMiddleware } = require('../middleware/auth');
const { moduleGate } = require('../middleware/module-gate');
const { planGate } = require('../middleware/plan');
const { adminOrSub } = require('../middleware/explicit-sub');
const { hasExplicitSubGrant } = require('../middleware/rbac');
const { tenantModel, tenantContext } = require('../utils/tenant-model');
const { ok, E } = require('../utils/response');
const { _model } = require('../utils/model');
const { together } = require('../utils/invoice-settle');
const { parse, changed, text, Day, PastDay, Reason, version, today, isAdmin } = require('../utils/finance-kit');
const AuditService = require('../services/audit');
const { requireStaffPerformance, staffKey, staffName, isWorking } = require('../utils/staff-performance');
const { COLLECTIONS: C, myStaff, byKey, link, fits, published, growthRecord } = require('../utils/staff-growth');
const { SOURCES, KEYS: RECORDS, recordsFor } = require('../utils/staff-records');
const STARTERS = require('../config/starter-frameworks');

const router = express.Router();
router.use(authMiddleware, planGate('staff_performance'), moduleGate('hr'), requireStaffPerformance);

/* ── Shapes ─────────────────────────────────────────────────── */
const line = (max, msg = 'Write a few words') => z.string().trim().min(2, msg).max(max);
const Id = z.string().min(1).max(100);
const KINDS = ['achievement', 'strength', 'good_practice', 'contribution', 'thanks'];
const SUPPORT = ['training', 'time', 'equipment', 'coaching', 'mentor'];
const Recognition = z.object({ kind: z.enum(KINDS), text: line(500), date: PastDay });
const Objective = z.object({ title: line(200), measure: text(500).default(''), dueDate: Day.nullish(), expectation: z.object({ frameworkId: Id, itemId: Id }).nullish() });
const Goal = z.object({ title: line(200), kind: z.enum(['skill', 'qualification', 'role', 'strength']), targetDate: Day.nullish() });
const Support = z.object({ what: line(300), kind: z.enum(SUPPORT), dueDate: Day.nullish() });
const Action = z.object({ id: Id.nullish(), text: line(300), who: z.enum(['employee', 'manager']), done: z.boolean().default(false) });
const CheckIn = z.discriminatedUnion('status', [
  z.object({ status: z.literal('planned'), date: Day }),
  z.object({ status: z.literal('held'), date: PastDay, notes: line(2000), actions: z.array(Action).max(20).default([]) }),
]);
const Framework = z.object({
  name: line(100, 'Give it a name'), checkInWeeks: z.number().int().min(1).max(52).nullable(),
  staffTypes: z.array(Id).max(60).default([]), responsibilities: z.array(Id).max(60).default([]), records: z.array(z.enum(RECORDS)).max(RECORDS.length).default([]),
  areas: z.array(z.object({
    id: Id.nullish(), name: line(100, 'Name each area'),
    items: z.array(z.object({ id: Id.nullish(), title: line(200, 'Say what is expected'), kind: z.enum(['counted', 'described', 'growth']), outcome: text(500).default('') })).min(1, 'Each area needs an expectation').max(20),
  })).min(1, 'Add at least one area').max(12),
});
const V = z.object({ v: version });

/* ── Shared ─────────────────────────────────────────────────── */
const handle = (label, fn) => async (req, res) => {
  try { await fn(req, res, tenantContext(req)); }
  catch (err) { console.error(`[staff-growth ${label}]`, err); if (!res.headersSent) E.serverError(res); }
};
const log = (req, action, target, details) => AuditService.log({ action: `staff_performance.${action}`, actor: req.jwtUser, schoolId: req.jwtUser.schoolId, target, details, req });
const about = person => ({ type: 'teacher', id: staffKey(person), label: staffName(person) });
const now = () => new Date().toISOString();
const stamp = (req, l) => ({ by: req.jwtUser.userId, byName: staffName(l.me), as: l.as, at: now() });
const answer = async (req, res, ctx, person) => ok(res, await growthRecord(ctx, req.jwtUser.schoolId, person));

/** A handler for yourself or your line manager. `only` narrows it to one of them. */
const onPerson = (label, fn, only) => handle(label, async (req, res, ctx) => {
  const l = await link(req, ctx, req.params.id);
  if (!l) return E.notFound(res, 'Staff member not found');
  if (only && l.as !== only) return E.forbidden(res, only === 'manager' ? 'Only the line manager can do this' : 'Only this person can do this');
  return fn(req, res, ctx, l);
});
/** Changes one record of this person, only over the version that was on screen. */
async function change(req, res, ctx, l, col, id, v, update, filter = {}) {
  const M = tenantModel(col, ctx), key = { id, staffId: staffKey(l.person) };
  const r = await M.updateOne({ ...key, _v: v, ...filter }, { ...update, $set: { ...update.$set, updatedAt: now() }, $inc: { _v: 1 } });
  if (r.matchedCount) return answer(req, res, ctx, l.person);
  return (await M.countDocuments(key)) ? changed(res) : E.notFound(res, 'This is no longer here');
}
const add = (ctx, l, col, doc) => tenantModel(col, ctx).create({ id: uuidv4(), schoolId: ctx.schoolId, staffId: staffKey(l.person), _v: 1, createdAt: now(), ...doc });
const one = (ctx, l, col, id) => tenantModel(col, ctx).findOne({ id, staffId: staffKey(l.person) }).lean();

/* ── Which pages are mine ───────────────────────────────────── */
router.get('/me', /* rbac: dynamic, answers only about the person asking */ handle('GET /me', async (req, res, ctx) => {
  const me = await myStaff(req, ctx);
  const reports = me ? (await tenantModel('teachers', ctx).find({ lineManagerId: staffKey(me) }).select('status deletedAt').lean()).filter(isWorking).length : 0;
  return ok(res, { staffId: me ? staffKey(me) : null, reports });
}));

router.get('/mine', /* rbac: dynamic, only the person's own record */ handle('GET /mine', async (req, res, ctx) => {
  const me = await myStaff(req, ctx);
  return me ? answer(req, res, ctx, me) : E.notFound(res, 'Your login has no staff record. Ask HR to link it.');
}));

/* ── My Team: direct reports only, in name order, nothing compared ── */
router.get('/team', /* rbac: dynamic, only the asker's direct reports */ handle('GET /team', async (req, res, ctx) => {
  const me = await myStaff(req, ctx);
  if (!me) return ok(res, []);
  const people = (await tenantModel('teachers', ctx).find({ lineManagerId: staffKey(me) }).lean()).filter(isWorking);
  const q = { staffId: { $in: people.map(staffKey) } };
  const [checkins, plans, objectives, frameworks] = await Promise.all([
    tenantModel(C.checkins, ctx).find(q).select('staffId status date').lean(), tenantModel(C.plans, ctx).find({ ...q, 'support.deliveredAt': null }).lean(),
    tenantModel(C.objectives, ctx).find({ ...q, status: 'proposed', proposedBy: 'employee' }).select('staffId').lean(), published(ctx),
  ]);
  return ok(res, people.map(p => {
    const id = staffKey(p), mine = r => r.staffId === id, dates = s => checkins.filter(c => mine(c) && c.status === s).map(c => c.date).sort();
    const last = dates('held').at(-1) ?? null, next = dates('planned')[0] ?? null;
    const weeks = Math.min(...frameworks.filter(f => fits(f, p) && f.checkInWeeks).map(f => f.checkInWeeks));
    return {
      id, name: staffName(p), staffType: p.staffType || null, last, next,
      // Only where the school set how often to talk, and someone has not been spoken with in that time.
      due: !next && Number.isFinite(weeks) && (!last || Date.now() - Date.parse(last) > weeks * 7 * 864e5),
      toAgree: objectives.filter(mine).length,
      support: plans.filter(mine).flatMap(g => (g.support || []).filter(s => !s.deliveredAt).map(s => ({ goalId: g.id, goal: g.title, id: s.id, what: s.what, dueDate: s.dueDate }))),
    };
  }).sort((a, b) => a.name.localeCompare(b.name)));
}));

router.get('/people/:id', /* rbac: dynamic, self or line manager (link) */ onPerson('GET /people/:id', async (req, res, ctx, l) => {
  if (l.as === 'manager') log(req, 'record_opened', about(l.person), { as: 'line manager' });
  return answer(req, res, ctx, l.person);
}));

/* ── Objectives: one side proposes, the other agrees ────────── */
const _expectation = async (ctx, l, picked) => {
  if (!picked) return null;
  const f = (await published(ctx)).find(x => x.id === picked.frameworkId && fits(x, l.person));
  const item = f?.areas.flatMap(a => a.items).find(i => i.id === picked.itemId);
  return item ? { frameworkId: f.id, version: f.version, itemId: item.id, title: item.title } : undefined;
};
router.post('/people/:id/objectives', /* rbac: dynamic, self or line manager (link) */ onPerson('POST objective', async (req, res, ctx, l) => {
  const d = parse(Objective, req.body, res);
  if (!d) return;
  const expectation = await _expectation(ctx, l, d.expectation);
  if (expectation === undefined) return E.badRequest(res, 'That expectation has changed. Open the page again.');
  await add(ctx, l, C.objectives, { ...d, dueDate: d.dueDate ?? null, expectation, status: 'proposed', proposedBy: l.as, proposed: stamp(req, l), agreed: null, progress: [] });
  return answer(req, res, ctx, l.person);
}));
router.put('/people/:id/objectives/:rid', /* rbac: dynamic, self or line manager (link) */ onPerson('PUT objective', async (req, res, ctx, l) => {
  const d = parse(Objective.omit({ expectation: true }).extend({ v: version }), req.body, res);
  if (!d) return;
  // Changing what was agreed needs the other person's agreement again.
  return change(req, res, ctx, l, C.objectives, req.params.rid, d.v, { $set: { title: d.title, measure: d.measure, dueDate: d.dueDate ?? null, status: 'proposed', proposedBy: l.as, proposed: stamp(req, l), agreed: null } }, { status: { $in: ['proposed', 'agreed'] } });
}));
router.post('/people/:id/objectives/:rid/agree', /* rbac: dynamic, the side that did not propose it */ onPerson('agree objective', async (req, res, ctx, l) => {
  const d = parse(V.extend({ inPerson: z.boolean().default(false) }), req.body, res);
  if (!d) return;
  const o = await one(ctx, l, C.objectives, req.params.rid);
  if (!o) return E.notFound(res, 'This objective is no longer here');
  if (o.proposedBy === l.as) {
    // Someone without a login agrees in the conversation, and the manager records it.
    const { person } = await growthRecord(ctx, req.jwtUser.schoolId, l.person);
    if (!(d.inPerson && l.as === 'manager' && !person.hasLogin)) return E.forbidden(res, l.as === 'manager' ? 'This person agrees it themselves, in My Growth' : 'Your line manager agrees this one');
  }
  return change(req, res, ctx, l, C.objectives, o.id, d.v, { $set: { status: 'agreed', agreed: { ...stamp(req, l), inPerson: o.proposedBy === l.as } } }, { status: 'proposed' });
}));
router.post('/people/:id/objectives/:rid/progress', /* rbac: dynamic, self or line manager (link) */ onPerson('objective progress', async (req, res, ctx, l) => {
  const d = parse(V.extend({ text: line(500), status: z.enum(['agreed', 'done', 'dropped']).nullish() }), req.body, res);
  if (!d) return;
  // A proposal can only be dropped; "done" and notes need it agreed first.
  const filter = d.status === 'dropped' ? { status: { $in: ['proposed', 'agreed'] } } : d.status === 'agreed' ? { status: { $in: ['agreed', 'done'] } } : { status: 'agreed' };
  return change(req, res, ctx, l, C.objectives, req.params.rid, d.v, { $push: { progress: { ...stamp(req, l), text: d.text, status: d.status ?? null } }, ...(d.status ? { $set: { status: d.status } } : {}) }, filter);
}));

/* ── Development goals, and support the school promises ─────── */
router.post('/people/:id/goals', /* rbac: dynamic, self or line manager (link) */ onPerson('POST goal', async (req, res, ctx, l) => {
  const d = parse(Goal, req.body, res);
  if (!d) return;
  await add(ctx, l, C.plans, { ...d, targetDate: d.targetDate ?? null, type: 'goal', status: 'active', created: stamp(req, l), progress: [], support: [] });
  return answer(req, res, ctx, l.person);
}));
router.put('/people/:id/goals/:rid', /* rbac: dynamic, self or line manager (link) */ onPerson('PUT goal', async (req, res, ctx, l) => {
  const d = parse(Goal.extend({ v: version }), req.body, res);
  return d && change(req, res, ctx, l, C.plans, req.params.rid, d.v, { $set: { title: d.title, kind: d.kind, targetDate: d.targetDate ?? null } });
}));
router.post('/people/:id/goals/:rid/progress', /* rbac: dynamic, self or line manager (link) */ onPerson('goal progress', async (req, res, ctx, l) => {
  const d = parse(V.extend({ text: line(500), status: z.enum(['active', 'done', 'paused']).nullish() }), req.body, res);
  return d && change(req, res, ctx, l, C.plans, req.params.rid, d.v, { $push: { progress: { ...stamp(req, l), text: d.text, status: d.status ?? null } }, ...(d.status ? { $set: { status: d.status } } : {}) });
}));
router.post('/people/:id/goals/:rid/support', /* rbac: dynamic, line manager only (link) */ onPerson('POST support', async (req, res, ctx, l) => {
  const d = parse(Support.extend({ v: version }), req.body, res);
  return d && change(req, res, ctx, l, C.plans, req.params.rid, d.v, { $push: { support: { id: uuidv4(), what: d.what, kind: d.kind, dueDate: d.dueDate ?? null, promised: stamp(req, l), deliveredAt: null } } });
}, 'manager'));
router.post('/people/:id/goals/:rid/support/:sid', /* rbac: dynamic, line manager only (link) */ onPerson('support delivered', async (req, res, ctx, l) => {
  const d = parse(V.extend({ delivered: z.boolean() }), req.body, res);
  return d && change(req, res, ctx, l, C.plans, req.params.rid, d.v, { $set: { 'support.$.deliveredAt': d.delivered ? now() : null, 'support.$.deliveredBy': d.delivered ? req.jwtUser.userId : null } }, { 'support.id': req.params.sid });
}, 'manager'));

/* ── Check-ins: the manager's note, open to the employee ────── */
const _actions = (list, before = []) => list.map(a => ({ id: before.some(b => b.id === a.id) ? a.id : uuidv4(), text: a.text, who: a.who, done: a.done }));
const _checkin = d => (d.status === 'planned' ? { status: 'planned', date: d.date } : { status: 'held', date: d.date, notes: d.notes });
router.post('/people/:id/checkins', /* rbac: dynamic, line manager only (link) */ onPerson('POST checkin', async (req, res, ctx, l) => {
  const d = parse(CheckIn, req.body, res);
  if (!d) return;
  if (d.status === 'planned' && d.date < today()) return E.badRequest(res, 'Choose today or a later day');
  await add(ctx, l, C.checkins, { ..._checkin(d), actions: _actions(d.actions ?? []), created: stamp(req, l), employeeView: null, earlier: [] });
  return answer(req, res, ctx, l.person);
}, 'manager'));
router.put('/people/:id/checkins/:rid', /* rbac: dynamic, line manager only (link) */ onPerson('PUT checkin', async (req, res, ctx, l) => {
  const d = parse(CheckIn, req.body, res), v = d && parse(V, req.body, res);
  if (!v) return;
  const c = await one(ctx, l, C.checkins, req.params.rid);
  if (!c) return E.notFound(res, 'This check-in is no longer here');
  if (c.status === 'held' && d.status === 'planned') return E.badRequest(res, 'This conversation has already happened');
  // The employee may have read the first wording, so it is kept beside the new one.
  const reworded = c.status === 'held' && c.notes !== d.notes;
  return change(req, res, ctx, l, C.checkins, c.id, v.v, { $set: { ..._checkin(d), actions: _actions(d.actions ?? [], c.actions) }, ...(reworded ? { $push: { earlier: { ...stamp(req, l), notes: c.notes } } } : {}) });
}, 'manager'));
router.delete('/people/:id/checkins/:rid', /* rbac: dynamic, line manager only (link) */ onPerson('DELETE checkin', async (req, res, ctx, l) => {
  // Only a plan can be cancelled. What was said stays.
  const r = await tenantModel(C.checkins, ctx).deleteOne({ id: req.params.rid, staffId: staffKey(l.person), status: 'planned' });
  return r.deletedCount ? answer(req, res, ctx, l.person) : E.badRequest(res, 'Only a planned check-in can be cancelled');
}, 'manager'));
router.post('/people/:id/checkins/:rid/view', /* rbac: dynamic, the employee only (link) */ onPerson('checkin view', async (req, res, ctx, l) => {
  const d = parse(V.extend({ text: text(1000) }), req.body, res);
  return d && change(req, res, ctx, l, C.checkins, req.params.rid, d.v, { $set: { employeeView: d.text ? { text: d.text, at: now() } : null } }, { status: 'held' });
}, 'employee'));
router.post('/people/:id/checkins/:rid/actions/:aid', /* rbac: dynamic, self or line manager (link) */ onPerson('checkin action', async (req, res, ctx, l) => {
  const d = parse(V.extend({ done: z.boolean() }), req.body, res);
  return d && change(req, res, ctx, l, C.checkins, req.params.rid, d.v, { $set: { 'actions.$.done': d.done } }, { 'actions.id': req.params.aid });
}));

/* ── Recognition: never scored ──────────────────────────────── */
const _anyone = (req, action) => (isAdmin(req.jwtUser) ? true : hasExplicitSubGrant(req, 'staff_performance', 'recognition', action));
router.post('/people/:id/recognition', /* rbac: dynamic, self, line manager, or staff_performance__recognition */ handle('POST recognition', async (req, res, ctx) => {
  const d = parse(Recognition, req.body, res);
  if (!d) return;
  let l = await link(req, ctx, req.params.id);
  if (!l && await _anyone(req, 'update')) {
    const person = await byKey(ctx, req.params.id);
    const user = person && isWorking(person) ? await tenantModel('users', ctx).findOne({ id: req.jwtUser.userId }).select('name').lean() : null;
    if (user) l = { person, as: 'school', me: { firstName: user.name } };
  }
  if (!l) return E.notFound(res, 'Staff member not found');
  if (l.as === 'employee' && d.kind === 'thanks') return E.badRequest(res, 'Choose achievement, strength, good practice or contribution');
  await add(ctx, l, C.recognition, { ...d, given: stamp(req, l) });
  // Someone recognising a colleague is not shown the rest of that colleague's record.
  return l.as === 'school' ? ok(res, { saved: true }) : answer(req, res, ctx, l.person);
}));
router.delete('/recognition/:rid', /* rbac: dynamic, only whoever wrote it, or an Admin */ handle('DELETE recognition', async (req, res, ctx) => {
  const r = await tenantModel(C.recognition, ctx).findOneAndDelete({ id: req.params.rid, ...(isAdmin(req.jwtUser) ? {} : { 'given.by': req.jwtUser.userId }) }).lean();
  if (!r) return E.notFound(res, 'Only the person who wrote this can remove it');
  log(req, 'recognition_removed', { type: 'teacher', id: r.staffId, label: r.kind });
  return ok(res, { removed: true });
}));
router.get('/recognition', adminOrSub('staff_performance', 'recognition', 'read'), handle('GET /recognition', async (req, res, ctx) => {
  const [rows, staff] = await Promise.all([tenantModel(C.recognition, ctx).find({}).sort({ date: -1, createdAt: -1 }).limit(200).lean(), tenantModel('teachers', ctx).find({}).select('id title firstName lastName email status deletedAt').lean()]);
  const people = new Map(staff.map(t => [staffKey(t), t]));
  return ok(res, {
    items: rows.map(r => ({ id: r.id, kind: r.kind, text: r.text, date: r.date, byName: r.given.byName, mine: r.given.by === req.jwtUser.userId, own: r.given.as === 'employee', name: people.has(r.staffId) ? staffName(people.get(r.staffId)) : 'Former staff member' })),
    people: staff.filter(isWorking).map(t => ({ id: staffKey(t), name: staffName(t) })).sort((a, b) => a.name.localeCompare(b.name)),
  });
}));

/* ── Role expectations ──────────────────────────────────────── */
const _ids = (d, before = []) => {
  const known = new Set(before.flatMap(a => [a.id, ...a.items.map(i => i.id)]));
  const id = x => (x && known.delete(x) ? x : uuidv4());
  return d.areas.map(a => ({ id: id(a.id), name: a.name, items: a.items.map(i => ({ id: id(i.id), title: i.title, kind: i.kind, outcome: i.outcome })) }));
};
const _clean = ({ _id, __v, schoolId, ...d }) => d;
router.get('/frameworks', adminOrSub('staff_performance', 'frameworks', 'read'), handle('GET /frameworks', async (req, res, ctx) => {
  const rows = await tenantModel('perf_frameworks', ctx).find({ status: { $in: ['draft', 'published'] } }).sort({ name: 1, version: -1 }).lean();
  const typesInUse = (await tenantModel('teachers', ctx).distinct('staffType')).filter(Boolean);
  return ok(res, { items: rows.map(_clean), starters: STARTERS, typesInUse, records: RECORDS.map(key => ({ key, title: SOURCES[key].title, shows: SOURCES[key].shows, not: SOURCES[key].not })) });
}));
router.post('/frameworks', adminOrSub('staff_performance', 'frameworks', 'update'), handle('POST /frameworks', async (req, res, ctx) => {
  const d = parse(Framework, req.body, res);
  if (!d) return;
  const doc = { ...d, id: uuidv4(), schoolId: ctx.schoolId, key: uuidv4(), version: 1, status: 'draft', areas: _ids(d), _v: 1, createdAt: now(), createdBy: req.jwtUser.userId };
  await tenantModel('perf_frameworks', ctx).create(doc);
  return ok(res, _clean(doc));
}));
const onFramework = (label, fn) => handle(label, async (req, res, ctx) => {
  const d = parse(V, req.method === 'DELETE' ? { v: Number(req.query.v) } : req.body, res);
  if (!d) return;
  const M = tenantModel('perf_frameworks', ctx), f = await M.findOne({ id: req.params.fid }).lean();
  if (!f) return E.notFound(res, 'These expectations are no longer here');
  return f._v === d.v ? fn(req, res, ctx, f, M) : changed(res);
});
router.put('/frameworks/:fid', adminOrSub('staff_performance', 'frameworks', 'update'), onFramework('PUT /frameworks/:fid', async (req, res, ctx, f, M) => {
  const d = parse(Framework, req.body, res);
  if (!d) return;
  if (f.status !== 'draft') return E.badRequest(res, 'Published expectations are changed through a new version');
  const r = await M.updateOne({ id: f.id, _v: f._v, status: 'draft' }, { $set: { ...d, areas: _ids(d, f.areas), updatedAt: now() }, $inc: { _v: 1 } });
  return r.matchedCount ? ok(res, { id: f.id, v: f._v + 1 }) : changed(res);
}));
router.post('/frameworks/:fid/publish', adminOrSub('staff_performance', 'frameworks', 'update'), onFramework('publish', async (req, res, ctx, f, M) => {
  if (f.status !== 'draft') return E.badRequest(res, 'This version is already published');
  if (!f.staffTypes.length && !f.responsibilities.length) return E.badRequest(res, 'Choose who this is for before publishing');
  // One set per staff type or responsibility, so nobody is given two answers to the same question.
  const other = (await published(ctx)).find(p => p.key !== f.key && (p.staffTypes.some(t => f.staffTypes.includes(t)) || p.responsibilities.some(t => f.responsibilities.includes(t))));
  if (other) return E.badRequest(res, `"${other.name}" is already published for one of these groups. Remove that group from one of them first.`);
  const done = await together(async session => {
    await M.updateMany({ key: f.key, status: 'published' }, { $set: { status: 'retired', retiredAt: now() }, $inc: { _v: 1 } }, { session });
    const r = await M.updateOne({ id: f.id, _v: f._v, status: 'draft' }, { $set: { status: 'published', publishedAt: now(), publishedBy: req.jwtUser.userId }, $inc: { _v: 1 } }, { session });
    if (!r.matchedCount) throw Object.assign(new Error('changed meanwhile'), { changed: true });
    return true;
  }).catch(err => { if (err.changed) return false; throw err; });
  if (!done) return changed(res);
  log(req, 'expectations_published', { type: 'perf_framework', id: f.id, label: f.name }, { version: f.version });
  return ok(res, { id: f.id });
}));
router.post('/frameworks/:fid/revise', adminOrSub('staff_performance', 'frameworks', 'update'), onFramework('revise', async (req, res, ctx, f, M) => {
  if (f.status !== 'published') return E.badRequest(res, 'Only published expectations need a new version');
  const draft = await M.findOne({ key: f.key, status: 'draft' }).lean();
  if (draft) return ok(res, _clean(draft));
  const { _id, __v, publishedAt, publishedBy, updatedAt, ...rest } = f;
  const doc = { ...rest, id: uuidv4(), version: f.version + 1, status: 'draft', _v: 1, createdAt: now(), createdBy: req.jwtUser.userId };
  try { await M.create(doc); }
  catch (err) { if (err?.code === 11000) return changed(res); throw err; } // someone else just started it
  return ok(res, _clean(doc));
}));
router.delete('/frameworks/:fid', adminOrSub('staff_performance', 'frameworks', 'update'), onFramework('DELETE /frameworks/:fid', async (req, res, ctx, f, M) => {
  // A draft goes. A published set is withdrawn and kept, because objectives refer to it.
  const at = { id: f.id, _v: f._v };
  const n = f.status === 'draft' ? (await M.deleteOne(at)).deletedCount : (await M.updateOne(at, { $set: { status: 'retired', retiredAt: now() }, $inc: { _v: 1 } })).matchedCount;
  if (!n) return changed(res);
  log(req, f.status === 'draft' ? 'expectations_draft_deleted' : 'expectations_withdrawn', { type: 'perf_framework', id: f.id, label: f.name });
  return ok(res, { removed: true });
}));

/* ── Records by role (v5.359.0) ─────────────────────────────── */
const Period = z.string().max(120).optional();
const _records = async (req, res, ctx, person, key, endedOnly) => {
  const r = await recordsFor(ctx, req.jwtUser.schoolId, person, { key, endedOnly });
  return r ? ok(res, r) : E.notFound(res, 'This term is not available yet');
};
// You see a term as it goes. Your line manager sees it once it is over, so nobody is watched day by day.
router.get('/people/:id/records', /* rbac: yourself or your line manager, checked in onPerson */ onPerson('GET /people/:id/records', async (req, res, ctx, l) => {
  const d = parse(z.object({ period: Period }), req.query, res);
  if (!d) return;
  if (l.as === 'manager') await log(req, 'records_opened', about(l.person), { as: 'manager', period: d.period ?? 'latest' });
  return _records(req, res, ctx, l.person, d.period, l.as === 'manager');
}));
router.post('/people/:id/open/records', adminOrSub('staff_performance', 'people', 'read'), handle('open records with a reason', async (req, res, ctx) => {
  const d = parse(z.object({ reason: Reason, period: Period }), req.body, res);
  if (!d) return;
  const person = await byKey(ctx, req.params.id);
  if (!person) return E.notFound(res, 'Staff member not found');
  await log(req, 'records_opened', about(person), { as: 'people and growth', reason: d.reason, period: d.period ?? 'latest' });
  return _records(req, res, ctx, person, d.period, true);
}));

/* From which day each record can be relied on, and which driver is which staff member. */
router.get('/records-setup', adminOrSub('staff_performance', 'frameworks', 'read'), handle('GET /records-setup', async (req, res, ctx) => {
  const [school, staff, drivers] = await Promise.all([
    _model('schools').findOne({ id: ctx.schoolId }).select('staffPerformance').lean(), tenantModel('teachers', ctx).find({}).lean(),
    tenantModel('transport_drivers', ctx).find({ status: { $ne: 'left' } }).select('id name staffId').sort({ name: 1 }).lean(),
  ]);
  const starts = school?.staffPerformance?.records || {};
  return ok(res, {
    sources: RECORDS.filter(k => SOURCES[k].dated).map(k => ({ key: k, title: SOURCES[k].title, shows: SOURCES[k].shows, start: starts[k] ?? null })),
    drivers: drivers.map(({ id, name, staffId }) => ({ id, name, staffId: staffId ?? null })),
    people: staff.filter(isWorking).map(t => ({ id: staffKey(t), name: staffName(t) })).sort((a, b) => a.name.localeCompare(b.name)),
  });
}));
router.put('/records-setup/starts/:key', adminOrSub('staff_performance', 'frameworks', 'update'), handle('PUT start', async (req, res, ctx) => {
  const d = parse(z.object({ start: Day.nullable() }), req.body, res), { key } = req.params;
  if (!d) return;
  if (!RECORDS.includes(key) || !SOURCES[key].dated) return E.notFound(res, 'This record has no start date');
  const at = `staffPerformance.records.${key}`;
  await _model('schools').updateOne({ id: ctx.schoolId }, d.start ? { $set: { [at]: d.start } } : { $unset: { [at]: '' } });
  log(req, 'record_start_changed', { type: 'staff_record_source', id: key, label: SOURCES[key].title }, { start: d.start });
  return ok(res, { saved: true });
}));
router.put('/records-setup/drivers/:driverId', adminOrSub('staff_performance', 'frameworks', 'update'), handle('PUT driver link', async (req, res, ctx) => {
  const d = parse(z.object({ staffId: Id.nullable() }), req.body, res);
  if (!d) return;
  const Drivers = tenantModel('transport_drivers', ctx), driver = await Drivers.findOne({ id: req.params.driverId }).lean();
  if (!driver) return E.notFound(res, 'Driver not found');
  const person = d.staffId ? await byKey(ctx, d.staffId) : null;
  if (d.staffId && !(person && isWorking(person))) return E.notFound(res, 'Staff member not found');
  const taken = person && await Drivers.findOne({ staffId: staffKey(person), id: { $ne: driver.id } }).lean();
  if (taken) return E.badRequest(res, `${staffName(person)} is already linked to the driver "${taken.name}"`);
  await Drivers.updateOne({ id: driver.id }, person ? { $set: { staffId: staffKey(person) } } : { $unset: { staffId: '' } });
  log(req, 'driver_linked', { type: 'driver', id: driver.id, label: driver.name }, { staffId: person ? staffKey(person) : null });
  return ok(res, { saved: true });
}));

/* ── People & Growth: how it is going, not who said what ────── */
const SMALL = 5, RECENT_DAYS = 90;
router.get('/overview', adminOrSub('staff_performance', 'people', 'read'), handle('GET /overview', async (req, res, ctx) => {
  const since = new Date(Date.now() - RECENT_DAYS * 864e5).toISOString().slice(0, 10);
  const [all, held, plans, frameworks, users] = await Promise.all([
    tenantModel('teachers', ctx).find({}).lean(), tenantModel(C.checkins, ctx).distinct('staffId', { status: 'held', date: { $gte: since } }),
    tenantModel(C.plans, ctx).find({ 'support.0': { $exists: true } }).select('staffId support').lean(), published(ctx),
    tenantModel('users', ctx).find({ isActive: { $ne: false } }).select('id email').lean(),
  ]);
  const staff = all.filter(isWorking).sort((a, b) => staffName(a).localeCompare(staffName(b)));
  const working = new Set(staff.map(staffKey)), spoken = new Set(held);
  const ids = new Set(users.flatMap(u => [u.id, String(u._id)])), mails = new Set(users.map(u => String(u.email || '').trim().toLowerCase()).filter(Boolean));
  const groups = new Map();
  for (const t of staff) { const k = t.staffType || ''; groups.set(k, [...(groups.get(k) || []), staffKey(t)]); }
  const waiting = plans.filter(p => working.has(p.staffId)).flatMap(p => p.support.filter(s => !s.deliveredAt).map(s => ({ staffId: p.staffId, kind: s.kind })));
  const names = f => staff.filter(f).map(staffName);
  return ok(res, {
    days: RECENT_DAYS, smallest: SMALL,
    // A group too small to hide one person says so instead of a figure.
    groups: [...groups].map(([staffType, keys]) => ({ staffType: staffType || null, people: keys.length, spoken: keys.length >= SMALL ? keys.filter(k => spoken.has(k)).length : null })),
    support: { waiting: waiting.length, kinds: new Set(waiting.map(w => w.staffId)).size >= SMALL ? Object.fromEntries(SUPPORT.map(k => [k, waiting.filter(w => w.kind === k).length])) : null },
    missing: {
      staffType: names(t => !t.staffType), lineManager: names(t => !t.lineManagerId || !working.has(t.lineManagerId)), department: names(t => !t.departmentId),
      login: names(t => !(ids.has(t.userId) || mails.has(String(t.email || '').trim().toLowerCase()))), expectations: names(t => !frameworks.some(f => fits(f, t))),
    },
    people: staff.map(t => ({ id: staffKey(t), name: staffName(t) })),
  });
}));
router.post('/people/:id/open', adminOrSub('staff_performance', 'people', 'read'), handle('open with a reason', async (req, res, ctx) => {
  const d = parse(z.object({ reason: Reason }), req.body, res);
  if (!d) return;
  const person = await byKey(ctx, req.params.id);
  if (!person) return E.notFound(res, 'Staff member not found');
  await log(req, 'record_opened', about(person), { as: 'people and growth', reason: d.reason });
  return answer(req, res, ctx, person);
}));

module.exports = router;
