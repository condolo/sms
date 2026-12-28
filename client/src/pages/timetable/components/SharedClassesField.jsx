/* ============================================================
   SharedClassesField — "Also for other classes" on a lesson (v5.321.0)
   One lesson taught by one teacher to several classes, e.g. Year 12 and
   Year 13 Pure Maths. Props:
     classId   string  — the class whose timetable is open (never offered)
     subjectId string  — only classes with this subject are offered, when known
     value     [{ classId, streamIds: [] }]   (no streams = the whole class)
     onChange  fn(value)
   ============================================================ */
import { useQuery } from '@tanstack/react-query';
import { X } from 'lucide-react';
import { classes as classesApi, classSubjects, streams as streamsApi } from '@/api/client.js';
import { FField, iCls } from './TimetablePrimitives.jsx';

const MAX_OTHERS = 9;   // ten classes in one lesson, as on the server

function ClassRow({ entry, name, onChange, onRemove }) {
  const { data } = useQuery({
    queryKey: ['streams', entry.classId],
    queryFn:  () => streamsApi.list({ classId: entry.classId, status: 'active' }),
    staleTime: 5 * 60_000,
  });
  const streamList = data?.data ?? [];
  const toggle = id => onChange({ ...entry, streamIds: entry.streamIds.includes(id) ? entry.streamIds.filter(x => x !== id) : [...entry.streamIds, id] });
  return (
    <div className="rounded-lg border border-violet-200 bg-violet-50 px-2.5 py-1.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-violet-900">{name}</span>
        <button type="button" onClick={onRemove} aria-label={`Remove ${name}`} title={`Remove ${name}`} className="p-0.5 rounded-full text-violet-700 hover:bg-violet-100"><X size={12} /></button>
      </div>
      {streamList.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 mt-1">
          <span className="text-[11px] text-violet-800">{entry.streamIds.length ? 'Only:' : 'Whole class. Or only:'}</span>
          {streamList.map(s => {
            const id = s.id ?? s._id;
            const on = entry.streamIds.includes(id);
            return (
              <label key={id} className={`flex items-center px-2 py-0.5 rounded-full border text-[11px] cursor-pointer ${on ? 'bg-violet-600 text-white border-violet-600' : 'bg-white text-slate-600 border-slate-300'}`}>
                <input type="checkbox" className="sr-only" checked={on} onChange={() => toggle(id)} />
                {s.name}
              </label>
            );
          })}
        </div>
      )}
    </div>
  );
}

export default function SharedClassesField({ classId, subjectId, value, onChange }) {
  const { data: classesData } = useQuery({
    queryKey: ['classes', 'list'],
    queryFn:  () => classesApi.list({ limit: 200, status: 'active' }),
    staleTime: 5 * 60_000,
  });
  const { data: linkData } = useQuery({
    queryKey: ['class-subjects', 'by-subject', subjectId],
    queryFn:  () => classSubjects.list({ subjectId }),
    staleTime: 5 * 60_000,
    enabled:  !!subjectId,
  });
  const key = c => c.id ?? String(c._id);
  const all = classesData?.data ?? [];
  const nameOf = id => all.find(c => key(c) === id || String(c._id) === id)?.name ?? id;
  const teaches = subjectId ? new Set((linkData?.data ?? []).map(l => String(l.classId))) : null;
  const options = all
    .filter(c => key(c) !== classId && !value.some(v => v.classId === key(c)) && (!teaches || teaches.has(String(c.id)) || teaches.has(String(c._id))))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));

  return (
    <FField label="Also for other classes (optional)">
      <div className="space-y-1.5">
        {value.map(v => (
          <ClassRow key={v.classId} entry={v} name={nameOf(v.classId)}
            onChange={next => onChange(value.map(x => (x.classId === v.classId ? next : x)))}
            onRemove={() => onChange(value.filter(x => x.classId !== v.classId))} />
        ))}
        {value.length < MAX_OTHERS && (options.length > 0 || !value.length) && (
          <select aria-label="Add another class to this lesson" value="" className={iCls()} disabled={!options.length}
            onChange={e => { if (e.target.value) onChange([...value, { classId: e.target.value, streamIds: [] }]); }}>
            <option value="">{options.length ? 'Add a class…' : 'No other class has this subject'}</option>
            {options.map(c => <option key={key(c)} value={key(c)}>{c.name}</option>)}
          </select>
        )}
      </div>
      <p className="text-[11px] text-slate-400 mt-1">
        One lesson for all of them: same teacher, time and room, counted once for the teacher. It shows on every class&apos;s timetable, and each class keeps its own register and marks.
      </p>
    </FField>
  );
}
