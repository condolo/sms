/* Accounts → Statements: the panel that says what a line is. One line can be
   confirmed here at once; several are only marked, then confirmed from the list. */
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { finance as financeApi } from '@/api/client.js';
import { InvoiceSearch } from './UnmatchedMpesa.jsx';
import { BudgetWarnings } from '../sections/BudgetSection.jsx';
import { Panel, Field, inputCls, plainBtn, showDay, useSave, useDebounced, badAmount, RowBtn } from './FormParts.jsx';

const near = (day, n) => new Date(Date.parse(day) + n * 864e5).toISOString().slice(0, 10);
const KIND = { fees: 'School fees', income: 'Received from', expense: 'Paid to', payroll: 'Salaries', transferIn: 'Moved from', transferOut: 'Moved to' };

/* Records of this account that could be this line: never ones an uploaded line already stands for. */
function Recorded({ line, account, keys, onChange, fmtCurrency }) {
  const { data } = useQuery({ queryKey: ['finance', 'statement', account.id, 'around', line.date], queryFn: () => financeApi.accounts.statement(account.id, { dateFrom: near(line.date, -60), dateTo: near(line.date, 60) }) });
  const rows = (data?.data?.rows ?? []).filter(r => !r.earlier && !r.fromUpload && !r.undone && (r.amount > 0) === (line.amount > 0) && Math.abs(r.amount) <= line.left)
    .sort((a, b) => (Math.abs(b.amount) === line.left) - (Math.abs(a.amount) === line.left) || Math.abs(Date.parse(a.date) - Date.parse(line.date)) - Math.abs(Date.parse(b.date) - Date.parse(line.date))).slice(0, 30);
  const picked = rows.filter(r => keys.includes(r.key)).reduce((s, r) => s + Math.abs(r.amount), 0);
  if (!data) return null;
  if (!rows.length) return <p className="text-sm text-slate-600">Nothing recorded in {account.name} within 60 days fits this line.</p>;
  return (
    <div className="space-y-1.5"><p className="text-xs text-slate-500">Tick what this line is. Tick several if the bank put them together.</p>
      {rows.map(r => (
        <label key={r.key} className="flex items-start gap-2.5 text-sm border border-slate-200 rounded-lg px-3 py-2 hover:bg-slate-50"><input type="checkbox" className="mt-0.5" checked={keys.includes(r.key)} onChange={e => onChange(e.target.checked ? [...keys, r.key] : keys.filter(k => k !== r.key))} />
          <span className="flex-1">{KIND[r.kind]} {r.text}<span className="block text-xs text-slate-500">{[showDay(r.date), r.number, r.reference].filter(Boolean).join(', ')}</span></span><span className="tabular-nums">{fmtCurrency(Math.abs(r.amount))}</span></label>
      ))}
      {keys.length > 0 && <p className="text-sm text-slate-700">Ticked {fmtCurrency(picked)} of {fmtCurrency(line.left)}</p>}
    </div>
  );
}

function BillSearch({ value, onPick, fmtCurrency }) {
  const [q, search, setQ] = useDebounced(250);
  const { data } = useQuery({ queryKey: ['finance', 'bill-search', search], queryFn: () => financeApi.expenses.bills.list({ status: 'owing', limit: 10, ...(search ? { search } : {}) }), enabled: !value });
  if (value) return <div className="flex items-center justify-between gap-3 bg-emerald-50 border border-emerald-200 rounded-lg px-3 py-2.5 text-sm text-emerald-800"><span>{value.payeeName}, {value.title}<br /><span className="text-xs">{value.expenseNumber}, still to pay {fmtCurrency(value.balance)}</span></span><RowBtn onClick={() => onPick(null)}>Change</RowBtn></div>;
  const rows = data?.data ?? [];
  return (
    <div className="space-y-1.5"><input aria-label="Find the bill" value={q} onChange={e => setQ(e.target.value)} placeholder="Supplier, what for or number" className={inputCls} />
      {rows.map(b => <button type="button" key={b.id} onClick={() => onPick(b)} className="w-full flex justify-between gap-3 text-left text-sm border border-slate-200 rounded-lg px-3 py-2 hover:bg-slate-50"><span>{b.payeeName}<span className="block text-xs text-slate-500">{b.title}, {b.expenseNumber}</span></span><span className="text-amber-700 tabular-nums">{fmtCurrency(b.balance)}</span></button>)}
      {data && !rows.length && <p className="text-xs text-slate-500">No bill waiting to be paid was found.</p>}
    </div>
  );
}

/** The ways these lines can be sorted by this person. */
export function waysFor(lines, may) {
  const allIn = lines.every(l => l.amount > 0), allOut = lines.every(l => l.amount < 0), one = lines.length === 1;
  return [
    one && may.match && ['match', 'Already recorded'],
    one && allIn && may.fee && ['fee', 'School fees'], one && allIn && may.income && ['invoice', 'Payment of an extra invoice'], allIn && may.income && ['other', 'Other income'],
    one && allOut && may.pay && ['bill', 'Payment of a bill'], allOut && may.expense && ['expense', 'New expense'],
    (allIn || allOut) && may.transfer && ['transfer', allIn ? 'Moved from one of our accounts' : 'Moved to one of our accounts'],
  ].filter(Boolean);
}

export default function StatementSort({ lines, statementId, account, may, fmtCurrency, onClose }) {
  const one = lines.length === 1 ? lines[0] : null, ways = waysFor(lines, may), had = one?.plan;
  const [way, setWay] = useState(had?.do && ways.some(([k]) => k === had.do) && !['fee', 'invoice', 'bill'].includes(had.do) ? had.do : one?.near?.length && may.match ? 'match' : '');
  const [keys, setKeys] = useState(had?.do === 'match' ? had.keys : []);
  const [target, setTarget] = useState(null); // the invoice or bill
  const [amount, setAmount] = useState(one ? String(one.left) : '');
  const [f, setF] = useState({ categoryId: had?.categoryId ?? '', who: had?.receivedFrom ?? had?.payeeName ?? '', what: had?.description ?? had?.title ?? '', budgetId: had?.budgetId ?? '', otherAccountId: had?.otherAccountId ?? '' });
  const [asked, setAsked] = useState(false), [anyway, setAnyway] = useState(false);
  const set = (k, v) => setF(p => ({ ...p, [k]: v }));
  const { data: income } = useQuery({ queryKey: ['finance', 'income-settings'], queryFn: () => financeApi.income.settings.get(), enabled: way === 'other' });
  const { data: spending } = useQuery({ queryKey: ['finance', 'expense-settings'], queryFn: () => financeApi.expenses.settings.get(), enabled: way === 'expense' });
  const { data: budgets } = useQuery({ queryKey: ['finance', 'budget-choices'], queryFn: () => financeApi.expenses.budgetChoices(), enabled: way === 'expense' });
  const { data: opts } = useQuery({ queryKey: ['finance', 'account-options'], queryFn: () => financeApi.accounts.options(), enabled: way === 'transfer' });
  const cats = ((way === 'other' ? income : spending)?.data?.categories ?? []).filter(c => c.active !== false);
  const { data: warned } = useQuery({
    queryKey: ['finance', 'budget-check', one?.id, f.categoryId, f.budgetId, amount], enabled: way === 'expense' && !!one && !!f.categoryId && !badAmount(amount), retry: false,
    queryFn: () => financeApi.expenses.budgetCheck({ date: one.date, budgetId: f.budgetId || null, exceptId: null, lineItems: [{ categoryId: f.categoryId, amount: Number(amount) }] }),
  });

  const sum = one && way !== 'match' ? { amount: Number(amount) } : {};
  const plan = {
    match: () => ({ do: 'match', keys }),
    fee: () => ({ do: 'fee', invoiceId: target?.id, seenBalance: target?.balance, text: target && `School fees: ${target.studentName ?? ''}, ${target.invoiceNumber}`, ...sum }),
    invoice: () => ({ do: 'invoice', invoiceId: target?.id, seenBalance: target?.balance, text: target && `Invoice: ${target.customerName ?? ''}, ${target.invoiceNumber}`, ...sum }),
    other: () => ({ do: 'other', categoryId: f.categoryId, receivedFrom: f.who.trim(), description: f.what.trim(), ...sum }),
    bill: () => ({ do: 'bill', expenseId: target?.id, seenBalance: target?.balance, text: target && `Pay ${target.expenseNumber}, ${target.payeeName}`, ...sum }),
    expense: () => ({ do: 'expense', categoryId: f.categoryId, payeeName: f.who.trim(), title: f.what.trim(), budgetId: f.budgetId || null, ...sum }),
    transfer: () => ({ do: 'transfer', otherAccountId: f.otherAccountId, ...sum }),
  }[way]?.();
  const ready = plan && (way === 'match' ? keys.length > 0 : (!one || (!badAmount(amount) && Number(amount) <= one.left)) && (['fee', 'invoice', 'bill'].includes(way) ? target && Number(amount) <= target.balance : way === 'transfer' ? f.otherAccountId : f.categoryId && (f.who.trim() || lines.every(l => l.text))));
  const mark = useSave(() => financeApi.statements.plan(statementId, { lines: lines.map(l => ({ id: l.id, v: l.v })), plan }), { said: one ? 'Saved, not added yet' : `${lines.length} lines marked`, done: onClose });
  const add = useSave(() => financeApi.statements.confirm(one.id, { v: one.v, plan, anyway }).catch(err => { if (err.code === 'MAYBE_RECORDED') setAsked(true); throw err; }), { said: 'Confirmed', done: onClose });
  const choose = k => { setWay(k); setTarget(null); setAsked(false); setAnyway(false); setAmount(one ? String(one.left) : ''); };
  const take = t => { setTarget(t); if (t) setAmount(String(Math.min(one.left, t.balance))); };
  return (
    <Panel wide title={one ? 'What is this line?' : `What are these ${lines.length} lines?`} onClose={onClose} saving={add.saving || mark.saving} problem={add.problem || mark.problem} saveDisabled={!ready || (asked && !anyway)} saveLabel={one ? 'Confirm' : `Mark ${lines.length} lines`} onSubmit={() => (one ? add.save() : mark.save())}>
      {one ? (
        <div className="text-sm bg-slate-50 border border-slate-200 rounded-lg px-3 py-2.5"><div className="flex justify-between gap-3"><span className="font-medium text-slate-800">{one.text || 'No details'}</span><b className="tabular-nums whitespace-nowrap">{fmtCurrency(Math.abs(one.amount))} {one.amount > 0 ? 'in' : 'out'}</b></div>
          <p className="text-xs text-slate-500 mt-0.5">{[showDay(one.date), one.reference].filter(Boolean).join(', ')}</p>{one.left !== Math.abs(one.amount) && <p className="text-xs text-slate-700 mt-1">{fmtCurrency(one.left)} still to sort</p>}</div>
      ) : <p className="text-sm text-slate-600">This marks the lines you ticked. They are added when you confirm them from the list.</p>}
      {one?.warn && <p className="text-sm text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2.5">{one.warn}</p>}
      <Field label="It is"><select value={way} onChange={e => choose(e.target.value)} className={inputCls}><option value="">Choose</option>{ways.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></Field>
      {!ways.length && <p className="text-sm text-slate-600">{lines.length > 1 ? 'Tick only money in, or only money out.' : 'Your role may not record this kind of line.'}</p>}

      {way === 'match' && <Recorded line={one} account={account} keys={keys} onChange={setKeys} fmtCurrency={fmtCurrency} />}
      {(way === 'fee' || way === 'invoice') && <InvoiceSearch key={way} kind={way === 'fee' ? 'fees' : 'invoice'} value={target} onPick={take} fmtCurrency={fmtCurrency} />}
      {way === 'bill' && <BillSearch value={target} onPick={take} fmtCurrency={fmtCurrency} />}
      {(way === 'other' || way === 'expense') && (
        <>
          <Field label="Category"><select value={f.categoryId} onChange={e => set('categoryId', e.target.value)} className={inputCls}><option value="">Choose</option>{cats.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}</select></Field>
          <Field label={way === 'other' ? 'Received from' : 'Paid to'} hint={lines.every(l => l.text) ? "Left empty, the statement's own details are used." : undefined}><input value={f.who} maxLength={150} onChange={e => set('who', e.target.value)} className={inputCls} /></Field>
          <Field label="What for (optional)"><input value={f.what} maxLength={200} onChange={e => set('what', e.target.value)} className={inputCls} /></Field>
        </>
      )}
      {way === 'expense' && budgets?.data?.length > 0 && <Field label="Activity, department or project (optional)" hint="Its budget then counts this expense."><select value={f.budgetId} onChange={e => set('budgetId', e.target.value)} className={inputCls}><option value="">None</option>{budgets.data.map(b => <option key={b.id} value={b.id}>{b.name}</option>)}</select></Field>}
      {way === 'expense' && <><BudgetWarnings list={warned?.data} categories={cats} fmtCurrency={fmtCurrency} /><p className="text-xs text-slate-500">If the school's rules ask for approval, it is sent for that first and the line waits here.</p></>}
      {way === 'transfer' && <Field label="The other account"><select value={f.otherAccountId} onChange={e => set('otherAccountId', e.target.value)} className={inputCls}><option value="">Choose</option>{(opts?.data ?? []).filter(a => a.id !== account.id).map(a => <option key={a.id} value={a.id}>{a.name}</option>)}</select></Field>}
      {one && way && way !== 'match' && <Field label="Amount" hint={way === 'fee' ? 'Paid for two children? Confirm part here, then sort the rest.' : undefined}><input type="number" min="0.01" step="0.01" max={one.left} value={amount} onChange={e => setAmount(e.target.value)} className={inputCls} /></Field>}
      {way === 'fee' && <p className="text-xs text-slate-500">The family gets the usual payment message.</p>}
      {asked && <label className="flex items-start gap-2 text-sm text-slate-800"><input type="checkbox" className="mt-0.5" checked={anyway} onChange={e => setAnyway(e.target.checked)} />I checked. This is different money, so add it.</label>}
      {one && <button type="button" disabled={!ready || mark.saving || add.saving} onClick={() => mark.save()} className={plainBtn}>Save for later without adding it</button>}
    </Panel>
  );
}
