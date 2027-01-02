/* ============================================================
   SessionsView — part-timers' own sessions (v5.338.0)
   For schools with Regular and part-time learners switched on. A session
   is one teacher, a subject, one or more part-time learners, at any time
   on any day (evenings and weekends included), weekly or one-off.
   Clash checks run on the server (routes/part-time-sessions.js): the same
   teacher, learner or room twice at once is refused; a session outside a
   learner's own hours is saved with a warning.
   Props: teachers [], rooms [], canEdit bool
   ============================================================ */
import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus, Pencil, Trash2, X, Loader2, AlertTriangle, Clock, Users } from 'lucide-react';
import {
  partTimeSessions as sessionsApi,
  students as studentsApi,
  subjects as subjectsApi,
} from '@/api/client.js';
import StaffOptions from '@/components/StaffOptions.jsx';
import SessionRegister from '@/components/learners/SessionRegister.jsx';

const DAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
const title = d => d.charAt(0).toUpperCase() + d.slice(1);
const today = () => new Date().toISOString().slice(0, 10);
const teacherValue = t => t.id ?? String(t._id);
const teacherName = t => [t.title, t.firstName, t.lastName].filter(Boolean).join(' ');

function whenText(s) {
  if (s.repeat === 'once') return `${s.date} · ${s.startTime}–${s.endTime}`;
  return `Every ${title(s.day)} · ${s.startTime}–${s.endTime} · from ${s.startDate}${s.endDate ? ` to ${s.endDate}` : ''}`;
}

const EMPTY = { subjectId: '', teacherId: '', studentIds: [], repeat: 'weekly', day: 'monday', date: '', startDate: today(), endDate: '', startTime: '17:00', endTime: '18:00', roomId: '', notes: '' };

function SessionForm({ initial, teachers, rooms, learners, subjects, onClose, onSaved }) {
  const [f, setF] = useState(() => initial ? {
    ...EMPTY, ...initial,
    date: initial.date ?? '', startDate: initial.startDate ?? today(), endDate: initial.endDate ?? '',
    roomId: initial.roomId ?? '', notes: initial.notes ?? '',
  } : EMPTY);
  const [error, setError] = useState('');
  const [search, setSearch] = useState('');
  const set = (k, v) => { setF(x => ({ ...x, [k]: v })); setError(''); };
  const toggleLearner = id => set('studentIds', f.studentIds.includes(id) ? f.studentIds.filter(x => x !== id) : [...f.studentIds, id]);
  const shown = learners.filter(l => !search || `${l.firstName} ${l.lastName}`.toLowerCase().includes(search.toLowerCase()));

  const save = useMutation({
    mutationFn: () => {
      const body = {
        subjectId: f.subjectId, teacherId: f.teacherId, studentIds: f.studentIds, repeat: f.repeat,
        startTime: f.startTime, endTime: f.endTime, roomId: f.roomId || null, notes: f.notes || null,
        ...(f.repeat === 'once' ? { date: f.date } : { day: f.day, startDate: f.startDate, endDate: f.endDate || null }),
      };
      return initial ? sessionsApi.update(initial.id, body) : sessionsApi.create(body);
    },
    onSuccess: res => onSaved(res?.data ?? {}),
    onError: err => {
      const details = err?.extra?.error?.details;
      setError(Array.isArray(details) && details.length ? details.join(' ') : (err?.message || 'Could not save the session.'));
    },
  });

  const ready = f.subjectId && f.teacherId && f.studentIds.length && f.startTime && f.endTime && (f.repeat === 'once' ? f.date : f.day && f.startDate);
  const input = 'w-full text-sm px-3 py-2 rounded-lg border border-slate-200 bg-white focus:outline-none focus:ring-2 focus:ring-slate-900/10';
  const label = 'block text-[11px] font-semibold text-slate-500 uppercase tracking-wide mb-1';

  return (
    <>
      <div className="fixed inset-0 bg-slate-900/30 z-40" onClick={onClose} />
      <div role="dialog" aria-label={initial ? 'Edit session' : 'Add session'} className="fixed right-0 top-0 h-full w-full max-w-md bg-white shadow-2xl z-50 flex flex-col">
        <div className="flex items-center justify-between px-5 py-4 border-b border-slate-100">
          <h2 className="text-sm font-semibold text-slate-900">{initial ? 'Edit session' : 'Add part-time session'}</h2>
          <button onClick={onClose} aria-label="Close" className="text-slate-400 hover:text-slate-600 p-1 rounded hover:bg-slate-100"><X size={16} /></button>
        </div>
        <div className="flex-1 overflow-y-auto px-5 py-4 space-y-4">
          <div className="grid grid-cols-2 gap-3">
            <label className="block"><span className={label}>Subject *</span>
              <select value={f.subjectId} onChange={e => set('subjectId', e.target.value)} className={input}>
                <option value="">Choose…</option>
                {subjects.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
              </select>
            </label>
            <label className="block"><span className={label}>Teacher *</span>
              <select value={f.teacherId} onChange={e => set('teacherId', e.target.value)} className={input}>
                <option value="">Choose…</option>
                <StaffOptions staff={teachers} valueOf={teacherValue} labelOf={teacherName} />
              </select>
            </label>
          </div>

          <div>
            <span className={label}>Learners * ({f.studentIds.length} chosen)</span>
            <input value={search} onChange={e => setSearch(e.target.value)} placeholder="Search part-time learners…" className={`${input} mb-2`} />
            <div className="max-h-44 overflow-y-auto border border-slate-200 rounded-lg divide-y divide-slate-50">
              {shown.length === 0 && <p className="px-3 py-3 text-xs text-slate-400">No part-time learners found. Mark a student as Part-time on their profile first.</p>}
              {shown.map(l => (
                <label key={l.id} className="flex items-center gap-2 px-3 py-1.5 text-sm cursor-pointer hover:bg-slate-50">
                  <input type="checkbox" checked={f.studentIds.includes(l.id)} onChange={() => toggleLearner(l.id)} className="rounded border-slate-300" />
                  <span className="text-slate-700">{l.firstName} {l.lastName}</span>
                  {l.className && <span className="text-[11px] text-slate-400">{l.className}</span>}
                </label>
              ))}
            </div>
          </div>

          <div>
            <span className={label}>Repeats</span>
            <div className="flex rounded-lg border border-slate-200 p-0.5 w-fit">
              {[['weekly', 'Every week'], ['once', 'Once']].map(([v, t]) => (
                <button key={v} type="button" onClick={() => set('repeat', v)}
                  className={`px-3 py-1 text-xs font-medium rounded-md ${f.repeat === v ? 'bg-slate-900 text-white' : 'text-slate-600 hover:bg-slate-50'}`}>{t}</button>
              ))}
            </div>
          </div>

          {f.repeat === 'weekly' ? (
            <div className="grid grid-cols-3 gap-3">
              <label className="block"><span className={label}>Day *</span>
                <select value={f.day} onChange={e => set('day', e.target.value)} className={input}>
                  {DAYS.map(d => <option key={d} value={d}>{title(d)}</option>)}
                </select>
              </label>
              <label className="block"><span className={label}>From *</span>
                <input type="date" value={f.startDate} onChange={e => set('startDate', e.target.value)} className={input} />
              </label>
              <label className="block"><span className={label}>Until</span>
                <input type="date" value={f.endDate} onChange={e => set('endDate', e.target.value)} className={input} />
              </label>
            </div>
          ) : (
            <label className="block"><span className={label}>Date *</span>
              <input type="date" value={f.date} onChange={e => set('date', e.target.value)} className={input} />
            </label>
          )}

          <div className="grid grid-cols-2 gap-3">
            <label className="block"><span className={label}>Starts *</span>
              <input type="time" value={f.startTime} onChange={e => set('startTime', e.target.value)} className={input} />
            </label>
            <label className="block"><span className={label}>Ends *</span>
              <input type="time" value={f.endTime} onChange={e => set('endTime', e.target.value)} className={input} />
            </label>
          </div>
          <p className="text-[11px] text-slate-400 -mt-2">Any time of day, evenings and weekends included. Not tied to the bell schedule.</p>

          <label className="block"><span className={label}>Room</span>
            <select value={f.roomId} onChange={e => set('roomId', e.target.value)} className={input}>
              <option value="">No room / online</option>
              {rooms.map(r => <option key={r.id ?? r._id} value={r.id ?? r._id}>{r.name}</option>)}
            </select>
          </label>
          <label className="block"><span className={label}>Notes</span>
            <input value={f.notes} onChange={e => set('notes', e.target.value)} maxLength={500} className={input} />
          </label>
          {error && (
            <div className="flex items-start gap-2 text-xs text-red-700 bg-red-50 border border-red-200 rounded-lg px-3 py-2">
              <AlertTriangle size={12} className="shrink-0 mt-0.5" /><span>{error}</span>
            </div>
          )}
        </div>
        <div className="flex items-center justify-end gap-3 px-5 py-3 border-t border-slate-100 bg-slate-50/50">
          <button onClick={onClose} className="px-3 py-1.5 text-sm text-slate-600 hover:text-slate-800">Cancel</button>
          <button onClick={() => save.mutate()} disabled={!ready || save.isPending}
            className="flex items-center gap-1.5 bg-slate-900 hover:bg-slate-800 disabled:opacity-50 text-white text-sm font-medium px-4 py-1.5 rounded-lg">
            {save.isPending && <Loader2 size={13} className="animate-spin" />} Save
          </button>
        </div>
      </div>
    </>
  );
}

function ModeSwitch({ mode, setMode }) {
  return (
    <div className="flex rounded-lg border border-slate-200 bg-white p-0.5 w-fit">
      {[['list', 'Sessions'], ['mark', 'Mark a day']].map(([v, t]) => (
        <button key={v} type="button" onClick={() => setMode(v)}
          className={`px-3 py-1 text-xs font-medium rounded-md ${mode === v ? 'bg-slate-900 text-white' : 'text-slate-600 hover:bg-slate-50'}`}>{t}</button>
      ))}
    </div>
  );
}

export default function SessionsView({ teachers = [], rooms = [], canEdit = false }) {
  const qc = useQueryClient();
  const [teacherFilter, setTeacherFilter] = useState('');
  const [learnerFilter, setLearnerFilter] = useState('');
  const [editing, setEditing] = useState(null);   // null | 'new' | session
  const [notice, setNotice] = useState(null);
  const [mode, setMode] = useState('list');   // list | mark (v5.339.0)

  const { data, isLoading, isError } = useQuery({
    queryKey: ['part-time-sessions', 'all'],
    queryFn: () => sessionsApi.list(),
    staleTime: 30_000,
  });
  const { data: learnersData } = useQuery({
    queryKey: ['students', 'part-time', 'active'],
    queryFn: () => studentsApi.list({ learnerType: 'part_time', status: 'active', limit: 500 }),
    staleTime: 60_000,
  });
  const { data: subjectsData } = useQuery({
    queryKey: ['subjects', 'all'],
    queryFn: () => subjectsApi.list({ limit: 500 }),
    staleTime: 5 * 60_000,
  });
  const learners = learnersData?.data ?? [];
  const subjects = (subjectsData?.data ?? []).filter(s => s.isActive !== false);

  const remove = useMutation({
    mutationFn: id => sessionsApi.remove(id),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['part-time-sessions'] }); setNotice({ type: 'ok', text: 'Session removed.' }); },
    onError: err => setNotice({ type: 'error', text: err?.message || 'Could not remove the session.' }),
  });

  const sessions = (data?.data ?? []).filter(s =>
    (!teacherFilter || s.teacherId === teacherFilter || teachers.find(t => teacherValue(t) === teacherFilter && [t.id, t.userId].includes(s.teacherId)))
    && (!learnerFilter || (s.studentIds || []).includes(learnerFilter)));
  const byDay = useMemo(() => {
    const m = new Map(DAYS.map(d => [d, []]));
    for (const s of sessions) m.get(s.day)?.push(s);
    for (const l of m.values()) l.sort((a, b) => a.startTime.localeCompare(b.startTime));
    return m;
  }, [sessions]);

  const select = 'text-xs px-3 py-1.5 rounded-lg border border-slate-200 bg-white text-slate-700 max-w-xs';

  if (mode === 'mark') return (
    <div className="space-y-4">
      <ModeSwitch mode={mode} setMode={setMode} />
      <SessionRegister mode="all" />
    </div>
  );

  return (
    <div className="space-y-4">
      <ModeSwitch mode={mode} setMode={setMode} />
      <div className="flex items-center gap-2 flex-wrap">
        <select value={teacherFilter} onChange={e => setTeacherFilter(e.target.value)} className={select} aria-label="Filter by teacher">
          <option value="">All teachers</option>
          <StaffOptions staff={teachers} valueOf={teacherValue} labelOf={teacherName} />
        </select>
        <select value={learnerFilter} onChange={e => setLearnerFilter(e.target.value)} className={select} aria-label="Filter by learner">
          <option value="">All part-time learners</option>
          {learners.map(l => <option key={l.id} value={l.id}>{l.firstName} {l.lastName}</option>)}
        </select>
        {canEdit && (
          <button onClick={() => setEditing('new')} className="ml-auto flex items-center gap-1.5 bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold px-3 py-1.5 rounded-lg">
            <Plus size={12} /> Add session
          </button>
        )}
      </div>

      {notice && (
        <div className={`text-xs rounded-lg px-3 py-2 border ${notice.type === 'error' ? 'bg-red-50 border-red-200 text-red-700' : notice.type === 'warn' ? 'bg-amber-50 border-amber-200 text-amber-800' : 'bg-emerald-50 border-emerald-200 text-emerald-800'}`}>
          {notice.text}
          <button onClick={() => setNotice(null)} className="ml-2 opacity-60 hover:opacity-100" aria-label="Dismiss">×</button>
        </div>
      )}

      {isLoading ? (
        <div className="bg-white border border-slate-200 rounded-xl p-10 flex items-center justify-center gap-2 text-sm text-slate-400"><Loader2 size={14} className="animate-spin" /> Loading sessions…</div>
      ) : isError ? (
        <div className="bg-white border border-red-200 rounded-xl p-8 text-center text-sm text-slate-600">Couldn't load the sessions.</div>
      ) : sessions.length === 0 ? (
        <div className="bg-white border border-slate-200 rounded-xl p-12 flex flex-col items-center gap-3 text-center">
          <Clock size={26} className="text-indigo-300" />
          <p className="text-sm font-semibold text-slate-600">No part-time sessions yet</p>
          <p className="text-xs text-slate-400 max-w-md">A session is one teacher and one or more part-time learners, at any time on any day: evenings and weekends included. Add one to get started.</p>
        </div>
      ) : (
        <div className="space-y-3">
          {DAYS.filter(d => byDay.get(d).length).map(d => (
            <div key={d} className="bg-white border border-slate-200 rounded-xl overflow-hidden">
              <div className="px-4 py-2 bg-slate-50 border-b border-slate-100 text-xs font-semibold text-slate-600 uppercase tracking-wider">{title(d)}</div>
              <ul className="divide-y divide-slate-100">
                {byDay.get(d).map(s => (
                  <li key={s.id} className="px-4 py-3 flex items-start gap-3">
                    <div className="w-24 shrink-0 text-xs font-semibold text-slate-700">{s.startTime}–{s.endTime}</div>
                    <div className="flex-1 min-w-0">
                      <p className="text-sm font-medium text-slate-800">{s.subjectName} <span className="text-slate-400 font-normal">· {s.teacherName}</span></p>
                      <p className="text-xs text-slate-500 flex items-center gap-1 mt-0.5"><Users size={11} /> {(s.learners || []).map(l => l.name).join(', ')}</p>
                      <p className="text-[11px] text-slate-400 mt-0.5">{whenText(s)}{s.room ? ` · ${s.room}` : ''}{s.notes ? ` · ${s.notes}` : ''}</p>
                    </div>
                    {canEdit && (
                      <div className="flex items-center gap-1 shrink-0">
                        <button onClick={() => setEditing(s)} className="p-1.5 text-slate-400 hover:text-slate-700 hover:bg-slate-100 rounded-lg" aria-label="Edit session"><Pencil size={13} /></button>
                        <button onClick={() => { if (window.confirm('Remove this session?')) remove.mutate(s.id); }} className="p-1.5 text-slate-400 hover:text-red-500 hover:bg-red-50 rounded-lg" aria-label="Remove session"><Trash2 size={13} /></button>
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      )}

      {editing && (
        <SessionForm
          initial={editing === 'new' ? null : editing}
          teachers={teachers} rooms={rooms} learners={learners} subjects={subjects}
          onClose={() => setEditing(null)}
          onSaved={(r) => {
            setEditing(null);
            qc.invalidateQueries({ queryKey: ['part-time-sessions'] });
            setNotice(r.warnings?.length
              ? { type: 'warn', text: `Saved. Note: ${r.warnings.join(' ')}` }
              : { type: 'ok', text: 'Session saved.' });
          }}
        />
      )}
    </div>
  );
}
