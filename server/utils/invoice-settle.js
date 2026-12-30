'use strict';
/* ============================================================
   Msingi — changing what an invoice says is paid (v5.324.0)

   Payments, voiding, issuing, editing, early-payment discounts and M-Pesa all
   write the same few fields. Each one now writes only if the invoice is still
   the version it read (`_v`), and every write moves the version on, so none of
   them can put back an older balance or status.
   ============================================================ */
const mongoose = require('mongoose');
const { round } = require('./invoice-math');

/** Runs fn's writes as one database transaction and returns its result. */
async function together(fn) {
  const session = await mongoose.startSession();
  try {
    let result;
    await session.withTransaction(async () => { result = await fn(session); });
    return result;
  } finally {
    await session.endSession().catch(() => {});
  }
}

/** Filter that matches only the version that was read. null also matches none. */
const versionOf = invoice => ({ _v: invoice._v ?? null });

const sumOf = payments => round(payments.reduce((s, p) => s + (p.amount || 0), 0));

/**
 * Recalculates paid, balance and status from the payments on file, starting
 * again if the invoice changes meanwhile. A voided invoice stays voided unless
 * `reopenVoided` (M-Pesa, where the money has already moved: as before).
 */
async function settleInvoice(Invoices, Payments, { schoolId, invoiceId, floorAtZero = false, reopenVoided = false, set = {} }) {
  for (let attempt = 0; attempt < 10; attempt++) {
    const invoice = await Invoices.findOne({ id: invoiceId, schoolId }).lean();
    if (!invoice) return null;
    const paid    = sumOf(await Payments.find({ invoiceId, schoolId }).lean());
    const left    = round((invoice.total || 0) - paid);
    const balance = floorAtZero ? Math.max(0, left) : left;
    const status  = invoice.status === 'voided' && !reopenVoided ? 'voided' : balance <= 0 ? 'paid' : paid > 0 ? 'partial' : 'unpaid';
    const updated = await Invoices.findOneAndUpdate(
      { id: invoiceId, schoolId, ...versionOf(invoice) },
      { $set: { ...set, amountPaid: paid, balance, status }, $inc: { _v: 1 } },
      { new: true }
    ).lean();
    if (updated) return updated;
  }
  throw new Error(`invoice ${invoiceId} kept changing and could not be settled`);
}

module.exports = { versionOf, sumOf, settleInvoice, together };
