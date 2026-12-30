/* ============================================================
   Msingi — /api/finance  Income and Accounts (v5.329.0)

   Everything here answers 403 until the school switches it on
   (utils/full-finance.js), except the switch itself and /accounts/options.
   Permission rows, strict, held by Admin: finance__income, finance__accounts,
   finance__reverse_payment. Nothing is deleted: items, customers and accounts
   are switched off, invoices voided, receipts reversed, transfers cancelled.

   Rules live in utils/income-ledger.js, income-view.js, money-accounts.js.
   ============================================================ */
'use strict';
const express = require('express');
const { z } = require('zod');
const { v4: uuidv4 } = require('uuid');

const { authMiddleware } = require('../middleware/auth');
const { moduleGate } = require('../middleware/module-gate');
const { planGate } = require('../middleware/plan');
const { rbac } = require('../middleware/rbac');
const { adminOrSub } = require('../middleware/explicit-sub');
const { _model } = require('../utils/model');
const { tenantModel, tenantContext } = require('../utils/tenant-model');
const { ok, created, fail, paginate, parsePagination, E, strParam } = require('../utils/response');
const { nextIncomeInvoiceNumber } = require('../utils/counters');
const { round, calcInvoiceTotals } = require('../utils/invoice-math');
const { versionOf } = require('../utils/invoice-settle');
const { METHODS, isPaidAt, storedPaidAt } = require('../utils/payment-rules');
const { isFullFinance, requireFullFinance } = require('../utils/full-finance');
const { receiveIncome } = require('../utils/income-ledger');
const { incomeTotals, incomeRows } = require('../utils/income-view');
const { reversePayment } = require('../utils/payment-reversal');
const { listUnmatched } = require('../utils/mpesa-unmatched');
const { ACCOUNT_TYPES, accountBalances, accountFor, usableAccount } = require('../utils/money-accounts');
const AuditService = require('../services/audit');

const router = express.Router();
const PLAN = planGate('finance');
const MODGATE = moduleGate('finance');
const ON = requireFullFinance;

/* ── Shapes ─────────────────────────────────────────────────── */
const text = max => z.string().trim().max(max);
const name = z.string().trim().min(1, 'Give it a name').max(150);
const Reason = z.string().trim().min(3, 'Say why, in a few words').max(300);
const isDay = v => /^\d{4}-\d{2}-\d{2}$/.test(v) && !isNaN(new Date(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) === v;
const Day = z.string().refine(isDay, 'Enter a real date');
const PastDay = Day.refine(isPaidAt, 'Enter a date that is not in the future');
const amount = z.number().positive('Enter an amount above 0').max(1e12).refine(n => round(n) === n, 'Use at most 2 decimal places');
const version = z.number().nullable(); // the _v the person had on screen

const Money = {
  amount, method: z.enum(METHODS),
  paidAt: z.string().refine(isPaidAt, 'Enter a real date that is not in the future').optional(),
  reference: text(100).optional(), notes: text(500).optional(), accountId: z.string().max(60).nullish(),
};
const ItemSchema = z.object({ name, description: text(200).default(''), unitPrice: z.number().min(0).max(1e12), categoryId: z.string().max(60).nullish(), active: z.boolean().default(true) });
const CustomerSchema = z.object({
  name, phone: text(40).default(''), email: z.union([z.literal(''), z.string().trim().email('Check the email address').max(200)]).default(''),
  address: text(300).default(''), notes: text(500).default(''), studentId: z.string().max(60).nullish(), active: z.boolean().default(true),
});
const InvoiceSchema = z.object({
  customerId: z.string().min(1, 'Choose who it is for'),
  title: z.string().trim().min(1, 'Say what it is for').max(200),
  invoiceDate: Day, dueDate: Day.nullish(),
  lineItems: z.array(z.object({
    itemId: z.string().max(60).nullish(), description: z.string().trim().min(1, 'Describe each line').max(200),
    quantity: z.number().positive().max(1e6), unitPrice: z.number().min(0).max(1e12), categoryId: z.string().max(60).nullish(),
  })).min(1, 'Add at least one line').max(100),
  discountPct: z.number().min(0).max(100).default(0),
  notes: text(1000).default(''),
}).refine(d => !d.dueDate || d.dueDate >= d.invoiceDate, { path: ['dueDate'], message: 'The due date is before the invoice date' });
const OtherSchema = z.object({ ...Money, categoryId: z.string().min(1, 'Choose a category'), receivedFrom: z.string().trim().min(1, 'Say who it came from').max(150), description: text(300).default('') });
const ReverseSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('mistake'), reason: Reason }),
  z.object({ ...Money, kind: z.literal('refund'), reason: Reason, stillOwed: z.boolean() }),
]);
const AccountSchema = z.object({ name, type: z.enum(ACCOUNT_TYPES), openingBalance: z.number().min(-1e12).max(1e12), openingDate: PastDay, active: z.boolean().default(true) });
const SettingsSchema = z.object({
  categories: z.array(z.object({ id: z.string().max(60).nullish(), name, active: z.boolean().default(true) })).min(1).max(60),
  invoiceNotes: text(1000).default(''), paymentDetails: text(1000).default(''),
  version,
});

/* ── Helpers ────────────────────────────────────────────────── */
function _parse(schema, body, res) {
  const r = schema.safeParse(body ?? {});
  if (r.success) return r.data;
  E.validation(res, r.error.issues.map(i => ({ field: i.path.join('.'), message: i.message })));
  return null;
}
const _h = (label, fn) => async (req, res) => {
  try { await fn(req, res, { schoolId: req.jwtUser.schoolId }, req.jwtUser.userId); }
  catch (err) { console.error(`[finance ${label}]`, err); if (!res.headersSent) E.serverError(res); }
};
const _refused = (res, { code, message }) => fail(res, code, message, code === 'NOT_FOUND' ? 404 : ['CHANGED', 'PAYMENT_CHANGED'].includes(code) ? 409 : 400);
const _changed = res => fail(res, 'CHANGED', 'Someone else changed this after you opened it. Yours was not saved. Look at it again, then make your change.', 409);
const _log = (req, action, target, details) => AuditService.log({ action: `finance.${action}`, actor: req.jwtUser, schoolId: req.jwtUser.schoolId, target, details, req });
const _rx = s => new RegExp(s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
const _day = v => (isDay(v || '') ? v : undefined);
const _clean = ({ _id, __v, ...d }) => d;
const _today = () => new Date().toISOString().slice(0, 10);

/* What a school starts with; saved as its own the first time it changes them. */
const DEFAULT_CATEGORIES = [['uniform_books', 'Uniforms and books'], ['hire', 'Hire of hall, bus or grounds'], ['events', 'Events and trips'], ['donations', 'Donations and grants'], ['other', 'Other']]
  .map(([id, label]) => ({ id, name: label, active: true }));

async function _config(ctx) {
  const c = await tenantModel('finance_config', ctx).findOne({ schoolId: ctx.schoolId }).lean();
  return { categories: c?.categories?.length ? c.categories : DEFAULT_CATEGORIES, invoiceNotes: c?.invoiceNotes || '', paymentDetails: c?.paymentDetails || '', methodRules: c?.methodRules || [], version: c?._v ?? null };
}
/** Saves part of the one settings row, only over the version that was read. */
async function _saveConfig(ctx, seen, $set) {
  const Config = tenantModel('finance_config', ctx);
  if (seen === null) {
    try { return (await Config.create({ id: uuidv4(), schoolId: ctx.schoolId, _v: 1, ...$set })); }
    catch (err) { if (err?.code === 11000) return null; throw err; } // someone else just saved the first one
  }
  return Config.findOneAndUpdate({ schoolId: ctx.schoolId, _v: seen }, { $set, $inc: { _v: 1 } }, { new: true }).lean();
}

/* An account may be left out (the method's rule then decides), but never wrong. */
async function _accountOk(ctx, id, res) {
  if (!id || await usableAccount(ctx, id)) return true;
  E.validation(res, [{ field: 'accountId', message: 'Choose one of the accounts in use' }]);
  return false;
}

/* ── The switch ─────────────────────────────────────────────── */
router.put('/full-finance', authMiddleware, PLAN, MODGATE, /* rbac: dynamic, Admin only (checked first below) */ _h('PUT /full-finance', async (req, res, ctx, userId) => {
  const { role, roles = [] } = req.jwtUser;
  if (![role, ...roles].some(r => r === 'admin' || r === 'superadmin')) return E.forbidden(res, 'Only an Admin can switch this on or off');
  const data = _parse(z.object({ enabled: z.boolean() }), req.body, res);
  if (!data) return;
  await _model('schools').updateOne({ id: ctx.schoolId }, { $set: { fullFinance: { enabled: data.enabled, changedAt: new Date().toISOString(), changedBy: userId } } });
  _log(req, 'full_finance_switched', { type: 'school', id: ctx.schoolId, label: 'Income and Accounts' }, { enabled: data.enabled });
  return ok(res, { enabled: data.enabled });
}));

/* ── Settings ───────────────────────────────────────────────── */
router.get('/income/settings', authMiddleware, PLAN, MODGATE, ON, adminOrSub('finance', 'income', 'read'), _h('GET /income/settings', async (req, res, ctx) => {
  const { methodRules, ...rest } = await _config(ctx);
  return ok(res, rest);
}));

router.put('/income/settings', authMiddleware, PLAN, MODGATE, ON, adminOrSub('finance', 'income', 'update'), _h('PUT /income/settings', async (req, res, ctx) => {
  const data = _parse(SettingsSchema, req.body, res);
  if (!data) return;
  const before = await _config(ctx);
  if (before.version !== data.version) return _changed(res);
  const categories = data.categories.map(c => ({ id: c.id || uuidv4(), name: c.name, active: c.active }));
  // Money already carries these, so one can be switched off but not dropped.
  const gone = before.categories.filter(c => !categories.some(n => n.id === c.id));
  if (gone.length) return E.badRequest(res, `Switch off "${gone[0].name}" instead of removing it, so past income keeps its category`);
  if (new Set(categories.map(c => c.name.toLowerCase())).size !== categories.length) return E.badRequest(res, 'Two categories have the same name');
  const saved = await _saveConfig(ctx, data.version, { categories, invoiceNotes: data.invoiceNotes, paymentDetails: data.paymentDetails });
  if (!saved) return _changed(res);
  _log(req, 'income_settings_changed', { type: 'finance_config', id: ctx.schoolId, label: 'Income settings' }, { before: { categories: before.categories }, after: { categories } });
  const { methodRules, ...rest } = await _config(ctx);
  return ok(res, rest);
}));

/* ── Items and customers: the same four routes ──────────────── */
function _list(path, open, schema, label, searchKeys, prepare = async () => ({})) {
  router.get(`/income/${path}`, authMiddleware, PLAN, MODGATE, ON, adminOrSub('finance', 'income', 'read'), _h(`GET /income/${path}`, async (req, res, ctx) => {
    const { page, limit, skip } = parsePagination(req.query);
    const q = strParam(req.query.search);
    const filter = { schoolId: ctx.schoolId, ...(strParam(req.query.all) === '1' ? {} : { active: { $ne: false } }), ...(q ? { $or: searchKeys.map(k => ({ [k]: _rx(q) })) } : {}) };
    const [docs, total] = await Promise.all([open(ctx).find(filter).sort({ name: 1, _id: 1 }).skip(skip).limit(limit).lean(), open(ctx).countDocuments(filter)]);
    return ok(res, docs.map(_clean), paginate(page, limit, total));
  }));
  router.post(`/income/${path}`, authMiddleware, PLAN, MODGATE, ON, adminOrSub('finance', 'income', 'create'), _h(`POST /income/${path}`, async (req, res, ctx, userId) => {
    const data = _parse(schema, req.body, res);
    if (!data) return;
    const extra = await prepare(ctx, data, res);
    if (!extra) return;
    const doc = { id: uuidv4(), schoolId: ctx.schoolId, ...data, ...extra, _v: 1, createdBy: userId };
    await open(ctx).create(doc);
    _log(req, `${label}_created`, { type: label, id: doc.id, label: doc.name }, {});
    return created(res, doc);
  }));
  router.put(`/income/${path}/:id`, authMiddleware, PLAN, MODGATE, ON, adminOrSub('finance', 'income', 'update'), _h(`PUT /income/${path}/:id`, async (req, res, ctx, userId) => {
    const data = _parse(schema.extend({ version }), req.body, res);
    if (!data) return;
    const { version: seen, ...set } = data;
    const before = await open(ctx).findOne({ schoolId: ctx.schoolId, id: req.params.id }).lean();
    if (!before) return E.notFound(res, 'Not found');
    const extra = await prepare(ctx, data, res);
    if (!extra) return;
    const saved = await open(ctx).findOneAndUpdate({ schoolId: ctx.schoolId, id: req.params.id, _v: seen }, { $set: { ...set, ...extra, updatedBy: userId }, $inc: { _v: 1 } }, { new: true }).lean();
    if (!saved) return _changed(res);
    _log(req, `${label}_changed`, { type: label, id: saved.id, label: saved.name }, { before: Object.fromEntries(Object.keys(set).filter(k => before[k] !== saved[k]).map(k => [k, before[k]])) });
    return ok(res, _clean(saved));
  }));
}
_list('items', ctx => tenantModel('finance_items', ctx), ItemSchema, 'item', ['name', 'description'], async (ctx, d, res) => {
  if (!d.categoryId || (await _config(ctx)).categories.some(c => c.id === d.categoryId)) return {};
  E.validation(res, [{ field: 'categoryId', message: 'Choose one of the school\'s categories' }]);
  return null;
});
_list('customers', ctx => tenantModel('finance_customers', ctx), CustomerSchema, 'customer', ['name', 'phone', 'email', 'studentName'], async (ctx, d, res) => {
  if (!d.studentId) return { studentId: null, studentName: null };
  const s = await tenantModel('students', ctx).findOne({ schoolId: ctx.schoolId, id: d.studentId }).select('firstName lastName').lean();
  if (s) return { studentName: `${s.firstName} ${s.lastName}`.trim() };
  E.validation(res, [{ field: 'studentId', message: 'Student not found' }]);
  return null;
});

/* ── Extra invoices ─────────────────────────────────────────── */
const Invoices = ctx => tenantModel('income_invoices', ctx);

/* Totals and names are worked out here, never taken from the browser. */
async function _invoiceBody(ctx, d, res) {
  const [customer, { categories }] = await Promise.all([
    tenantModel('finance_customers', ctx).findOne({ schoolId: ctx.schoolId, id: d.customerId }).lean(), _config(ctx),
  ]);
  if (!customer) { E.validation(res, [{ field: 'customerId', message: 'Customer not found' }]); return null; }
  if (d.lineItems.some(l => l.categoryId && !categories.some(c => c.id === l.categoryId))) { E.validation(res, [{ field: 'lineItems', message: 'Choose one of the school\'s categories' }]); return null; }
  const { subtotal, discountAmount, total } = calcInvoiceTotals(d.lineItems, d.discountPct, 0);
  if (!(total > 0)) { E.validation(res, [{ field: 'lineItems', message: 'The invoice comes to 0. Add a price' }]); return null; }
  return { ...d, dueDate: d.dueDate || null, subtotal, discountAmount, total, customerName: customer.name, customerPhone: customer.phone, customerEmail: customer.email, customerAddress: customer.address, studentId: customer.studentId || null, studentName: customer.studentName || null };
}

router.get('/income/invoices', authMiddleware, PLAN, MODGATE, ON, adminOrSub('finance', 'income', 'read'), _h('GET /income/invoices', async (req, res, ctx) => {
  const { page, limit, skip } = parsePagination(req.query);
  const status = strParam(req.query.status), q = strParam(req.query.search), customerId = strParam(req.query.customerId);
  const filter = { schoolId: ctx.schoolId, ...(customerId ? { customerId } : {}) };
  if (status === 'overdue') Object.assign(filter, { status: { $in: ['unpaid', 'partial'] }, dueDate: { $lt: _today(), $ne: null } });
  else if (status === 'owing') filter.status = { $in: ['unpaid', 'partial'] };
  else if (status) filter.status = status;
  if (q) filter.$or = ['invoiceNumber', 'customerName', 'title'].map(k => ({ [k]: _rx(q) }));
  const [docs, total] = await Promise.all([Invoices(ctx).find(filter).sort({ createdAt: -1, _id: -1 }).skip(skip).limit(limit).lean(), Invoices(ctx).countDocuments(filter)]);
  return ok(res, docs.map(_clean), paginate(page, limit, total));
}));

router.get('/income/invoices/:id', authMiddleware, PLAN, MODGATE, ON, adminOrSub('finance', 'income', 'read'), _h('GET /income/invoices/:id', async (req, res, ctx) => {
  const doc = await Invoices(ctx).findOne({ schoolId: ctx.schoolId, id: req.params.id }).lean();
  if (!doc) return E.notFound(res, 'Invoice not found');
  const receipts = await tenantModel('income_receipts', ctx).find({ schoolId: ctx.schoolId, $or: [{ invoiceId: doc.id }, { relatedInvoiceId: doc.id }] }).sort({ createdAt: 1, _id: 1 }).lean();
  return ok(res, { ..._clean(doc), receipts: receipts.map(_clean) });
}));

router.post('/income/invoices', authMiddleware, PLAN, MODGATE, ON, adminOrSub('finance', 'income', 'create'), _h('POST /income/invoices', async (req, res, ctx, userId) => {
  const { issue, ...body } = req.body ?? {};
  const data = _parse(InvoiceSchema, body, res);
  const full = data && await _invoiceBody(ctx, data, res);
  if (!full) return;
  const school = await _model('schools').findOne({ id: ctx.schoolId }).select('currency').lean();
  const invoiceNumber = await nextIncomeInvoiceNumber(ctx.schoolId, n => Invoices(ctx).exists({ schoolId: ctx.schoolId, invoiceNumber: n }).then(hit => hit !== null));
  const now = new Date().toISOString();
  const doc = { id: uuidv4(), schoolId: ctx.schoolId, invoiceNumber, currency: school?.currency || 'KES', ...full, amountPaid: 0, balance: full.total, status: issue === true ? 'unpaid' : 'draft', ...(issue === true ? { issuedAt: now, issuedBy: userId } : {}), _v: 1, createdBy: userId };
  await Invoices(ctx).create(doc);
  _log(req, 'income_invoice_created', { type: 'income_invoice', id: doc.id, label: invoiceNumber }, { customer: doc.customerName, total: doc.total, status: doc.status });
  return created(res, doc);
}));

router.put('/income/invoices/:id', authMiddleware, PLAN, MODGATE, ON, adminOrSub('finance', 'income', 'update'), _h('PUT /income/invoices/:id', async (req, res, ctx, userId) => {
  const { version: v, issue: _i, ...body } = req.body ?? {};
  const seen = _parse(z.object({ version }), { version: v }, res);
  const data = seen && _parse(InvoiceSchema, body, res);
  if (!data) return;
  const before = await Invoices(ctx).findOne({ schoolId: ctx.schoolId, id: req.params.id }).lean();
  if (!before) return E.notFound(res, 'Invoice not found');
  if (before.status === 'voided') return E.badRequest(res, 'A voided invoice cannot be changed');
  if ((before._v ?? null) !== seen.version) return _changed(res);
  const full = await _invoiceBody(ctx, data, res);
  if (!full) return;
  const paid = before.amountPaid || 0;
  if (full.total < paid) return E.badRequest(res, `${paid} was already received, so the invoice cannot come to less than that`);
  const balance = round(full.total - paid);
  const status = before.status === 'draft' ? 'draft' : balance <= 0 ? 'paid' : paid > 0 ? 'partial' : 'unpaid';
  const saved = await Invoices(ctx).findOneAndUpdate({ schoolId: ctx.schoolId, id: before.id, ...versionOf(before) }, { $set: { ...full, balance, status, updatedBy: userId }, $inc: { _v: 1 } }, { new: true }).lean();
  if (!saved) return _changed(res);
  _log(req, 'income_invoice_changed', { type: 'income_invoice', id: saved.id, label: saved.invoiceNumber }, { before: { total: before.total, customer: before.customerName }, after: { total: saved.total, customer: saved.customerName } });
  return ok(res, _clean(saved));
}));

router.post('/income/invoices/:id/issue', authMiddleware, PLAN, MODGATE, ON, adminOrSub('finance', 'income', 'create'), _h('POST /income/invoices/:id/issue', async (req, res, ctx, userId) => {
  const doc = await Invoices(ctx).findOneAndUpdate({ schoolId: ctx.schoolId, id: req.params.id, status: 'draft' }, { $set: { status: 'unpaid', issuedAt: new Date().toISOString(), issuedBy: userId }, $inc: { _v: 1 } }, { new: true }).lean();
  if (!doc) return E.badRequest(res, 'Only a draft invoice can be issued');
  _log(req, 'income_invoice_issued', { type: 'income_invoice', id: doc.id, label: doc.invoiceNumber }, { total: doc.total });
  return ok(res, _clean(doc));
}));

router.post('/income/invoices/:id/void', authMiddleware, PLAN, MODGATE, ON, adminOrSub('finance', 'income', 'delete'), _h('POST /income/invoices/:id/void', async (req, res, ctx, userId) => {
  const data = _parse(z.object({ reason: Reason }), req.body, res);
  if (!data) return;
  const doc = await Invoices(ctx).findOne({ schoolId: ctx.schoolId, id: req.params.id }).lean();
  if (!doc) return E.notFound(res, 'Invoice not found');
  if (doc.status === 'voided') return E.badRequest(res, 'This invoice is already voided');
  if (doc.amountPaid > 0) return E.badRequest(res, 'Money was received on this invoice. Reverse or refund it first, then void the invoice');
  const saved = await Invoices(ctx).findOneAndUpdate({ schoolId: ctx.schoolId, id: doc.id, ...versionOf(doc) }, { $set: { status: 'voided', voidedAt: new Date().toISOString(), voidedBy: userId, voidReason: data.reason }, $inc: { _v: 1 } }, { new: true }).lean();
  if (!saved) return _changed(res);
  _log(req, 'income_invoice_voided', { type: 'income_invoice', id: doc.id, label: doc.invoiceNumber }, { total: doc.total, reason: data.reason });
  return ok(res, _clean(saved));
}));

/* ── Money received ─────────────────────────────────────────── */
async function _receive(req, res, args, status = created) {
  const r = await receiveIncome({ ...req.jwtUser, ...args });
  if (r.error) return _refused(res, r.error);
  _log(req, args.txnId ? 'mpesa_matched' : 'income_received', { type: 'income_receipt', id: r.receipt.id, label: r.receipt.receiptNumber }, { amount: r.receipt.amount, method: r.receipt.method, from: r.receipt.receivedFrom, invoice: r.receipt.invoiceNumber, mpesaCode: r.receipt.mpesaCode });
  return status(res, { receipt: _clean(r.receipt), invoice: r.invoice && _clean(r.invoice) });
}

router.post('/income/invoices/:id/payments', authMiddleware, PLAN, MODGATE, ON, adminOrSub('finance', 'income', 'create'), _h('POST /income/invoices/:id/payments', async (req, res, ctx) => {
  const data = _parse(z.object({ ...Money, seenBalance: z.number() }), req.body, res);
  if (!data || !await _accountOk(ctx, data.accountId, res)) return;
  const { seenBalance, ...money } = data;
  return _receive(req, res, { invoiceId: req.params.id, seenBalance, money: { ...money, paidAt: storedPaidAt(money.paidAt) } });
}));

const _category = async (ctx, id, res) => {
  const c = (await _config(ctx)).categories.find(x => x.id === id && x.active !== false);
  if (!c) E.validation(res, [{ field: 'categoryId', message: 'Choose one of the school\'s categories' }]);
  return c;
};

router.post('/income/other', authMiddleware, PLAN, MODGATE, ON, adminOrSub('finance', 'income', 'create'), _h('POST /income/other', async (req, res, ctx) => {
  const data = _parse(OtherSchema, req.body, res);
  if (!data || !await _accountOk(ctx, data.accountId, res)) return;
  const cat = await _category(ctx, data.categoryId, res);
  if (!cat) return;
  const { categoryId, receivedFrom, description, ...money } = data;
  return _receive(req, res, { other: { categoryId, categoryName: cat.name, receivedFrom, description }, money: { ...money, paidAt: storedPaidAt(money.paidAt) } });
}));

router.post('/mpesa-unmatched/:id/match-income', authMiddleware, PLAN, MODGATE, ON, adminOrSub('finance', 'income', 'create'), _h('POST /mpesa-unmatched/:id/match-income', async (req, res, ctx) => {
  const data = _parse(z.union([
    z.object({ amount, invoiceId: z.string().min(1), seenBalance: z.number() }),
    z.object({ amount, categoryId: z.string().min(1), receivedFrom: z.string().trim().min(1).max(150), description: text(300).default('') }),
  ]), req.body, res);
  if (!data) return;
  if (data.invoiceId) return _receive(req, res, { txnId: req.params.id, invoiceId: data.invoiceId, seenBalance: data.seenBalance, money: { amount: data.amount } });
  const cat = await _category(ctx, data.categoryId, res);
  if (!cat) return;
  return _receive(req, res, { txnId: req.params.id, other: { categoryId: cat.id, categoryName: cat.name, receivedFrom: data.receivedFrom, description: data.description }, money: { amount: data.amount } });
}));

router.post('/income/receipts/:id/reverse', authMiddleware, PLAN, MODGATE, ON, adminOrSub('finance', 'reverse_payment', 'create'), _h('POST /income/receipts/:id/reverse', async (req, res, ctx, userId) => {
  const data = _parse(ReverseSchema, req.body, res);
  if (!data || !await _accountOk(ctx, data.accountId, res)) return;
  const r = await reversePayment({ ...data, book: 'income', paidAt: storedPaidAt(data.paidAt), schoolId: ctx.schoolId, userId, paymentId: req.params.id });
  if (r.error) return _refused(res, r.error);
  _log(req, data.kind === 'mistake' ? 'income_reversed' : 'income_refunded', { type: 'income_receipt', id: r.original.id, label: r.original.receiptNumber }, { reversal: r.reversal.receiptNumber, amount: -r.reversal.amount, reason: data.reason });
  return created(res, { receipt: _clean(r.payment), reversal: _clean(r.reversal), invoiceBalance: r.invoice?.balance ?? null });
}));

/* ── All income, and the Finance overview ───────────────────── */
const _range = q => ({ dateFrom: _day(strParam(q.dateFrom)), dateTo: _day(strParam(q.dateTo)) });

router.get('/income', authMiddleware, PLAN, MODGATE, ON, adminOrSub('finance', 'income', 'read'), _h('GET /income', async (req, res, ctx) => {
  const { page, limit, skip } = parsePagination(req.query);
  const range = _range(req.query), source = strParam(req.query.source);
  const [{ rows, total }, totals] = await Promise.all([
    incomeRows(ctx, { ...range, source: ['fees', 'invoice', 'other'].includes(source) ? source : 'all', method: strParam(req.query.method), search: strParam(req.query.search), skip, limit }),
    incomeTotals(ctx, range),
  ]);
  return ok(res, { rows, totals }, paginate(page, limit, total));
}));

router.get('/income/overview', authMiddleware, PLAN, MODGATE, ON, adminOrSub('finance', 'income', 'read'), _h('GET /income/overview', async (req, res, ctx) => {
  const { schoolId } = ctx, today = _today();
  const owing = { schoolId, status: { $in: ['unpaid', 'partial'] } };
  const [totals, owed, overdue, drafts, unmatched, money] = await Promise.all([
    incomeTotals(ctx, _range(req.query)),
    Invoices(ctx).aggregate([{ $match: owing }, { $group: { _id: null, amount: { $sum: '$balance' }, count: { $sum: 1 } } }]),
    Invoices(ctx).countDocuments({ ...owing, dueDate: { $lt: today, $ne: null } }),
    Invoices(ctx).countDocuments({ schoolId, status: 'draft' }),
    listUnmatched(ctx), accountBalances(ctx),
  ]);
  return ok(res, {
    totals, extraOwed: { amount: round(owed[0]?.amount || 0), count: owed[0]?.count || 0, overdue }, drafts,
    unmatched: { count: unmatched.rows.length, amount: round(unmatched.rows.reduce((s, t) => s + t.left, 0)) },
    accounts: { count: money.accounts.length, notInAccount: money.notInAccount },
  });
}));

/* ── Accounts ───────────────────────────────────────────────── */
const Accounts = ctx => tenantModel('finance_accounts', ctx);

/* Names only, for the "Paid into" box of anyone who records money. */
router.get('/accounts/options', authMiddleware, PLAN, MODGATE, rbac('finance', 'read'), _h('GET /accounts/options', async (req, res, ctx) => {
  if (!await isFullFinance(ctx.schoolId)) return ok(res, []);
  const [list, { methodRules }] = await Promise.all([Accounts(ctx).find({ schoolId: ctx.schoolId, active: { $ne: false } }).select('id name type').sort({ name: 1 }).lean(), _config(ctx)]);
  const today = _today();
  return ok(res, list.map(a => ({ ..._clean(a), methods: METHODS.filter(m => accountFor(methodRules, m, today) === a.id) })));
}));

router.get('/accounts', authMiddleware, PLAN, MODGATE, ON, adminOrSub('finance', 'accounts', 'read'), _h('GET /accounts', async (req, res, ctx) => ok(res, { ...await accountBalances(ctx), version: (await _config(ctx)).version })));

async function _sameName(ctx, wanted, exceptId, res) {
  const clash = (await Accounts(ctx).find({ schoolId: ctx.schoolId }).select('id name').lean()).some(a => a.id !== exceptId && a.name.toLowerCase() === wanted.toLowerCase());
  if (clash) E.conflict(res, 'There is already an account with this name');
  return clash;
}

router.post('/accounts', authMiddleware, PLAN, MODGATE, ON, adminOrSub('finance', 'accounts', 'create'), _h('POST /accounts', async (req, res, ctx, userId) => {
  const data = _parse(AccountSchema, req.body, res);
  if (!data || await _sameName(ctx, data.name, null, res)) return;
  const doc = { id: uuidv4(), schoolId: ctx.schoolId, ...data, openingBalance: round(data.openingBalance), _v: 1, createdBy: userId };
  await Accounts(ctx).create(doc);
  _log(req, 'account_created', { type: 'finance_account', id: doc.id, label: doc.name }, { openingBalance: doc.openingBalance, openingDate: doc.openingDate });
  return created(res, doc);
}));

/* Which account a payment method goes to, from a day on. Earlier days keep theirs. */
router.put('/accounts/method-rule', authMiddleware, PLAN, MODGATE, ON, adminOrSub('finance', 'accounts', 'update'), _h('PUT /accounts/method-rule', async (req, res, ctx) => {
  const data = _parse(z.object({ method: z.enum(METHODS), accountId: z.string().max(60).nullable(), from: PastDay, version }), req.body, res);
  if (!data || !await _accountOk(ctx, data.accountId, res)) return;
  const { methodRules, version: now } = await _config(ctx);
  if (now !== data.version) return _changed(res);
  const rule = { method: data.method, accountId: data.accountId, from: data.from };
  const next = [...methodRules.filter(r => !(r.method === rule.method && r.from === rule.from)), rule].sort((a, b) => a.from.localeCompare(b.from));
  if (!await _saveConfig(ctx, now, { methodRules: next })) return _changed(res);
  _log(req, 'account_method_changed', { type: 'finance_account', id: rule.accountId || 'none', label: rule.method }, { before: methodRules.filter(r => r.method === rule.method), rule });
  return ok(res, { methodRules: next });
}));

router.put('/accounts/:id', authMiddleware, PLAN, MODGATE, ON, adminOrSub('finance', 'accounts', 'update'), _h('PUT /accounts/:id', async (req, res, ctx, userId) => {
  const data = _parse(AccountSchema.extend({ version }), req.body, res);
  if (!data) return;
  const { version: seen, ...set } = data;
  const before = await Accounts(ctx).findOne({ schoolId: ctx.schoolId, id: req.params.id }).lean();
  if (!before) return E.notFound(res, 'Account not found');
  if (await _sameName(ctx, set.name, before.id, res)) return;
  if (set.active === false) {
    const { methodRules } = await _config(ctx);
    const still = METHODS.find(m => accountFor(methodRules, m, _today()) === before.id);
    if (still) return E.badRequest(res, `${before.name} still receives ${still.replace('_', ' ')} payments. Send those to another account first`);
  }
  const saved = await Accounts(ctx).findOneAndUpdate({ schoolId: ctx.schoolId, id: before.id, _v: seen }, { $set: { ...set, updatedBy: userId }, $inc: { _v: 1 } }, { new: true }).lean();
  if (!saved) return _changed(res);
  _log(req, 'account_changed', { type: 'finance_account', id: saved.id, label: saved.name }, { before: { name: before.name, openingBalance: before.openingBalance, openingDate: before.openingDate, active: before.active }, after: set });
  return ok(res, _clean(saved));
}));

/* ── Transfers ──────────────────────────────────────────────── */
const Transfers = ctx => tenantModel('finance_transfers', ctx);

router.get('/transfers', authMiddleware, PLAN, MODGATE, ON, adminOrSub('finance', 'accounts', 'read'), _h('GET /transfers', async (req, res, ctx) => {
  const { page, limit, skip } = parsePagination(req.query);
  const filter = { schoolId: ctx.schoolId };
  const [docs, total] = await Promise.all([Transfers(ctx).find(filter).sort({ date: -1, _id: -1 }).skip(skip).limit(limit).lean(), Transfers(ctx).countDocuments(filter)]);
  return ok(res, docs.map(_clean), paginate(page, limit, total));
}));

router.post('/transfers', authMiddleware, PLAN, MODGATE, ON, adminOrSub('finance', 'accounts', 'create'), _h('POST /transfers', async (req, res, ctx, userId) => {
  const data = _parse(z.object({ fromAccountId: z.string().min(1), toAccountId: z.string().min(1), amount, date: PastDay, reference: text(100).default(''), notes: text(300).default('') }), req.body, res);
  if (!data) return;
  if (data.fromAccountId === data.toAccountId) return E.badRequest(res, 'Choose two different accounts');
  const [from, to] = await Promise.all([usableAccount(ctx, data.fromAccountId), usableAccount(ctx, data.toAccountId)]);
  if (!from || !to) return E.badRequest(res, 'Choose two of the accounts in use');
  const early = [from, to].find(a => data.date < a.openingDate);
  if (early) return E.badRequest(res, `${early.name} starts on ${early.openingDate}, so a transfer before that day is already in its opening balance`);
  const doc = { id: uuidv4(), schoolId: ctx.schoolId, ...data, fromName: from.name, toName: to.name, createdBy: userId };
  await Transfers(ctx).create(doc);
  _log(req, 'transfer_recorded', { type: 'finance_transfer', id: doc.id, label: `${from.name} to ${to.name}` }, { amount: doc.amount, date: doc.date });
  return created(res, doc);
}));

router.post('/transfers/:id/cancel', authMiddleware, PLAN, MODGATE, ON, adminOrSub('finance', 'accounts', 'delete'), _h('POST /transfers/:id/cancel', async (req, res, ctx, userId) => {
  const data = _parse(z.object({ reason: Reason }), req.body, res);
  if (!data) return;
  const doc = await Transfers(ctx).findOneAndUpdate({ schoolId: ctx.schoolId, id: req.params.id, cancelledAt: null }, { $set: { cancelledAt: new Date().toISOString(), cancelledBy: userId, cancelReason: data.reason } }, { new: true }).lean();
  if (!doc) return E.badRequest(res, 'This transfer was already cancelled');
  _log(req, 'transfer_cancelled', { type: 'finance_transfer', id: doc.id, label: `${doc.fromName} to ${doc.toName}` }, { amount: doc.amount, reason: data.reason });
  return ok(res, _clean(doc));
}));

module.exports = router;
