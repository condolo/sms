/* ============================================================
   AllocationView — Subject allocation (v5.273.0)
   One place to see and enter who teaches what: every class × subject in
   the curriculum (one row per stream where the subject is compulsory and
   the class has streams), its teachers, lessons per week, double lessons
   and how many lessons the draft timetable has — plus every active
   teacher, including those with no classes.
   Data:   GET /api/timetable/allocation (server/utils/allocation.js)
   Writes: /api/teaching-assignments. Since v5.274.0 this is the ONE place
           assignments are entered (the Teachers profile tab is view-only);
           "taught together" is linked here too. Changing a teacher updates
           the row in place.
   Props:
     canEdit      bool — show editing controls (the server checks too)
     onOpenClass  fn(classId, streamId) — jump to that class's grid
     initialTeacher  teacher id to filter to on open (link from the Teachers profile)
   ============================================================ */
import { useEffect, useMemo, useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { AlertCircle, AlertTriangle, CalendarPlus, GitBranch, Layers, UserMinus, CheckCircle2, HelpCircle, ArrowUpCircle, UserX, Loader2, Users, Plus, X, Repeat, ChevronDown, ChevronRight, ExternalLink, ArrowRight } from 'lucide-react';
import { timetable as ttApi, teachingAssignments as taApi } from '@/api/client.js';
import OptionPairsModal from './OptionPairsModal.jsx';

const STATUS = {
  no_teacher: { label: 'No teacher',   cls: 'bg-red-50 text-red-700 border-red-200',             Icon: UserX },
  no_target:  { label: 'No lessons/wk', cls: 'bg-amber-50 text-amber-800 border-amber-300',       Icon: HelpCircle },
  short:      { label: 'To place',     cls: 'bg-blue-50 text-blue-700 border-blue-200',          Icon: CalendarPlus },
  over:       { label: 'Too many',     cls: 'bg-sky-50 text-sky-700 border-sky-200',             Icon: ArrowUpCircle },
  needs_stream: { label: 'Needs a stream', cls: 'bg-orange-50 text-orange-800 border-orange-200', Icon: GitBranch },
  done:       { label: 'Done',         cls: 'bg-emerald-50 text-emerald-700 border-emerald-200', Icon: CheckCircle2 },
};
/* Leftover whole-class row: saved before the class had a stream, or before the subject
   was compulsory there. It can only be moved to a stream or removed (v5.282.0). */
const isLeftover = r => r.note === 'whole_class_row_for_streamed_subject';
const looseText = r => `${r.studentsWithoutStream} student${r.studentsWithoutStream === 1 ? '' : 's'} in ${r.className} ${r.studentsWithoutStream === 1 ? 'is' : 'are'} not in a stream yet. A stream teacher doesn't see them. Put them in their stream first (Classes → ${r.className}).`;
const isOpen = r => r.status !== 'done' || r.teacherOnLeave || r.teacherNotCurrent || isLeftover(r);
/* The coloured tiles (v5.326.0): each is a count and a filter in one, and says what
   it means. `rare` tiles show only when there is something in them. */
const FILTERS = [
  { id: 'open',       label: 'Needs attention',  hint: 'Everything that is not finished yet',                  Icon: AlertTriangle, tone: 'indigo',    test: isOpen },
  { id: 'no_teacher', label: 'No teacher',       hint: 'Nobody is assigned to teach it',                       Icon: UserX,         tone: 'red',     test: r => r.status === 'no_teacher' },
  { id: 'no_target',  label: 'No lessons/week',  hint: 'Has a teacher, but not how many lessons a week',       Icon: HelpCircle,    tone: 'amber',   test: r => r.status === 'no_target' },
  { id: 'short',      label: 'To place',         hint: 'Some of its lessons are not on the timetable yet',     Icon: CalendarPlus,  tone: 'blue',    test: r => r.status === 'short' },
  { id: 'over',       label: 'Too many',         hint: 'More lessons on the timetable than it needs',          Icon: ArrowUpCircle, tone: 'sky',     rare: true, test: r => r.status === 'over' },
  { id: 'leftover',   label: 'Needs a stream',   hint: 'Teacher is on the whole class: choose their stream',   Icon: GitBranch,     tone: 'orange',  rare: true, test: isLeftover },
  { id: 'away',       label: 'Teacher away',     hint: 'Teacher is on leave or no longer at the school',       Icon: UserMinus,     tone: 'violet',  rare: true, test: r => r.teacherOnLeave || r.teacherNotCurrent },
  { id: 'done',       label: 'Done',             hint: 'Teacher set and every lesson placed',                  Icon: CheckCircle2,  tone: 'emerald', test: r => !isOpen(r) },
  { id: 'all',        label: 'All subjects',     hint: 'Every subject in every class',                         Icon: Layers,        tone: 'slate',   test: () => true },
];
const TONES = { // [resting tile, icon badge, chosen tile]
  indigo:  ['bg-indigo-50 border-indigo-200 text-indigo-900 hover:border-indigo-400',     'bg-indigo-600',  'bg-indigo-700 border-indigo-700'],
  red:     ['bg-red-50 border-red-200 text-red-900 hover:border-red-400',                 'bg-red-600',     'bg-red-700 border-red-700'],
  amber:   ['bg-amber-50 border-amber-300 text-amber-900 hover:border-amber-500',         'bg-amber-600',   'bg-amber-700 border-amber-700'],
  blue:    ['bg-blue-50 border-blue-200 text-blue-900 hover:border-blue-400',             'bg-blue-600',    'bg-blue-700 border-blue-700'],
  sky:     ['bg-sky-50 border-sky-200 text-sky-900 hover:border-sky-400',                 'bg-sky-600',     'bg-sky-700 border-sky-700'],
  orange:  ['bg-orange-50 border-orange-200 text-orange-900 hover:border-orange-400',     'bg-orange-600',  'bg-orange-700 border-orange-700'],
  violet:  ['bg-violet-50 border-violet-200 text-violet-900 hover:border-violet-400',     'bg-violet-600',  'bg-violet-700 border-violet-700'],
  emerald: ['bg-emerald-50 border-emerald-200 text-emerald-900 hover:border-emerald-400', 'bg-emerald-600', 'bg-emerald-700 border-emerald-700'],
  slate:   ['bg-slate-50 border-slate-300 text-slate-900 hover:border-slate-500',         'bg-slate-600',   'bg-slate-800 border-slate-800'],
};

function Tile({ f, count, active, onClick }) {
  const [rest, badge, chosen] = TONES[f.tone];
  return (
    <button type="button" onClick={onClick} aria-pressed={active}
      className={`flex flex-col text-left rounded-xl border p-3 transition focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-600 ${active ? `${chosen} text-white shadow-md` : rest}`}>
      <span className="w-full flex items-center justify-between gap-2">
        <span className="text-2xl font-bold leading-none">{count}</span>
        <span className={`shrink-0 rounded-lg p-1.5 text-white ${active ? 'bg-white/20' : badge}`}><f.Icon size={15} /></span>
      </span>
      <span className="block text-sm font-semibold mt-1.5">{f.label}</span>
      <span className="block text-xs mt-0.5 leading-snug">{f.hint}</span>
    </button>
  );
}

function Chip({ status }) {
  const s = STATUS[status] ?? STATUS.done;
  return <span className={`inline-flex items-center gap-1 text-[10px] font-semibold px-2 py-0.5 rounded-full border ${s.cls}`}><s.Icon size={10} /> {s.label}</span>;
}

/* Teacher picker: teachers who teach this subject first, then everyone else. */
function TeacherSelect({ teachers, subjectId, exclude = [], value, onChange, autoFocus }) {
  const ex = new Set(exclude.map(String));
  const list = teachers.filter(t => !ex.has(String(t.teacherId)) && !ex.has(String(t.userId)));
  const fits = list.filter(t => t.canTeach?.includes(subjectId));
  const rest = list.filter(t => !t.canTeach?.includes(subjectId) && t.teaching !== false);
  const staff = list.filter(t => !t.canTeach?.includes(subjectId) && t.teaching === false);
  const opt = t => <option key={t.teacherId} value={t.userId || t.teacherId}>{t.name} — {t.needed || 0} lessons/wk{t.staffStatus === 'on_leave' ? ' (on leave)' : t.assignments === 0 ? ' (no classes)' : ''}</option>;
  return (
    <select autoFocus={autoFocus} value={value} onChange={e => onChange(e.target.value)} className="text-xs border border-slate-200 rounded-md px-2 py-1 bg-white max-w-[15rem]">
      <option value="">Choose a teacher…</option>
      {fits.length > 0 && <optgroup label="Teaches this subject">{fits.map(opt)}</optgroup>}
      {rest.length > 0 && <optgroup label="Other teachers">{rest.map(opt)}</optgroup>}
      {staff.length > 0 && <optgroup label="Other staff">{staff.map(opt)}</optgroup>}
    </select>
  );
}

function NumberCell({ value, onSave, disabled, max = 40 }) {
  const [v, setV] = useState(value ?? '');
  const [prev, setPrev] = useState(value);
  if (value !== prev) { setPrev(value); setV(value ?? ''); }
  return (
    <input
      type="number" min={0} max={max} value={v} disabled={disabled}
      onChange={e => setV(e.target.value)}
      onBlur={() => { const n = v === '' ? null : Number(v); if (n !== (value ?? null)) onSave(n); }}
      onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur(); }}
      className="w-14 text-xs text-center border border-slate-200 rounded-md px-1 py-1 disabled:bg-transparent disabled:border-transparent"
    />
  );
}

export default function AllocationView({ canEdit, onOpenClass, initialTeacher = null }) {
  const qc = useQueryClient();
  const { data, isLoading, isError, error } = useQuery({ queryKey: ['timetable', 'allocation'], queryFn: ttApi.allocation, staleTime: 15_000 });
  const res = data?.data ?? { rows: [], teachers: [], outside: [], summary: {}, departments: [] };

  const [filter, setFilter] = useState(initialTeacher ? 'all' : 'open');
  const [section, setSection] = useState('');
  const [dept, setDept] = useState('');
  const [search, setSearch] = useState('');
  // One class at a time, and collapsible class sections (v5.276.3) — asked for
  // so a timetabler can work through allocation class by class.
  const [klass, setKlass] = useState('');
  const [collapsed, setCollapsed] = useState(() => new Set());
  /* Rows edited in this view stay on screen until the view changes (v5.277.1).
     Reported: saving lessons/week could complete a row (or give it a target),
     so it left "Needs attention" / "No lessons/wk" at once, taking the Doubles
     box being typed into with it: the doubles were never saved and the subject
     seemed to vanish. */
  const [keep, setKeep] = useState(() => new Set());
  const keepRow = key => setKeep(prev => (prev.has(key) ? prev : new Set(prev).add(key)));
  const [teacherFilter, setTeacherFilter] = useState(initialTeacher);
  const [onlyNoClasses, setOnlyNoClasses] = useState(false);
  const [adding, setAdding] = useState(null);       // row key
  const [addPick, setAddPick] = useState('');
  const [addStream, setAddStream] = useState('');     // '' = whole class; optional subjects only (v5.352.0)
  const [change, setChange] = useState(null);       // { row, assignment, to, move, clashes }
  const [changing, setChanging] = useState(null);   // assignment id whose picker is open
  const [changePick, setChangePick] = useState('');
  const [togetherFor, setTogetherFor] = useState(null); // assignment id whose "taught together" panel is open
  const [moving, setMoving] = useState(null);           // { id, picks: [streamId], together } — leftover row being moved
  const [showPairs, setShowPairs] = useState(false);    // options that can run together (v5.351.0)
  const [toast, setToast] = useState(null);
  const say = (msg, type = 'success') => { setToast({ msg, type }); setTimeout(() => setToast(null), 5000); };

  const refresh = () => {
    qc.invalidateQueries({ queryKey: ['timetable', 'allocation'] });
    qc.invalidateQueries({ queryKey: ['timetable', 'placement'] });
    qc.invalidateQueries({ queryKey: ['teaching-assignments'] });
  };
  const onErr = err => say(err?.message ?? 'Could not save.', 'error');

  const create = useMutation({
    mutationFn: ({ row, teacherId, streamId }) => taApi.create({ teacherId, subjectId: row.subjectId, classId: row.classId, ...(row.streamId || streamId ? { streamId: row.streamId || streamId } : {}) }),
    onSuccess: () => { setAdding(null); setAddPick(''); setAddStream(''); refresh(); say('Teacher assigned. They can now see this class for this subject.'); },
    onError: onErr,
  });
  const update = useMutation({
    mutationFn: ({ id, patch }) => taApi.update(id, patch),
    onSuccess: () => refresh(),
    onError: onErr,
  });
  const remove = useMutation({
    mutationFn: (id) => taApi.remove(id),
    onSuccess: () => { refresh(); say('Removed. Records already taken stay.'); },
    onError: onErr,
  });
  // Taught together (v5.270.0 rules, entered here since v5.274.0): same class + subject,
  // both whole-class rows or both stream rows. The server checks this again.
  const link = useMutation({
    mutationFn: ({ id, withId }) => taApi.link(id, withId),
    onSuccess: () => { refresh(); say('Linked: these are now one set of lessons.'); },
    onError: onErr,
  });
  const unlink = useMutation({
    mutationFn: (id) => taApi.unlink(id),
    onSuccess: () => { refresh(); say('Separated: these lessons are no longer taught together.'); },
    onError: onErr,
  });

  const moveToStreams = useMutation({
    mutationFn: ({ id, streamIds, together }) => taApi.moveToStreams(id, streamIds, together),
    onSuccess: (_r, v) => {
      setMoving(null);
      v.streamIds.forEach(s => keepRow(`${v.row.classId}|${s}|${v.row.subjectId}`));
      refresh();
      say(`Moved to ${v.row.moveTo.filter(s => v.streamIds.includes(s.id)).map(s => s.name).join(', ')}. Lessons per week, doubles and room kept.`);
    },
    onError: onErr,
  });

  const reassign = useMutation({
    mutationFn: ({ id, to, move }) => taApi.changeTeacher(id, to, move),
    onSuccess: (r) => {
      setChange(null); refresh(); qc.invalidateQueries({ queryKey: ['timetable'] });
      const moved = r?.data?.movedLessons ?? 0;
      say(`Teacher changed.${moved ? ` ${moved} draft lesson${moved === 1 ? '' : 's'} moved — publish to show them.` : ''}`);
    },
    onError: (err) => {
      if (err?.code === 'LESSON_CLASH') setChange(c => ({ ...c, clashes: err.extra?.error?.clashes ?? [], clashMsg: err.message }));
      else onErr(err);
    },
  });

  // Every assignment this one can be taught together with: the same class + subject, and
  // (v5.321.0) the same teacher's rows for this subject in other classes.
  const siblingsOf = (row, a) => res.rows
    .filter(r => r.subjectId === row.subjectId && (r.classId !== row.classId || !!r.streamId === !!row.streamId))
    .flatMap(r => r.assignments
      .filter(x => r.classId === row.classId || x.teacherKey === a.teacherKey || (a.lessonGroupId && x.lessonGroupId === a.lessonGroupId))
      .map(x => ({ ...x, streamName: r.streamName, otherClass: r.classId === row.classId ? null : r.className })))
    .filter(x => x.id !== a.id);

  const sections = useMemo(() => [...new Set(res.rows.map(r => r.sectionKey).filter(Boolean))].sort(), [res.rows]);
  // Classes in the order the server lists them, narrowed by the section picker.
  const classOptions = useMemo(() => {
    const m = new Map();
    for (const r of res.rows) if ((!section || r.sectionKey === section) && !m.has(r.classId)) m.set(r.classId, r.className);
    return [...m.entries()];
  }, [res.rows, section]);
  const teacherById = useMemo(() => new Map(res.teachers.map(t => [String(t.teacherId), t])), [res.teachers]);

  // What the pickers and search leave; the tiles count and filter these.
  const inView = useMemo(() => {
    const q = search.trim().toLowerCase();
    return res.rows.filter(r =>
      (!section || r.sectionKey === section)
      && (!klass || r.classId === klass)
      && (!dept || r.departmentId === dept)
      && (!teacherFilter || r.assignments.some(a => String(a.teacherKey) === String(teacherFilter)))
      && (!q || `${r.className} ${r.streamName || ''} ${r.subjectName} ${r.assignments.map(a => a.teacherName).join(' ')}`.toLowerCase().includes(q)));
  }, [res.rows, section, dept, search, teacherFilter, klass]);
  const counts = useMemo(() => Object.fromEntries(FILTERS.map(f => [f.id, inView.filter(f.test).length])), [inView]);
  const rows = useMemo(() => {
    const f = FILTERS.find(x => x.id === filter) ?? FILTERS[0];
    return inView.filter(r => f.test(r) || keep.has(r.key));
  }, [inView, filter, keep]);
  const donePct = counts.all ? Math.floor((counts.done / counts.all) * 100) : 0;
  // A different view starts clean.
  useEffect(() => { setKeep(new Set()); }, [filter, section, dept, search, teacherFilter, klass]);

  // Per class: the rows shown, plus that class's whole-curriculum counts so a
  // collapsed header still says what is left to do.
  const byClass = useMemo(() => {
    const m = new Map();
    for (const r of rows) { const k = r.classId; if (!m.has(k)) m.set(k, { className: r.className, rows: [] }); m.get(k).rows.push(r); }
    const all = new Map();
    for (const r of res.rows) {
      const t = all.get(r.classId) || { total: 0, noTeacher: 0, open: 0 };
      t.total += 1;
      if (r.status === 'no_teacher') t.noTeacher += 1;
      if (isOpen(r)) t.open += 1;
      all.set(r.classId, t);
    }
    return [...m.entries()].map(([cid, g]) => [cid, { ...g, counts: all.get(cid) }]);
  }, [rows, res.rows]);
  const toggleClass = (cid) => setCollapsed(prev => { const n = new Set(prev); if (n.has(cid)) n.delete(cid); else n.add(cid); return n; });
  const allCollapsed = byClass.length > 0 && byClass.every(([cid]) => collapsed.has(cid));

  const teachers = useMemo(() => res.teachers.filter(t => t.teaching !== false && (!onlyNoClasses || t.status === 'no_classes') && (!dept || t.departmentId === dept)), [res.teachers, onlyNoClasses, dept]);
  const s = res.summary || {};

  if (isLoading) return <div className="flex items-center gap-2 text-sm text-slate-500 p-6"><Loader2 size={14} className="animate-spin" /> Loading subject allocation…</div>;
  if (isError) return <div className="text-sm text-red-600 p-6">{error?.message ?? 'Could not load the subject allocation.'}</div>;

  return (
    <div className="space-y-4">
      {toast && (
        <div className={`fixed bottom-6 right-6 z-50 text-sm px-4 py-2.5 rounded-lg shadow-lg ${toast.type === 'error' ? 'bg-red-600 text-white' : 'bg-slate-900 text-white'}`}>{toast.msg}</div>
      )}

      {showPairs && <OptionPairsModal initialClass={klass} onClose={() => setShowPairs(false)} />}

      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        <div className="bg-gradient-to-r from-indigo-700 to-violet-700 text-white px-4 py-4 sm:px-5 flex flex-wrap items-center gap-x-8 gap-y-3">
          <div className="flex-1 min-w-[16rem]">
            <h3 className="text-lg font-bold">Subject allocation</h3>
            <p className="text-sm mt-1 max-w-3xl">
              Who teaches each subject in each class, and how many lessons a week it needs. This decides who can take a class&apos;s register,
              enter its marks and see its lesson plans from now on. Records already taken never change.
            </p>
          </div>
          <div className="w-full sm:w-52">
            <p className="text-sm font-semibold">{counts.done} of {counts.all} done</p>
            <div className="h-2.5 rounded-full bg-white/25 mt-1.5 overflow-hidden" role="progressbar" aria-label="Subjects done" aria-valuemin={0} aria-valuemax={100} aria-valuenow={donePct}>
              <div className="h-full rounded-full bg-emerald-300" style={{ width: `${donePct}%` }} />
            </div>
          </div>
        </div>
        <div className="p-4 sm:px-5 space-y-3">
        <p className="text-sm font-medium text-slate-700">Choose a box to see only those subjects. A subject can be in more than one box.</p>
        <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-2.5">
          {FILTERS.filter(f => !f.rare || counts[f.id] > 0 || filter === f.id).map(f => (
            <Tile key={f.id} f={f} count={counts[f.id]} active={filter === f.id} onClick={() => setFilter(f.id)} />
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-2 pt-1">
          {sections.length > 1 && (
            <select aria-label="Section" value={section} onChange={e => { setSection(e.target.value); setKlass(''); }} className="text-sm text-slate-800 border border-slate-300 rounded-lg px-2.5 py-1.5 bg-white">
              <option value="">All sections</option>
              {sections.map(x => <option key={x} value={x}>{x}</option>)}
            </select>
          )}
          {classOptions.length > 1 && (
            <select value={klass} onChange={e => setKlass(e.target.value)} className="text-sm text-slate-800 border border-slate-300 rounded-lg px-2.5 py-1.5 bg-white" aria-label="Class">
              <option value="">All classes</option>
              {classOptions.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
            </select>
          )}
          {res.departments?.length > 0 && (
            <select aria-label="Department" value={dept} onChange={e => setDept(e.target.value)} className="text-sm text-slate-800 border border-slate-300 rounded-lg px-2.5 py-1.5 bg-white">
              <option value="">All departments</option>
              {res.departments.map(d => <option key={d.id} value={d.id}>{d.name}</option>)}
            </select>
          )}
          <input value={search} onChange={e => setSearch(e.target.value)} placeholder="Search class, subject or teacher" aria-label="Search class, subject or teacher" className="text-sm text-slate-800 border border-slate-300 rounded-lg px-2.5 py-1.5 w-full sm:w-72" />
          {byClass.length > 1 && (
            <button onClick={() => setCollapsed(allCollapsed ? new Set() : new Set(byClass.map(([cid]) => cid)))} className="text-sm px-2.5 py-1.5 rounded-lg border border-slate-300 text-slate-700 bg-white hover:bg-slate-50">
              {allCollapsed ? 'Expand all' : 'Collapse all'}
            </button>
          )}
          <button type="button" onClick={() => setShowPairs(true)} className="inline-flex items-center gap-1.5 text-sm px-2.5 py-1.5 rounded-lg border border-indigo-300 text-indigo-700 bg-white hover:bg-indigo-50">
            <Layers size={14} /> Options that can run together
          </button>
          {teacherFilter && (
            <button onClick={() => setTeacherFilter(null)} className="text-xs px-2 py-1 rounded-md bg-sky-50 text-sky-700 border border-sky-200 inline-flex items-center gap-1">
              {teacherById.get(String(teacherFilter))?.name} <X size={11} />
            </button>
          )}
        </div>
        </div>
      </div>

      {res.outside?.length > 0 && (
        <div className="bg-amber-50 border border-amber-300 rounded-xl px-4 py-3">
          <p className="text-sm font-semibold text-amber-900">
            {res.outside.length} old assignment{res.outside.length === 1 ? ' is' : 's are'} for a subject the class no longer takes
          </p>
          <p className="text-xs text-amber-900 mt-0.5">
            Not offered on the timetable. Remove {res.outside.length === 1 ? 'it' : 'them'}, or add the subject back under Subjects → Curriculum if the class does take it. Records already taken stay.
          </p>
          <ul className="mt-2 divide-y divide-amber-200">
            {res.outside.map(o => (
              <li key={o.id} className="flex flex-wrap items-center justify-between gap-2 py-1.5 text-sm text-amber-950">
                <span><b>{o.subjectName}</b> · {o.className}{o.streamName ? ` ${o.streamName}` : ''} · {o.teacherName}{o.lessons > 0 ? ` · ${o.lessons} lesson${o.lessons === 1 ? '' : 's'} on the timetable` : ''}</span>
                {canEdit && (
                  <button
                    disabled={remove.isPending}
                    onClick={() => window.confirm(`Remove ${o.teacherName} from ${o.subjectName}, ${o.className}${o.streamName ? ` ${o.streamName}` : ''}? Records already taken stay.`) && remove.mutate(o.id)}
                    className="text-xs font-semibold text-red-700 bg-white border border-red-300 rounded-lg px-2.5 py-1 hover:bg-red-50 disabled:opacity-50"
                  >Remove</button>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}

      {change && (
        <div className="bg-amber-50 border border-amber-200 rounded-xl px-4 py-3 space-y-2">
          <p className="text-sm font-semibold text-amber-900">
            Change {change.row.subjectName}, {change.row.className}{change.row.streamName ? ` ${change.row.streamName}` : ''}: {change.assignment.teacherName} → {res.teachers.find(t => (t.userId || t.teacherId) === change.to)?.name || 'new teacher'}?
          </p>
          {change.assignment.withClasses?.length > 0 && (
            <p className="text-xs font-semibold text-amber-900">
              Taught together with {change.assignment.withClasses.join(', ')}, so the teacher changes there too.
            </p>
          )}
          <p className="text-xs text-amber-800">
            The new teacher gets this class&apos;s register, marks and lesson plans for this subject straight away. {change.assignment.teacherName} loses them once
            their lessons for it are moved too (tick below); while those lessons stay on the timetable under their name, they keep access through them.
            Registers, marks and plans already recorded stay exactly as they are. Lessons per week, doubles and &quot;taught together&quot; stay on the allocation.
          </p>
          <label className="flex items-center gap-2 text-xs text-amber-900">
            <input type="checkbox" checked={change.move} onChange={e => setChange(c => ({ ...c, move: e.target.checked, clashes: null }))} />
            Also move {change.assignment.teacherName}&apos;s draft lessons for this subject to the new teacher (checked for clashes first; nothing goes live until you publish)
          </label>
          {change.clashes && (
            <div className="text-xs text-red-700 space-y-1">
              <p className="font-semibold">{change.clashMsg}</p>
              <ul className="list-disc pl-4">{change.clashes.map((c, i) => <li key={i}>{c}</li>)}</ul>
            </div>
          )}
          <div className="flex gap-3">
            <button
              onClick={() => reassign.mutate({ id: change.assignment.id, to: change.to, move: change.move })}
              disabled={reassign.isPending}
              className="text-xs font-medium bg-slate-900 text-white rounded-lg px-3 py-1.5 disabled:opacity-50"
            >{reassign.isPending ? 'Saving…' : 'Change teacher'}</button>
            <button onClick={() => setChange(null)} className="text-xs text-slate-600">Cancel</button>
          </div>
        </div>
      )}

      <div className="grid grid-cols-1 xl:grid-cols-3 gap-4">
        <div className="xl:col-span-2 bg-white border border-slate-200 rounded-xl overflow-hidden">
          {byClass.length === 0 ? (
            <p className="text-sm text-slate-400 text-center py-10">
              {res.rows.length === 0 ? 'No subjects in any class curriculum yet. Add subjects to classes under Subjects → Curriculum.' : 'Nothing matches this filter.'}
            </p>
          ) : byClass.map(([cid, g]) => (
            <div key={cid} className={`border-b border-slate-100 last:border-b-0 border-l-4 ${g.counts?.noTeacher > 0 ? 'border-l-red-500' : g.counts?.open > 0 ? 'border-l-amber-500' : 'border-l-emerald-500'}`}>
              <div className="flex items-center gap-2 px-4 py-2 bg-slate-50 hover:bg-slate-100">
                <button onClick={() => toggleClass(cid)} aria-expanded={!collapsed.has(cid)} className="flex-1 flex items-center gap-1.5 text-left text-sm font-semibold text-slate-900">
                  {collapsed.has(cid) ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
                  {g.className}
                  <span className="font-normal text-xs text-slate-500">
                    · {g.counts?.total ?? g.rows.length} subject{(g.counts?.total ?? g.rows.length) === 1 ? '' : 's'}
                    {g.counts?.noTeacher > 0 && <span className="text-red-600"> · {g.counts.noTeacher} no teacher</span>}
                    {g.counts?.open > 0 ? <span className="text-amber-700"> · {g.counts.open} need{g.counts.open === 1 ? 's' : ''} attention</span> : <span className="text-emerald-700"> · all done</span>}
                  </span>
                </button>
                {onOpenClass && (
                  <button onClick={() => onOpenClass(cid, '')} className="text-[11px] text-slate-500 hover:text-slate-800 inline-flex items-center gap-1" title="Open this class's timetable">
                    Timetable <ExternalLink size={11} />
                  </button>
                )}
              </div>
              {!collapsed.has(cid) && (() => {
                const left = g.rows.find(isLeftover);
                return left && (
                  <div className="mx-4 my-2 rounded-md bg-amber-50 border border-amber-200 px-3 py-2 text-[11px] text-amber-900 space-y-0.5">
                    <p>Rows marked <b>assigned to the whole class</b> were saved before this class needed a teacher per stream. Move each teacher to their stream, or remove those who don&apos;t teach it. To assign someone else, use the row that names the stream.</p>
                    {left.studentsWithoutStream > 0 && <p className="text-red-700 font-medium">{looseText(left)}</p>}
                  </div>
                );
              })()}
              {!collapsed.has(cid) && (
              <table className="w-full text-xs">
                <thead className="text-[10px] uppercase tracking-wide text-slate-400">
                  <tr><th className="text-left font-semibold px-4 py-1.5">Subject</th><th className="text-left font-semibold px-2">Teacher</th><th className="font-semibold px-2">Lessons/wk</th><th className="font-semibold px-2">Doubles</th><th className="font-semibold px-2">Placed</th><th className="text-left font-semibold px-2">Status</th></tr>
                </thead>
                <tbody>
                  {g.rows.map(r => (
                    <tr key={r.key} className="border-t border-slate-50 align-top">
                      <td className="px-4 py-2">
                        <div className="font-medium text-slate-800">{r.subjectName}{r.streamName && <span className="text-slate-500"> · {r.streamName}</span>}</div>
                        <div className="text-[10px] text-slate-400">
                          {r.compulsory ? 'Compulsory' : 'Optional'}
                          {r.canSplit && ' · whole class'}
                          {r.taughtTogether && ' · taught together'}
                          {r.subjectOff && <span className="text-amber-700"> · switched off in the Catalog</span>}
                          {isLeftover(r) && <span className="text-amber-600"> · assigned to the whole class</span>}
                        </div>
                      </td>
                      <td className="px-2 py-2 space-y-1">
                        {r.assignments.map(a => (
                          <div key={a.id} className="flex items-center gap-1.5">
                            <button onClick={() => setTeacherFilter(a.teacherKey)} className="text-slate-800 hover:underline">{a.teacherName}</button>
                            {a.teacherStatus === 'on_leave' && <span className="text-[9px] font-semibold text-amber-700 bg-amber-50 border border-amber-200 rounded-full px-1.5">On leave</span>}
                            {['inactive', 'terminated', 'unknown'].includes(a.teacherStatus) && <span className="text-[9px] font-semibold text-red-700 bg-red-50 border border-red-200 rounded-full px-1.5" title="This teacher is inactive, has left, or has no staff record. Change or remove.">Not current</span>}
                            {a.lessonGroupId && <span className="text-[9px] text-violet-700 bg-violet-50 border border-violet-200 rounded-full px-1.5">{a.withClasses?.length ? `With ${a.withClasses.join(', ')}` : 'Together'}</span>}
                            {canEdit && (changing === a.id ? (
                              <>
                                <TeacherSelect autoFocus teachers={res.teachers} subjectId={r.subjectId} exclude={r.assignments.map(x => x.teacherKey)} value={changePick} onChange={setChangePick} />
                                <button
                                  disabled={!changePick}
                                  onClick={() => { setChange({ row: r, assignment: a, to: changePick, move: true, clashes: null }); setChanging(null); setChangePick(''); }}
                                  className="text-[11px] font-medium bg-slate-900 text-white rounded px-2 py-1 disabled:opacity-40"
                                >Next</button>
                                <button onClick={() => { setChanging(null); setChangePick(''); }} className="text-slate-400"><X size={12} /></button>
                              </>
                            ) : (
                              <>
                                {(isLeftover(r) || r.canSplit) && (() => {
                                  const free = (r.moveTo ?? []).filter(x => !x.teachers?.some(t => t.key === a.teacherKey));
                                  if (r.canSplit && (a.lessonGroupId || free.length === 0)) return null;
                                  if (a.lessonGroupId) return <span className="text-[10px] text-amber-700 ml-1">Separate first</span>;
                                  if (free.length === 0) return <span className="text-[10px] text-amber-700 ml-1">Already on the stream row: remove this one</span>;
                                  return (
                                    <button
                                      disabled={moveToStreams.isPending}
                                      onClick={() => {
                                        if (free.length > 1) { setMoving({ id: a.id, picks: [], together: false }); return; }
                                        const st = free[0];
                                        const also = st.teachers?.length ? ` ${st.name} already has ${st.teachers.map(t => t.name).join(', ')}; both will be listed.` : '';
                                        const only = r.canSplit ? ` They will teach only ${st.name}, and stop seeing the other streams' register and marks for it.` : '';
                                        const loose = r.studentsWithoutStream ? ` WARNING: ${looseText(r)}` : '';
                                        if (window.confirm(`Move ${a.teacherName} to ${st.name} for ${r.subjectName}, ${r.className}?${also}${only} Lessons per week, doubles and room are kept. Records already taken stay.${loose}`)) {
                                          moveToStreams.mutate({ id: a.id, streamIds: [st.id], together: false, row: r });
                                        }
                                      }}
                                      className="text-[10px] font-medium text-amber-800 bg-amber-50 border border-amber-200 rounded-full px-2 py-0.5 hover:bg-amber-100 inline-flex items-center gap-0.5 ml-1 disabled:opacity-50"
                                    >
                                      <ArrowRight size={10} /> {free.length === 1 ? `Move to ${free[0].name}` : 'Move to stream'}
                                    </button>
                                  );
                                })()}
                                {!isLeftover(r) && <button title="Change teacher" onClick={() => { setChanging(a.id); setChangePick(''); }} className="text-[10px] text-slate-500 hover:text-slate-900 inline-flex items-center gap-0.5 ml-1">
                                  <Repeat size={10} /> Change
                                </button>}
                                {(!isLeftover(r) || a.lessonGroupId) && <button title="Co-teaching, or streams or classes taught together" onClick={() => setTogetherFor(togetherFor === a.id ? null : a.id)} className="text-[10px] text-slate-500 hover:text-slate-900 inline-flex items-center gap-0.5 ml-1">
                                  <Users size={10} /> Together
                                </button>}
                                <button
                                  title="Remove this teacher"
                                  onClick={() => window.confirm(`Remove ${a.teacherName} from ${r.subjectName}, ${r.className}${r.streamName ? ' ' + r.streamName : ''}? Records already taken stay. They stop seeing this class for this subject once they have no lessons for it on the timetable.`) && remove.mutate(a.id)}
                                  className="text-slate-300 hover:text-red-600 ml-1"
                                ><X size={12} /></button>
                              </>
                            ))}
                          </div>
                        ))}
                        {canEdit && moving && r.assignments.some(a => a.id === moving.id) && (() => {
                          const a = r.assignments.find(x => x.id === moving.id);
                          const free = (r.moveTo ?? []).filter(x => !x.teachers?.some(t => t.key === a.teacherKey));
                          const toggle = id => setMoving(m => ({ ...m, picks: m.picks.includes(id) ? m.picks.filter(p => p !== id) : [...m.picks, id] }));
                          return (
                            <div className="mt-1 rounded-md border border-amber-200 bg-amber-50 px-2 py-1.5 space-y-1 max-w-sm">
                              <p className="text-[10px] text-amber-900">Which stream does {a.teacherName} teach? Lessons per week, doubles and room are kept on each.{r.canSplit && ' They stop seeing the register and marks of any stream you leave out.'}</p>
                              {free.map(st => (
                                <label key={st.id} className="flex items-center gap-1.5 text-[11px] text-amber-950">
                                  <input type="checkbox" checked={moving.picks.includes(st.id)} onChange={() => toggle(st.id)} />
                                  {st.name}{st.teachers?.length ? <span className="text-amber-700"> · has {st.teachers.map(t => t.name).join(', ')}</span> : null}
                                </label>
                              ))}
                              {r.studentsWithoutStream > 0 && <p className="text-[10px] text-red-700">{looseText(r)}</p>}
                              {moving.picks.length > 1 && (
                                <label className="flex items-center gap-1.5 text-[11px] text-amber-950 border-t border-amber-200 pt-1">
                                  <input type="checkbox" checked={moving.together} onChange={e => setMoving(m => ({ ...m, together: e.target.checked }))} />
                                  Taught together (one set of lessons for these streams)
                                </label>
                              )}
                              <div className="flex gap-2">
                                <button
                                  disabled={!moving.picks.length || moveToStreams.isPending}
                                  onClick={() => moveToStreams.mutate({ id: a.id, streamIds: moving.picks, together: moving.together, row: r })}
                                  className="text-[11px] font-medium bg-slate-900 text-white rounded px-2 py-1 disabled:opacity-40"
                                >{moveToStreams.isPending ? 'Moving…' : 'Move'}</button>
                                <button onClick={() => setMoving(null)} className="text-[11px] text-slate-600">Cancel</button>
                              </div>
                            </div>
                          );
                        })()}
                        {canEdit && togetherFor && r.assignments.some(a => a.id === togetherFor) && (() => {
                          const a = r.assignments.find(x => x.id === togetherFor);
                          const sib = siblingsOf(r, a);
                          return (
                            <div className="mt-1 rounded-md border border-violet-200 bg-violet-50 px-2 py-1.5 space-y-1">
                              <p className="text-[10px] text-violet-900">
                                Taught together = one set of lessons: {r.streamId ? 'two teachers and/or two streams in the same lessons' : 'two teachers in the same lessons'}, or one teacher with several classes in the same lessons. Each keeps their own register and marks. Linked rows use this row&apos;s lessons per week and doubles.
                              </p>
                              {sib.length === 0 && <p className="text-[10px] text-violet-800">Nothing to link with: add another teacher{r.streamId ? ' or another stream' : ''} for {r.subjectName} in {r.className}, or give {a.teacherName} {r.subjectName} in another class, first.</p>}
                              {sib.map(x => {
                                const linked = a.lessonGroupId && x.lessonGroupId === a.lessonGroupId;
                                return (
                                  <div key={x.id} className="flex items-center justify-between gap-2 text-[11px]">
                                    <span className="text-violet-950">{x.otherClass ? `${x.otherClass}${x.streamName ? ` ${x.streamName}` : ''} · ${x.teacherName}` : `${x.teacherName}${x.streamName ? ` · ${x.streamName}` : ''}`}</span>
                                    {linked
                                      ? <button onClick={() => unlink.mutate(a.id)} disabled={unlink.isPending} className="text-[10px] text-red-700 hover:underline disabled:opacity-50">Separate</button>
                                      : <button onClick={() => link.mutate({ id: a.id, withId: x.id })} disabled={link.isPending} className="text-[10px] font-medium text-violet-800 hover:underline disabled:opacity-50">Teach together</button>}
                                  </div>
                                );
                              })}
                              <button onClick={() => setTogetherFor(null)} className="text-[10px] text-violet-700">Close</button>
                            </div>
                          );
                        })()}
                        {canEdit && !isLeftover(r) && (adding === r.key ? (
                          <div className="flex items-center gap-1.5">
                            <TeacherSelect autoFocus teachers={res.teachers} subjectId={r.subjectId} exclude={r.assignments.map(a => a.teacherKey)} value={addPick} onChange={setAddPick} />
                            {r.canSplit && (
                              <select aria-label="Who they teach" value={addStream} onChange={e => setAddStream(e.target.value)} className="text-[11px] border border-slate-300 rounded px-1.5 py-1 bg-white">
                                <option value="">Whole class</option>
                                {r.moveTo.map(x => <option key={x.id} value={x.id}>{x.name} only</option>)}
                              </select>
                            )}
                            <button disabled={!addPick || create.isPending} onClick={() => create.mutate({ row: r, teacherId: addPick, streamId: addStream })} className="text-[11px] font-medium bg-slate-900 text-white rounded px-2 py-1 disabled:opacity-40">Assign</button>
                            <button onClick={() => { setAdding(null); setAddPick(''); }} className="text-slate-400"><X size={12} /></button>
                          </div>
                        ) : (
                          <button onClick={() => { setAdding(r.key); setAddPick(''); setAddStream(''); }} className="text-[11px] text-sky-700 hover:underline inline-flex items-center gap-0.5">
                            <Plus size={11} /> {r.assignments.length ? 'Add teacher' : 'Assign teacher'}
                          </button>
                        ))}
                      </td>
                      <td className="px-2 py-2 text-center space-y-1">
                        {r.assignments.map(a => <div key={a.id}><NumberCell value={a.periodsPerWeek} disabled={!canEdit} onSave={n => { keepRow(r.key); update.mutate({ id: a.id, patch: { periodsPerWeek: n } }); }} /></div>)}
                      </td>
                      <td className="px-2 py-2 text-center space-y-1">
                        {r.assignments.map(a => <div key={a.id}><NumberCell value={a.doubleLessons} max={20} disabled={!canEdit} onSave={n => { keepRow(r.key); update.mutate({ id: a.id, patch: { doubleLessons: n ?? 0 } }); }} /></div>)}
                      </td>
                      <td className="px-2 py-2 text-center text-slate-700">{r.placed}{r.needed ? <span className="text-slate-400"> / {r.needed}</span> : ''}</td>
                      <td className="px-2 py-2"><Chip status={isLeftover(r) ? 'needs_stream' : r.status} /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
              )}
            </div>
          ))}
        </div>

        <div className="bg-white border border-slate-200 rounded-xl overflow-hidden self-start">
          <div className="px-4 py-3 border-b border-indigo-100 bg-indigo-50 flex flex-wrap items-center justify-between gap-2">
            <span className="text-sm font-semibold text-slate-900 inline-flex items-center gap-1.5"><Users size={14} className="text-indigo-700" /> Teachers</span>
            {s.teachersWithNoClasses > 0 || onlyNoClasses ? (
              <label className="text-xs font-medium text-amber-900 bg-amber-100 border border-amber-300 rounded-lg px-2 py-1 flex items-center gap-1.5 cursor-pointer">
                <input type="checkbox" checked={onlyNoClasses} onChange={e => setOnlyNoClasses(e.target.checked)} />
                Show only the {s.teachersWithNoClasses ?? 0} of {s.teachers ?? 0} with no classes
              </label>
            ) : s.teachers > 0 && <span className="text-xs text-emerald-800">Every teacher has a class</span>}
          </div>
          <div className="divide-y divide-slate-50 max-h-[70vh] overflow-y-auto">
            {teachers.map(t => (
              <button key={t.teacherId} onClick={() => { setTeacherFilter(t.teacherId); setFilter('all'); }} className="w-full text-left px-4 py-2 hover:bg-slate-50">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-slate-800">{t.name}</span>
                  {t.staffStatus === 'on_leave'
                    ? <span className="text-[10px] font-semibold text-amber-700 bg-amber-50 border border-amber-200 rounded-full px-2 py-0.5">On leave · {t.assignments} allocation{t.assignments === 1 ? '' : 's'}</span>
                    : t.status === 'no_classes'
                    ? <span className="text-[10px] font-semibold text-amber-700 bg-amber-50 border border-amber-200 rounded-full px-2 py-0.5">No classes</span>
                    : <span className="text-[10px] text-slate-500">{t.placed}/{t.needed || 0} lessons{t.missingTarget ? ' · some without lessons/wk' : ''}</span>}
                </div>
                {t.classes.length > 0 && <p className="text-[10px] text-slate-400 truncate">{t.subjects.join(', ')} · {t.classes.join(', ')}</p>}
              </button>
            ))}
            {teachers.length === 0 && <p className="text-xs text-slate-400 text-center py-6">No teachers match.</p>}
          </div>
        </div>
      </div>
    </div>
  );
}
