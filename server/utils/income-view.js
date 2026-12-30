'use strict';
/* ============================================================
   Msingi — All income, read live (v5.329.0)

   Income = fee payments + receipts for extra invoices + other income, on the
   day the money was received. Fee payments are READ from `payments`; nothing is
   copied, so the two can never disagree.

   Left out, and shown beside the total instead:
     - opening balances, collected before the school used Msingi (COLLECTED)
     - refundable deposits (caution money): the school holds them, it has not
       earned them. A payment on an invoice with refundable lines counts as
       deposit in the same share as those lines are of the invoice. Handing a
       deposit back therefore does not lower income either (depositAmount).
   ============================================================ */
const { tenantModel } = require('./tenant-model');
const { round } = require('./invoice-math');
const { COLLECTED } = require('./payment-rules');

/** The share of an invoice that is refundable, 0 to 1. */
function depositShare(invoice) {
  let all = 0, deposit = 0;
  for (const l of invoice?.lineItems || []) {
    const n = (l.unitPrice || 0) * (l.quantity || 1);
    all += n; if (l.refundable) deposit += n;
  }
  return all > 0 ? deposit / all : 0;
}

/** The part of one payment row that is a deposit (minus on a refund row). */
const depositPart = (row, shares) => (row.invoiceId ? round((row.amount || 0) * (shares.get(row.invoiceId) || 0)) : -(row.depositAmount || 0));

async function _shares(ctx, ids = null) {
  const rows = await tenantModel('invoices', ctx)
    .find({ schoolId: ctx.schoolId, 'lineItems.refundable': true, ...(ids ? { id: { $in: ids } } : {}) }).select('id lineItems').lean();
  return new Map(rows.map(i => [i.id, depositShare(i)]));
}

function _dates({ dateFrom, dateTo }) {
  const paidAt = {};
  if (dateFrom) paidAt.$gte = dateFrom;
  if (dateTo) paidAt.$lte = `${dateTo}T23:59:59.999Z`;
  return Object.keys(paidAt).length ? { paidAt } : {};
}

async function incomeTotals(ctx, range = {}) {
  const { schoolId } = ctx, when = _dates(range);
  const Payments = tenantModel('payments', ctx);
  const shares = await _shares(ctx);
  const sum = { $group: { _id: null, n: { $sum: '$amount' } } };
  const [fees, held, handedBack, receipts, opening] = await Promise.all([
    Payments.aggregate([{ $match: { schoolId, ...COLLECTED, ...when } }, sum]),
    shares.size ? Payments.find({ schoolId, ...COLLECTED, ...when, invoiceId: { $in: [...shares.keys()] } }).select('invoiceId amount').lean() : [],
    Payments.aggregate([{ $match: { schoolId, ...COLLECTED, ...when, depositAmount: { $nin: [null, 0] } } }, { $group: { _id: null, n: { $sum: '$depositAmount' } } }]),
    tenantModel('income_receipts', ctx).aggregate([{ $match: { schoolId, ...when } }, { $group: { _id: '$kind', n: { $sum: '$amount' } } }]),
    Payments.aggregate([{ $match: { schoolId, ...when, $or: [{ openingBalance: true }, { reference: COLLECTED.reference.$ne }] } }, sum]),
  ]);
  const deposits = round(held.reduce((s, p) => s + depositPart(p, shares), 0) - (handedBack[0]?.n || 0));
  const of = kind => round(receipts.find(r => r._id === kind)?.n || 0);
  const feeIncome = round((fees[0]?.n || 0) - deposits);
  return {
    fees: feeIncome, invoices: of('invoice'), other: of('other'),
    total: round(feeIncome + of('invoice') + of('other')),
    deposits, openingBalances: round(opening[0]?.n || 0),
  };
}

const FEE_FIELDS = 'id receiptNumber paidAt amount method studentName studentId invoiceId relatedInvoiceId depositAmount reversesPaymentId reversalKind wasRefund reason reversedAmount reference accountId';
const RECEIPT_FIELDS = 'id receiptNumber paidAt amount method kind receivedFrom description categoryId categoryName invoiceId invoiceNumber relatedInvoiceId reversesPaymentId reversalKind wasRefund reason reversedAmount reference notes accountId';

/** One page of every income row, newest first. source: fees | invoice | other | all. */
async function incomeRows(ctx, { source = 'all', method, search, skip = 0, limit = 20, ...range } = {}) {
  const { schoolId } = ctx;
  const base = { schoolId, ..._dates(range), ...(method ? { method } : {}) };
  const rx = search ? new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') : null;
  const any = keys => (rx ? { $or: keys.map(k => ({ [k]: rx })) } : {});
  const read = async (Model, filter, fields) => Promise.all([
    Model.find(filter).sort({ paidAt: -1, _id: -1 }).limit(skip + limit).select(fields).lean(), Model.countDocuments(filter),
  ]);
  const none = [[], 0];
  const [[fees, nFees], [recs, nRecs]] = await Promise.all([
    ['all', 'fees'].includes(source) ? read(tenantModel('payments', ctx), { ...base, ...COLLECTED, ...any(['receiptNumber', 'studentName']) }, FEE_FIELDS) : none,
    source === 'fees' ? none : read(tenantModel('income_receipts', ctx), { ...base, ...(source === 'all' ? {} : { kind: source }), ...any(['receiptNumber', 'receivedFrom', 'description', 'invoiceNumber', 'categoryName']) }, RECEIPT_FIELDS),
  ]);
  const page = [...fees.map(r => ({ ...r, source: 'fees' })), ...recs.map(r => ({ ...r, source: r.kind }))]
    .sort((a, b) => (a.paidAt < b.paidAt ? 1 : a.paidAt > b.paidAt ? -1 : String(a._id) < String(b._id) ? 1 : -1))
    .slice(skip, skip + limit);
  const shares = await _shares(ctx, page.filter(r => r.source === 'fees' && r.invoiceId).map(r => r.invoiceId));
  return {
    total: nFees + nRecs,
    rows: page.map(({ _id, ...r }) => ({ ...r, deposit: r.source === 'fees' ? depositPart(r, shares) : 0 })),
  };
}

module.exports = { depositShare, incomeTotals, incomeRows };
