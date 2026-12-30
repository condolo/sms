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
const refuse = (code, message) => ({ error: { code, message } });

const leftOf = p => round((p.amount || 0) - (p.reversedAmount || 0));

async function reversePayment({ book = 'fees', accountId, schoolId, userId, paymentId, kind, reason, amount, stillOwed, method, paidAt, reference }) {
  const ctx = { schoolId };
  const Payments = BOOKS[book].payments(ctx), Invoices = BOOKS[book].invoices(ctx);
  const payment = await Payments.findOne({ id: paymentId, schoolId }).lean();
  if (!payment) return refuse('NOT_FOUND', 'Payment not found');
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

  if (!saved) return refuse('PAYMENT_CHANGED', 'Someone else changed this payment or its invoice at the same moment. Nothing was changed. Check it, then try again.');
  return { ...saved, original: payment, discountStays: !!(onInvoice && invoice.earlyPaymentApplied && !invoice.earlyPaymentManual) };
}

module.exports = { reversePayment, leftOf };
