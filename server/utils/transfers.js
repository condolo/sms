'use strict';
/* ============================================================
   Msingi — money moved between the school's own accounts (v5.333.0)
   Recorded by hand (routes/finance-income.js) or from a bank statement
   (utils/statement-confirm.js). Cancelled, never deleted.
   ============================================================ */
const { v4: uuidv4 } = require('uuid');
const { tenantModel } = require('./tenant-model');
const { usableAccount } = require('./money-accounts');
const { together } = require('./invoice-settle');
const { releaseLines } = require('./statement-lines');

const refuse = (code, message) => ({ error: { code, message } });
const LOST = new Error('TRANSFER_CLAIM_LOST');

/** `data` = { fromAccountId, toAccountId, amount, date, reference, notes }. `also(session, transfer)` as in fee-payment.js. */
async function recordTransfer({ schoolId, userId, data, also }) {
  const ctx = { schoolId };
  if (data.fromAccountId === data.toAccountId) return refuse('BAD_REQUEST', 'Choose two different accounts');
  const [from, to] = await Promise.all([usableAccount(ctx, data.fromAccountId), usableAccount(ctx, data.toAccountId)]);
  if (!from || !to) return refuse('BAD_REQUEST', 'Choose two of the accounts in use');
  const early = [from, to].find(a => data.date < a.openingDate);
  if (early) return refuse('BAD_REQUEST', `${early.name} starts on ${early.openingDate}, so a transfer before that day is already in its opening balance`);
  const doc = { id: uuidv4(), schoolId, ...data, fromName: from.name, toName: to.name, createdBy: userId };
  return together(async session => {
    await tenantModel('finance_transfers', ctx).create([doc], { session });
    if (also && !await also(session, doc)) throw LOST;
    return { transfer: doc };
  }).catch(err => {
    if (err === LOST) return refuse('CHANGED', 'Someone else changed this at the same moment. Nothing was recorded. Check it, then try again.');
    throw err;
  });
}

/** Null when it was already cancelled. A statement line that was matched to it goes back to be sorted. */
async function cancelTransfer({ schoolId, userId, id, reason }) {
  return together(async session => {
    const doc = await tenantModel('finance_transfers', { schoolId }).findOneAndUpdate({ schoolId, id, cancelledAt: null }, { $set: { cancelledAt: new Date().toISOString(), cancelledBy: userId, cancelReason: reason } }, { new: true, session }).lean();
    if (doc) await releaseLines({ schoolId }, `transfer:${id}`, session);
    return doc;
  });
}

module.exports = { recordTransfer, cancelTransfer };
