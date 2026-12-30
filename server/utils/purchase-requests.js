'use strict';
/* ============================================================
   Msingi — requisitions as requests to buy (v5.332.0)

   Requisitions belong to Inventory (routes/inventory.js) and are approved by its
   own chain. Finance adds these fields, only while the school has full finance on:

     inFinance      raised while it was on, so it is listed under Requests to buy.
                    Older requisitions never appear there.
     estimatedCost  what the requester thinks the whole request costs, or null
     budgetId       the activity, department or project it is for, or null
     expenseId      the expense that recorded the purchase. One at a time: claimed
                    in the transaction that saves the expense, freed when it is voided.
     noPurchase...  closed without buying, with a reason

   An estimate is never money spent. It is shown beside a budget, not taken off it.
   ============================================================ */
const { tenantModel } = require('./tenant-model');
const { round } = require('./invoice-math');
const { budgetUse } = require('./budget-use');
const { config } = require('./finance-kit');
const { getWorkflowConfig, resolveStep } = require('./workflow-config');

const Requests = ctx => tenantModel('inventory_requisitions', ctx);
const OPEN = { inFinance: true, expenseId: null, noPurchaseAt: null };
const TO_BUY = { ...OPEN, status: { $in: ['approved', 'fulfilled'] } }; // goods may arrive before the bill

/** The approver of a request sees what its budget still has. Adds `budgetName`, and `money` for them. */
async function withBudget(ctx, rows, { userId, seesBudgets }) {
  const ids = [...new Set(rows.map(r => r.budgetId).filter(Boolean))];
  if (!ids.length) return rows;
  const budgets = new Map((await tenantModel('budgets', ctx).find({ schoolId: ctx.schoolId, id: { $in: ids } }).lean()).map(b => [b.id, b]));
  const chain = await getWorkflowConfig(ctx, ctx.schoolId, 'inventory_requisition');
  const people = new Map(), uses = new Map();
  const decides = async order => {
    const step = chain?.steps.find(s => s.order === order);
    if (!step) return false;
    if (!people.has(order)) people.set(order, await resolveStep(ctx, ctx.schoolId, step));
    return people.get(order).some(u => u.id === userId);
  };
  const out = [];
  for (const r of rows) {
    const b = budgets.get(r.budgetId);
    if (!b) { out.push(r); continue; }
    const row = { ...r, budgetName: b.name };
    if (r.status === 'pending' && (seesBudgets || await decides(r.currentStepOrder))) {
      if (!uses.has(b.id)) uses.set(b.id, await budgetUse(ctx, b));
      const { totals, requested } = uses.get(b.id), cost = r.estimatedCost || 0;
      const free = round(totals.left - totals.waiting - (requested - cost)); // less what others asked for
      row.money = { planned: totals.planned, free, over: cost > free ? round(cost - free) : 0 };
    }
    out.push(row);
  }
  return out;
}

/** The kind of expense a request is bought under, from its Inventory category. Adds `categoryId`, or null when the school has not said. */
async function withCategory(ctx, rows) {
  const itemIds = rows.map(r => r.itemId).filter(Boolean);
  const [{ stockCategories, expenseCategories }, items] = await Promise.all([
    config(ctx), itemIds.length ? tenantModel('inventory_items', ctx).find({ schoolId: ctx.schoolId, id: { $in: itemIds } }).select('id categoryId').lean() : [],
  ]);
  const ofItem = new Map(items.map(i => [i.id, i.categoryId]));
  return rows.map(({ itemId, categoryId, ...r }) => {
    const to = stockCategories.find(s => s.stockCategoryId === (ofItem.get(itemId) || categoryId))?.categoryId;
    return { ...r, categoryId: expenseCategories.some(c => c.id === to && c.active !== false) ? to : null };
  });
}

module.exports = { withCategory, Requests, TO_BUY, withBudget };
