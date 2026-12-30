'use strict';
/* ============================================================
   Msingi — sorting an uploaded statement (v5.333.0)

   Looks at each open line and says what it could be, worked out fresh every
   time so it never goes stale. Nothing here saves or adds anything.

     ready    settled by the record itself (same reference and amount), by the
              category typed in the file, or by a person
     check    a likely answer that a person has to agree to
     open     no idea; a person chooses
     waiting  an expense sent for approval
   Fees are never `ready` on the system's own idea of whose they are.
   ============================================================ */
const { tenantModel } = require('./tenant-model');
const { round } = require('./invoice-math');
const { COLLECTED, OWED } = require('./payment-rules');
const { accountLines } = require('./account-statement');
const { accountFor } = require('./money-accounts');
const { placedByCode } = require('./mpesa-unmatched');
const { config } = require('./finance-kit');
const { Lines, Ticks } = require('./statement-lines');

const NEAR_DAYS = 5, REF_DAYS = 60;
const daysApart = (a, b) => Math.abs(Date.parse(a) - Date.parse(b)) / 864e5;
const shift = (day, n) => new Date(Date.parse(day) + n * 864e5).toISOString().slice(0, 10);
const same = (a, b) => (a > 0) === (b > 0);

/* The words of a reference that carry a number: "SCHOOL FEES 2026" names nothing, "FT2601" does. A code inside
   the details counts when it mixes letters and digits, so a phone number does not. */
const refWords = v => String(v || '').toUpperCase().split(/[\s,;/|]+/).filter(w => w.length >= 3 && /\d/.test(w) && !/^20\d\d$/.test(w));
const codesIn = v => (String(v || '').toUpperCase().match(/[A-Z0-9]{8,}/g) || []).filter(w => /[A-Z]/.test(w) && /\d/.test(w));
const refsOf = l => new Set([...refWords(l.reference), ...codesIn(l.text)]);
/** Words typed on many entries ("TERM1") point at none of them. Long codes always count. */
function commonWords(references) {
  const n = new Map();
  for (const r of references) for (const w of new Set(refWords(r))) n.set(w, (n.get(w) || 0) + 1);
  return new Set([...n].filter(([w, times]) => times > 3 && !codesIn(w).length).map(([w]) => w));
}
const without = (refs, common) => new Set([...refs].filter(w => !common.has(w)));
const shares = (refs, v) => refWords(v).some(w => refs.has(w));
const words = v => String(v || '').toUpperCase().split(/[\s,;:#()]+/).map(w => w.replace(/[.]+$/, '')).filter(w => w.length >= 3 && /\d/.test(w));

/** Money recorded anywhere in Finance around these days. `loose`: it is in no account, so no balance shows it. */
async function entriesAround(ctx, rules, from, to) {
  const { schoolId } = ctx, paidAt = { $gte: from, $lte: `${to}T23:59:59.999Z` };
  const stands = { reversesPaymentId: null, reversalKind: { $ne: 'mistake' } };
  const pick = 'id receiptNumber paidAt amount reference mpesaCode accountId method';
  const [fees, income, spent] = await Promise.all([
    tenantModel('payments', ctx).find({ $and: [{ schoolId, paidAt, ...stands }, COLLECTED] }).select(pick).lean(),
    tenantModel('income_receipts', ctx).find({ schoolId, paidAt, ...stands }).select(pick).lean(),
    tenantModel('expense_payments', ctx).find({ schoolId, paidAt, ...stands }).select(pick).lean(),
  ]);
  const row = (kind, sign) => r => { const date = String(r.paidAt).slice(0, 10); return { key: `${kind}:${r.id}`, number: r.receiptNumber || '', date, method: r.method, refs: `${r.reference || ''} ${r.mpesaCode || ''}`, amount: round(sign * r.amount), loose: !r.accountId && !(sign > 0 && accountFor(rules, r.method, date)) }; };
  return [...fees.map(row('fee', 1)), ...income.map(row('income', 1)), ...spent.map(row('expense', -1))];
}

/**
 * Entries that are probably this same money: for money in, those with its reference
 * once they cover it; for money out, one of the same amount, because a bank's
 * charge carries the reference of the payment it was charged for.
 */
function twinsOf(line, entries) {
  const refs = without(refsOf(line), commonWords(entries.map(e => e.refs))), own = new Set((line.done || []).map(d => d.key)); // the first part of a line paid for two children
  if (!refs.size) return [];
  const alike = entries.filter(e => !own.has(e.key) && same(e.amount, line.amount) && shares(refs, e.refs) && daysApart(e.date, line.date) <= REF_DAYS);
  if (line.amount < 0) return alike.filter(e => [line.amount, round(-line.left)].includes(e.amount));
  return round(alike.reduce((s, e) => s + e.amount, 0)) >= line.left ? alike : [];
}

/** Entries with the same amount within a few days: nothing else tells them apart, so a person has to. */
const nearOf = (line, entries) => entries.filter(e => e.amount === round(Math.sign(line.amount) * line.left) && daysApart(e.date, line.date) <= NEAR_DAYS && !(line.done || []).some(d => d.key === e.key));

const RECEIVED = { type: { $in: ['c2b', 'stk_push'] }, status: 'completed' };
/** M-Pesa payments the school received whose code is on one of these lines, with what is left to place. */
async function mpesaFor(ctx, codes) {
  if (!codes.length) return new Map();
  const txns = await tenantModel('mpesa_transactions', ctx).find({ ...ctx, ...RECEIVED, mpesaReceiptNumber: { $in: codes } }).select('id mpesaReceiptNumber amount accountRef setAsideAt').lean();
  const placed = await placedByCode(ctx, txns.map(t => t.mpesaReceiptNumber));
  return new Map(txns.map(t => [t.mpesaReceiptNumber, { id: t.id, code: t.mpesaReceiptNumber, typed: t.accountRef || '', setAside: !!t.setAsideAt, left: round((t.amount || 0) - placed.get(t.mpesaReceiptNumber)) }]));
}

/** Unpaid invoices named on the lines by invoice number or admission number. */
async function invoicesNamed(ctx, named, may) {
  const none = { byNumber: new Map(), byLearner: new Map() };
  if (!named.length) return none;
  const { schoolId } = ctx, show = 'id invoiceNumber studentId studentName customerName title balance dueDate';
  const students = may.fee ? await tenantModel('students', ctx).find({ schoolId, admissionNumber: { $in: named } }).select('id admissionNumber firstName lastName').lean() : [];
  const [fees, extra] = await Promise.all([
    may.fee ? tenantModel('invoices', ctx).find({ schoolId, ...OWED, balance: { $gt: 0 }, $or: [{ invoiceNumber: { $in: named } }, { studentId: { $in: students.map(s => s.id) } }] }).select(show).lean() : [],
    may.income ? tenantModel('income_invoices', ctx).find({ schoolId, ...OWED, balance: { $gt: 0 }, invoiceNumber: { $in: named } }).select(show).lean() : [],
  ]);
  for (const i of fees) i.studentName ||= (s => (s ? `${s.firstName} ${s.lastName}` : ''))(students.find(s => s.id === i.studentId));
  const byNumber = new Map([...fees.map(i => [i.invoiceNumber, { do: 'fee', ...i }]), ...extra.map(i => [i.invoiceNumber, { do: 'invoice', ...i }])]);
  const byLearner = new Map(students.map(s => [s.admissionNumber, fees.filter(i => i.studentId === s.id).map(i => ({ do: 'fee', ...i }))]));
  return { byNumber, byLearner };
}

const LEDGER_WORDS = { fees: 'School fees', income: 'Received from', expense: 'Paid to', payroll: 'Salaries', transferIn: 'Moved from', transferOut: 'Moved to' };
const ledgerText = l => `${LEDGER_WORDS[l.kind]}${l.text ? ` ${l.text}` : ''}${l.number ? `, ${l.number}` : ''}`;
const invoiceText = i => `${i.do === 'fee' ? 'School fees' : 'Invoice'}: ${i.studentName || i.customerName || ''}, ${i.invoiceNumber}`;

/** Every line of an upload with what it could be. `may` = what this person may do (statement-confirm.js). */
async function statementView(ctx, statement, account, may) {
  const { schoolId } = ctx, base = { schoolId, accountId: account.id };
  const tomorrow = shift(new Date().toISOString().slice(0, 10), 1);
  const lines = await Lines(ctx).find({ schoolId, statementId: statement.id }).sort({ row: 1 }).lean();
  const open = lines.filter(l => l.status === 'draft');
  const days = lines.map(l => l.date).sort();
  const settings = await config(ctx);
  const [ledger, taken, accounts, others, mpesa, bills] = await Promise.all([
    accountLines(ctx, account, tomorrow),
    Ticks(ctx).find({ ...base, lineId: { $nin: [null, ''] } }).select('key lineId').lean(),
    tenantModel('finance_accounts', ctx).find({ schoolId }).select('id name active').lean(),
    open.length ? entriesAround(ctx, settings.methodRules, shift(days[0], -REF_DAYS), tomorrow) : [],
    mpesaFor(ctx, [...new Set(open.filter(l => l.amount > 0).flatMap(l => [...refsOf(l)]))]),
    open.some(l => l.amount < 0) ? tenantModel('expenses', ctx).find({ schoolId, $or: [...(may.pay ? [{ status: { $in: ['unpaid', 'partial'] } }] : []), { id: { $in: open.map(l => l.waitingExpenseId).filter(Boolean) } }] }).select('id expenseNumber payeeName title billNumber balance status').lean() : [],
  ]);
  const typedOf = l => [...new Set([l.typedNumber, ...words(l.text), ...words(l.reference), ...[...refsOf(l)].flatMap(c => words(mpesa.get(c)?.typed))].filter(Boolean))];
  const invoices = await invoicesNamed(ctx, [...new Set(open.filter(l => l.amount > 0).flatMap(typedOf))], may);

  const inLedger = new Map(ledger.map(l => [l.key, l]));
  const used = new Set(taken.map(t => t.key));
  const free = ledger.filter(l => !l.undone && !used.has(l.key));
  const nameOf = id => accounts.find(a => a.id === id)?.name || '';
  const catName = (list, id) => list.find(c => c.id === id)?.name || '';
  const planText = p => ({
    match: () => p.keys.map(k => (inLedger.get(k) ? ledgerText(inLedger.get(k)) : 'A record that changed')).join(' and '),
    other: () => `Other income: ${catName(settings.categories, p.categoryId)}`, expense: () => `New expense: ${catName(settings.expenseCategories, p.categoryId)}`,
    transfer: () => `${p.out ? 'Moved to' : 'Moved from'} ${nameOf(p.otherAccountId)}`,
  }[p.do]?.() || p.text || '');

  const common = commonWords([...ledger.map(l => l.reference), ...open.map(l => l.reference)]);
  const promised = new Set(); // an entry is offered as settled to one line only
  const view = open.map(l => {
    const sign = l.amount > 0 ? 1 : -1, want = round(sign * l.left), refs = without(refsOf(l), common);
    const mine = free.filter(e => same(e.amount, want) && !promised.has(e.key));
    const near = nearOf(l, mine);
    const byRef = mine.filter(e => shares(refs, e.reference) && daysApart(e.date, l.date) <= REF_DAYS);
    const out = { near: near.slice(0, 6).map(e => ({ key: e.key, date: e.date, amount: e.amount, text: ledgerText(e), reference: e.reference })), plan: null, ready: false, warn: null };
    const settle = (plan, ready, warn) => { if (ready && plan.do === 'match') plan.keys.forEach(k => promised.add(k)); return { ...out, plan: { ...plan, text: planText({ ...plan, out: sign < 0 }) }, ready, warn: warn || out.warn }; };

    // Sent for approval from here earlier.
    const asked = l.waitingExpenseId && bills.find(b => b.id === l.waitingExpenseId);
    if (asked?.status === 'pending') return { ...out, waiting: `${asked.expenseNumber} is waiting for approval` };
    if (asked && asked.balance >= l.left && ['unpaid', 'partial'].includes(asked.status)) return settle({ do: 'bill', expenseId: asked.id, amount: l.left, seenBalance: asked.balance, text: `Pay ${asked.expenseNumber}, ${asked.payeeName}` }, true);
    if (l.waitingExpenseId) out.warn = `${asked?.expenseNumber || 'The expense'} was not approved, was voided or was already paid`;

    // What a person already chose for it. An entry since used elsewhere is offered no more.
    if (l.plan && !(l.plan.do === 'match' && l.plan.keys.some(k => used.has(k) || promised.has(k) || !inLedger.has(k)))) return settle(l.plan, true);

    // The same reference: exactly one entry of this amount, or several that add up to it.
    const exact = byRef.filter(e => e.amount === want);
    if (exact.length === 1) return settle({ do: 'match', keys: [exact[0].key] }, true);
    if (byRef.length > 1 && round(byRef.reduce((s, e) => s + e.amount, 0)) === want) return settle({ do: 'match', keys: byRef.map(e => e.key) }, true);
    if (byRef.length && sign > 0) out.warn = `Recorded with this reference: ${byRef.slice(0, 3).map(e => `${ledgerText(e)} (${Math.abs(e.amount).toLocaleString('en-US')})`).join('; ')}`;

    // Recorded, but in another account or in none. Adding it again would count it twice.
    const away = twinsOf(l, others.filter(e => !inLedger.has(e.key)));
    if (away.length) return { ...out, elsewhere: true, warn: `Already recorded as ${away.slice(0, 3).map(e => e.number).join(', ')}, but not in ${account.name}. Check which account that payment is in before you add this.` };
    const loose = near.length ? [] : nearOf(l, others.filter(e => e.loose));
    if (loose.length) return { ...out, elsewhere: true, warn: `${loose.slice(0, 3).map(e => e.number).join(', ')} has this amount and is in no account. If it is the same money, ${sign > 0 ? 'say under Balances where that kind of payment goes, then match it here' : 'reverse it and record it from this line'}.` };
    if (l.alike) out.warn = 'A line with the same day and amount was uploaded before. Check it is not the same money.';

    if (near.length === 1) return settle({ do: 'match', keys: [near[0].key] }, false);
    if (near.length) return out;

    const hits = [...refs].map(c => mpesa.get(c)).filter(Boolean);
    if (hits.some(t => t.setAside)) return { ...out, warn: 'This M-Pesa payment was set aside under Unmatched M-Pesa' };
    if (hits.some(t => t.left <= 0)) return { ...out, elsewhere: true, warn: `M-Pesa payment ${hits[0].code} is already recorded, but not in ${account.name}` };

    // The person who filled in the template named the category.
    const named = l.typedCategory && (sign > 0 ? settings.categories : settings.expenseCategories).find(c => c.active !== false && c.name.toLowerCase() === l.typedCategory.toLowerCase());
    if (named && l.text) return settle({ do: sign > 0 ? 'other' : 'expense', categoryId: named.id, amount: l.left }, !out.warn);
    if (l.typedCategory && !named) out.warn ||= `"${l.typedCategory}" is not one of the school's categories`;

    if (sign > 0) {
      const typed = typedOf(l);
      const found = typed.map(n => invoices.byNumber.get(n)).find(Boolean);
      const owing = found ? [found] : [...new Map(typed.flatMap(n => invoices.byLearner.get(n) || []).map(i => [i.id, i])).values()];
      if (owing.length === 1 && owing[0].balance >= l.left) return settle({ do: owing[0].do, invoiceId: owing[0].id, amount: l.left, seenBalance: owing[0].balance, text: invoiceText(owing[0]) }, false);
      if (owing.length) out.warn ||= `Named on this line: ${owing.slice(0, 3).map(i => `${i.studentName || i.customerName}, ${i.invoiceNumber}, owes ${i.balance.toLocaleString('en-US')}`).join('; ')}`;
    } else {
      const due = bills.filter(b => ['unpaid', 'partial'].includes(b.status) && b.balance === l.left);
      if (due.length === 1) return settle({ do: 'bill', expenseId: due[0].id, amount: l.left, seenBalance: due[0].balance, text: `Pay ${due[0].expenseNumber}, ${due[0].payeeName}` }, false);
    }
    return out;
  });

  const extra = new Map(open.map((l, i) => [l.id, view[i]]));
  return lines.map(l => ({
    id: l.id, v: l._v, row: l.row, date: l.date, text: l.text, reference: l.reference, amount: l.amount, left: l.left, status: l.status, reason: l.reason || null,
    done: (l.done || []).map(d => { const e = inLedger.get(d.key); return { key: d.key, how: d.how, amount: d.amount, by: d.by, at: d.at, text: e ? ledgerText(e) : 'A record that changed since', changed: !e || e.amount !== d.amount }; }),
    leftOutBy: l.leftOutBy || null, ...extra.get(l.id),
  }));
}

module.exports = { statementView, twinsOf, nearOf, refsOf, entriesAround, mpesaFor, shift, REF_DAYS };
