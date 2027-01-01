/* ============================================================
   Events & Calendar — school events, month/list/birthdays views
   ============================================================ */
import { useState, useMemo } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { motion, AnimatePresence } from 'framer-motion';
import {
  Calendar, Plus, ChevronLeft, ChevronRight, List,
  LayoutGrid, MapPin, Users, Trash2, Edit2, X, Check, Download, Cake,
  Video, Lock, ExternalLink, Loader2,
} from 'lucide-react';
import { events as eventsApi, academicConfig } from '@/api/client.js';
import { useAccess } from '@/hooks/useAccess.js';
import { Toast } from '../grades/components/GradesPrimitives.jsx';

/* ── Constants ────────────────────────────────────────────── */
const MONTHS = ['January','February','March','April','May','June','July','August','September','October','November','December'];
const DAYS   = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];

const CATEGORIES = {
  term:         { label: 'Term',          color: '#4f46e5' },
  exam:         { label: 'Exam',          color: '#0f766e' },
  meeting:      { label: 'Meeting',       color: '#0891b2' },
  sports:       { label: 'Sports',        color: '#16a34a' },
  cultural:     { label: 'Cultural',      color: '#be185d' },
  training:     { label: 'Training',      color: '#dc2626' },
  academic:     { label: 'Academic',      color: '#7c3aed' },
  break:        { label: 'Break',         color: '#d97706' },
  general:      { label: 'General',       color: '#6b7280' },
  birthday:     { label: 'Birthday',      color: '#f43f5e' },
  online_class: { label: 'Online Class',  color: '#0284c7' },  // school-scheduled virtual session
};

/* ── Helpers ──────────────────────────────────────────────── */
function fmtDate(iso) {
  if (!iso) return '';
  return new Date(iso + 'T00:00:00').toLocaleDateString('en-GB', { day:'numeric', month:'short', year:'numeric' });
}

function eventDotColor(evt) {
  return CATEGORIES[evt.category]?.color ?? evt.color ?? '#6b7280';
}

// Duplicate-title warning support: resolve which term (or, failing that,
// which whole academic year) a given date falls in, so a same-title check
// can be scoped to "this term" rather than the school's entire history.
// Returns null when the school has no academic-year data covering the
// date at all — callers must treat that as "skip the check", not an error.
function findTermForDate(years, dateStr) {
  if (!dateStr || !Array.isArray(years)) return null;
  for (const y of years) {
    const term = (y.terms || []).find(t => t.startDate <= dateStr && t.endDate >= dateStr);
    if (term) return { label: term.name || `${y.name || 'this'} term`, startDate: term.startDate, endDate: term.endDate };
  }
  const year = years.find(y => y.startDate <= dateStr && y.endDate >= dateStr);
  return year ? { label: year.name || 'this academic year', startDate: year.startDate, endDate: year.endDate } : null;
}

function initials(name = '') {
  return name.split(' ').filter(Boolean).map(w => w[0]).join('').slice(0, 2).toUpperCase();
}

function exportEventsCSV(evts) {
  const header = ['Title','Category','Start Date','End Date','Location','Audience'];
  const rows = evts.map(e => [
    e.title ?? '',
    CATEGORIES[e.category]?.label ?? e.category ?? '',
    e.startDate ?? '',
    e.endDate ?? e.startDate ?? '',
    e.location ?? '',
    Array.isArray(e.audience) ? e.audience.join('; ') : (e.audience ?? ''),
  ]);
  const csv = [header, ...rows].map(r => r.map(v => `"${String(v).replace(/"/g,'""')}"`).join(',')).join('\n');
  const blob = new Blob([csv], { type: 'text/csv' });
  const url  = URL.createObjectURL(blob);
  const el   = document.createElement('a');
  el.href = url;
  el.download = `events_${new Date().toISOString().slice(0,10)}.csv`;
  el.click();
  URL.revokeObjectURL(url);
}

/* ── Birthday Card ────────────────────────────────────────── */
function BirthdayCard({ person, isToday }) {
  return (
    <motion.div
      initial={{ opacity:0, y:6 }} animate={{ opacity:1, y:0 }}
      className={`flex items-center gap-3 rounded-xl border px-4 py-3 transition ${
        isToday ? 'border-rose-200 bg-rose-50 shadow-sm' : 'border-slate-200 bg-white hover:shadow-sm'
      }`}
    >
      {/* Avatar */}
      {person.photoUrl ? (
        <img src={person.photoUrl} alt={person.name}
          className="h-10 w-10 rounded-full object-cover shrink-0 border border-slate-200" />
      ) : (
        <div className={`h-10 w-10 rounded-full flex items-center justify-center text-sm font-bold shrink-0 ${
          isToday ? 'bg-rose-500 text-white' : 'bg-slate-100 text-slate-600'
        }`}>
          {initials(person.name)}
        </div>
      )}

      {/* Info */}
      <div className="flex-1 min-w-0">
        <div className="flex items-center gap-2">
          <p className="font-semibold text-slate-900 text-sm truncate">{person.name}</p>
          {isToday && <span className="text-base leading-none">🎂</span>}
        </div>
        <div className="flex items-center gap-1.5 mt-0.5">
          <span className={`inline-flex rounded-full px-2 py-0.5 text-[10px] font-semibold ${
            person.type === 'student' ? 'bg-violet-100 text-violet-700' : 'bg-teal-100 text-teal-700'
          }`}>
            {person.type === 'student' ? 'Student' : 'Staff'}
          </span>
          {person.meta && <span className="text-xs text-slate-400">{person.meta}</span>}
        </div>
      </div>

      {/* Date */}
      <div className="text-right shrink-0">
        <p className={`text-sm font-bold tabular-nums ${isToday ? 'text-rose-600' : 'text-slate-700'}`}>
          {String(person.day).padStart(2, '0')}
        </p>
        <p className="text-[10px] text-slate-400 uppercase tracking-wide">
          {MONTHS[parseInt(person.dateOfBirth?.split('-')[1] ?? 1) - 1]?.slice(0, 3)}
        </p>
      </div>
    </motion.div>
  );
}

/* ── Event Modal ────────────────────────────────────────────── */
function EventModal({ event, onClose, onSave, onDelete, canEdit, canDelete, saving }) {
  const [editing, setEditing] = useState(!event?.id);
  const [form, setForm] = useState(
    event ?? { title:'', description:'', startDate:'', endDate:'', allDay:true, category:'general', location:'', audience:['all'], meetingLink:'', meetingPasscode:'', platform:'zoom' }
  );

  function set(k, v) { setForm(f => ({ ...f, [k]: v })); }
  function submit(e) { e.preventDefault(); if (!saving) onSave(form); }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/40"
      onClick={e => e.target === e.currentTarget && !saving && onClose()}>
      <motion.div
        initial={{ opacity:0, scale:0.96 }} animate={{ opacity:1, scale:1 }} exit={{ opacity:0, scale:0.96 }}
        className="bg-white rounded-2xl shadow-2xl w-full max-w-md max-h-[90vh] overflow-y-auto"
      >
        <div className="flex items-center justify-between px-5 pt-5 pb-4 border-b border-slate-100">
          <h2 className="font-bold text-slate-900">
            {event?.id ? (editing ? 'Edit Event' : 'Event Details') : 'New Event'}
          </h2>
          <div className="flex items-center gap-2">
            {event?.id && canEdit && !editing && (
              <button onClick={() => setEditing(true)}
                className="text-slate-500 hover:text-violet-600 p-1.5 rounded-lg hover:bg-violet-50 transition">
                <Edit2 size={14} />
              </button>
            )}
            {event?.id && canDelete && (
              <button onClick={() => onDelete(event.id)}
                className="text-slate-500 hover:text-red-500 p-1.5 rounded-lg hover:bg-red-50 transition">
                <Trash2 size={14} />
              </button>
            )}
            <button onClick={onClose} disabled={saving}
              className="text-slate-400 hover:text-slate-700 p-1.5 rounded-lg hover:bg-slate-100 transition disabled:opacity-40">
              <X size={14} />
            </button>
          </div>
        </div>

        {editing ? (
          <form onSubmit={submit} className="p-5 space-y-4">
            <div>
              <label className="block text-xs font-semibold text-slate-600 mb-1">Title *</label>
              <input required value={form.title} onChange={e => set('title', e.target.value)}
                className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-violet-400/40 focus:border-violet-400" />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-semibold text-slate-600 mb-1">Start Date *</label>
                <input required type="date" value={form.startDate} onChange={e => set('startDate', e.target.value)}
                  className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-violet-400/40" />
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-600 mb-1">End Date</label>
                <input type="date" value={form.endDate} onChange={e => set('endDate', e.target.value)}
                  className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-violet-400/40" />
              </div>
            </div>
            <div>
              <label className="block text-xs font-semibold text-slate-600 mb-1">Category</label>
              <select value={form.category} onChange={e => set('category', e.target.value)}
                className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-violet-400/40">
                {Object.entries(CATEGORIES)
                  .filter(([k]) => k !== 'birthday')
                  .map(([k, v]) => <option key={k} value={k}>{v.label}</option>)}
              </select>
            </div>
            <div>
              <label className="block text-xs font-semibold text-slate-600 mb-1">Location</label>
              <input value={form.location} onChange={e => set('location', e.target.value)}
                placeholder="e.g. School Hall"
                className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-violet-400/40" />
            </div>

            {/* Online meeting fields — shown only for online_class category */}
            {form.category === 'online_class' && (
              <div className="space-y-3 rounded-xl border border-sky-100 bg-sky-50/60 p-4">
                <p className="text-[11px] font-semibold text-sky-700 uppercase tracking-wide flex items-center gap-1.5">
                  <Video size={12} /> Online Meeting Details
                </p>
                <div>
                  <label className="block text-xs font-semibold text-slate-600 mb-1">Platform</label>
                  <select value={form.platform || 'zoom'} onChange={e => set('platform', e.target.value)}
                    className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-violet-400/40">
                    <option value="zoom">Zoom</option>
                    <option value="meet">Google Meet</option>
                    <option value="other">Other</option>
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-semibold text-slate-600 mb-1">Meeting Link</label>
                  <input value={form.meetingLink || ''} onChange={e => set('meetingLink', e.target.value)}
                    placeholder="https://zoom.us/j/... or https://meet.google.com/..."
                    className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-violet-400/40 focus:border-violet-400" />
                </div>
                {(form.platform === 'zoom' || !form.platform) && (
                  <div>
                    <label className="block text-xs font-semibold text-slate-600 mb-1">Passcode <span className="font-normal text-slate-400">(optional)</span></label>
                    <input value={form.meetingPasscode || ''} onChange={e => set('meetingPasscode', e.target.value)}
                      placeholder="e.g. abc123"
                      className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-violet-400/40" />
                  </div>
                )}
              </div>
            )}

            <div>
              <label className="block text-xs font-semibold text-slate-600 mb-1">Description</label>
              <textarea value={form.description} onChange={e => set('description', e.target.value)} rows={3}
                className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-violet-400/40 resize-none" />
            </div>
            <div className="flex justify-end gap-2 pt-1">
              <button type="button" disabled={saving} onClick={event?.id ? () => setEditing(false) : onClose}
                className="rounded-lg border border-slate-200 px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 transition disabled:opacity-50">
                Cancel
              </button>
              <button type="submit" disabled={saving}
                className="rounded-lg bg-violet-600 px-4 py-2 text-sm font-semibold text-white hover:bg-violet-700 transition flex items-center gap-1.5 disabled:opacity-60">
                {saving ? <Loader2 size={13} className="animate-spin" /> : <Check size={13} />}
                {saving ? 'Saving…' : 'Save Event'}
              </button>
            </div>
          </form>
        ) : (
          <div className="p-5 space-y-4">
            <div>
              <div className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-semibold text-white mb-2"
                style={{ background: eventDotColor(event) }}>
                {CATEGORIES[event.category]?.label ?? event.category}
              </div>
              <h3 className="text-lg font-bold text-slate-900">{event.title}</h3>
            </div>
            <div className="space-y-2 text-sm text-slate-600">
              <div className="flex items-center gap-2">
                <Calendar size={14} className="text-slate-400" />
                {fmtDate(event.startDate)}
                {event.endDate && event.endDate !== event.startDate && ` → ${fmtDate(event.endDate)}`}
              </div>
              {event.location && (
                <div className="flex items-center gap-2"><MapPin size={14} className="text-slate-400" />{event.location}</div>
              )}
              {event.audience?.length && (
                <div className="flex items-center gap-2"><Users size={14} className="text-slate-400" />{(event.audience ?? []).join(', ')}</div>
              )}
            </div>
            {/* Join meeting button — shown when event has a meeting link */}
            {event.meetingLink && (
              <div className="border-t border-slate-100 pt-4 space-y-2">
                <a
                  href={event.meetingLink}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flex items-center justify-center gap-2 w-full rounded-xl py-2.5 text-sm font-semibold text-white transition"
                  style={{ background: '#0284c7' }}
                >
                  <Video size={15} />
                  Join {event.platform === 'meet' ? 'Google Meet' : event.platform === 'zoom' ? 'Zoom' : 'Meeting'}
                  <ExternalLink size={12} className="opacity-70" />
                </a>
                {event.meetingPasscode && (
                  <div className="flex items-center gap-2 text-xs text-slate-500 justify-center">
                    <Lock size={11} className="text-slate-400" />
                    Passcode: <span className="font-mono font-semibold text-slate-700">{event.meetingPasscode}</span>
                  </div>
                )}
              </div>
            )}
            {event.description && (
              <p className="text-sm text-slate-700 leading-relaxed border-t border-slate-100 pt-3">{event.description}</p>
            )}
          </div>
        )}
      </motion.div>
    </div>
  );
}

/* ── Day list ───────────────────────────────────────────────
   Everything on one day. A month cell has room for two events, so a busier
   day opens this instead of its first event (v5.346.0). */
function DayModal({ date, events, birthdays, onPick, onBirthdays, onClose }) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/40"
      onClick={e => e.target === e.currentTarget && onClose()}>
      <motion.div role="dialog" aria-label={`Events on ${fmtDate(date)}`}
        initial={{ opacity:0, scale:0.96 }} animate={{ opacity:1, scale:1 }} exit={{ opacity:0, scale:0.96 }}
        className="bg-white rounded-2xl shadow-2xl w-full max-w-md max-h-[90vh] overflow-y-auto"
      >
        <div className="flex items-center justify-between px-5 pt-5 pb-4 border-b border-slate-100">
          <h2 className="font-bold text-slate-900">{fmtDate(date)}</h2>
          <button onClick={onClose} aria-label="Close"
            className="text-slate-400 hover:text-slate-700 p-1.5 rounded-lg hover:bg-slate-100 transition">
            <X size={14} />
          </button>
        </div>
        <div className="p-4 space-y-2">
          {events.map(e => (
            <button key={e.id} type="button" onClick={() => onPick(e)}
              className="w-full text-left flex items-stretch gap-3 rounded-xl border border-slate-200 p-3 hover:bg-slate-50 transition">
              <span className="w-1 shrink-0 rounded-full" style={{ background: eventDotColor(e) }} />
              <span className="min-w-0">
                <span className="block text-sm font-semibold text-slate-900 break-words">{e.title}</span>
                <span className="block text-xs text-slate-500 mt-0.5">
                  {CATEGORIES[e.category]?.label ?? e.category}
                  {e.endDate && e.endDate !== e.startDate && ` · ${fmtDate(e.startDate)} → ${fmtDate(e.endDate)}`}
                  {e.location && ` · ${e.location}`}
                </span>
              </span>
            </button>
          ))}
          {birthdays.length > 0 && (
            <button type="button" onClick={onBirthdays}
              className="w-full text-left rounded-xl bg-rose-50 px-3 py-2.5 text-sm text-rose-700 hover:bg-rose-100 transition">
              🎂 {birthdays.map(b => b.name).join(', ')}
            </button>
          )}
        </div>
      </motion.div>
    </div>
  );
}

/* ══════════════════════════════════════════════════════════
   MAIN COMPONENT
   ══════════════════════════════════════════════════════════ */
export default function EventsPage() {
  const qc       = useQueryClient();
  const access    = useAccess();
  const canCreate = access.row('events', 'create', 'create');
  const canEdit   = access.row('events', 'edit', 'update');
  const canDelete = access.row('events', 'delete', 'delete');

  const [view, setView]         = useState('month'); // 'month' | 'list' | 'birthdays'
  const [current, setCurrent]   = useState(() => { const d = new Date(); return { year: d.getFullYear(), month: d.getMonth() }; });
  const [selected, setSelected] = useState(null);
  const [openDay, setOpenDay]   = useState(null);    // day number whose full list is open
  const [showNew, setShowNew]   = useState(false);
  const [saving, setSaving]     = useState(false);
  const [toast, setToast]       = useState(null);

  const today = new Date();

  /* ── Academic years (terms embedded) — used only to scope the
     duplicate-title warning to "this term" rather than the school's
     entire history. ── */
  const { data: yearsData } = useQuery({
    queryKey: ['academic-years', 'for-events'],
    queryFn:  () => academicConfig.years.list(),
    staleTime: 300_000,
  });
  const academicYears = yearsData?.data ?? [];

  /* ── Events query (month view) ── */
  const { data, isLoading } = useQuery({
    queryKey: ['events', current.year, current.month],
    queryFn:  () => eventsApi.list({
      from: `${current.year}-${String(current.month + 1).padStart(2,'0')}-01`,
      to:   `${current.year}-${String(current.month + 1).padStart(2,'0')}-31`,
    }),
  });
  const monthEvents = data?.events ?? [];

  /* ── Events query (list / upcoming view) ── */
  const { data: listData } = useQuery({
    queryKey: ['events', 'upcoming'],
    queryFn:  () => eventsApi.list({ from: new Date().toISOString().slice(0,10) }),
    enabled:  view === 'list',
  });
  const upcomingEvents = listData?.events ?? [];

  /* ── Birthdays query — shared across all views ── */
  const { data: bdayData, isLoading: bdayLoading } = useQuery({
    queryKey: ['birthdays', current.month, current.year],
    queryFn:  () => eventsApi.birthdays({ month: current.month + 1, year: current.year }),
    select:   r => r?.birthdays ?? [],
    staleTime: 300_000,
  });
  const birthdays = bdayData ?? [];

  /* Map: day number → [birthday persons] — used for calendar overlay */
  const bdayByDay = useMemo(() => {
    const map = {};
    for (const b of birthdays) {
      if (!map[b.day]) map[b.day] = [];
      map[b.day].push(b);
    }
    return map;
  }, [birthdays]);

  /* Today's birthdays — for banner */
  const todayBdays = (current.month === today.getMonth() && current.year === today.getFullYear())
    ? birthdays.filter(b => b.day === today.getDate())
    : [];

  /* ── Mutations ── */
  const invalidate = () => qc.invalidateQueries({ queryKey: ['events'] });
  const createMut  = useMutation({ mutationFn: eventsApi.create, onSuccess: invalidate });
  const updateMut  = useMutation({ mutationFn: ({ id, ...d }) => eventsApi.update(id, d), onSuccess: invalidate });
  const deleteMut  = useMutation({ mutationFn: eventsApi.remove, onSuccess: invalidate });

  async function handleSave(form) {
    const title = (form.title || '').trim();
    setSaving(true);

    // Mild warning, not a hard block: same title already booked somewhere
    // in this event's own term. A failed lookup here must never prevent a
    // real save, so any error just skips the check silently.
    try {
      const term = title ? findTermForDate(academicYears, form.startDate) : null;
      if (term) {
        const resp  = await eventsApi.list({ from: term.startDate, to: term.endDate });
        const clash = (resp?.events ?? []).find(e =>
          e.id !== form.id && (e.title || '').trim().toLowerCase() === title.toLowerCase()
        );
        if (clash) {
          const proceed = window.confirm(
            `An event titled "${title}" already exists in ${term.label} (${fmtDate(clash.startDate)}). Save anyway?`
          );
          if (!proceed) { setSaving(false); return; }
        }
      }
    } catch { /* courtesy check only — fall through to the real save */ }

    const color    = CATEGORIES[form.category]?.color ?? '#4f46e5';
    const isCreate = !form.id;
    const callbacks = {
      onSuccess: () => {
        setSaving(false);
        setSelected(null);
        setOpenDay(null);
        setShowNew(false);
        setToast({ msg: 'Event saved.', type: 'success' });
        // Deferred so the modal actually closes (and resets) before the
        // confirm dialog fires — asked synchronously in the same tick, the
        // reopened modal would still be showing the just-saved event's data.
        if (isCreate) {
          setTimeout(() => {
            if (window.confirm('Event saved. Add another event?')) setShowNew(true);
          }, 0);
        }
      },
      onError: (err) => {
        setSaving(false);
        setToast({ msg: err?.message ?? 'Failed to save event.', type: 'error' });
      },
    };

    if (form.id) updateMut.mutate({ ...form, color }, callbacks);
    else         createMut.mutate({ ...form, color }, callbacks);
  }

  function handleDelete(id) {
    if (!confirm('Delete this event?')) return;
    deleteMut.mutate(id, {
      onSuccess: () => { setSelected(null); setOpenDay(null); setToast({ msg: 'Event deleted.', type: 'success' }); },
      onError:   (err) => setToast({ msg: err?.message ?? 'Failed to delete event.', type: 'error' }),
    });
  }

  /* ── Calendar grid ── */
  const calDays = useMemo(() => {
    const firstDay    = new Date(current.year, current.month, 1).getDay();
    const daysInMonth = new Date(current.year, current.month + 1, 0).getDate();
    const cells = [];
    for (let i = 0; i < firstDay; i++) cells.push(null);
    for (let d = 1; d <= daysInMonth; d++) cells.push(d);
    return cells;
  }, [current]);

  const dayToDate = (day) => `${current.year}-${String(current.month + 1).padStart(2,'0')}-${String(day).padStart(2,'0')}`;

  function eventsOnDay(day) {
    if (!day) return [];
    const dateStr = dayToDate(day);
    return monthEvents.filter(e => {
      const s  = e.startDate?.slice(0,10);
      const en = (e.endDate || e.startDate)?.slice(0,10);
      return dateStr >= s && dateStr <= en;
    });
  }

  // One event opens straight away; more than one opens the day's list.
  function openCell(day, evts) {
    if (evts.length === 1) setSelected({ event: evts[0] });
    else if (evts.length > 1) setOpenDay(day);
  }

  const isToday = (day) =>
    day &&
    today.getFullYear() === current.year &&
    today.getMonth()    === current.month &&
    today.getDate()     === day;

  function prevMonth() {
    setCurrent(c => c.month === 0 ? { year: c.year - 1, month: 11 } : { ...c, month: c.month - 1 });
  }
  function nextMonth() {
    setCurrent(c => c.month === 11 ? { year: c.year + 1, month: 0 } : { ...c, month: c.month + 1 });
  }

  /* ────────────────────────────────────────────────────────── */
  return (
    <div className="p-6 space-y-5">

      <AnimatePresence>
        {toast && <Toast msg={toast.msg} type={toast.type} onDismiss={() => setToast(null)} />}
      </AnimatePresence>

      {/* ── Header ── */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-900">Events & Calendar</h1>
          <p className="text-slate-500 text-sm mt-0.5">School events, holidays, and birthdays.</p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {/* View toggle */}
          <div className="flex bg-slate-100 rounded-lg p-0.5">
            <button onClick={() => setView('month')} title="Month view"
              className={`p-1.5 rounded-md transition ${view === 'month' ? 'bg-white shadow-sm text-violet-600' : 'text-slate-500 hover:text-slate-700'}`}>
              <LayoutGrid size={15} />
            </button>
            <button onClick={() => setView('list')} title="List view"
              className={`p-1.5 rounded-md transition ${view === 'list' ? 'bg-white shadow-sm text-violet-600' : 'text-slate-500 hover:text-slate-700'}`}>
              <List size={15} />
            </button>
            <button onClick={() => setView('birthdays')} title="Birthdays"
              className={`p-1.5 rounded-md transition ${view === 'birthdays' ? 'bg-white shadow-sm text-rose-500' : 'text-slate-500 hover:text-slate-700'}`}>
              <Cake size={15} />
            </button>
          </div>

          {/* Month navigator (drives calendar + birthdays view) */}
          <div className="flex items-center gap-0 border border-slate-200 rounded-lg overflow-hidden bg-white">
            <button onClick={prevMonth}
              className="px-2 py-1.5 hover:bg-slate-50 transition border-r border-slate-200 text-slate-500">
              <ChevronLeft size={14} />
            </button>
            <span className="px-3 text-xs font-semibold text-slate-700 whitespace-nowrap">
              {MONTHS[current.month]} {current.year}
            </span>
            <button onClick={nextMonth}
              className="px-2 py-1.5 hover:bg-slate-50 transition border-l border-slate-200 text-slate-500">
              <ChevronRight size={14} />
            </button>
          </div>

          <button
            onClick={() => { const d = new Date(); setCurrent({ year: d.getFullYear(), month: d.getMonth() }); }}
            className="rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-50 transition">
            Today
          </button>

          {view !== 'birthdays' && access.row('events', 'export') && (
            <button
              onClick={() => exportEventsCSV(view === 'list' ? upcomingEvents : monthEvents)}
              className="flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-50 transition">
              <Download size={13} /> Export
            </button>
          )}

          {canCreate && view !== 'birthdays' && (
            <button onClick={() => setShowNew(true)}
              className="flex items-center gap-1.5 rounded-lg bg-violet-600 px-3 py-2 text-sm font-semibold text-white hover:bg-violet-700 transition">
              <Plus size={14} /> Add Event
            </button>
          )}
        </div>
      </div>

      {/* ── Today's birthday banner ── */}
      {todayBdays.length > 0 && view !== 'birthdays' && (
        <motion.div
          initial={{ opacity:0, y:-6 }} animate={{ opacity:1, y:0 }}
          className="flex items-center gap-3 rounded-xl border border-rose-200 bg-rose-50 px-4 py-2.5"
        >
          <span className="text-xl shrink-0">🎂</span>
          <p className="text-sm font-medium text-rose-700 flex-1">
            {todayBdays.length === 1
              ? `${todayBdays[0].name} is celebrating a birthday today!`
              : `${todayBdays.slice(0,-1).map(b => b.name.split(' ')[0]).join(', ')} and ${todayBdays[todayBdays.length-1].name.split(' ')[0]} are celebrating birthdays today!`}
          </p>
          <button onClick={() => setView('birthdays')}
            className="text-xs text-rose-600 font-semibold hover:underline whitespace-nowrap shrink-0">
            View all →
          </button>
        </motion.div>
      )}

      {/* ══ MONTH VIEW ══ */}
      {view === 'month' && (
        <div className="bg-white rounded-2xl border border-slate-200 shadow-sm overflow-x-auto">
          {/* Calendar needs min width to stay readable on mobile */}
          <div className="min-w-[420px]">
          {/* Day headers */}
          <div className="grid grid-cols-7 border-b border-slate-100">
            {DAYS.map(d => (
              <div key={d} className="py-2 text-center text-xs font-semibold text-slate-400">{d}</div>
            ))}
          </div>

          {/* Day cells */}
          <div className="grid grid-cols-7">
            {calDays.map((day, i) => {
              const dayEvts  = eventsOnDay(day);
              const dayBdays = day ? (bdayByDay[day] ?? []) : [];
              return (
                <div key={i}
                  className={`min-h-[80px] p-1.5 border-b border-r border-slate-100 ${
                    !day           ? 'bg-slate-50/50'
                    : isToday(day) ? 'bg-violet-50/50 hover:bg-violet-50 cursor-pointer'
                    :                'hover:bg-slate-50 cursor-pointer'
                  }`}
                  onClick={() => openCell(day, dayEvts)}>
                  {day && (
                    <>
                      <span className={`inline-flex h-6 w-6 items-center justify-center rounded-full text-xs font-medium ${
                        isToday(day) ? 'bg-violet-600 text-white' : 'text-slate-700'
                      }`}>
                        {day}
                      </span>
                      <div className="mt-0.5 space-y-0.5">
                        {dayEvts.slice(0, 2).map(e => (
                          <div key={e.id}
                            onClick={ev => { ev.stopPropagation(); setSelected({ event: e }); }}
                            className="truncate rounded text-[10px] font-medium px-1 py-0.5 text-white cursor-pointer"
                            style={{ background: eventDotColor(e) }}>
                            {e.title}
                          </div>
                        ))}
                        {dayEvts.length > 2 && (
                          <button type="button"
                            onClick={ev => { ev.stopPropagation(); setOpenDay(day); }}
                            title="Show everything on this day"
                            className="block w-full text-left rounded px-1 py-0.5 text-[10px] font-semibold text-violet-700 hover:bg-violet-50 hover:underline">
                            +{dayEvts.length - 2} more
                          </button>
                        )}
                        {/* Birthday overlay */}
                        {dayBdays.length > 0 && (
                          <div
                            onClick={ev => { ev.stopPropagation(); setView('birthdays'); }}
                            className="flex items-center gap-0.5 rounded text-[10px] font-medium px-1 py-0.5 bg-rose-50 text-rose-600 cursor-pointer hover:bg-rose-100 transition truncate"
                            title={dayBdays.map(b => b.name).join(', ')}
                          >
                            🎂&nbsp;{dayBdays.length === 1
                              ? dayBdays[0].name.split(' ')[0]
                              : `${dayBdays.length} birthdays`}
                          </div>
                        )}
                      </div>
                    </>
                  )}
                </div>
              );
            })}
          </div>
          </div>{/* end min-w wrapper */}
        </div>
      )}

      {/* ══ LIST VIEW ══ */}
      {view === 'list' && (
        <div className="space-y-3">
          {isLoading ? (
            <p className="text-center text-slate-400 py-16 text-sm">Loading events…</p>
          ) : upcomingEvents.length === 0 ? (
            <div className="text-center py-16">
              <Calendar size={32} className="mx-auto text-slate-300 mb-3" />
              <p className="text-slate-500 text-sm">No upcoming events.</p>
              {canCreate && (
                <button onClick={() => setShowNew(true)}
                  className="mt-3 text-violet-600 text-sm hover:underline">
                  Add the first event
                </button>
              )}
            </div>
          ) : (
            upcomingEvents.map((e, i) => (
              <motion.div key={e.id}
                initial={{ opacity:0, y:8 }} animate={{ opacity:1, y:0 }} transition={{ delay: i * 0.04 }}
                className="bg-white rounded-xl border border-slate-200 p-4 flex items-start gap-4 hover:shadow-sm transition cursor-pointer"
                onClick={() => setSelected({ event: e })}>
                <div className="shrink-0 w-1 self-stretch rounded-full" style={{ background: eventDotColor(e) }} />
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2 mb-0.5">
                    <span className="text-xs font-semibold text-slate-400">{fmtDate(e.startDate)}</span>
                    <span className="inline-flex items-center rounded-full px-1.5 py-0.5 text-[10px] font-semibold text-white"
                      style={{ background: eventDotColor(e) }}>
                      {CATEGORIES[e.category]?.label ?? e.category}
                    </span>
                  </div>
                  <p className="font-semibold text-slate-900 text-sm truncate">{e.title}</p>
                  {e.location && (
                    <p className="text-xs text-slate-500 flex items-center gap-1 mt-0.5">
                      <MapPin size={10} />{e.location}
                    </p>
                  )}
                </div>
              </motion.div>
            ))
          )}
        </div>
      )}

      {/* ══ BIRTHDAYS VIEW ══ */}
      {view === 'birthdays' && (
        <div>
          {/* Stats row */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 mb-5">
            {[
              { value: birthdays.length,                                    label: 'This Month' },
              { value: birthdays.filter(b => b.type === 'student').length,  label: 'Students'   },
              { value: birthdays.filter(b => b.type === 'staff').length,    label: 'Staff'      },
            ].map(({ value, label }) => (
              <div key={label} className="bg-white rounded-xl border border-slate-200 p-4 text-center">
                <p className="text-2xl font-bold text-slate-900">{value}</p>
                <p className="text-xs text-slate-500 mt-0.5">{label}</p>
              </div>
            ))}
          </div>

          {/* Birthday list */}
          {bdayLoading ? (
            <div className="flex items-center justify-center py-16 text-slate-400 text-sm">
              Loading birthdays…
            </div>
          ) : birthdays.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-20">
              <Cake size={40} className="text-slate-200 mb-3" />
              <p className="text-slate-500 text-sm font-medium">
                No birthdays in {MONTHS[current.month]} {current.year}
              </p>
              <p className="text-slate-300 text-xs mt-1">Navigate to another month above</p>
            </div>
          ) : (
            <>
              {/* Today's celebrants — pinned to top */}
              {todayBdays.length > 0 && (
                <div className="mb-4">
                  <p className="text-xs font-bold text-rose-500 uppercase tracking-wider mb-2 flex items-center gap-1.5">
                    <span>🎂</span> Today
                  </p>
                  <div className="space-y-2">
                    {todayBdays.map(b => (
                      <BirthdayCard key={`today-${b.type}-${b.id}`} person={b} isToday />
                    ))}
                  </div>
                </div>
              )}

              {/* Rest of the month */}
              {birthdays.filter(b => !(todayBdays.includes(b))).length > 0 && (
                <div>
                  {todayBdays.length > 0 && (
                    <p className="text-xs font-semibold text-slate-400 uppercase tracking-wider mb-2">
                      Also This Month
                    </p>
                  )}
                  <div className="space-y-2">
                    {birthdays
                      .filter(b => !todayBdays.includes(b))
                      .map(b => (
                        <BirthdayCard key={`${b.type}-${b.id}`} person={b} isToday={false} />
                      ))
                    }
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* ── Category legend (month + list views) ── */}
      {view !== 'birthdays' && (
        <div className="flex flex-wrap gap-3 pt-1">
          {Object.entries(CATEGORIES).map(([k, v]) => (
            <span key={k} className="flex items-center gap-1.5 text-xs text-slate-500">
              <span className="h-2.5 w-2.5 rounded-full shrink-0" style={{ background: v.color }} />
              {v.label}
            </span>
          ))}
        </div>
      )}

      {/* ── Day list — stays open behind an event picked from it, so closing the event returns here ── */}
      <AnimatePresence>
        {openDay && !selected && !showNew && (
          <DayModal
            date={dayToDate(openDay)}
            events={eventsOnDay(openDay)}
            birthdays={bdayByDay[openDay] ?? []}
            onPick={e => setSelected({ event: e })}
            onBirthdays={() => { setOpenDay(null); setView('birthdays'); }}
            onClose={() => setOpenDay(null)}
          />
        )}
      </AnimatePresence>

      {/* ── Event Modal ── */}
      <AnimatePresence>
        {(selected || showNew) && (
          <EventModal
            event={selected?.event ?? null}
            canEdit={canEdit}
            canDelete={canDelete}
            onClose={() => { setSelected(null); setShowNew(false); }}
            onSave={handleSave}
            onDelete={handleDelete}
            saving={saving}
          />
        )}
      </AnimatePresence>
    </div>
  );
}
