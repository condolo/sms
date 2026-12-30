'use strict';
/* ============================================================
   Msingi — money received that is not school fees (v5.329.0)

   income_invoices  invoices for extra services. Separate from `invoices`, so
                    they never reach a report card, a parent portal or a fee
                    reminder.
   income_receipts  money received: against one of those invoices
                    (kind 'invoice') or on its own (kind 'other').

   A receipt is never edited or deleted. Undoing one adds a minus row, by the
   same rules as a fee payment (utils/payment-reversal.js).
   ============================================================ */
const { v4: uuidv4 } = require('uuid');
const { tenantModel } = require('./tenant-model');
const { round } = require('./invoice-math');
const { versionOf, sumOf, together } = require('./invoice-settle');
const { nextIncomeReceiptNumber } = require('./counters');
const { readUnmatched, claimTransaction } = require('./mpesa-unmatched');

const refuse = (code, message) => ({ error: { code, message } });
const LOST = new Error('INCOME_CLAIM_LOST');

/**
 * Saves one receipt, and the invoice it pays, together or not at all.
 * `money` = { amount, method, paidAt, reference, notes, accountId }.
 * Give `invoiceId`, or `other` = { categoryId, categoryName, receivedFrom, customerId, description }.
 * `also(session, receipt)` runs in the same transaction; a false answer undoes everything.
 * With `txnId` the money is an unmatched M-Pesa payment: its method, code and day are used.
 */
async function receiveIncome({ schoolId, userId, invoiceId, other, money, seenBalance, txnId, also }) {
  const ctx = { schoolId };
  const Invoices = tenantModel('income_invoices', ctx), Receipts = tenantModel('income_receipts', ctx);
  let amount = round(money.amount);

  let txn = null;
  if (txnId) {
    const found = await readUnmatched(ctx, txnId);
    if (!found) return refuse('NOT_FOUND', 'M-Pesa payment not found');
    if (found.txn.setAsideAt) return refuse('BAD_REQUEST', 'This payment was set aside. Bring it back before you match it');
    if (amount > found.left) return refuse('CHANGED', found.left > 0 ? `Only ${found.left} of this M-Pesa payment is still unmatched.` : 'This M-Pesa payment was already matched.');
    txn = found.txn;
    money = { ...money, method: 'mpesa', mpesaCode: txn.mpesaReceiptNumber, phone: txn.phone, paidAt: txn.paidAt || txn.createdAt, matchedFromTxn: txn.id };
  }

  let invoice = null, paid, balance;
  if (invoiceId) {
    invoice = await Invoices.findOne({ id: invoiceId, schoolId }).lean();
    if (!invoice) return refuse('NOT_FOUND', 'Invoice not found');
    if (invoice.status === 'voided') return refuse('BAD_REQUEST', 'This invoice is voided');
    if (invoice.status === 'draft') return refuse('BAD_REQUEST', 'This invoice is still a draft. Issue it first');
    if (seenBalance !== undefined && round(seenBalance) !== round(invoice.balance)) {
      return refuse('CHANGED', 'This invoice changed after you opened it, most likely because someone else recorded a payment. Nothing was recorded. Check the new balance, then try again.');
    }
    const onFile = sumOf(await Receipts.find({ invoiceId, schoolId }).lean());
    const owed = round(invoice.total - onFile);
    if (amount > owed) return refuse('BAD_REQUEST', `This invoice owes ${owed}, so ${amount} is too much`);
    paid = round(onFile + amount); balance = round(owed - amount);
  }

  const receiptNumber = await nextIncomeReceiptNumber(schoolId, n => Receipts.exists({ schoolId, receiptNumber: n }).then(hit => hit !== null));
  return together(async session => {
    if (txn && !await claimTransaction(ctx, txn, {}, session)) throw LOST;
    let after = null;
    if (invoice) {
      after = await Invoices.findOneAndUpdate(
        { id: invoice.id, schoolId, ...versionOf(invoice) },
        { $set: { amountPaid: paid, balance, status: balance <= 0 ? 'paid' : 'partial', updatedBy: userId }, $inc: { _v: 1 } },
        { new: true, session },
      ).lean();
      if (!after) throw LOST;
    }
    const [row] = await Receipts.create([{
      id: uuidv4(), schoolId, receiptNumber, amount,
      ...Object.fromEntries(['method', 'paidAt', 'reference', 'notes', 'accountId', 'mpesaCode', 'phone', 'matchedFromTxn'].filter(k => money[k]).map(k => [k, money[k]])),
      ...(invoice
        ? { kind: 'invoice', invoiceId: invoice.id, invoiceNumber: invoice.invoiceNumber, customerId: invoice.customerId, receivedFrom: invoice.customerName, description: invoice.title }
        : { kind: 'other', ...other }),
      recordedBy: userId, createdBy: userId,
    }], { session });
    const receipt = row.toObject ? row.toObject() : row;
    if (also && !await also(session, receipt)) throw LOST;
    return { receipt, invoice: after };
  }).catch(err => {
    if (err === LOST) return refuse('CHANGED', 'Someone else changed this at the same moment. Nothing was recorded. Check it, then try again.');
    throw err;
  });
}

/* A Paybill payment typed with an extra invoice's number. Placed only when the
   invoice owes at least that much; anything else waits under Unmatched M-Pesa
   for a person to decide. Safe to call twice: the second finds nothing left. */
async function placePaybill({ schoolId, txnId, typedRef }) {
  const number = String(typedRef || '').trim().toUpperCase();
  if (!number.startsWith('EXT-')) return null;
  const ctx = { schoolId };
  const invoice = await tenantModel('income_invoices', ctx).findOne({ schoolId, invoiceNumber: number }).lean();
  const found = invoice && await readUnmatched(ctx, txnId);
  if (!found || found.left <= 0 || found.left > invoice.balance) return null;
  const r = await receiveIncome({ schoolId, userId: 'mpesa', invoiceId: invoice.id, txnId, money: { amount: found.left } });
  return r.error ? null : r;
}

module.exports = { receiveIncome, placePaybill };
