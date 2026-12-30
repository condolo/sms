'use strict';
/* ============================================================
   Msingi — putting money already received on a fee invoice (v5.333.0)

   Used when the money is known from somewhere else: an unmatched M-Pesa payment
   (routes/finance-corrections.js) or a line of a bank statement
   (utils/statement-confirm.js). The receipt, the invoice and whatever the money
   came from are saved together or not at all.
   ============================================================ */
const { v4: uuidv4 } = require('uuid');
const { tenantModel } = require('./tenant-model');
const { nextReceiptNumber } = require('./counters');
const { round } = require('./invoice-math');
const { versionOf, sumOf, together } = require('./invoice-settle');
const { isYearArchived } = require('./archival');
const { earlyDiscountFor } = require('./early-discount');
const { readUnmatched, claimTransaction } = require('./mpesa-unmatched');

const refuse = (code, message) => ({ error: { code, message } });
const LOST = new Error('FEE_CLAIM_LOST');

/**
 * `money` = { amount, method, paidAt, reference, accountId, note }. With `txnId`
 * the method, code and day come from that M-Pesa payment. `also(session, payment)`
 * runs in the same transaction; a false answer undoes everything.
 * Returns { payment, invoice, balance, left, txn } or { error }.
 */
async function receiveFee({ schoolId, userId, invoiceId, money, seenBalance, txnId, also }) {
  const ctx = { schoolId }, amount = round(money.amount);
  let txn = null, left = null;
  if (txnId) {
    const found = await readUnmatched(ctx, txnId);
    if (!found) return refuse('NOT_FOUND', 'M-Pesa payment not found');
    ({ txn, left } = found);
    if (txn.setAsideAt) return refuse('BAD_REQUEST', 'This payment was set aside. Bring it back before you match it');
    if (amount > left) return refuse('PAYMENT_CHANGED', left > 0 ? `Only ${left} of this M-Pesa payment is still unmatched.` : 'This M-Pesa payment was already matched.');
  }
  const Invoices = tenantModel('invoices', ctx), Payments = tenantModel('payments', ctx);
  const invoice = await Invoices.findOne({ id: invoiceId, schoolId }).lean();
  if (!invoice) return refuse('NOT_FOUND', 'Invoice not found');
  if (invoice.status === 'voided') return refuse('BAD_REQUEST', 'This invoice is voided');
  if (invoice.status === 'draft') return refuse('BAD_REQUEST', 'This invoice is still a draft. Issue it first');
  if (await isYearArchived(schoolId, invoice.academicYearId)) return refuse('BAD_REQUEST', 'Academic year is locked, so a payment cannot be added to this invoice');
  if (seenBalance !== undefined && round(seenBalance) !== round(invoice.balance ?? 0)) {
    return refuse('INVOICE_CHANGED', 'This invoice changed after you chose it. Nothing was matched. Check the new balance, then try again.');
  }

  const paidAt = txn ? txn.paidAt || txn.createdAt : money.paidAt;
  const discount = earlyDiscountFor(invoice, paidAt);
  const onFile = sumOf(await Payments.find({ invoiceId: invoice.id, schoolId }).lean());
  const owed = round((discount ? discount.total : invoice.total) - onFile);
  if (amount > owed) return refuse('BAD_REQUEST', `This invoice owes ${owed}. Match that much here, then match the rest to another invoice`);

  let studentName = invoice.studentName;
  if (!studentName) {
    const s = await tenantModel('students', ctx).findOne({ id: invoice.studentId, schoolId }).select('firstName lastName').lean();
    if (s) studentName = `${s.firstName} ${s.lastName}`.trim();
  }
  const receiptNumber = await nextReceiptNumber(schoolId, n => Payments.exists({ schoolId, receiptNumber: n }).then(hit => hit !== null));
  const balance = round(owed - amount), paid = round(onFile + amount);

  return together(async session => {
    if (txn && !await claimTransaction(ctx, txn, {}, session)) throw LOST;
    const inv = await Invoices.findOneAndUpdate(
      { id: invoice.id, schoolId, ...versionOf(invoice) },
      { $set: { ...discount, amountPaid: paid, balance, status: balance <= 0 ? 'paid' : 'partial', updatedBy: userId }, $inc: { _v: 1 } },
      { new: true, session },
    ).lean();
    if (!inv) throw LOST; // undoes the claim too
    const [row] = await Payments.create([{
      id: uuidv4(), schoolId, invoiceId: invoice.id, studentId: invoice.studentId, studentName, receiptNumber, amount, paidAt,
      ...(txn
        ? { method: 'mpesa', mpesaCode: txn.mpesaReceiptNumber, phone: txn.phone, note: `M-Pesa ${txn.mpesaReceiptNumber}, matched by hand`, matchedFromTxn: txn.id }
        : { method: money.method, ...(money.note ? { note: money.note } : {}) }),
      ...(money.reference ? { reference: money.reference } : {}), ...(money.accountId ? { accountId: money.accountId } : {}),
      recordedBy: userId, createdBy: userId,
    }], { session });
    const payment = row.toObject ? row.toObject() : row;
    if (also && !await also(session, payment)) throw LOST;
    return { payment, invoice: inv, balance, left: txn ? round(left - amount) : null, txn };
  }).catch(err => {
    if (err === LOST) return refuse('PAYMENT_CHANGED', 'Someone else changed this payment or invoice at the same moment. Nothing was matched. Check it, then try again.');
    throw err;
  });
}

module.exports = { receiveFee };
