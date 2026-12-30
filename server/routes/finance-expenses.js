/* ============================================================
   Msingi — /api/finance  Expenses (v5.330.0)

   Answers 403 until the school switches full finance on (utils/full-finance.js).
   Permission rows, strict, held by Admin:
     finance__expenses         record, change and void expenses; suppliers; categories
     finance__pay_expenses     record money paid out
     finance__reverse_payment  undo or refund it (the row used for fees)
   Approving needs no row of its own: the school's approval rules name the
   people (utils/expense-approval.js). Only an Admin changes those rules.

   Nothing is deleted: expenses are voided, payments reversed, suppliers
   switched off. Rules live in utils/expense-ledger.js and expense-view.js.
   ============================================================ */
'use strict';
const express = require('express');
const { z } = require('zod');
const { v4: uuidv4 } = require('uuid');

const { authMiddleware } = require('../middleware/auth');
const { moduleGate } = require('../middleware/module-gate');
const { planGate } = require('../middleware/plan');
const { rbac, hasExplicitSubGrant } = require('../middleware/rbac');
const { adminOrSub } = require('../middleware/explicit-sub');
const { tenantModel } = require('../utils/tenant-model');
const { ok, created, paginate, parsePagination, E, strParam } = require('../utils/response');
const { round } = require('../utils/invoice-math');
const { versionOf } = require('../utils/invoice-settle');
const { storedPaidAt } = require('../utils/payment-rules');
const { requireFullFinance } = require('../utils/full-finance');
const { reversePayment } = require('../utils/payment-reversal');
const { Requests, TO_BUY, withCategory } = require('../utils/purchase-requests');
const { createExpense, voidExpense, payExpense } = require('../utils/expense-ledger');
const { expenseTotals, expenseRows, payrollMonth } = require('../utils/expense-view');
const { budgetWarnings } = require('../utils/budget-use');
const { peopleAt, decidersOf, approverOptions, labelled, startApproval, tell } = require('../utils/expense-approval');
const {
  text, Reason, Day, amount, version, Categories, Money, ReverseSchema, Contact,
  parse, handler, refused, changed, log, rx, range, clean, today, isAdmin,
  config, saveConfig, nextCategories, accountOk, listHandlers,
} = require('../utils/finance-kit');

const router = express.Router();
const PLAN = planGate('finance');
const MODGATE = moduleGate('finance');
const ON = requireFullFinance;

/* ── Shapes ─────────────────────────────────────────────────── */
const Month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Choose a month');
const SupplierSchema = z.object({ ...Contact, paymentDetails: text(500).default('') });
const ExpenseFields = {
  supplierId: z.string().max(60).nullish(), payeeName: text(150).default(''),
  title: z.string().trim().min(1, 'Say what it is for').max(200),
  budgetId: z.string().max(60).nullish(), // the activity, department or project it belongs to
  date: Day, dueDate: Day.nullish(), billNumber: text(60).default(''), notes: text(1000).default(''),
  lineItems: z.array(z.object({ description: text(200).default(''), categoryId: z.string().min(1, 'Choose a category').max(60), amount })).min(1, 'Add at least one line').max(100),
};
const dueAfter = [d => !d.dueDate || d.dueDate >= d.date, { path: ['dueDate'], message: 'The due date is before the bill date' }];
const NewExpense = z.object({ ...ExpenseFields, requisitionId: z.string().max(60).nullish(), payrollPeriod: Month.nullish(), seenRecorded: z.number().nullish(), payment: z.object({ ...Money, amount: amount.optional() }).nullish() }).refine(...dueAfter);
const ChangedExpense = z.object({ ...ExpenseFields, version }).refine(...dueAfter);
const RulesSchema = z.object({
  steps: z.array(z.object({ assigneeType: z.enum(['role', 'user']), assigneeValue: z.string().min(1, 'Choose who approves').max(100), minAmount: z.number().min(0).max(1e12).default(0) })).max(5, 'Use at most 5 steps'),
  version,
});

const Expenses = ctx => tenantModel('expenses', ctx);
const mayPay = async req => isAdmin(req.jwtUser) || hasExplicitSubGrant(req, 'finance', 'pay_expenses', 'create');
const maySee = async req => isAdmin(req.jwtUser) || hasExplicitSubGrant(req, 'finance', 'expenses', 'read');

/* ── Suppliers ──────────────────────────────────────────────── */
const suppliers = listHandlers({ path: '/expenses/suppliers', open: ctx => tenantModel('finance_suppliers', ctx), schema: SupplierSchema, label: 'supplier', searchKeys: ['name', 'phone', 'email'] });
router.get('/expenses/suppliers', authMiddleware, PLAN, MODGATE, ON, adminOrSub('finance', 'expenses', 'read'), suppliers.list);
router.post('/expenses/suppliers', authMiddleware, PLAN, MODGATE, ON, adminOrSub('finance', 'expenses', 'create'), suppliers.create);
router.put('/expenses/suppliers/:id', authMiddleware, PLAN, MODGATE, ON, adminOrSub('finance', 'expenses', 'update'), suppliers.change);

/* ── Settings: categories, and who approves ─────────────────── */
const _settings = async ctx => { const c = await config(ctx); return { categories: c.expenseCategories, version: c.version }; };

router.get('/expenses/settings', authMiddleware, PLAN, MODGATE, ON, rbac('finance', 'read'), handler('GET /expenses/settings', async (req, res, ctx) => ok(res, await _settings(ctx))));

router.put('/expenses/settings', authMiddleware, PLAN, MODGATE, ON, adminOrSub('finance', 'expenses', 'update'), handler('PUT /expenses/settings', async (req, res, ctx) => {
  const data = parse(z.object({ categories: Categories, version }), req.body, res);
  if (!data) return;
  const before = await config(ctx);
  if (before.version !== data.version) return changed(res);
  const expenseCategories = nextCategories(before.expenseCategories, data.categories, res);
  if (!expenseCategories) return;
  if (!await saveConfig(ctx, data.version, { expenseCategories })) return changed(res);
  log(req, 'expense_settings_changed', { type: 'finance_config', id: ctx.schoolId, label: 'Expense categories' }, { before: before.expenseCategories, after: expenseCategories });
  return ok(res, await _settings(ctx));
}));

/* Which kind of expense each Inventory category is bought under, so neither list is typed twice.
   `asNew` adds the Inventory category's name to the kinds of expense, or uses the one already called that. */
const _stock = async ctx => {
  const [{ stockCategories, version: v }, list] = await Promise.all([config(ctx), tenantModel('inventory_categories', ctx).find({ schoolId: ctx.schoolId }).sort({ name: 1 }).select('id name isActive -_id').lean()]);
  return { version: v, links: list.filter(c => c.isActive !== false).map(c => ({ stockCategoryId: c.id, name: c.name, categoryId: stockCategories.find(s => s.stockCategoryId === c.id)?.categoryId || null })) };
};
router.get('/expenses/stock-categories', authMiddleware, PLAN, MODGATE, ON, adminOrSub('finance', 'expenses', 'update'), handler('GET /expenses/stock-categories', async (req, res, ctx) => ok(res, await _stock(ctx))));

router.put('/expenses/stock-categories', authMiddleware, PLAN, MODGATE, ON, adminOrSub('finance', 'expenses', 'update'), handler('PUT /expenses/stock-categories', async (req, res, ctx) => {
  const data = parse(z.object({ links: z.array(z.object({ stockCategoryId: z.string().min(1).max(60), categoryId: z.string().max(60).nullish(), asNew: z.boolean().default(false) })).max(200), version }), req.body, res);
  if (!data) return;
  const [before, { links: known }] = await Promise.all([config(ctx), _stock(ctx)]);
  if (before.version !== data.version) return changed(res);
  const expenseCategories = before.expenseCategories.map(c => ({ ...c })), stockCategories = [];
  for (const l of data.links) {
    const stock = known.find(k => k.stockCategoryId === l.stockCategoryId);
    if (!stock) return changed(res);
    let to = l.asNew ? expenseCategories.find(c => c.name.toLowerCase() === stock.name.toLowerCase()) : expenseCategories.find(c => c.id === l.categoryId);
    if (l.asNew && !to) { to = { id: uuidv4(), name: stock.name, active: true }; expenseCategories.push(to); }
    if (l.asNew) to.active = true;
    if (l.categoryId && !to) return E.validation(res, [{ field: 'links', message: 'Choose one of the kinds of expense' }]);
    if (to) stockCategories.push({ stockCategoryId: stock.stockCategoryId, categoryId: to.id });
  }
  if (expenseCategories.length > 60) return E.badRequest(res, 'A school can have at most 60 kinds of expense');
  if (!await saveConfig(ctx, data.version, { stockCategories, expenseCategories })) return changed(res);
  log(req, 'expense_settings_changed', { type: 'finance_config', id: ctx.schoolId, label: 'Inventory categories' }, { before: before.stockCategories, after: stockCategories, added: expenseCategories.slice(before.expenseCategories.length).map(c => c.name) });
  return ok(res, await _stock(ctx));
}));

const _rules = async ctx => { const c = await config(ctx); return { steps: await labelled(ctx, c.approvalSteps), version: c.version }; };

router.get('/expenses/approval-rules', authMiddleware, PLAN, MODGATE, ON, adminOrSub('finance', 'expenses', 'read'), handler('GET /expenses/approval-rules', async (req, res, ctx) => {
  return ok(res, { ...await _rules(ctx), ...(isAdmin(req.jwtUser) ? { options: await approverOptions(ctx) } : {}) });
}));

router.put('/expenses/approval-rules', authMiddleware, PLAN, MODGATE, ON, /* rbac: dynamic, Admin only (checked first below) */ handler('PUT /expenses/approval-rules', async (req, res, ctx) => {
  if (!isAdmin(req.jwtUser)) return E.forbidden(res, 'Only an Admin can change who approves expenses');
  const data = parse(RulesSchema, req.body, res);
  if (!data) return;
  const [before, options] = await Promise.all([config(ctx), approverOptions(ctx)]);
  if (before.version !== data.version) return changed(res);
  const known = s => (s.assigneeType === 'role' ? options.roles.some(r => r.key === s.assigneeValue && r.people > 0) : options.users.some(u => u.id === s.assigneeValue));
  const bad = data.steps.findIndex(s => !known(s));
  if (bad >= 0) return E.validation(res, [{ field: `steps.${bad}.assigneeValue`, message: `Step ${bad + 1}: choose someone who can open Finance` }]);
  if (!await saveConfig(ctx, data.version, { approvalSteps: data.steps })) return changed(res);
  log(req, 'expense_approval_changed', { type: 'finance_config', id: ctx.schoolId, label: 'Expense approval' }, { before: before.approvalSteps, after: data.steps });
  return ok(res, { ...await _rules(ctx), options });
}));

/* ── Expenses ───────────────────────────────────────────────── */
/* Names and totals are worked out here, never taken from the browser. */
async function _body(ctx, d, res, before = null) {
  const [supplier, { expenseCategories }] = await Promise.all([
    d.supplierId ? tenantModel('finance_suppliers', ctx).findOne({ schoolId: ctx.schoolId, id: d.supplierId }).lean() : null, config(ctx),
  ]);
  const wrong = (field, message) => { E.validation(res, [{ field, message }]); return null; };
  if (d.supplierId && (!supplier || (supplier.active === false && before?.supplierId !== supplier.id))) return wrong('supplierId', 'Choose one of the suppliers in use');
  if (!supplier && !d.payeeName) return wrong('payeeName', 'Say who is paid');
  const budgetId = d.budgetId === undefined ? before?.budgetId : d.budgetId;
  if (budgetId && budgetId !== before?.budgetId && !await tenantModel('budgets', ctx).exists({ schoolId: ctx.schoolId, id: budgetId, kind: 'activity', active: { $ne: false } })) return wrong('budgetId', 'Choose one of the open budgets');
  const had = new Set((before?.lineItems || []).map(l => l.categoryId));
  if (d.lineItems.some(l => !expenseCategories.some(c => c.id === l.categoryId && (c.active !== false || had.has(c.id))))) return wrong('lineItems', 'Choose one of the school\'s categories');
  if (d.billNumber && supplier) {
    const twin = await Expenses(ctx).findOne({ schoolId: ctx.schoolId, supplierId: supplier.id, billNumber: d.billNumber, status: { $nin: ['voided', 'rejected'] }, id: { $ne: before?.id || null } }).select('expenseNumber').lean();
    if (twin) return wrong('billNumber', `Bill ${d.billNumber} from ${supplier.name} is already recorded as ${twin.expenseNumber}`);
  }
  return {
    supplierId: supplier?.id || null, payeeName: supplier?.name || d.payeeName, title: d.title, date: d.date, dueDate: d.dueDate || null,
    billNumber: d.billNumber, notes: d.notes, budgetId: budgetId || null, lineItems: d.lineItems, total: round(d.lineItems.reduce((s, l) => s + l.amount, 0)),
  };
}

const _names = async (ctx, ids) => new Map((await tenantModel('users', ctx).find({ schoolId: ctx.schoolId, id: { $in: [...new Set(ids.filter(Boolean))] } }).select('id name email').lean()).map(u => [u.id, u.name || u.email]));

/** What a screen shows of an expense, with who it is waiting for. */
async function _shown(ctx, doc, userId) {
  const { people, standIn } = await decidersOf(ctx, doc);
  const names = await _names(ctx, [doc.createdBy]);
  return {
    ...clean(doc), createdByName: names.get(doc.createdBy) || null, canDecide: people.some(u => u.id === userId),
    ...(doc.status === 'pending' ? { waitingFor: people.map(u => u.name || u.email), standIn } : {}),
  };
}
const _askDeciders = async (ctx, doc, userId) => {
  const { people } = await decidersOf(ctx, doc);
  await tell(ctx, people.map(u => u.id), userId, `Expense ${doc.expenseNumber} needs your approval`, `${doc.title}, ${doc.payeeName}: ${doc.total.toLocaleString('en-US')}. Open Finance, then Expenses, then Approvals.`);
};

router.get('/expenses', authMiddleware, PLAN, MODGATE, ON, adminOrSub('finance', 'expenses', 'read'), handler('GET /expenses', async (req, res, ctx) => {
  const { page, limit, skip } = parsePagination(req.query);
  const dates = range(req.query), source = strParam(req.query.source);
  const [{ rows, total }, totals] = await Promise.all([
    expenseRows(ctx, { ...dates, source: ['expense', 'payroll'].includes(source) ? source : 'all', method: strParam(req.query.method), categoryId: strParam(req.query.categoryId), search: strParam(req.query.search), skip, limit }),
    expenseTotals(ctx, dates),
  ]);
  return ok(res, { rows, totals }, paginate(page, limit, total));
}));

const OWING = { status: { $in: ['unpaid', 'partial'] } };
const _late = () => ({ ...OWING, dueDate: { $lt: today(), $ne: null } });

router.get('/expenses/overview', authMiddleware, PLAN, MODGATE, ON, adminOrSub('finance', 'expenses', 'read'), handler('GET /expenses/overview', async (req, res, ctx) => {
  const { schoolId } = ctx, sum = match => Expenses(ctx).aggregate([{ $match: { schoolId, ...match } }, { $group: { _id: null, amount: { $sum: '$balance' }, count: { $sum: 1 } } }]).then(([r]) => ({ amount: round(r?.amount || 0), count: r?.count || 0 }));
  const [totals, owed, overdue, pending, toBuy] = await Promise.all([expenseTotals(ctx, range(req.query)), sum(OWING), sum(_late()), sum({ status: 'pending' }), Requests(ctx).countDocuments({ schoolId, ...TO_BUY })]);
  return ok(res, { totals, owed, overdue, pending, toBuy });
}));

router.get('/expenses/bills', authMiddleware, PLAN, MODGATE, ON, adminOrSub('finance', 'expenses', 'read'), handler('GET /expenses/bills', async (req, res, ctx) => {
  const { page, limit, skip } = parsePagination(req.query);
  const status = strParam(req.query.status), q = strParam(req.query.search), supplierId = strParam(req.query.supplierId);
  const filter = { schoolId: ctx.schoolId, ...(status === 'owing' ? OWING : status === 'overdue' ? _late() : status ? { status } : {}), ...(supplierId ? { supplierId } : {}), ...(q ? { $or: ['expenseNumber', 'payeeName', 'title', 'billNumber'].map(k => ({ [k]: rx(q) })) } : {}) };
  // Bills to pay: the one due first on top. Everything else: the newest.
  const docs = await (['owing', 'overdue'].includes(status)
    ? Expenses(ctx).aggregate([{ $match: filter }, { $addFields: { _due: { $ifNull: ['$dueDate', '9999'] } } }, { $sort: { _due: 1, _id: 1 } }, { $skip: skip }, { $limit: limit }, { $project: { _due: 0 } }])
    : Expenses(ctx).find(filter).sort({ createdAt: -1, _id: -1 }).skip(skip).limit(limit).lean());
  return ok(res, docs.map(clean), paginate(page, limit, await Expenses(ctx).countDocuments(filter)));
}));

/* Open to whoever may see expenses, and to those asked to approve this one. */
router.get('/expenses/bills/:id', authMiddleware, PLAN, MODGATE, ON, rbac('finance', 'read'), handler('GET /expenses/bills/:id', async (req, res, ctx, userId) => {
  const doc = await Expenses(ctx).findOne({ schoolId: ctx.schoolId, id: req.params.id }).lean();
  const shown = doc && await _shown(ctx, doc, userId);
  if (!doc || !(await maySee(req) || shown.canDecide || doc.approval?.log.some(l => l.by === userId))) return E.notFound(res, 'Expense not found');
  const [payments, budget, overBudget, request] = await Promise.all([
    tenantModel('expense_payments', ctx).find({ schoolId: ctx.schoolId, $or: [{ invoiceId: doc.id }, { relatedInvoiceId: doc.id }] }).sort({ createdAt: 1, _id: 1 }).lean(),
    doc.budgetId ? tenantModel('budgets', ctx).findOne({ schoolId: ctx.schoolId, id: doc.budgetId }).select('name').lean() : null,
    doc.status === 'pending' ? budgetWarnings(ctx, doc, doc.id) : [], // for whoever decides
    doc.requisitionId ? Requests(ctx).findOne({ schoolId: ctx.schoolId, id: doc.requisitionId }).select('itemName description quantity unit requesterName estimatedCost status -_id').lean() : null,
  ]);
  return ok(res, { ...shown, budgetName: budget?.name || null, overBudget, request, payments: payments.map(clean) });
}));

router.post('/expenses/bills', authMiddleware, PLAN, MODGATE, ON, adminOrSub('finance', 'expenses', 'create'), handler('POST /expenses/bills', async (req, res, ctx, userId) => {
  const data = parse(NewExpense, req.body, res);
  if (!data) return;
  if (data.payment && !await mayPay(req)) return E.forbidden(res, 'Your role may record expenses but not payments. Save it as still to be paid');
  if (data.payment && !await accountOk(ctx, data.payment.accountId, res)) return;
  const body = await _body(ctx, data, res);
  if (!body) return;
  if (data.payrollPeriod) {
    const month = await payrollMonth(ctx, data.payrollPeriod);
    if (month.recorded !== round(data.seenRecorded ?? -1)) return changed(res);
    if (body.total > month.left) return E.badRequest(res, `Only ${month.left} of the ${data.payrollPeriod} payroll deductions is not recorded yet`);
    body.payrollPeriod = data.payrollPeriod;
  }
  if (data.requisitionId) body.requisitionId = data.requisitionId; // checked and claimed when it is saved
  const approval = await startApproval(ctx, (await config(ctx)).approvalSteps, body.total, userId);
  const money = data.payment && { ...data.payment, amount: data.payment.amount ?? body.total, paidAt: storedPaidAt(data.payment.paidAt) };
  const r = await createExpense({ schoolId: ctx.schoolId, userId, body, approval, money });
  if (r.error) return refused(res, r.error);
  log(req, 'expense_recorded', { type: 'expense', id: r.expense.id, label: r.expense.expenseNumber }, { payee: body.payeeName, total: body.total, status: r.expense.status, ...(body.requisitionId ? { requisitionId: body.requisitionId } : {}), ...(r.payment ? { paid: r.payment.amount, method: r.payment.method } : {}) });
  if (approval) await _askDeciders(ctx, r.expense, userId);
  return created(res, await _shown(ctx, r.expense, userId));
}));

const _amounts = e => JSON.stringify([e.payeeName, e.supplierId || null, e.title, e.lineItems.map(l => [l.description || '', l.amount])]);

router.put('/expenses/bills/:id', authMiddleware, PLAN, MODGATE, ON, adminOrSub('finance', 'expenses', 'update'), handler('PUT /expenses/bills/:id', async (req, res, ctx, userId) => {
  const data = parse(ChangedExpense, req.body, res);
  if (!data) return;
  const before = await Expenses(ctx).findOne({ schoolId: ctx.schoolId, id: req.params.id }).lean();
  if (!before) return E.notFound(res, 'Expense not found');
  if (before.status === 'voided') return E.badRequest(res, 'A voided expense cannot be changed');
  if ((before._v ?? null) !== data.version) return changed(res);
  const body = await _body(ctx, data, res, before);
  if (!body) return;
  const moved = _amounts(before) !== _amounts(body);
  if (moved && before.amountPaid > 0) return E.badRequest(res, 'Money was already paid on this expense, so who is paid, what for and the amounts cannot change. Reverse the payment first');
  if (moved && before.payrollPeriod && body.total > before.total) {
    const { left } = await payrollMonth(ctx, before.payrollPeriod);
    if (round(body.total - before.total) > left) return E.badRequest(res, `Only ${left} more of the ${before.payrollPeriod} payroll deductions is not recorded yet`);
  }
  const set = { ...body, updatedBy: userId };
  // What the approvers agreed to changed, or a refused expense is sent again: ask again, under today's rules.
  if (moved || before.status === 'rejected') {
    const next = await startApproval(ctx, (await config(ctx)).approvalSteps, body.total, userId, before.approval);
    set.approval = next || (before.approval ? { ...before.approval, steps: [], at: 0 } : null);
    set.status = next ? 'pending' : 'unpaid';
    set.balance = body.total;
  }
  const saved = await Expenses(ctx).findOneAndUpdate({ schoolId: ctx.schoolId, id: before.id, ...versionOf(before) }, { $set: set, $inc: { _v: 1 } }, { new: true }).lean();
  if (!saved) return changed(res);
  log(req, 'expense_changed', { type: 'expense', id: saved.id, label: saved.expenseNumber }, { before: { payee: before.payeeName, title: before.title, total: before.total, status: before.status, budgetId: before.budgetId || null }, after: { payee: saved.payeeName, title: saved.title, total: saved.total, status: saved.status, budgetId: saved.budgetId || null } });
  if (set.status === 'pending') await _askDeciders(ctx, saved, userId);
  return ok(res, await _shown(ctx, saved, userId));
}));

router.post('/expenses/bills/:id/void', authMiddleware, PLAN, MODGATE, ON, adminOrSub('finance', 'expenses', 'delete'), handler('POST /expenses/bills/:id/void', async (req, res, ctx, userId) => {
  const data = parse(z.object({ reason: Reason }), req.body, res);
  if (!data) return;
  const doc = await Expenses(ctx).findOne({ schoolId: ctx.schoolId, id: req.params.id }).lean();
  if (!doc) return E.notFound(res, 'Expense not found');
  if (doc.status === 'voided') return E.badRequest(res, 'This expense is already voided');
  if (doc.amountPaid > 0) return E.badRequest(res, 'Money was paid on this expense. Reverse the payment first, then void the expense');
  const saved = await voidExpense({ schoolId: ctx.schoolId, userId, expense: doc, reason: data.reason });
  if (!saved) return changed(res);
  log(req, 'expense_voided', { type: 'expense', id: doc.id, label: doc.expenseNumber }, { total: doc.total, reason: data.reason });
  return ok(res, clean(saved));
}));

/* ── Money paid out ─────────────────────────────────────────── */
router.post('/expenses/bills/:id/payments', authMiddleware, PLAN, MODGATE, ON, adminOrSub('finance', 'pay_expenses', 'create'), handler('POST /expenses/bills/:id/payments', async (req, res, ctx, userId) => {
  const data = parse(z.object({ ...Money, seenBalance: z.number() }), req.body, res);
  if (!data || !await accountOk(ctx, data.accountId, res)) return;
  const { seenBalance, ...money } = data;
  const r = await payExpense({ schoolId: ctx.schoolId, userId, expenseId: req.params.id, seenBalance, money: { ...money, paidAt: storedPaidAt(money.paidAt) } });
  if (r.error) return refused(res, r.error);
  log(req, 'expense_paid', { type: 'expense_payment', id: r.payment.id, label: r.payment.receiptNumber }, { expense: r.expense.expenseNumber, payee: r.expense.payeeName, amount: r.payment.amount, method: r.payment.method });
  return created(res, { payment: clean(r.payment), expense: clean(r.expense) });
}));

router.post('/expenses/payments/:id/reverse', authMiddleware, PLAN, MODGATE, ON, adminOrSub('finance', 'reverse_payment', 'create'), handler('POST /expenses/payments/:id/reverse', async (req, res, ctx, userId) => {
  const data = parse(ReverseSchema, req.body, res);
  if (!data || !await accountOk(ctx, data.accountId, res)) return;
  const r = await reversePayment({ ...data, book: 'expenses', paidAt: storedPaidAt(data.paidAt), schoolId: ctx.schoolId, userId, paymentId: req.params.id });
  if (r.error) return refused(res, r.error);
  log(req, data.kind === 'mistake' ? 'expense_payment_reversed' : 'expense_refunded', { type: 'expense_payment', id: r.original.id, label: r.original.receiptNumber }, { reversal: r.reversal.receiptNumber, amount: -r.reversal.amount, reason: data.reason });
  return created(res, { payment: clean(r.payment), reversal: clean(r.reversal), invoiceBalance: r.invoice?.balance ?? null });
}));

/* ── Requests to buy: approved requisitions with no expense yet ── */
router.get('/expenses/requests', authMiddleware, PLAN, MODGATE, ON, adminOrSub('finance', 'expenses', 'read'), handler('GET /expenses/requests', async (req, res, ctx) => {
  const { page, limit, skip } = parsePagination(req.query), filter = { schoolId: ctx.schoolId, ...TO_BUY };
  const [docs, total] = await Promise.all([Requests(ctx).find(filter).sort({ resolvedAt: 1, _id: 1 }).skip(skip).limit(limit).select('id itemName description itemId categoryId quantity unit requesterName departmentName estimatedCost budgetId status resolvedAt -_id').lean(), Requests(ctx).countDocuments(filter)]);
  const names = new Map((await tenantModel('budgets', ctx).find({ schoolId: ctx.schoolId, id: { $in: docs.map(d => d.budgetId).filter(Boolean) } }).select('id name').lean()).map(b => [b.id, b.name]));
  return ok(res, (await withCategory(ctx, docs)).map(d => ({ ...d, budgetName: names.get(d.budgetId) || null })), paginate(page, limit, total));
}));

router.post('/expenses/requests/:id/close', authMiddleware, PLAN, MODGATE, ON, adminOrSub('finance', 'expenses', 'update'), handler('POST /expenses/requests/:id/close', async (req, res, ctx, userId) => {
  const data = parse(z.object({ reason: Reason }), req.body, res);
  if (!data) return;
  const doc = await Requests(ctx).findOneAndUpdate({ schoolId: ctx.schoolId, id: req.params.id, ...TO_BUY }, { $set: { noPurchaseAt: new Date().toISOString(), noPurchaseBy: userId, noPurchaseReason: data.reason } }, { new: true }).lean();
  if (!doc) return changed(res);
  log(req, 'purchase_request_closed', { type: 'inventory_requisition', id: doc.id, label: doc.itemName || doc.description }, { reason: data.reason });
  return ok(res, { id: doc.id });
}));

/* ── Approvals ──────────────────────────────────────────────── */
const PENDING_MAX = 200;
const _pending = ctx => Expenses(ctx).find({ schoolId: ctx.schoolId, status: 'pending' }).sort({ createdAt: 1, _id: 1 }).limit(PENDING_MAX).lean();

/* For the menu: is there an Approvals tab for this person, and how many wait. */
router.get('/expenses/approvals/mine', authMiddleware, PLAN, MODGATE, ON, rbac('finance', 'read'), handler('GET /expenses/approvals/mine', async (req, res, ctx, userId) => {
  const seen = new Map();
  let waiting = 0;
  for (const doc of await _pending(ctx)) if ((await decidersOf(ctx, doc, seen)).people.some(u => u.id === userId)) waiting++;
  let approver = waiting > 0;
  if (!approver) for (const step of (await config(ctx)).approvalSteps) if ((await peopleAt(ctx, step, seen)).some(u => u.id === userId)) { approver = true; break; }
  return ok(res, { approver, waiting });
}));

router.get('/expenses/approvals', authMiddleware, PLAN, MODGATE, ON, rbac('finance', 'read'), handler('GET /expenses/approvals', async (req, res, ctx, userId) => {
  const [docs, all] = await Promise.all([_pending(ctx), maySee(req)]);
  const names = await _names(ctx, docs.map(d => d.createdBy)), seen = new Map(), mine = [], others = [];
  for (const doc of docs) {
    const { people, standIn } = await decidersOf(ctx, doc, seen);
    const canDecide = people.some(u => u.id === userId);
    if (!canDecide && !all) continue;
    (canDecide ? mine : others).push({ ...clean(doc), createdByName: names.get(doc.createdBy) || null, canDecide, standIn, waitingFor: people.map(u => u.name || u.email) });
  }
  return ok(res, { mine, others, more: docs.length === PENDING_MAX });
}));

router.post('/expenses/bills/:id/decide', authMiddleware, PLAN, MODGATE, ON, rbac('finance', 'read'), handler('POST /expenses/bills/:id/decide', async (req, res, ctx, userId) => {
  const data = parse(z.discriminatedUnion('decision', [
    z.object({ decision: z.literal('approve'), note: text(300).default(''), version }),
    z.object({ decision: z.literal('reject'), note: Reason, version }),
  ]), req.body, res);
  if (!data) return;
  const doc = await Expenses(ctx).findOne({ schoolId: ctx.schoolId, id: req.params.id }).lean();
  if (!doc) return E.notFound(res, 'Expense not found');
  const { people } = await decidersOf(ctx, doc);
  if (doc.status === 'pending' && !people.some(u => u.id === userId)) {
    const own = [doc.createdBy, doc.approval.submittedBy].includes(userId);
    return E.forbidden(res, own ? 'You recorded or changed this expense, so someone else has to approve it' : 'This expense is not waiting for you');
  }
  if ((doc._v ?? null) !== data.version || doc.status !== 'pending') return changed(res);
  const a = doc.approval, me = people.find(u => u.id === userId), at = a.at + 1;
  const status = data.decision === 'reject' ? 'rejected' : at >= a.steps.length ? 'unpaid' : 'pending';
  const entry = { round: a.round, step: a.at, by: userId, byName: me.name || me.email, decision: data.decision, note: data.note, at: new Date().toISOString() };
  const saved = await Expenses(ctx).findOneAndUpdate(
    { schoolId: ctx.schoolId, id: doc.id, status: 'pending', ...versionOf(doc) },
    { $set: { status, 'approval.at': data.decision === 'approve' ? at : a.at }, $push: { 'approval.log': entry }, $inc: { _v: 1 } }, { new: true },
  ).lean();
  if (!saved) return changed(res);
  log(req, data.decision === 'approve' ? 'expense_approved' : 'expense_rejected', { type: 'expense', id: doc.id, label: doc.expenseNumber }, { step: a.at + 1, of: a.steps.length, total: doc.total, note: data.note });
  if (status === 'pending') await _askDeciders(ctx, saved, userId);
  else await tell(ctx, [doc.createdBy, a.submittedBy], userId, `Expense ${doc.expenseNumber} was ${status === 'rejected' ? 'not approved' : 'approved'}`, `${doc.title}, ${doc.payeeName}: ${doc.total.toLocaleString('en-US')}.${data.note ? ` ${entry.byName} wrote: ${data.note}` : ''}`);
  return ok(res, await _shown(ctx, saved, userId));
}));

/* ── Payroll, as totals for a month ─────────────────────────── */
router.get('/expenses/payroll', authMiddleware, PLAN, MODGATE, ON, adminOrSub('finance', 'expenses', 'read'), handler('GET /expenses/payroll', async (req, res, ctx) => {
  const month = strParam(req.query.period) || today().slice(0, 7);
  if (!Month.safeParse(month).success) return E.badRequest(res, 'Choose a month');
  return ok(res, await payrollMonth(ctx, month));
}));

module.exports = router;
