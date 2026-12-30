'use strict';
/* ============================================================
   Msingi — where the school's money sits (v5.329.0)

   finance_accounts   { name, type, openingBalance, openingDate, active }
   finance_transfers  money moved between two of them; cancelled, never deleted
   finance_config     methodRules: [{ method, accountId, from }]

   Which account a payment belongs to is worked out, not stored on it: the
   account chosen when it was recorded (accountId), else the rule for its method
   that was in force on its day. Changing where M-Pesa money goes from a date
   therefore never moves money received before that date.

   Money paid out (expenses, v5.330.0, and salaries marked as paid) comes off
   only the account named when it was recorded: the method rules say where money
   coming IN goes, and guessing where money was taken from would be a guess.

   balance = opening balance + received - spent, from the opening day on, +/- transfers
   Money no rule covers, and spending with no account named, is reported, never dropped.
   ============================================================ */
const { tenantModel } = require('./tenant-model');
const { round } = require('./invoice-math');
const { COLLECTED } = require('./payment-rules');

const ACCOUNT_TYPES = ['cash', 'bank', 'mobile', 'other'];

/** The account a method's money went to on a day, or null. */
function accountFor(rules, method, day) {
  let best = null;
  for (const r of rules || []) if (r.method === method && r.from <= day && (!best || r.from > best.from)) best = r;
  return best?.accountId || null;
}

const _perDay = match => [
  { $match: match },
  { $group: { _id: { a: '$accountId', m: '$method', d: { $substrCP: [{ $ifNull: ['$paidAt', ''] }, 0, 10] } }, amount: { $sum: '$amount' }, n: { $sum: 1 } } },
];

async function accountBalances(ctx) {
  const { schoolId } = ctx;
  const [accounts, config, transfers, fees, income, paid, salaries] = await Promise.all([
    tenantModel('finance_accounts', ctx).find({ schoolId }).sort({ createdAt: 1, _id: 1 }).lean(),
    tenantModel('finance_config', ctx).findOne({ schoolId }).lean(),
    tenantModel('finance_transfers', ctx).find({ schoolId, cancelledAt: null }).select('fromAccountId toAccountId amount date').lean(),
    tenantModel('payments', ctx).aggregate(_perDay({ schoolId, ...COLLECTED })),
    tenantModel('income_receipts', ctx).aggregate(_perDay({ schoolId })),
    tenantModel('expense_payments', ctx).aggregate(_perDay({ schoolId })),
    tenantModel('payroll', ctx).aggregate([
      { $match: { schoolId, status: 'paid' } },
      { $group: { _id: { a: '$paidAccountId', d: { $substrCP: [{ $ifNull: ['$paidAt', ''] }, 0, 10] } }, amount: { $sum: '$netSalary' }, n: { $sum: 1 } } },
    ]),
  ]);
  const rules = config?.methodRules || [];
  const byId = new Map(accounts.map(a => [a.id, { ...a, _id: undefined, received: 0, spent: 0, movedIn: 0, movedOut: 0 }]));
  const loose = { amount: 0, count: 0, byMethod: {} };
  // Counting starts when the first account does; older money was never going to be in one.
  const start = accounts.map(a => a.openingDate).sort()[0];
  for (const { _id: k, amount, n } of [...fees, ...income]) {
    if (!start || k.d < start) continue;
    const acc = byId.get(k.a || accountFor(rules, k.m, k.d));
    if (acc) { if (k.d >= acc.openingDate) acc.received = round(acc.received + amount); continue; } // earlier money is inside its opening balance
    loose.amount = round(loose.amount + amount); loose.count += n;
    loose.byMethod[k.m || 'other'] = round((loose.byMethod[k.m || 'other'] || 0) + amount);
  }
  const spentLoose = { amount: 0, count: 0 };
  for (const { _id: k, amount, n } of [...paid, ...salaries]) {
    if (!start || k.d < start) continue;
    const acc = byId.get(k.a);
    if (acc) { if (k.d >= acc.openingDate) acc.spent = round(acc.spent + amount); continue; }
    spentLoose.amount = round(spentLoose.amount + amount); spentLoose.count += n;
  }
  for (const t of transfers) {
    const from = byId.get(t.fromAccountId), to = byId.get(t.toAccountId);
    if (from && t.date >= from.openingDate) from.movedOut = round(from.movedOut + t.amount);
    if (to && t.date >= to.openingDate) to.movedIn = round(to.movedIn + t.amount);
  }
  const list = [...byId.values()].map(a => ({ ...a, balance: round((a.openingBalance || 0) + a.received - a.spent + a.movedIn - a.movedOut) }));
  return { accounts: list, methodRules: rules, notInAccount: loose, spentNotInAccount: spentLoose, total: round(list.reduce((s, a) => s + a.balance, 0)) };
}

/** Is this an account money can be put in now? */
const usableAccount = (ctx, id) => tenantModel('finance_accounts', ctx).findOne({ schoolId: ctx.schoolId, id, active: { $ne: false } }).lean();

module.exports = { ACCOUNT_TYPES, accountFor, accountBalances, usableAccount };
