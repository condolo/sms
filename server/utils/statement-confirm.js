'use strict';
/* ============================================================
   Msingi — confirming a line of an uploaded statement (v5.333.0)

   This is the only place an upload changes any money, one line at a time. Each
   way of confirming uses the same ledger as the form it stands for, so receipt
   numbers, approvals, balances and undoing work the same, and the entry and the
   line are saved together or not at all.
   ============================================================ */
const { z } = require('zod');
const { tenantModel } = require('./tenant-model');
const { round } = require('./invoice-math');
const { storedPaidAt } = require('./payment-rules');
const { hasPermission, hasExplicitSubGrant } = require('../middleware/rbac');
const { receiveFee } = require('./fee-payment');
const { receiveIncome } = require('./income-ledger');
const { createExpense, payExpense } = require('./expense-ledger');
const { startApproval } = require('./expense-approval');
const { recordTransfer } = require('./transfers');
const { accountLines } = require('./account-statement');
const { together } = require('./invoice-settle');
const { text, amount, config, isAdmin } = require('./finance-kit');
const { Lines, Ticks, claimLine } = require('./statement-lines');
const { twinsOf, nearOf, refsOf, entriesAround, mpesaFor, shift, REF_DAYS } = require('./statement-view');

const refuse = (code, message) => ({ error: { code, message } });
const LOST = new Error('LINE_CLAIM_LOST');
const CHANGED = () => refuse('CHANGED', 'Someone else changed this line or its record after you opened it. Nothing was added. Look at it again.');
const id = z.string().min(1).max(60);

const Plan = z.discriminatedUnion('do', [
  z.object({ do: z.literal('match'), keys: z.array(z.string().min(3).max(200)).min(1).max(20) }),
  z.object({ do: z.literal('fee'), invoiceId: id, amount, seenBalance: z.number(), text: text(300).optional() }),
  z.object({ do: z.literal('invoice'), invoiceId: id, amount, seenBalance: z.number(), text: text(300).optional() }),
  z.object({ do: z.literal('other'), categoryId: id, amount, receivedFrom: text(150).optional(), description: text(300).optional() }),
  z.object({ do: z.literal('bill'), expenseId: id, amount, seenBalance: z.number(), text: text(300).optional() }),
  z.object({ do: z.literal('expense'), categoryId: id, amount, payeeName: text(150).optional(), title: text(200).optional(), budgetId: z.string().max(60).nullish() }),
  z.object({ do: z.literal('transfer'), otherAccountId: id, amount }),
]);
const MONEY_IN = ['fee', 'invoice', 'other'], MONEY_OUT = ['bill', 'expense'];
const METHOD = { cash: 'cash', bank: 'bank_transfer', mobile: 'mpesa', other: 'other' };

/** What this person may confirm: the same rows as recording each thing by hand. */
async function mayConfirm(req) {
  const admin = isAdmin(req.jwtUser), row = (sub, action) => admin || hasExplicitSubGrant(req, 'finance', sub, action);
  const [upload, match, fee, income, expense, pay, transfer] = await Promise.all([
    row('accounts', 'create'), row('accounts', 'update'), hasPermission(req, 'finance', 'create', 'record_payment'),
    row('income', 'create'), row('expenses', 'create'), row('pay_expenses', 'create'), row('accounts', 'create'),
  ]);
  return { upload, match, fee, income, expense, pay, transfer };
}
const _allowed = (may, what) => ({ match: may.match, fee: may.fee, invoice: may.income, other: may.income, bill: may.pay, expense: may.expense, transfer: may.transfer }[what]);

/** Can this plan belong to this line at all? Null, or the reason it cannot. */
function planProblem(line, plan, may) {
  if (!_allowed(may, plan.do)) return refuse('FORBIDDEN', 'Your role may not record this kind of entry. Leave the line for someone who can');
  if (line.status !== 'draft') return refuse('CHANGED', 'This line was already sorted by someone else. Look at it again.');
  if (MONEY_IN.includes(plan.do) && line.amount < 0) return refuse('BAD_REQUEST', 'This line is money out');
  if (MONEY_OUT.includes(plan.do) && line.amount > 0) return refuse('BAD_REQUEST', 'This line is money in');
  if (plan.amount > line.left) return refuse('BAD_REQUEST', `Only ${line.left} of this line is left to record`);
  return null;
}

/** Matches lines to entries already in the account. `wanted` = [{ line, keys }]. All of them, or none. */
async function matchLines(ctx, account, wanted, userId) {
  const ledger = new Map((await accountLines(ctx, account, shift(new Date().toISOString().slice(0, 10), 1))).map(l => [l.key, l]));
  const jobs = [];
  for (const { line, keys } of wanted) {
    const parts = [...new Set(keys)].map(k => ledger.get(k));
    if (parts.some(p => !p || p.undone)) return CHANGED();
    if (parts.some(p => (p.amount > 0) !== (line.amount > 0))) return refuse('BAD_REQUEST', 'Money in can only be matched to money in, and money out to money out');
    const sum = round(parts.reduce((s, p) => s + Math.abs(p.amount), 0));
    if (sum > line.left) return refuse('BAD_REQUEST', `Those records come to ${sum}, more than the ${line.left} on this line`);
    jobs.push({ line, parts: parts.map(p => ({ key: p.key, amount: p.amount, how: 'match' })) });
  }
  return together(async session => {
    for (const { line, parts } of jobs) if (!await claimLine(ctx, line, parts, userId, session)) throw LOST;
    return { matched: jobs.length };
  }).catch(err => { if (err === LOST || err?.code === 11000) return CHANGED(); throw err; });
}

/**
 * Adds one line, or part of it, to the books. `body` makes a checked expense
 * from the form's fields (routes/finance-expenses.js).
 * Returns { kind, entry, line, ... } or { error }.
 */
async function confirmLine({ ctx, userId, account, line, plan, may, anyway, expenseBody }) {
  const { schoolId } = ctx, wrong = planProblem(line, plan, may);
  if (wrong) return wrong;
  if (line.date < account.openingDate) return refuse('BAD_REQUEST', `${account.name} starts on ${account.openingDate}, so this line is already in its opening balance`);
  if (plan.do === 'match') { const r = await matchLines(ctx, account, [{ line, keys: plan.keys }], userId); return r.error ? r : { kind: 'match' }; }

  if (line.waitingExpenseId && plan.expenseId !== line.waitingExpenseId) {
    const asked = await tenantModel('expenses', ctx).findOne({ schoolId, id: line.waitingExpenseId, status: { $in: ['pending', 'unpaid', 'partial'] } }).select('expenseNumber').lean();
    if (asked) return refuse('BAD_REQUEST', `${asked.expenseNumber} was already made from this line. Void it first if this is something else`);
  }

  if (!anyway) {
    const { methodRules } = await config(ctx), last = shift(line.date, REF_DAYS);
    const [others, ledger, taken] = await Promise.all([
      entriesAround(ctx, methodRules, shift(line.date, -REF_DAYS), last), accountLines(ctx, account, last),
      Ticks(ctx).find({ schoolId, accountId: account.id, lineId: { $nin: [null, ''] } }).select('key').lean(),
    ]);
    const used = new Set(taken.map(t => t.key)), [twin] = twinsOf(line, others);
    const [near] = nearOf(line, [...ledger.filter(e => !e.undone && !used.has(e.key)), ...others.filter(e => e.loose)]);
    const e = twin || near;
    if (e) return refuse('MAYBE_RECORDED', `${e.number || 'An entry'} of ${Math.abs(e.amount).toLocaleString('en-US')} on ${e.date} has the same ${twin ? 'reference' : 'amount'}. Adding this line may count the same money twice.`);
  }

  const mpesa = line.amount > 0 ? [...(await mpesaFor(ctx, [...refsOf(line)])).values()] : [];
  if (mpesa.length > 1) return refuse('BAD_REQUEST', 'This line carries more than one M-Pesa code. Record each under Unmatched M-Pesa, then match them here');
  const reference = line.reference || undefined, words = (own, max) => (own || line.text || '').trim().slice(0, max);
  const money = { amount: round(plan.amount), method: METHOD[account.type] || 'other', paidAt: storedPaidAt(line.date), accountId: account.id, ...(reference ? { reference } : {}) };
  const sign = line.amount > 0 ? 1 : -1;
  const also = kind => (session, row) => claimLine(ctx, line, [{ key: `${kind}:${row.id}`, amount: round(sign * money.amount), how: 'added' }], userId, session);
  const guard = p => p.catch(err => { if (err?.code === 11000) return CHANGED(); throw err; });

  if (plan.do === 'fee') {
    const r = await guard(receiveFee({ schoolId, userId, invoiceId: plan.invoiceId, seenBalance: plan.seenBalance, txnId: mpesa[0]?.id, money: { ...money, note: 'From an uploaded statement' }, also: also('fee') }));
    return r.error ? r : { kind: 'fee', entry: r.payment, balance: r.balance, invoice: r.invoice };
  }
  if (plan.do === 'invoice' || plan.do === 'other') {
    let who = { invoiceId: plan.invoiceId, seenBalance: plan.seenBalance };
    if (plan.do === 'other') {
      const cat = (await config(ctx)).categories.find(c => c.id === plan.categoryId && c.active !== false);
      if (!cat) return refuse('BAD_REQUEST', 'Choose one of the school\'s categories');
      if (!words(plan.receivedFrom, 150)) return refuse('BAD_REQUEST', 'Say who it was received from');
      who = { other: { categoryId: cat.id, categoryName: cat.name, receivedFrom: words(plan.receivedFrom, 150), description: words(plan.description, 300) } };
    }
    const r = await guard(receiveIncome({ schoolId, userId, ...who, txnId: mpesa[0]?.id, money, also: also('income') }));
    return r.error ? r : { kind: 'income', entry: r.receipt };
  }
  if (plan.do === 'bill') {
    const r = await guard(payExpense({ schoolId, userId, expenseId: plan.expenseId, seenBalance: plan.seenBalance, money, also: also('expense') }));
    return r.error ? r : { kind: 'bill', entry: r.payment, expense: r.expense };
  }
  if (plan.do === 'transfer') {
    const [fromAccountId, toAccountId] = sign < 0 ? [account.id, plan.otherAccountId] : [plan.otherAccountId, account.id];
    const r = await guard(recordTransfer({ schoolId, userId, data: { fromAccountId, toAccountId, amount: money.amount, date: line.date, reference: line.reference || '', notes: words('', 300) }, also: also('transfer') }));
    return r.error ? r : { kind: 'transfer', entry: r.transfer };
  }

  // A new expense. When the school's rules ask for approval, it is sent for that and the line waits.
  if (!words(plan.payeeName, 150)) return refuse('BAD_REQUEST', 'Say who was paid');
  const body = await expenseBody({ payeeName: words(plan.payeeName, 150), title: words(plan.title, 200) || words(plan.payeeName, 200), date: line.date, budgetId: plan.budgetId, billNumber: '', notes: '', lineItems: [{ description: '', categoryId: plan.categoryId, amount: money.amount }] });
  if (body.error) return body;
  const approval = await startApproval(ctx, (await config(ctx)).approvalSteps, body.total, userId);
  if (!approval && !may.pay) return refuse('FORBIDDEN', 'Your role may record expenses but not payments. Leave the line for someone who can');
  if (approval && plan.amount !== line.left) return refuse('BAD_REQUEST', 'This needs approval, so record the whole of what is left as one expense');
  const r = await guard(createExpense({
    schoolId, userId, body, approval, money: approval ? null : money,
    also: approval
      ? (session, _paid, expense) => Lines(ctx).findOneAndUpdate({ schoolId, id: line.id, _v: line._v, status: 'draft' }, { $set: { waitingExpenseId: expense.id, plan: null }, $inc: { _v: 1 } }, { new: true, session }).lean()
      : also('expense'),
  }));
  return r.error ? r : { kind: approval ? 'waiting' : 'expense', entry: r.payment, expense: r.expense };
}

module.exports = { Plan, mayConfirm, planProblem, matchLines, confirmLine, CHANGED };
