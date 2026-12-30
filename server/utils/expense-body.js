'use strict';
/* ============================================================
   Msingi — what an expense is made of, checked (v5.333.0)
   Names and totals are worked out here, never taken from the browser. Shared by
   the expense form and by uploaded statements.
   ============================================================ */
const { tenantModel } = require('./tenant-model');
const { round } = require('./invoice-math');
const { config } = require('./finance-kit');

/** The fields to save, or { error: { code, field, message } }. `before` is the expense being changed. */
async function expenseBody(ctx, d, before = null) {
  const [supplier, { expenseCategories }] = await Promise.all([
    d.supplierId ? tenantModel('finance_suppliers', ctx).findOne({ schoolId: ctx.schoolId, id: d.supplierId }).lean() : null, config(ctx),
  ]);
  const wrong = (field, message) => ({ error: { code: 'BAD_REQUEST', field, message } });
  if (d.supplierId && (!supplier || (supplier.active === false && before?.supplierId !== supplier.id))) return wrong('supplierId', 'Choose one of the suppliers in use');
  if (!supplier && !d.payeeName) return wrong('payeeName', 'Say who is paid');
  const budgetId = d.budgetId === undefined ? before?.budgetId : d.budgetId;
  if (budgetId && budgetId !== before?.budgetId && !await tenantModel('budgets', ctx).exists({ schoolId: ctx.schoolId, id: budgetId, kind: 'activity', active: { $ne: false } })) return wrong('budgetId', 'Choose one of the open budgets');
  const had = new Set((before?.lineItems || []).map(l => l.categoryId));
  if (d.lineItems.some(l => !expenseCategories.some(c => c.id === l.categoryId && (c.active !== false || had.has(c.id))))) return wrong('lineItems', 'Choose one of the school\'s categories');
  if (d.billNumber && supplier) {
    const twin = await tenantModel('expenses', ctx).findOne({ schoolId: ctx.schoolId, supplierId: supplier.id, billNumber: d.billNumber, status: { $nin: ['voided', 'rejected'] }, id: { $ne: before?.id || null } }).select('expenseNumber').lean();
    if (twin) return wrong('billNumber', `Bill ${d.billNumber} from ${supplier.name} is already recorded as ${twin.expenseNumber}`);
  }
  return {
    supplierId: supplier?.id || null, payeeName: supplier?.name || d.payeeName, title: d.title, date: d.date, dueDate: d.dueDate || null,
    billNumber: d.billNumber, notes: d.notes, budgetId: budgetId || null, lineItems: d.lineItems, total: round(d.lineItems.reduce((s, l) => s + l.amount, 0)),
  };
}

module.exports = { expenseBody };
