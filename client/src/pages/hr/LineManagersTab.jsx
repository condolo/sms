/* ============================================================
   LineManagersTab — who each person reports to (HR → Line managers, v5.357.0)
   Tick people, choose their line manager, save. Open a person for their job
   description and the history of their role, department, contract and manager.
   ============================================================ */
import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Search } from 'lucide-react';
import { staffPerformance as api } from '@/api/client.js';
import { useToast } from '@/hooks/useToast.jsx';
import { Field, Panel, Problem, inputCls, primaryBtn, localDay, showDay } from '@/pages/finance/components/FormParts.jsx';

const KEY = ['staff-performance'];
const FIELDS = { staffType: 'Staff type', extraRoles: 'Responsibilities', departmentId: 'Department', contractType: 'Contract', lineManagerId: 'Line manager' };
const words = v => String(v).replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());

export default function LineManagersTab({ canEdit, roleNames = {}, responsibilityNames = {} }) {
  const qc = useQueryClient();
  const { toast } = useToast();
  const [search, setSearch] = useState('');
  const [onlyMissing, setOnlyMissing] = useState(false);
  const [ticked, setTicked] = useState(() => new Map()); // id -> the manager shown when it was ticked
  const [managerId, setManagerId] = useState('');
  const [since, setSince] = useState('');
  const [open, setOpen] = useState(null);

  const { data, isLoading, isError, error, refetch } = useQuery({ queryKey: [...KEY, 'structure'], queryFn: api.structure });
  const people = useMemo(() => data?.data ?? [], [data]);
  const missing = people.filter(p => !p.lineManagerId || p.managerLeft).length;
  const shown = people.filter(p => (!onlyMissing || !p.lineManagerId || p.managerLeft)
    && `${p.name} ${p.departmentName ?? ''} ${p.lineManagerName ?? ''}`.toLowerCase().includes(search.trim().toLowerCase()));
  const typeName = t => (t ? roleNames[t] ?? words(t) : 'No staff type');

  const save = useMutation({
    mutationFn: () => api.setLineManager({
      staff: [...ticked].map(([id, was]) => ({ id, was })),
      lineManagerId: managerId === 'none' ? null : managerId, effectiveDate: since || null,
    }),
    onSuccess: r => {
      const n = r?.data?.changed ?? 0;
      toast.success(n ? `Line manager saved for ${n} ${n === 1 ? 'person' : 'people'}` : 'Nothing to change: that is already their line manager');
      setTicked(new Map()); setManagerId(''); setSince('');
      qc.invalidateQueries({ queryKey: KEY });
    },
    // Someone else may have changed the list: show it as it is now, keeping nothing ticked against the old one.
    onError: err => { if (err?.code === 'CHANGED') { setTicked(new Map()); refetch(); } },
  });

  const tick = p => setTicked(prev => {
    const next = new Map(prev);
    if (!next.delete(p.id)) next.set(p.id, p.lineManagerId);
    return next;
  });

  if (isLoading) return <p className="text-sm text-slate-500 py-10 text-center">Loading staff…</p>;
  if (isError) return <Problem>{error?.message ?? 'Could not load the staff list.'}</Problem>;

  return (
    <div className="space-y-4">
      <p className="text-sm text-slate-600">{missing
        ? `${missing} of ${people.length} staff have no line manager who works here. The head of the school may not need one.`
        : 'Everyone has a line manager.'}</p>

      <div className="flex flex-wrap items-center gap-3">
        <div className="relative flex-1 min-w-[200px] max-w-sm">
          <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" />
          <input value={search} onChange={e => setSearch(e.target.value)} aria-label="Search staff" placeholder="Search by name, department or manager" className={`${inputCls} pl-8`} />
        </div>
        <label className="flex items-center gap-2 text-sm text-slate-700">
          <input type="checkbox" checked={onlyMissing} onChange={e => setOnlyMissing(e.target.checked)} /> Without a line manager
        </label>
      </div>

      {canEdit && ticked.size > 0 && (
        <div className="rounded-xl border border-violet-200 bg-violet-50 p-4 space-y-3">
          <div className="grid gap-3 sm:grid-cols-[1fr_12rem_auto] sm:items-end">
            <Field label={`Line manager for ${ticked.size} ${ticked.size === 1 ? 'person' : 'people'}`}>
              <select value={managerId} onChange={e => setManagerId(e.target.value)} className={inputCls}>
                <option value="">Choose…</option>
                <option value="none">No line manager</option>
                {people.filter(p => !ticked.has(p.id)).map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
            </Field>
            <Field label="Since (optional)">
              <input type="date" value={since} max={localDay()} onChange={e => setSince(e.target.value)} className={inputCls} />
            </Field>
            <button type="button" disabled={!managerId || ticked.has(managerId) || save.isPending} onClick={() => save.mutate()} className={primaryBtn}>Save</button>
          </div>
        </div>
      )}
      <Problem>{save.isError ? save.error?.message ?? 'Could not save.' : null}</Problem>

      <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white">
        <table className="w-full text-sm">
          <thead className="bg-slate-50 text-left text-xs text-slate-600">
            <tr>
              {canEdit && <th className="w-10 px-4 py-2.5"><span className="sr-only">Choose</span></th>}
              <th className="px-4 py-2.5 font-medium">Name</th>
              <th className="hidden sm:table-cell px-4 py-2.5 font-medium">Role</th>
              <th className="hidden sm:table-cell px-4 py-2.5 font-medium">Department</th>
              <th className="px-4 py-2.5 font-medium">Line manager</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {shown.map(p => (
              <tr key={p.id}>
                {canEdit && <td className="px-4 py-2.5"><input type="checkbox" aria-label={`Choose ${p.name}`} checked={ticked.has(p.id)} onChange={() => tick(p)} /></td>}
                <td className="px-4 py-2.5"><button type="button" onClick={() => setOpen(p)} className="font-medium text-violet-700 hover:underline text-left">{p.name}</button></td>
                <td className="hidden sm:table-cell px-4 py-2.5 text-slate-600">{typeName(p.staffType)}</td>
                <td className="hidden sm:table-cell px-4 py-2.5 text-slate-600">{p.departmentName ?? '—'}</td>
                <td className="px-4 py-2.5 text-slate-800">
                  {p.lineManagerId ? p.lineManagerName ?? 'No longer on the staff list' : <span className="text-slate-500">Not chosen</span>}
                  {p.managerLeft && <span className="ml-2 text-xs text-amber-700">Has left: choose another</span>}
                </td>
              </tr>
            ))}
            {!shown.length && <tr><td colSpan={canEdit ? 5 : 4} className="px-4 py-10 text-center text-slate-500">{people.length ? 'Nobody matches.' : 'No staff yet. Add them in the Staff tab.'}</td></tr>}
          </tbody>
        </table>
      </div>

      {open && <PersonPanel person={open} canEdit={canEdit} onClose={() => setOpen(null)} typeName={typeName} responsibilityNames={responsibilityNames} />}
    </div>
  );
}

function PersonPanel({ person, canEdit, onClose, typeName, responsibilityNames }) {
  const qc = useQueryClient();
  const { toast } = useToast();
  const [draft, setDraft] = useState(null); // null until the person types: { was, text }
  const { data, isLoading, isError, error } = useQuery({ queryKey: [...KEY, 'staff', person.id], queryFn: () => api.staff(person.id), staleTime: 0 });
  const saved = data?.data;
  const save = useMutation({
    mutationFn: () => api.saveJobDescription(person.id, { jobDescription: draft.text, was: draft.was }),
    onSuccess: () => { toast.success('Job description saved'); qc.invalidateQueries({ queryKey: [...KEY, 'staff', person.id] }); onClose(); },
  });

  const value = (h, side) => {
    const v = h[side];
    if (v === null || v === undefined || (Array.isArray(v) && !v.length)) return 'none';
    if (h[`${side}Label`]) return h[`${side}Label`];
    if (h.field === 'staffType') return typeName(v);
    if (h.field === 'extraRoles') return v.map(x => responsibilityNames[x] ?? words(x)).join(', ');
    if (h.field === 'contractType') return words(v);
    return 'no longer in the system';
  };

  return (
    <Panel title={person.name} onClose={onClose} onSubmit={() => (draft ? save.mutate() : onClose())} saving={save.isPending}
      saveLabel={draft ? 'Save job description' : 'Done'} problem={save.isError ? save.error?.message ?? 'Could not save.' : isError ? error?.message ?? 'Could not load.' : null}>
      {isLoading && <p className="text-sm text-slate-500">Loading…</p>}
      {saved && <>
        <Field label="Job description" hint="What the school expects of this person in their role.">
          <textarea rows={8} maxLength={5000} readOnly={!canEdit} value={draft ? draft.text : saved.jobDescription}
            onChange={e => setDraft(d => ({ was: d ? d.was : saved.jobDescription, text: e.target.value }))} className={inputCls} />
        </Field>
        <div>
          <h3 className="text-sm font-semibold text-slate-900 mb-2">Role history</h3>
          {!saved.history.length && <p className="text-sm text-slate-500">No changes recorded yet. Changes to role, department, contract and line manager appear here from now on.</p>}
          <ul className="space-y-3">
            {saved.history.map(h => (
              <li key={h.id} className="border-l-2 border-slate-200 pl-3 text-sm">
                <p className="text-slate-800"><span className="font-medium">{FIELDS[h.field] ?? words(h.field)}:</span> {value(h, 'from')} → {value(h, 'to')}</p>
                <p className="text-xs text-slate-500">{h.effectiveDate ? `Since ${showDay(h.effectiveDate)}. ` : ''}Recorded {showDay(h.changedAt)}{h.changedByName ? ` by ${h.changedByName}` : ''}</p>
              </li>
            ))}
          </ul>
        </div>
      </>}
    </Panel>
  );
}
