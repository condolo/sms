'use strict';
/* ============================================================
   Msingi — undoing a fee payment (v5.329.0)

   A payment is never edited or deleted. Undoing one adds a second row to
   `payments` with a MINUS amount that points at the first (reversesPaymentId),
   so every total that adds payments up is right without knowing about it.

   mistake  The money was never received, or was entered on the wrong invoice.
            Always the whole payment. Dated on the payment's own day, so the day
            it was wrongly added to is put right. The invoice owes it again.
   refund   The school gave money back, all or part. Dated the day it was given
            back. `stillOwed` says whether the invoice owes it again:
              true   put back on the invoice (paid too early, wrong amount)
              false  the invoice stays settled (a deposit returned). The row then
                     has no invoiceId, because it is not part of what the invoice
                     was paid; relatedInvoiceId says where it came from.

   A refund entered by mistake is undone the same way (v5.334.0): a third row that
   points at the refund and puts the money back on the payment. Both rows then
   carry reversalKind 'mistake'; the refund keeps `wasRefund`.

   The payment, the new row and the invoice are written together, over the
   versions read here: of two people undoing the same payment, one succeeds.
   ============================================================ */
const { v4: uuidv4 } = require('uuid');
const { tenantModel } = require('./tenant-model');
const { versionOf, sumOf, together } = require('./invoice-settle');
const { round } = require('./invoice-math');
const { isYearArchived } = require('./archival');
const { nextReversalNumber } = require('./counters');
const { depositShare } = require('./income-view');
const { releaseLines } = require('./statement-lines');

/* The same rules for fee payments, money received on extra invoices, and money
   paid out on expenses (there `invoiceId` is the expense, and a refund is money
   the school got back). `copy` is what the new row repeats from the payment. */
const BOOKS = {
  fees:     { payments: c => tenantModel('payments', c),         invoices: c => tenantModel('invoices', c), copy: ['studentId', 'studentName'] },
  income:   { payments: c => tenantModel('income_receipts', c),  invoices: c => tenantModel('income_invoices', c), copy: ['kind', 'customerId', 'receivedFrom', 'description', 'categoryId', 'categoryName', 'invoiceNumber'] },
  expenses: { payments: c => tenantModel('expense_payments', c), invoices: c => tenantModel('expenses', c), copy: ['expenseNumber', 'supplierId', 'payeeName', 'title'] },
};

/* How an account's lines name an entry of each book (utils/account-statement.js). */
const KEY = { fees: 'fee', income: 'income', expenses: 'expense' };

const LOST = new Error('REVERSAL_CLAIM_LOST');
const CHANGED = 'Someone else changed this payment or its invoice at the same moment. Nothing was changed. Check it, then try again.';
const refuse = (code, message) => ({ error: { code, message } });

const leftOf = p => round((p.amount || 0) - (p.reversedAmount || 0));

/** A refund that never happened: its amount stands on the payment again. */
async function _undoRefund({ book, schoolId, userId, refund, reason }) {
  const ctx = { schoolId }, Payments = BOOKS[book].payments(ctx), Invoices = BOOKS[book].invoices(ctx);
  const back = round(-refund.amount);
  const [first, invoice] = await Promise.all([
    Payments.findOne({ id: refund.reversesPaymentId, schoolId }).lean(),
    refund.invoiceId ? Invoices.findOne({ id: refund.invoiceId, schoolId }).lean() : null,
  ]);
  if (!first) return refuse('BAD_REQUEST', 'The payment this refund belongs to is no longer on record, so the refund cannot be undone');
  if (invoice && book === 'fees' && await isYearArchived(schoolId, invoice.academicYearId)) return refuse('BAD_REQUEST', 'Academic year is locked, so the amount on this invoice cannot be changed');
  if (invoice?.status === 'voided' && book !== 'fees') return refuse('BAD_REQUEST', `This was refunded and then voided. Record the money again on a new ${book === 'expenses' ? 'expense' : 'invoice'} instead`);
  if (invoice && invoice.status !== 'voided') {
    const paid = sumOf(await Payments.find({ invoiceId: invoice.id, schoolId }).lean());
    if (round(paid + back) > round(invoice.total || 0)) return refuse('BAD_REQUEST', `This was paid again after the refund, so only ${round((invoice.total || 0) - paid)} is still owed. Undo the later payment first`);
  }
  const now = new Date().toISOString();
  const number = await nextReversalNumber(schoolId, n => Payments.exists({ schoolId, receiptNumber: n }).then(hit => hit !== null));
  const saved = await together(async session => {
    let after = null;
    if (invoice) {
      const paid = round(sumOf(await Payments.find({ invoiceId: invoice.id, schoolId }).session(session).lean()) + back);
      const balance = Math.max(0, round((invoice.total || 0) - paid));
      after = await Invoices.findOneAndUpdate(
        { id: invoice.id, schoolId, ...versionOf(invoice) },
        { $set: { amountPaid: paid, balance, status: invoice.status === 'voided' ? 'voided' : balance <= 0 ? 'paid' : 'partial', updatedBy: userId }, $inc: { _v: 1 } },
        { new: true, session },
      ).lean();
      if (!after) return null;
    }
    const undone = await Payments.findOneAndUpdate(
      { id: refund.id, schoolId, reversalKind: 'refund', reversedAmount: refund.reversedAmount ?? null },
      { $set: { reversedAmount: back, reversedAt: now, reversedBy: userId, reversalKind: 'mistake', wasRefund: true } }, { new: true, session },
    ).lean();
    const gone = round((first.reversedAmount || 0) - back);
    const stands = undone && await Payments.findOneAndUpdate(
      { id: first.id, schoolId, reversedAmount: first.reversedAmount ?? null },
      { $set: { reversedAmount: gone > 0 ? gone : null, reversalKind: gone > 0 ? 'refund' : null } }, { new: true, session },
    ).lean();
    if (!stands) throw LOST;
    const [row] = await Payments.create([{
      id: uuidv4(), schoolId, reversesPaymentId: refund.id, reversalKind: 'mistake', reason, receiptNumber: number, amount: back,
      ...Object.fromEntries(['invoiceId', 'relatedInvoiceId', 'reference', 'accountId', ...BOOKS[book].copy].filter(k => refund[k] != null).map(k => [k, refund[k]])),
      ...(refund.depositAmount ? { depositAmount: -refund.depositAmount } : {}),
      method: refund.method, paidAt: refund.paidAt, recordedBy: userId, createdBy: userId, createdAt: now,
    }], { session });
    await releaseLines(ctx, `${KEY[book]}:${refund.id}`, session);
    return { payment: undone, reversal: row.toObject ? row.toObject() : row, invoice: after };
  }).catch(err => { if (err === LOST) return null; throw err; });
  if (!saved) return refuse('PAYMENT_CHANGED', CHANGED);
  return { ...saved, original: refund, discountStays: false };
}

async function reversePayment({ book = 'fees', accountId, schoolId, userId, paymentId, kind, reason, amount, stillOwed, method, paidAt, reference }) {
  const ctx = { schoolId };
  const Payments = BOOKS[book].payments(ctx), Invoices = BOOKS[book].invoices(ctx);
  const payment = await Payments.findOne({ id: paymentId, schoolId }).lean();
  if (!payment) return refuse('NOT_FOUND', 'Payment not found');
  if (kind === 'mistake' && payment.reversesPaymentId && payment.reversalKind === 'refund' && payment.amount < 0) return _undoRefund({ book, schoolId, userId, refund: payment, reason });
  if (payment.reversesPaymentId || !(payment.amount > 0)) return refuse('BAD_REQUEST', 'This entry is itself a reversal, so it cannot be reversed');

  const left = leftOf(payment);
  if (left <= 0) return refuse('BAD_REQUEST', payment.reversalKind === 'mistake' ? 'This payment was already reversed' : 'This payment was already refunded in full');
  if (kind === 'mistake' && left !== round(payment.amount)) {
    return refuse('BAD_REQUEST', 'Part of this payment was already refunded, so it cannot be reversed as a mistake');
  }
  const back = kind === 'mistake' ? left : round(amount);
  if (back > left) return refuse('BAD_REQUEST', `Only ${left} of this payment is left to refund`);

  const invoice = payment.invoiceId ? await Invoices.findOne({ id: payment.invoiceId, schoolId }).lean() : null;
  // A voided invoice is owed by nobody, so what it says was paid just goes down.
  const onInvoice = !!invoice && (kind === 'mistake' || stillOwed === true || invoice.status === 'voided');
  if (onInvoice && book === 'fees' && await isYearArchived(schoolId, invoice.academicYearId)) {
    return refuse('BAD_REQUEST', 'Academic year is locked, so the amount on this invoice cannot be changed');
  }

  // Of a refund that leaves the invoice settled, the part that was a deposit the
  // school only held: deposits still held on this invoice go back first.
  let depositAmount = 0;
  if (book === 'fees' && invoice && !onInvoice) {
    const share = depositShare(invoice);
    if (share > 0) {
      const [onFile, before] = [
        sumOf(await Payments.find({ invoiceId: invoice.id, schoolId }).lean()),
        await Payments.find({ relatedInvoiceId: invoice.id, schoolId }).select('depositAmount').lean(),
      ];
      depositAmount = Math.max(0, Math.min(back, round(onFile * share - before.reduce((s, r) => s + (r.depositAmount || 0), 0))));
    }
  }

  const now = new Date().toISOString();
  const number = await nextReversalNumber(schoolId, n => Payments.exists({ schoolId, receiptNumber: n }).then(hit => hit !== null));
  const saved = await together(async session => {
    let after = null;
    if (onInvoice) {
      const paid = round(sumOf(await Payments.find({ invoiceId: invoice.id, schoolId }).session(session).lean()) - back);
      const balance = Math.max(0, round((invoice.total || 0) - paid));
      const status = invoice.status === 'voided' ? 'voided' : balance <= 0 ? 'paid' : paid > 0 ? 'partial' : 'unpaid';
      after = await Invoices.findOneAndUpdate(
        { id: invoice.id, schoolId, ...versionOf(invoice) },
        { $set: { amountPaid: paid, balance, status, updatedBy: userId }, $inc: { _v: 1 } },
        { new: true, session },
      ).lean();
      if (!after) return null;
    }
    const claimed = await Payments.findOneAndUpdate(
      { id: payment.id, schoolId, reversedAmount: payment.reversedAmount ?? null },
      { $set: { reversedAmount: round((payment.reversedAmount || 0) + back), reversedAt: now, reversedBy: userId, reversalKind: kind } },
      { new: true, session },
    ).lean();
    if (!claimed) throw LOST; // undoes the invoice change too
    const [row] = await Payments.create([{
      id: uuidv4(), schoolId,
      reversesPaymentId: payment.id, reversalKind: kind, reason,
      ...(onInvoice ? { invoiceId: invoice.id } : { relatedInvoiceId: payment.invoiceId || null }),
      ...Object.fromEntries(BOOKS[book].copy.map(k => [k, payment[k]])), ...(depositAmount ? { depositAmount } : {}),
      receiptNumber: number, amount: -back,
      method: kind === 'mistake' ? payment.method : method,
      paidAt: kind === 'mistake' ? payment.paidAt : paidAt,
      ...(kind === 'refund' && reference ? { reference } : {}),
      // Undoing an M-Pesa match frees the money to be matched again; a refund does not.
      ...(kind === 'mistake' && payment.mpesaCode ? { mpesaCode: payment.mpesaCode } : {}),
      ...((kind === 'mistake' ? payment.accountId : accountId) ? { accountId: kind === 'mistake' ? payment.accountId : accountId } : {}),
      ...(kind === 'mistake' && payment.openingBalance ? { openingBalance: true } : {}),
      ...(kind === 'mistake' && payment.reference ? { reference: payment.reference } : {}),
      recordedBy: userId, createdBy: userId, createdAt: now,
    }], { session });
    // The bank's line it stood for is to be sorted again. A refund is a line of its own.
    if (kind === 'mistake') await releaseLines(ctx, `${KEY[book]}:${payment.id}`, session);
    return { payment: claimed, reversal: row.toObject ? row.toObject() : row, invoice: after };
  }).catch(err => { if (err === LOST) return null; throw err; });

  if (!saved) return refuse('PAYMENT_CHANGED', CHANGED);
  return { ...saved, original: payment, discountStays: !!(onInvoice && invoice.earlyPaymentApplied && !invoice.earlyPaymentManual) };
}

module.exports = { reversePayment, leftOf };
