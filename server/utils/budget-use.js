'use strict';
/* ============================================================
   Msingi — budgets against what was spent (v5.331.0)

   budgets { name, kind, dateFrom, dateTo, lines: [{ categoryId, amount, note }], active }
     kind 'school'    counts every expense whose bill date is inside the dates, and
                      salaries (line 'salaries': net pay of the months inside them)
     kind 'activity'  one activity, department or project: counts only the expenses
                      put in it (expenses.budgetId), whatever their date

   Nothing is stored but the plan. For each category:
     spent    paid out, less what suppliers gave back
     toPay    approved but not paid yet
     waiting  still waiting for approval
     left     planned - spent - toPay
   An activity also has `requested`: estimates of requisitions not bought yet
   (purchase-requests.js). They are shown, never taken off.
   Unlike Money out, an expense counts on its own date, not the day it was paid:
   December's unpaid bill uses December's budget. A budget warns, it never blocks.
   ============================================================ */
const { tenantModel } = require('./tenant-model');
const { round } = require('./invoice-math');
const { spreadOverLines } = require('./expense-view');

const SALARIES = 'salaries';
const COUNTED = ['pending', 'unpaid', 'partial', 'paid'];

/** A month's salaries belong to the budget that holds the month's last day, so to one of two that follow each other. */
const monthEnd = p => new Date(Date.UTC(Number(p.slice(0, 4)), Number(p.slice(5, 7)), 0)).toISOString().slice(0, 10);

async function _salaries(ctx, { dateFrom, dateTo }) {
  const rows = await tenantModel('payroll', ctx).aggregate([
    { $match: { schoolId: ctx.schoolId, status: { $in: ['confirmed', 'paid'] }, payPeriod: { $gte: dateFrom.slice(0, 7), $lte: dateTo.slice(0, 7) } } },
    { $group: { _id: { p: '$payPeriod', s: '$status' }, n: { $sum: '$netSalary' } } },
  ]);
  return rows.filter(r => monthEnd(r._id.p) >= dateFrom && monthEnd(r._id.p) <= dateTo).map(r => ({ month: r._id.p, key: r._id.s === 'paid' ? 'spent' : 'toPay', amount: round(r.n) }));
}

/** One budget line by line. `exceptId`: leave one expense out (to ask "and with this one?"). */
async function budgetUse(ctx, budget, exceptId = null) {
  const { schoolId } = ctx, used = new Map(), byMonth = new Map();
  const put1 = (map, id, key, n) => { const u = map.get(id) || { spent: 0, toPay: 0, waiting: 0 }; u[key] = round(u[key] + n); map.set(id, u); };
  const add = (id, key, n, month) => { put1(used, id, key, n); put1(byMonth, month, key, n); };
  const expenses = await tenantModel('expenses', ctx).find({
    schoolId, status: { $in: COUNTED }, ...(exceptId ? { id: { $ne: exceptId } } : {}),
    ...(budget.kind === 'activity' ? { budgetId: budget.id } : { date: { $gte: budget.dateFrom, $lte: budget.dateTo } }),
  }).select('id date total amountPaid status lineItems').lean();
  // Money a supplier gave back on an expense that stays settled: the row names the expense in relatedInvoiceId.
  const back = new Map((expenses.length ? await tenantModel('expense_payments', ctx).aggregate([
    { $match: { schoolId, relatedInvoiceId: { $in: expenses.map(e => e.id) } } }, { $group: { _id: '$relatedInvoiceId', n: { $sum: '$amount' } } },
  ]) : []).map(r => [r._id, r.n]));
  for (const e of expenses) {
    const put = (key, n) => { if (n) for (const [id, part] of spreadOverLines(n, e.lineItems, e.total)) add(id, key, part, e.date.slice(0, 7)); };
    if (e.status === 'pending') { put('waiting', e.total); continue; }
    put('spent', round((e.amountPaid || 0) + (back.get(e.id) || 0)));
    put('toPay', round(e.total - (e.amountPaid || 0)));
  }
  let requested = 0;
  if (budget.kind === 'school') for (const s of await _salaries(ctx, budget)) add(SALARIES, s.key, s.amount, s.month);
  else requested = round((await tenantModel('inventory_requisitions', ctx).find({ schoolId, budgetId: budget.id, inFinance: true, expenseId: null, noPurchaseAt: null, status: { $ne: 'rejected' } }).select('estimatedCost').lean()).reduce((s, r) => s + (r.estimatedCost || 0), 0));

  const none = { spent: 0, toPay: 0, waiting: 0 };
  const row = (categoryId, planned, note = '') => { const u = used.get(categoryId) || none; return { categoryId, planned, note, ...u, left: round((planned || 0) - u.spent - u.toPay) }; };
  const rows = [
    ...budget.lines.map(l => row(l.categoryId, l.amount, l.note)),
    ...[...used.keys()].filter(id => !budget.lines.some(l => l.categoryId === id)).map(id => row(id, null)), // spent on, but not in the plan
  ];
  const sum = k => round(rows.reduce((s, r) => s + (r[k] || 0), 0));
  const months = [...byMonth].map(([month, u]) => ({ month, spent: u.spent, toPay: u.toPay })).filter(m => m.spent || m.toPay).sort((a, b) => (a.month < b.month ? -1 : 1));
  return { rows, months, requested, totals: { planned: sum('planned'), spent: sum('spent'), toPay: sum('toPay'), waiting: sum('waiting'), left: sum('left') }, over: rows.filter(r => r.planned !== null && r.left < 0).length };
}

/**
 * Where an expense would take a budget over. Checks every open whole-school budget
 * holding its date, and the activity it was put in. Expenses still waiting for
 * approval count too, so two that each fit but not together are both flagged.
 */
async function budgetWarnings(ctx, { date, budgetId, lineItems }, exceptId = null) {
  const open = await tenantModel('budgets', ctx).find({
    schoolId: ctx.schoolId, active: { $ne: false },
    $or: [{ kind: 'school', dateFrom: { $lte: date }, dateTo: { $gte: date } }, ...(budgetId ? [{ kind: 'activity', id: budgetId }] : [])],
  }).sort({ kind: 1, name: 1 }).lean();
  const wanted = new Map();
  for (const l of lineItems) wanted.set(l.categoryId, round((wanted.get(l.categoryId) || 0) + l.amount));
  const found = [];
  for (const b of open) {
    const { rows } = await budgetUse(ctx, b, exceptId);
    for (const [categoryId, amount] of wanted) {
      const r = rows.find(x => x.categoryId === categoryId), planned = r?.planned ?? null;
      const after = round((r ? r.spent + r.toPay + r.waiting : 0) + amount);
      if (planned === null || after > planned) found.push({ budgetId: b.id, budgetName: b.name, categoryId, planned, after, over: planned === null ? null : round(after - planned) });
    }
  }
  return found;
}

module.exports = { SALARIES, budgetUse, budgetWarnings, monthEnd };
