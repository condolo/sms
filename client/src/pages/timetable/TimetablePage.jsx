/* ============================================================
   TimetablePage — orchestration shell
   Handles auth guard, top-level state, shared queries, and
   view routing. All UI lives in ./components/.
   ============================================================ */
import { useState, useCallback } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { AnimatePresence } from 'framer-motion';
import { useSearchParams } from 'react-router-dom';
import {
  CalendarDays, Plus, AlertCircle, CheckCircle2, BarChart3,
  Clock, User, LayoutGrid, Globe, UserX, Zap, Download, Printer,
  DoorOpen, Upload, MonitorPlay, ListChecks, CalendarCheck, Wand2, Users, GraduationCap,
} from 'lucide-react';
import {
  timetable    as ttApi,
  classes      as classesApi,
  teachers     as teachersApi,
  bellSchedule as bellApi,
  rooms        as roomsApi,
  streams      as streamsApi,
} from '@/api/client.js';
import StaffOptions from '@/components/StaffOptions.jsx';
import BulkImportSlideOver from '@/components/import/BulkImportSlideOver.jsx';
import useAuthStore from '@/store/auth.js';

import TimetablePortal       from './TimetablePortal.jsx';
import { DAYS, DAY_SHORT, DAY_FULL, DEFAULT_BELL, inferSection, daysToShow } from './constants.js';
import { useSections } from '@/hooks/useSections.js';
import { useLearnerTypes } from '@/hooks/useLearnerTypes.js';
import { useAccess } from '@/hooks/useAccess.js';
import TimetableGrid          from './components/TimetableGrid.jsx';
import TimeBandGrid           from './components/TimeBandGrid.jsx';
import WorkloadPanel          from './components/WorkloadPanel.jsx';
import ConflictsPanel         from './components/ConflictsPanel.jsx';
import AddSlotSlideOver       from './components/AddSlotSlideOver.jsx';
import BellScheduleSlideOver  from './components/BellScheduleSlideOver.jsx';
import OverviewView           from './components/OverviewView.jsx';
import CoverTab               from './components/CoverTab.jsx';
import SessionsView           from './components/SessionsView.jsx';
import PublishModal           from './components/PublishModal.jsx';
import RoomsTab               from './components/RoomsTab.jsx';
import RoomView               from './components/RoomView.jsx';
import PlacementView          from './components/PlacementView.jsx';
import AllocationView         from './components/AllocationView.jsx';
import GenerateView           from './components/GenerateView.jsx';
import StudentDaysView        from './components/StudentDaysView.jsx';
import TimetableSettingsModal from './components/TimetableSettingsModal.jsx';
import AvailabilityModal      from './components/AvailabilityModal.jsx';
import { Toast }              from './components/TimetablePrimitives.jsx';
import { lessonTeachers, lessonIsForStream, lessonClasses, sharedClassNames, mergeSharedLessons } from '@/utils/lessonLabels.js';
import { subjectColors, classColors, colorStyle } from '@/utils/lessonColors.js';

const VIEWS = [
  { id: 'class',    label: 'Class Grid',   Icon: LayoutGrid                    },
  { id: 'allocation', label: 'Subject allocation', Icon: Users              },
  { id: 'placement', label: 'Lessons to place', Icon: ListChecks              },
  { id: 'generate', label: 'Generate',     Icon: Wand2,   generateOnly: true   },
  { id: 'teacher',  label: 'Teacher View', Icon: User                          },
  { id: 'students', label: 'Student days', Icon: GraduationCap                 },
  { id: 'overview', label: 'Institution',  Icon: Globe                         },
  { id: 'rooms',    label: 'Rooms',        Icon: DoorOpen, adminOnly: true      },
  { id: 'cover',    label: 'Cover / Subs', Icon: UserX,   adminOnly: true      },
  // Part-timers' own sessions (v5.338.0): only for schools with part-time learners switched on.
  { id: 'sessions', label: 'Part-time sessions', Icon: Clock, partTimeOnly: true },
];

export default function TimetablePage() {
  const qc    = useQueryClient();
  const can    = useAuthStore(s => s.can.bind(s));
  const role   = useAuthStore(s => s.session?.user?.role   ?? '');
  const school = useAuthStore(s => s.session?.school);

  /* Raised directly: a plain teacher with only "View Timetable" ticked in
     Settings was landing on this ENTIRE whole-school admin console —
     because this used to gate on can('timetable','update'), the COARSE
     module action array. That array is a union of every sub-key row's own
     grant (server/routes/settings.js's _deriveApiPerms), so a single row
     with all three V/E/D boxes ticked — even a row literally labelled
     "View Timetable" — silently hands 'update' via the coarse array too,
     regardless of what "Edit Timetable" itself shows. Confirmed live on a
     real school's data. Fixed the same way server/routes/timetable.js's
     own timetableManageAccess() now gates every admin-console route:
     TIMETABLE_FLOOR_ROLES (the real scheduling-admin tier — same set the
     server enforces, kept in sync here for the UI to match what the
     server will actually allow) passes unconditionally; everyone else
     needs the explicit 'timetable__manage' grant (hasExplicitSubGrant on
     the server, no coarse-array fallback) — never the coarse array alone.
     Everyone else gets the separate, already-correctly-scoped Portal. */
  const TIMETABLE_FLOOR_ROLES = ['admin', 'superadmin', 'principal', 'deputy_principal', 'deputy', 'timetabler'];
  const isFloorRole = TIMETABLE_FLOOR_ROLES.includes(role);
  const isAdminRole = isFloorRole || can('timetable__manage', 'read');
  const canEdit      = isFloorRole || can('timetable__manage', 'update');
  // Same gate as routes/timetable-generate.js: floor roles, or the strict "Generate Timetable" grant.
  const canGenerate  = isFloorRole || (can('timetable__generate', 'update') && can('timetable__manage', 'read'));
  const access       = useAccess();
  // Regular / part-time learners switched on (Settings → School): shows the Part-time sessions tab.
  const learnerTypes = useLearnerTypes();

  // Non-admin roles see the read-only portal
  if (!isAdminRole) return <TimetablePortal />;

  /* ── UI state ────────────────────────────────────────────── */
  const { sectionTabs } = useSections();   // dynamic sections from DB

  // ?view=allocation&teacher=<id> opens Subject allocation for one teacher (link from the Teachers profile, v5.274.0).
  const [searchParams] = useSearchParams();
  const [activeView,      setActiveView]      = useState(searchParams.get('view') === 'allocation' ? 'allocation' : 'class');
  const [classId,         setClassId]         = useState('');
  const [streamId,        setStreamId]        = useState('');
  const [section,         setSection]         = useState('all');
  const [teacherId,       setTeacherId]       = useState('');
  const [showAdd,         setShowAdd]         = useState(false);
  const [addDefaults,     setAddDefaults]     = useState({ day: 'monday', period: '1' });
  const [editSlot,        setEditSlot]        = useState(null);   // slot obj → edit mode
  const [showWorkload,    setShowWorkload]     = useState(false);
  const [showConflicts,   setShowConflicts]   = useState(false);
  const [showBell,        setShowBell]        = useState(false);
  const [showPublishModal,setShowPublishModal] = useState(false);
  const [showImport,      setShowImport]      = useState(false);
  const [showDays,        setShowDays]        = useState(false);
  const [showAvailability, setShowAvailability] = useState(false);
  const [toast,           setToast]           = useState(null);

  function showToast(msg, type = 'success') {
    setToast({ msg, type });
    setTimeout(() => setToast(null), 4000);
  }

  /* ── Shared data queries ─────────────────────────────────── */
  // Working days (Timetable → Days, v5.265.0): the day columns and the days a lesson can go on.
  const { data: settingsData } = useQuery({
    queryKey: ['timetable', 'settings'],
    queryFn:  () => ttApi.settings(),
    staleTime: 5 * 60_000,
  });
  const workingDays = settingsData?.data?.workingDays ?? DAYS;

  // Teacher availability (v5.268.0): when each teacher can't teach.
  const { data: availabilityData } = useQuery({
    queryKey: ['timetable', 'availability'],
    queryFn:  () => ttApi.availability(),
    staleTime: 60_000,
  });
  const availabilityByTeacher = Object.fromEntries((availabilityData?.data ?? []).map(a => [a.teacherId, a]));

  const { data: classesData } = useQuery({
    queryKey: ['classes', 'list'],
    queryFn:  () => classesApi.list({ limit: 200, status: 'active' }),
    staleTime: 5 * 60_000,
  });
  const classList = classesData?.data ?? [];
  const classNameById = Object.fromEntries(classList.map(c => [c.id ?? c._id, c.name]));

  // Prefer stored sectionKey over name inference for accurate filtering
  const filteredClasses = section === 'all'
    ? classList
    : classList.filter(c => (c.sectionKey || inferSection(c.name)) === section);
  // Use string `id` field (e.g. "cls_demo_4a") not MongoDB _id — timetable slots
  // store classId as the string id, so the fetch must use the same format.
  const selectedClass = classList.find(c => (c.id ?? String(c._id)) === classId);

  /* Streams of the selected class — each stream runs its own timetable
     (same principle Attendance's per-stream registers, v5.101.0, is built
     on: two streams can legitimately have different lessons at the same
     day/period, so the class-level grid must be viewed one stream at a
     time, not merged). A class with no streams is unaffected below. */
  const { data: classStreamsData } = useQuery({
    queryKey: ['streams', classId],
    queryFn:  () => streamsApi.list({ classId, status: 'active' }),
    staleTime: 5 * 60_000,
    enabled:  !!classId,
  });
  const classStreamList = classStreamsData?.data ?? [];
  const hasStreams       = classStreamList.length > 0;

  /* Bell schedule — resolved for the selected class's section (prefer stored sectionKey) */
  const classSection = selectedClass ? (selectedClass.sectionKey || inferSection(selectedClass.name)) : 'all';
  const { data: bellData } = useQuery({
    queryKey: ['bell-schedule', classSection, classId || null],
    queryFn:  () => bellApi.get(classSection, classId || undefined),
    staleTime: 10 * 60_000,
  });
  const bell          = bellData?.data?.periods ?? DEFAULT_BELL;
  const lessonPeriods = bell.filter(b => !b.isBreak);

  const { data: teachersData } = useQuery({
    queryKey: ['teachers', 'picker'],
    queryFn:  () => teachersApi.list({ limit: 200, status: 'active', withTeaching: 'true' }),
    staleTime: 5 * 60_000,
  });

  /* Rooms registry — used by Room View + slot editor dropdown */
  const { data: roomsData } = useQuery({
    queryKey: ['rooms'],
    queryFn:  () => roomsApi.list(),
    staleTime: 5 * 60_000,
  });
  const roomList = roomsData?.data ?? [];

  /* All slots school-wide — needed for room occupancy view */
  const { data: allSlotsData } = useQuery({
    queryKey: ['timetable', 'all'],
    queryFn:  () => ttApi.list({ limit: 2000 }),
    enabled:  activeView === 'rooms',
    staleTime: 60_000,
  });
  const allSlots = allSlotsData?.data ?? [];
  const teacherList = teachersData?.data ?? [];
  // Must match exactly what AddSlotSlideOver stores as timetable.
  // teacherId (its own teacherKey helper) — the server's GET
  // /timetable/teacher/:teacherId does a strict literal match, no id/_id
  // tolerance, so sending the wrong identifier form here silently returns
  // zero slots for a teacher who visibly has plenty in the Class Grid.
  function teacherKey(t) { return t.userId ?? t.id ?? String(t._id); }

  /* ── Emergency Online Mode ───────────────────────────────────
     Reads from Zustand (persisted to localStorage via _slimSchool).
     teacherMap: { [teacherId]: { zoomPMILink, meetLink } }
     Built only when emergency mode is ON (lazy). */
  const emergencyMode = !!school?.emergencyOnlineMode;

  /* Fetch full teacher records (with meeting links) only when mode is ON */
  const { data: teacherLinksData } = useQuery({
    queryKey: ['teachers-meeting-links'],
    queryFn:  () => teachersApi.list({ limit: 200, status: 'active' }),
    enabled:  emergencyMode,
    staleTime: 5 * 60_000,
  });
  const teacherMap = emergencyMode
    ? Object.fromEntries(
        (teacherLinksData?.data ?? teacherList).map(t => [teacherKey(t), t])
      )
    : {};

  /* ── View-specific queries ───────────────────────────────── */
  const { data: classData, isLoading: classLoading, isError: classError } = useQuery({
    queryKey: ['timetable', 'class', classId],
    queryFn:  () => ttApi.byClass(classId),
    enabled:  !!classId && activeView === 'class',
    staleTime: 30_000,
  });
  const rawClassSlots = Array.isArray(classData?.data)
    ? classData.data
    : (classData?.data?.slots ?? []);
  // The API returns every stream's slots for the class unfiltered — buildSlotMap
  // (constants.js) keys the grid purely by day+period, so without this filter
  // two different streams' lessons at the same day/period would silently
  // collide (only the last one in the array would ever render, the other
  // invisibly dropped). Union: the selected stream's own slots + any genuine
  // whole-class slot (no streamId — e.g. Assembly). Until a stream is picked
  // (for a class that has streams), show nothing rather than an ambiguous mix.
  const classSlots = hasStreams
    ? (streamId ? rawClassSlots.filter(s => lessonIsForStream(s, streamId)) : [])   // streams taught together too (v5.270.0)
    : rawClassSlots;

  const { data: teacherData, isLoading: teacherLoading } = useQuery({
    queryKey: ['timetable', 'teacher', teacherId],
    queryFn:  () => ttApi.byTeacher(teacherId),
    enabled:  !!teacherId && activeView === 'teacher',
    staleTime: 30_000,
  });
  // One entry per lesson: a lesson several classes share counts once (v5.321.0).
  const teacherSlots = mergeSharedLessons(Array.isArray(teacherData?.data)
    ? teacherData.data
    : (teacherData?.data?.slots ?? []));

  // A teacher's lessons are coloured by class (with its stream), a class's by subject (v5.328.0).
  const teacherClassOf = s => lessonClasses(s, s.classLabel || classNameById[s.classId]);
  const teacherColorOf = classColors(teacherSlots, teacherClassOf);

  const teacherLessonCount = teacherSlots.filter(s => !s.type || s.type === 'lesson').length;
  const teacherByDay = daysToShow(workingDays, teacherSlots).map(d => ({
    day: d, count: teacherSlots.filter(s => (s.day || '').toLowerCase() === d).length,
  }));

  const { data: conflictData } = useQuery({
    queryKey: ['timetable', 'conflicts'],
    queryFn:  () => ttApi.conflicts(),
    staleTime: 60_000,
  });
  const conflicts     = conflictData?.data?.conflicts ?? [];
  const conflictCount = conflicts.length;

  const { data: statusData, refetch: refetchStatus } = useQuery({
    queryKey: ['timetable', 'status'],
    queryFn:  () => ttApi.status(),
    staleTime: 30_000,
  });
  const publishStatus = statusData?.data ?? { published: false };

  /* ── Mutations ───────────────────────────────────────────── */
  const invalidateTT = () => {
    qc.invalidateQueries({ queryKey: ['timetable', 'class'] });
    qc.invalidateQueries({ queryKey: ['timetable', 'teacher'] });
    qc.invalidateQueries({ queryKey: ['timetable', 'conflicts'] });
    qc.invalidateQueries({ queryKey: ['timetable', 'overview'] });
    qc.invalidateQueries({ queryKey: ['timetable', 'workload'] });
    qc.invalidateQueries({ queryKey: ['timetable', 'placement'] });
    qc.invalidateQueries({ queryKey: ['timetable', 'allocation'] });
    qc.invalidateQueries({ queryKey: ['timetable', 'all'] });
  };

  // A lesson shared by several classes asks which classes to remove it from (v5.321.0).
  const [removing, setRemoving] = useState(null);
  const askRemove = (id, slot) => (slot?.sharedWith?.length ? setRemoving(slot) : removeSlot({ id }));

  const { mutate: removeSlot, isPending: removingNow } = useMutation({
    mutationFn: ({ id, all }) => ttApi.remove(id, all ? { scope: 'all' } : undefined),
    onSuccess:  () => { setRemoving(null); invalidateTT(); showToast('Slot removed.'); },
    onError:    err => showToast(err?.message ?? 'Failed to remove slot.', 'error'),
  });

  const { mutate: doPublish, isPending: publishing } = useMutation({
    mutationFn: ({ termLabel, scope }) => ttApi.publish({ termLabel, scope }),
    onSuccess:  () => {
      refetchStatus();
      qc.invalidateQueries({ queryKey: ['timetable'] });
      setShowPublishModal(false);
      showToast('Published. Staff, students and parents now see this version.');
    },
    onError:    err => showToast(err?.message ?? 'Failed to publish.', 'error'),
  });

  const { mutate: doUnpublish, isPending: unpublishing } = useMutation({
    mutationFn: () => ttApi.unpublish(),
    onSuccess:  () => { refetchStatus(); qc.invalidateQueries({ queryKey: ['timetable'] }); showToast('Unpublished. Staff, students and parents no longer see the timetable.'); },
    onError:    err => showToast(err?.message ?? 'Failed to unpublish.', 'error'),
  });

  /* ── Handlers ────────────────────────────────────────────── */
  const openAdd = useCallback((day, period) => {
    setEditSlot(null);
    setAddDefaults({ day, period, streamId });
    setShowAdd(true);
  }, [streamId]);

  function openEdit(slot) {
    setEditSlot(slot);
    setShowAdd(true);
  }

  function onSlotCreated() {
    setShowAdd(false);
    setEditSlot(null);
    invalidateTT();
    showToast(editSlot ? 'Lesson slot updated.' : 'Lesson slot added.');
  }

  /* ── Export helpers ─────────────────────────────────────────── */
  function exportClassCSV() {
    if (!classSlots.length || !selectedClass) return;
    const DAY_LIST = daysToShow(workingDays, classSlots);
    const header = ['Period','Time',...DAY_LIST.map(d => d.charAt(0).toUpperCase() + d.slice(1))];
    const rows = bell.filter(b => !b.isBreak).map(b => {
      const row = [`P${b.p}`, `${b.start}–${b.end}`];
      DAY_LIST.forEach(day => {
        const slot = classSlots.find(s => String(s.period) === String(b.p) && s.day === day);
        if (slot) {
          const parts = [slot.subject];
          if (lessonTeachers(slot))      parts.push(lessonTeachers(slot));
          if (sharedClassNames(slot).length) parts.push(`with ${sharedClassNames(slot).join(', ')}`);
          if (slot.assistantTeacherName) parts.push(`+ ${slot.assistantTeacherName}`);
          if (slot.room)                 parts.push(slot.room);
          row.push(parts.join(' · '));
        } else {
          row.push('');
        }
      });
      return row;
    });
    const csv = [header, ...rows]
      .map(r => r.map(v => `"${String(v).replace(/"/g, '""')}"`).join(','))
      .join('\n');
    const blob = new Blob([csv], { type: 'text/csv' });
    const url  = URL.createObjectURL(blob);
    const el   = document.createElement('a');
    el.href     = url;
    el.download = `timetable_${selectedClass.name.replace(/\s+/g,'_')}_${new Date().toISOString().slice(0,10)}.csv`;
    el.click();
    URL.revokeObjectURL(url);
  }

  function printClassTimetable() {
    if (!selectedClass) return;
    const DAY_LIST = daysToShow(workingDays, classSlots);
    const schoolName = school?.name ?? 'Msingi School';
    const periods = bell.filter(b => !b.isBreak);
    const colorOf = subjectColors(classSlots);
    const esc = v => String(v ?? '').replace(/[&<>"']/g, ch => `&#${ch.charCodeAt(0)};`);

    const tableRows = periods.map(b => {
      const cells = DAY_LIST.map(day => {
        const slot = classSlots.find(s => String(s.period) === String(b.p) && s.day === day);
        if (!slot) return '<td class="empty">—</td>';
        const c = colorOf(slot);
        return `<td style="background:${c.bg};color:${c.text}">
          <div class="subj">${esc(slot.subject || '—')}</div>
          ${lessonTeachers(slot)      ? `<div class="meta">${esc(lessonTeachers(slot))}</div>`        : ''}
          ${slot.assistantTeacherName ? `<div class="meta">+ ${esc(slot.assistantTeacherName)}</div>` : ''}
          ${sharedClassNames(slot).length ? `<div class="meta">with ${esc(sharedClassNames(slot).join(', '))}</div>` : ''}
          ${slot.room                 ? `<div class="meta">${esc(slot.room)}</div>`                   : ''}
        </td>`;
      }).join('');
      return `<tr><td class="period"><b>P${b.p}</b><br/><span>${b.start}–${b.end}</span></td>${cells}</tr>`;
    }).join('');

    const html = `<!DOCTYPE html><html><head>
      <title>${esc(selectedClass.name)} — Timetable</title>
      <style>
        body { font-family: Arial, sans-serif; font-size: 11px; margin: 20px; color: #111; }
        h2 { margin: 0 0 2px; font-size: 16px; }
        .sub { font-size: 11px; color: #666; margin-bottom: 14px; }
        table { border-collapse: collapse; width: 100%; }
        th { background: #f1f5f9; padding: 6px 8px; text-align: center; border: 1px solid #cbd5e1; font-size: 11px; }
        td { padding: 6px 8px; border: 1px solid #e2e8f0; vertical-align: top; min-width: 80px; }
        td.period { background: #f8fafc; text-align: center; white-space: nowrap; width: 70px; }
        td.period span { font-size: 9px; color: #94a3b8; display: block; }
        td.empty { color: #cbd5e1; text-align: center; }
        .subj { font-weight: 600; font-size: 11px; }
        .meta { font-size: 9px; margin-top: 2px; }
        /* Browsers leave background colours out of a printout unless told to keep them. */
        td, th { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
        @media print { @page { margin: 15mm; } }
      </style>
    </head><body>
      <h2>${esc(schoolName)}</h2>
      <div class="sub">${esc(selectedClass.name)} — Weekly Timetable · Printed ${new Date().toLocaleDateString('en-GB', { day:'numeric', month:'long', year:'numeric' })}</div>
      <table>
        <thead><tr>
          <th>Period</th>
          ${DAY_LIST.map(d => `<th>${d.charAt(0).toUpperCase() + d.slice(1)}</th>`).join('')}
        </tr></thead>
        <tbody>${tableRows}</tbody>
      </table>
    </body></html>`;

    const win = window.open('', '_blank', 'width=900,height=700');
    win.document.write(html);
    win.document.close();
    win.focus();
    setTimeout(() => win.print(), 500);
  }

  const selectedTeacher = teacherList.find(t => teacherKey(t) === teacherId);
  const selectedAvailability = selectedTeacher ? availabilityByTeacher[selectedTeacher.id ?? String(selectedTeacher._id)] : null;
  const unavailableSummary = (() => {
    const blocks = selectedAvailability?.blocks ?? [];
    if (!blocks.length) return '';
    const byDay = {};
    for (const b of blocks) (byDay[b.day] = byDay[b.day] || []).push(b.start === '00:00' && b.end === '23:59' ? 'all day' : `${b.start}–${b.end}`);
    return Object.entries(byDay).map(([d, t]) => `${DAY_SHORT[d] ?? d} ${t.join(', ')}`).join(' · ');
  })();

  /* ══════════════════════════════════════════════════════════
     RENDER
     ══════════════════════════════════════════════════════════ */
  return (
    <div className="min-h-screen bg-slate-50">

      {/* ── Page header — warm gradient ── */}
      <div className="relative overflow-hidden bg-gradient-to-br from-indigo-600 via-violet-600 to-purple-700 px-6 pt-5 pb-0">
        {/* Decorative soft circles */}
        <div className="pointer-events-none absolute -top-10 -right-10 w-48 h-48 rounded-full bg-white/5" />
        <div className="pointer-events-none absolute top-3 right-32 w-28 h-28 rounded-full bg-white/5" />

        <div className="max-w-screen-2xl mx-auto">

          {/* Title row + actions */}
          <div className="flex items-center justify-between gap-4">

            {/* Left: icon + title + class count chip */}
            <div className="flex items-center gap-3.5">
              <div className="w-10 h-10 rounded-xl bg-white/20 border border-white/30 flex items-center justify-center shrink-0">
                <CalendarDays size={20} className="text-white" />
              </div>
              <div>
                <div className="flex items-center gap-2.5 flex-wrap">
                  <h1 className="text-lg font-bold text-white leading-tight">Scheduling Engine</h1>
                  {classList.length > 0 && (
                    <span className="hidden sm:inline-flex items-center gap-1 text-[10px] font-semibold bg-white/20 text-white px-2 py-0.5 rounded-full border border-white/30">
                      <LayoutGrid size={9} /> {classList.length} {classList.length === 1 ? 'class' : 'classes'}
                    </span>
                  )}
                </div>
                <p className="text-indigo-100 text-xs mt-0.5">Institutional timetable &amp; coordination</p>
              </div>
            </div>

            {/* Right: action buttons */}
            <div className="flex items-center gap-2 flex-wrap justify-end">

              {/* Conflict badge */}
              <button
                onClick={() => conflictCount > 0 && setShowConflicts(true)}
                className={`flex items-center gap-1.5 text-xs font-semibold px-3 py-1.5 rounded-lg border transition ${
                  conflictCount > 0
                    ? 'bg-red-500/30 text-white border-red-300/60 hover:bg-red-500/45'
                    : 'bg-emerald-500/25 text-white border-emerald-300/50 hover:bg-emerald-500/35'
                }`}
              >
                {conflictCount > 0
                  ? <><AlertCircle size={12} /> {conflictCount} conflict{conflictCount !== 1 ? 's' : ''}</>
                  : <><CheckCircle2 size={12} /> No conflicts</>
                }
              </button>

              {/* Workload toggle */}
              <button
                onClick={() => setShowWorkload(s => !s)}
                className={`flex items-center gap-1.5 text-xs font-semibold px-3 py-1.5 rounded-lg border transition ${
                  showWorkload
                    ? 'bg-white text-indigo-700 border-white shadow-sm'
                    : 'bg-white/15 text-white border-white/40 hover:bg-white/25'
                }`}
              >
                <BarChart3 size={12} /> Workload
              </button>

              {/* Bell schedule */}
              {canEdit && (
                <button
                  onClick={() => setShowBell(true)}
                  className="flex items-center gap-1.5 text-xs font-semibold px-3 py-1.5 rounded-lg border border-white/40 bg-white/15 text-white hover:bg-white/25 transition"
                >
                  <Clock size={12} /> Bell
                </button>
              )}

              {/* Working days */}
              {canEdit && (
                <button
                  onClick={() => setShowDays(true)}
                  className="flex items-center gap-1.5 text-xs font-semibold px-3 py-1.5 rounded-lg border border-white/40 bg-white/15 text-white hover:bg-white/25 transition"
                  title={`Working days: ${workingDays.map(d => DAY_SHORT[d]).join(', ')}`}
                >
                  <CalendarCheck size={12} /> Days &amp; rules
                </button>
              )}

              {/* Import */}
              {access.row('timetable', 'import', 'create') && (
                <button
                  onClick={() => setShowImport(true)}
                  className="flex items-center gap-1.5 text-xs font-semibold px-3 py-1.5 rounded-lg border border-white/40 bg-white/15 text-white hover:bg-white/25 transition"
                  title="Import timetable from CSV"
                >
                  <Upload size={12} /> Import
                </button>
              )}

              {/* Add slot */}
              {canEdit && activeView === 'class' && classId && (!hasStreams || streamId) && (
                <button
                  onClick={() => openAdd('monday', '1')}
                  className="flex items-center gap-1.5 bg-white hover:bg-indigo-50 text-indigo-700 text-xs font-bold px-4 py-1.5 rounded-lg shadow-sm transition"
                >
                  <Plus size={13} /> Add slot
                </button>
              )}
            </div>
          </div>

          {/* View tabs — active tab "bridges" into the white content below.
              overflow-x-auto here scrolls within its own bounds rather than
              being clipped by the header's overflow-hidden (needed for the
              decorative circles above) — same convention as SettingsPage.jsx
              and InventoryPage.jsx's tab bars. */}
          <div className="flex gap-0.5 mt-5 overflow-x-auto">
            {VIEWS.filter(v => (!v.adminOnly || canEdit) && (!v.generateOnly || canGenerate) && (!v.partTimeOnly || learnerTypes)).map(v => (
              <button
                key={v.id}
                onClick={() => setActiveView(v.id)}
                className={`flex items-center gap-1.5 px-4 py-2.5 text-xs font-semibold transition rounded-t-lg whitespace-nowrap shrink-0 ${
                  activeView === v.id
                    ? 'bg-white text-indigo-700 shadow-sm'
                    : 'text-white/90 hover:text-white hover:bg-white/15'
                }`}
              >
                <v.Icon size={13} />{v.label}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* ── Publish banner ──
          Editors see the draft. Teachers, students and parents see only the published version.
          Publish is offered when nothing is live yet, or when the draft has changed since the last publish. ── */}
      {canEdit && (
        <div className={`px-6 py-2.5 border-b flex items-center justify-between gap-4 text-xs ${
          !publishStatus.published ? 'bg-amber-50 border-amber-200'
            : publishStatus.hasChanges ? 'bg-sky-50 border-sky-200'
            : 'bg-emerald-50 border-emerald-200'
        }`}>
          <div className="flex items-center gap-2 min-w-0">
            {publishStatus.published ? (
              <>
                <CheckCircle2 size={13} className="text-emerald-600 shrink-0" />
                <span className="font-medium text-emerald-700 truncate">
                  Published
                  {publishStatus.termLabel  ? ` · ${publishStatus.termLabel}`  : ''}
                  {publishStatus.publishedAt
                    ? ` · ${new Date(publishStatus.publishedAt).toLocaleDateString('en-GB', { day:'numeric', month:'short', year:'numeric' })}`
                    : ''}
                </span>
                {publishStatus.doubleBookings > 0 && (
                  <span className="text-amber-700 font-medium shrink-0">· {publishStatus.doubleBookings} double booking{publishStatus.doubleBookings === 1 ? '' : 's'} to check</span>
                )}
                {publishStatus.ruleWarningCount > 0 && (
                  <span className="text-amber-700 font-medium shrink-0">· {publishStatus.ruleWarningCount} rule warning{publishStatus.ruleWarningCount === 1 ? '' : 's'}</span>
                )}
                {publishStatus.staleLessons > 0 && (
                  <span className="text-amber-700 font-medium shrink-0">· {publishStatus.staleLessons} lesson{publishStatus.staleLessons === 1 ? '' : 's'} need review (period left its schedule)</span>
                )}
                {publishStatus.hasChanges
                  ? <span className="text-sky-700 font-medium shrink-0">· Draft has changes not yet published</span>
                  : <span className="text-emerald-600 hidden sm:inline">— live for staff, students and parents</span>}
              </>
            ) : (
              <>
                <AlertCircle size={13} className="text-amber-600 shrink-0" />
                <span className="font-medium text-amber-700">Draft — not visible to staff, students or parents</span>
                <span className="text-amber-600 hidden sm:inline">Publish when the timetable is ready</span>
              </>
            )}
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {publishStatus.published && (
              <button
                onClick={() => { if (window.confirm('Unpublish the timetable? Staff, students and parents will no longer see it.')) doUnpublish(); }}
                disabled={unpublishing}
                className="flex items-center gap-1 px-3 py-1 rounded-md border border-slate-300 bg-white text-slate-700 hover:bg-slate-100 transition font-medium"
              >
                {unpublishing ? 'Unpublishing…' : 'Unpublish'}
              </button>
            )}
            {publishStatus.canPublish && (
              <button
                onClick={() => setShowPublishModal(true)}
                className="flex items-center gap-1 px-3 py-1 rounded-md bg-slate-900 text-white hover:bg-slate-800 transition font-medium"
              >
                <Zap size={11} /> {publishStatus.published ? 'Publish changes' : 'Publish Timetable'}
              </button>
            )}
          </div>
        </div>
      )}

      {/* ── Context toolbar ── */}
      <div className="bg-white border-b border-slate-100 px-6 py-3">
        <div className="max-w-screen-2xl mx-auto flex items-center gap-3 flex-wrap">
          {activeView === 'class' && (
            <>
              <div className="flex items-center gap-1.5 flex-wrap">
                {sectionTabs.map(s => {
                  const isActive = section === s.id;
                  return (
                    <button
                      key={s.id}
                      onClick={() => { setSection(s.id); setClassId(''); setStreamId(''); }}
                      className={`px-2.5 py-1 rounded-md text-xs font-medium transition ${
                        isActive ? 'text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                      }`}
                      style={isActive ? { backgroundColor: s.id === 'all' ? '#0f172a' : (s.color || '#6366f1') } : {}}
                    >
                      {s.label}
                    </button>
                  );
                })}
              </div>
              <div className="h-4 border-r border-slate-200" />
              <select
                value={classId}
                onChange={e => { setClassId(e.target.value); setStreamId(''); }}
                className="text-xs px-3 py-1.5 rounded-lg border border-slate-200 bg-white focus:outline-none focus:ring-2 focus:ring-slate-900/10 text-slate-700 max-w-xs"
              >
                <option value="">Select class…</option>
                {filteredClasses.map(c => (
                  // Use string id (e.g. "cls_demo_4a"), NOT MongoDB _id —
                  // timetable slots store classId in this format
                  <option key={c.id ?? String(c._id)} value={c.id ?? String(c._id)}>{c.name}</option>
                ))}
              </select>
              {/* Stream picker — each stream runs its own timetable, so a
                  class with streams must always resolve to one specific
                  stream before its grid can be shown or edited. */}
              {hasStreams && (
                <select
                  value={streamId}
                  onChange={e => setStreamId(e.target.value)}
                  className="text-xs px-3 py-1.5 rounded-lg border border-slate-200 bg-white focus:outline-none focus:ring-2 focus:ring-slate-900/10 text-slate-700 max-w-xs"
                >
                  <option value="">Select stream…</option>
                  {classStreamList.map(s => (
                    <option key={s.id ?? s._id} value={s.id ?? s._id}>{s.name}</option>
                  ))}
                </select>
              )}
              {selectedClass && (!hasStreams || streamId) && (
                <span className="text-xs text-slate-400">{classSlots.length} lesson{classSlots.length !== 1 ? 's' : ''} scheduled</span>
              )}
              {/* Export buttons — visible once a viewable timetable is resolved */}
              {selectedClass && (!hasStreams || streamId) && classSlots.length > 0 && (
                <>
                  <div className="ml-auto flex items-center gap-1.5">
                    <button
                      onClick={exportClassCSV}
                      className="flex items-center gap-1 text-xs font-medium px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white text-slate-600 hover:border-slate-300 hover:bg-slate-50 transition"
                      title="Download timetable as CSV"
                    >
                      <Download size={12} /> CSV
                    </button>
                    <button
                      onClick={printClassTimetable}
                      className="flex items-center gap-1 text-xs font-medium px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white text-slate-600 hover:border-slate-300 hover:bg-slate-50 transition"
                      title="Print timetable"
                    >
                      <Printer size={12} /> Print
                    </button>
                  </div>
                </>
              )}
            </>
          )}

          {activeView === 'teacher' && (
            <>
              <select
                value={teacherId}
                onChange={e => setTeacherId(e.target.value)}
                className="text-xs px-3 py-1.5 rounded-lg border border-slate-200 bg-white focus:outline-none focus:ring-2 focus:ring-slate-900/10 text-slate-700 max-w-xs"
              >
                <option value="">Select teacher…</option>
                <StaffOptions staff={teacherList} valueOf={teacherKey} />
              </select>
              {selectedTeacher && (
                <span className="text-xs text-slate-400">
                  {teacherLessonCount} lesson{teacherLessonCount !== 1 ? 's' : ''} this week
                  {teacherByDay.some(d => d.count > 0) && (
                    <> · {teacherByDay.filter(d => d.count > 0).map(d => `${DAY_SHORT[d.day]}(${d.count})`).join(' ')}</>
                  )}
                </span>
              )}
              {selectedTeacher && (
                <span className={`text-xs ${unavailableSummary ? 'text-rose-600' : 'text-slate-400'}`}>
                  {unavailableSummary ? `Not available: ${unavailableSummary}` : 'Available at all times'}
                </span>
              )}
              {selectedTeacher && canEdit && (
                <button
                  onClick={() => setShowAvailability(true)}
                  className="ml-auto flex items-center gap-1 text-xs font-medium px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white text-slate-600 hover:border-slate-300 hover:bg-slate-50 transition"
                >
                  <UserX size={12} /> Availability
                </button>
              )}
            </>
          )}

          {activeView === 'overview' && (
            <span className="text-xs text-slate-500">
              Institution-wide scheduling overview · {classList.length} classes
            </span>
          )}

          {activeView === 'rooms' && (
            <span className="text-xs text-slate-500">
              {roomList.length} room{roomList.length !== 1 ? 's' : ''} registered · select a room to view its schedule
            </span>
          )}

          {activeView === 'cover' && (
            <span className="text-xs text-slate-500">Daily cover arrangements · substitution management</span>
          )}

          {activeView === 'sessions' && (
            <span className="text-xs text-slate-500">Part-time learners' own sessions · any time on any day, evenings and weekends included</span>
          )}

          {activeView === 'students' && (
            <span className="text-xs text-slate-500">Each student's lessons and free lessons, day by day · check it before you publish</span>
          )}

          {activeView === 'allocation' && (
            <span className="text-xs text-slate-500">Who teaches each subject in each class, and lessons per week · the one place this is entered (teacher profiles show it read-only)</span>
          )}

          {activeView === 'placement' && (
            <span className="text-xs text-slate-500">
              Lessons per week each class needs (from teaching assignments) against what's on the draft timetable · click a row to open that class
            </span>
          )}
        </div>
      </div>

      {/* ── Emergency Online Mode banner ── */}
      {emergencyMode && (
        <div className="bg-sky-600 px-6 py-2.5 flex items-center gap-3">
          <MonitorPlay size={16} className="text-white shrink-0" />
          <p className="text-white text-sm font-semibold flex-1">
            Emergency Online Learning Mode is active — meeting join links are shown on each timetable slot
          </p>
          <a href="/settings?tab=school" className="text-sky-200 hover:text-white text-xs underline shrink-0">
            Manage in Settings
          </a>
        </div>
      )}

      {/* ── Main content ── */}
      <div className={`max-w-screen-2xl mx-auto px-6 py-5 ${showWorkload ? 'pr-80' : ''} transition-all`}>

        <div className="h-9 mb-3 flex items-center">
          <AnimatePresence>
            {toast && <Toast msg={toast.msg} type={toast.type} onDismiss={() => setToast(null)} />}
          </AnimatePresence>
        </div>

        {activeView === 'class' && (
          !classId ? (
            <div className="bg-white border border-slate-200 rounded-xl p-14 flex flex-col items-center gap-4">
              <div className="w-14 h-14 rounded-2xl bg-indigo-50 flex items-center justify-center">
                <CalendarDays size={26} className="text-indigo-300" />
              </div>
              <div className="text-center">
                <p className="text-sm font-semibold text-slate-600">Select a class to view its timetable</p>
                <p className="text-xs text-slate-400 mt-1">Use the section tabs and class picker above</p>
              </div>
            </div>
          ) : classLoading ? (
            <div className="bg-white border border-slate-200 rounded-xl p-10 animate-pulse space-y-3">
              {[...Array(8)].map((_, i) => (
                <div key={i} className="flex gap-2">
                  <div className="w-20 h-16 bg-slate-100 rounded" />
                  {DAYS.map(d => <div key={d} className="flex-1 h-16 bg-slate-100 rounded" />)}
                </div>
              ))}
            </div>
          ) : classError ? (
            <div className="bg-white border border-red-200 rounded-xl p-8 flex flex-col items-center gap-2">
              <AlertCircle size={20} className="text-red-400" />
              <p className="text-sm text-slate-600">Failed to load timetable.</p>
            </div>
          ) : (hasStreams && !streamId) ? (
            <div className="bg-white border border-slate-200 rounded-xl p-14 flex flex-col items-center gap-4">
              <div className="w-14 h-14 rounded-2xl bg-indigo-50 flex items-center justify-center">
                <LayoutGrid size={26} className="text-indigo-300" />
              </div>
              <div className="text-center max-w-sm">
                <p className="text-sm font-semibold text-slate-600">Select a stream to view its timetable</p>
                <p className="text-xs text-slate-400 mt-1">
                  {selectedClass?.name} has {classStreamList.length} streams — each runs its own timetable, so lessons are scheduled per stream.
                </p>
              </div>
            </div>
          ) : (
            <TimetableGrid slots={classSlots} onDelete={askRemove} onEdit={openEdit} onAdd={openAdd} canEdit={canEdit} bell={bell} days={workingDays}
              emergencyMode={emergencyMode} teacherMap={teacherMap} />
          )
        )}

        {activeView === 'teacher' && (
          !teacherId ? (
            <div className="bg-white border border-slate-200 rounded-xl p-14 flex flex-col items-center gap-4">
              <div className="w-14 h-14 rounded-2xl bg-violet-50 flex items-center justify-center">
                <User size={26} className="text-violet-300" />
              </div>
              <div className="text-center">
                <p className="text-sm font-semibold text-slate-600">Select a teacher to view their schedule</p>
                <p className="text-xs text-slate-400 mt-1">Choose a teacher from the picker above</p>
              </div>
            </div>
          ) : teacherLoading ? (
            <div className="bg-white border border-slate-200 rounded-xl p-10 animate-pulse space-y-3">
              {[...Array(8)].map((_, i) => (
                <div key={i} className="flex gap-2">
                  <div className="w-20 h-16 bg-slate-100 rounded" />
                  {DAYS.map(d => <div key={d} className="flex-1 h-16 bg-slate-100 rounded" />)}
                </div>
              ))}
            </div>
          ) : (
            <TimeBandGrid
              slots={teacherSlots}
              days={workingDays}
              renderEntry={s => {
                const t = emergencyMode && s.teacherId ? teacherMap?.[s.teacherId] : null;
                const link = t ? (t.zoomPMILink || t.meetLink || null) : null;
                const platform = t?.zoomPMILink ? 'Zoom' : t?.meetLink ? 'Meet' : null;
                return (
                  <div className="rounded-md border px-2 py-1" style={colorStyle(teacherColorOf(s))}>
                    <p className="text-[12px] font-bold truncate" title={teacherClassOf(s)}>{teacherClassOf(s) || '—'}</p>
                    <p className="text-[10px] truncate">
                      {s.subject || '—'}{s.room ? ` · ${s.room}` : ''}
                    </p>
                    {s.scheduleStale && (
                      <p className="text-[9px] font-semibold text-amber-800 bg-white/80 rounded px-1">⚠ Period not in schedule — review</p>
                    )}
                    {link && (
                      <a href={link} target="_blank" rel="noopener noreferrer"
                        className="mt-1 inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-sky-600 hover:bg-sky-700 text-white text-[9px] font-semibold">
                        Join {platform}
                      </a>
                    )}
                  </div>
                );
              }}
            />
          )
        )}

        {activeView === 'overview' && <OverviewView classList={classList} days={workingDays} />}
        {activeView === 'allocation' && (
          <AllocationView
            canEdit={canEdit}
            initialTeacher={searchParams.get('teacher') || null}
            onOpenClass={(cid, sid) => { setSection('all'); setClassId(cid); setStreamId(sid || ''); setActiveView('class'); }}
          />
        )}
        {activeView === 'placement' && (
          <PlacementView
            onOpenClass={(cid, sid) => { setSection('all'); setClassId(cid); setStreamId(sid || ''); setActiveView('class'); }}
          />
        )}
        {activeView === 'generate' && canGenerate && (
          <GenerateView classList={classList} sections={sectionTabs} days={workingDays} />
        )}
        {activeView === 'students' && <StudentDaysView />}
        {activeView === 'cover'    && <CoverTab teachers={teacherList} />}
        {activeView === 'sessions' && learnerTypes && <SessionsView teachers={teacherList} rooms={roomList} canEdit={canEdit} />}

        {activeView === 'rooms' && (
          <div className="grid grid-cols-1 xl:grid-cols-3 gap-6">
            {/* Left: room registry management */}
            <div className="xl:col-span-1">
              <RoomsTab canEdit={canEdit} />
            </div>
            {/* Right: room occupancy view */}
            <div className="xl:col-span-2">
              <RoomView slots={allSlots.map(s => ({ ...s, className: s.className || classNameById[s.classId] }))} rooms={roomList} conflicts={conflicts} days={workingDays} />
            </div>
          </div>
        )}
      </div>

      {/* ── Panels & modals ── */}
      {removing && (
        <div className="fixed inset-0 z-50 bg-slate-900/30 flex items-center justify-center p-4" onClick={() => setRemoving(null)}>
          <div role="dialog" aria-modal="true" aria-label="Remove a shared lesson" className="bg-white rounded-xl shadow-2xl w-full max-w-sm p-5 space-y-3" onClick={e => e.stopPropagation()}>
            <p className="text-sm font-semibold text-slate-900">Remove {removing.subject || 'this lesson'} from which classes?</p>
            <p className="text-xs text-slate-500">
              {DAY_FULL[removing.day] ?? removing.day}{removing.startTime ? `, ${removing.startTime}–${removing.endTime}` : ''}. This is one lesson for {[classNameById[removing.classId] ?? removing.classId, ...removing.sharedWith.map(o => o.label)].join(' and ')}.
            </p>
            <div className="flex flex-col gap-2">
              <button type="button" disabled={removingNow} onClick={() => removeSlot({ id: removing.id ?? removing._id })}
                className="text-sm font-medium px-3 py-2 rounded-lg bg-slate-900 text-white disabled:opacity-50">
                Only {classNameById[removing.classId] ?? 'this class'}
              </button>
              <button type="button" disabled={removingNow} onClick={() => removeSlot({ id: removing.id ?? removing._id, all: true })}
                className="text-sm font-medium px-3 py-2 rounded-lg border border-red-200 text-red-700 hover:bg-red-50 disabled:opacity-50">
                All of these classes
              </button>
              <button type="button" onClick={() => setRemoving(null)} className="text-sm text-slate-500 px-3 py-1.5">Cancel</button>
            </div>
          </div>
        </div>
      )}
      <AnimatePresence>
        {showWorkload  && <WorkloadPanel onClose={() => setShowWorkload(false)} />}
      </AnimatePresence>

      <AnimatePresence>
        {showConflicts && (
          <ConflictsPanel conflicts={conflicts} onClose={() => setShowConflicts(false)} />
        )}
      </AnimatePresence>

      <AnimatePresence>
        {showAdd && (classId || editSlot) && (
          <AddSlotSlideOver
            classId={editSlot ? (editSlot.classId ?? classId) : classId}
            editSlot={editSlot}
            defaults={addDefaults}
            onClose={() => { setShowAdd(false); setEditSlot(null); }}
            onCreated={onSlotCreated}
            lessonPeriods={lessonPeriods}
            days={workingDays}
          />
        )}
      </AnimatePresence>

      <AnimatePresence>
        {showBell && <BellScheduleSlideOver onClose={() => setShowBell(false)} />}
      </AnimatePresence>

      <AnimatePresence>
        {showDays && (
          <TimetableSettingsModal
            settings={{ workingDays, rules: settingsData?.data?.rules ?? {} }}
            onClose={() => setShowDays(false)}
            onSaved={(r) => {
              setShowDays(false);
              qc.invalidateQueries({ queryKey: ['timetable', 'settings'] });
              qc.invalidateQueries({ queryKey: ['timetable', 'status'] });
              const days = (r.workingDays ?? []).map(d => DAY_FULL[d]).join(', ');
              showToast(r.lessonsOnRemovedDays
                ? `Saved. Working days: ${days}. ${r.lessonsOnRemovedDays} lesson${r.lessonsOnRemovedDays === 1 ? ' is' : 's are'} on a removed day — move or remove ${r.lessonsOnRemovedDays === 1 ? 'it' : 'them'}.`
                : `Saved. Working days: ${days}.`);
            }}
          />
        )}
      </AnimatePresence>

      <AnimatePresence>
        {showAvailability && selectedTeacher && (
          <AvailabilityModal
            teacher={selectedTeacher}
            teacherName={`${selectedTeacher.firstName ?? ''} ${selectedTeacher.lastName ?? ''}`.trim()}
            record={selectedAvailability}
            workingDays={workingDays}
            onClose={() => setShowAvailability(false)}
            onSaved={() => {
              setShowAvailability(false);
              qc.invalidateQueries({ queryKey: ['timetable', 'availability'] });
              qc.invalidateQueries({ queryKey: ['timetable', 'status'] });
              showToast('Availability saved.');
            }}
          />
        )}
      </AnimatePresence>

      <AnimatePresence>
        {showPublishModal && (
          <PublishModal
            publishing={publishing}
            alreadyPublished={publishStatus.published}
            warnings={publishStatus.warnings ?? []}
            ruleWarnings={publishStatus.ruleWarnings ?? []}
            ruleWarningCount={publishStatus.ruleWarningCount ?? 0}
            publishScope={publishStatus.publishScope ?? null}
            onPublish={(termLabel, scope) => doPublish({ termLabel, scope })}
            onClose={() => setShowPublishModal(false)}
          />
        )}
      </AnimatePresence>

      <AnimatePresence>
        {showImport && (
          <BulkImportSlideOver
            type="timetable"
            label="Timetable"
            showExport={access.row('timetable', 'export')}
            onClose={() => setShowImport(false)}
            onImported={() => {
              qc.invalidateQueries({ queryKey: ['timetable'] });
              showToast('Timetable import complete', 'success');
            }}
          />
        )}
      </AnimatePresence>

    </div>
  );
}
