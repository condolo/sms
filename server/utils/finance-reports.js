'use strict';
/* ============================================================
   Msingi — finance reports, read live (v5.331.0)

   moneyReport   income less expenses for a period, by category and by month.
                 The same sums as Overview (income-view.js, expense-view.js).
   owedToSchool  unpaid fees and extra invoices, by person and by how late
   owedBySchool  unpaid bills, confirmed salaries, payroll deductions with no bill
                 yet, and the refundable deposits the school holds
   paidTo        who was paid in a period
   ============================================================ */
const { tenantModel } = require('./tenant-model');
const { round } = require('./invoice-math');
const { OWED } = require('./payment-rules');
const { incomeTotals } = require('./income-view');
const { expenseTotals, payrollMonth } = require('./expense-view');
const { monthEnd } = require('./budget-use');

const MAX_MONTHS = 24;
const day = v => (!v ? null : v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10));
const when = ({ dateFrom, dateTo }) => (dateFrom || dateTo ? { paidAt: { ...(dateFrom ? { $gte: dateFrom } : {}), ...(dateTo ? { $lte: `${dateTo}T23:59:59.999Z` } : {}) } } : {});

/** The months of a period, cut to its first and last day. Null when it has no start, or is too long to show by month. */
function monthsOf({ dateFrom, dateTo }) {
  if (!dateFrom || !dateTo || dateTo < dateFrom) return null;
  const months = [];
  for (let p = dateFrom.slice(0, 7); p <= dateTo.slice(0, 7);) {
    if (months.length === MAX_MONTHS) return null;
    const end = monthEnd(p);
    months.push({ month: p, dateFrom: `${p}-01` < dateFrom ? dateFrom : `${p}-01`, dateTo: end > dateTo ? dateTo : end });
    p = new Date(Date.parse(`${end}T00:00:00Z`) + 864e5).toISOString().slice(0, 7);
  }
  return months;
}

async function moneyReport(ctx, range) {
  const [income, expenses, other] = await Promise.all([
    incomeTotals(ctx, range), expenseTotals(ctx, range),
    tenantModel('income_receipts', ctx).aggregate([{ $match: { schoolId: ctx.schoolId, kind: 'other', ...when(range) } }, { $group: { _id: '$categoryId', amount: { $sum: '$amount' } } }]),
  ]);
  // Months that have not started yet are left out.
  const now = new Date(Date.now() + 14 * 3600_000).toISOString().slice(0, 10);
  const list = monthsOf({ ...range, dateTo: range.dateTo && range.dateTo > now ? now : range.dateTo }), months = list && [];
  // One month at a time: a year is twelve small reads, not twelve at once.
  for (const m of list || []) {
    const [i, e] = await Promise.all([incomeTotals(ctx, m), expenseTotals(ctx, m)]);
    months.push({ month: m.month, in: i.total, out: e.total, left: round(i.total - e.total) });
  }
  return {
    income: { ...income, otherByCategory: other.map(o => ({ categoryId: o._id || null, amount: round(o.amount) })).filter(o => o.amount !== 0).sort((a, b) => b.amount - a.amount) },
    expenses, left: round(income.total - expenses.total), months,
  };
}

/** The school's years and terms that have dates, newest year first. */
async function schoolPeriods(ctx) {
  const years = await tenantModel('academic_years', ctx).find({ schoolId: ctx.schoolId }).sort({ startDate: -1 }).limit(4).select('id name startDate endDate terms').lean();
  const row = (id, label, a, b) => { const [dateFrom, dateTo] = [day(a), day(b)]; return dateFrom && dateTo && dateTo >= dateFrom ? [{ id, label, dateFrom, dateTo }] : []; };
  return years.flatMap(y => [...row(`year:${y.id}`, `Year ${y.name}`, y.startDate, y.endDate), ...(y.terms || []).flatMap((t, n) => row(`term:${y.id}:${t.id || n}`, `${t.name || `Term ${n + 1}`}, ${y.name}`, t.startDate, t.endDate))]);
}

const STAGES = ['notDue', 'd30', 'd60', 'd90', 'older'];
function _stage(due, today) {
  if (!due || due >= today) return 'notDue';
  const late = Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${due}T00:00:00Z`)) / 864e5);
  return late <= 30 ? 'd30' : late <= 60 ? 'd60' : late <= 90 ? 'd90' : 'older';
}
const _empty = () => Object.fromEntries(STAGES.map(s => [s, 0]));
/** Adds each { key, due, balance } to its person's row; the rows owing most first. */
function _byAge(items, today, describe) {
  const rows = new Map(), totals = { ..._empty(), total: 0, count: 0 };
  for (const it of items) {
    const row = rows.get(it.key) || { ...describe(it), ..._empty(), total: 0, count: 0 }, stage = _stage(day(it.due), today);
    for (const r of [row, totals]) { r[stage] = round(r[stage] + it.balance); r.total = round(r.total + it.balance); r.count++; }
    rows.set(it.key, row);
  }
  return { rows: [...rows.values()].sort((a, b) => b.total - a.total || String(a.name).localeCompare(String(b.name))), totals };
}

async function owedToSchool(ctx, today) {
  const { schoolId } = ctx;
  const [fees, extra] = await Promise.all([
    tenantModel('invoices', ctx).find({ schoolId, ...OWED, balance: { $gt: 0 } }).select('id studentId studentName dueDate balance').lean(),
    tenantModel('income_invoices', ctx).find({ schoolId, status: { $in: ['unpaid', 'partial'] }, balance: { $gt: 0 } }).select('id customerId customerName dueDate balance').lean(),
  ]);
  const students = new Map((await tenantModel('students', ctx).find({ schoolId, id: { $in: [...new Set(fees.map(f => f.studentId).filter(Boolean))] } }).select('id firstName lastName admissionNumber classId className status').lean()).map(s => [s.id, s]));
  const classes = new Map((await tenantModel('classes', ctx).find({ schoolId, id: { $in: [...new Set([...students.values()].map(s => s.classId).filter(Boolean))] } }).select('id name').lean()).map(c => [c.id, c.name]));
  return _byAge([
    ...fees.map(f => ({ key: `s:${f.studentId || f.id}`, due: f.dueDate, balance: f.balance, f })),
    ...extra.map(x => ({ key: `c:${x.customerId || x.id}`, due: x.dueDate, balance: x.balance, x })),
  ], today, ({ f, x }) => {
    if (x) return { kind: 'extra', name: x.customerName || 'Unknown' };
    const s = students.get(f.studentId);
    return { kind: 'fees', name: s ? [s.firstName, s.lastName].filter(Boolean).join(' ') : f.studentName || 'Unknown', admissionNumber: s?.admissionNumber || null, className: (s && (classes.get(s.classId) || s.className)) || null, studentStatus: s ? s.status || 'active' : null };
  });
}

async function owedBySchool(ctx, today) {
  const { schoolId } = ctx;
  const firm = { schoolId, status: { $in: ['confirmed', 'paid'] } };
  const [bills, salaries, periods, held] = await Promise.all([
    tenantModel('expenses', ctx).find({ schoolId, status: { $in: ['unpaid', 'partial'] }, balance: { $gt: 0 } }).select('supplierId payeeName dueDate balance').lean(),
    tenantModel('payroll', ctx).aggregate([{ $match: { schoolId, status: 'confirmed' } }, { $group: { _id: null, amount: { $sum: '$netSalary' }, staff: { $sum: 1 } } }]),
    tenantModel('payroll', ctx).distinct('payPeriod', firm),
    incomeTotals(ctx, {}),
  ]);
  const deductions = [];
  for (const p of periods.filter(Boolean).sort().slice(-MAX_MONTHS)) { const { left } = await payrollMonth(ctx, p); if (left > 0) deductions.push({ payPeriod: p, amount: left }); }
  const { rows, totals } = _byAge(bills.map(b => ({ key: b.supplierId || `n:${(b.payeeName || '').toLowerCase()}`, due: b.dueDate, balance: b.balance, name: b.payeeName })), today, b => ({ name: b.name }));
  const more = { salaries: { amount: round(salaries[0]?.amount || 0), staff: salaries[0]?.staff || 0 }, deductions, deposits: Math.max(0, held.deposits) };
  return { rows, totals, ...more, total: round(totals.total + more.salaries.amount + deductions.reduce((s, d) => s + d.amount, 0) + more.deposits) };
}

async function paidTo(ctx, range) {
  const rows = await tenantModel('expense_payments', ctx).aggregate([
    { $match: { schoolId: ctx.schoolId, ...when(range) } }, { $sort: { paidAt: 1, _id: 1 } },
    { $group: { _id: { $ifNull: ['$supplierId', { $concat: ['n:', { $toLower: { $ifNull: ['$payeeName', ''] } }] }] }, name: { $last: '$payeeName' }, supplier: { $last: '$supplierId' }, amount: { $sum: '$amount' }, payments: { $sum: { $cond: [{ $gt: ['$amount', 0] }, 1, 0] } } } },
  ]);
  const list = rows.map(r => ({ name: r.name, saved: !!r.supplier, amount: round(r.amount), payments: r.payments })).filter(r => r.amount !== 0).sort((a, b) => b.amount - a.amount);
  return { rows: list, total: round(list.reduce((s, r) => s + r.amount, 0)) };
}

module.exports = { STAGES, schoolPeriods, monthsOf, moneyReport, owedToSchool, owedBySchool, paidTo };
