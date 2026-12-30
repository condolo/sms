'use strict';
/* ============================================================
   Msingi — M-Pesa money that is not on any invoice (v5.329.0)

   A Paybill payment typed with a wrong invoice number is saved in
   mpesa_transactions but used to go no further: the school had the money and
   nobody was told. What is still unplaced is worked out from the payments that
   carry the M-Pesa code, never stored, so it cannot drift:

     left = what M-Pesa received - what payments with that code add up to

   A payment typed in by hand with the code in its reference or notes counts
   too, so the same money is not offered twice. The school's own Msingi
   subscription payments (type 'subscription') are money going OUT and are
   never listed.
   ============================================================ */
const { tenantModel } = require('./tenant-model');
const { round } = require('./invoice-math');

const RECEIVED = { type: { $in: ['c2b', 'stk_push'] }, status: 'completed', mpesaReceiptNumber: { $type: 'string', $ne: '' } };
const SCAN = 5000;                    // newest first; `more` says when older ones were not looked at
const CODE = /[A-Z0-9]{10}/g;         // how M-Pesa writes its codes

const codesIn = p => new Set([p.reference, p.notes, p.note].flatMap(v => String(v || '').toUpperCase().match(CODE) || []));

/** Map of code -> amount already placed, for the given codes. */
async function placedByCode(ctx, codes, session = null) {
  const placed = new Map(codes.map(c => [c, 0]));
  if (!codes.length) return placed;
  const add = (code, n) => placed.set(code, round(placed.get(code) + (n || 0)));
  const Payments = tenantModel('payments', ctx);
  const fields = 'mpesaCode amount reference notes note reversedAmount reversesPaymentId';
  const [coded, typed] = [
    await Payments.find({ ...ctx, mpesaCode: { $in: codes } }).select(fields).session(session).lean(),
    await Payments.find({ ...ctx, method: 'mpesa', mpesaCode: { $in: [null, ''] }, reversesPaymentId: null }).select(fields).session(session).lean(),
  ];
  for (const p of coded) add(p.mpesaCode, p.amount);
  for (const r of await tenantModel('income_receipts', ctx).find({ ...ctx, mpesaCode: { $in: codes } }).select('mpesaCode amount').session(session).lean()) add(r.mpesaCode, r.amount);
  // Other income typed in by hand with the code in its reference or notes.
  for (const r of await tenantModel('income_receipts', ctx).find({ ...ctx, method: 'mpesa', mpesaCode: { $in: [null, ''] }, reversesPaymentId: null }).select(fields).session(session).lean()) typed.push(r);
  for (const p of typed) for (const code of codesIn(p)) if (placed.has(code)) add(code, (p.amount || 0) - (p.reversedAmount || 0));
  return placed;
}

/** One transaction with what is left to place, or null when it is not one to place. */
async function readUnmatched(ctx, id, session = null) {
  const txn = await tenantModel('mpesa_transactions', ctx).findOne({ ...ctx, ...RECEIVED, id }).session(session).lean();
  if (!txn) return null;
  const placed = await placedByCode(ctx, [txn.mpesaReceiptNumber], session);
  return { txn, left: round((txn.amount || 0) - placed.get(txn.mpesaReceiptNumber)) };
}

/** Everything still to place, newest first. `setAside` lists the ones put aside instead. */
async function listUnmatched(ctx, { setAside = false } = {}) {
  const txns = await tenantModel('mpesa_transactions', ctx)
    .find({ ...ctx, ...RECEIVED, setAsideAt: setAside ? { $ne: null } : null })
    .select('id mpesaReceiptNumber amount phone accountRef type createdAt paidAt setAsideAt setAsideReason')
    .sort({ createdAt: -1 }).limit(SCAN + 1).lean();
  const seen = txns.slice(0, SCAN);
  const placed = await placedByCode(ctx, seen.map(t => t.mpesaReceiptNumber));
  const rows = seen
    .map(t => ({ ...t, _id: undefined, receivedAt: t.paidAt || t.createdAt, left: round((t.amount || 0) - placed.get(t.mpesaReceiptNumber)) }))
    .filter(t => t.left > 0);
  return { rows, more: txns.length > SCAN };
}

/**
 * Takes a transaction for one change: the version read must still be there, and
 * M-Pesa's own retry must not be recording the same money right now.
 */
function claimTransaction(ctx, txn, set, session) {
  const now = new Date().toISOString(), cutoff = new Date(Date.now() - 5 * 60_000).toISOString();
  return tenantModel('mpesa_transactions', ctx).findOneAndUpdate(
    { ...ctx, id: txn.id, matchVersion: txn.matchVersion ?? null, $or: [{ paymentClaimed: { $ne: true } }, { paymentClaimedAt: { $lt: cutoff } }] },
    { $set: { ...set, updatedAt: now }, $inc: { matchVersion: 1 } },
    { new: true, ...(session ? { session } : {}) },
  ).lean();
}

module.exports = { listUnmatched, readUnmatched, claimTransaction, placedByCode };
