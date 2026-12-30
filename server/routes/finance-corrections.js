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

const { authMiddleware } = require('../middleware/auth');
const { moduleGate } = require('../middleware/module-gate');
const { planGate } = require('../middleware/plan');
const { rbac } = require('../middleware/rbac');
const { adminOrSub } = require('../middleware/explicit-sub');
const { tenantContext } = require('../utils/tenant-model');
const { ok, created, fail, E, strParam } = require('../utils/response');
const { receiveFee } = require('../utils/fee-payment');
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
    details: { reversal: r.reversal.receiptNumber, amount: Math.abs(r.reversal.amount), ...(r.payment.wasRefund ? { undidRefund: true } : {}), reason: data.reason, stillOwed: data.kind === 'mistake' || !!data.stillOwed, invoiceId: r.original.invoiceId, studentId: r.original.studentId }, req,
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
  const r = await receiveFee({ schoolId, userId, invoiceId: data.invoiceId, seenBalance: data.seenBalance, txnId: req.params.id, money: { amount: data.amount } });
  if (r.error) return fail(res, r.error.code, r.error.message, r.error.code === 'NOT_FOUND' ? 404 : r.error.code === 'BAD_REQUEST' ? 400 : 409);
  const { payment, invoice, balance, left, txn } = r, { amount, receiptNumber } = payment;

  AuditService.log({ action: 'finance.mpesa_matched', actor: req.jwtUser, schoolId, target: { type: 'payment', id: payment.id, label: receiptNumber }, details: { mpesaCode: txn.mpesaReceiptNumber, typedReference: txn.accountRef, invoiceId: invoice.id, invoiceNumber: invoice.invoiceNumber, amount }, req });
  _notifyPaymentReceived(req, payment, { currency: invoice.currency, balance }).catch(err => console.error('[finance/mpesa match notify]', err));
  return created(res, { payment, left, invoiceBalance: balance });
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
