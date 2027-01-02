/* ============================================================
   GrowthRecord — one person's record: recognition, objectives, goals, check-ins.
   `as`: 'employee' (My Growth), 'manager' (My Team) or 'viewer' (HR, looking only).
   The employee sees everything here. Nothing is scored and nothing is shown as late.
   ============================================================ */
import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { staffGrowth as api } from '@/api/client.js';
import { useToast } from '@/hooks/useToast.jsx';
import { Field, Panel, inputCls, localDay, showDay } from '@/pages/finance/components/FormParts.jsx';
import { AddBtn, Card, EXPECTED, Empty, FormPanel, GOALS, Link, Progress, RECOGNITION, SUPPORT, Tag, options, recognitionForm } from './parts.jsx';
import { RecordsCard } from './Records.jsx';

export default function GrowthRecord({ record, as, loadRecords, onRecord, reload, staffTypeName }) {
  const { toast } = useToast();
  const [form, setForm] = useState(null), [checkin, setCheckin] = useState(null);
  const { person, expectations, recognition, objectives, goals, checkins } = record;
  const id = person.id, manager = as === 'manager', mine = as === 'employee', edits = manager || mine;
  const take = r => { if (r?.data?.person) onRecord(r.data); else reload(); };
  const act = useMutation({ mutationFn: fn => fn(), onSuccess: take, onError: e => { toast.error(e?.message ?? 'That could not be saved.'); if (e?.code === 'CHANGED') reload(); } });
  const run = fn => act.mutate(fn), busy = act.isPending;
  const blank = v => v || null;

  const items = expectations.flatMap(f => f.areas.flatMap(a => a.items.map(i => ({ ...i, f: f.id, area: a.name }))));
  const objectiveForm = o => ({
    title: o ? 'Change this objective' : 'Add an objective', said: o ? 'Saved. It needs agreeing again.' : 'Added. The other person can now agree it.', initial: o ?? {},
    intro: 'Three to five objectives are enough. One person suggests, the other agrees.',
    fields: [
      ...(!o && items.length ? [{ k: 'from', label: 'Start from the role’s expectations', type: 'select', none: 'Write my own', options: items.map(i => [`${i.f}|${i.id}`, `${i.area}: ${i.title}`]),
        onPick: (v, set) => { const i = items.find(x => `${x.f}|${x.id}` === v); if (i) { set('title', i.title); set('measure', i.outcome); } } }] : []),
      { k: 'title', label: 'Objective', required: true }, { k: 'measure', label: 'How we will know', type: 'area' }, { k: 'dueDate', label: 'By when', type: 'date' },
    ],
    save: f => {
      const body = { title: f.title, measure: f.measure, dueDate: blank(f.dueDate) };
      if (o) return api.changeObjective(id, o.id, { ...body, v: o._v });
      const [frameworkId, itemId] = (f.from || '').split('|');
      return api.addObjective(id, { ...body, expectation: itemId ? { frameworkId, itemId } : null });
    },
  });
  const goalForm = g => ({
    title: g ? 'Change this goal' : 'Add a development goal', initial: g ?? {},
    fields: [{ k: 'title', label: 'Goal', required: true }, { k: 'kind', label: 'What kind', type: 'select', required: true, options: options(GOALS) }, { k: 'targetDate', label: 'By when', type: 'date' }],
    save: f => { const b = { title: f.title, kind: f.kind, targetDate: blank(f.targetDate) }; return g ? api.changeGoal(id, g.id, { ...b, v: g._v }) : api.addGoal(id, b); },
  });
  const note = (title, statuses, save) => ({ title, fields: [{ k: 'text', label: 'What happened', type: 'area', required: true }, { k: 'status', label: 'Now it is', type: 'select', none: 'Still going', options: statuses }], save: f => save({ text: f.text, status: blank(f.status) }) });
  const supportForm = g => ({ title: 'Promise support', intro: 'This is the school’s promise. It stays on your My Team page until it is given.', fields: [{ k: 'what', label: 'What the school will give', required: true, max: 300 }, { k: 'kind', label: 'Kind', type: 'select', required: true, options: options(SUPPORT) }, { k: 'dueDate', label: 'By when', type: 'date' }], save: f => api.promiseSupport(id, g.id, { what: f.what, kind: f.kind, dueDate: blank(f.dueDate), v: g._v }) });

  const toAgree = o => o.status === 'proposed' && o.proposedBy !== as;
  const planned = checkins.filter(c => c.status === 'planned').sort((a, b) => a.date.localeCompare(b.date));
  const held = checkins.filter(c => c.status === 'held');
  // One thing at a time for the employee, never a list of what is late.
  const ask = mine ? objectives.find(toAgree) : null;
  const waitingFor = mine ? (person.lineManagerName ? `Waiting for ${person.lineManagerName} to agree` : 'Waiting to be agreed. You have no line manager yet: ask HR.') : `Waiting for ${person.name} to agree`;

  return (
    <div className="space-y-4">
      <div>
        <h2 className="text-lg font-semibold text-slate-900">{mine ? 'My Growth' : person.name}</h2>
        <p className="text-sm text-slate-600">{[person.staffType && staffTypeName(person.staffType), person.departmentName, `Line manager: ${person.lineManagerName ?? 'not chosen'}`].filter(Boolean).join(' · ')}</p>
        {!mine && <p className="text-xs text-slate-500 mt-1">{person.name} sees everything on this page{person.hasLogin ? '' : ' when you go through it together, as they have no login'}.</p>}
      </div>

      {ask && <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-violet-200 bg-violet-50 px-4 py-3">
        <p className="text-sm text-slate-800"><span className="font-medium">{ask.proposed.byName} suggested an objective:</span> {ask.title}</p>
        <button type="button" disabled={busy} onClick={() => run(() => api.agreeObjective(id, ask.id, { v: ask._v }))} className="rounded-lg bg-slate-900 px-3 py-1.5 text-sm font-medium text-white hover:bg-slate-700 disabled:opacity-50">I agree</button>
      </div>}

      <Card title="Achievements and strengths" hint="Never scored." action={edits && <AddBtn onClick={() => setForm(recognitionForm(f => api.recognise(id, { kind: f.kind, text: f.text, date: f.date }), { own: mine }))}>{mine ? 'Add an achievement' : 'Recognise good work'}</AddBtn>}>
        {!recognition.length && <Empty>Nothing added yet.</Empty>}
        <ul className="divide-y divide-slate-100">{recognition.map(r => (
          <li key={r.id} className="py-2.5"><p className="text-sm text-slate-800"><Tag tone="violet">{RECOGNITION[r.kind]}</Tag> <span className="ml-1">{r.text}</span></p>
            <p className="text-xs text-slate-500 mt-1">{showDay(r.date)} · {r.given.as === 'employee' ? (mine ? 'Added by you' : 'Added by them') : r.given.byName}
              {edits && r.given.as === as && <> · <button type="button" className="underline" onClick={() => window.confirm('Remove this?') && run(() => api.removeRecognition(r.id))}>Remove</button></>}</p></li>))}</ul>
      </Card>

      <Card title="Objectives" hint="What was agreed, and how it is going." action={edits && <AddBtn onClick={() => setForm(objectiveForm())}>Add an objective</AddBtn>}>
        {!objectives.length && <Empty>No objectives yet.</Empty>}
        <ul className="divide-y divide-slate-100">{objectives.map(o => (
          <li key={o.id} className="py-3">
            <p className="text-sm font-medium text-slate-900">{o.title} <Tag tone={{ agreed: 'violet', done: 'green', proposed: 'amber' }[o.status]}>{{ proposed: 'Suggested', agreed: 'Agreed', done: 'Done', dropped: 'Not continuing' }[o.status]}</Tag></p>
            {o.measure && <p className="text-sm text-slate-600 mt-0.5">{o.measure}</p>}
            <p className="text-xs text-slate-500 mt-1">{o.dueDate && `By ${showDay(o.dueDate)}. `}{o.status === 'proposed' && (toAgree(o) ? `Suggested by ${o.proposed.byName}.` : edits ? `${waitingFor}.` : 'Not agreed yet.')}{o.agreed?.inPerson && `Agreed in person, recorded by ${o.agreed.byName}.`}</p>
            <Progress list={o.progress} />
            {edits && <div className="flex flex-wrap gap-4 mt-2">
              {toAgree(o) && o !== ask && <Link disabled={busy} onClick={() => run(() => api.agreeObjective(id, o.id, { v: o._v }))}>Agree</Link>}
              {manager && o.status === 'proposed' && !toAgree(o) && !person.hasLogin && <Link disabled={busy} onClick={() => window.confirm(`Did ${person.name} agree this with you in person?`) && run(() => api.agreeObjective(id, o.id, { v: o._v, inPerson: true }))}>They agreed in person</Link>}
              {o.status === 'agreed' && <Link onClick={() => setForm(note('How is it going?', [['done', 'Done'], ['dropped', 'Not continuing']], f => api.objectiveProgress(id, o.id, { ...f, v: o._v })))}>Add progress</Link>}
              {['proposed', 'agreed'].includes(o.status) && <Link onClick={() => setForm(objectiveForm(o))}>Change</Link>}
              {o.status === 'proposed' && <Link onClick={() => setForm({ title: 'Do not continue', fields: [{ k: 'text', label: 'Why', type: 'area', required: true }], save: f => api.objectiveProgress(id, o.id, { text: f.text, status: 'dropped', v: o._v }) })}>Do not continue</Link>}
              {o.status === 'done' && <Link onClick={() => setForm({ title: 'Reopen this objective', fields: [{ k: 'text', label: 'Why', type: 'area', required: true }], save: f => api.objectiveProgress(id, o.id, { text: f.text, status: 'agreed', v: o._v }) })}>Reopen</Link>}
            </div>}
          </li>))}</ul>
      </Card>

      <Card title="Development" hint="Goals for learning and growing, and the support the school promised. Not scored." action={edits && <AddBtn onClick={() => setForm(goalForm())}>Add a goal</AddBtn>}>
        {!goals.length && <Empty>No development goals yet.</Empty>}
        <ul className="divide-y divide-slate-100">{goals.map(g => (
          <li key={g.id} className="py-3">
            <p className="text-sm font-medium text-slate-900">{g.title} <Tag tone={{ done: 'green', active: 'violet' }[g.status]}>{{ active: GOALS[g.kind], done: 'Done', paused: 'Paused' }[g.status]}</Tag></p>
            {g.targetDate && <p className="text-xs text-slate-500 mt-1">By {showDay(g.targetDate)}</p>}
            {g.support.map(s => <p key={s.id} className="text-sm text-slate-700 mt-1.5">{s.deliveredAt ? '✓' : '○'} {SUPPORT[s.kind]}: {s.what} <span className="text-xs text-slate-500">{s.deliveredAt ? `given ${showDay(s.deliveredAt)}` : `promised${s.dueDate ? ` by ${showDay(s.dueDate)}` : ''}`}</span>
              {manager && <span className="ml-2"><Link disabled={busy} onClick={() => run(() => api.supportDelivered(id, g.id, s.id, { delivered: !s.deliveredAt, v: g._v }))}>{s.deliveredAt ? 'Undo' : 'Mark as given'}</Link></span>}</p>)}
            <Progress list={g.progress} />
            {edits && <div className="flex flex-wrap gap-4 mt-2">
              <Link onClick={() => setForm(note('How is it going?', [['active', 'Active'], ['done', 'Done'], ['paused', 'Paused']], f => api.goalProgress(id, g.id, { ...f, v: g._v })))}>Add progress</Link>
              <Link onClick={() => setForm(goalForm(g))}>Change</Link>
              {manager && <Link onClick={() => setForm(supportForm(g))}>Promise support</Link>}
            </div>}
          </li>))}</ul>
      </Card>

      <RecordsCard id={id} as={as} load={loadRecords ?? (period => api.records(id, period))} />

      <Card title="Check-ins" hint="Short notes from conversations." action={manager && <div className="flex gap-2"><AddBtn onClick={() => setForm({ title: 'Plan a check-in', fields: [{ k: 'date', label: 'When', type: 'date', required: true, minDay: localDay() }], save: f => api.addCheckin(id, { status: 'planned', date: f.date }) })}>Plan one</AddBtn><AddBtn onClick={() => setCheckin({})}>Write one up</AddBtn></div>}>
        {planned.map(c => <p key={c.id} className="text-sm text-slate-800 py-1.5">Next conversation: <span className="font-medium">{showDay(c.date)}</span>
          {manager && <span className="ml-3 space-x-4"><Link onClick={() => setCheckin(c)}>Write it up</Link><Link disabled={busy} onClick={() => window.confirm('Cancel this planned check-in?') && run(() => api.cancelCheckin(id, c.id))}>Cancel it</Link></span>}</p>)}
        {!checkins.length && <Empty>No check-ins yet.</Empty>}
        <ul className="divide-y divide-slate-100">{held.map(c => (
          <li key={c.id} className="py-3">
            <p className="text-xs text-slate-500">{showDay(c.date)} · written by {c.created.byName}</p>
            <p className="text-sm text-slate-800 whitespace-pre-wrap mt-1">{c.notes}</p>
            {c.earlier.map((e, i) => <details key={i} className="text-xs text-slate-500 mt-1"><summary className="cursor-pointer">Wording before {showDay(e.at)}</summary><p className="whitespace-pre-wrap mt-1">{e.notes}</p></details>)}
            {c.actions.map(a => <label key={a.id} className="flex items-start gap-2 text-sm text-slate-700 mt-1.5"><input type="checkbox" className="mt-1" checked={a.done} disabled={!edits || busy} onChange={() => run(() => api.checkinAction(id, c.id, a.id, { done: !a.done, v: c._v }))} /><span>{a.text} <span className="text-xs text-slate-500">({a.who === 'employee' ? (mine ? 'you' : person.name) : (manager ? 'you' : 'line manager')})</span></span></label>)}
            {c.employeeView && <p className="mt-2 rounded-lg bg-slate-50 px-3 py-2 text-sm text-slate-700"><span className="font-medium">{mine ? 'Your view' : 'Their view'}:</span> {c.employeeView.text}</p>}
            <div className="flex gap-4 mt-2">
              {mine && <Link onClick={() => setForm({ title: 'Add your view', initial: { text: c.employeeView?.text }, fields: [{ k: 'text', label: 'Your view', type: 'area', max: 1000, rows: 5, hint: 'Leave it empty to remove it.' }], save: f => api.checkinView(id, c.id, { text: f.text, v: c._v }) })}>{c.employeeView ? 'Change your view' : 'Add your view'}</Link>}
              {manager && <Link onClick={() => setCheckin(c)}>Change</Link>}
            </div>
          </li>))}</ul>
      </Card>

      <Card title="What is expected in this role" hint="Written by the school.">
        {person.jobDescription && <p className="text-sm text-slate-700 whitespace-pre-wrap mb-3">{person.jobDescription}</p>}
        {!expectations.length && !person.jobDescription && <Empty>The school has not published expectations for this role yet.</Empty>}
        {expectations.map(f => <div key={f.id} className="mb-3">{f.areas.map(a => <div key={a.id} className="mb-3"><h4 className="text-sm font-medium text-slate-900">{a.name}</h4>
          <ul className="mt-1 space-y-1">{a.items.map(i => <li key={i.id} className="text-sm text-slate-700">{i.title}{i.outcome && <span className="text-slate-500">. {i.outcome}</span>} <span className="text-xs text-slate-500">({EXPECTED[i.kind]})</span></li>)}</ul></div>)}</div>)}
      </Card>

      {form && <FormPanel {...form} onClose={() => setForm(null)} onSaved={take} />}
      {checkin && <CheckinPanel id={id} row={checkin} name={person.name} onClose={() => setCheckin(null)} onSaved={take} />}
    </div>
  );
}

function CheckinPanel({ id, row, name, onClose, onSaved }) {
  const { toast } = useToast();
  const [f, setF] = useState({ date: row.status === 'held' ? row.date : localDay(), notes: row.notes ?? '', actions: row.actions ?? [] });
  const setAction = (i, p) => setF(x => ({ ...x, actions: x.actions.map((a, n) => (n === i ? { ...a, ...p } : a)) }));
  const m = useMutation({
    mutationFn: () => { const body = { status: 'held', date: f.date, notes: f.notes, actions: f.actions.filter(a => a.text.trim()) }; return row.id ? api.changeCheckin(id, row.id, { ...body, v: row._v }) : api.addCheckin(id, body); },
    onSuccess: r => { toast.success('Saved'); onSaved(r); onClose(); },
  });
  return (
    <Panel title="Write up a check-in" onClose={onClose} onSubmit={() => m.mutate()} saving={m.isPending} problem={m.isError ? m.error?.message ?? 'That could not be saved.' : null}>
      <p className="text-sm text-slate-600">{name} can read this. Start with what is going well.</p>
      <Field label="When you spoke"><input type="date" required max={localDay()} value={f.date} onChange={e => setF(x => ({ ...x, date: e.target.value }))} className={inputCls} /></Field>
      <Field label="What you talked about"><textarea rows={6} required maxLength={2000} value={f.notes} onChange={e => setF(x => ({ ...x, notes: e.target.value }))} className={inputCls} /></Field>
      <div className="space-y-2">
        <p className="text-xs font-medium text-slate-700">Agreed actions (optional)</p>
        {f.actions.map((a, i) => <div key={a.id ?? `n${i}`} className="flex gap-2">
          <input aria-label="Action" maxLength={300} value={a.text} onChange={e => setAction(i, { text: e.target.value })} className={inputCls} />
          <select aria-label="Who will do it" value={a.who} onChange={e => setAction(i, { who: e.target.value })} className={`${inputCls} !w-32`}><option value="employee">Them</option><option value="manager">Me</option></select>
          <button type="button" aria-label="Remove action" onClick={() => setF(x => ({ ...x, actions: x.actions.filter((_, n) => n !== i) }))} className="text-slate-500 px-1">×</button></div>)}
        <Link onClick={() => setF(x => ({ ...x, actions: [...x.actions, { text: '', who: 'employee', done: false }] }))}>Add an action</Link>
      </div>
    </Panel>
  );
}
