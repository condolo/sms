/* ============================================================
   StudentDaysView — each student's lessons and free lessons a day (v5.356.0)
   Follows a student's own day: their stream's and class's lessons, and only
   the options they are enrolled in. Says why a student has too many free
   lessons, and lists who is free at each time so someone can look after them.
   Data: GET /api/timetable/student-days (the draft), or
         GET /api/timetable/generate/runs/:id/students (a generated timetable)
         — server/utils/student-free-lessons.js
   Props: runId  a generated timetable to look at; without it, the draft
   ============================================================ */
import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Loader2, CheckCircle2, AlertTriangle } from 'lucide-react';
import { timetable as ttApi } from '@/api/client.js';
import { DAY_SHORT } from '../constants.js';

const many = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const where = s => [s.className, s.streamName].filter(Boolean).join(' ');

function DayCell({ day, limit }) {
  const tone = day.free > limit ? 'bg-amber-50 border-amber-200 text-amber-900' : 'bg-emerald-50 border-emerald-200 text-emerald-900';
  return (
    <span className={`inline-block rounded-md border px-2 py-0.5 whitespace-nowrap ${tone}`}>
      <strong>{day.lessons}</strong>{day.free > 0 && <span className="opacity-75"> · {day.free} free</span>}
    </span>
  );
}

export default function StudentDaysView({ runId = null }) {
  const [cls, setCls] = useState('');
  const [onlyOver, setOnlyOver] = useState(false);
  const [show, setShow] = useState('students');   // 'students' | 'study'

  const { data, isLoading, error } = useQuery({
    queryKey: runId ? ['timetable', 'generator', 'run-students', runId] : ['timetable', 'student-days'],
    queryFn: () => (runId ? ttApi.generator.runStudents(runId) : ttApi.studentDays()).then(r => r.data),
  });
  const classes = useMemo(() => [...new Set((data?.students ?? []).map(s => s.className))], [data]);
  if (isLoading) return <p className="text-sm text-slate-400 flex items-center gap-2"><Loader2 size={14} className="animate-spin" /> Counting each student&apos;s lessons…</p>;
  if (error) return <p className="text-sm text-red-600">{error.message}</p>;

  const { limit, days, notCounted, classesWithoutLessons } = data;
  const inClass = data.students.filter(s => !cls || s.className === cls);
  const over = inClass.filter(s => s.over);
  const rows = onlyOver ? over : inClass;
  const study = data.study.map(t => ({ ...t, students: t.students.filter(s => !cls || s.className === cls) })).filter(t => t.students.length);
  const left = [notCounted.partTime ? `${notCounted.partTime} part-time` : '', notCounted.atHome ? `${notCounted.atHome} virtual or homeschool` : ''].filter(Boolean);

  return (
    <div className="bg-white border border-slate-200 rounded-xl">
      <div className="p-4 sm:p-5 space-y-3 border-b border-slate-100">
        <div>
          <h2 className="text-sm font-semibold text-slate-900">Student days</h2>
          <p className="text-xs text-slate-500 mt-0.5">
            The lessons each student attends on {runId ? 'this generated timetable' : 'the draft timetable'}, from their class, stream and enrolled subjects.
            {data.ruleOn
              ? ` Your rule: at most ${many(limit, 'free lesson')} a day.`
              : ` Checked against ${many(limit, 'free lesson')} a day. The rule is off, so the generator does not follow it yet: turn it on under Days & rules.`}
          </p>
        </div>
        {data.students.length > 0 && (
          <p className={`text-sm flex items-start gap-1.5 ${over.length ? 'text-amber-800' : 'text-emerald-700'}`}>
            {over.length ? <AlertTriangle size={15} className="mt-0.5 shrink-0" /> : <CheckCircle2 size={15} className="mt-0.5 shrink-0" />}
            {over.length
              ? `${over.length} of ${many(inClass.length, 'student')} ${over.length === 1 ? 'has' : 'have'} more than ${many(limit, 'free lesson')} on some days.`
              : `No student has more than ${many(limit, 'free lesson')} on any day.`}
          </p>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex rounded-lg border border-slate-200 p-0.5 bg-slate-50">
            {[['students', 'By student'], ['study', 'Who is free when']].map(([id, label]) => (
              <button key={id} type="button" onClick={() => setShow(id)} aria-pressed={show === id}
                className={`text-xs font-medium px-3 py-1.5 rounded-md ${show === id ? 'bg-white shadow-sm text-slate-900' : 'text-slate-500'}`}>{label}</button>
            ))}
          </div>
          <select value={cls} onChange={e => setCls(e.target.value)} aria-label="Class"
            className="text-xs px-3 py-1.5 rounded-lg border border-slate-200 bg-white text-slate-700">
            <option value="">All classes</option>
            {classes.map(c => <option key={c} value={c}>{c}</option>)}
          </select>
          {show === 'students' && (
            <label className="flex items-center gap-1.5 text-xs text-slate-600 cursor-pointer">
              <input type="checkbox" checked={onlyOver} onChange={e => setOnlyOver(e.target.checked)} className="rounded border-slate-300" />
              Only students with too many free lessons
            </label>
          )}
        </div>
        {(left.length > 0 || classesWithoutLessons.length > 0 || data.namesHidden) && (
          <p className="text-[11px] text-slate-500">
            {left.length > 0 && `Students not counted: ${left.join(', ')}. `}
            {classesWithoutLessons.length > 0 && `No lessons yet: ${classesWithoutLessons.join(', ')}. `}
            {data.namesHidden && 'Names are hidden because your role cannot view students.'}
          </p>
        )}
      </div>

      {data.students.length === 0 ? (
        <p className="p-5 text-sm text-slate-500">No class with students has lessons here yet.</p>
      ) : show === 'students' ? (
        rows.length === 0 ? <p className="p-5 text-sm text-slate-500">Nobody to show.</p> : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="bg-slate-50 text-left text-slate-500">
                <tr>
                  <th className="px-4 py-2 font-semibold">Student</th>
                  {days.map(d => <th key={d} className="px-2 py-2 font-semibold">{DAY_SHORT[d] ?? d}</th>)}
                  <th className="px-2 py-2 font-semibold whitespace-nowrap">Lessons a week</th>
                  <th className="px-4 py-2 font-semibold min-w-[16rem]">Why</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {rows.map(s => (
                  <tr key={s.id} className="align-top">
                    <td className="px-4 py-2"><p className="font-medium text-slate-800">{s.name}</p><p className="text-[11px] text-slate-400">{where(s)}</p></td>
                    {days.map(d => <td key={d} className="px-2 py-2"><DayCell day={s.days[d]} limit={limit} /></td>)}
                    <td className="px-2 py-2 text-slate-700 whitespace-nowrap">{s.week}{s.week < s.need && <span className="text-slate-400"> of {s.need} needed</span>}</td>
                    <td className="px-4 py-2 text-slate-600">{s.reasons.map((r, i) => <p key={i}>{r}.</p>)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )
      ) : (
        <div className="p-4 sm:p-5 space-y-4">
          <p className="text-xs text-slate-500">
            {data.ruleOn ? 'Students and parents see these periods as Private study once the timetable is published. ' : ''}
            Use the list to decide who looks after them; that teacher is not recorded here.
          </p>
          {study.length === 0 && <p className="text-sm text-slate-500">Nobody is free during lesson time.</p>}
          {days.filter(d => study.some(t => t.day === d)).map(d => (
            <section key={d}>
              <h3 className="text-xs font-semibold text-slate-700 mb-1.5">{DAY_SHORT[d] ?? d}</h3>
              <ul className="divide-y divide-slate-100 border border-slate-200 rounded-lg">
                {study.filter(t => t.day === d).map(t => (
                  <li key={`${t.start}-${t.end}`} className="px-3 py-2 text-xs flex flex-col sm:flex-row sm:gap-3">
                    <span className="text-slate-500 whitespace-nowrap sm:w-40 shrink-0">{t.start}–{t.end} · {many(t.students.length, 'student')}</span>
                    <span className="text-slate-700">{data.namesHidden
                      ? [...new Set(t.students.map(where))].join(', ')
                      : t.students.map(s => `${s.name} (${where(s)})`).join(', ')}</span>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      )}
    </div>
  );
}
