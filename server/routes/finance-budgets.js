/* ============================================================
   Msingi — /api/finance  Budgets (v5.331.0)

   Answers 403 until the school switches full finance on (utils/full-finance.js).
   Permission row, strict, held by Admin: finance__budgets. Whoever records
   expenses may ask where one stands against the budget, and choose an activity.

   A budget is never deleted: it is closed (active: false). Being over budget is a
   warning and never stops an expense. The sums live in utils/budget-use.js.
   ============================================================ */
'use strict';
const express = require('express');
const { z } = require('zod');
const { v4: uuidv4 } = require('uuid');

const { authMiddleware } = require('../middleware/auth');
const { moduleGate } = require('../middleware/module-gate');
const { planGate } = require('../middleware/plan');
const { adminOrSub } = require('../middleware/explicit-sub');
const { tenantModel } = require('../utils/tenant-model');
const { ok, created, paginate, parsePagination, E, strParam } = require('../utils/response');
const { requireFullFinance } = require('../utils/full-finance');
const { SALARIES, budgetUse, budgetWarnings } = require('../utils/budget-use');
const { schoolPeriods } = require('../utils/finance-reports');
const { text, name, Day, amount, version, parse, handler, changed, log, rx, clean, config } = require('../utils/finance-kit');

const router = express.Router();
const PLAN = planGate('finance');
const MODGATE = moduleGate('finance');
const ON = requireFullFinance;
const Budgets = ctx => tenantModel('budgets', ctx);

const Fields = {
  name, dateFrom: Day, dateTo: Day, active: z.boolean().default(true),
  lines: z.array(z.object({ categoryId: z.string().min(1, 'Choose a category').max(60), amount, note: text(200).default('') })).min(1, 'Add at least one line').max(61),
};
const inOrder = [d => d.dateTo >= d.dateFrom, { path: ['dateTo'], message: 'The last day is before the first day' }];
const NewBudget = z.object({ ...Fields, kind: z.enum(['school', 'activity']) }).refine(...inOrder);
const ChangedBudget = z.object({ ...Fields, version }).refine(...inOrder); // the kind stays: expenses were counted by it

/** Answers and returns false when the lines or the name cannot be used. */
async function _fits(ctx, d, kind, res, before = null) {
  const wrong = (field, message) => { E.validation(res, [{ field, message }]); return false; };
  const ids = d.lines.map(l => l.categoryId), had = new Set((before?.lines || []).map(l => l.categoryId));
  if (new Set(ids).size !== ids.length) return wrong('lines', 'Each category can be in a budget once');
  if (kind === 'activity' && ids.includes(SALARIES)) return wrong('lines', 'Salaries can only be in a budget for the whole school');
  const { expenseCategories } = await config(ctx);
  if (ids.some(id => id !== SALARIES && !expenseCategories.some(c => c.id === id && (c.active !== false || had.has(id))))) return wrong('lines', 'Choose one of the school\'s categories');
  const twin = await Budgets(ctx).findOne({ schoolId: ctx.schoolId, name: new RegExp(`^${rx(d.name).source}$`, 'i'), id: { $ne: before?.id || null } }).select('id').lean();
  if (twin) return wrong('name', 'There is already a budget with this name');
  return true;
}

router.get('/budgets', authMiddleware, PLAN, MODGATE, ON, adminOrSub('finance', 'budgets', 'read'), handler('GET /budgets', async (req, res, ctx) => {
  const { page, limit, skip } = parsePagination(req.query);
  const filter = { schoolId: ctx.schoolId, ...(strParam(req.query.all) === '1' ? {} : { active: { $ne: false } }) };
  const [docs, total] = await Promise.all([Budgets(ctx).find(filter).sort({ dateFrom: -1, name: 1, _id: 1 }).skip(skip).limit(limit).lean(), Budgets(ctx).countDocuments(filter)]);
  const rows = [];
  for (const b of docs) { const { totals, over } = await budgetUse(ctx, b); rows.push({ ...clean(b), totals, over }); }
  return ok(res, rows, paginate(page, limit, total));
}));

/** Terms and years, to choose the dates of a budget from. Before /:id. */
router.get('/budgets/periods', authMiddleware, PLAN, MODGATE, ON, adminOrSub('finance', 'budgets', 'read'), handler('GET /budgets/periods', async (req, res, ctx) => ok(res, await schoolPeriods(ctx))));

router.get('/budgets/:id', authMiddleware, PLAN, MODGATE, ON, adminOrSub('finance', 'budgets', 'read'), handler('GET /budgets/:id', async (req, res, ctx) => {
  const b = await Budgets(ctx).findOne({ schoolId: ctx.schoolId, id: req.params.id }).lean();
  if (!b) return E.notFound(res, 'Budget not found');
  return ok(res, { ...clean(b), ...await budgetUse(ctx, b) });
}));

router.post('/budgets', authMiddleware, PLAN, MODGATE, ON, adminOrSub('finance', 'budgets', 'create'), handler('POST /budgets', async (req, res, ctx, userId) => {
  const data = parse(NewBudget, req.body, res);
  if (!data || !await _fits(ctx, data, data.kind, res)) return;
  const doc = { id: uuidv4(), schoolId: ctx.schoolId, ...data, _v: 1, createdBy: userId };
  await Budgets(ctx).create(doc);
  log(req, 'budget_created', { type: 'budget', id: doc.id, label: doc.name }, { kind: doc.kind, dateFrom: doc.dateFrom, dateTo: doc.dateTo, lines: doc.lines });
  return created(res, doc);
}));

router.put('/budgets/:id', authMiddleware, PLAN, MODGATE, ON, adminOrSub('finance', 'budgets', 'update'), handler('PUT /budgets/:id', async (req, res, ctx, userId) => {
  const data = parse(ChangedBudget, req.body, res);
  if (!data) return;
  const before = await Budgets(ctx).findOne({ schoolId: ctx.schoolId, id: req.params.id }).lean();
  if (!before) return E.notFound(res, 'Budget not found');
  if (!await _fits(ctx, data, before.kind, res, before)) return;
  const { version: seen, ...set } = data;
  const saved = await Budgets(ctx).findOneAndUpdate({ schoolId: ctx.schoolId, id: before.id, _v: seen }, { $set: { ...set, updatedBy: userId }, $inc: { _v: 1 } }, { new: true }).lean();
  if (!saved) return changed(res);
  const pick = b => ({ name: b.name, dateFrom: b.dateFrom, dateTo: b.dateTo, active: b.active !== false, lines: b.lines });
  log(req, 'budget_changed', { type: 'budget', id: saved.id, label: saved.name }, { before: pick(before), after: pick(saved) });
  return ok(res, clean(saved));
}));

/* ── For the expense form ───────────────────────────────────── */
router.get('/expenses/budget-choices', authMiddleware, PLAN, MODGATE, ON, adminOrSub('finance', 'expenses', 'read'), handler('GET /expenses/budget-choices', async (req, res, ctx) => {
  return ok(res, await Budgets(ctx).find({ schoolId: ctx.schoolId, kind: 'activity', active: { $ne: false } }).sort({ name: 1 }).select('id name -_id').lean());
}));

const Check = z.object({ date: Day, budgetId: z.string().max(60).nullish(), exceptId: z.string().max(60).nullish(), lineItems: z.array(z.object({ categoryId: z.string().min(1).max(60), amount })).min(1).max(100) });
router.post('/expenses/budget-check', authMiddleware, PLAN, MODGATE, ON, adminOrSub('finance', 'expenses', 'create'), handler('POST /expenses/budget-check', async (req, res, ctx) => {
  const data = parse(Check, req.body, res);
  if (data) return ok(res, await budgetWarnings(ctx, data, data.exceptId || null));
}));

module.exports = router;
