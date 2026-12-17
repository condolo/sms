/* ============================================================
   Move a stream to its own class (v5.307.0)
   Pick the class → see exactly what will move → confirm.
   The server decides everything shown here (routes/streams.js).
   ============================================================ */
import { useState, useEffect } from 'react';
import { Link } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { X, Loader2, CheckCircle2, AlertTriangle, ArrowRight, Undo2 } from 'lucide-react';
import { classes as classesApi, streams as streamsApi } from '@/api/client.js';

const kids = (n) => `${n} ${n === 1 ? 'child' : 'children'}`;
const INPUT = 'w-full text-sm px-3 py-2 rounded-lg border border-slate-200 bg-white text-slate-800 focus:border-slate-400 focus:outline-none focus:ring-2 focus:ring-slate-900/10';

function Choice({ name, value, options, onChange }) {
  return (
    <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label={name}>
      {options.map(o => (
        <button key={o.key} type="button" role="radio" aria-checked={value === o.key} onClick={() => onChange(o.key)}
          className={`text-xs font-medium px-2.5 py-1.5 rounded-lg border transition ${value === o.key
            ? 'bg-slate-900 border-slate-900 text-white' : 'bg-white border-slate-200 text-slate-600 hover:border-slate-400'}`}>
          {o.label}
        </button>
      ))}
    </div>
  );
}

export function MoveStreamDialog({ stream, cls, onClose }) {
  const qc = useQueryClient();
  const streamId = stream.id ?? stream._id;
  const classId  = cls.id ?? cls._id;
  const [target,  setTarget]  = useState('');          // class id, or 'new'
  const [newName, setNewName] = useState('');
  const [choices, setChoices] = useState({ assignments: {} });
  const [plan,    setPlan]    = useState(null);
  const [done,    setDone]    = useState(null);

  const { data: classData, isLoading: loadingClasses, isError: classesFailed } = useQuery({
    queryKey: ['classes', 'move-targets'],
    queryFn:  () => classesApi.list({ limit: 500, status: 'active' }),
    staleTime: 0,
  });
  const targets = (classData?.data ?? []).filter(c => (c.id ?? c._id) !== classId && (c.sectionKey ?? '') === (cls.sectionKey ?? ''));

  const body = (c = choices) => ({ ...(target === 'new' ? { newClassName: newName.trim() } : { targetClassId: target }), choices: c });
  const preview = useMutation({
    mutationFn: (c) => streamsApi.movePreview(streamId, body(c)),
    onSuccess:  (res) => setPlan(res.data),
    onError:    () => setPlan(null),
  });
  const move = useMutation({
    mutationFn: () => streamsApi.moveToClass(streamId, { ...body(), token: plan.token }),
    onSuccess:  (res) => { setDone(res.data); qc.invalidateQueries(); },
  });
  const busy = preview.isPending || move.isPending;
  const ready = target && (target !== 'new' || newName.trim());

  const choose = (next) => { setChoices(next); move.reset(); preview.mutate(next); };
  const restart = () => { setPlan(null); setChoices({ assignments: {} }); preview.reset(); move.reset(); };

  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape' && !move.isPending) onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, move.isPending]);

  const assignments = plan?.questions.filter(q => q.type === 'assignment') ?? [];
  const people      = plan?.questions.filter(q => q.type !== 'assignment') ?? [];

  return (
    <>
      <div className="fixed inset-0 bg-slate-900/40 backdrop-blur-sm z-40" onClick={() => !move.isPending && onClose()} />
      <div className="fixed inset-0 z-50 flex items-center justify-center p-4 pointer-events-none">
        <div role="dialog" aria-modal="true" aria-labelledby="move-stream-title"
          className="pointer-events-auto bg-white rounded-2xl shadow-xl w-full max-w-xl max-h-[90vh] flex flex-col">
          <div className="flex items-start justify-between gap-3 px-6 py-5 border-b border-slate-100">
            <div>
              <h2 id="move-stream-title" className="text-base font-semibold text-slate-900">Move {stream.name} to its own class</h2>
              <p className="text-xs text-slate-500 mt-0.5">The children move from {cls.name} with this year's registers, marks, comments and indicators.</p>
            </div>
            <button onClick={onClose} disabled={move.isPending} aria-label="Close" className="text-slate-400 hover:text-slate-600 p-1 rounded-lg hover:bg-slate-100 transition disabled:opacity-40"><X size={18} /></button>
          </div>

          <div className="flex-1 overflow-y-auto px-6 py-5 space-y-5">
            {done ? (
              <div className="space-y-3 text-sm text-slate-700">
                <p className="flex items-center gap-2 font-medium text-emerald-700"><CheckCircle2 size={16} /> {done.streamName} is now in {done.className} with {kids(done.students)}.</p>
                <p>All totals were checked and match. Ask teachers to refresh their screens before they mark a register or enter marks.</p>
                {done.after.streamsLeft.length === 0 && done.after.childrenLeft === 0 && (
                  <p>{done.from.name} has no children left. You can delete it on the Classes page.</p>
                )}
                <Link to={`/classes/${done.classId}`} onClick={onClose} className="inline-flex items-center gap-1 text-sm font-medium text-violet-600 hover:text-violet-800">Open {done.className} <ArrowRight size={13} /></Link>
              </div>
            ) : !plan ? (
              <div className="space-y-3">
                <label className="block">
                  <span className="text-xs font-medium text-slate-600">Move to</span>
                  <select value={target} onChange={e => { setTarget(e.target.value); preview.reset(); }} disabled={loadingClasses} className={`${INPUT} mt-1`}>
                    <option value="">{loadingClasses ? 'Loading classes…' : 'Choose a class'}</option>
                    {targets.map(c => <option key={c.id ?? c._id} value={c.id ?? c._id}>{c.name}</option>)}
                    <option value="new">A new class…</option>
                  </select>
                </label>
                {classesFailed && <p className="text-xs text-red-600">The classes could not be loaded. Close this and try again.</p>}
                {target === 'new' && (
                  <label className="block">
                    <span className="text-xs font-medium text-slate-600">Name of the new class</span>
                    <input value={newName} onChange={e => { setNewName(e.target.value); preview.reset(); }} maxLength={100} className={`${INPUT} mt-1`} />
                  </label>
                )}
                <p className="text-xs text-slate-500">Classes in the same section as {cls.name} are listed. Nothing moves until you confirm on the next step.</p>
              </div>
            ) : (
              <>
                <div className="flex items-center gap-2 text-sm font-medium text-slate-900">
                  {plan.from.name} {plan.stream.name} <ArrowRight size={14} className="text-slate-400" /> {plan.target.name}
                  {plan.target.isNew && <span className="text-[11px] font-medium text-violet-700 bg-violet-50 px-1.5 py-0.5 rounded">new class</span>}
                </div>

                {plan.blockers.length > 0 && (
                  <div className="rounded-xl border border-red-200 bg-red-50 p-4">
                    <p className="text-sm font-medium text-red-800 flex items-center gap-2"><AlertTriangle size={15} /> Before this can move</p>
                    <ul className="mt-2 space-y-2 text-sm text-red-800">
                      {plan.blockers.map((b, i) => (
                        <li key={i}>{b.message}
                          {b.items?.length > 0 && <span className="block text-xs text-red-700 mt-0.5">{b.items.join('; ')}</span>}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {people.map(q => (
                  <div key={q.id}>
                    <p className="text-sm text-slate-700 mb-1.5">Who is the {q.title} of {plan.target.name}?</p>
                    <Choice name={q.title} value={q.answer} options={q.options} onChange={v => choose({ ...choices, [q.id]: v })} />
                  </div>
                ))}

                {assignments.length > 0 && (
                  <div>
                    <h3 className="text-sm font-medium text-slate-900">Teachers assigned to the whole of {plan.from.name}</h3>
                    <p className="text-xs text-slate-500 mt-0.5">Choose where each one teaches from now on.</p>
                    <ul className="mt-2 divide-y divide-slate-100 border border-slate-200 rounded-xl">
                      {assignments.map(q => (
                        <li key={q.id} className="px-3 py-2.5 space-y-1.5">
                          <p className="text-sm text-slate-800">{q.teacher} · {q.subject}</p>
                          <p className="text-xs text-slate-500">{q.why}</p>
                          <Choice name={`${q.teacher} ${q.subject}`} value={q.answer} onChange={v => choose({ ...choices, assignments: { ...choices.assignments, [q.id]: v } })}
                            options={[{ key: 'move', label: `${plan.target.name} only` }, { key: 'leave', label: `${plan.from.name} only` }, { key: 'copy', label: 'Both' }]} />
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                <div>
                  <h3 className="text-sm font-medium text-slate-900">What moves</h3>
                  <dl className="mt-2 divide-y divide-slate-100 border border-slate-200 rounded-xl text-sm">
                    <div className="px-3 py-2">
                      <div className="flex justify-between gap-3"><dt className="text-slate-600">Children</dt><dd className="font-medium text-slate-900 tabular-nums">{plan.students.total}</dd></div>
                      {plan.students.total > 0 && <p className="text-xs text-slate-500 mt-0.5">{plan.students.names.join(', ')}</p>}
                    </div>
                    {plan.sections.map(s => (
                      <div key={s.key} className="px-3 py-2">
                        <div className="flex justify-between gap-3"><dt className="text-slate-600">{s.label}</dt><dd className="font-medium text-slate-900 tabular-nums">{s.count.toLocaleString()}</dd></div>
                        {s.detail && <p className="text-xs text-slate-500 mt-0.5">{s.detail}</p>}
                      </div>
                    ))}
                  </dl>
                </div>

                {plan.notices.length > 0 && <ul className="space-y-1.5 text-xs text-slate-600 list-disc pl-4">{plan.notices.map((n, i) => <li key={i}>{n}</li>)}</ul>}
                {plan.canMove && <p className="text-xs text-slate-600">Do this when no one is marking a register or entering marks. A copy for undoing is saved first. If any total does not match, nothing is moved.</p>}
              </>
            )}

            {!done && (preview.isError || move.isError) && (
              <p role="alert" className="text-sm text-red-700 bg-red-50 border border-red-200 rounded-lg px-3 py-2">{(move.error ?? preview.error)?.message ?? 'Something went wrong. Nothing was moved.'}</p>
            )}
          </div>

          <div className="px-6 py-4 border-t border-slate-100 flex items-center justify-end gap-3">
            {done ? (
              <button onClick={onClose} className="bg-slate-900 hover:bg-slate-800 text-white text-sm font-medium px-4 py-2 rounded-lg">Done</button>
            ) : plan ? (
              <>
                <button onClick={restart} disabled={busy} className="px-4 py-2 text-sm font-medium text-slate-600 hover:text-slate-800 disabled:opacity-50">Back</button>
                {!plan.canMove || move.isError ? (
                  <button onClick={() => choose(choices)} disabled={busy} className="flex items-center gap-2 border border-slate-200 hover:border-slate-400 text-slate-700 text-sm font-medium px-4 py-2 rounded-lg disabled:opacity-50">
                    {busy && <Loader2 size={13} className="animate-spin" />} Check again
                  </button>
                ) : (
                  <button onClick={() => move.mutate()} disabled={busy} className="flex items-center gap-2 bg-slate-900 hover:bg-slate-800 text-white text-sm font-medium px-4 py-2 rounded-lg disabled:opacity-50">
                    {busy && <Loader2 size={13} className="animate-spin" />} {move.isPending ? 'Moving, keep this page open…' : `Move ${kids(plan.students.total)} to ${plan.target.name}`}
                  </button>
                )}
              </>
            ) : (
              <>
                <button onClick={onClose} className="px-4 py-2 text-sm font-medium text-slate-600 hover:text-slate-800">Cancel</button>
                <button onClick={() => preview.mutate(choices)} disabled={!ready || busy} className="flex items-center gap-2 bg-slate-900 hover:bg-slate-800 text-white text-sm font-medium px-4 py-2 rounded-lg disabled:opacity-50">
                  {busy && <Loader2 size={13} className="animate-spin" />} See what moves
                </button>
              </>
            )}
          </div>
        </div>
      </div>
    </>
  );
}

/* The last moves from or to this class, the newest with Undo. */
export function useStreamMoves(classId, enabled) {
  const { data } = useQuery({
    queryKey: ['stream-moves', classId],
    queryFn:  () => streamsApi.moves({ classId }),
    staleTime: 60_000,
    enabled:  enabled && !!classId,
  });
  return data?.data ?? [];
}

export function StreamMoves({ moves }) {
  const qc = useQueryClient();
  const [confirming, setConfirming] = useState(null);
  const undo = useMutation({
    mutationFn: (id) => streamsApi.undoMove(id),
    onSuccess:  () => { setConfirming(null); qc.invalidateQueries(); },
  });
  if (!moves.length) return null;
  const newest = moves.find(m => m.status === 'done')?.id;
  const when = (v) => new Date(v).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });

  return (
    <section className="mt-6 bg-white rounded-xl border border-slate-200 px-5 py-4">
      <h2 className="text-sm font-semibold text-slate-900">Streams moved</h2>
      <ul className="mt-2 space-y-2 text-sm text-slate-600">
        {moves.map(m => (
          <li key={m.id}>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <span>{m.streamName}: {m.fromClassName} to {m.toClassName}, {kids(m.studentCount)}. {when(m.doneAt)}{m.startedByName ? `, ${m.startedByName}` : ''}.</span>
              {m.status === 'undone' && <span className="text-xs text-slate-500">Undone {when(m.undoneAt)}{m.undoneByName ? `, ${m.undoneByName}` : ''}</span>}
              {m.id === newest && confirming !== m.id && (
                <button onClick={() => { undo.reset(); setConfirming(m.id); }} className="inline-flex items-center gap-1 text-xs font-medium text-violet-600 hover:text-violet-800"><Undo2 size={12} /> Undo</button>
              )}
            </div>
            {confirming === m.id && (
              <div className="mt-2 rounded-lg bg-slate-50 border border-slate-200 px-3 py-2.5 space-y-2">
                <p className="text-xs text-slate-600">Put {m.streamName} and its records back in {m.fromClassName}? This is only possible while nothing new has been saved in {m.toClassName}.</p>
                {undo.isError && <p role="alert" className="text-xs text-red-700">{undo.error?.message ?? 'Could not undo. Nothing was changed.'}</p>}
                <div className="flex gap-3">
                  <button onClick={() => undo.mutate(m.id)} disabled={undo.isPending} className="inline-flex items-center gap-1.5 text-xs font-medium bg-slate-900 text-white px-3 py-1.5 rounded-lg disabled:opacity-50">{undo.isPending && <Loader2 size={11} className="animate-spin" />} Put back</button>
                  <button onClick={() => setConfirming(null)} disabled={undo.isPending} className="text-xs font-medium text-slate-600">Cancel</button>
                </div>
              </div>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
