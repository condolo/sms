/* ============================================================
   PeopleGrowth — for HR and Admins, each part on its own permission row:
   progress by group (never who said what), recognition, role expectations.
   ============================================================ */
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { staffGrowth as api } from '@/api/client.js';
import { useToast } from '@/hooks/useToast.jsx';
import { Field, Problem, inputCls, plainBtn, primaryBtn, showDay } from '@/pages/finance/components/FormParts.jsx';
import GrowthRecord from './GrowthRecord.jsx';
import { RecordsSetup } from './Records.jsx';
import { AddBtn, Card, EXPECTED, Empty, FormPanel, Link, RECOGNITION, SUPPORT, Tag, options, recognitionForm } from './parts.jsx';

const Loading = () => <p className="text-sm text-slate-500 py-10 text-center">Loading…</p>;
const useGet = (key, fn) => useQuery({ queryKey: ['staff-growth', key], queryFn: fn });

export default function PeopleGrowth({ access, staffTypeName, staffTypes, responsibilities }) {
  const may = (row, action) => access.strict('staff_performance', row, action);
  const parts = [['people', 'Progress'], ['recognition', 'Recognition'], ['frameworks', 'Role expectations'], ['records', 'Records']].filter(([k]) => may(k === 'records' ? 'frameworks' : k));
  const [part, setPart] = useState(parts[0]?.[0]);
  return (
    <div className="space-y-4">
      {parts.length > 1 && <div className="flex flex-wrap gap-2">{parts.map(([k, l]) => <button key={k} type="button" aria-pressed={part === k} onClick={() => setPart(k)} className={`rounded-full px-3 py-1.5 text-sm font-medium ${part === k ? 'bg-slate-900 text-white' : 'bg-white border border-slate-200 text-slate-700 hover:bg-slate-50'}`}>{l}</button>)}</div>}
      {part === 'people' && <Progress staffTypeName={staffTypeName} />}
      {part === 'recognition' && <Recognition canAdd={may('recognition', 'update')} />}
      {part === 'records' && <RecordsSetup canEdit={may('frameworks', 'update')} />}
      {part === 'frameworks' && <Expectations canEdit={may('frameworks', 'update')} staffTypes={staffTypes} responsibilities={responsibilities} staffTypeName={staffTypeName} />}
    </div>
  );
}

const MISSING = [['staffType', 'No staff type'], ['lineManager', 'No line manager'], ['department', 'No department'], ['login', 'No login'], ['expectations', 'No published expectations for their role']];
function Progress({ staffTypeName }) {
  const { data, isLoading, isError, error } = useGet('overview', api.overview);
  const [asking, setAsking] = useState(false), [record, setRecord] = useState(null);
  if (record) return <div className="space-y-3"><Link onClick={() => setRecord(null)}>← Progress</Link><p className="text-xs text-slate-500">You can look but not change anything. This opening and your reason are in the audit log.</p><GrowthRecord record={record} as="viewer" loadRecords={period => api.openRecords(record.person.id, { reason: record.reason, period })} staffTypeName={staffTypeName} /></div>;
  if (isLoading) return <Loading />;
  if (isError) return <Problem>{error?.message ?? 'Could not load this.'}</Problem>;
  const d = data.data;
  return (
    <>
      <Card title="Conversations" hint={`People who had a check-in in the last ${d.days} days.`}>
        <ul className="divide-y divide-slate-100">{d.groups.map(g => <li key={g.staffType ?? 'none'} className="flex justify-between gap-3 py-2 text-sm"><span className="text-slate-800">{g.staffType ? staffTypeName(g.staffType) : 'No staff type'}</span><span className="text-slate-600">{g.spoken === null ? `Fewer than ${d.smallest} people, so not shown` : `${g.spoken} of ${g.people}`}</span></li>)}</ul>
      </Card>
      <Card title="Promised support still waiting">
        <p className="text-sm text-slate-700">{d.support.waiting ? `${d.support.waiting} waiting${d.support.kinds ? `: ${options(d.support.kinds).filter(([, n]) => n).map(([k, n]) => `${SUPPORT[k]} ${n}`).join(', ')}` : ''}.` : 'Nothing is waiting.'}</p>
      </Card>
      <Card title="To complete" hint="Each person needs these for My Growth and My Team to work well.">
        {MISSING.every(([k]) => !d.missing[k].length) && <Empty>Everything is in place.</Empty>}
        {MISSING.filter(([k]) => d.missing[k].length).map(([k, l]) => <details key={k} className="py-1.5 text-sm"><summary className="cursor-pointer text-slate-800">{l}: {d.missing[k].length}</summary><p className="mt-1 text-slate-600">{d.missing[k].join(', ')}</p></details>)}
      </Card>
      <Card title="Open one person’s record" hint="Only when there is a reason to." action={<AddBtn onClick={() => setAsking(true)}>Open a record</AddBtn>}><p className="text-sm text-slate-600">Your name, the time and your reason are kept in the audit log.</p></Card>
      {asking && <FormPanel title="Open a record" saveLabel="Open" said="Opened" onClose={() => setAsking(false)} onSaved={r => setRecord(r.data)} save={f => api.open(f.person, { reason: f.reason }).then(r => ({ data: { ...r.data, reason: f.reason } }))}
        fields={[{ k: 'person', label: 'Who', type: 'select', required: true, options: d.people.map(p => [p.id, p.name]) }, { k: 'reason', label: 'Your reason', type: 'area', required: true, max: 300 }]} />}
    </>
  );
}

function Recognition({ canAdd }) {
  const qc = useQueryClient();
  const { toast } = useToast();
  const { data, isLoading, isError, error } = useGet('recognition', api.recognition);
  const [form, setForm] = useState(null);
  const again = () => qc.invalidateQueries({ queryKey: ['staff-growth'] });
  const remove = useMutation({ mutationFn: api.removeRecognition, onSuccess: again, onError: e => toast.error(e?.message ?? 'Could not remove it.') });
  if (isLoading) return <Loading />;
  if (isError) return <Problem>{error?.message ?? 'Could not load this.'}</Problem>;
  const { items, people } = data.data;
  return (
    <Card title="Recognition" hint="Newest first. Never scored or counted." action={canAdd && <AddBtn onClick={() => setForm(recognitionForm(f => api.recognise(f.person, { kind: f.kind, text: f.text, date: f.date }), { people }))}>Recognise someone</AddBtn>}>
      {!items.length && <Empty>Nothing added yet.</Empty>}
      <ul className="divide-y divide-slate-100">{items.map(r => <li key={r.id} className="py-2.5"><p className="text-sm text-slate-800"><span className="font-medium">{r.name}</span> <Tag tone="violet">{RECOGNITION[r.kind]}</Tag> {r.text}</p>
        <p className="text-xs text-slate-500 mt-1">{showDay(r.date)} · {r.own ? 'Added by them' : r.byName}{r.mine && <> · <button type="button" className="underline" onClick={() => window.confirm('Remove this?') && remove.mutate(r.id)}>Remove</button></>}</p></li>)}</ul>
      {form && <FormPanel {...form} onClose={() => setForm(null)} onSaved={again} />}
    </Card>
  );
}

function Expectations({ canEdit, staffTypes, responsibilities, staffTypeName }) {
  const qc = useQueryClient();
  const { toast } = useToast();
  const { data, isLoading, isError, error } = useGet('frameworks', api.frameworks);
  const [edit, setEdit] = useState(null);
  const again = () => qc.invalidateQueries({ queryKey: ['staff-growth'] });
  const act = useMutation({ mutationFn: fn => fn(), onSuccess: again, onError: e => { toast.error(e?.message ?? 'That could not be saved.'); again(); } });
  if (isLoading) return <Loading />;
  if (isError) return <Problem>{error?.message ?? 'Could not load this.'}</Problem>;
  const { items, starters, typesInUse, records } = data.data;
  // Every staff type the school can choose, and any older one still on a record.
  const types = [...staffTypes, ...typesInUse.filter(t => !staffTypes.some(([k]) => k === t)).map(t => [t, staffTypeName(t)])];
  const label = f => [...f.staffTypes.map(staffTypeName), ...f.responsibilities.map(r => responsibilities.find(([k]) => k === r)?.[1] ?? r)].join(', ') || 'Nobody chosen yet';
  if (edit) return <Editor start={edit} types={types} records={records} responsibilities={responsibilities} onClose={() => setEdit(null)} onSaved={() => { again(); setEdit(null); }} />;
  const fresh = s => ({ ...s, id: undefined, staffTypes: s.staffTypes.filter(t => types.some(([k]) => k === t)) });
  return (
    <>
      <Card title="Role expectations" hint="What the school expects in each role. Staff see a set only after it is published.">
        {!items.length && <Empty>None yet. Start from an idea below and make it your own.</Empty>}
        <ul className="divide-y divide-slate-100">{items.map(f => (
          <li key={f.id} className="flex flex-wrap items-center justify-between gap-2 py-3">
            <div><p className="text-sm font-medium text-slate-900">{f.name} <Tag tone={f.status === 'published' ? 'green' : 'amber'}>{f.status === 'published' ? 'Published' : 'Draft'}{f.version > 1 ? `, version ${f.version}` : ''}</Tag></p><p className="text-xs text-slate-500">{label(f)}</p></div>
            {canEdit && <div className="flex flex-wrap gap-4">
              {f.status === 'draft' ? <><Link onClick={() => setEdit(f)}>Edit</Link><Link disabled={act.isPending} onClick={() => window.confirm(`Publish "${f.name}"? Staff in this group will see it.`) && act.mutate(() => api.publishFramework(f.id, { v: f._v }))}>Publish</Link></>
                : <Link disabled={act.isPending} onClick={() => act.mutate(() => api.reviseFramework(f.id, { v: f._v }).then(r => setEdit(r.data)))}>Change</Link>}
              <Link disabled={act.isPending} onClick={() => window.confirm(f.status === 'draft' ? `Delete the draft "${f.name}"?` : `Withdraw "${f.name}"? Staff will no longer see it. Objectives already agreed stay.`) && act.mutate(() => api.removeFramework(f.id, f._v))}>{f.status === 'draft' ? 'Delete draft' : 'Withdraw'}</Link>
            </div>}
          </li>))}</ul>
      </Card>
      {canEdit && <Card title="Start a new set" hint="Ideas to copy and edit. Nothing is used until you publish your own copy.">
        <div className="flex flex-wrap gap-2">{starters.map(s => <AddBtn key={s.key} onClick={() => setEdit(fresh(s))}>{s.name}</AddBtn>)}
          <AddBtn onClick={() => setEdit({ name: '', staffTypes: [], responsibilities: [], records: [], checkInWeeks: null, areas: [{ name: '', items: [{ title: '', kind: 'described', outcome: '' }] }] })}>Blank</AddBtn></div>
      </Card>}
    </>
  );
}

const MANY = 8;
function Editor({ start, types, records, responsibilities, onClose, onSaved }) {
  const { toast } = useToast();
  const [f, setF] = useState(() => ({ name: start.name, staffTypes: start.staffTypes, responsibilities: start.responsibilities, records: start.records ?? [], checkInWeeks: start.checkInWeeks, areas: start.areas }));
  const save = useMutation({
    mutationFn: () => { const b = { ...f, checkInWeeks: f.checkInWeeks ? Number(f.checkInWeeks) : null }; return start.id ? api.saveFramework(start.id, { ...b, v: start._v }) : api.addFramework(b); },
    onSuccess: () => { toast.success('Saved as a draft. Publish it when it is ready.'); onSaved(); },
  });
  const area = (i, p) => setF(x => ({ ...x, areas: x.areas.map((a, n) => (n === i ? { ...a, ...p } : a)) }));
  const item = (i, j, p) => area(i, { items: f.areas[i].items.map((t, n) => (n === j ? { ...t, ...p } : t)) });
  const toggle = (k, v) => setF(x => ({ ...x, [k]: x[k].includes(v) ? x[k].filter(y => y !== v) : [...x[k], v] }));
  const all = f.areas.flatMap(a => a.items), counted = all.filter(i => i.kind === 'counted').length;
  const pick = (k, list) => <div className="flex flex-wrap gap-x-4 gap-y-1.5">{list.map(([v, l]) => <label key={v} className="flex items-center gap-1.5 text-sm text-slate-700"><input type="checkbox" checked={f[k].includes(v)} onChange={() => toggle(k, v)} />{l}</label>)}</div>;
  return (
    <form className="space-y-4" onSubmit={e => { e.preventDefault(); if (!save.isPending) save.mutate(); }}>
      <Link onClick={onClose}>← Role expectations</Link>
      <Problem>{save.isError ? save.error?.message ?? 'That could not be saved.' : null}</Problem>
      <Card title={start.id ? 'Edit role expectations' : 'New role expectations'}>
        <div className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Name"><input required maxLength={100} value={f.name} onChange={e => setF({ ...f, name: e.target.value })} className={inputCls} /></Field>
            <Field label="Weeks between check-ins (optional)" hint="My Team shows “Good time for a check-in” after this long."><input type="number" min={1} max={52} value={f.checkInWeeks ?? ''} onChange={e => setF({ ...f, checkInWeeks: e.target.value })} className={inputCls} /></Field>
          </div>
          <div><p className="text-xs font-medium text-slate-700 mb-1.5">Staff types this is for</p>{pick("staffTypes", types)}</div>
          <div><p className="text-xs font-medium text-slate-700 mb-1.5">Or people who hold a responsibility</p>{pick("responsibilities", responsibilities)}</div>
        </div>
      </Card>
      <Card title="Records that help the conversation" hint="Msingi fills these in from work already recorded. They are not scored. Choose only what fits the role.">
        {pick("records", records.map(r => [r.key, r.title]))}
        {records.filter(r => f.records.includes(r.key)).map(r => <p key={r.key} className="text-xs text-slate-500 mt-2"><span className="font-medium">{r.title}</span> does not show: {r.not.charAt(0).toLowerCase() + r.not.slice(1)}</p>)}
      </Card>
      {all.length > MANY && <p className="rounded-lg bg-amber-50 border border-amber-200 px-3 py-2 text-sm text-amber-900">{all.length} expectations is a lot for one person. Up to {MANY} is easier to talk through.</p>}
      {counted * 2 > all.length && <p className="rounded-lg bg-amber-50 border border-amber-200 px-3 py-2 text-sm text-amber-900">Most of these can only be counted. A count shows that something was done, not how well. Add some that are described in words.</p>}
      {f.areas.map((a, i) => (
        <Card key={a.id ?? i} title={`Area ${i + 1}`} action={f.areas.length > 1 && <Link onClick={() => setF({ ...f, areas: f.areas.filter((_, n) => n !== i) })}>Remove area</Link>}>
          <Field label="Area name"><input required maxLength={100} value={a.name} onChange={e => area(i, { name: e.target.value })} className={inputCls} /></Field>
          {a.items.map((t, j) => <div key={t.id ?? j} className="mt-4 grid gap-3 border-t border-slate-100 pt-4 sm:grid-cols-[2fr_2fr_1fr_auto] sm:items-end">
            <Field label="What is expected"><input required maxLength={200} value={t.title} onChange={e => item(i, j, { title: e.target.value })} className={inputCls} /></Field>
            <Field label="What good looks like (optional)"><input maxLength={500} value={t.outcome} onChange={e => item(i, j, { outcome: e.target.value })} className={inputCls} /></Field>
            <Field label="Kind"><select value={t.kind} onChange={e => item(i, j, { kind: e.target.value })} className={inputCls}>{options(EXPECTED).map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></Field>
            <div className="pb-2">{a.items.length > 1 && <Link onClick={() => area(i, { items: a.items.filter((_, n) => n !== j) })}>Remove</Link>}</div></div>)}
          <div className="mt-3"><Link onClick={() => area(i, { items: [...a.items, { title: '', kind: 'described', outcome: '' }] })}>Add an expectation</Link></div>
        </Card>))}
      <div className="flex flex-wrap gap-3"><button type="button" className={plainBtn} onClick={() => setF({ ...f, areas: [...f.areas, { name: '', items: [{ title: '', kind: 'described', outcome: '' }] }] })}>Add an area</button>
        <button type="submit" disabled={save.isPending} className={primaryBtn}>Save draft</button></div>
    </form>
  );
}
