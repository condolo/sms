/* ============================================================
   Finance → Part-time
   One draft invoice per part-time learner for the days chosen: their own
   rate × a quantity the bursar can change. Preview writes nothing. The
   server takes the rate from its own records, never from this screen.

   Attended (v5.341.0): a learner with part-time sessions in the period is
   counted from the session marks, otherwise from the register. Sessions held
   for review (not marked, or Excused not yet confirmed) are listed under the
   learner; Finance confirms Excused here, and the teacher marks the rest. A
   learner billed per hour, day or week can't be billed while any are held.
   ============================================================ */
import { Fragment, useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Loader2 } from 'lucide-react';
import { finance as financeApi } from '@/api/client.js';
import { BASIS_LABEL, MODE_LABEL } from '@/utils/learnerType.js';

const field = 'text-sm px-3 py-2 border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-slate-900/10';
const why = e => e?.extra?.error?.issues?.[0]?.message ?? e?.message ?? 'Something went wrong';

export default function PartTimeBillingTab({ fmtCurrency, canCreate }) {
  const qc = useQueryClient();
  const [from, setFrom] = useState('');
  const [to, setTo]     = useState('');
  const [dueDate, setDueDate] = useState('');
  const [basis, setBasis]     = useState('planned');   // which count fills the quantity
  const [rows, setRows]       = useState(null);
  const [qty, setQty]         = useState({});
  const [picked, setPicked]   = useState({});
  const [result, setResult]   = useState(null);
  const [error, setError]     = useState('');
  const [open, setOpen]       = useState({});       // learners whose review list is shown
  const [toConfirm, setToConfirm] = useState({});   // markId → ticked

  const billable = r => !!r.rate && !r.alreadyBilled && !r.held;
  function fill(list, source) {
    setQty(Object.fromEntries(list.map(r => [r.studentId, r.suggested[source] == null ? '' : String(r.suggested[source])])));
    setPicked(Object.fromEntries(list.map(r => [r.studentId, billable(r) && r.suggested[source] > 0])));
  }
  function clear() { setRows(null); setResult(null); setError(''); setOpen({}); setToConfirm({}); }

  const preview = useMutation({
    mutationFn: () => financeApi.partTimeBilling.preview({ from, to }),
    onSuccess: r => { const list = r?.data?.rows ?? []; setRows(list); fill(list, basis); setResult(null); setError(''); },
    onError:   e => { setRows(null); setError(why(e)); },
  });
  const chosen = (rows ?? []).filter(r => billable(r) && picked[r.studentId]);
  const bad    = chosen.filter(r => !(Number(qty[r.studentId]) > 0));
  const amount = r => Number(qty[r.studentId] || 0) * (r.rate?.amount ?? 0);
  const total  = chosen.reduce((s, r) => s + amount(r), 0);

  const confirm = useMutation({
    mutationFn: ids => financeApi.partTimeBilling.confirmExcused(ids),
    onSuccess: () => { setToConfirm({}); preview.mutate(); },
    onError:   e => setError(why(e)),
  });
  const ticked = r => (r.attended?.review || []).filter(x => x.markId && toConfirm[x.markId]).map(x => x.markId);

  const generate = useMutation({
    mutationFn: () => financeApi.partTimeBilling.generate({ from, to, ...(dueDate ? { dueDate } : {}), items: chosen.map(r => ({ studentId: r.studentId, quantity: Number(qty[r.studentId]) })) }),
    onSuccess: r => { setResult(r?.data ?? null); setRows(null); setError(''); qc.invalidateQueries({ queryKey: ['finance'] }); },
    onError:   e => setError(why(e)),
  });

  const counts = c => (c ? `${c.hours} h · ${c.days} day${c.days === 1 ? '' : 's'}` : 'Days not set');
  const fmtDay = d => new Date(`${d}T00:00:00Z`).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
  const reviewText = x => x.reason === 'excused' ? 'Excused — not billed once you confirm it'
    : x.upcoming ? 'Not taken place yet' : `Not marked — ${x.teacherName || 'the teacher'} marks it on their timetable`;

  return (
    <div className="space-y-4">
      <section className="bg-white rounded-xl border border-slate-200 p-4 space-y-3">
        <h3 className="text-sm font-semibold text-slate-800">Bill part-time learners</h3>
        <p className="text-xs text-slate-500">
          Each learner is billed at their own rate, set on their profile. Invoices are created as drafts: check and issue them in Invoices before families see them.
          Automatic discounts are not applied.
        </p>
        <div className="flex flex-wrap items-end gap-3">
          <label className="text-xs font-medium text-slate-600 space-y-1"><span className="block">First day</span>
            <input type="date" value={from} onChange={e => { setFrom(e.target.value); clear(); }} className={field} /></label>
          <label className="text-xs font-medium text-slate-600 space-y-1"><span className="block">Last day</span>
            <input type="date" value={to} onChange={e => { setTo(e.target.value); clear(); }} className={field} /></label>
          <label className="text-xs font-medium text-slate-600 space-y-1"><span className="block">Due date (optional)</span>
            <input type="date" value={dueDate} onChange={e => setDueDate(e.target.value)} className={field} /></label>
          <button onClick={() => preview.mutate()} disabled={!from || !to || preview.isPending}
            className="flex items-center gap-1.5 bg-white border border-slate-200 hover:bg-slate-50 disabled:opacity-50 text-slate-700 text-xs font-medium px-3 py-2.5 rounded-lg">
            {preview.isPending && <Loader2 size={12} className="animate-spin" />} Show learners
          </button>
        </div>
        {error && <p className="text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2">{error}</p>}
      </section>

      {result && (
        <div className="bg-emerald-50 border border-emerald-200 rounded-xl px-4 py-3 text-sm text-emerald-800 space-y-1">
          <p>{result.created} draft invoice{result.created === 1 ? '' : 's'} created. Issue them in Invoices.</p>
          {result.skipped?.map(s => <p key={s.studentId} className="text-xs text-amber-800">{s.studentName}: {s.reason}</p>)}
        </div>
      )}

      {rows && (rows.length === 0 ? (
        <p className="bg-white rounded-xl border border-slate-200 p-8 text-center text-sm text-slate-500">
          No active part-time learners. Set a learner to Part-time on their profile first.
        </p>
      ) : (
        <section className="bg-white rounded-xl border border-slate-200 p-4 space-y-3">
          <div className="flex flex-wrap items-center gap-2 text-xs text-slate-600">
            <span className="font-medium">Fill quantities from:</span>
            {[['planned', 'Planned days and hours'], ['attended', 'What they attended']].map(([id, text]) => (
              <button key={id} type="button" aria-pressed={basis === id} onClick={() => { setBasis(id); fill(rows, id); }}
                className={`rounded-full px-3 py-1.5 font-semibold border ${basis === id ? 'border-violet-500 bg-violet-50 text-violet-700' : 'border-slate-200 text-slate-500 hover:bg-slate-50'}`}>{text}</button>
            ))}
          </div>
          <p className="text-xs text-slate-500">
            {basis === 'planned'
              ? 'Planned counts every one of the learner\'s days in the period, holidays and closures included. Lower the quantity where the centre was closed.'
              : 'From their part-time sessions when they had any: Present and Late are billed, Absent and confirmed Excused are not. Otherwise from days marked Present or Late in the register; a day outside their plan has its hours left blank for you to enter.'}
            {' '}Monthly and termly rates are blank unless the period is whole calendar months.
          </p>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead><tr className="text-left text-xs text-slate-500">
                <th className="py-2 w-8" />
                <th className="py-2 pr-3 font-semibold">Learner</th>
                <th className="py-2 pr-3 font-semibold">Planned</th>
                <th className="py-2 pr-3 font-semibold">Attended</th>
                <th className="py-2 pr-3 font-semibold">Rate</th>
                <th className="py-2 pr-3 font-semibold">Quantity</th>
                <th className="py-2 font-semibold text-right">Amount</th>
              </tr></thead>
              <tbody className="divide-y divide-slate-100">
                {rows.map(r => {
                  const review = r.attended?.review || [];
                  return (
                  <Fragment key={r.studentId}>
                  <tr className={billable(r) ? '' : 'text-slate-400'}>
                    <td className="py-2"><input type="checkbox" aria-label={`Bill ${r.studentName}`} disabled={!billable(r)} checked={!!picked[r.studentId]}
                      onChange={e => setPicked(p => ({ ...p, [r.studentId]: e.target.checked }))} /></td>
                    <td className="py-2 pr-3">
                      <Link to={`/students/${r.studentId}`} className="font-medium text-slate-800 hover:underline">{r.studentName}</Link>
                      <span className="block text-xs text-slate-500">{[r.className, r.learningMode && MODE_LABEL[r.learningMode]].filter(Boolean).join(' · ')}</span>
                    </td>
                    <td className="py-2 pr-3 text-xs">{counts(r.planned)}</td>
                    <td className="py-2 pr-3 text-xs">{counts(r.attended)}
                      <span className="block text-slate-400">{r.attended.source === 'sessions'
                        ? `${r.attended.sessions} session${r.attended.sessions === 1 ? '' : 's'} billed${r.attended.notBilled.absent + r.attended.notBilled.excused ? ` · ${r.attended.notBilled.absent} absent, ${r.attended.notBilled.excused} excused` : ''}`
                        : 'From the register'}</span>
                      {r.attended.daysWithoutHours > 0 && <span className="block text-amber-700">{r.attended.daysWithoutHours} outside their plan</span>}
                      {review.length > 0 && (
                        <button type="button" aria-expanded={!!open[r.studentId]} onClick={() => setOpen(o => ({ ...o, [r.studentId]: !o[r.studentId] }))}
                          className="block mt-0.5 font-semibold text-amber-700 hover:underline">
                          {review.length} to review {open[r.studentId] ? '▴' : '▾'}
                        </button>
                      )}</td>
                    {r.alreadyBilled || !r.rate || r.held ? (
                      <td colSpan={3} className="py-2 text-xs text-amber-700">
                        {r.alreadyBilled ? `Already billed ${r.alreadyBilled.from} to ${r.alreadyBilled.to} (${r.alreadyBilled.invoiceNumber})`
                          : !r.rate ? 'No rate set on their profile'
                          : `Can't bill yet: ${review.length} session${review.length === 1 ? '' : 's'} to review`}
                      </td>
                    ) : (
                      <>
                        <td className="py-2 pr-3 text-xs whitespace-nowrap">{fmtCurrency(r.rate.amount)} {BASIS_LABEL[r.rate.basis]}</td>
                        <td className="py-2 pr-3"><input type="number" min="0" step="any" aria-label={`Quantity for ${r.studentName}`} value={qty[r.studentId] ?? ''}
                          onChange={e => { const v = e.target.value; setQty(q => ({ ...q, [r.studentId]: v })); setPicked(p => ({ ...p, [r.studentId]: Number(v) > 0 })); }}
                          className={`${field} w-24 py-1`} /></td>
                        <td className="py-2 text-right whitespace-nowrap">{fmtCurrency(amount(r))}</td>
                      </>
                    )}
                  </tr>
                  {open[r.studentId] && review.length > 0 && (
                    <tr className="bg-amber-50/60">
                      <td />
                      <td colSpan={6} className="py-2 pr-3">
                        <ul className="space-y-1 text-xs text-slate-700">
                          {review.map(x => (
                            <li key={`${x.sessionId}|${x.date}`} className="flex flex-wrap items-center gap-2">
                              {x.markId && canCreate
                                ? <input type="checkbox" aria-label={`Confirm Excused on ${x.date}`} checked={!!toConfirm[x.markId]}
                                    onChange={e => setToConfirm(t => ({ ...t, [x.markId]: e.target.checked }))} />
                                : <span className="w-[13px]" />}
                              <span className="font-medium whitespace-nowrap">{fmtDay(x.date)}{x.startTime ? ` ${x.startTime}–${x.endTime}` : ''}</span>
                              <span>{x.subjectName || 'Session'}</span>
                              <span className={x.reason === 'excused' ? 'text-violet-700' : 'text-amber-700'}>{reviewText(x)}</span>
                            </li>
                          ))}
                        </ul>
                        {canCreate && review.some(x => x.markId) && (
                          <button type="button" onClick={() => confirm.mutate(ticked(r))} disabled={!ticked(r).length || confirm.isPending}
                            className="mt-2 flex items-center gap-1.5 bg-violet-600 hover:bg-violet-700 disabled:opacity-50 text-white text-xs font-medium px-3 py-1.5 rounded-lg">
                            {confirm.isPending && <Loader2 size={12} className="animate-spin" />} Confirm Excused ({ticked(r).length})
                          </button>
                        )}
                      </td>
                    </tr>
                  )}
                  </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
          {canCreate && (
            <div className="flex flex-wrap items-center justify-end gap-3 pt-2 border-t border-slate-100">
              {bad.length > 0 && <span className="text-xs text-red-600">Enter a quantity for {bad.map(r => r.studentName).join(', ')}, or untick them.</span>}
              <span className="text-sm text-slate-700">{chosen.length} learner{chosen.length === 1 ? '' : 's'} · <strong>{fmtCurrency(total)}</strong></span>
              <button onClick={() => generate.mutate()} disabled={!chosen.length || !!bad.length || generate.isPending}
                className="flex items-center gap-1.5 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white text-xs font-medium px-3 py-2 rounded-lg">
                {generate.isPending && <Loader2 size={12} className="animate-spin" />} Create draft invoices
              </button>
            </div>
          )}
        </section>
      ))}
    </div>
  );
}
