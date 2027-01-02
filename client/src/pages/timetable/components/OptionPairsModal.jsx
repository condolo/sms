/* ============================================================
   OptionPairsModal — which options can run at the same time (v5.351.0)
   View only. GET /api/timetable/option-pairs uses the generator's own rule,
   so nothing here needs saving: it follows enrolments and assignments.
   Props: initialClass  class id to open on ('' = first with options)
          onClose       fn
   ============================================================ */
import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { AlertTriangle, Loader2, X } from 'lucide-react';
import { timetable as ttApi } from '@/api/client.js';

const n = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;

function why(x) {
  if (!x.students?.length) return `${n(x.count, 'student')} take${x.count === 1 ? 's' : ''} both`;
  const shown = x.students.slice(0, 3).join(', ');
  const more = x.count - Math.min(3, x.students.length);
  return `${shown}${more > 0 ? ` and ${more} more` : ''} take${x.count === 1 ? 's' : ''} both`;
}

function Option({ o }) {
  return (
    <li className="rounded-xl border border-slate-200 p-3.5 space-y-2.5">
      <div>
        <p className="text-sm font-semibold text-slate-900">{o.subjectName}</p>
        <p className="text-xs text-slate-600">
          {[n(o.students, 'student'), o.lessons ? `${n(o.lessons, 'lesson')} a week` : 'no lessons a week set', o.teachers.join(', ') || 'no teacher yet'].join(' · ')}
        </p>
      </div>
      {o.together.length > 0 ? (
        <div>
          <p className="text-xs font-medium text-slate-700 mb-1">Can run at the same time as</p>
          <ul className="flex flex-wrap gap-1.5">
            {o.together.map(x => <li key={x.subjectName} className="rounded-md border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-xs text-emerald-800">{x.subjectName}</li>)}
          </ul>
        </div>
      ) : <p className="text-xs text-slate-600">Needs its own period: nothing else can run beside it.</p>}
      {o.sameTeacher.length > 0 && (
        <p className="text-xs text-amber-800">No student takes both, but the same teacher has: {o.sameTeacher.map(x => x.subjectName).join(', ')}.</p>
      )}
      {o.apart.length > 0 && (
        <details className="text-xs text-slate-600">
          <summary className="cursor-pointer text-slate-700 hover:text-slate-900">Why not the other {o.apart.length}</summary>
          <ul className="mt-1.5 space-y-1">
            {o.apart.map(x => <li key={x.subjectName}><span className="font-medium text-slate-800">{x.subjectName}:</span> {why(x)}</li>)}
          </ul>
        </details>
      )}
    </li>
  );
}

export default function OptionPairsModal({ initialClass = '', onClose }) {
  const { data, isLoading, isError, error } = useQuery({ queryKey: ['timetable', 'option-pairs'], queryFn: ttApi.optionPairs, staleTime: 0 });
  const classes = data?.data ?? [];
  const [pick, setPick] = useState(initialClass);
  const c = classes.find(x => x.classId === pick) ?? classes[0];

  useEffect(() => {
    const onKey = e => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div className="absolute inset-0 bg-slate-900/40" onClick={onClose} />
      <div role="dialog" aria-modal="true" aria-labelledby="option-pairs-title" className="relative flex max-h-[90vh] w-full max-w-2xl flex-col rounded-2xl bg-white shadow-xl">
        <div className="flex items-start gap-3 px-5 pt-5 pb-3">
          <div className="flex-1">
            <h2 id="option-pairs-title" className="text-base font-semibold text-slate-900">Options that can run together</h2>
            <p className="mt-1 text-sm text-slate-600">Two options can share a period when no student takes both. Generate uses this automatically.</p>
          </div>
          <button type="button" onClick={onClose} aria-label="Close" className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-800"><X size={18} /></button>
        </div>
        <div className="flex-1 overflow-y-auto px-5 pb-5 space-y-3">
          {isLoading && <p className="flex items-center gap-2 py-6 text-sm text-slate-500"><Loader2 size={14} className="animate-spin" /> Loading options…</p>}
          {isError && <p className="py-6 text-sm text-red-600">{error?.message ?? 'The options did not load. Close this and try again.'}</p>}
          {!isLoading && !isError && !c && <p className="py-6 text-sm text-slate-600">No class has optional subjects with students enrolled yet. Set a subject as optional in Subjects → Curriculum, then enrol its students.</p>}
          {c && (
            <>
              <div className="flex flex-wrap items-center gap-3">
                <select aria-label="Class" value={c.classId} onChange={e => setPick(e.target.value)} className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-sm text-slate-800">
                  {classes.map(x => <option key={x.classId} value={x.classId}>{x.className}</option>)}
                </select>
                <p className="text-sm font-medium text-slate-800">{c.pairs ? `${n(c.pairs, 'pair')} can run together` : 'No options can run together'}</p>
              </div>
              {c.notTaken.length > 0 && (
                <div className="flex gap-2.5 rounded-xl border border-amber-200 bg-amber-50 px-3.5 py-3 text-sm text-amber-900">
                  <AlertTriangle size={16} className="mt-0.5 shrink-0" />
                  <p>
                    <strong>Nobody is enrolled in {c.notTaken.map(x => `${x.subjectName} (${n(x.lessons, 'lesson')} a week)`).join(', ')}.</strong>{' '}
                    {c.notTaken.length === 1 ? 'It is' : 'They are'} kept apart from every other lesson. Enrol the students, or remove the lessons.
                  </p>
                </div>
              )}
              <ul className="space-y-2.5">{c.options.map(o => <Option key={o.subjectName} o={o} />)}</ul>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
