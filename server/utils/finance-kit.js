'use strict';
/* ============================================================
   Msingi — what the Finance routes share (v5.330.0)

   Input shapes, refusals, the school's one settings row (finance_config) and
   the list / create / change handlers behind items, customers and suppliers.
   Used by routes/finance-income.js and routes/finance-expenses.js.
   ============================================================ */
const { z } = require('zod');
const { v4: uuidv4 } = require('uuid');
const { tenantModel } = require('./tenant-model');
const { ok, created, fail, paginate, parsePagination, E, strParam } = require('./response');
const { round } = require('./invoice-math');
const { METHODS, isPaidAt } = require('./payment-rules');
const { usableAccount } = require('./money-accounts');
const AuditService = require('../services/audit');

/* ── Shapes ─────────────────────────────────────────────────── */
const text = max => z.string().trim().max(max);
const name = z.string().trim().min(1, 'Give it a name').max(150);
const Reason = z.string().trim().min(3, 'Say why, in a few words').max(300);
const isDay = v => /^\d{4}-\d{2}-\d{2}$/.test(v) && !isNaN(new Date(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) === v;
const Day = z.string().refine(isDay, 'Enter a real date');
const PastDay = Day.refine(isPaidAt, 'Enter a date that is not in the future');
const amount = z.number().positive('Enter an amount above 0').max(1e12).refine(n => round(n) === n, 'Use at most 2 decimal places');
const version = z.number().nullable(); // the _v the person had on screen
const Categories = z.array(z.object({ id: z.string().max(60).nullish(), name, active: z.boolean().default(true) })).min(1).max(60);

const Money = {
  amount, method: z.enum(METHODS),
  paidAt: z.string().refine(isPaidAt, 'Enter a real date that is not in the future').optional(),
  reference: text(100).optional(), notes: text(500).optional(), accountId: z.string().max(60).nullish(),
};
const ReverseSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('mistake'), reason: Reason }),
  z.object({ ...Money, kind: z.literal('refund'), reason: Reason, stillOwed: z.boolean() }),
]);
/** Name and contact details: customers and suppliers. */
const Contact = {
  name, phone: text(40).default(''), email: z.union([z.literal(''), z.string().trim().email('Check the email address').max(200)]).default(''),
  address: text(300).default(''), notes: text(500).default(''), active: z.boolean().default(true),
};

/* ── Answers ────────────────────────────────────────────────── */
function parse(schema, body, res) {
  const r = schema.safeParse(body ?? {});
  if (r.success) return r.data;
  E.validation(res, r.error.issues.map(i => ({ field: i.path.join('.'), message: i.message })));
  return null;
}
const handler = (label, fn) => async (req, res) => {
  try { await fn(req, res, { schoolId: req.jwtUser.schoolId }, req.jwtUser.userId); }
  catch (err) { console.error(`[finance ${label}]`, err); if (!res.headersSent) E.serverError(res); }
};
const refused = (res, { code, message }) => fail(res, code, message, code === 'NOT_FOUND' ? 404 : code === 'FORBIDDEN' ? 403 : ['CHANGED', 'PAYMENT_CHANGED', 'INVOICE_CHANGED', 'MAYBE_RECORDED'].includes(code) ? 409 : 400);
const changed = res => fail(res, 'CHANGED', 'Someone else changed this after you opened it. Yours was not saved. Look at it again, then make your change.', 409);
const log = (req, action, target, details) => AuditService.log({ action: `finance.${action}`, actor: req.jwtUser, schoolId: req.jwtUser.schoolId, target, details, req });
const rx = s => new RegExp(s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
const day = v => (isDay(v || '') ? v : undefined);
const range = q => ({ dateFrom: day(strParam(q.dateFrom)), dateTo: day(strParam(q.dateTo)) });
const clean = ({ _id, __v, ...d }) => d;
const today = () => new Date().toISOString().slice(0, 10);
const isAdmin = ({ role, roles = [] }) => [role, ...roles].some(r => r === 'admin' || r === 'superadmin');

/* ── The school's settings row ──────────────────────────────── */
/* What a school starts with; saved as its own the first time it changes them. */
const _starter = rows => rows.map(([id, label]) => ({ id, name: label, active: true }));
const DEFAULT_CATEGORIES = _starter([['uniform_books', 'Uniforms and books'], ['hire', 'Hire of hall, bus or grounds'], ['events', 'Events and trips'], ['donations', 'Donations and grants'], ['other', 'Other']]);
const DEFAULT_EXPENSE_CATEGORIES = _starter([
  ['teaching', 'Books and teaching materials'], ['activities', 'School activities and events'], ['development', 'Building and development'],
  ['repairs', 'Repairs and maintenance'], ['utilities', 'Electricity, water and internet'], ['rent', 'Rent'], ['food', 'Food and catering'],
  ['transport', 'Transport and fuel'], ['office', 'Office and stationery'], ['statutory', 'Taxes and statutory payments'], ['bank', 'Bank and M-Pesa charges'], ['other', 'Other'],
]);

async function config(ctx) {
  const c = await tenantModel('finance_config', ctx).findOne({ schoolId: ctx.schoolId }).lean();
  return {
    categories: c?.categories?.length ? c.categories : DEFAULT_CATEGORIES,
    expenseCategories: c?.expenseCategories?.length ? c.expenseCategories : DEFAULT_EXPENSE_CATEGORIES,
    approvalSteps: c?.approvalSteps || [],
    stockCategories: c?.stockCategories || [], // [{ stockCategoryId, categoryId }]: which kind of expense an Inventory category is bought under
    invoiceNotes: c?.invoiceNotes || '', paymentDetails: c?.paymentDetails || '', methodRules: c?.methodRules || [], version: c?._v ?? null,
  };
}
/** Saves part of the one settings row, only over the version that was read. */
async function saveConfig(ctx, seen, $set) {
  const Config = tenantModel('finance_config', ctx);
  if (seen === null) {
    try { return (await Config.create({ id: uuidv4(), schoolId: ctx.schoolId, _v: 1, ...$set })); }
    catch (err) { if (err?.code === 11000) return null; throw err; } // someone else just saved the first one
  }
  return Config.findOneAndUpdate({ schoolId: ctx.schoolId, _v: seen }, { $set, $inc: { _v: 1 } }, { new: true }).lean();
}
/** The list to save, or null after answering. One in use by past entries can be switched off, not dropped. */
function nextCategories(before, wanted, res) {
  const next = wanted.map(c => ({ id: c.id || uuidv4(), name: c.name, active: c.active }));
  const gone = before.find(c => !next.some(n => n.id === c.id));
  if (gone) { E.badRequest(res, `Switch off "${gone.name}" instead of removing it, so past entries keep their category`); return null; }
  if (new Set(next.map(c => c.name.toLowerCase())).size !== next.length) { E.badRequest(res, 'Two categories have the same name'); return null; }
  return next;
}

/* An account may be left out (the method's rule then decides), but never wrong. */
async function accountOk(ctx, id, res) {
  if (!id || await usableAccount(ctx, id)) return true;
  E.validation(res, [{ field: 'accountId', message: 'Choose one of the accounts in use' }]);
  return false;
}

/**
 * Handlers for a simple list the school keeps. Nothing is deleted: a record no
 * longer used is switched off (active: false).
 */
function listHandlers({ path, open, schema, label, searchKeys, prepare = async () => ({}) }) {
  return {
    list: handler(`GET ${path}`, async (req, res, ctx) => {
      const { page, limit, skip } = parsePagination(req.query);
      const q = strParam(req.query.search);
      const filter = { schoolId: ctx.schoolId, ...(strParam(req.query.all) === '1' ? {} : { active: { $ne: false } }), ...(q ? { $or: searchKeys.map(k => ({ [k]: rx(q) })) } : {}) };
      const [docs, total] = await Promise.all([open(ctx).find(filter).sort({ name: 1, _id: 1 }).skip(skip).limit(limit).lean(), open(ctx).countDocuments(filter)]);
      return ok(res, docs.map(clean), paginate(page, limit, total));
    }),
    create: handler(`POST ${path}`, async (req, res, ctx, userId) => {
      const data = parse(schema, req.body, res);
      const extra = data && await prepare(ctx, data, res);
      if (!extra) return;
      const doc = { id: uuidv4(), schoolId: ctx.schoolId, ...data, ...extra, _v: 1, createdBy: userId };
      await open(ctx).create(doc);
      log(req, `${label}_created`, { type: label, id: doc.id, label: doc.name }, {});
      return created(res, doc);
    }),
    change: handler(`PUT ${path}/:id`, async (req, res, ctx, userId) => {
      const data = parse(schema.extend({ version }), req.body, res);
      if (!data) return;
      const { version: seen, ...set } = data;
      const before = await open(ctx).findOne({ schoolId: ctx.schoolId, id: req.params.id }).lean();
      if (!before) return E.notFound(res, 'Not found');
      const extra = await prepare(ctx, data, res, before);
      if (!extra) return;
      const saved = await open(ctx).findOneAndUpdate({ schoolId: ctx.schoolId, id: req.params.id, _v: seen }, { $set: { ...set, ...extra, updatedBy: userId }, $inc: { _v: 1 } }, { new: true }).lean();
      if (!saved) return changed(res);
      log(req, `${label}_changed`, { type: label, id: saved.id, label: saved.name }, { before: Object.fromEntries(Object.keys(set).filter(k => before[k] !== saved[k]).map(k => [k, before[k]])) });
      return ok(res, clean(saved));
    }),
  };
}

module.exports = {
  text, name, Reason, isDay, Day, PastDay, amount, version, Categories, Money, ReverseSchema, Contact,
  parse, handler, refused, changed, log, rx, day, range, clean, today, isAdmin,
  config, saveConfig, nextCategories, accountOk, listHandlers,
};
