/* ============================================================
   Records by role (v5.359.0): what the school's own records already show for one term.
   Read only. Nothing found is "Nothing recorded", never zero and never late.
   ============================================================ */
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { staffGrowth as api } from '@/api/client.js';
import { useToast } from '@/hooks/useToast.jsx';
import { Problem, inputCls, showDay } from '@/pages/finance/components/FormParts.jsx';
import { AddBtn, Card, Empty } from './parts.jsx';

/** `load(period)` answers with the records. They are fetched only when asked for, because each opening is logged. */
export function RecordsCard({ id, as, load }) {
  const mine = as === 'employee';
  const [open, setOpen] = useState(mine), [period, setPeriod] = useState('');
  const { data, isLoading, isError, error } = useQuery({ queryKey: ['staff-growth', 'records', as, id, period], queryFn: () => load(period || undefined), enabled: open, staleTime: 300_000, refetchOnWindowFocus: false });
  const d = data?.data;
  return (
    <Card title={mine ? 'My work in the school’s records' : 'Their work in the school’s records'} hint={mine ? 'From records you already keep. Not scored. Your line manager sees a term after it ends.' : 'Finished terms only. Not scored.'}
      action={d?.periods.length > 1 && <select aria-label="Term" value={d.period?.key ?? ''} onChange={e => setPeriod(e.target.value)} className={`${inputCls} !w-auto`}>{d.periods.map(p => <option key={p.key} value={p.key}>{p.name}</option>)}</select>}>
      {!open && <AddBtn onClick={() => setOpen(true)}>Show records</AddBtn>}
      {open && isLoading && <Empty>Loading…</Empty>}
      <Problem>{isError ? error?.message ?? 'Could not load the records.' : null}</Problem>
      {d && !d.chosen && <Empty>The school has not chosen any records for this role.</Empty>}
      {d && d.chosen > 0 && !d.period && <Empty>{mine ? 'No term has started yet.' : 'No finished term yet.'}</Empty>}
      {d?.period && d.records.length > 0 && <>
        <p className="text-xs text-slate-500 mb-2">{d.period.name}: {showDay(d.period.from)} to {showDay(d.period.to)}</p>
        <ul className="grid gap-3 sm:grid-cols-2">{d.records.map(r => (
          <li key={r.key} className="rounded-lg border border-slate-200 p-3">
            <h4 className="text-sm font-medium text-slate-900">{r.title} <span className="text-xs font-normal text-slate-500">{r.now ? 'as it is now' : r.from !== d.period.from || r.to !== d.period.to ? `${showDay(r.from)} to ${showDay(r.to)}` : ''}</span></h4>
            {r.failed ? <p className="text-sm text-amber-800 mt-1">This could not be read just now.</p> : r.lines.length ? r.lines.map(l => <p key={l} className="text-sm text-slate-800 mt-1">{l}</p>) : <p className="text-sm text-slate-500 mt-1">Nothing recorded</p>}
            <p className="text-xs text-slate-500 mt-2">{r.shows} <span className="font-medium">It does not show:</span> {r.not.charAt(0).toLowerCase() + r.not.slice(1)}</p>
            <p className="text-xs text-slate-500 mt-1">If something is wrong, it is corrected in {r.fix}.</p>
          </li>))}</ul></>}
      {d?.period && d.waiting.length > 0 && <p className="text-xs text-slate-500 mt-3">Not counted for this term: {d.waiting.join(', ')}. The school has not said these can be relied on for these dates.</p>}
    </Card>
  );
}

/** For HR and Admins: from which day each record can be relied on, and which driver is which staff member. */
export function RecordsSetup({ canEdit }) {
  const qc = useQueryClient();
  const { toast } = useToast();
  const { data, isLoading, isError, error } = useQuery({ queryKey: ['staff-growth', 'records-setup'], queryFn: api.recordsSetup });
  const save = useMutation({ mutationFn: fn => fn(), onSuccess: () => toast.success('Saved'), onError: e => toast.error(e?.message ?? 'That could not be saved.'), onSettled: () => qc.invalidateQueries({ queryKey: ['staff-growth'] }) });
  if (isLoading) return <p className="text-sm text-slate-500 py-10 text-center">Loading…</p>;
  if (isError) return <Problem>{error?.message ?? 'Could not load this.'}</Problem>;
  const { sources, drivers, people } = data.data, off = !canEdit || save.isPending;
  return (
    <>
      <Card title="When can each record be relied on?" hint="A record is counted only from the day you choose. Leave it empty and it is never shown.">
        <ul className="divide-y divide-slate-100">{sources.map(s => <StartRow key={`${s.key}${s.start}`} s={s} off={off} onSave={v => save.mutate(() => api.recordStart(s.key, v))} />)}</ul>
      </Card>
      <Card title="Drivers" hint="Say which staff member each driver is, so their routes and licence date can appear.">
        {!drivers.length && <Empty>No drivers in Transport yet.</Empty>}
        <ul className="divide-y divide-slate-100">{drivers.map(d => (
          <li key={d.id} className="flex flex-wrap items-center justify-between gap-3 py-2.5"><span className="text-sm text-slate-800">{d.name}</span>
            <select aria-label={`Staff member for ${d.name}`} disabled={off} value={d.staffId ?? ''} onChange={e => { const v = e.target.value || null; save.mutate(() => api.linkDriver(d.id, v)); }} className={`${inputCls} !w-64`}>
              <option value="">Not linked</option>{d.staffId && !people.some(p => p.id === d.staffId) && <option value={d.staffId}>Someone who has left</option>}{people.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}</select></li>))}</ul>
      </Card>
    </>
  );
}
function StartRow({ s, off, onSave }) {
  const [v, setV] = useState(s.start ?? '');
  return (
    <li className="flex flex-wrap items-center justify-between gap-3 py-2.5">
      <div className="max-w-xl"><p className="text-sm text-slate-800">{s.title}</p><p className="text-xs text-slate-500">{s.shows}</p></div>
      <div className="flex items-center gap-2"><input type="date" aria-label={`Count ${s.title} from`} disabled={off} value={v} onChange={e => setV(e.target.value)} className={`${inputCls} !w-40`} />
        {v !== (s.start ?? '') && <AddBtn disabled={off} onClick={() => onSave(v || null)}>Save</AddBtn>}</div>
    </li>
  );
}
