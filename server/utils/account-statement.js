'use strict';
/* ============================================================
   Msingi — one account, line by line, against the bank (v5.331.0)

   Every movement of an account from its opening day, in date order, by the same
   rules as accountBalances (money-accounts.js), so the last line is the balance.

   finance_ticks { accountId, key, amount }: "this line is on the bank or M-Pesa
   statement". A tick holds only while the line keeps the amount it had: if the
   line changes afterwards, it shows as not ticked again.
   ============================================================ */
const { tenantModel } = require('./tenant-model');
const { round } = require('./invoice-math');
const { COLLECTED } = require('./payment-rules');
const { accountFor } = require('./money-accounts');

const dayOf = v => String(v || '').slice(0, 10);

/** Every line of the account up to a day, oldest first. */
async function accountLines(ctx, account, dateTo) {
  const { schoolId } = ctx, from = account.openingDate;
  const paidAt = { $gte: from, $lte: `${dateTo}T23:59:59.999Z` };
  const rules = (await tenantModel('finance_config', ctx).findOne({ schoolId }).lean())?.methodRules || [];
  const methods = [...new Set(rules.filter(r => r.accountId === account.id).map(r => r.method))];
  const incoming = { schoolId, paidAt, $or: [{ accountId: account.id }, { accountId: { $in: [null, ''] }, method: { $in: methods } }] };
  const [fees, receipts, paid, salaries, transfers, accounts] = await Promise.all([
    tenantModel('payments', ctx).find({ $and: [incoming, COLLECTED] }).select('id receiptNumber paidAt amount method studentName accountId reference mpesaCode reversesPaymentId reversalKind').lean(),
    tenantModel('income_receipts', ctx).find(incoming).select('id receiptNumber paidAt amount method receivedFrom accountId reference mpesaCode reversesPaymentId reversalKind').lean(),
    tenantModel('expense_payments', ctx).find({ schoolId, paidAt, accountId: account.id }).select('id receiptNumber paidAt amount method payeeName title reference reversesPaymentId reversalKind').lean(),
    tenantModel('payroll', ctx).aggregate([
      { $match: { schoolId, status: 'paid', paidAccountId: account.id, paidAt } },
      { $group: { _id: { d: { $substrCP: ['$paidAt', 0, 10] }, p: '$payPeriod', r: '$paidReference' }, amount: { $sum: '$netSalary' }, staff: { $sum: 1 } } },
    ]),
    tenantModel('finance_transfers', ctx).find({ schoolId, cancelledAt: null, date: { $gte: from, $lte: dateTo }, $or: [{ fromAccountId: account.id }, { toAccountId: account.id }] }).select('id date amount reference fromAccountId toAccountId').lean(),
    tenantModel('finance_accounts', ctx).find({ schoolId }).select('id name').lean(),
  ]);
  const mine = r => (r.accountId || accountFor(rules, r.method, dayOf(r.paidAt))) === account.id;
  const nameOf = id => accounts.find(a => a.id === id)?.name || '';
  const line = (key, r, amount, kind, text) => ({ key, date: dayOf(r.paidAt), number: r.receiptNumber || '', reference: r.reference || r.mpesaCode || '', kind, text: text || '', amount: round(amount), ...(r.reversalKind === 'mistake' ? { undone: true } : {}) });
  return [
    ...fees.filter(mine).map(r => line(`fee:${r.id}`, r, r.amount, 'fees', r.studentName)),
    ...receipts.filter(mine).map(r => line(`income:${r.id}`, r, r.amount, 'income', r.receivedFrom)),
    ...paid.map(r => line(`expense:${r.id}`, r, -r.amount, 'expense', `${r.payeeName || ''}${r.title ? `: ${r.title}` : ''}`)),
    ...salaries.map(({ _id: k, amount, staff }) => ({ key: `payroll:${k.d}:${k.p}:${k.r || ''}`, date: k.d, number: '', reference: k.r || '', kind: 'payroll', text: k.p, staff, amount: round(-amount) })),
    ...transfers.map(t => { const out = t.fromAccountId === account.id; return { key: `transfer:${t.id}`, date: t.date, number: '', reference: t.reference || '', kind: out ? 'transferOut' : 'transferIn', text: nameOf(out ? t.toAccountId : t.fromAccountId), amount: out ? -t.amount : t.amount }; }),
  ].sort((a, b) => (a.date === b.date ? (a.key < b.key ? -1 : 1) : a.date < b.date ? -1 : 1));
}

/** The lines of a period with a running balance, and what the statement should end on. */
async function accountStatement(ctx, account, { dateFrom, dateTo }) {
  const [lines, ticks] = await Promise.all([
    accountLines(ctx, account, dateTo),
    tenantModel('finance_ticks', ctx).find({ schoolId: ctx.schoolId, accountId: account.id }).select('key amount lineId').lean(),
  ]);
  const ticked = new Map(ticks.map(t => [t.key, t.amount])), uploaded = new Set(ticks.filter(t => t.lineId).map(t => t.key));
  let balance = account.openingBalance || 0, ticksOnly = balance, opening = round(balance), missing = 0;
  const rows = [];
  for (const entry of lines) {
    const l = uploaded.has(entry.key) ? { ...entry, fromUpload: true } : entry; // stands for a line of an uploaded statement
    const on = ticked.get(l.key) === l.amount;
    balance = round(balance + l.amount);
    if (on) ticksOnly = round(ticksOnly + l.amount); else missing++;
    if (dateFrom && l.date < dateFrom) { opening = balance; if (!on) rows.push({ ...l, balance, ticked: false, earlier: true }); continue; }
    rows.push({ ...l, balance, ticked: on });
  }
  return { account: { id: account.id, name: account.name, type: account.type, openingDate: account.openingDate }, dateFrom: dateFrom || account.openingDate, dateTo, opening, closing: round(balance), statementShouldSay: round(ticksOnly), notTicked: missing, rows };
}

module.exports = { accountLines, accountStatement };
