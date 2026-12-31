/* ============================================================
   PartTimeSessionsList — read-only list of part-time sessions (v5.338.0)
   Used on a learner's Timetable tab and on a teacher's own timetable.
   Props: sessions [], showTeacher bool, showLearners bool, title string
   ============================================================ */
import { Clock } from 'lucide-react';

const ORDER = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
const title = d => d.charAt(0).toUpperCase() + d.slice(1);

export default function PartTimeSessionsList({ sessions = [], showTeacher = true, showLearners = false, heading = 'Part-time sessions' }) {
  if (!sessions.length) return null;
  const sorted = [...sessions].sort((a, b) => ORDER.indexOf(a.day) - ORDER.indexOf(b.day) || a.startTime.localeCompare(b.startTime));
  return (
    <div className="bg-white border border-indigo-100 rounded-xl overflow-hidden">
      <div className="px-4 py-2 bg-indigo-50/60 border-b border-indigo-100 flex items-center gap-2">
        <Clock size={12} className="text-indigo-500" />
        <h3 className="text-xs font-semibold text-indigo-800 uppercase tracking-wider">{heading}</h3>
      </div>
      <ul className="divide-y divide-slate-50">
        {sorted.map(s => (
          <li key={s.id} className="px-4 py-2.5 flex items-start gap-3 text-sm">
            <div className="w-28 shrink-0">
              <p className="text-xs font-semibold text-slate-700">{s.repeat === 'once' ? s.date : `${title(s.day)}s`}</p>
              <p className="text-[11px] text-slate-500">{s.startTime}–{s.endTime}</p>
            </div>
            <div className="min-w-0">
              <p className="font-medium text-slate-800">{s.subjectName}{showTeacher && s.teacherName ? <span className="font-normal text-slate-400"> · {s.teacherName}</span> : null}</p>
              {showLearners && <p className="text-xs text-slate-500">{(s.learners || []).map(l => l.name).join(', ')}</p>}
              <p className="text-[11px] text-slate-400">
                {s.repeat === 'weekly' ? `From ${s.startDate}${s.endDate ? ` to ${s.endDate}` : ''}` : 'Once'}{s.room ? ` · ${s.room}` : ''}
              </p>
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}
