'use strict';
/* ============================================================
   Msingi — which statement line stands for which entry (v5.333.0)

   finance_statements       one uploaded file, for one account
   finance_statement_lines  its lines, plus (money in) or minus (money out)
     draft     still to sort, all or part of it (`left`, always positive)
     done      every part is in the books: `done` = [{ key, how, amount, at, by }]
     left_out  a person said not to add it, with the reason
   `key` names the entry as account-statement.js does (fee:ID, expense:ID, ...).
   `how` is 'match' when the entry was there already, 'added' when this line made it.

   The tick of an entry (finance_ticks) carries `lineId`. One row per account and
   entry, so two statement lines can never both claim the same entry.
   ============================================================ */
const { v4: uuidv4 } = require('uuid');
const { tenantModel } = require('./tenant-model');
const { round } = require('./invoice-math');

const Lines = ctx => tenantModel('finance_statement_lines', ctx);
const Ticks = ctx => tenantModel('finance_ticks', ctx);

/**
 * Writes entries onto a line inside a transaction, over the version that was read.
 * `parts` = [{ key, amount, how }], amounts as they are in the account (signed).
 * False when the line changed or an entry already stands for another line.
 */
async function claimLine(ctx, line, parts, userId, session) {
  const { schoolId } = ctx, at = new Date().toISOString();
  const left = round(line.left - parts.reduce((s, p) => s + Math.abs(p.amount), 0));
  if (left < 0) return false;
  const saved = await Lines(ctx).findOneAndUpdate(
    { schoolId, id: line.id, _v: line._v, status: 'draft' },
    { $push: { done: { $each: parts.map(p => ({ ...p, at, by: userId })) } }, $set: { left, status: left === 0 ? 'done' : 'draft', plan: null, waitingExpenseId: null }, $inc: { _v: 1 } },
    { new: true, session },
  ).lean();
  if (!saved) return false;
  for (const { key, amount } of parts) {
    const before = await Ticks(ctx).findOne({ schoolId, accountId: line.accountId, key }).session(session).lean();
    if (before?.lineId) return false;
    const set = { amount, by: userId, at, lineId: line.id };
    if (before) await Ticks(ctx).updateOne({ schoolId, accountId: line.accountId, key }, { $set: set }, { session });
    else await Ticks(ctx).create([{ id: uuidv4(), schoolId, accountId: line.accountId, key, ...set }], { session });
  }
  return saved;
}

/** An entry was undone, or matched by mistake: every line it stood for is to be
    sorted again (only in one account, when accountId is given). */
async function releaseLines(ctx, key, session, accountId) {
  const { schoolId } = ctx;
  const lines = await Lines(ctx).find({ schoolId, 'done.key': key, ...(accountId ? { accountId } : {}) }).session(session).lean();
  for (const line of lines) {
    const back = line.done.filter(d => d.key === key).reduce((s, d) => s + Math.abs(d.amount), 0);
    await Lines(ctx).updateOne({ schoolId, id: line.id }, { $pull: { done: { key } }, $set: { left: round(line.left + back), status: 'draft' }, $inc: { _v: 1 } }, { session });
    await Ticks(ctx).updateOne({ schoolId, accountId: line.accountId, key }, { $set: { amount: null, lineId: null } }, { session });
  }
  return lines.length;
}

module.exports = { Lines, Ticks, claimLine, releaseLines };
