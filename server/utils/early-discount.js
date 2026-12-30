'use strict';
/* The early-payment discount an invoice earns from a payment made on `paidAt`,
   or null. Given at most once, and only when it beats the discount already on
   the invoice. Term-billing invoices (earlyPaymentManual) are confirmed by the
   bursar instead. Shared by recording a payment and matching M-Pesa money, so a
   family that typed the wrong invoice number is treated the same (v5.329.0). */
const { calcInvoiceTotals } = require('./invoice-math');

function earlyDiscountFor(invoice, paidAt) {
  if (!invoice.earlyPaymentPct || invoice.earlyPaymentApplied || invoice.earlyPaymentManual || !invoice.earlyPaymentDeadline) return null;
  if (paidAt.slice(0, 10) > invoice.earlyPaymentDeadline || invoice.earlyPaymentPct <= (invoice.discountPct || 0)) return null;
  return { discountPct: invoice.earlyPaymentPct, ...calcInvoiceTotals(invoice.lineItems, invoice.earlyPaymentPct, invoice.taxPct), earlyPaymentApplied: true };
}

module.exports = { earlyDiscountFor };
