/* Accounts → Bank matching: one account line by line. Tick each line that is on the
   bank or M-Pesa statement; what is left unticked explains any difference. */
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { CheckCircle2, Landmark } from 'lucide-react';
import { finance as financeApi } from '@/api/client.js';
import { RowSkeleton, EmptyOrError } from './FinancePrimitives.jsx';
import { ReportActions } from './ReportSheet.jsx';
import { Field, inputCls, plainBtn, Problem, Sheet, Th, Td, localDay, showDay, useSave } from './FormParts.jsx';

const showMonth = p => new Date(`${p}-15T12:00:00`).toLocaleDateString('en-GB', { month: 'long', year: 'numeric' });
const WHAT = {
  fees: r => `School fees, ${r.text}`, income: r => `Received from ${r.text}`, expense: r => r.text,
  payroll: r => `Salaries, ${showMonth(r.text)} (${r.staff})`, transferIn: r => `Moved from ${r.text}`, transferOut: r => `Moved to ${r.text}`,
};

export default function AccountStatement({ accounts, may, fmtCurrency }) {
  const [id, setId] = useState(''), [says, setSays] = useState(''), [only, setOnly] = useState(false);
  const [dates, setDates] = useState({ dateFrom: `${localDay().slice(0, 7)}-01`, dateTo: localDay() });
  const account = id || accounts[0]?.id;
  const { data, isLoading, isError, error, refetch } = useQuery({ queryKey: ['finance', 'statement', account, dates], queryFn: () => financeApi.accounts.statement(account, dates), enabled: !!account && !!dates.dateTo, placeholderData: p => p });
  const { save, saving, problem } = useSave(b => financeApi.accounts.tick(account, b));
  if (!accounts.length) return <EmptyOrError icon={<Landmark size={26} className="opacity-40" />} msg="Add an account under Balances first" />;
  const s = data?.data, tick = (rows, on) => save({ on, lines: rows.map(r => ({ key: r.key, amount: r.amount })) });
  const shown = s?.rows.filter(r => !only || !r.ticked) ?? [];
  const open = shown.filter(r => !r.ticked);
  const gap = s && says !== '' ? Math.round((Number(says) - s.statementShouldSay) * 100) / 100 : null;
  const doc = s && {
    title: `Account: ${s.account.name}`, period: `${showDay(s.dateFrom)} to ${showDay(s.dateTo)}`,
    tables: [{ head: ['What', 'Date', 'Number', 'Reference', 'In', 'Out', 'Balance', 'On statement'], rows: [
      { bold: true, cells: ['At the start', showDay(s.dateFrom), '', '', '', '', s.opening, ''] },
      ...s.rows.filter(r => !r.earlier).map(r => [WHAT[r.kind](r), showDay(r.date), r.number, r.reference, r.amount > 0 ? r.amount : '', r.amount < 0 ? -r.amount : '', r.balance, r.ticked ? 'Yes' : 'No']),
      { bold: true, cells: ['At the end', showDay(s.dateTo), '', '', '', '', s.closing, ''] },
    ] }],
  };
  const change = patch => { setDates(d => ({ ...d, ...patch })); setSays(''); };
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-3">
        <Field label="Account"><select value={account} onChange={e => { setId(e.target.value); setSays(''); }} className={`${inputCls} !w-auto`}>{accounts.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}</select></Field>
        <Field label="From"><input type="date" max={dates.dateTo} value={dates.dateFrom} onChange={e => change({ dateFrom: e.target.value })} className={`${inputCls} !w-auto`} /></Field>
        <Field label="To"><input type="date" min={dates.dateFrom} max={localDay()} value={dates.dateTo} onChange={e => change({ dateTo: e.target.value })} className={`${inputCls} !w-auto`} /></Field>
        <ReportActions doc={doc} fmtCurrency={fmtCurrency} />
      </div>
      <p className="text-sm text-slate-600">Tick each line you can see on the bank or M-Pesa statement. Ticking changes no amount.</p>
      <Problem>{problem}</Problem>
      {isError ? <EmptyOrError msg={error?.message} onRetry={refetch} /> : isLoading || !s ? <RowSkeleton count={6} /> : (
        <>
          <div className="bg-white rounded-xl border border-slate-200 p-5 grid sm:grid-cols-3 gap-5 items-start">
            <div><p className="text-xs text-slate-500">Balance in Msingi on {showDay(s.dateTo)}</p><p className="text-xl font-semibold tabular-nums mt-1">{fmtCurrency(s.closing)}</p></div>
            <div><p className="text-xs text-slate-500">Balance from ticked lines only</p><p className="text-xl font-semibold tabular-nums mt-1">{fmtCurrency(s.statementShouldSay)}</p><p className="text-xs text-slate-500 mt-1">{s.notTicked} not ticked</p></div>
            <Field label="Balance on the statement that day"><input type="number" step="0.01" value={says} onChange={e => setSays(e.target.value)} className={inputCls} placeholder="Type it to compare" />
              {gap !== null && <span className={`block text-sm mt-2 ${gap === 0 ? 'text-emerald-700' : 'text-red-700'}`}>{gap === 0 ? <><CheckCircle2 size={14} className="inline mr-1" />It agrees with the ticked lines</> : `${fmtCurrency(Math.abs(gap))} ${gap > 0 ? 'more' : 'less'} on the statement than the ticked lines`}</span>}
            </Field>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <label className="flex items-center gap-2 text-sm text-slate-600"><input type="checkbox" checked={only} onChange={e => setOnly(e.target.checked)} />Only lines not ticked</label>
            {may.update && open.length > 1 && open.length <= 500 && <button type="button" disabled={saving} onClick={() => tick(open, true)} className={`${plainBtn} ml-auto`}>Tick all {open.length} shown</button>}
          </div>
          <Sheet>
            {!shown.length ? <EmptyOrError icon={<CheckCircle2 size={26} className="opacity-40" />} msg={only ? 'Every line is ticked' : 'Nothing moved in this period'} /> : (
              <table className="w-full"><thead className="bg-slate-50 border-b border-slate-100"><tr><Th>On statement</Th><Th>Date</Th><Th>What</Th><Th right>In</Th><Th right>Out</Th><Th right hide="hidden sm:table-cell">Balance</Th></tr></thead>
                <tbody className="divide-y divide-slate-50">{shown.map(r => { const what = WHAT[r.kind](r); return (
                  <tr key={r.key} className={r.ticked ? 'bg-emerald-50/40' : ''}>
                    <Td><input type="checkbox" aria-label={`${what}, ${showDay(r.date)}`} checked={r.ticked} disabled={!may.update || saving || r.fromUpload} title={r.fromUpload ? 'Ticked from an uploaded statement' : undefined} onChange={e => tick([r], e.target.checked)} className="w-4 h-4" /></Td>
                    <Td className="whitespace-nowrap">{showDay(r.date)}{r.earlier && <span className="block text-xs text-amber-700">Before this period</span>}</Td>
                    <Td>{what}<span className="block text-xs text-slate-500">{[r.number, r.reference].filter(Boolean).join(', ')}</span></Td>
                    <Td right>{r.amount > 0 && fmtCurrency(r.amount)}</Td><Td right>{r.amount < 0 && fmtCurrency(-r.amount)}</Td><Td right hide="hidden sm:table-cell">{fmtCurrency(r.balance)}</Td>
                  </tr>); })}</tbody></table>
            )}
          </Sheet>
        </>
      )}
    </div>
  );
}
