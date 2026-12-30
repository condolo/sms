'use strict';
/* ============================================================
   Msingi — what counts as owed, and what counts as collected (v5.329.0)
   ============================================================ */

/* Nobody owes a cancelled invoice (its balance is kept on record) or a draft
   Finance has not issued yet. */
const NOT_OWED = ['voided', 'draft'];
const OWED = { status: { $nin: NOT_OWED } };

/* Money a school collected BEFORE it used Msingi, brought in with opening
   balances. It carries the day of the import, so it is not that day's
   collection. Rows imported before v5.329.0 carry only the reference text. */
const OPENING_REFERENCE = 'Opening balance import';
const COLLECTED = { openingBalance: { $ne: true }, reference: { $ne: OPENING_REFERENCE } };

const METHODS = ['cash', 'bank_transfer', 'card', 'cheque', 'mpesa', 'online', 'other'];

/* A real calendar day, not later than today anywhere in the world (the server
   runs on UTC; schools do not). */
function isPaidAt(v) {
  const day = v.slice(0, 10), at = new Date(`${day}T00:00:00.000Z`);
  return /^\d{4}-\d{2}-\d{2}(T.+)?$/.test(v) && !isNaN(new Date(v)) && !isNaN(at) && at.toISOString().slice(0, 10) === day
    && at.getTime() <= Date.now() + 14 * 3600_000;
}
/* Reports compare full times, so a chosen day is stored as its midday, which
   is the same calendar day in every time zone from UTC-12 to UTC+11. */
const storedPaidAt = v => (!v ? new Date().toISOString() : v.length === 10 ? `${v}T12:00:00.000Z` : v);

/* What a family sees: payments that still stand. A payment entered by mistake
   and the entry that undid it are both left out; a refunded payment stays, with
   refundedAmount beside it. */
const STANDING = { reversesPaymentId: null, reversalKind: { $ne: 'mistake' } };

module.exports = { NOT_OWED, OWED, OPENING_REFERENCE, COLLECTED, METHODS, isPaidAt, storedPaidAt, STANDING };
