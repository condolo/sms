/* ============================================================
   Msingi — /api/finance  Uploaded bank and M-Pesa statements (v5.333.0)

   POST /accounts/:id/statements/check   read a CSV and say what is in it; saves nothing
   POST /accounts/:id/statements         keep it as a draft
   GET  /accounts/:id/statements         the uploads of one account
   GET  /statements/:id                  its lines, and what each could be
   POST /statements/:id/remove           take back an upload nothing was confirmed from
   POST /statements/:id/match            lines that are recorded already (many at once)
   POST /statements/:id/plan             remember what lines are, without adding them
   POST /statements/:id/leave-out        lines that should not be added, with the reason
   POST /statement-lines/:id/confirm     add one line, or part of it, to the books
   POST /statement-lines/:id/reopen      undo a match or a leaving out

   Answers 403 until the school switches full finance on. finance__accounts lets a
   person upload and match; adding anything also needs the row for that kind of
   entry (utils/statement-confirm.js). A draft changes no balance and no report.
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
const { ok, created, paginate, parsePagination, E, fail } = require('../utils/response');
const { requireFullFinance } = require('../utils/full-finance');
const { round } = require('../utils/invoice-math');
const { together } = require('../utils/invoice-settle');
const { expenseBody } = require('../utils/expense-body');
const { namesOf, findHeader, readRows, guessColumns, readStatement, COLUMNS } = require('../utils/statement-file');
const { Lines, releaseLines } = require('../utils/statement-lines');
const { statementView } = require('../utils/statement-view');
const { Plan, mayConfirm, planProblem, matchLines, confirmLine, CHANGED } = require('../utils/statement-confirm');
const { text, Reason, parse, handler, refused, changed, log, clean } = require('../utils/finance-kit');
const { _notifyPaymentReceived } = require('./finance');
const { _askDeciders } = require('./finance-expenses');

const router = express.Router();
const PLAN = planGate('finance');
const MODGATE = moduleGate('finance');
const ON = requireFullFinance;

const Statements = ctx => tenantModel('finance_statements', ctx);
const _account = async (ctx, id, res) => {
  const a = await tenantModel('finance_accounts', ctx).findOne({ schoolId: ctx.schoolId, id }).lean();
  if (!a) E.notFound(res, 'Account not found');
  return a;
};
const _statement = async (ctx, id, res) => {
  const s = await Statements(ctx).findOne({ schoolId: ctx.schoolId, id, removedAt: null }).lean();
  if (!s) E.notFound(res, 'Upload not found');
  return s;
};

/* ── Reading a file ─────────────────────────────────────────── */
const at = z.number().int().min(0).max(200);
const FileSchema = z.object({
  fileName: text(200).default(''), csv: z.string().min(1, 'The file is empty').max(3_500_000, 'This file is too large. Upload one month at a time'),
  headerRow: z.number().int().min(-1).max(60).optional(),
  columns: z.object(Object.fromEntries(COLUMNS.map(k => [k, at.nullish()]))).optional(),
  order: z.enum(['dmy', 'mdy']).nullish(),
});

/** What is in the file, and which of its lines are new to this account. */
async function _read(ctx, account, data) {
  const { rows, problem } = readRows(data.csv);
  if (problem) return { problem };
  // The person's own choice, else how this account's last file was laid out, else by the column names.
  let found = guessColumns(rows), order = data.order || null, remembered = false;
  const seen = account.statementFormat;
  const again = seen && !data.columns ? findHeader(rows, seen.header) : -1;
  if (again >= 0) { found = { headerRow: again, columns: seen.columns }; order ||= seen.order; remembered = true; }
  const headerRow = data.headerRow ?? found.headerRow;
  const columns = Object.fromEntries(Object.entries(data.columns || found.columns).filter(([, v]) => Number.isInteger(v)));
  const width = Math.max(...rows.slice(0, 60).map(r => r.length));
  const names = namesOf(rows[headerRow], width);
  const layout = { headerRow, columns, order, remembered, names, sample: rows.slice(headerRow + 1, headerRow + 4) };
  const read = readStatement(data.csv, { headerRow, columns, order, openingDate: account.openingDate });
  if (read.problem) return { layout, needs: read.problem };
  if (read.askOrder) return { layout, askOrder: read.sample };

  const known = await Lines(ctx).find({ schoolId: ctx.schoolId, accountId: account.id, date: { $gte: read.dateFrom, $lte: read.dateTo } }).select('mark date amount reference').lean();
  const marks = new Set(known.map(l => l.mark));
  const fresh = read.lines.filter(l => !marks.has(l.mark)).map(l => ({
    ...l, alike: known.some(k => k.date === l.date && k.amount === l.amount && (!k.reference || !l.reference)),
  }));
  const sum = sign => round(fresh.filter(l => Math.sign(l.amount) === sign).reduce((s, l) => s + Math.abs(l.amount), 0));
  return {
    layout, fresh,
    summary: {
      lines: read.lines.length, fresh: fresh.length, repeated: read.lines.length - fresh.length, early: read.early, failed: read.failed, noAmount: read.noAmount,
      unread: read.unread, gaps: read.gaps, order: read.order, orderAsked: read.orderAsked, dateFrom: read.dateFrom, dateTo: read.dateTo,
      moneyIn: sum(1), moneyOut: sum(-1), openingDate: account.openingDate, first: fresh.slice(0, 5).map(({ mark: _m, ...l }) => l),
      balanceChecked: Number.isInteger(columns.balance),
    },
  };
}

router.post('/accounts/:id/statements/check', authMiddleware, PLAN, MODGATE, ON, adminOrSub('finance', 'accounts', 'create'), handler('POST /accounts/:id/statements/check', async (req, res, ctx) => {
  const data = parse(FileSchema, req.body, res), account = data && await _account(ctx, req.params.id, res);
  if (!account) return;
  const { problem, layout, needs, askOrder, summary } = await _read(ctx, account, data);
  return problem ? E.badRequest(res, problem) : ok(res, { layout, needs, askOrder, summary });
}));

router.post('/accounts/:id/statements', authMiddleware, PLAN, MODGATE, ON, adminOrSub('finance', 'accounts', 'create'), handler('POST /accounts/:id/statements', async (req, res, ctx, userId) => {
  const data = parse(FileSchema, req.body, res), account = data && await _account(ctx, req.params.id, res);
  if (!account) return;
  if (account.active === false) return E.badRequest(res, 'This account is not in use');
  const { problem, needs, askOrder, layout, summary, fresh } = await _read(ctx, account, data);
  if (problem || needs) return E.badRequest(res, problem || needs);
  if (askOrder) return E.badRequest(res, 'Say how the dates are written');
  if (!fresh.length) return E.badRequest(res, summary.repeated ? 'Every line of this file was uploaded before, so nothing was added' : 'No line in this file can be added');
  const doc = {
    id: uuidv4(), schoolId: ctx.schoolId, accountId: account.id, fileName: data.fileName || 'Statement', uploadedBy: userId, createdBy: userId, removedAt: null,
    dateFrom: summary.dateFrom, dateTo: summary.dateTo, lines: fresh.length,
    ...Object.fromEntries(['repeated', 'early', 'failed', 'noAmount', 'gaps', 'moneyIn', 'moneyOut'].map(k => [k, summary[k]])), unread: summary.unread.slice(0, 100), unreadCount: summary.unread.length,
  };
  try {
    await together(async session => {
      await Statements(ctx).create([doc], { session });
      await Lines(ctx).insertMany(fresh.map(l => ({ ...l, id: uuidv4(), schoolId: ctx.schoolId, statementId: doc.id, accountId: account.id, left: Math.abs(l.amount), status: 'draft', _v: 1 })), { session });
    });
  } catch (err) {
    if (err?.code === 11000) return fail(res, 'CHANGED', 'Someone else uploaded some of these lines at the same moment. Nothing was added. Upload the file again.', 409);
    throw err;
  }
  // Remembered for the next file laid out the same way.
  if (layout.headerRow >= 0) await tenantModel('finance_accounts', ctx).updateOne({ schoolId: ctx.schoolId, id: account.id }, { $set: { statementFormat: { header: layout.names, columns: layout.columns, order: summary.orderAsked ? summary.order : layout.order } } });
  log(req, 'statement_uploaded', { type: 'finance_statement', id: doc.id, label: doc.fileName }, { account: account.name, lines: doc.lines, dateFrom: doc.dateFrom, dateTo: doc.dateTo, unread: doc.unreadCount });
  return created(res, clean(doc));
}));

/* ── Looking at uploads ─────────────────────────────────────── */
const _names = async (ctx, ids) => Object.fromEntries((await tenantModel('users', ctx).find({ schoolId: ctx.schoolId, id: { $in: [...new Set(ids.filter(Boolean))] } }).select('id name email').lean()).map(u => [u.id, u.name || u.email]));

router.get('/accounts/:id/statements', authMiddleware, PLAN, MODGATE, ON, adminOrSub('finance', 'accounts', 'read'), handler('GET /accounts/:id/statements', async (req, res, ctx) => {
  const { page, limit, skip } = parsePagination(req.query);
  const filter = { schoolId: ctx.schoolId, accountId: req.params.id, removedAt: null };
  const [docs, total] = await Promise.all([Statements(ctx).find(filter).select('-unread').sort({ createdAt: -1, _id: -1 }).skip(skip).limit(limit).lean(), Statements(ctx).countDocuments(filter)]);
  const [counts, names] = await Promise.all([
    Lines(ctx).aggregate([{ $match: { schoolId: ctx.schoolId, statementId: { $in: docs.map(d => d.id) } } }, { $group: { _id: { s: '$statementId', status: '$status' }, n: { $sum: 1 } } }]),
    _names(ctx, docs.map(d => d.uploadedBy)),
  ]);
  const n = (id, status) => counts.find(c => c._id.s === id && c._id.status === status)?.n || 0;
  return ok(res, docs.map(d => ({ ...clean(d), uploadedByName: names[d.uploadedBy] || null, toSort: n(d.id, 'draft'), done: n(d.id, 'done'), leftOut: n(d.id, 'left_out') })), paginate(page, limit, total));
}));

router.get('/statements/:id', authMiddleware, PLAN, MODGATE, ON, adminOrSub('finance', 'accounts', 'read'), handler('GET /statements/:id', async (req, res, ctx) => {
  const doc = await _statement(ctx, req.params.id, res), account = doc && await _account(ctx, doc.accountId, res);
  if (!account) return;
  const may = await mayConfirm(req), lines = await statementView(ctx, doc, account, may);
  const names = await _names(ctx, [doc.uploadedBy, ...lines.flatMap(l => [l.leftOutBy, ...l.done.map(d => d.by)])]);
  return ok(res, { ...clean(doc), account: { id: account.id, name: account.name, type: account.type }, may, names, lines });
}));

router.post('/statements/:id/remove', authMiddleware, PLAN, MODGATE, ON, adminOrSub('finance', 'accounts', 'create'), handler('POST /statements/:id/remove', async (req, res, ctx, userId) => {
  const data = parse(z.object({ reason: Reason }), req.body, res), doc = data && await _statement(ctx, req.params.id, res);
  if (!doc) return;
  const mine = { schoolId: ctx.schoolId, statementId: doc.id };
  const removed = await together(async session => {
    if (await Lines(ctx).findOne({ ...mine, $or: [{ status: { $ne: 'draft' } }, { 'done.0': { $exists: true } }, { waitingExpenseId: { $nin: [null, ''] } }] }).session(session).lean()) return false;
    await Lines(ctx).deleteMany(mine, { session });
    return Statements(ctx).findOneAndUpdate({ schoolId: ctx.schoolId, id: doc.id, removedAt: null }, { $set: { removedAt: new Date().toISOString(), removedBy: userId, removeReason: data.reason } }, { new: true, session }).lean();
  });
  if (!removed) return E.badRequest(res, 'Some lines of this upload were already sorted, so it stays. Leave out the other lines instead');
  log(req, 'statement_removed', { type: 'finance_statement', id: doc.id, label: doc.fileName }, { lines: doc.lines, reason: data.reason });
  return ok(res, { id: doc.id });
}));

/* ── Sorting ────────────────────────────────────────────────── */
const Picked = z.object({ id: z.string().min(1).max(60), v: z.number() });
const Many = n => z.array(Picked).min(1, 'Choose at least one line').max(n);
/** The lines as they were on screen, or null after answering. */
async function _picked(ctx, statementId, wanted, res) {
  const rows = await Lines(ctx).find({ schoolId: ctx.schoolId, statementId, id: { $in: wanted.map(w => w.id) } }).lean();
  const lines = wanted.map(w => rows.find(r => r.id === w.id && r._v === w.v && r.status === 'draft'));
  if (lines.every(Boolean) && new Set(wanted.map(w => w.id)).size === wanted.length) return lines;
  changed(res);
  return null;
}

router.post('/statements/:id/match', authMiddleware, PLAN, MODGATE, ON, adminOrSub('finance', 'accounts', 'update'), handler('POST /statements/:id/match', async (req, res, ctx, userId) => {
  const data = parse(z.object({ lines: z.array(Picked.extend({ keys: z.array(z.string().min(3).max(200)).min(1).max(20) })).min(1).max(200) }), req.body, res);
  const doc = data && await _statement(ctx, req.params.id, res), account = doc && await _account(ctx, doc.accountId, res);
  const lines = account && await _picked(ctx, doc.id, data.lines, res);
  if (!lines) return;
  const r = await matchLines(ctx, account, lines.map((line, i) => ({ line, keys: data.lines[i].keys })), userId);
  if (r.error) return refused(res, r.error);
  log(req, 'statement_lines_matched', { type: 'finance_statement', id: doc.id, label: doc.fileName }, { account: account.name, lines: data.lines.map(l => ({ line: l.id, keys: l.keys })) });
  return ok(res, r);
}));

router.post('/statements/:id/plan', authMiddleware, PLAN, MODGATE, ON, adminOrSub('finance', 'accounts', 'update'), handler('POST /statements/:id/plan', async (req, res, ctx, userId) => {
  // One choice for several lines uses all that is left of each, so no amount is given.
  const data = parse(z.object({ lines: Many(500), plan: z.record(z.string(), z.unknown()).nullable() }), req.body, res);
  const doc = data && await _statement(ctx, req.params.id, res), lines = doc && await _picked(ctx, doc.id, data.lines, res);
  if (!lines) return;
  const may = await mayConfirm(req), sets = [];
  for (const line of lines) {
    const plan = data.plan && parse(Plan, { amount: line.left, ...data.plan }, res);
    if (data.plan && !plan) return;
    const wrong = plan && planProblem(line, plan, may);
    if (wrong) return refused(res, wrong.error);
    sets.push({ line, plan });
  }
  const { modifiedCount } = await Lines(ctx).bulkWrite(sets.map(({ line, plan }) => ({ updateOne: { filter: { schoolId: ctx.schoolId, id: line.id, _v: line._v, status: 'draft' }, update: { $set: { plan, plannedBy: userId }, $inc: { _v: 1 } } } })), { ordered: false });
  return ok(res, { saved: modifiedCount });
}));

router.post('/statements/:id/leave-out', authMiddleware, PLAN, MODGATE, ON, adminOrSub('finance', 'accounts', 'update'), handler('POST /statements/:id/leave-out', async (req, res, ctx, userId) => {
  const data = parse(z.object({ lines: Many(500), reason: Reason }), req.body, res);
  const doc = data && await _statement(ctx, req.params.id, res), lines = doc && await _picked(ctx, doc.id, data.lines, res);
  if (!lines) return;
  if (lines.some(l => l.waitingExpenseId && !l.plan) && await tenantModel('expenses', ctx).exists({ schoolId: ctx.schoolId, id: { $in: lines.map(l => l.waitingExpenseId).filter(Boolean) }, status: { $in: ['pending', 'unpaid', 'partial'] } })) return E.badRequest(res, 'An expense was already made from one of these lines. Void it first');
  const { modifiedCount } = await Lines(ctx).bulkWrite(lines.map(l => ({ updateOne: { filter: { schoolId: ctx.schoolId, id: l.id, _v: l._v, status: 'draft' }, update: { $set: { status: 'left_out', reason: data.reason, leftOutBy: userId, leftOutAt: new Date().toISOString(), plan: null }, $inc: { _v: 1 } } } })), { ordered: false });
  log(req, 'statement_lines_left_out', { type: 'finance_statement', id: doc.id, label: doc.fileName }, { reason: data.reason, lines: lines.map(l => ({ date: l.date, amount: l.amount, reference: l.reference })) });
  return ok(res, { saved: modifiedCount });
}));

/* Read access is enough to be asked; what may be added is checked for each kind (mayConfirm). */
const _line = async (req, res, ctx, v) => {
  const line = await Lines(ctx).findOne({ schoolId: ctx.schoolId, id: req.params.id }).lean();
  if (!line) { E.notFound(res, 'Line not found'); return null; }
  if (line._v !== v) { refused(res, CHANGED().error); return null; }
  return line;
};

router.post('/statement-lines/:id/confirm', authMiddleware, PLAN, MODGATE, ON, adminOrSub('finance', 'accounts', 'read'), handler('POST /statement-lines/:id/confirm', async (req, res, ctx, userId) => {
  const data = parse(z.object({ v: z.number(), plan: Plan, anyway: z.boolean().default(false) }), req.body, res);
  const line = data && await _line(req, res, ctx, data.v), account = line && await _account(ctx, line.accountId, res);
  if (!account) return;
  if (account.active === false) return E.badRequest(res, 'This account is not in use');
  const r = await confirmLine({ ctx, userId, account, line, plan: data.plan, anyway: data.anyway, may: await mayConfirm(req), expenseBody: d => expenseBody(ctx, d) });
  if (r.error) return refused(res, r.error);
  const from = { statement: line.statementId, line: line.id, ...(data.anyway ? { sameReferenceSeen: true } : {}) }, { entry } = r;
  const note = {
    match: () => log(req, 'statement_lines_matched', { type: 'finance_statement', id: line.statementId, label: account.name }, { lines: [{ line: line.id, keys: data.plan.keys }] }),
    fee: () => log(req, 'payment_recorded', { type: 'payment', id: entry.id, label: entry.receiptNumber }, { invoiceId: entry.invoiceId, amount: entry.amount, method: entry.method, ...from }),
    income: () => log(req, 'income_received', { type: 'income_receipt', id: entry.id, label: entry.receiptNumber }, { amount: entry.amount, method: entry.method, from: entry.receivedFrom, invoice: entry.invoiceNumber, mpesaCode: entry.mpesaCode, ...from }),
    bill: () => log(req, 'expense_paid', { type: 'expense_payment', id: entry.id, label: entry.receiptNumber }, { expense: r.expense.expenseNumber, payee: r.expense.payeeName, amount: entry.amount, method: entry.method, ...from }),
    transfer: () => log(req, 'transfer_recorded', { type: 'finance_transfer', id: entry.id, label: `${entry.fromName} to ${entry.toName}` }, { amount: entry.amount, date: entry.date, ...from }),
  };
  (note[r.kind] || (() => log(req, 'expense_recorded', { type: 'expense', id: r.expense.id, label: r.expense.expenseNumber }, { payee: r.expense.payeeName, total: r.expense.total, status: r.expense.status, ...(entry ? { paid: entry.amount, method: entry.method } : {}), ...from })))();
  if (r.kind === 'fee') _notifyPaymentReceived(req, entry, { currency: r.invoice.currency, balance: r.balance }).catch(err => console.error('[finance/statement notify]', err));
  if (r.kind === 'waiting') await _askDeciders(ctx, r.expense, userId);
  return created(res, { kind: r.kind, number: entry?.receiptNumber || r.expense?.expenseNumber || null });
}));

router.post('/statement-lines/:id/reopen', authMiddleware, PLAN, MODGATE, ON, adminOrSub('finance', 'accounts', 'update'), handler('POST /statement-lines/:id/reopen', async (req, res, ctx) => {
  const data = parse(z.object({ v: z.number() }), req.body, res), line = data && await _line(req, res, ctx, data.v);
  if (!line) return;
  const matched = (line.done || []).filter(d => d.how === 'match');
  if (line.status !== 'left_out' && !matched.length) return E.badRequest(res, 'This line made its own entry. Reverse that entry where it is listed, and the line comes back here');
  const done = await together(async session => {
    if (line.status !== 'left_out') { for (const d of matched) await releaseLines(ctx, d.key, session, line.accountId); return true; }
    return Lines(ctx).findOneAndUpdate({ schoolId: ctx.schoolId, id: line.id, _v: line._v }, { $set: { status: 'draft', reason: null, leftOutBy: null, leftOutAt: null }, $inc: { _v: 1 } }, { new: true, session }).lean();
  });
  if (!done) return changed(res);
  log(req, 'statement_line_reopened', { type: 'finance_statement', id: line.statementId, label: line.reference || line.text }, { was: line.status, reason: line.reason, keys: matched.map(d => d.key) });
  return ok(res, { id: line.id });
}));

module.exports = router;
