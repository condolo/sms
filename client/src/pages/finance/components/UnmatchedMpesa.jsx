/* ============================================================
   UnmatchedMpesa — M-Pesa money the school received that is on no invoice,
   usually because the wrong invoice number was typed.
   ============================================================ */
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { CheckCircle2, Search } from 'lucide-react';
import { finance as financeApi } from '@/api/client.js';
import { RowSkeleton, EmptyOrError } from './FinancePrimitives.jsx';
import { Panel, Field, Problem, inputCls, Sheet, Th, Td, RowBtn, showDay, useSave, useDebounced, badAmount } from './FormParts.jsx';

const KINDS = [['fees', 'School fees'], ['invoice', 'Extra invoice'], ['other', 'Other income']];

export function InvoiceSearch({ kind, value, onPick, fmtCurrency }) {
  const [q, search, setQ] = useDebounced(250);
  const { data } = useQuery({
    queryKey: ['finance', 'match-search', kind, search], enabled: search.length > 1,
    queryFn: () => (kind === 'fees' ? financeApi.invoices.list({ search, limit: 10, status: 'unpaid,partial' }) : financeApi.income.invoices.list({ search, limit: 10, status: 'owing' })),
  });
  if (value) return <div className="flex items-center justify-between gap-3 bg-emerald-50 border border-emerald-200 rounded-lg px-3 py-2.5 text-sm text-emerald-800"><span>{value.invoiceNumber} · {value.studentName ?? value.customerName}<br /><span className="text-xs">Owes {fmtCurrency(value.balance)}</span></span><RowBtn onClick={() => onPick(null)}>Change</RowBtn></div>;
  const rows = data?.data ?? [];
  return (
    <div className="space-y-1.5">
      <div className="relative"><Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" /><input autoFocus aria-label="Find the invoice" value={q} onChange={e => setQ(e.target.value)} placeholder={kind === 'fees' ? 'Learner or invoice number' : 'Customer or invoice number'} className={`${inputCls} pl-9`} /></div>
      {rows.map(i => <button type="button" key={i.id} onClick={() => onPick(i)} className="w-full flex justify-between gap-3 text-left text-sm border border-slate-200 rounded-lg px-3 py-2 hover:bg-slate-50"><span>{i.invoiceNumber} · {i.studentName ?? i.customerName}</span><span className="text-amber-700 tabular-nums">{fmtCurrency(i.balance)}</span></button>)}
      {search.length > 1 && data && !rows.length && <p className="text-xs text-slate-500">No unpaid invoice found.</p>}
    </div>
  );
}

function MatchPanel({ txn, canFees, canIncome, fmtCurrency, onClose }) {
  const kinds = KINDS.filter(([k]) => (k === 'fees' ? canFees : canIncome));
  const [kind, setKind] = useState(kinds[0][0]);
  const [invoice, setInvoice] = useState(null);
  const [amount, setAmount] = useState(String(txn.left));
  const [other, setOther] = useState({ categoryId: '', receivedFrom: '', description: '' });
  const { data: settings } = useQuery({ queryKey: ['finance', 'income-settings'], queryFn: () => financeApi.income.settings.get(), enabled: canIncome });
  const { save, saving, problem } = useSave(
    body => (kind === 'fees' ? financeApi.unmatched.match(txn.id, body) : financeApi.unmatched.matchIncome(txn.id, body)),
    { said: 'M-Pesa payment matched', done: onClose });
  const pick = i => { setInvoice(i); if (i) setAmount(String(Math.min(txn.left, i.balance))); };
  const ready = !badAmount(amount) && Number(amount) <= txn.left && (kind === 'other' ? other.categoryId && other.receivedFrom.trim() : invoice);
  return (
    <Panel title="Match M-Pesa payment" onClose={onClose} saving={saving} problem={problem} saveDisabled={!ready} saveLabel="Match"
      onSubmit={() => save({ amount: Number(amount), ...(kind === 'other' ? other : { invoiceId: invoice.id, seenBalance: invoice.balance }) })}>
      <div className="text-sm text-slate-600 bg-slate-50 border border-slate-200 rounded-lg px-3 py-2.5">{txn.mpesaReceiptNumber} · {showDay(txn.receivedAt)} · {txn.phone}<br />Typed as: <b className="text-slate-800">{txn.accountRef || 'nothing'}</b><br />{fmtCurrency(txn.left)} still to match{txn.left !== txn.amount && ` of ${fmtCurrency(txn.amount)}`}</div>
      {kinds.length > 1 && <Field label="What was it for?"><select value={kind} onChange={e => { setKind(e.target.value); setInvoice(null); setAmount(String(txn.left)); }} className={inputCls}>{kinds.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></Field>}
      {kind !== 'other' ? <InvoiceSearch key={kind} kind={kind} value={invoice} onPick={pick} fmtCurrency={fmtCurrency} /> : (
        <>
          <Field label="Category"><select value={other.categoryId} onChange={e => setOther({ ...other, categoryId: e.target.value })} className={inputCls}><option value="">Choose</option>{(settings?.data?.categories ?? []).filter(c => c.active !== false).map(c => <option key={c.id} value={c.id}>{c.name}</option>)}</select></Field>
          <Field label="Received from"><input value={other.receivedFrom} maxLength={150} onChange={e => setOther({ ...other, receivedFrom: e.target.value })} className={inputCls} /></Field>
          <Field label="What it was for (optional)"><input value={other.description} maxLength={300} onChange={e => setOther({ ...other, description: e.target.value })} className={inputCls} /></Field>
        </>
      )}
      <Field label="Amount to match here" hint="Paid for two children? Match part here, then match the rest to the other invoice."><input type="number" min="0.01" step="0.01" max={txn.left} value={amount} onChange={e => setAmount(e.target.value)} className={inputCls} /></Field>
    </Panel>
  );
}

function SetAsidePanel({ txn, onClose }) {
  const [reason, setReason] = useState('');
  const { save, saving, problem } = useSave(() => financeApi.unmatched.setAside(txn.id, reason.trim()), { said: 'Set aside', done: onClose });
  return (
    <Panel title="Set aside" onClose={onClose} onSubmit={() => save()} saving={saving} problem={problem} saveDisabled={reason.trim().length < 3} saveLabel="Set aside">
      <p className="text-sm text-slate-600">For money that will not be matched, such as a payment sent to the school by mistake. It leaves this list and is not counted as income. You can bring it back.</p>
      <Field label="Reason"><textarea rows={2} maxLength={300} value={reason} onChange={e => setReason(e.target.value)} className={inputCls} /></Field>
    </Panel>
  );
}

export default function UnmatchedMpesa({ fmtCurrency, canFees, canIncome }) {
  const [aside, setAside] = useState(false);
  const [open, setOpen] = useState(null); // { txn, what }
  const { data, isLoading, isError, error, refetch } = useQuery({ queryKey: ['finance', 'unmatched', aside], queryFn: () => financeApi.unmatched.list(aside ? { setAside: 1 } : {}) });
  const back = useSave(id => financeApi.unmatched.bringBack(id), { said: 'Back on the list' });
  const rows = data?.data?.rows ?? [];
  const close = () => setOpen(null);
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-slate-600 max-w-2xl">{aside ? 'M-Pesa payments set aside, with the reason.' : 'M-Pesa money the school received that is not on an invoice yet, usually because the wrong invoice number was typed.'}</p>
        <RowBtn onClick={() => setAside(v => !v)}>{aside ? 'Show unmatched' : 'Show set aside'}</RowBtn>
      </div>
      <Problem>{back.problem}</Problem>
      <Sheet>
        {isLoading ? <RowSkeleton count={3} /> : isError ? <EmptyOrError msg={error?.message} onRetry={refetch} /> : !rows.length ? <EmptyOrError icon={<CheckCircle2 size={24} className="text-emerald-500" />} msg={aside ? 'Nothing set aside' : 'Every M-Pesa payment is matched'} /> : (
          <table className="w-full"><thead className="bg-slate-50 border-b border-slate-100"><tr><Th>Received</Th><Th>M-Pesa code</Th><Th>Typed as</Th><Th hide="hidden md:table-cell">Phone</Th><Th right>{aside ? 'Amount' : 'To match'}</Th><Th /></tr></thead>
            <tbody className="divide-y divide-slate-50">{rows.map(t => (
              <tr key={t.id}><Td>{showDay(t.receivedAt)}</Td><Td className="font-mono text-xs">{t.mpesaReceiptNumber}</Td><Td>{t.accountRef || '—'}{aside && <span className="block text-xs text-slate-500">{t.setAsideReason}</span>}</Td><Td hide="hidden md:table-cell">{t.phone}</Td><Td right className="font-semibold">{fmtCurrency(t.left)}</Td>
                <Td right>{(canFees || canIncome) && <span className="inline-flex gap-3">{aside ? canFees && <RowBtn onClick={() => back.save(t.id)}>Bring back</RowBtn> : <><RowBtn onClick={() => setOpen({ txn: t, what: 'match' })}>Match</RowBtn>{canFees && <RowBtn onClick={() => setOpen({ txn: t, what: 'aside' })}>Set aside</RowBtn>}</>}</span>}</Td></tr>
            ))}</tbody></table>
        )}
      </Sheet>
      {data?.data?.more && <p className="text-xs text-slate-500">Only the newest 5,000 M-Pesa payments were checked.</p>}
      {open?.what === 'match' && <MatchPanel txn={open.txn} canFees={canFees} canIncome={canIncome} fmtCurrency={fmtCurrency} onClose={close} />}
      {open?.what === 'aside' && <SetAsidePanel txn={open.txn} onClose={close} />}
    </div>
  );
}
