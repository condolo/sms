/* ============================================================
   Finance → Expenses: the panels. Record or change an expense, look at one,
   pay it, approve it, void it. Nothing is deleted.
   ============================================================ */
import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Plus, Trash2 } from 'lucide-react';
import { finance as financeApi } from '@/api/client.js';
import { EmptyOrError } from '../components/FinancePrimitives.jsx';
import { INV_STATUS_BADGE } from '../constants.js';
import { Panel, Field, inputCls, primaryBtn, plainBtn, Sheet, Td, RowBtn, localDay, showDay, methodLabel, useSave, useDebounced, MoneyFields, emptyMoney, moneyBody, badAmount } from '../components/FormParts.jsx';
import ReversePanel, { Choice } from '../components/ReversePanel.jsx';
import { InUse } from './Lists.jsx';
import { BudgetWarnings } from './BudgetSection.jsx';

const round = n => Math.round((n + Number.EPSILON) * 100) / 100;
export const EXPENSE_STATUS = { pending: 'Waiting for approval', unpaid: 'To pay', partial: 'Part paid', paid: 'Paid', rejected: 'Not approved', voided: 'Voided' };
const BADGE = { ...INV_STATUS_BADGE, pending: INV_STATUS_BADGE.draft, rejected: INV_STATUS_BADGE.overdue };
export const ExpenseStatus = ({ e }) => {
  const late = ['unpaid', 'partial'].includes(e.status) && e.dueDate && e.dueDate < localDay();
  return <span className={`inline-flex text-xs font-medium px-2.5 py-1 rounded-full whitespace-nowrap ${late ? BADGE.overdue : BADGE[e.status] ?? ''}`}>{EXPENSE_STATUS[e.status] ?? e.status}{late && ', overdue'}</span>;
};

export function SupplierPanel({ supplier, start = '', onClose, onSaved }) {
  const [f, setF] = useState(Object.fromEntries(['name', 'phone', 'email', 'address', 'paymentDetails', 'notes'].map(k => [k, supplier?.[k] ?? (k === 'name' ? start : '')])));
  const [active, setActive] = useState(supplier?.active !== false);
  const api = financeApi.expenses.suppliers;
  const { save, saving, problem } = useSave(b => (supplier ? api.update(supplier.id, { ...b, version: supplier._v ?? null }) : api.create(b)), { said: 'Supplier saved', done: r => (onSaved ? onSaved(r.data) : onClose()) });
  const input = (k, label, extra = {}) => <Field label={label}><input value={f[k]} onChange={e => setF(p => ({ ...p, [k]: e.target.value }))} className={inputCls} {...extra} /></Field>;
  return (
    <Panel title={supplier ? 'Change supplier' : 'New supplier'} onClose={onClose} saving={saving} problem={problem} saveDisabled={!f.name.trim()} onSubmit={() => save({ ...f, name: f.name.trim(), active })}>
      {input('name', 'Name', { maxLength: 150, placeholder: 'Shop, company or person' })}
      {input('phone', 'Phone (optional)', { maxLength: 40 })}
      {input('email', 'Email (optional)', { type: 'email', maxLength: 200 })}
      {input('address', 'Address (optional)', { maxLength: 300 })}
      <Field label="How they are paid (optional)" hint="Shown when a payment to them is recorded."><textarea rows={2} maxLength={500} value={f.paymentDetails} onChange={e => setF(p => ({ ...p, paymentDetails: e.target.value }))} className={inputCls} placeholder="Till, Paybill or bank account" /></Field>
      {input('notes', 'Private note (optional)', { maxLength: 500 })}
      {supplier && <InUse on={active} onChange={setActive} />}
    </Panel>
  );
}

/* A name typed is enough. Picking a saved supplier links the expense to them. */
function PayeePicker({ value, onChange }) {
  const [adding, setAdding] = useState(false);
  const [q, search, setQ] = useDebounced(250);
  const { data } = useQuery({ queryKey: ['finance', 'suppliers', 'pick', search], queryFn: () => financeApi.expenses.suppliers.list({ search, limit: 5 }), enabled: search.trim().length > 0 && !value.supplierId });
  const pick = s => onChange({ supplierId: s.id, payeeName: s.name });
  if (value.supplierId) return <Field label="Paid to"><div className="flex justify-between bg-slate-50 border border-slate-200 rounded-lg px-3 py-2 text-sm"><span className="font-medium">{value.payeeName}</span><RowBtn onClick={() => { setQ(''); onChange({ supplierId: '', payeeName: '' }); }}>Change</RowBtn></div></Field>;
  return (
    <div className="space-y-1.5">
      <Field label="Paid to"><input value={value.payeeName} maxLength={150} onChange={e => { onChange({ supplierId: '', payeeName: e.target.value }); setQ(e.target.value); }} className={inputCls} placeholder="Shop, company or person" /></Field>
      {q.trim() && (data?.data ?? []).map(s => <button type="button" key={s.id} onClick={() => pick(s)} className="block w-full text-left text-sm border border-slate-200 rounded-lg px-3 py-2 hover:bg-slate-50">{s.name}<span className="text-xs text-slate-500 ml-2">Saved supplier</span></button>)}
      <RowBtn onClick={() => setAdding(true)}>Save as a new supplier</RowBtn>
      {adding && <SupplierPanel start={value.payeeName} onClose={() => setAdding(false)} onSaved={s => { setAdding(false); pick(s); }} />}
    </div>
  );
}

const blank = () => ({ categoryId: '', description: '', amount: '' });
const words = steps => steps.map(s => s.label).join(', then ');

/** start: { title, lineItems, payrollPeriod, seenRecorded, budgetId, budgetName, requisitionId } fills in a new one. */
export function ExpensePanel({ expense, start, categories, may, fmtCurrency, onClose, onDone }) {
  const from = expense ?? start ?? {};
  const [payee, setPayee] = useState({ supplierId: expense?.supplierId ?? '', payeeName: expense?.payeeName ?? '' });
  const [f, setF] = useState({ title: from.title ?? '', date: expense?.date ?? localDay(), dueDate: expense?.dueDate ?? '', billNumber: expense?.billNumber ?? '', notes: expense?.notes ?? '', budgetId: from.budgetId ?? '' });
  const { data: plans } = useQuery({ queryKey: ['finance', 'budget-choices'], queryFn: () => financeApi.expenses.budgetChoices(), staleTime: 60_000 });
  const [lines, setLines] = useState(() => (from.lineItems ?? [blank()]).map(l => ({ ...blank(), ...l, amount: String(l.amount ?? '') })));
  const [paid, setPaid] = useState(null);
  const [money, setMoney] = useState(emptyMoney());
  const { data: rules } = useQuery({ queryKey: ['finance', 'approval-rules'], queryFn: () => financeApi.expenses.rules.get(), staleTime: 60_000 });
  const { save, saving, problem } = useSave(b => (expense ? financeApi.expenses.bills.update(expense.id, b) : financeApi.expenses.bills.create(b)), { said: 'Expense saved', done: r => (onDone ?? onClose)(r.data) });
  const set = (k, v) => setF(p => ({ ...p, [k]: v }));
  const setLine = (n, patch) => setLines(p => p.map((l, i) => (i === n ? { ...l, ...patch } : l)));
  const total = round(lines.reduce((s, l) => s + (Number(l.amount) || 0), 0));
  const steps = (rules?.data?.steps ?? []).filter(s => total > 0 && total >= s.minAmount);
  // Asked again a moment after the amounts, date or budget change.
  const asks = JSON.stringify({ date: f.date, budgetId: f.budgetId || null, exceptId: expense?.id ?? null, lineItems: lines.filter(l => l.categoryId && !badAmount(l.amount)).map(l => ({ categoryId: l.categoryId, amount: round(Number(l.amount)) })) });
  const [asked, setAsked] = useState(asks);
  useEffect(() => { const t = setTimeout(() => setAsked(asks), 400); return () => clearTimeout(t); }, [asks]);
  const { data: warned } = useQuery({ queryKey: ['finance', 'budget-check', asked], queryFn: () => financeApi.expenses.budgetCheck(JSON.parse(asked)), enabled: may.create && !!f.date && JSON.parse(asked).lineItems.length > 0, placeholderData: p => p, retry: false });
  const locked = expense?.amountPaid > 0; // who, what for and amounts are settled once money left
  const askPaid = !expense && may.pay && !steps.length;
  const cats = categories.filter(c => c.active !== false || lines.some(l => l.categoryId === c.id));
  const ready = payee.payeeName.trim() && f.title.trim() && lines.every(l => l.categoryId && !badAmount(l.amount)) && (!askPaid || paid !== null);
  const submit = () => {
    const { amount: _amount, ...payment } = moneyBody(money);
    save({
      supplierId: payee.supplierId || null, payeeName: payee.payeeName.trim(), title: f.title.trim(), date: f.date, dueDate: f.dueDate || null, budgetId: f.budgetId || null, billNumber: f.billNumber.trim(), notes: f.notes,
      lineItems: lines.map(l => ({ categoryId: l.categoryId, description: l.description.trim(), amount: Number(l.amount) })),
      ...(expense ? { version: expense._v ?? null } : { ...(start?.payrollPeriod ? { payrollPeriod: start.payrollPeriod, seenRecorded: start.seenRecorded } : {}), ...(start?.requisitionId ? { requisitionId: start.requisitionId } : {}), ...(askPaid && paid ? { payment } : {}) }),
    });
  };
  return (
    <Panel wide title={expense ? `Change ${expense.expenseNumber}` : 'New expense'} onClose={onClose} saving={saving} problem={problem} saveDisabled={!ready} saveLabel={steps.length && !locked ? 'Save and send for approval' : 'Save expense'} onSubmit={submit}>
      {locked ? <p className="text-sm text-slate-600">Money was already paid on this, so who was paid, what for and the amounts stay as they are. Reverse the payment to change them.</p>
        : <PayeePicker value={payee} onChange={setPayee} />}
      <Field label="What for"><input value={f.title} disabled={locked} maxLength={200} onChange={e => set('title', e.target.value)} className={inputCls} placeholder="Exercise books, term 1" /></Field>
      <div className="grid sm:grid-cols-3 gap-4">
        <Field label="Bill or purchase date"><input type="date" required value={f.date} onChange={e => set('date', e.target.value)} className={inputCls} /></Field>
        <Field label="Pay by (optional)"><input type="date" min={f.date} value={f.dueDate} onChange={e => set('dueDate', e.target.value)} className={inputCls} /></Field>
        <Field label="Bill or receipt number (optional)"><input value={f.billNumber} maxLength={60} onChange={e => set('billNumber', e.target.value)} className={inputCls} /></Field>
      </div>
      <fieldset className="space-y-3"><legend className="text-xs font-medium text-slate-700 mb-1.5">Amounts</legend>
        {lines.map((l, n) => (
          <div key={n} className="grid grid-cols-[1fr_auto] sm:grid-cols-[11rem_1fr_8rem_auto] gap-2 items-center">
            <select aria-label={`Line ${n + 1} category`} value={l.categoryId} onChange={e => setLine(n, { categoryId: e.target.value })} className={`${inputCls} col-span-2 sm:col-span-1`}><option value="">Category</option>{cats.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}</select>
            <input aria-label={`Line ${n + 1} details`} placeholder="Details (optional)" value={l.description} disabled={locked} maxLength={200} onChange={e => setLine(n, { description: e.target.value })} className={`${inputCls} col-span-2 sm:col-span-1`} />
            <input aria-label={`Line ${n + 1} amount`} placeholder="Amount" type="number" min="0.01" step="0.01" value={l.amount} disabled={locked} onChange={e => setLine(n, { amount: e.target.value })} className={inputCls} />
            {lines.length > 1 && !locked ? <button type="button" aria-label={`Remove line ${n + 1}`} onClick={() => setLines(p => p.filter((_, i) => i !== n))} className="p-2 text-slate-400 hover:text-red-600"><Trash2 size={15} /></button> : <span className="w-8" />}
          </div>
        ))}
        <div className="flex items-center justify-between">
          {!locked && <button type="button" onClick={() => setLines(p => [...p, blank()])} className={plainBtn}><Plus size={14} />Add a line</button>}
          <p className="text-sm text-slate-600 ml-auto">Total <b className="text-base text-slate-900 tabular-nums ml-2">{fmtCurrency(total)}</b></p>
        </div>
      </fieldset>
      {(plans?.data?.length > 0 || f.budgetId) && (
        <Field label="Activity, department or project (optional)" hint="Its budget then counts this expense.">
          <select value={f.budgetId} onChange={e => set('budgetId', e.target.value)} className={inputCls}><option value="">None</option>{f.budgetId && !plans?.data?.some(b => b.id === f.budgetId) && <option value={f.budgetId}>{from.budgetName ? `${from.budgetName}, closed` : 'Closed budget'}</option>}{plans?.data?.map(b => <option key={b.id} value={b.id}>{b.name}</option>)}</select>
        </Field>
      )}
      {total > 0 && <BudgetWarnings list={warned?.data} categories={categories} fmtCurrency={fmtCurrency} />}
      <Field label="Private note (optional)"><input value={f.notes} maxLength={1000} onChange={e => set('notes', e.target.value)} className={inputCls} /></Field>
      {steps.length > 0 && !locked && <p className="text-sm text-slate-700 bg-slate-50 border border-slate-200 rounded-lg px-3 py-2.5">Needs approval by {words(steps)}. The payment can be recorded after that.{expense && !['pending', 'rejected'].includes(expense.status) && ' If you change who is paid, what for or an amount, it is approved again.'}</p>}
      {askPaid && (
        <div className="space-y-2">
          <p className="text-xs font-medium text-slate-700">Has it been paid?</p>
          <div className="grid sm:grid-cols-2 gap-2">
            <Choice on={paid === true} onPick={() => setPaid(true)} title="Yes, already paid">The full {fmtCurrency(total)} is recorded as paid.</Choice>
            <Choice on={paid === false} onPick={() => setPaid(false)} title="Not yet">It waits under Bills to pay.</Choice>
          </div>
          {paid && <div className="space-y-4 pt-2"><MoneyFields spending noAmount value={money} onChange={setMoney} dateLabel="Date paid" /></div>}
        </div>
      )}
    </Panel>
  );
}

function PayPanel({ expense, fmtCurrency, onClose }) {
  const [money, setMoney] = useState(emptyMoney(expense.balance));
  const { data } = useQuery({ queryKey: ['finance', 'suppliers', 'one', expense.supplierId], queryFn: () => financeApi.expenses.suppliers.list({ search: expense.payeeName, all: 1, limit: 50 }), enabled: !!expense.supplierId });
  const how = data?.data?.find(s => s.id === expense.supplierId)?.paymentDetails;
  const { save, saving, problem } = useSave(b => financeApi.expenses.bills.pay(expense.id, b), { said: 'Payment recorded', done: onClose });
  return (
    <Panel title={`Record payment of ${expense.expenseNumber}`} onClose={onClose} saving={saving} problem={problem} saveLabel="Record payment" saveDisabled={badAmount(money.amount) || Number(money.amount) > expense.balance} onSubmit={() => save({ ...moneyBody(money), seenBalance: expense.balance })}>
      <p className="text-sm text-slate-600">{fmtCurrency(expense.balance)} is owed to {expense.payeeName}. This records money the school has paid; it does not send any.</p>
      {how && <p className="text-sm text-slate-700 bg-slate-50 border border-slate-200 rounded-lg px-3 py-2.5 whitespace-pre-line">{how}</p>}
      <MoneyFields spending value={money} onChange={setMoney} dateLabel="Date paid" />
    </Panel>
  );
}

export function SayWhy({ title, label, about, optional, saveLabel, said, send, onClose }) {
  const [note, setNote] = useState('');
  const { save, saving, problem } = useSave(send, { said, done: onClose });
  return <Panel title={title} onClose={onClose} saving={saving} problem={problem} saveLabel={saveLabel} saveDisabled={!optional && note.trim().length < 3} onSubmit={() => save(note.trim())}><p className="text-sm text-slate-600">{about}</p><Field label={label}><textarea rows={3} maxLength={300} value={note} onChange={e => setNote(e.target.value)} className={inputCls} /></Field></Panel>;
}

export function ExpenseView({ id, categories, may, fmtCurrency, onClose }) {
  const [act, setAct] = useState(null);
  const { data, isLoading, isError, error, refetch } = useQuery({ queryKey: ['finance', 'expense', id], queryFn: () => financeApi.expenses.bills.get(id) });
  const e = data?.data, close = () => setAct(null);
  const bills = financeApi.expenses.bills;
  const cat = c => categories.find(x => x.id === c)?.name ?? '—';
  if (act === 'edit') return <ExpensePanel expense={e} categories={categories} may={may} fmtCurrency={fmtCurrency} onClose={close} />;
  if (act === 'pay')  return <PayPanel expense={e} fmtCurrency={fmtCurrency} onClose={close} />;
  if (act === 'void') return <SayWhy title={`Void ${e.expenseNumber}`} label="Reason" about="It stays on record, marked voided, and is no longer owed." saveLabel="Void expense" said="Expense voided" send={reason => bills.void(id, reason)} onClose={close} />;
  if (act === 'approve') return <SayWhy optional title={`Approve ${e.expenseNumber}`} label="Note (optional)" about={`${e.title}, ${e.payeeName}: ${fmtCurrency(e.total)}.`} saveLabel="Approve" said="Approved" send={note => bills.decide(id, { decision: 'approve', note, version: e._v ?? null })} onClose={onClose} />;
  if (act === 'reject') return <SayWhy title={`Do not approve ${e.expenseNumber}`} label="Reason" about="The person who recorded it sees the reason. They can change it and send it again." saveLabel="Do not approve" said="Sent back" send={note => bills.decide(id, { decision: 'reject', note, version: e._v ?? null })} onClose={onClose} />;
  if (act?.reverse) return <ReversePanel spending payment={act.reverse} onInvoice fmtCurrency={fmtCurrency} save={b => financeApi.expenses.reverse(act.reverse.id, b)} onClose={close} onDone={close} />;
  const step = e?.approval?.steps?.[e.approval.at];
  return (
    <Panel wide title={e ? `${e.expenseNumber}: ${e.title}` : 'Expense'} onClose={onClose} onSubmit={() => setAct('pay')} closeLabel="Close" saveLabel="Record payment" saveDisabled={!e || !may.pay || !['unpaid', 'partial'].includes(e.status)}>
      {isError ? <EmptyOrError msg={error?.message} onRetry={refetch} /> : isLoading || !e ? <p className="text-sm text-slate-500">Loading…</p> : (
        <>
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="text-sm text-slate-600"><b className="text-slate-900">{e.payeeName}</b><br />{showDay(e.date)}{e.dueDate && `, pay by ${showDay(e.dueDate)}`}{e.billNumber && <><br />Bill {e.billNumber}</>}{e.createdByName && <><br />Recorded by {e.createdByName}</>}</div>
            <ExpenseStatus e={e} />
          </div>
          {e.request && <p className="text-sm text-slate-600">Requisition by {e.request.requesterName || 'a staff member'}: {e.request.quantity} {e.request.unit} of {e.request.itemName || e.request.description}{e.request.estimatedCost ? `, estimated at ${fmtCurrency(e.request.estimatedCost)}` : ''}. {e.request.status === 'fulfilled' ? 'Received into stock.' : 'Not received into stock yet.'}</p>}
          {e.budgetName && <p className="text-sm text-slate-600">Budget: {e.budgetName}</p>}
          <BudgetWarnings list={e.overBudget} categories={categories} fmtCurrency={fmtCurrency} />
          {e.status === 'pending' && (
            <div className="text-sm bg-slate-50 border border-slate-200 rounded-lg px-3 py-2.5 space-y-2">
              <p>{e.waitingFor.length ? <>Waiting for {e.waitingFor.join(' or ')}{e.approval.steps.length > 1 && ` (step ${e.approval.at + 1} of ${e.approval.steps.length})`}.{e.standIn && ` Nobody else at the step "${step?.label}" can approve it, so an Admin does.`}</> : 'Nobody can approve this: everyone allowed to either recorded it or already approved a step. An Admin can change who approves under Finance, Settings, then save the expense again.'}</p>
              {e.canDecide && <div className="flex gap-2"><button type="button" onClick={() => setAct('approve')} className={primaryBtn}>Approve</button><button type="button" onClick={() => setAct('reject')} className={plainBtn}>Do not approve</button></div>}
            </div>
          )}
          {e.voidReason && <p className="text-sm text-slate-600">Voided: {e.voidReason}</p>}
          {may.edit && e.status !== 'voided' && (
            <div className="flex flex-wrap gap-2">
              <button type="button" onClick={() => setAct('edit')} className={plainBtn}>{e.status === 'rejected' ? 'Change and send again' : 'Change'}</button>
              {may.delete && !(e.amountPaid > 0) && <button type="button" onClick={() => setAct('void')} className={plainBtn}>Void</button>}
            </div>
          )}
          <Sheet><table className="w-full"><tbody className="divide-y divide-slate-100">
            {e.lineItems.map((l, n) => <tr key={n}><Td>{cat(l.categoryId)}{l.description && <span className="block text-xs text-slate-500">{l.description}</span>}</Td><Td right>{fmtCurrency(l.amount)}</Td></tr>)}
            <tr className="font-semibold"><Td>Total</Td><Td right>{fmtCurrency(e.total)}</Td></tr>
            {!['voided', 'rejected'].includes(e.status) && <tr><Td>Still to pay</Td><Td right className="font-semibold">{fmtCurrency(e.balance)}</Td></tr>}
          </tbody></table></Sheet>
          {e.notes && <p className="text-sm text-slate-600 whitespace-pre-line">{e.notes}</p>}
          {e.approval?.log?.length > 0 && <div><p className="text-xs font-medium text-slate-700 mb-1.5">Approval</p><ul className="text-sm text-slate-700 space-y-1.5">{e.approval.log.map((l, n) => <li key={n}>{l.decision === 'approve' ? 'Approved' : 'Not approved'} by {l.byName}, {showDay(l.at)}{l.note && <span className="text-slate-500">: {l.note}</span>}</li>)}</ul></div>}
          {e.payments.length > 0 && <div><p className="text-xs font-medium text-slate-700 mb-1.5">Payments</p><Sheet><table className="w-full"><tbody className="divide-y divide-slate-100">{e.payments.map(p => (
            <tr key={p.id}><Td>{showDay(p.paidAt)}<span className="block text-xs text-slate-500">{p.receiptNumber}</span></Td><Td>{p.reversesPaymentId ? (p.reversalKind === 'refund' ? 'Money back' : 'Reversal') : methodLabel(p.method)}{(p.reason || p.reference) && <span className="block text-xs text-slate-500">{p.reason || p.reference}</span>}</Td><Td right className="font-medium">{fmtCurrency(p.amount)}</Td>
              <Td right>{may.reverse && !p.reversesPaymentId && p.amount > (p.reversedAmount || 0) && <RowBtn onClick={() => setAct({ reverse: p })}>Reverse or refund</RowBtn>}</Td></tr>
          ))}</tbody></table></Sheet></div>}
        </>
      )}
    </Panel>
  );
}
