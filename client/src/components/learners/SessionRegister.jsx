/* ============================================================
   SessionRegister — mark part-time sessions for one day (v5.339.0)
   Each learner: Present / Late / Absent / Excused. Saved per session
   (PUT /api/part-time-sessions/:id/marks). Billing (step 3) uses these:
   Present and Late are billed, Absent is not, Excused is not once
   confirmed, and an unmarked session is held for review.
   Props: mode 'mine' (the signed-in teacher's sessions) | 'all' (managers)
   ============================================================ */
import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, Loader2, ClipboardCheck } from 'lucide-react';
import { partTimeSessions as sessionsApi } from '@/api/client.js';

const STATUSES = [
  { key: 'present', label: 'Present', on: 'bg-emerald-600 text-white border-emerald-600' },
  { key: 'late',    label: 'Late',    on: 'bg-amber-500 text-white border-amber-500' },
  { key: 'absent',  label: 'Absent',  on: 'bg-rose-600 text-white border-rose-600' },
  { key: 'excused', label: 'Excused', on: 'bg-slate-700 text-white border-slate-700' },
];

// Today in the browser's own time zone, as YYYY-MM-DD.
const localToday = () => { const d = new Date(); return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10); };

function SessionCard({ session, date, onSaved }) {
  const qc = useQueryClient();
  const initial = () => Object.fromEntries(session.learners.map(l => [l.id, l.mark?.status ?? null]));
  const [marks, setMarks] = useState(initial);
  const [error, setError] = useState('');
  useEffect(() => { setMarks(initial()); setError(''); }, [session.id, date]); // eslint-disable-line react-hooks/exhaustive-deps

  const changed = session.learners.some(l => (l.mark?.status ?? null) !== marks[l.id]);
  const allMarked = session.learners.every(l => marks[l.id]);
  const save = useMutation({
    mutationFn: () => sessionsApi.saveMarks(session.id, date, session.learners.filter(l => marks[l.id]).map(l => ({ studentId: l.id, status: marks[l.id] }))),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['part-time-sessions'] }); onSaved?.(); },
    onError: err => setError(err?.message || 'Could not save the marks.'),
  });

  return (
    <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
      <div className="px-4 py-2.5 bg-slate-50 border-b border-slate-100 flex items-center justify-between gap-3 flex-wrap">
        <div>
          <p className="text-sm font-semibold text-slate-800">{session.startTime}–{session.endTime} · {session.subjectName}</p>
          <p className="text-[11px] text-slate-500">{session.teacherName}{session.room ? ` · ${session.room}` : ''}</p>
        </div>
        {session.learners.every(l => l.mark) && !changed && (
          <span className="flex items-center gap-1 text-[11px] font-medium text-emerald-700"><CheckCircle2 size={12} /> Marked</span>
        )}
      </div>
      <ul className="divide-y divide-slate-50">
        {session.learners.map(l => (
          <li key={l.id} className="px-4 py-2 flex items-center justify-between gap-3 flex-wrap">
            <span className="text-sm text-slate-700">{l.name}</span>
            <div className="flex gap-1" role="group" aria-label={`Mark ${l.name}`}>
              {STATUSES.map(s => (
                <button key={s.key} type="button" aria-pressed={marks[l.id] === s.key}
                  onClick={() => { setMarks(m => ({ ...m, [l.id]: s.key })); setError(''); }}
                  className={`px-2.5 py-1 text-[11px] font-semibold rounded-md border transition ${marks[l.id] === s.key ? s.on : 'bg-white text-slate-500 border-slate-200 hover:border-slate-400'}`}>
                  {s.label}
                </button>
              ))}
            </div>
          </li>
        ))}
      </ul>
      <div className="px-4 py-2.5 border-t border-slate-100 flex items-center justify-between gap-3">
        <p className="text-[11px] text-slate-400">
          {marks && Object.values(marks).includes('excused') ? 'Excused is not billed once the office confirms it.' : allMarked ? '' : 'Unmarked learners are held for review before billing.'}
        </p>
        <div className="flex items-center gap-2">
          {error && <span className="text-[11px] text-red-600">{error}</span>}
          <button onClick={() => save.mutate()} disabled={!changed || save.isPending || !Object.values(marks).some(Boolean)}
            className="flex items-center gap-1.5 bg-slate-900 hover:bg-slate-800 disabled:opacity-40 text-white text-xs font-medium px-3 py-1.5 rounded-lg">
            {save.isPending && <Loader2 size={12} className="animate-spin" />} Save marks
          </button>
        </div>
      </div>
    </div>
  );
}

export default function SessionRegister({ mode = 'mine' }) {
  const [date, setDate] = useState(localToday);
  const { data, isLoading, isError } = useQuery({
    queryKey: ['part-time-sessions', 'day', mode, date],
    queryFn: () => (mode === 'all' ? sessionsApi.day(date) : sessionsApi.myDay(date)),
    staleTime: 15_000,
  });
  const sessions = data?.data ?? [];

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-3 flex-wrap">
        <h3 className="text-sm font-semibold text-slate-800 flex items-center gap-2"><ClipboardCheck size={15} className="text-indigo-500" /> {mode === 'all' ? 'Mark sessions' : 'Mark my part-time sessions'}</h3>
        <input type="date" value={date} max={localToday()} onChange={e => e.target.value && setDate(e.target.value)} aria-label="Date to mark"
          className="text-xs px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white" />
      </div>
      {isLoading ? (
        <p className="text-xs text-slate-400 flex items-center gap-1.5"><Loader2 size={12} className="animate-spin" /> Loading…</p>
      ) : isError ? (
        <p className="text-xs text-red-600">Couldn't load the sessions for this day.</p>
      ) : sessions.length === 0 ? (
        <p className="text-xs text-slate-400">No part-time sessions on this day.</p>
      ) : (
        sessions.map(s => <SessionCard key={`${s.id}|${date}`} session={s} date={date} />)
      )}
    </div>
  );
}
