'use strict';
/* ============================================================
   Msingi — money out, worked out from what was recorded (v5.330.0)

   Counted on the day the money left: expense payments, plus the NET pay of
   salaries marked as paid. Tax and other statutory amounts held back from pay
   leave later, as an ordinary expense when the school sends them on, so nothing
   is counted twice and the two together are the full cost of staff.

   Salaries appear as one row per pay day, month, method and account. Names and
   single salaries stay in HR, behind HR's own permission.
   ============================================================ */
const { tenantModel } = require('./tenant-model');
const { round } = require('./invoice-math');
const { employerShare } = require('./statutory');

function _dates({ dateFrom, dateTo }) {
  const paidAt = {};
  if (dateFrom) paidAt.$gte = dateFrom;
  if (dateTo) paidAt.$lte = `${dateTo}T23:59:59.999Z`;
  return Object.keys(paidAt).length ? { paidAt } : {};
}
const PAID = { status: 'paid' };

async function _salaries(ctx, range, method) {
  const rows = await tenantModel('payroll', ctx).aggregate([
    { $match: { schoolId: ctx.schoolId, ...PAID, ..._dates(range), ...(method ? { paidMethod: method } : {}) } },
    { $group: { _id: { d: { $substrCP: [{ $ifNull: ['$paidAt', ''] }, 0, 10] }, p: '$payPeriod', m: '$paidMethod', a: '$paidAccountId' }, amount: { $sum: '$netSalary' }, staff: { $sum: 1 }, paidAt: { $max: '$paidAt' } } },
  ]);
  return rows.map(({ _id: k, amount, staff, paidAt }) => ({ id: `payroll-${k.d}-${k.p}-${k.m || ''}-${k.a || ''}`, source: 'payroll', payPeriod: k.p, method: k.m || null, accountId: k.a || null, amount: round(amount), staff, paidAt: paidAt || null }));
}

/** An amount shared over an expense's lines by their size, as [categoryId, part]. The last line takes the rounding. */
function spreadOverLines(n, lineItems, total) {
  const lines = lineItems?.length ? lineItems : [{ categoryId: null, amount: 1 }];
  let left = round(n);
  return lines.map((l, i) => {
    const part = i === lines.length - 1 ? left : round(n * l.amount / total);
    left = round(left - part);
    return [l.categoryId || '', part];
  });
}

/** Money out for a period, and how it splits by category. */
async function expenseTotals(ctx, range = {}) {
  const { schoolId } = ctx;
  const [paid, salaries] = await Promise.all([
    tenantModel('expense_payments', ctx).aggregate([{ $match: { schoolId, ..._dates(range) } }, { $group: { _id: { $ifNull: ['$invoiceId', '$relatedInvoiceId'] }, n: { $sum: '$amount' } } }]),
    _salaries(ctx, range),
  ]);
  const docs = new Map((await tenantModel('expenses', ctx).find({ schoolId, id: { $in: paid.map(p => p._id) } }).select('id total lineItems').lean()).map(e => [e.id, e]));
  const by = {};
  for (const { _id, n } of paid) {
    const e = docs.get(_id);
    for (const [id, part] of spreadOverLines(n, e?.lineItems, e?.total)) by[id] = round((by[id] || 0) + part);
  }
  const expenses = round(paid.reduce((s, p) => s + p.n, 0)), payroll = round(salaries.reduce((s, p) => s + p.amount, 0));
  return { expenses, payroll, total: round(expenses + payroll), byCategory: Object.entries(by).map(([categoryId, amount]) => ({ categoryId: categoryId || null, amount })).filter(c => c.amount !== 0).sort((a, b) => b.amount - a.amount) };
}

const FIELDS = 'id receiptNumber paidAt amount method reference accountId invoiceId relatedInvoiceId expenseNumber supplierId payeeName title reversesPaymentId reversalKind wasRefund reason reversedAmount';

/** One page of money out, newest first. source: expense | payroll | all. */
async function expenseRows(ctx, { source = 'all', method, search, categoryId, supplierId, skip = 0, limit = 20, ...range } = {}) {
  const { schoolId } = ctx;
  const Payments = tenantModel('expense_payments', ctx), Expenses = tenantModel('expenses', ctx);
  const filter = { schoolId, ..._dates(range), ...(method ? { method } : {}), ...(supplierId ? { supplierId } : {}) };
  const and = [];
  if (search) { const rx = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'); and.push({ $or: ['receiptNumber', 'expenseNumber', 'payeeName', 'title', 'reference'].map(k => ({ [k]: rx })) }); }
  if (categoryId) { const ids = await Expenses.distinct('id', { schoolId, 'lineItems.categoryId': categoryId }); and.push({ $or: [{ invoiceId: { $in: ids } }, { relatedInvoiceId: { $in: ids } }] }); }
  if (and.length) filter.$and = and;
  const wantsSalaries = ['all', 'payroll'].includes(source) && !categoryId && !supplierId && (!search || 'salaries payroll'.includes(search.toLowerCase()));
  const [rows, total, salaries] = await Promise.all([
    source === 'payroll' ? [] : Payments.find(filter).sort({ paidAt: -1, _id: -1 }).limit(skip + limit).select(FIELDS).lean(),
    source === 'payroll' ? 0 : Payments.countDocuments(filter),
    wantsSalaries ? _salaries(ctx, range, method) : [],
  ]);
  const key = r => `${r.paidAt || ''}|${r._id || r.id}`;
  const page = [...rows.map(r => ({ ...r, source: 'expense' })), ...salaries].sort((a, b) => (key(a) < key(b) ? 1 : -1)).slice(skip, skip + limit);
  const lines = new Map((await Expenses.find({ schoolId, id: { $in: page.map(r => r.invoiceId || r.relatedInvoiceId).filter(Boolean) } }).select('id lineItems.categoryId').lean()).map(e => [e.id, [...new Set(e.lineItems.map(l => l.categoryId))]]));
  return { total: total + salaries.length, rows: page.map(({ _id, ...r }) => ({ ...r, ...(r.source === 'expense' ? { expenseId: r.invoiceId || r.relatedInvoiceId, categoryIds: lines.get(r.invoiceId || r.relatedInvoiceId) || [] } : {}) })) };
}

const KINDS = [['paye', 'PAYE'], ['nssf', 'NSSF'], ['shif', 'SHIF'], ['housingLevy', 'Housing Levy']];

/**
 * One month of payroll as totals: what staff are paid, and what is held back
 * from their pay (with the employer's own share) and must be sent on.
 * Drafts are counted but not added up: their figures can still change.
 */
async function payrollMonth(ctx, payPeriod) {
  const { schoolId } = ctx;
  const [records, bills] = await Promise.all([
    tenantModel('payroll', ctx).find({ schoolId, payPeriod }).select('status grossSalary netSalary deductions statutoryDeductions').lean(),
    tenantModel('expenses', ctx).find({ schoolId, payrollPeriod: payPeriod, status: { $nin: ['voided', 'rejected'] } }).select('id expenseNumber total status').sort({ createdAt: 1 }).lean(),
  ]);
  const firm = records.filter(r => ['confirmed', 'paid'].includes(r.status)), paid = firm.filter(r => r.status === 'paid');
  const add = (list, get) => round(list.reduce((s, r) => s + (get(r) || 0), 0));
  const statutory = KINDS.map(([key, label]) => {
    const staff = add(firm, r => r.statutoryDeductions?.[key]), employer = add(firm, r => employerShare(r.statutoryDeductions)[key]);
    return { key, label, staff, employer, total: round(staff + employer) };
  }).filter(k => k.total > 0);
  const owed = add(statutory, k => k.total), recorded = add(bills, b => b.total);
  return {
    payPeriod, staff: records.length, drafts: records.length - firm.length, paidStaff: paid.length,
    gross: add(firm, r => r.grossSalary), net: add(firm, r => r.netSalary), netPaid: add(paid, r => r.netSalary),
    otherDeductions: add(firm, r => r.deductions), withoutStatutory: firm.filter(r => !r.statutoryDeductions).length,
    statutory, owed, recorded, left: Math.max(0, round(owed - recorded)), bills: bills.map(({ _id, ...b }) => b),
  };
}

module.exports = { spreadOverLines, expenseTotals, expenseRows, payrollMonth, PAID };
