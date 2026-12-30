/* ============================================================
   Msingi — /api/finance  putting fee money right (v5.329.0)

   POST /payments/:id/reverse             undo a payment, or refund all or part of it
   GET  /mpesa-unmatched                  M-Pesa money that is on no invoice
   POST /mpesa-unmatched/:id/match        put it (or part of it) on a fee invoice
   POST /mpesa-unmatched/:id/set-aside    not to be matched, with the reason
   POST /mpesa-unmatched/:id/bring-back   undo that

   Mounted beside routes/finance.js on the same path. Rules live in
   utils/payment-reversal.js and utils/mpesa-unmatched.js.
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
const { tenantModel, tenantContext } = require('../utils/tenant-model');
const { ok, created, fail, E, strParam } = require('../utils/response');
const { nextReceiptNumber } = require('../utils/counters');
const { round } = require('../utils/invoice-math');
const { versionOf, sumOf, together } = require('../utils/invoice-settle');
const { isYearArchived } = require('../utils/archival');
const { earlyDiscountFor } = require('../utils/early-discount');
const { isPaidAt, storedPaidAt, METHODS } = require('../utils/payment-rules');
const { usableAccount } = require('../utils/money-accounts');
const { reversePayment } = require('../utils/payment-reversal');
const { listUnmatched, readUnmatched, claimTransaction } = require('../utils/mpesa-unmatched');
const AuditService = require('../services/audit');
const { _notifyPaymentReceived } = require('./finance');

const router = express.Router();
const PLAN = planGate('finance');
const MODGATE = moduleGate('finance');

const Reason = z.string().trim().min(3, 'Say why, in a few words').max(300);
const ReverseSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('mistake'), reason: Reason }),
  z.object({
    kind: z.literal('refund'), reason: Reason,
    amount: z.number().positive(),
    stillOwed: z.boolean(), // always asked, never guessed
    method: z.enum(METHODS),
    paidAt: z.string().refine(isPaidAt, 'Enter a real date that is not in the future').optional(),
    reference: z.string().trim().max(100).optional(),
    accountId: z.string().max(60).optional(),
  }),
]);
const MatchSchema = z.object({
  invoiceId: z.string().min(1),
  amount: z.number().positive(),
  seenBalance: z.number().optional(),
});

function _parse(schema, body, res) {
  const r = schema.safeParse(body ?? {});
  if (r.success) return r.data;
  E.validation(res, r.error.issues.map(i => ({ field: i.path.join('.'), message: i.message })));
  return null;
}
const _wrap = (label, fn) => async (req, res) => {
  try { await fn(req, res); } catch (err) { console.error(`[finance ${label}]`, err); E.serverError(res); }
};

router.post('/payments/:id/reverse', authMiddleware, PLAN, MODGATE, adminOrSub('finance', 'reverse_payment', 'create'), _wrap('POST /payments/:id/reverse', async (req, res) => {
  const data = _parse(ReverseSchema, req.body, res);
  if (!data) return;
  const { schoolId, userId } = req.jwtUser;
  if (data.accountId && !await usableAccount(tenantContext(req), data.accountId)) return E.validation(res, [{ field: 'accountId', message: 'Choose one of the accounts in use' }]);
  const r = await reversePayment({ ...data, paidAt: storedPaidAt(data.paidAt), schoolId, userId, paymentId: req.params.id });
  if (r.error) {
    const { code, message } = r.error;
    return fail(res, code, message, code === 'NOT_FOUND' ? 404 : code === 'PAYMENT_CHANGED' ? 409 : 400);
  }
  AuditService.log({
    action: data.kind === 'mistake' ? 'finance.payment_reversed' : 'finance.payment_refunded', actor: req.jwtUser, schoolId,
    target: { type: 'payment', id: r.original.id, label: r.original.receiptNumber },
    details: { reversal: r.reversal.receiptNumber, amount: -r.reversal.amount, reason: data.reason, stillOwed: data.kind === 'mistake' || !!data.stillOwed, invoiceId: r.original.invoiceId, studentId: r.original.studentId }, req,
  });
  return created(res, { payment: r.payment, reversal: r.reversal, invoiceBalance: r.invoice?.balance ?? null, discountStays: r.discountStays });
}));

router.get('/mpesa-unmatched', authMiddleware, PLAN, MODGATE, rbac('finance', 'read', 'payments'), _wrap('GET /mpesa-unmatched', async (req, res) => {
  return ok(res, await listUnmatched(tenantContext(req), { setAside: strParam(req.query.setAside) === '1' }));
}));

router.post('/mpesa-unmatched/:id/match', authMiddleware, PLAN, MODGATE, rbac('finance', 'create', 'record_payment'), _wrap('POST /mpesa-unmatched/:id/match', async (req, res) => {
  const data = _parse(MatchSchema, req.body, res);
  if (!data) return;
  const { schoolId, userId } = req.jwtUser;
  const ctx = tenantContext(req);
  const found = await readUnmatched(ctx, req.params.id);
  if (!found) return E.notFound(res, 'M-Pesa payment not found');
  const { txn, left } = found, amount = round(data.amount);
  if (txn.setAsideAt) return E.badRequest(res, 'This payment was set aside. Bring it back before you match it');
  if (amount > left) return fail(res, 'PAYMENT_CHANGED', left > 0 ? `Only ${left} of this M-Pesa payment is still unmatched.` : 'This M-Pesa payment was already matched.', 409);

  const Invoices = tenantModel('invoices', ctx), Payments = tenantModel('payments', ctx);
  const invoice = await Invoices.findOne({ id: data.invoiceId, schoolId }).lean();
  if (!invoice) return E.notFound(res, 'Invoice not found');
  if (invoice.status === 'voided') return E.badRequest(res, 'This invoice is voided');
  if (invoice.status === 'draft') return E.badRequest(res, 'This invoice is still a draft. Issue it first');
  if (await isYearArchived(schoolId, invoice.academicYearId)) return E.badRequest(res, 'Academic year is locked, so a payment cannot be added to this invoice');
  if (data.seenBalance !== undefined && round(data.seenBalance) !== round(invoice.balance ?? 0)) {
    return fail(res, 'INVOICE_CHANGED', 'This invoice changed after you chose it. Nothing was matched. Check the new balance, then try again.', 409);
  }

  const paidAt = txn.paidAt || txn.createdAt;
  const discount = earlyDiscountFor(invoice, paidAt);
  const total = discount ? discount.total : invoice.total;
  const onFile = sumOf(await Payments.find({ invoiceId: invoice.id, schoolId }).lean());
  const owed = round(total - onFile);
  if (amount > owed) return E.badRequest(res, `This invoice owes ${owed}. Match that much here, then match the rest to another invoice`);

  let studentName = invoice.studentName;
  if (!studentName) {
    const s = await tenantModel('students', ctx).findOne({ id: invoice.studentId, schoolId }).select('firstName lastName').lean();
    if (s) studentName = `${s.firstName} ${s.lastName}`.trim();
  }
  const receiptNumber = await nextReceiptNumber(schoolId, n => Payments.exists({ schoolId, receiptNumber: n }).then(hit => hit !== null));
  const balance = round(owed - amount), paid = round(onFile + amount);

  const LOST = new Error('MATCH_LOST');
  const payment = await together(async session => {
    if (!await claimTransaction(ctx, txn, {}, session)) throw LOST;
    const inv = await Invoices.findOneAndUpdate(
      { id: invoice.id, schoolId, ...versionOf(invoice) },
      { $set: { ...discount, amountPaid: paid, balance, status: balance <= 0 ? 'paid' : 'partial', updatedBy: userId }, $inc: { _v: 1 } },
      { new: true, session },
    ).lean();
    if (!inv) throw LOST; // undoes the claim too
    const [row] = await Payments.create([{
      id: uuidv4(), schoolId, invoiceId: invoice.id, studentId: invoice.studentId, studentName, receiptNumber, amount,
      method: 'mpesa', mpesaCode: txn.mpesaReceiptNumber, phone: txn.phone, paidAt,
      note: `M-Pesa ${txn.mpesaReceiptNumber}, matched by hand`, matchedFromTxn: txn.id,
      recordedBy: userId, createdBy: userId,
    }], { session });
    return row.toObject ? row.toObject() : row;
  }).catch(err => { if (err === LOST) return null; throw err; });
  if (!payment) return fail(res, 'PAYMENT_CHANGED', 'Someone else changed this payment or invoice at the same moment. Nothing was matched. Check it, then try again.', 409);

  AuditService.log({ action: 'finance.mpesa_matched', actor: req.jwtUser, schoolId, target: { type: 'payment', id: payment.id, label: receiptNumber }, details: { mpesaCode: txn.mpesaReceiptNumber, typedReference: txn.accountRef, invoiceId: invoice.id, invoiceNumber: invoice.invoiceNumber, amount }, req });
  _notifyPaymentReceived(req, payment, { currency: invoice.currency, balance }).catch(err => console.error('[finance/mpesa match notify]', err));
  return created(res, { payment, left: round(left - amount), invoiceBalance: balance });
}));

const _setAside = aside => _wrap(`POST /mpesa-unmatched/:id/${aside ? 'set-aside' : 'bring-back'}`, async (req, res) => {
  const data = aside ? _parse(z.object({ reason: Reason }), req.body, res) : {};
  if (!data) return;
  const { schoolId, userId } = req.jwtUser;
  const found = await readUnmatched(tenantContext(req), req.params.id);
  if (!found) return E.notFound(res, 'M-Pesa payment not found');
  if (!!found.txn.setAsideAt === aside) return E.badRequest(res, aside ? 'This payment is already set aside' : 'This payment is not set aside');
  if (aside && found.left <= 0) return E.badRequest(res, 'This M-Pesa payment was already matched');
  const saved = await claimTransaction(tenantContext(req), found.txn, aside
    ? { setAsideAt: new Date().toISOString(), setAsideBy: userId, setAsideReason: data.reason }
    : { setAsideAt: null, setAsideBy: null, setAsideReason: null });
  if (!saved) return fail(res, 'PAYMENT_CHANGED', 'Someone else changed this payment at the same moment. Check it, then try again.', 409);
  AuditService.log({ action: aside ? 'finance.mpesa_set_aside' : 'finance.mpesa_brought_back', actor: req.jwtUser, schoolId, target: { type: 'mpesa_transaction', id: saved.id, label: saved.mpesaReceiptNumber }, details: { amount: saved.amount, left: found.left, reason: data.reason }, req });
  return ok(res, { id: saved.id, setAside: aside });
});
router.post('/mpesa-unmatched/:id/set-aside', authMiddleware, PLAN, MODGATE, rbac('finance', 'create', 'record_payment'), _setAside(true));
router.post('/mpesa-unmatched/:id/bring-back', authMiddleware, PLAN, MODGATE, rbac('finance', 'create', 'record_payment'), _setAside(false));

module.exports = router;
