/* ============================================================
   Msingi — /api/finance  Reports and bank matching (v5.331.0)

   Answers 403 until the school switches full finance on (utils/full-finance.js).
   Permission rows, strict, held by Admin:
     finance__reports   the reports (utils/finance-reports.js). They hold totals of
                        everything in Finance, so the row stands on its own.
     finance__accounts  an account line by line, and ticking lines off against the
                        bank (utils/account-statement.js)
   Reports only read. A tick changes no amount.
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
const { ok, fail, E } = require('../utils/response');
const { requireFullFinance } = require('../utils/full-finance');
const { moneyReport, owedToSchool, owedBySchool, paidTo } = require('../utils/finance-reports');
const { accountLines, accountStatement } = require('../utils/account-statement');
const { parse, handler, log, range, today, config, isDay } = require('../utils/finance-kit');

const router = express.Router();
const PLAN = planGate('finance');
const MODGATE = moduleGate('finance');
const ON = requireFullFinance;

/* "Today" is the school's day, sent by the screen; a day no place on earth has reached is refused. */
const _asOf = q => (typeof q.today === 'string' && isDay(q.today) && Math.abs(Date.parse(q.today) - Date.parse(today())) <= 864e5 ? q.today : today());

/** Terms and years, to choose a period from. */
router.get('/reports/periods', authMiddleware, PLAN, MODGATE, ON, adminOrSub('finance', 'reports', 'read'), handler('GET /reports/periods', async (req, res, ctx) => {
  const years = await tenantModel('academic_years', ctx).find({ schoolId: ctx.schoolId }).sort({ startDate: -1 }).limit(4).select('id name startDate endDate terms').lean();
  const row = (id, label, a, b) => { const [dateFrom, dateTo] = [a, b].map(v => (v instanceof Date ? v.toISOString() : String(v || '')).slice(0, 10)); return isDay(dateFrom) && isDay(dateTo) ? [{ id, label, dateFrom, dateTo }] : []; };
  return ok(res, years.flatMap(y => [...row(`year:${y.id}`, `Year ${y.name}`, y.startDate, y.endDate), ...(y.terms || []).flatMap((t, n) => row(`term:${y.id}:${t.id || n}`, `${t.name || `Term ${n + 1}`}, ${y.name}`, t.startDate, t.endDate))]));
}));

router.get('/reports/money', authMiddleware, PLAN, MODGATE, ON, adminOrSub('finance', 'reports', 'read'), handler('GET /reports/money', async (req, res, ctx) => {
  const [report, c] = await Promise.all([moneyReport(ctx, range(req.query)), config(ctx)]);
  const names = list => Object.fromEntries(list.map(x => [x.id, x.name]));
  return ok(res, { ...report, names: { income: names(c.categories), expenses: names(c.expenseCategories) } });
}));
router.get('/reports/owed-to-school', authMiddleware, PLAN, MODGATE, ON, adminOrSub('finance', 'reports', 'read'), handler('GET /reports/owed-to-school', async (req, res, ctx) => ok(res, await owedToSchool(ctx, _asOf(req.query)))));
router.get('/reports/owed-by-school', authMiddleware, PLAN, MODGATE, ON, adminOrSub('finance', 'reports', 'read'), handler('GET /reports/owed-by-school', async (req, res, ctx) => ok(res, await owedBySchool(ctx, _asOf(req.query)))));
router.get('/reports/paid-to', authMiddleware, PLAN, MODGATE, ON, adminOrSub('finance', 'reports', 'read'), handler('GET /reports/paid-to', async (req, res, ctx) => ok(res, await paidTo(ctx, range(req.query)))));

/* ── Bank matching ──────────────────────────────────────────── */
const _account = async (req, res, ctx) => {
  const a = await tenantModel('finance_accounts', ctx).findOne({ schoolId: ctx.schoolId, id: req.params.id }).lean();
  if (!a) E.notFound(res, 'Account not found');
  return a;
};

router.get('/accounts/:id/statement', authMiddleware, PLAN, MODGATE, ON, adminOrSub('finance', 'accounts', 'read'), handler('GET /accounts/:id/statement', async (req, res, ctx) => {
  const account = await _account(req, res, ctx);
  if (!account) return;
  const { dateFrom, dateTo } = range(req.query);
  return ok(res, await accountStatement(ctx, account, { dateFrom, dateTo: dateTo || _asOf(req.query) }));
}));

const Tick = z.object({ lines: z.array(z.object({ key: z.string().min(3).max(200), amount: z.number() })).min(1).max(500), on: z.boolean() });
router.put('/accounts/:id/ticks', authMiddleware, PLAN, MODGATE, ON, adminOrSub('finance', 'accounts', 'update'), handler('PUT /accounts/:id/ticks', async (req, res, ctx, userId) => {
  const data = parse(Tick, req.body, res), account = data && await _account(req, res, ctx);
  if (!account) return;
  const real = new Map((await accountLines(ctx, account, new Date(Date.now() + 864e5).toISOString().slice(0, 10))).map(l => [l.key, l.amount]));
  if (data.lines.some(l => real.get(l.key) !== l.amount)) return fail(res, 'CHANGED', 'A line changed after you opened this. Nothing was ticked. Look at it again.', 409);
  const Ticks = tenantModel('finance_ticks', ctx), keys = data.lines.map(l => l.key), base = { schoolId: ctx.schoolId, accountId: account.id };
  await Ticks.bulkWrite(data.lines.map(({ key, amount }) => ({ updateOne: { filter: { ...base, key }, update: { $set: { amount: data.on ? amount : null, by: userId, at: new Date().toISOString() }, $setOnInsert: { id: uuidv4() } }, upsert: true } })), { ordered: false });
  log(req, data.on ? 'account_lines_ticked' : 'account_lines_unticked', { type: 'finance_account', id: account.id, label: account.name }, { lines: keys });
  return ok(res, { done: keys.length });
}));

module.exports = router;
