'use strict';
/* ============================================================
   Msingi — what the school spends (v5.330.0)

   expenses          a cost, paid at once or later. Lines carry the category.
                     pending -> unpaid -> partial -> paid; or rejected, voided.
   expense_payments  money that left the school for one expense. Its field
                     `invoiceId` is the expense it pays: the same name as in the
                     other two books, so the undo rules are shared
                     (utils/payment-reversal.js, book 'expenses').

   Salaries are NOT copied here. They are read from payroll (utils/expense-view.js).
   ============================================================ */
const { v4: uuidv4 } = require('uuid');
const { tenantModel } = require('./tenant-model');
const { round } = require('./invoice-math');
const { versionOf, sumOf, together } = require('./invoice-settle');
const { Requests, TO_BUY } = require('./purchase-requests');
const { nextExpenseNumber, nextExpensePaymentNumber } = require('./counters');

const refuse = (code, message) => ({ error: { code, message } });
const LOST = new Error('EXPENSE_CLAIM_LOST');
const plain = row => (row.toObject ? row.toObject() : row);

const statusOf = (total, paid) => (round(total - paid) <= 0 ? 'paid' : paid > 0 ? 'partial' : 'unpaid');

const _number = (Model, field, next, schoolId) => next(schoolId, n => Model.exists({ schoolId, [field]: n }).then(hit => hit !== null));

const _payment = (expense, money, receiptNumber, userId) => ({
  id: uuidv4(), schoolId: expense.schoolId, receiptNumber, amount: round(money.amount),
  ...Object.fromEntries(['method', 'paidAt', 'reference', 'notes', 'accountId'].filter(k => money[k]).map(k => [k, money[k]])),
  invoiceId: expense.id, expenseNumber: expense.expenseNumber, supplierId: expense.supplierId || null, payeeName: expense.payeeName, title: expense.title,
  recordedBy: userId, createdBy: userId,
});

/** Saves an expense, and the payment when it was paid at once, together or not at all.
    `also(session, payment, expense)` runs with them; a false answer undoes everything. */
async function createExpense({ schoolId, userId, body, approval, money, also }) {
  const ctx = { schoolId };
  const Expenses = tenantModel('expenses', ctx), Payments = tenantModel('expense_payments', ctx);
  const paid = money ? round(money.amount) : 0;
  if (money && approval) return refuse('NEEDS_APPROVAL', 'This expense needs approval first. Save it without the payment, and record the payment once it is approved');
  if (paid > body.total) return refuse('BAD_REQUEST', `The expense comes to ${body.total}, so ${paid} is too much`);
  const expenseNumber = await _number(Expenses, 'expenseNumber', nextExpenseNumber, schoolId);
  const receiptNumber = money && await _number(Payments, 'receiptNumber', nextExpensePaymentNumber, schoolId);
  const doc = { id: uuidv4(), schoolId, expenseNumber, ...body, amountPaid: paid, balance: round(body.total - paid), status: approval ? 'pending' : statusOf(body.total, paid), approval, _v: 1, createdBy: userId };
  return together(async session => {
    // One request, one expense: whoever saves first has it.
    if (body.requisitionId && !await Requests(ctx).findOneAndUpdate({ schoolId, id: body.requisitionId, ...TO_BUY }, { $set: { expenseId: doc.id } }, { new: true, session }).lean()) throw LOST;
    const [expense] = await Expenses.create([doc], { session });
    const [payment] = money ? await Payments.create([_payment(doc, money, receiptNumber, userId)], { session }) : [];
    const saved = { expense: plain(expense), payment: payment && plain(payment) };
    if (also && !await also(session, saved.payment, saved.expense)) throw LOST;
    return saved;
  }).catch(err => {
    if (err === LOST) return refuse('CHANGED', body.requisitionId ? 'This request to buy was already recorded or closed by someone else. Nothing was saved.' : 'Someone else changed this at the same moment. Nothing was saved. Check it, then try again.');
    throw err;
  });
}

/** Voids an expense and frees the request it was for, together. Null when it changed meanwhile. */
async function voidExpense({ schoolId, userId, expense, reason }) {
  const ctx = { schoolId };
  return together(async session => {
    const saved = await tenantModel('expenses', ctx).findOneAndUpdate({ schoolId, id: expense.id, ...versionOf(expense) }, { $set: { status: 'voided', voidedAt: new Date().toISOString(), voidedBy: userId, voidReason: reason }, $inc: { _v: 1 } }, { new: true, session }).lean();
    if (saved && expense.requisitionId) await Requests(ctx).updateOne({ schoolId, id: expense.requisitionId, expenseId: expense.id }, { $set: { expenseId: null } }, { session });
    return saved;
  });
}

const _NOT_YET = { pending: 'This expense is still waiting for approval', rejected: 'This expense was not approved', voided: 'This expense is voided' };

/** Records money paid out on an expense. `seenBalance` is what the person had on screen. */
async function payExpense({ schoolId, userId, expenseId, money, seenBalance, also }) {
  const ctx = { schoolId };
  const Expenses = tenantModel('expenses', ctx), Payments = tenantModel('expense_payments', ctx);
  const expense = await Expenses.findOne({ id: expenseId, schoolId }).lean();
  if (!expense) return refuse('NOT_FOUND', 'Expense not found');
  if (_NOT_YET[expense.status]) return refuse('BAD_REQUEST', _NOT_YET[expense.status]);
  if (round(seenBalance) !== round(expense.balance)) return refuse('CHANGED', 'This expense changed after you opened it, most likely because someone else recorded a payment. Nothing was recorded. Check what is still owed, then try again.');
  const amount = round(money.amount);
  const onFile = sumOf(await Payments.find({ invoiceId: expenseId, schoolId }).lean());
  const owed = round(expense.total - onFile);
  if (amount > owed) return refuse('BAD_REQUEST', `Only ${owed} is still owed, so ${amount} is too much`);
  const paid = round(onFile + amount);
  const receiptNumber = await _number(Payments, 'receiptNumber', nextExpensePaymentNumber, schoolId);
  return together(async session => {
    const after = await Expenses.findOneAndUpdate(
      { id: expense.id, schoolId, ...versionOf(expense) },
      { $set: { amountPaid: paid, balance: round(expense.total - paid), status: statusOf(expense.total, paid), updatedBy: userId }, $inc: { _v: 1 } },
      { new: true, session },
    ).lean();
    if (!after) throw LOST;
    const [row] = await Payments.create([_payment(expense, money, receiptNumber, userId)], { session });
    const payment = plain(row);
    if (also && !await also(session, payment)) throw LOST;
    return { payment, expense: after };
  }).catch(err => {
    if (err === LOST) return refuse('CHANGED', 'Someone else changed this at the same moment. Nothing was recorded. Check it, then try again.');
    throw err;
  });
}

module.exports = { createExpense, voidExpense, payExpense, statusOf };
