/* ============================================================
   Exams & Assessment — v4.34.0
   - 4 tabs: Exams · Markbook · Grade Report · Configuration (admin)
   - Markbook: schedule-driven unified mark entry (replaces Results + CA Marks)
   - Teacher scoped to own classes/subjects via teaching_assignments
   - Schedule entries colour-coded active/upcoming/past
   ============================================================ */
import { useState, useMemo, useEffect, useRef, useCallback, Fragment } from 'react';
import { useBlocker } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { motion, AnimatePresence } from 'framer-motion';
import {
  FileText, Plus, X, Loader2,
  CheckCircle2, AlertTriangle, ChevronLeft, ChevronRight,
  Search, Save, Check, PenLine, Bell,
  Users2, GraduationCap, Filter, Percent, Settings,
  Tag, Layers, Info, ClipboardPaste, Lock,
  BookMarked, LockOpen, Send, XCircle, Baby, ListChecks, History,
} from 'lucide-react';
import {
  exams as examsApi,
  classes as classesApi,
  streams as streamsApi,
  academicConfig as academicConfigApi,
  subjects as subjectsApi,
  assessment as assessmentApi,
  teachingAssignments as taApi,
  markSubmissions as markSubmissionsApi,
  reportCards as reportCardsApi,
  classSubjects as classSubjectsApi,
  rcTemplates as rcTemplatesApi,
} from '@/api/client.js';
import RemindersTab   from '../grades/components/RemindersTab.jsx';
import CAConfigTab    from '../grades/components/ConfigTab.jsx';
import IndicatorMarkbook from './components/IndicatorMarkbook.jsx';
import MarkListTab from './components/MarkListTab.jsx';
import RCTemplatesSection from './components/RCTemplatesSection.jsx';
import PastResultsTab from './components/PastResultsTab.jsx';
import { TypePill, Toast, Skeleton } from '../grades/components/GradesPrimitives.jsx';
import { DEFAULT_CUSTOM_TYPES, _pct, _scoreColor } from '../grades/constants.js';
import useAuthStore from '@/store/auth.js';
import { useAccess } from '@/hooks/useAccess.js';
import { useCurrentAcademicPeriod } from '@/hooks/useCurrentAcademicPeriod.js';
import { mergeServerMarks, collectMarksToSave, remainingEdits, cellKey } from './markbookSync.js';

const LIMIT = 20;

/* ══════════════════════════════════════════════════════════════ */
export default function ExamsPage() {
  const [chosen, setTab] = useState('exams');
  const access = useAccess();
  const role = useAuthStore(s => s.session?.user?.role ?? '');
  const can  = useAuthStore(s => s.can);
  // v5.279.0: role floor, or its own Settings row ticked (the row itself, never the general module grant, so roles never re-saved in Settings look exactly as before).
  const isExamFloor = ['admin', 'superadmin', 'deputy_principal', 'exams_officer'].includes(role);
  const canCreate   = isExamFloor || can('exams__create', 'create');       // "Create / Edit Exam" row ticked
  // The row, never the general Assessment grant: teachers hold that by default.
  const canConfigure = isExamFloor || can('assessment__lock', 'update');  // Configuration + Kindergarten templates
  // Reported directly 2026-10-26 (same audit that found the Report Cards
  // publish-button bug): the Review tab (mark_submissions moderation
  // queue) was gated by canCreate — a hardcoded role list for EXAM
  // creation, unrelated to review rights, whose roles don't even match
  // the server's own floor. server/routes/mark-submissions.js enforces
  // ['admin','principal','section_head'] + hasExplicitSubGrant(req,
  // 'grades','mark_submissions','update') — mirrored here exactly, so a
  // role granted this specific permission in Settings actually sees the
  // tab, instead of only admin/superadmin/deputy_principal/exams_officer
  // ever being able to reach it.
  const canReviewSubmissions = ['admin', 'principal', 'section_head'].includes(role)
    || can('grades', 'update', 'mark_submissions');

  const TABS = [
    { id: 'exams',        label: 'Exams',                  icon: FileText,    adminOnly: false, visible: access.row('exams', 'view') || canCreate },
    { id: 'markbook',     label: 'Markbook',                icon: BookMarked,  adminOnly: false, visible: access.row('grades', 'view_grades') || access.row('grades', 'enter_marks', 'create') },
    { id: 'marklist',     label: 'Mark List',               icon: ListChecks,  adminOnly: false, visible: access.row('grades', 'view_grades') || access.strict('reports', 'mark_list_school_wide') },
    { id: 'review',       label: 'Review',                  icon: Send,        adminOnly: true, visible: canReviewSubmissions },
    { id: 'reminders',    label: 'Reminders',                icon: Bell,        adminOnly: false, visible: access.module('grades') },
    { id: 'kg-templates', label: 'Kindergarten Templates',  icon: Baby,        adminOnly: true  },
    // Same rule as the server (past-results.js _canImport): admins, or full exam rights.
    { id: 'past-results', label: 'Past Results',            icon: History,     adminOnly: true, visible: ['admin', 'superadmin'].includes(role) || can('grades__enter_marks', 'delete') },
    { id: 'config',       label: 'Configuration',           icon: Settings,    adminOnly: true  },
  ].filter(t => t.visible !== undefined ? t.visible : (!t.adminOnly || canConfigure));
  const tab = TABS.some(t => t.id === chosen) ? chosen : TABS[0]?.id;

  /* ── Shared data loaded once at page level ── */
  const { data: yearsRaw } = useQuery({
    queryKey: ['academic-config', 'years'],
    queryFn:  academicConfigApi.years.list,
    staleTime: 10 * 60_000,
  });
  const years = yearsRaw?.data ?? yearsRaw ?? [];

  /* Assessment types/weights — single source of truth is assessment_config.customTypes,
     the same config edited on the Configuration tab (ConfigTab.jsx). Falls back to
     DEFAULT_CUSTOM_TYPES only while the query is still loading. */
  const { data: assessmentCfgRaw } = useQuery({
    queryKey: ['assessment', 'config'],
    queryFn:  () => assessmentApi.getConfig(),
    staleTime: 10 * 60_000,
  });
  const customTypesForExams = assessmentCfgRaw?.data?.customTypes ?? DEFAULT_CUSTOM_TYPES;
  const assessmentWeights = customTypesForExams.map(t => ({
    assessmentType: t.key,
    label:          t.label || t.key,
    weight:         t.weight ?? 0,
  }));

  const { data: subjectsRaw } = useQuery({
    queryKey: ['subjects', 'all'],
    queryFn:  () => subjectsApi.list({ limit: 500 }),
    staleTime: 10 * 60_000,
  });
  const subjectsList = subjectsRaw?.data ?? [];

  return (
    <div className="min-h-screen bg-slate-50">
      {/* ── Warm gradient header ── */}
      <div className="relative overflow-hidden bg-gradient-to-br from-blue-700 via-indigo-700 to-violet-800 px-6 pt-5 pb-0">
        <div className="pointer-events-none absolute -top-10 -right-10 w-48 h-48 rounded-full bg-white/5" />
        <div className="pointer-events-none absolute top-4 right-36 w-28 h-28 rounded-full bg-white/5" />
        <div className="max-w-screen-xl mx-auto">
          <div className="flex items-center justify-between gap-4">
            <div className="flex items-center gap-3.5">
              <div className="w-10 h-10 rounded-xl bg-white/20 border border-white/30 flex items-center justify-center shrink-0">
                <GraduationCap size={20} className="text-white" />
              </div>
              <div>
                <div className="flex items-center gap-2.5 flex-wrap">
                  <h1 className="text-lg font-bold text-white leading-tight">Exams & Assessment</h1>
                  {assessmentWeights.length > 0 && (
                    <span className="hidden sm:inline-flex items-center gap-1 text-[10px] font-semibold bg-white/20 text-white px-2 py-0.5 rounded-full border border-white/30">
                      <Layers size={9} /> {assessmentWeights.length} types configured
                    </span>
                  )}
                </div>
                <p className="text-blue-100 text-xs mt-0.5">Schedule exams, enter results and generate grade reports</p>
              </div>
            </div>
          </div>

          {/* ── Tab bar — overflow-x-auto scrolls within its own bounds
              rather than being clipped by the header's overflow-hidden ── */}
          <div className="flex gap-0.5 mt-5 overflow-x-auto">
            {TABS.map(t => {
              const Icon = t.icon;
              const active = tab === t.id;
              return (
                <button
                  key={t.id}
                  onClick={() => setTab(t.id)}
                  className={`flex items-center gap-1.5 px-4 py-2.5 text-xs font-semibold transition rounded-t-lg whitespace-nowrap shrink-0 ${
                    active
                      ? 'bg-white text-indigo-700 shadow-sm'
                      : 'text-white/90 hover:text-white hover:bg-white/15'
                  }`}
                >
                  <Icon size={13} />
                  {t.label}
                </button>
              );
            })}
          </div>
        </div>
      </div>

      <div className="max-w-screen-xl mx-auto px-6 py-5">
        <AnimatePresence mode="wait">
          {tab === 'exams' && (
            <ExamsTab
              key="exams"
              years={years}
              assessmentWeights={assessmentWeights}
              subjectsList={subjectsList}
              canCreate={canCreate}
            />
          )}
          {tab === 'markbook' && (
            <MarkbookTab key="markbook" years={years} />
          )}
          {tab === 'marklist' && (
            <motion.div key="marklist" initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -6 }}>
              <MarkListTab years={years} />
            </motion.div>
          )}
          {tab === 'review' && canReviewSubmissions && (
            <ReviewTab key="review" years={years} />
          )}
          {tab === 'reminders' && (
            <motion.div key="reminders" initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -6 }}>
              <RemindersTab />
            </motion.div>
          )}
          {tab === 'kg-templates' && canConfigure && (
            <motion.div key="kg-templates" initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -6 }}>
              <RCTemplatesSection />
            </motion.div>
          )}
          {tab === 'past-results' && (
            <PastResultsTab key="past-results" years={years} />
          )}
          {tab === 'config' && canConfigure && (
            <motion.div key="config" initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -6 }} className="space-y-6">
              <CAConfigTab />
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </div>
  );
}

/* ── Status badge ────────────────────────────────────────────── */
const STATUS_CFG = {
  scheduled:   { label: 'Scheduled',   cls: 'bg-blue-50   text-blue-700  border-blue-200'       },
  in_progress: { label: 'In Progress', cls: 'bg-amber-50  text-amber-700 border-amber-200'      },
  completed:   { label: 'Completed',   cls: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
  cancelled:   { label: 'Cancelled',   cls: 'bg-rose-50   text-rose-700  border-rose-200'       },
  draft:       { label: 'Draft',       cls: 'bg-slate-100 text-slate-600 border-slate-200'      },
};
function StatusBadge({ status }) {
  const cfg = STATUS_CFG[status] ?? STATUS_CFG.draft;
  return <span className={`text-xs font-semibold px-2.5 py-1 rounded-full border ${cfg.cls}`}>{cfg.label}</span>;
}

/* ── Assessment type chip ─────────────────────────────────────── */
function TypeChip({ label }) {
  if (!label) return <span className="text-slate-400 text-xs">—</span>;
  return (
    <span className="inline-flex items-center gap-1 text-[11px] font-medium text-indigo-700 bg-indigo-50 border border-indigo-200 px-2 py-0.5 rounded-full">
      <Tag size={9} />{label}
    </span>
  );
}

/* ══════════════════════════════════════════════════════════════
   EXAMS TAB
   ══════════════════════════════════════════════════════════════ */
function ExamsTab({ years, assessmentWeights, subjectsList, canCreate }) {
  const qc = useQueryClient();
  const role = useAuthStore(s => s.session?.user?.role ?? '');
  const isTeacher = role === 'teacher';

  const [page, setPage]   = useState(1);
  const [search, setSearch] = useState('');
  const [showAdd,      setShowAdd]      = useState(false);
  const [showAnnounce, setShowAnnounce] = useState(false);

  const [filterYearId, setFilterYearId]               = useState('');
  const [filterTermLabel, setFilterTermLabel]           = useState('');
  const [filterAssessmentType, setFilterAssessmentType] = useState('');

  const selectedYear = years.find(y => (y.id ?? y._id?.toString()) === filterYearId);
  const yearTerms    = selectedYear?.terms ?? [];

  function onYearChange(v) { setFilterYearId(v); setFilterTermLabel(''); setPage(1); }

  const queryParams = useMemo(() => ({
    page, limit: LIMIT,
    search:         search             || undefined,
    academicYearId: filterYearId       || undefined,
    termLabel:      filterTermLabel    || undefined,
    assessmentType: filterAssessmentType || undefined,
  }), [page, search, filterYearId, filterTermLabel, filterAssessmentType]);

  const { data, isLoading, isError, error, refetch } = useQuery({
    queryKey: ['exams', 'list', queryParams],
    queryFn:  () => examsApi.list(queryParams),
    placeholderData: prev => prev,
  });
  const rows       = data?.data       ?? [];
  const pagination = data?.pagination ?? {};
  const totalPages = pagination.pages  ?? 1;
  const total      = pagination.total  ?? rows.length;

  const hasFilters = !!(filterYearId || filterTermLabel || filterAssessmentType || search);

  return (
    <motion.div initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -6 }} className="space-y-4">

      {/* ── Filter panel ── */}
      <div className="bg-white rounded-xl border border-slate-200 p-4">
        <div className="flex items-center gap-2 mb-3">
          <Filter size={13} className="text-slate-400" />
          <span className="text-xs font-semibold text-slate-600 uppercase tracking-wide">Filter Exams</span>
          {hasFilters && (
            <button
              onClick={() => { setFilterYearId(''); setFilterTermLabel(''); setFilterAssessmentType(''); setSearch(''); setPage(1); }}
              className="ml-auto text-xs text-indigo-600 hover:text-indigo-800 font-medium"
            >
              Clear all
            </button>
          )}
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
          {/* Year */}
          <div>
            <label className="block text-[11px] font-medium text-slate-500 mb-1">Academic Year</label>
            <select
              value={filterYearId}
              onChange={e => onYearChange(e.target.value)}
              className={selCls}
            >
              <option value="">All years</option>
              {years.map(y => (
                <option key={y.id ?? y._id} value={y.id ?? y._id}>
                  {y.name}{y.isCurrent ? ' ★' : ''}
                </option>
              ))}
            </select>
          </div>

          {/* Term */}
          <div>
            <label className="block text-[11px] font-medium text-slate-500 mb-1">Term</label>
            <select
              value={filterTermLabel}
              onChange={e => { setFilterTermLabel(e.target.value); setPage(1); }}
              disabled={!filterYearId || yearTerms.length === 0}
              className={`${selCls} disabled:opacity-50`}
            >
              <option value="">All terms</option>
              {yearTerms.map((t, i) => (
                <option key={t.id ?? i} value={t.name}>{t.name}</option>
              ))}
            </select>
          </div>

          {/* Assessment Type */}
          <div>
            <label className="block text-[11px] font-medium text-slate-500 mb-1">Assessment Type</label>
            <select
              value={filterAssessmentType}
              onChange={e => { setFilterAssessmentType(e.target.value); setPage(1); }}
              className={selCls}
            >
              <option value="">All types</option>
              {assessmentWeights.map((w, i) => (
                <option key={i} value={w.assessmentType}>{w.label} ({w.weight}%)</option>
              ))}
            </select>
          </div>

          {/* Search */}
          <div>
            <label className="block text-[11px] font-medium text-slate-500 mb-1">Search</label>
            <div className="relative">
              <Search size={12} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400" />
              <input
                value={search}
                onChange={e => { setSearch(e.target.value); setPage(1); }}
                placeholder="Search exams…"
                className="w-full text-sm pl-7 pr-3 py-1.5 rounded-lg border border-slate-200 bg-white focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-400 placeholder-slate-400"
              />
            </div>
          </div>
        </div>
      </div>

      {/* ── Action bar ── */}
      <div className="flex items-center justify-between gap-3">
        <p className="text-xs text-slate-500">
          {hasFilters
            ? `${total} exam${total !== 1 ? 's' : ''} match filters`
            : `${total} total exam${total !== 1 ? 's' : ''}`}
        </p>
        <div className="flex items-center gap-2">
          {isTeacher && (
            <button
              onClick={() => setShowAnnounce(true)}
              className="flex items-center gap-1.5 bg-violet-700 hover:bg-violet-800 text-white text-sm font-medium px-4 py-2 rounded-lg transition-colors"
            >
              <PenLine size={14} />
              Announce Sitting
            </button>
          )}
          {canCreate && (
            <button
              onClick={() => setShowAdd(true)}
              className="flex items-center gap-1.5 bg-indigo-700 hover:bg-indigo-800 text-white text-sm font-medium px-4 py-2 rounded-lg transition-colors"
            >
              <Plus size={14} />
              Create Exam
            </button>
          )}
        </div>
      </div>

      {/* ── Table ── */}
      {isLoading ? (
        <div className="space-y-2">
          {[...Array(5)].map((_, i) => <div key={i} className="bg-white rounded-xl border border-slate-200 h-14 animate-pulse" />)}
        </div>
      ) : isError ? (
        <ErrState msg={error?.message} onRetry={refetch} />
      ) : rows.length === 0 ? (
        <EmptyMsg
          icon={<GraduationCap size={36} />}
          title={hasFilters ? 'No exams match these filters' : 'No exams yet'}
          subtitle={
            hasFilters
              ? 'Try adjusting or clearing the filters above'
              : canCreate
                ? 'Click "Create Exam" to schedule the first assessment'
                : 'Exams will appear here once created by an admin'
          }
        />
      ) : (
        <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
          <table className="w-full text-sm">
            <thead className="bg-slate-50 border-b border-slate-100">
              <tr>
                <th className="text-left px-4 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wide">Exam</th>
                <th className="text-left px-4 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wide hidden sm:table-cell">Subject</th>
                <th className="text-left px-4 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wide hidden md:table-cell">Class</th>
                <th className="text-left px-4 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wide hidden lg:table-cell">Type</th>
                <th className="text-left px-4 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wide">Status</th>
                <th className="text-right px-4 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wide hidden lg:table-cell">Max</th>
                <th className="text-right px-4 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wide">Date</th>
                <th className="px-4 py-3"></th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {rows.map(e => (
                <tr key={e._id ?? e.id} className="hover:bg-slate-50/60 transition-colors">
                  <td className="px-4 py-3">
                    <p className="font-medium text-slate-800">{e.title}</p>
                    {e.termLabel && <p className="text-[11px] text-slate-400 mt-0.5">{e.termLabel}</p>}
                  </td>
                  <td className="px-4 py-3 text-slate-600 hidden sm:table-cell">
                    {e.subjectName ?? '—'}
                  </td>
                  <td className="px-4 py-3 text-slate-600 hidden md:table-cell">{e.className ?? '—'}</td>
                  <td className="px-4 py-3 hidden lg:table-cell">
                    <TypeChip label={e.assessmentLabel ?? null} />
                  </td>
                  <td className="px-4 py-3"><StatusBadge status={e.status} /></td>
                  <td className="px-4 py-3 text-right text-slate-500 hidden lg:table-cell">{e.maxScore ?? '—'}</td>
                  <td className="px-4 py-3 text-right text-xs text-slate-400">
                    {e.date ? new Date(e.date).toLocaleDateString('en-GB') : '—'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <PaginationBar page={page} totalPages={totalPages} total={total} limit={LIMIT} onPage={setPage} />
        </div>
      )}

      <AnimatePresence>
        {showAdd && (
          <CreateExamSlideOver
            years={years}
            assessmentWeights={assessmentWeights}
            subjectsList={subjectsList}
            onClose={() => setShowAdd(false)}
            onCreated={() => { setShowAdd(false); qc.invalidateQueries({ queryKey: ['exams'] }); }}
          />
        )}
        {showAnnounce && (
          <AnnounceSittingSlideOver
            onClose={() => setShowAnnounce(false)}
            onCreated={() => { setShowAnnounce(false); qc.invalidateQueries({ queryKey: ['exams'] }); }}
          />
        )}
      </AnimatePresence>
    </motion.div>
  );
}

/* ══════════════════════════════════════════════════════════════
   MARKBOOK TAB
   Unified mark entry: Class → Subject → Assessment (from schedule) → Grid
   ══════════════════════════════════════════════════════════════ */

/* ─── Mark state (present/ABS/MIS/EXM/INC) — consolidated here from the
   retired Exams → Results screen, since the Markbook is now where every
   assessment type's marks, including absent/exempt/incomplete, are
   entered. Kept in sync with server/utils/mark-states.js's MARK_STATES. */
const MARKBOOK_STATE_OPTIONS = [
  { value: 'present', label: '—',   title: 'Present' },
  { value: 'ABS',      label: 'ABS', title: 'Absent' },
  { value: 'MIS',      label: 'MIS', title: 'Missing — not yet entered' },
  { value: 'EXM',      label: 'EXM', title: 'Exempt — excluded from averaging' },
  { value: 'INC',      label: 'INC', title: 'Incomplete — blocks report approval' },
];

/* SubmissionBadge (submit/approve/reject UI) REMOVED 2026-10-13 —
   workflow redesign, see mark-submissions.js's header comment. The
   Markbook grid now shows a plain "Locked" pill (see MarkbookTab's
   column header) instead of the full submit/review badge. */

/* ─── Grid cell ─────────────────────────────────────────────── */
function GridCell({ value, markState = 'present', rowIdx, colIdx, isLocked, hasConflict, saved, onChange, onStateChange, onNavigate, cellRef }) {
  const nonPresent = markState !== 'present';
  // Red X: a mark still to be entered. Green tick: saved and not edited since.
  // Deliberately NOT gated on `!isLocked` — a locked cell with no value is still
  // missing, and a reviewer checking a submitted/approved subject needs to see
  // that just as much as the entering teacher does. Gating this on lock state
  // used to hide a genuinely-empty cell behind a stale green tick the moment it
  // was submitted, instead of showing the gap.
  const missing = !nonPresent && value == null;
  return (
    <div className="flex items-center gap-1">
      <input
        ref={cellRef}
        type="number" min="0" max="100" step="0.5"
        disabled={isLocked || nonPresent}
        value={nonPresent ? '' : (value ?? '')}
        title={hasConflict ? 'Not saved — someone else edited this first. Save again to overwrite.' : undefined}
        onChange={e => {
          const v = e.target.value === '' ? undefined : Number(e.target.value);
          if (v === undefined || (v >= 0 && v <= 100)) onChange(v);
        }}
        onKeyDown={e => {
          if (e.key === 'Tab')        { e.preventDefault(); onNavigate(rowIdx, colIdx, e.shiftKey ? -1 : 1, 0); }
          else if (e.key === 'Enter') { e.preventDefault(); onNavigate(rowIdx, colIdx, 0, 1); }
          else if (e.key === 'ArrowRight') { e.preventDefault(); onNavigate(rowIdx, colIdx, 1, 0); }
          else if (e.key === 'ArrowLeft')  { e.preventDefault(); onNavigate(rowIdx, colIdx, -1, 0); }
          else if (e.key === 'ArrowDown')  { e.preventDefault(); onNavigate(rowIdx, colIdx, 0, 1); }
          else if (e.key === 'ArrowUp')    { e.preventDefault(); onNavigate(rowIdx, colIdx, 0, -1); }
        }}
        className={`w-full min-w-0 rounded border px-2 py-1 text-right text-sm tabular-nums focus:outline-none transition
          ${isLocked || nonPresent
            ? 'bg-slate-100 text-slate-400 border-slate-200 cursor-not-allowed'
            : hasConflict
              ? 'border-red-300 bg-red-50 focus:border-red-500 ring-1 ring-red-200'
              : value == null
                ? 'border-slate-200 bg-white focus:border-slate-400 focus:ring-1 focus:ring-slate-900/10'
                : value >= 50
                  ? 'border-emerald-200 bg-emerald-50/40 focus:border-emerald-400'
                  : 'border-red-200 bg-red-50/40 focus:border-red-400'
          }`}
        placeholder={nonPresent ? markState : '—'}
      />
      <select
        value={markState}
        disabled={isLocked}
        onChange={e => onStateChange(e.target.value)}
        title="Mark state"
        className={`w-10 shrink-0 rounded border px-0.5 py-1 text-center text-[10px] font-medium focus:outline-none transition
          ${isLocked ? 'cursor-not-allowed text-slate-300 border-slate-200 bg-slate-100'
            : nonPresent ? 'text-amber-700 border-amber-200 bg-amber-50' : 'text-slate-400 border-slate-200 bg-white'}`}
      >
        {MARKBOOK_STATE_OPTIONS.map(o => (
          <option key={o.value} value={o.value} title={o.title}>{o.label}</option>
        ))}
      </select>
      {saved && !missing && <Check size={12} className="text-emerald-600 shrink-0" aria-label="Saved" />}
      {missing && <XCircle size={12} className="text-red-500 shrink-0" aria-label="Missing — not yet entered" />}
    </div>
  );
}

/* Subject comment for one student. Grows with its text; saves on blur, only when
   changed — independently of the marks grid's own "Save marks" button, so a
   teacher can update a comment and leave without touching any mark, or vice
   versa. `saved` drives a brief green tick (mirrors GridCell's own), since a
   silent background save otherwise looks indistinguishable from nothing
   having happened at all. */
/* State colours (2026-11): orange — no comment yet; amber — typed but not
   saved; green — saved. "Saved" comes from the stored comment itself, so it
   still shows after a reload. The characters-left count shows while typing. */
const COMMENT_MAX = 1000;
function GridComment({ value, disabled, unsaved, error, saving, onSave, onEdit }) {
  const [text, setText] = useState(value ?? '');
  const [focused, setFocused] = useState(false);
  const ref = useRef(null);
  // A refreshed stored comment replaces the box only when nothing unsaved
  // is in it, so a refresh never wipes what a teacher is still typing.
  useEffect(() => { if (!unsaved) setText(value ?? ''); }, [value]); // eslint-disable-line react-hooks/exhaustive-deps
  const state = error ? 'failed' : unsaved ? 'unsaved' : (value ?? '').trim() ? 'saved' : 'empty';
  const tone = {
    empty:   'border-orange-300 bg-orange-50/50',
    unsaved: 'border-amber-400 bg-amber-50',
    saved:   'border-emerald-300 bg-emerald-50/40',
    failed:  'border-red-300 bg-red-50/50',
  }[state];
  useEffect(() => {
    if (!ref.current) return;
    ref.current.style.height = 'auto';
    ref.current.style.height = `${ref.current.scrollHeight}px`;
  }, [text]);
  return (
    <div>
      <div className="flex items-start gap-1">
        <textarea
          ref={ref}
          rows={1}
          maxLength={COMMENT_MAX}
          value={text}
          disabled={disabled}
          onChange={e => { setText(e.target.value); onEdit?.(e.target.value); }}
          onFocus={() => setFocused(true)}
          onBlur={() => { setFocused(false); if (text !== (value ?? '')) onSave(text); }}
          placeholder={disabled ? '' : 'Comment…'}
          title={state === 'empty' ? 'No comment yet' : state === 'unsaved' ? 'Not saved yet' : state === 'failed' ? 'Not saved' : 'Comment saved'}
          className={`w-full min-w-[200px] resize-none overflow-hidden rounded border px-2 py-1 text-xs text-slate-700 focus:outline-none focus:ring-1 focus:ring-slate-900/10 disabled:bg-slate-100 disabled:text-slate-400 ${disabled ? 'border-slate-200' : tone}`}
        />
        {state === 'saved' && <Check size={12} className="text-emerald-600 shrink-0 mt-1.5" aria-label="Comment saved" />}
      </div>
      {(focused || state === 'unsaved' || state === 'failed') && !disabled && (
        <div className="flex justify-between gap-2 mt-0.5 text-[10px]">
          <span className={state === 'failed' ? 'text-red-600' : 'text-amber-700'}>
            {saving ? 'Saving…' : state === 'failed' ? `Not saved. ${error}` : state === 'unsaved' ? 'Not saved yet' : ''}
          </span>
          {focused && <span className="text-slate-400">{COMMENT_MAX - text.length} characters left</span>}
        </div>
      )}
    </div>
  );
}

/* ─── Schedule entry status ─────────────────────────────────── */
function entryStatus(entry) {
  const today = new Date().toISOString().slice(0, 10);
  if (!entry) return 'unknown';
  if (today < entry.dateFrom) return 'upcoming';
  if (today > entry.dateTo)   return 'past';
  return 'active';
}

const SCHED_BADGE = {
  active:   { cls: 'bg-emerald-100 text-emerald-700 border border-emerald-200', label: 'Active window'  },
  upcoming: { cls: 'bg-blue-100 text-blue-700 border border-blue-200',          label: 'Upcoming'       },
  past:     { cls: 'bg-amber-100 text-amber-700 border border-amber-200',       label: 'Past deadline'  },
  unknown:  { cls: 'bg-slate-100 text-slate-500 border border-slate-200',       label: ''               },
};

function MarkbookTab({ years }) {
  const qc        = useQueryClient();
  const role      = useAuthStore(s => s.session?.user?.role ?? '');
  // Only a fallback until the server answers (see `isTeacher` below the
  // assignments query): the role's NAME is not what decides the subject list.
  const roleIsTeacher = role === 'teacher';

  const [yearId,     setYearId]     = useState('');
  const [termNumber, setTermNumber] = useState('');
  const [classId,    setClassId]    = useState('');
  const [streamId,   setStreamId]   = useState('');
  const [subjectId,  setSubjectId]  = useState('');
  const [scheduleId, setScheduleId] = useState('');
  const [scores,     setScores]     = useState({});
  // Per-cell mark state (present/ABS/MIS/EXM/INC), mirrors `scores`' shape.
  // Defaults to 'present' when absent from the map — see GridCell/MARK_
  // STATE_OPTIONS below. A non-present cell carries no numeric score.
  const [markStates, setMarkStates] = useState({});
  const [dirty,      setDirty]      = useState(false);
  // Subject comments typed but not saved yet, by student id → the typed text.
  // A comment still saves on its own when the teacher leaves the box; this
  // covers the moments in between, so the one Save button, the switch guards
  // and the leave-page guards below treat an unsaved comment like an
  // unsaved mark. Cleared whenever the class/stream/subject/assessment changes.
  const [pendingComments, setPendingComments] = useState({});
  const commentsDirty = Object.keys(pendingComments).length > 0;
  const anyDirty = dirty || commentsDirty;
  const [toast,      setToast]      = useState(null);
  // BUG-003 (live endpoint) — per-cell version, mirrors `scores`' shape.
  // Populated from GET /marks (every mark now carries _v), sent back on
  // save so the server can detect a stale overwrite.
  const [versions,   setVersions]   = useState({});
  // Reported directly, twice: first, a teacher entered marks for one of
  // her two streams, switched the Stream (or Subject/Class/Assessment)
  // selector to move to the other one — same as always, no error, no
  // save button pressed in between — and found the first stream's marks
  // "disappeared". Root cause: the grid's local scores/markStates reset
  // on EVERY one of these selectors changing, with nothing checking
  // whether there was unsaved work to lose first — never silently
  // deleted server-side, silently never SENT at all. A confirm-before-
  // discard dialog closed that once, but teachers kept reporting the
  // exact same loss afterward — a dismissable dialog is exactly the kind
  // of thing that gets clicked through on autopilot when you're moving
  // fast through dozens of students, so the actual fix is to never put
  // the choice in front of them at all: save automatically before any
  // of these selectors is allowed to change, the same "Save marks" the
  // button already does, and only block the switch (with a visible
  // reason) if that save itself fails or hits a real conflict.
  async function saveBeforeSwitch() {
    if (!anyDirty) return true;
    if (commentsDirty && !(await savePendingComments())) {
      setToast({ msg: 'A comment could not be saved — nothing was changed. Please try Save again before switching.', type: 'error' });
      return false;
    }
    if (!dirty) return true;
    try {
      const res = await saveAllAsync();
      const conflicts = res?.data?.conflicts ?? [];
      if (conflicts.length > 0) {
        setToast({
          msg: `${conflicts.length} mark${conflicts.length === 1 ? '' : 's'} couldn't be saved automatically — someone else edited ${conflicts.length === 1 ? 'it' : 'them'} first. Review the highlighted cell${conflicts.length === 1 ? '' : 's'} before switching.`,
          type: 'error',
        });
        return false;
      }
      return true;
    } catch (err) {
      setToast({ msg: err?.message ?? 'Could not save your marks before switching — nothing was changed, please try Save marks again.', type: 'error' });
      return false;
    }
  }
  // Reported gap (platform audit, 2026-10-18): saveBeforeSwitch only
  // guards this page's own 6 selectors — closing the tab, the browser
  // Back button, and clicking a different sidebar page while `dirty` was
  // true all still silently discarded unsaved marks. These two guards
  // close that: a native "leave site?" prompt for the browser-level
  // exits, and an auto-save-then-proceed for in-app navigation (never a
  // dismissable confirm, same reasoning as saveBeforeSwitch above).
  useEffect(() => {
    if (!anyDirty) return;
    const handler = (e) => { e.preventDefault(); e.returnValue = ''; };
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [anyDirty]);

  const navBlocker = useBlocker(anyDirty);
  useEffect(() => {
    if (navBlocker.state !== 'blocked') return;
    (async () => {
      const ok = await saveBeforeSwitch();
      if (ok) navBlocker.proceed();
      else navBlocker.reset();
    })();
  }, [navBlocker]); // eslint-disable-line react-hooks/exhaustive-deps
  // Cells the last save rejected because someone else edited them first.
  // The typed value stays in `scores` (never silently cleared) until the
  // teacher dismisses the banner or a later save for that cell succeeds.
  const [conflicts,  setConflicts]  = useState([]);
  const cellRefs = useRef({});

  const conflictedCellKeys = useMemo(
    () => new Set(conflicts.map(c => `${c.studentId}|${c.assessmentType}${c.instance > 1 ? `_${c.instance}` : ''}`)),
    [conflicts]
  );

  /* ── Auto-select current year ── */
  const currentYear = useMemo(() => years.find(y => y.isCurrent), [years]);
  useEffect(() => {
    if (!yearId && currentYear) setYearId(currentYear.id ?? currentYear._id?.toString() ?? '');
  }, [currentYear, yearId]);

  /* ── Teaching assignments for the selected class — fetched fresh per class, the same way
     Attendance re-asks the server "which streams am I assigned in THIS class" instead of
     filtering one broad, cached list. A single global fetch (no classId) let a subject sit
     in the picker as "assigned" long after the server's own save-time check (canWriteSubject /
     unassignedPairs) had already proven otherwise — the cached list simply never re-asked.
     Server auto-scopes to the caller's own assignments; classId narrows it further. */
  const { data: assignmentsData } = useQuery({
    queryKey: ['teaching-assignments', 'mine', classId],
    queryFn:  () => taApi.list({ classId, mine: true }),
    enabled:  !!classId,
    staleTime: 5 * 60_000,
  });
  const assignments = assignmentsData?.data ?? [];
  // A teacher sees only the subjects and streams they are assigned (v5.302.0).
  // Decided by the server — the same rule its own mark/comment save applies
  // (subject-scope.js canWriteAnySubject: management roles, or Edit on
  // "View Whole-School Mark List") — not by the role being named 'teacher'.
  // Custom teaching roles (Co-Teacher, Intern, Coach) used to get the whole
  // class curriculum here, though the save refused every subject not theirs.
  const isTeacher = assignmentsData
    ? assignmentsData.pagination?.writesAnySubject !== true
    : roleIsTeacher;

  /* ── Classes — server-scoped to the caller's own assignments ──
     Was: fetch every class, then filter client-side to assignments.map
     (a.classId). That fallback silently showed EVERY class in the school
     — not just "not narrowed enough," the actual unfiltered list — for
     ANY teacher with zero rows in `assignments` (a pure homeroom/form
     teacher with no subject-teaching assignment, or a newly added
     teacher): `(isTeacher && myClassIds.length > 0)` is false the moment
     myClassIds is empty, falling straight to `allClasses`. The exam/
     assessment DATA underneath was never actually exposed by this —
     GET /exams and /assessment/marks independently re-verify scope
     server-side — but the dropdown itself violated "a teacher should
     only see their own classes and streams, strictly anywhere," and a
     teacher scheduling a NEW exam or entering CA marks for a class
     picked from it would just hit a dead end.
     assignedOnly=true reuses AttendancePage.jsx's own proven mechanism
     (resolveClassPickerScope — already handles stream-only assignments
     and is a no-op for school-level roles like admin), rather than a
     second, independently-drifting reimplementation of the same logic. */
  const { data: classesData } = useQuery({
    queryKey: ['classes', 'assessmentScope'],
    queryFn:  () => classesApi.list({ limit: 200, status: 'active', assessmentScope: true }),
    staleTime: 5 * 60_000,
  });
  /* Part-time handover (v5.340.0): learners whose subject is taught in a part-time
     session have their marks and comment entered by the session's teacher. Their
     classes and subjects join this teacher's pickers even without an assignment. */
  const { data: myHandoversData } = useQuery({
    queryKey: ['assessment', 'handovers', 'mine'],
    queryFn:  () => assessmentApi.myHandovers(),
    staleTime: 5 * 60_000,
  });
  const myHandovers = myHandoversData?.data ?? [];
  const classesList = useMemo(() => {
    const list = [...(classesData?.data ?? [])];
    const have = new Set(list.map(c => c.id ?? c._id));
    for (const h of myHandovers) {
      if (h.classId && !have.has(h.classId)) { have.add(h.classId); list.push({ id: h.classId, name: h.className || 'Class' }); }
    }
    return list;
  }, [classesData, myHandovers]);

  /* ── Subjects: from assignments for teacher, all for admin ── */
  const { data: allSubjectsData } = useQuery({
    queryKey: ['subjects', 'all'],
    queryFn:  () => subjectsApi.list({ limit: 500 }),
    staleTime: 10 * 60_000,
    enabled:  !isTeacher,
  });

  /* ── Streams: raised directly — "if lets say Year 3 which have 3
     streams taught by different teachers, have been assigned Mathematics,
     when updating results, the teacher sees only his stream, if a teacher
     is teaching more than one stream, the teacher selects the stream one
     by one." A stream-specific teaching assignment (teaching-
     assignments.js) never contributes to a teacher's whole-class scope —
     only classesApi.students'/streamsApi.students' own server-side
     narrowing already correctly scopes the roster to exactly the
     assignment's stream(s) (classes.js's own attendanceScope-independent
     fallback). What was missing is purely the picker: with two or more
     assigned streams in the same class, the old code fetched them ALL
     merged in one roster instead of forcing one stream at a time — the
     exact same "class vs stream" distinction AttendancePage.jsx already
     draws for the daily register. Derived from `assignments` (already
     fetched, already self-scoped server-side) — no new endpoint needed. */
  // Same stream list Attendance uses (streams.js ?assessmentScope=true): the streams this
  // teacher is assigned to teach in the class. Homeroom-only streams are not included.
  const { data: myStreamsData } = useQuery({
    queryKey: ['streams', 'assessmentScope', classId],
    queryFn:  () => streamsApi.list({ classId, status: 'active', limit: 50, assessmentScope: true }),
    enabled:  !!classId,
    staleTime: 5 * 60_000,
  });
  // Admins too: a class with streams is taken one stream at a time, as Attendance does.
  // For a floor role the server returns every stream of the class.
  const myStreamsForClass = useMemo(() => {
    if (!classId) return [];
    return (myStreamsData?.data ?? []).map(s => ({ id: s.id ?? s._id, name: s.name }));
  }, [isTeacher, classId, myStreamsData]);

  /* Electives: a subject not compulsory for this class. Its group is the students
     enrolled in it, across every stream, so it needs no stream. */
  const { data: classSubjectsData, isError: classSubjectsFailed, isFetching: classSubjectsFetching, refetch: refetchClassSubjects } = useQuery({
    queryKey: ['class-subjects', classId],
    queryFn:  () => classSubjectsApi.list({ classId }),
    enabled:  !!classId,
    staleTime: 5 * 60_000,
  });
  // Until the class's subject settings are here we cannot know whether a subject
  // is optional, so no student list is asked for (v5.319.0). It used to fall
  // back to the whole class, listing students who do not take the subject.
  const subjectRulesReady = !!classSubjectsData?.data;
  const isElectiveSubject = !!subjectId && (classSubjectsData?.data ?? []).some(r => r.subjectId === subjectId && r.isCompulsoryForClass === false);
  // This teacher has the class+subject only through part-time sessions (v5.340.0).
  const handoverOnly = isTeacher && !!classId && !!subjectId
    && !assignments.some(a => a.classId === classId && a.subjectId === subjectId)
    && myHandovers.some(h => h.classId === classId && h.subjectId === subjectId);
  // The stream the roster is actually for. A teacher with exactly one assigned stream
  // in this class is not asked to pick it, but the roster is already scoped to it, so
  // submissions must carry it too. Without this a submission had no stream and locked
  // every stream of the class, including marks another teacher entered.
  // Reported directly: "the list is general, can you separate it per class" — a
  // teacher assigned a SPECIFIC stream for an elective (Kiswahili taught by a
  // different teacher per stream, even though the subject itself is optional
  // school-wide) still got every enrolled student across every stream merged
  // into one roster, because isElectiveSubject used to force activeStreamId to
  // '' unconditionally, ignoring subjectStreams entirely. subjectStreams is
  // already derived purely from THIS teacher's own assignments regardless of
  // elective status, so it's computed and used identically either way now —
  // only a teacher with NO stream-specific assignment at all for this elective
  // (a genuine whole-subject grant) falls back to the merged, enrollment-only
  // roster below.
  const subjectStreams = useMemo(() => {
    if (!classId || !subjectId) return [];
    if (!isTeacher) return myStreamsForClass;
    const seen = new Set();
    return assignments
      .filter(a => a.classId === classId && a.subjectId === subjectId && a.streamId)
      .map(a => ({ id: a.streamId, name: a.streamName }))
      .filter(x => !seen.has(x.id) && seen.add(x.id));
  }, [isTeacher, assignments, classId, subjectId, myStreamsForClass]);
  const needsStreamSelection = subjectStreams.length > 1;
  const activeStreamId = streamId || (subjectStreams.length === 1 ? subjectStreams[0].id : '');

  // Reported directly (2026-10-15): logged in as admin, picking a class then a
  // subject the class's curriculum never offered, the roster still loaded (the
  // whole class) and marks could be entered for it — "I can enter marks for a
  // subject no student is enrolled for." The server now hard-refuses that write
  // regardless of role (see elective-scope.js's isInCurriculum), but the admin
  // picker itself offered every subject in the school, same bug class already
  // fixed for the Kindergarten Template's subject picker (ab7b90c) — scope it to
  // this class's own curriculum so the invalid combination is never reachable.
  /* ── Kindergarten / competency-band indicator mode ──
     A class resolves to AT MOST one rc_template (explicit classIds
     override, else a section default — see rc-template-scale.js). Such a
     class is marked only by competency indicators, and only for the
     subjects in its template (v5.290.0): any other subject is left out of
     the picker below, since it has no indicators and never reaches the
     Kindergarten report card. The server refuses numeric marks for these
     classes too (assessment.js /marks). */
  const { data: rcTemplateData, isFetched: rcTemplateFetched } = useQuery({
    queryKey: ['rc-templates', 'resolve', classId],
    queryFn:  () => rcTemplatesApi.resolve(classId),
    enabled:  !!classId,
    staleTime: 60_000,
  });
  const resolvedTemplate = rcTemplateData?.data ?? null;
  const templateResolved = !classId || rcTemplateFetched;

  const subjectsList = useMemo(() => {
    const all = _baseSubjects();
    if (!resolvedTemplate) return all;
    const inTemplate = new Set((resolvedTemplate.subjects ?? []).map(s => s.subjectId));
    return all.filter(s => inTemplate.has(s.id ?? s._id));
  }, [isTeacher, assignments, myHandovers, classId, allSubjectsData, classSubjectsData, resolvedTemplate]); // eslint-disable-line react-hooks/exhaustive-deps

  // A subject picked before the class's template loaded, or kept from another class, is cleared.
  useEffect(() => {
    if (!resolvedTemplate || !subjectId || !subjectsList.length) return;
    if (!subjectsList.some(s => (s.id ?? s._id) === subjectId)) setSubjectId('');
  }, [resolvedTemplate, subjectsList, subjectId]);

  function _baseSubjects() {
    // Nothing until the server has said whose subjects these are, so a
    // narrowed caller never sees the whole curriculum flash up first.
    if (!classId || !assignmentsData) return [];
    if (isTeacher) {
      const seen = new Set();
      // Whole-class assignments (electives) are always offered; stream assignments only for the chosen stream.
      return [
        ...assignments.filter(a => a.classId === classId).map(a => ({ id: a.subjectId, name: a.subjectName })),
        ...myHandovers.filter(h => h.classId === classId).map(h => ({ id: h.subjectId, name: h.subjectName })),
      ].filter(s => s.id && !seen.has(s.id) && seen.add(s.id));
    }
    if (!classId) return [];
    const curriculumIds = new Set((classSubjectsData?.data ?? []).map(r => r.subjectId));
    return (allSubjectsData?.data ?? []).filter(s => curriculumIds.has(s.id));
  }

  /* ── Assessment schedule ── */
  const { data: scheduleData } = useQuery({
    queryKey: ['assessment', 'schedule', yearId],
    queryFn:  () => assessmentApi.getSchedule({ academicYearId: yearId || undefined }),
    staleTime: 5 * 60_000,
  });
  const allSchedule = scheduleData?.data ?? [];

  const filteredSchedule = useMemo(() =>
    termNumber ? allSchedule.filter(s => String(s.termNumber) === termNumber) : allSchedule,
    [allSchedule, termNumber]
  );

  const selectedEntry = filteredSchedule.find(s => s.id === scheduleId);

  /* ── Assessment config (for instances) ── */
  const { data: configData } = useQuery({
    queryKey: ['assessment', 'config'],
    queryFn:  () => assessmentApi.getConfig(),
    staleTime: 10 * 60_000,
  });
  const customTypes = configData?.data?.customTypes ?? DEFAULT_CUSTOM_TYPES;

  /* ── Columns from selected schedule entry ── */
  const cols = useMemo(() => {
    if (!selectedEntry) return [];
    const type      = customTypes.find(t => t.key === selectedEntry.assessmentType);
    const instances = type?.instances ?? 1;
    return Array.from({ length: instances }, (_, i) => ({
      typeKey:  selectedEntry.assessmentType,
      instance: i + 1,
      // Keyed by this column's OWN instance number, not whether the type has 2+ instances overall —
      // the same rule the reload-from-server effect, the conflict keys and the saved-tick keys all
      // use. Keying this by the aggregate `instances` count instead made the first instance column's
      // colId ("TYPE_1") disagree with what a reload writes for instance 1 (bare "TYPE"), so a mark
      // saved correctly in the database rendered as empty the moment the grid reloaded it.
      colId:    (i + 1) > 1 ? `${selectedEntry.assessmentType}_${i + 1}` : selectedEntry.assessmentType,
      colLabel: instances > 1 ? `${selectedEntry.typeCode ?? selectedEntry.assessmentType} ${i + 1}` : (selectedEntry.typeCode ?? selectedEntry.assessmentType),
      color:    type?.color ?? 'sky',
      weight:   type?.weight,
    }));
  }, [selectedEntry, customTypes]);

  /* ── Students — per-stream whenever this subject actually resolves to
     one, whether the teacher had to pick it (needsStreamSelection) or it
     auto-resolved because they only have one real stream for THIS
     subject (activeStreamId). Reported directly: a teacher (Ms Annet,
     Year 2 History) teaching a different subject in a DIFFERENT single
     stream of the same class saw that other stream's students mixed
     into her History roster too. Root cause — the comment this replaces
     was wrong: classesApi's assessmentScope fallback (scopeEngine.js's
     resolveAssessmentScope) narrows by every stream the teacher is
     assigned ACROSS ALL SUBJECTS in the class, not just the one relevant
     to the subject currently selected — correct for a genuine whole-
     class grant (subjectStreams.length === 0), but wrong the moment a
     single-stream subject has a sibling assignment elsewhere in the same
     class. Querying streamsApi directly with the already-resolved
     activeStreamId (exactly like the 2+-streams case already does)
     scopes to that one real stream, full stop — no merging possible. ── */
  const { data: studentsData, isLoading: studentsLoading } = useQuery({
    queryKey: isElectiveSubject
      ? ['classes', classId, 'elective', subjectId, activeStreamId || 'all', 'students']
      : activeStreamId
        ? ['streams', activeStreamId, 'students']
        : ['classes', classId, 'students'],
    queryFn: () => isElectiveSubject
      // activeStreamId here means this teacher has their OWN stream-specific
      // assignment for this elective — narrow to that stream's enrolled
      // students, not every stream's. classes.js's own roster route is the
      // only one that understands electiveSubjectId, so a stream-specific
      // elective still goes through it (with streamId) rather than
      // streamsApi, which has no elective concept at all.
      ? classesApi.students(classId, { limit: 500, status: 'active', electiveSubjectId: subjectId, ...(activeStreamId ? { streamId: activeStreamId } : {}) })
      : activeStreamId
      ? streamsApi.students(activeStreamId, { limit: 500, status: 'active' })
      // Only reached for a genuine whole-class grant (subjectStreams.length
      // === 0 — no per-stream assignment for this subject at all).
      // assessmentScope=true here closes the same school-level-role-with-
      // a-real-stream-assignment gap already fixed for Attendance/Lessons.
      : classesApi.students(classId, { limit: 500, status: 'active', assessmentScope: true }),
    enabled:  !!classId && !!subjectId && subjectRulesReady && (!needsStreamSelection || !!streamId) && !handoverOnly,
    // Who takes an optional subject can be changed by someone else at any time.
    staleTime: isElectiveSubject ? 0 : 5 * 60_000,
  });
  // Only the part-timers handed to this teacher: their own learners, nobody else in the class.
  const students = handoverOnly
    ? myHandovers
        .filter(h => h.classId === classId && h.subjectId === subjectId)
        .map(h => { const [firstName, ...rest] = (h.name || '').split(' '); return { id: h.studentId, firstName, lastName: rest.join(' '), admissionNumber: h.admissionNumber, streamId: h.streamId }; })
    : (studentsData?.data ?? []);
  // Learners of this class handed to a part-time session teacher for this subject:
  // shown read-only here, with who enters them.
  const { data: classHandoversData } = useQuery({
    queryKey: ['assessment', 'handovers', classId, subjectId],
    queryFn:  () => assessmentApi.handovers({ classId, subjectId }),
    enabled:  !!classId && !!subjectId && !handoverOnly,
    staleTime: 60_000,
  });
  const handedTo = useMemo(() => {
    const mine = new Set(myHandovers.filter(h => h.subjectId === subjectId).map(h => h.studentId));
    const out = {};
    if (isTeacher) for (const h of classHandoversData?.data ?? []) if (!mine.has(h.studentId)) out[h.studentId] = h.teacherName || 'their session teacher';
    return out;
  }, [isTeacher, classHandoversData, myHandovers, subjectId]);

  const canQuery = !!(classId && (!needsStreamSelection || streamId) && subjectId && selectedEntry);

  // Kindergarten template for this class: resolved above, next to the subject list.
  const templateSubject  = resolvedTemplate?.subjects?.find(s => s.subjectId === subjectId) ?? null;

  /* ── Existing marks ──
     academicYearId included in both the fetch and the query key — Academic
     Year & Term Dependency Map, finding #2. Without it, switching the year
     picker while keeping the same class/subject/term/type returned (or
     served from cache) marks from whichever year happened to be saved
     under that same classId+subjectId+termNumber+type, since class IDs
     persist across years. */
  // Reported directly (2026-10-18): "I can't see my marks, they
  // disappeared — I logged out and opened it again and they were there."
  // DB-verified intact and correctly timestamped — not data loss. Root
  // cause traced here: this query had NO error handling at all. If the
  // fetch failed for any transient reason (a slow/unreliable connection —
  // a real condition for many schools), the grid just kept whatever
  // `scores` state it had with zero visible indication anything had gone
  // wrong — indistinguishable from "no marks entered yet," and the exact
  // thing that pushes a teacher toward re-typing marks that were actually
  // already saved. A full logout/login (or any hard reload) bypasses
  // whatever failed and fetches fresh, which is why that "fixed" it.
  const { data: existingData, isError: marksLoadError, isFetching: marksFetching, refetch: refetchMarks } = useQuery({
    queryKey: ['assessment', 'marks', { classId, subjectId, assessmentType: selectedEntry?.assessmentType, termNumber: selectedEntry?.termNumber, academicYearId: selectedEntry?.academicYearId }],
    queryFn:  () => assessmentApi.getMarks({
      classId,
      subjectId,
      termNumber:     selectedEntry.termNumber,
      assessmentType: selectedEntry.assessmentType,
      academicYearId: selectedEntry.academicYearId || undefined,
    }),
    enabled:  canQuery,
    staleTime: 30_000,
    retry: 2,
  });

  /* ── Saved marks → screen (v5.315.2) ──
     One effect for both "a different sheet was picked" and "saved marks
     arrived". They used to be two effects, and the reset one was declared
     after the sync one: going back to a sheet whose marks were already in
     the query cache (any sheet opened in the last few minutes) ran both in
     the same commit, the reset won, and the grid stayed blank, because the
     cached marks never changed again to re-fill it. Switching the stream
     did the same, since the stream is not part of the marks query.
     Typed-but-unsaved cells (editedRef) keep the teacher's value when the
     saved marks arrive; see markbookSync.js. */
  const sheetKey = `${classId}|${streamId}|${subjectId}|${scheduleId}`;
  const lastSheetKeyRef = useRef(null);
  // cell key -> edit number, for every cell typed into since its last successful save.
  const editedRef = useRef(new Map());
  const editSeqRef = useRef(0);
  const scoresRef = useRef(scores);
  const markStatesRef = useRef(markStates);
  scoresRef.current = scores;
  markStatesRef.current = markStates;
  useEffect(() => {
    const switched = lastSheetKeyRef.current !== sheetKey;
    lastSheetKeyRef.current = sheetKey;
    if (switched) {
      editedRef.current = new Map();
      setConflicts([]); setPendingComments({}); setCommentErrors({}); setSavingIds({});
    }
    if (!existingData?.data) {
      if (switched) { setScores({}); setVersions({}); setMarkStates({}); setDirty(false); }
      return;
    }
    // A conflicted cell keeps the teacher's typed value (BUG-003). After a
    // switch nothing typed belongs to the new sheet, so nothing is kept.
    const keepKeys = switched ? [] : [...new Set([...editedRef.current.keys(), ...conflictedCellKeys])];
    const merged = mergeServerMarks({
      serverMarks: existingData.data,
      prevScores:  switched ? {} : scoresRef.current,
      prevStates:  switched ? {} : markStatesRef.current,
      keepKeys,
    });
    setScores(merged.scores);
    setVersions(merged.versions);
    setMarkStates(merged.markStates);
    // A cell typed into and emptied again shows the saved mark and is no longer unsaved.
    const keptSet = new Set(merged.kept);
    const stillEdited = new Map([...editedRef.current].filter(([k]) => keptSet.has(k)));
    editedRef.current = stillEdited;
    setDirty(stillEdited.size > 0 || conflictedCellKeys.size > 0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [existingData, sheetKey]);

  // Cells saved in this session and not edited since. Drives the green tick.
  const [savedKeys, setSavedKeys] = useState(() => new Set());
  const pendingSaveRef = useRef([]);
  // edit numbers of the cells in the save on its way (see remainingEdits).
  const sentEditsRef = useRef(new Map());
  const markEdited = useCallback((studentId, colId) => {
    editSeqRef.current += 1;
    editedRef.current.set(cellKey(studentId, colId), editSeqRef.current);
  }, []);
  const setCell = useCallback((studentId, colId, value) => {
    markEdited(studentId, colId);
    setScores(prev => ({ ...prev, [studentId]: { ...(prev[studentId] ?? {}), [colId]: value } }));
    setSavedKeys(prev => {
      const key = `${studentId}|${colId}`;
      if (!prev.has(key)) return prev;
      const next = new Set(prev); next.delete(key); return next;
    });
    setDirty(true);
  }, [markEdited]);

  const setCellState = useCallback((studentId, colId, state) => {
    markEdited(studentId, colId);
    setMarkStates(prev => ({ ...prev, [studentId]: { ...(prev[studentId] ?? {}), [colId]: state } }));
    // Switching away from 'present' clears any typed score so a stale
    // number can never be silently sent alongside a non-present state.
    if (state !== 'present') {
      setScores(prev => ({ ...prev, [studentId]: { ...(prev[studentId] ?? {}), [colId]: undefined } }));
    }
    setDirty(true);
  }, [markEdited]);

  const navigate = useCallback((rowIdx, colIdx, dc, dr) => {
    const el = cellRefs.current[`${Math.max(0, Math.min(students.length - 1, rowIdx + dr))}_${Math.max(0, Math.min(cols.length - 1, colIdx + dc))}`];
    if (el) { el.focus(); el.select(); }
  }, [cols.length, students.length]);

  /* ── Submission / moderation status (mark_submissions) ──
     Wires the existing submit -> review/approve -> lock -> unlock-request
     workflow (server/routes/mark-submissions.js) into the Markbook — it
     was fully built and tested but had no UI anywhere. One submission
     record exists per (class, subject, term, assessmentType, instance),
     so a multi-instance assessment type (e.g. CA 1/CA 2) can have each
     instance at a different stage — tracked per column, not as one
     grid-wide status. */
  const { data: submissionsData, refetch: refetchSubmissions } = useQuery({
    queryKey: ['markSubmissions', { classId, streamId: activeStreamId, subjectId, termNumber: selectedEntry?.termNumber, assessmentType: selectedEntry?.assessmentType, academicYearId: selectedEntry?.academicYearId }],
    // academicYearId included — found during a full exam-config → Markbook
    // → report-card flow audit: omitting it meant a DIFFERENT year's
    // submission for the same class/subject/term/type/instance could
    // surface here, showing the wrong lock/submitted/approved status (or
    // hiding the real current-year one) in submissionByInstance below.
    queryFn:  () => markSubmissionsApi.list({ classId, streamId: activeStreamId || undefined, subjectId, termNumber: selectedEntry.termNumber, assessmentType: selectedEntry.assessmentType, academicYearId: selectedEntry.academicYearId || undefined }),
    enabled:  canQuery,
    staleTime: 15_000,
  });
  const submissionByInstance = useMemo(() => {
    const map = {};
    for (const s of submissionsData?.data ?? []) map[s.instance] = s;
    return map;
  }, [submissionsData]);
  // Submit-for-review no longer blocks editing (2026-10-13 workflow
  // redesign) — only 'locked' (set automatically at report-card publish
  // time) makes an instance read-only now.
  const isInstanceReadOnly = useCallback(
    (instance) => submissionByInstance[instance]?.status === 'locked',
    [submissionByInstance]
  );

  /* ── Subject comments, one per student for this subject ──
     Stored per subject per term (report_card_draft_comments). The toggle on the
     assessment decides whether the comment column is shown for it.
     Same rule as the server (report-cards.js _canWriteSubjectComments): the
     right to enter marks, or the older report-cards Edit right. */
  const canComment = useAuthStore(s => s.can('grades', 'create') || s.can('report_cards', 'update'));
  const commentsOn = !!selectedEntry && selectedEntry.commentsEnabled !== false;
  const { data: draftCommentsByStudent } = useQuery({
    queryKey: ['reportCards', 'draftComments', { classId, termNum: Number(selectedEntry?.termNumber), yearId: selectedEntry?.academicYearId || undefined }],
    queryFn:  () => reportCardsApi.draftComments.list({ classId, termNumber: Number(selectedEntry.termNumber), academicYearId: selectedEntry.academicYearId || undefined }),
    enabled:  canQuery && commentsOn,
    staleTime: 15_000,
    select: (res) => Object.fromEntries((res?.data ?? []).map(c => [c.studentId, c])),
  });
  // Same endpoint and payload as before. The subject/class/term are passed in
  // with each save, so a save started just before the teacher switches subject
  // still lands on the subject it was typed for.
  // Which learner's comment could not be saved, and why — shown under its box.
  const [commentErrors, setCommentErrors] = useState({});
  const [savingIds, setSavingIds] = useState({});
  const { mutateAsync: saveCommentAsync, isPending: savingComments } = useMutation({
    // The assessment goes along so the comment opens whenever its marks do.
    mutationFn: ({ studentId, subjectId: subj, classId: cls, termNumber: term, academicYearId, assessmentType, instance, text }) =>
      reportCardsApi.draftComments.saveSubject(studentId, subj, { classId: cls, termNumber: term, academicYearId, assessmentType, instance, comment: text }),
    onSuccess: (_data, { studentId, subjectId: subj, classId: cls, termNumber: term, academicYearId, text }) => {
      // Show it saved now; the class list is refreshed behind it. Waiting for
      // that refresh made each box wait for every other box's save.
      qc.setQueryData(['reportCards', 'draftComments', { classId: cls, termNum: term, yearId: academicYearId }], (old) => {
        if (!Array.isArray(old?.data)) return old;
        const has = old.data.some(d => d.studentId === studentId);
        const rows = has ? old.data : [...old.data, { studentId, subjectComments: {} }];
        return { ...old, data: rows.map(d => (d.studentId === studentId ? { ...d, subjectComments: { ...d.subjectComments, [subj]: text } } : d)) };
      });
      qc.invalidateQueries({ queryKey: ['reportCards', 'draftComments'] });
      // Only clear the "not saved" state if nothing new was typed meanwhile.
      if (subj !== subjectId) return;
      setPendingComments(prev => {
        if (prev[studentId] !== text) return prev;
        const next = { ...prev }; delete next[studentId]; return next;
      });
    },
    onError: (err, { studentId, subjectId: subj }) => {
      const msg = err?.message ?? 'Could not save the comment.';
      if (subj === subjectId) setCommentErrors(prev => ({ ...prev, [studentId]: msg }));
      setToast({ msg, type: 'error' });
    },
  });
  // One save per student+subject+text at a time: leaving the box and pressing
  // Save in the same click would otherwise send the same comment twice.
  const commentSavesRef = useRef(new Map());
  function saveComment(studentId, text) {
    const key = `${studentId}|${subjectId}|${selectedEntry?.termNumber}|${selectedEntry?.academicYearId ?? ''}|${text}`;
    const running = commentSavesRef.current.get(key);
    if (running) return running;
    setCommentErrors(prev => { if (!(studentId in prev)) return prev; const next = { ...prev }; delete next[studentId]; return next; });
    setSavingIds(prev => ({ ...prev, [studentId]: key }));
    const p = saveCommentAsync({
      studentId, subjectId, classId, termNumber: Number(selectedEntry.termNumber),
      academicYearId: selectedEntry.academicYearId || undefined,
      assessmentType: selectedEntry.assessmentType, instance: selectedEntry.instance ?? 1, text,
    }).finally(() => {
      commentSavesRef.current.delete(key);
      setSavingIds(prev => { if (prev[studentId] !== key) return prev; const next = { ...prev }; delete next[studentId]; return next; });
    });
    commentSavesRef.current.set(key, p);
    return p;
  }
  // Read the latest typed comments at the moment of saving (not those of the
  // render the click came from), so a comment the box already saved on its
  // own is not sent a second time.
  const pendingCommentsRef = useRef(pendingComments);
  pendingCommentsRef.current = pendingComments;
  async function savePendingComments() {
    const entries = Object.entries(pendingCommentsRef.current);
    if (entries.length === 0) return true;
    const results = await Promise.allSettled(entries.map(([sid, text]) => saveComment(sid, text)));
    return results.every(r => r.status === 'fulfilled');
  }
  function editComment(studentId, text) {
    setCommentErrors(prev => { if (!(studentId in prev)) return prev; const next = { ...prev }; delete next[studentId]; return next; });
    const saved = draftCommentsByStudent?.[studentId]?.subjectComments?.[subjectId] ?? '';
    setPendingComments(prev => {
      if (text === saved) {
        if (!(studentId in prev)) return prev;
        const next = { ...prev }; delete next[studentId]; return next;
      }
      return prev[studentId] === text ? prev : { ...prev, [studentId]: text };
    });
  }
  // Comments are never locked (2026-10-11) — a teacher can submit marks
  // then write the comment after, or write it first and submit marks
  // later, in either order. Nothing about marks status, submission
  // state, or the assessment-schedule lock disables this field any more.

  // Submit-for-review / approve / reject — REMOVED 2026-10-13 (workflow
  // redesign): a teacher now has full autonomy over marks until the
  // report card is published, which locks automatically. See
  // mark-submissions.js's header comment for the full rationale. Only
  // the request-unlock path (for a rare post-publish correction) is
  // still reachable, from the Review tab below.

  /* ── Clipboard paste (TSV from Excel/Sheets) ── */
  const handlePaste = useCallback((e) => {
    // This grid-wide listener exists for Excel paste into mark cells. The comment column lives in
    // the same scrollable area, and an unconditional preventDefault() here was swallowing every
    // paste into its textarea — nothing inserted, no error. Only a mark cell (one of cellRefs) is
    // ours to intercept; anything else gets the browser's normal paste.
    const isMarkCell = Object.values(cellRefs.current).includes(e.target);
    if (!isMarkCell) return;
    e.preventDefault();
    const text = e.clipboardData.getData('text/plain');
    if (!text.trim()) return;
    const rows = text.trim().split('\n').map(r => r.split('\t'));
    const focusedKey = Object.keys(cellRefs.current).find(k => cellRefs.current[k] === document.activeElement);
    if (!focusedKey) return;
    const [startRow, startCol] = focusedKey.split('_').map(Number);
    const newScores = { ...scores };
    rows.forEach((cells, dr) => {
      const rIdx = startRow + dr;
      if (rIdx >= students.length) return;
      const sid = students[rIdx]?.id ?? students[rIdx]?._id;
      if (!sid) return;
      newScores[sid] = { ...(newScores[sid] ?? {}) };
      cells.forEach((cell, dc) => {
        const cIdx = startCol + dc;
        if (cIdx >= cols.length) return;
        const v = parseFloat(cell.replace(',', '.'));
        if (!isNaN(v) && v >= 0 && v <= 100) { newScores[sid][cols[cIdx].colId] = v; markEdited(sid, cols[cIdx].colId); }
      });
    });
    setScores(newScores);
    setDirty(true);
  }, [scores, students, cols, markEdited]);

  /* ── Save ── */
  const { mutate: saveAll, mutateAsync: saveAllAsync, isPending: saving } = useMutation({
    mutationFn: async () => {
      // A column locked by a published report (e.g. HW 1 after the Mid-Term
      // report) is read-only and never resent. Untouched cells are skipped.
      // academicYearId comes from the schedule entry (Academic Year & Term
      // Dependency Map, finding #2). _v only for cells that already exist
      // (BUG-003). See collectMarksToSave in markbookSync.js.
      const marksToSave = collectMarksToSave({
        students, cols, scores, markStates, versions,
        isReadOnly: isInstanceReadOnly,
        base: { subjectId, classId, academicYearId: selectedEntry.academicYearId, termNumber: selectedEntry.termNumber },
      });
      pendingSaveRef.current = marksToSave.map(m => ({ sid: m.studentId, typeKey: m.assessmentType, instance: m.instance }));
      // v5.315.2 — nothing new on the sheet: say so instead of sending an
      // empty save the server rejects ("marks: Array must contain at least
      // 1 element(s)"), which teachers read as their marks being lost.
      if (marksToSave.length === 0) return { nothingToSave: true, data: { conflicts: [] } };
      sentEditsRef.current = new Map(editedRef.current);
      return assessmentApi.bulkMarks({ marks: marksToSave });
    },
    onSuccess: (res) => {
      if (res?.nothingToSave) {
        editedRef.current = new Map();
        setDirty(false);
        setToast({ msg: 'Nothing new to save — every mark on this sheet is already saved.', type: 'success' });
        return;
      }
      const newConflicts = res?.data?.conflicts ?? [];
      // Accepted cells are no longer unsaved, unless typed into again meanwhile.
      editedRef.current = remainingEdits({
        edited: editedRef.current,
        sent: sentEditsRef.current,
        conflictKeys: new Set(newConflicts.map(c => cellKey(c.studentId, `${c.assessmentType}${c.instance > 1 ? `_${c.instance}` : ''}`))),
      });
      sentEditsRef.current = new Map();
      qc.invalidateQueries({ queryKey: ['assessment', 'marks'] });
      qc.invalidateQueries({ queryKey: ['assessment', 'report'] });
      setConflicts(newConflicts);
      // Green tick only for cells the server accepted (conflicts stay unticked).
      const conflictSet = new Set(newConflicts.map(c => `${c.studentId}|${c.assessmentType}${c.instance > 1 ? `_${c.instance}` : ''}`));
      setSavedKeys(new Set(
        pendingSaveRef.current
          .filter(p => !conflictSet.has(`${p.sid}|${p.typeKey}${p.instance > 1 ? `_${p.instance}` : ''}`))
          .map(p => {
            const col = cols.find(c => c.typeKey === p.typeKey && c.instance === p.instance);
            return col ? `${p.sid}|${col.colId}` : null;
          })
          .filter(Boolean)
      ));
      if (newConflicts.length > 0) {
        setToast({
          msg: `${newConflicts.length} mark${newConflicts.length === 1 ? '' : 's'} couldn't be saved — someone else edited ${newConflicts.length === 1 ? 'it' : 'them'} first. See below.`,
          type: 'error',
        });
        // dirty stays true — the conflicted cells are still unsaved. The
        // existingData-sync effect will flip it back once fresh data lands.
      } else {
        // Still unsaved only if a cell was typed into while this save was on its way.
        setDirty(editedRef.current.size > 0);
        setToast({ msg: 'Marks saved successfully.', type: 'success' });
      }
    },
    onError: err => {
      setToast({ msg: err?.message ?? 'Save failed.', type: 'error' });
      // The server is authoritative on who may write which subject (canWriteSubject /
      // unassignedPairs). A "not assigned to teach" rejection here means the cached
      // assignment list that made this subject show as "assigned to you" in the picker
      // above is wrong or stale — refetch it so the picker stops offering a subject the
      // server has just proven cannot be saved. Raised directly: a subject appeared as
      // assigned yet every save of it was rejected.
      if (err?.message?.includes('not assigned to teach')) {
        qc.invalidateQueries({ queryKey: ['teaching-assignments', 'mine'] });
      }
    },
  });

  /* ── One Save for marks and comments ──
     Marks go through the same bulk save as before (skipped when the
     assessment is locked; comments open with the marks). Comments go through
     the same per-student save the comment box already uses on its own. */
  async function saveEverything() {
    const marksLocked = selectedEntry?.isLocked ?? false;
    const doMarks = dirty && !marksLocked;
    const doComments = commentsDirty;
    // Comments first: a comment the box is already saving on its own (the
    // teacher clicked Save straight from the comment box) is joined, not resent.
    const commentsOk = doComments ? await savePendingComments() : true;
    let marksOk = true;
    let marksConflicts = 0;
    let marksNothing = false;
    if (doMarks) {
      try {
        const res = await saveAllAsync();
        marksConflicts = (res?.data?.conflicts ?? []).length;
        marksNothing = !!res?.nothingToSave;
      } catch { marksOk = false; }
    }
    // The marks save and each comment save already report their own errors.
    if (!marksOk || !commentsOk || marksConflicts > 0) return;
    if (marksNothing && doComments) setToast({ msg: 'Comments saved. No new marks to save.', type: 'success' });
    else if (doMarks && doComments) setToast({ msg: 'Marks and comments saved.', type: 'success' });
    else if (doComments)       setToast({ msg: 'Comments saved.', type: 'success' });
  }

  /* ── Progress for this marksheet ──
     A student's marks count as entered when every column has a mark or a
     recorded state (Absent, Exempt…). A comment counts once it is saved. */
  const progress = useMemo(() => {
    const total = students.length;
    let marks = 0, comments = 0;
    for (const s of students) {
      const sid = s.id ?? s._id;
      if (cols.length > 0 && cols.every(col =>
        scores[sid]?.[col.colId] != null || (markStates[sid]?.[col.colId] ?? 'present') !== 'present'
      )) marks++;
      if ((draftCommentsByStudent?.[sid]?.subjectComments?.[subjectId] ?? '').trim()) comments++;
    }
    return { total, marks, comments };
  }, [students, cols, scores, markStates, draftCommentsByStudent, subjectId]);

  const status = entryStatus(selectedEntry);
  const badge  = SCHED_BADGE[status];
  const ready  = canQuery && students.length > 0;

  function studentName(studentId) {
    const s = students.find(st => (st.id ?? st._id) === studentId);
    return s ? `${s.firstName} ${s.lastName}` : studentId;
  }

  /* ── Column stats ── */
  const colStats = useMemo(() => {
    if (!ready) return {};
    const stats = {};
    for (const col of cols) {
      const vals = students.map(s => scores[s.id ?? s._id]?.[col.colId]).filter(v => v != null).map(Number);
      if (!vals.length) { stats[col.colId] = null; continue; }
      stats[col.colId] = {
        avg:  vals.reduce((a, b) => a + b, 0) / vals.length,
        pass: vals.filter(v => v >= 50).length,
        n:    vals.length,
      };
    }
    return stats;
  }, [scores, students, cols, ready]);

  const selectedYear = years.find(y => (y.id ?? y._id?.toString()) === yearId);
  const yearTerms    = selectedYear?.terms ?? [];

  const selectedClassName  = classesList.find(c => (c.id ?? c._id) === classId)?.name ?? '';
  const selectedSubjectName = subjectsList.find(s => (s.id ?? s._id) === subjectId)?.name
    ?? _baseSubjects().find(s => (s.id ?? s._id) === subjectId)?.name ?? subjectId;

  return (
    <motion.div initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -6 }} className="space-y-4">
      <AnimatePresence>
        {toast && <Toast msg={toast.msg} type={toast.type} onDismiss={() => setToast(null)} />}
      </AnimatePresence>

      {/* BUG-003 (live endpoint) — marks rejected because someone else
          edited them first. The conflicted cell's own typed value stays
          in the grid below (never cleared); this explains why and shows
          what's currently saved so the teacher can decide what to do. */}
      {conflicts.length > 0 && (
        <div className="rounded-xl border border-amber-200 bg-amber-50 p-4">
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-start gap-2">
              <AlertTriangle size={16} className="text-amber-600 mt-0.5 shrink-0" />
              <div>
                <p className="text-sm font-semibold text-amber-800">
                  {conflicts.length} mark{conflicts.length === 1 ? '' : 's'} not saved — someone else edited {conflicts.length === 1 ? 'it' : 'them'} first
                </p>
                <p className="text-xs text-amber-700 mt-0.5">Your entry is still in the grid below. Review what's currently saved, then save again to overwrite it.</p>
              </div>
            </div>
            <button onClick={() => setConflicts([])} className="text-amber-600 hover:text-amber-800 shrink-0">
              <X size={16} />
            </button>
          </div>
          <ul className="mt-3 space-y-1.5">
            {conflicts.map((c, i) => (
              <li key={`${c.studentId}-${c.assessmentType}-${c.instance}-${i}`} className="text-xs text-amber-800 bg-white/60 rounded-lg px-3 py-2">
                <span className="font-medium">{studentName(c.studentId)}</span>
                {' — currently saved: '}
                <span className="font-medium">{c.currentRawScore ?? '—'}</span>
                {' (your entry has not been saved yet)'}
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* ── Selection panel ── */}
      <div className="bg-white rounded-xl border border-slate-200 p-5">
        <p className="text-xs font-semibold text-slate-500 uppercase tracking-wider mb-4">Mark Entry Context</p>

        {/* Row 1: Year · Term · Class */}
        <div className="grid sm:grid-cols-3 gap-3 mb-3">
          <div>
            <label className="block text-xs font-medium text-slate-600 mb-1.5">Academic Year</label>
            <select
              value={yearId}
              onChange={async e => { const v = e.target.value; if (!(await saveBeforeSwitch())) return; setYearId(v); setTermNumber(''); setScheduleId(''); }}
              className={selCls}
            >
              <option value="">All years</option>
              {years.map(y => (
                <option key={y.id ?? y._id} value={y.id ?? y._id}>{y.name}{y.isCurrent ? ' ★' : ''}</option>
              ))}
            </select>
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-600 mb-1.5">Term</label>
            <select
              value={termNumber}
              onChange={async e => { const v = e.target.value; if (!(await saveBeforeSwitch())) return; setTermNumber(v); setScheduleId(''); }}
              disabled={!yearId}
              className={`${selCls} disabled:opacity-50`}
            >
              <option value="">All terms</option>
              {yearTerms.length > 0
                ? yearTerms.map((t, i) => <option key={t.id ?? i} value={String(i + 1)}>{t.name}</option>)
                : [1, 2, 3].map(n => <option key={n} value={String(n)}>Term {n}</option>)
              }
            </select>
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-600 mb-1.5">
              Class {isTeacher && <span className="text-slate-400 font-normal">(your classes)</span>}
            </label>
            <select
              value={classId}
              onChange={async e => { const v = e.target.value; if (!(await saveBeforeSwitch())) return; setClassId(v); setStreamId(''); setSubjectId(''); }}
              className={selCls}
            >
              <option value="">Select class…</option>
              {classesList.map(c => <option key={c.id ?? c._id} value={c.id ?? c._id}>{c.name}</option>)}
            </select>
          </div>

        </div>

        {/* Row 2: Subject · Stream (when needed) · Assessment */}
        <div className={`grid gap-3 ${needsStreamSelection ? 'sm:grid-cols-3' : 'sm:grid-cols-2'}`}>
          <div>
            <label className="block text-xs font-medium text-slate-600 mb-1.5">
              Subject {isTeacher && classId && subjectsList.length > 0 && <span className="text-slate-400 font-normal">(assigned to you)</span>}
              {resolvedTemplate && <span className="text-slate-400 font-normal"> · in “{resolvedTemplate.name}”</span>}
            </label>
            <select
              value={subjectId}
              onChange={async e => { const v = e.target.value; if (!(await saveBeforeSwitch())) return; setSubjectId(v); setStreamId(''); }}
              disabled={!classId}
              className={`${selCls} disabled:opacity-50`}
            >
              <option value="">Select subject…</option>
              {subjectsList.map(s => <option key={s.id ?? s._id} value={s.id ?? s._id}>{s.name}</option>)}
            </select>
          </div>
          {needsStreamSelection && (
            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1.5">Stream</label>
              <select value={streamId} onChange={async e => { const v = e.target.value; if (!(await saveBeforeSwitch())) return; setStreamId(v); }} className={selCls}>
                <option value="">Select stream…</option>
                {subjectStreams.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
              </select>
            </div>
          )}
          <div>
            <label className="block text-xs font-medium text-slate-600 mb-1.5">
              Assessment {filteredSchedule.length === 0 && yearId && <span className="text-amber-600 font-normal">(none scheduled — set up in Configuration)</span>}
            </label>
            <select value={scheduleId} onChange={async e => { const v = e.target.value; if (!(await saveBeforeSwitch())) return; setScheduleId(v); }} className={selCls}>
              <option value="">Select assessment…</option>
              {filteredSchedule.map(entry => {
                const st = entryStatus(entry);
                const dot = st === 'active' ? '🟢' : st === 'upcoming' ? '🔵' : '🟡';
                return (
                  <option key={entry.id} value={entry.id}>
                    {dot} {entry.label || entry.assessmentType} — Term {entry.termNumber} ({entry.dateFrom} → {entry.dateTo})
                  </option>
                );
              })}
            </select>
          </div>
        </div>

        {/* Selected entry info strip */}
        {selectedEntry && (
          <div className="mt-3 pt-3 border-t border-slate-100 flex items-center gap-3 flex-wrap">
            <span className="text-sm font-semibold text-slate-800">{selectedEntry.label || selectedEntry.assessmentType}</span>
            <span className="text-xs text-slate-400">{selectedEntry.dateFrom} – {selectedEntry.dateTo}</span>
            {selectedEntry.isLocked ? (
              <span className="flex items-center gap-1.5 text-xs font-semibold text-red-700 bg-red-100 border border-red-200 px-2.5 py-0.5 rounded-full">
                <Lock size={10} /> Locked by {selectedEntry.lockedByName ?? 'admin'}{selectedEntry.lockedAt ? ` · ${new Date(selectedEntry.lockedAt).toLocaleDateString('en-GB')}` : ''}
              </span>
            ) : (
              <span className={`text-xs font-medium px-2.5 py-0.5 rounded-full ${badge.cls}`}>{badge.label}</span>
            )}
            {status === 'past' && !selectedEntry.isLocked && (
              <span className="flex items-center gap-1 text-xs text-amber-600 font-medium">
                <AlertTriangle size={11} /> Deadline passed — marks still editable until manually locked
              </span>
            )}
            {cols.length > 1 && (
              <span className="text-xs text-slate-400 ml-auto">{cols.length} instances</span>
            )}
          </div>
        )}
      </div>

      {/* ── Content ── */}
      {/* Reported directly (2026-10-18): a failed marks fetch rendered an
          empty-looking grid with no indication anything was wrong — the
          exact condition that makes a teacher doubt whether their marks
          are actually saved. This is deliberately its own banner, not
          folded into the "no students" empty state below, since an empty
          class and a failed fetch need opposite reactions from a teacher
          (nothing to do vs. don't re-type, just retry). */}
      {canQuery && marksLoadError && (
        <div className="mb-3 flex items-center gap-3 px-4 py-3 rounded-xl bg-red-50 border border-red-200">
          <AlertTriangle size={16} className="text-red-500 shrink-0" />
          <div className="flex-1 min-w-0">
            <p className="text-sm font-semibold text-red-800">Couldn't load your saved marks</p>
            <p className="text-xs text-red-600">Your previously saved marks are safe — this screen just failed to fetch them. Please retry before entering more, so you don't accidentally re-type over what's already saved.</p>
          </div>
          <button
            onClick={() => refetchMarks()}
            disabled={marksFetching}
            className="shrink-0 text-xs font-medium text-red-700 bg-white border border-red-300 rounded-lg px-3 py-1.5 hover:bg-red-100 disabled:opacity-50"
          >
            {marksFetching ? 'Retrying…' : 'Retry'}
          </button>
        </div>
      )}
      {classId && !subjectRulesReady && classSubjectsFailed ? (
        <div className="bg-white border border-red-200 rounded-xl p-12 flex flex-col items-center gap-2 text-center" data-testid="markbook-subject-rules-failed">
          <AlertTriangle size={26} className="text-red-400" />
          <p className="text-sm font-medium text-slate-700">Couldn&apos;t load this class&apos;s subjects</p>
          <p className="text-xs text-slate-500 max-w-md">Subjects and students stay closed until they load, so nobody is listed under a subject they don&apos;t take. Your saved marks are safe.</p>
          <button onClick={() => refetchClassSubjects()} disabled={classSubjectsFetching}
            className="mt-1 text-xs font-medium text-red-700 bg-white border border-red-300 rounded-lg px-3 py-1.5 hover:bg-red-50 disabled:opacity-50">
            {classSubjectsFetching ? 'Retrying…' : 'Retry'}
          </button>
        </div>
      ) : !canQuery ? (
        <div className="bg-white border border-slate-200 rounded-xl p-12 flex flex-col items-center gap-2">
          <BookMarked size={28} className="text-slate-300" />
          <p className="text-sm font-medium text-slate-500">Select class, subject and assessment above</p>
          <p className="text-xs text-slate-400">Tab / Enter / arrow keys navigate cells. Paste from Excel or Google Sheets.</p>
        </div>
      ) : !subjectRulesReady || studentsLoading ? (
        <div className="space-y-2">{[...Array(6)].map((_, i) => <div key={i} className="bg-white rounded-xl border border-slate-200 h-12 animate-pulse" />)}</div>
      ) : students.length === 0 ? (
        <div className="bg-white border border-slate-200 rounded-xl p-12 flex flex-col items-center gap-2">
          <Users2 size={28} className="text-slate-300" />
          <p className="text-sm text-slate-500">{isElectiveSubject
            ? `No students enrolled in ${selectedSubjectName || 'this optional subject'}. Enrol them under Subjects → Enrollment.`
            : `No active students in ${selectedClassName || 'this class'}.`}</p>
        </div>
      ) : !templateResolved ? (
        <div className="space-y-2">{[...Array(6)].map((_, i) => <div key={i} className="bg-white rounded-xl border border-slate-200 h-12 animate-pulse" />)}</div>
      ) : resolvedTemplate && !templateSubject ? (
        <div className="bg-white border border-amber-200 rounded-xl p-10 flex flex-col items-center gap-2 text-center">
          <BookMarked size={28} className="text-amber-400" />
          <p className="text-sm font-medium text-slate-700">{selectedSubjectName} isn't in the Kindergarten template “{resolvedTemplate.name}”.</p>
          <p className="text-xs text-slate-500 max-w-md">{selectedClassName || 'This class'} is marked with competency indicators, only for the subjects in its template. An administrator can add this subject in Exams → Kindergarten Templates.</p>
        </div>
      ) : templateSubject ? (
        <IndicatorMarkbook
          classId={classId}
          subjectId={subjectId}
          streamId={activeStreamId}
          students={students}
          template={resolvedTemplate}
          templateSubject={templateSubject}
          termNumber={selectedEntry.termNumber}
          academicYearId={selectedEntry.academicYearId}
          isLocked={selectedEntry?.isLocked ?? false}
          className={selectedClassName}
          subjectName={selectedSubjectName}
          // The same Assessment picker above already decides which
          // sitting (CA/MT/ET) a numeric teacher is entering marks for —
          // the Kindergarten Markbook now carries that same choice all
          // the way down (2026-11), so Mid-Term and End-of-Term
          // competency entry coexist instead of overwriting each other.
          cycle={selectedEntry.assessmentType}
        />
      ) : !existingData?.data ? (
        /* v5.315.2 — the grid waits for the saved marks. It used to be drawn
           blank and typeable first, which read as "my marks are gone", and
           anything typed in that gap was wiped when the marks arrived. If
           the fetch failed, the red banner above has the Retry button. */
        <div className="bg-white border border-slate-200 rounded-xl p-12 flex flex-col items-center gap-2 text-center" data-testid="markbook-loading-saved">
          {marksLoadError ? (
            <>
              <AlertTriangle size={26} className="text-red-400" />
              <p className="text-sm font-medium text-slate-700">Saved marks have not loaded yet</p>
              <p className="text-xs text-slate-500 max-w-md">The sheet opens once they load, so nothing can be typed over marks that are already saved. Press Retry above.</p>
            </>
          ) : (
            <>
              <Loader2 size={26} className="text-indigo-400 animate-spin" />
              <p className="text-sm font-medium text-slate-700">Loading saved marks…</p>
              <p className="text-xs text-slate-500 max-w-md">The sheet opens once the marks already saved for {selectedClassName || 'this class'} · {selectedSubjectName || 'this subject'} have loaded.</p>
            </>
          )}
        </div>
      ) : (
        <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
          {/* Locked banner */}
          {selectedEntry?.isLocked && (
            <div className="flex items-center gap-3 px-5 py-3 bg-red-50 border-b border-red-200">
              <Lock size={14} className="text-red-600 shrink-0" />
              <div className="flex-1 min-w-0">
                <p className="text-sm font-semibold text-red-800">Mark entry locked</p>
                <p className="text-xs text-red-600 mt-0.5">
                  Locked by {selectedEntry.lockedByName ?? 'admin'}
                  {selectedEntry.lockedAt ? ` on ${new Date(selectedEntry.lockedAt).toLocaleDateString('en-GB')}` : ''}.
                  {selectedEntry.lockedNote ? ` Note: ${selectedEntry.lockedNote}` : ''}
                  {' '}Contact an administrator to unlock.
                </p>
              </div>
            </div>
          )}

          {/* Toolbar */}
          <div className="flex items-center justify-between px-5 py-3 border-b border-slate-100 bg-slate-50/50">
            <div className="flex items-center gap-3 min-w-0">
              <span className="text-sm font-semibold text-slate-800 truncate">
                {selectedClassName} · {selectedSubjectName}
              </span>
              {!selectedEntry?.isLocked && (
                <span className="hidden sm:flex items-center gap-1 text-xs text-slate-400 shrink-0">
                  <ClipboardPaste size={10} /> Paste from Excel
                </span>
              )}
              {progress.total > 0 && (
                <span className="flex items-center gap-2 text-xs shrink-0" aria-label="Marksheet progress">
                  <span className={progress.marks === progress.total ? 'text-emerald-600 font-medium' : 'text-slate-500'}>
                    Marks {progress.marks}/{progress.total}
                  </span>
                  {commentsOn && (
                    <>
                      <span className="text-slate-300">·</span>
                      <span className={progress.comments === progress.total ? 'text-emerald-600 font-medium' : 'text-slate-500'}>
                        Comments {progress.comments}/{progress.total}
                      </span>
                    </>
                  )}
                </span>
              )}
            </div>
            <div className="flex items-center gap-2 shrink-0">
              {(() => {
                const busy = saving || savingComments;
                const canSave = (dirty && !selectedEntry?.isLocked) || commentsDirty;
                const label = commentsOn ? 'Save marks & comments' : 'Save marks';
                return (
                  <button
                    onClick={() => saveEverything()}
                    disabled={busy || !canSave}
                    className="flex items-center gap-1.5 bg-slate-900 hover:bg-slate-800 disabled:opacity-40 text-white text-sm font-medium px-4 py-2 rounded-lg transition"
                  >
                    {busy ? <Loader2 size={13} className="animate-spin" /> : <Save size={13} />}
                    {busy ? 'Saving…' : canSave ? label : 'Saved'}
                  </button>
                );
              })()}
            </div>
          </div>

          {/* Grid */}
          <div className="overflow-x-auto" onPaste={handlePaste}>
            <table className="w-full text-sm border-collapse">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50">
                  <th className="text-left text-xs font-medium text-slate-500 px-4 py-2.5 w-8 sticky left-0 bg-slate-50 z-10">#</th>
                  <th className="text-left text-xs font-medium text-slate-500 px-3 py-2.5 sticky left-8 bg-slate-50 z-10 min-w-[160px]">Student</th>
                  {cols.map(col => (
                    <th key={col.colId} className="text-center text-xs font-medium text-slate-500 px-2 py-2.5 min-w-[118px]">
                      <TypePill type={col.colLabel} color={col.color} />
                      {/* 'Locked' is the only status left that matters here —
                          set automatically at report-card publish time, not
                          by a review step. Ask an admin for an unlock (Review
                          tab) if a correction is needed. */}
                      {isInstanceReadOnly(col.instance) && (
                        <div className="flex justify-center mt-1">
                          <span className="inline-flex items-center gap-1 text-[10px] font-medium px-1.5 py-0.5 rounded-full border text-slate-600 bg-slate-100 border-slate-200">
                            <Lock size={9} /> Locked
                          </span>
                        </div>
                      )}
                    </th>
                  ))}
                  {commentsOn && <th className="text-left text-xs font-medium text-slate-500 px-2 py-2.5 min-w-[220px]">Comment</th>}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {students.map((s, rowIdx) => {
                  const sid = s.id ?? s._id;
                  return (
                    <tr key={sid} className="hover:bg-slate-50/60 transition">
                      <td className="px-4 py-1.5 text-xs text-slate-400 sticky left-0 bg-white">{rowIdx + 1}</td>
                      <td className="px-3 py-1.5 sticky left-8 bg-white min-w-[160px]">
                        <div className="text-sm font-medium text-slate-800 leading-tight">{s.firstName} {s.lastName}</div>
                        {s.admissionNumber && <div className="text-[11px] text-slate-400">{s.admissionNumber}</div>}
                        {handedTo[sid] && <div className="text-[11px] text-amber-700">Part-time: entered by {handedTo[sid]}</div>}
                      </td>
                      {cols.map((col, colIdx) => (
                        <td key={col.colId} className="px-2 py-1.5">
                          <GridCell
                            value={scores[sid]?.[col.colId]}
                            markState={markStates[sid]?.[col.colId] ?? 'present'}
                            rowIdx={rowIdx} colIdx={colIdx}
                            isLocked={(selectedEntry?.isLocked ?? false) || isInstanceReadOnly(col.instance) || !!handedTo[sid]}
                            hasConflict={conflictedCellKeys.has(`${sid}|${col.colId}`)}
                            saved={savedKeys.has(`${sid}|${col.colId}`)}
                            onChange={v => setCell(sid, col.colId, v)}
                            onStateChange={st => setCellState(sid, col.colId, st)}
                            onNavigate={navigate}
                            cellRef={el => { cellRefs.current[`${rowIdx}_${colIdx}`] = el; }}
                          />
                        </td>
                      ))}
                      {commentsOn && (
                        <td className="px-2 py-1.5">
                          <GridComment
                            key={`${sid}|${subjectId}|${selectedEntry?.termNumber}|${selectedEntry?.academicYearId ?? ''}`}
                            value={draftCommentsByStudent?.[sid]?.subjectComments?.[subjectId] ?? ''}
                            disabled={!canComment || !!handedTo[sid]}
                            unsaved={sid in pendingComments}
                            error={commentErrors[sid]}
                            saving={sid in savingIds}
                            onSave={text => { saveComment(sid, text).catch(() => {}); }}
                            onEdit={text => editComment(sid, text)}
                          />
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
              <tfoot>
                <tr className="border-t border-slate-200 bg-slate-50/80">
                  <td colSpan={2} className="px-4 py-2 text-xs text-slate-500 font-medium sticky left-0 bg-slate-50/80">Avg / Pass</td>
                  {cols.map(col => {
                    const st = colStats[col.colId];
                    return (
                      <td key={col.colId} className="px-2 py-2 text-center text-xs text-slate-500">
                        {st ? (
                          <>
                            <span className={_scoreColor(st.avg)}>{_pct(st.avg)}</span>
                            <span className="block text-[10px] text-slate-400">
                              {st.n}/{students.length} · {Math.round((st.pass / st.n) * 100)}% pass
                            </span>
                          </>
                        ) : <span className="text-slate-300">—</span>}
                      </td>
                    );
                  })}
                  {commentsOn && <td />}
                </tr>
              </tfoot>
            </table>
          </div>
        </div>
      )}
    </motion.div>
  );
}

/* ══════════════════════════════════════════════════════════════
   REVIEW — the Markbook's mark_submissions moderation queue
   (draft -> submitted -> approved/rejected -> locked -> unlock-
   request -> re-approve, 24h auto-relock). Relocated here from
   Grades/Exams' shared ConfigTab.jsx (2026-10-11) — admin asked for
   this as its own tab, not buried at the bottom of Configuration,
   with year/class/stream filters added (the backend route already
   supported all three; only the UI never exposed them). The
   per-subject inline review widget inside the Markbook grid itself
   (GridComment's neighbour, SubmissionBadge) is untouched — it's a
   deliberate second access point for whoever's already looking at
   one subject, not a duplicate of this cross-class overview.
   rejectionReason remains the only note on a submission, admin-
   writes/teacher-reads, one-way — no separate comment field added.
   ══════════════════════════════════════════════════════════════ */
const SUBMISSION_STATUS_META = {
  submitted: { label: 'Submitted', cls: 'text-amber-700 bg-amber-50 border-amber-200' },
  approved:  { label: 'Approved',  cls: 'text-emerald-700 bg-emerald-50 border-emerald-200' },
  rejected:  { label: 'Rejected',  cls: 'text-red-700 bg-red-50 border-red-200' },
  locked:    { label: 'Locked',    cls: 'text-slate-600 bg-slate-100 border-slate-200' },
};

/* ─── Submission detail — the actual marks/comments behind a queued
   submission, expanded inline in the Review tab. Reviewers previously had
   only Class/Subject/Assessment/Status + Approve/Reject — no way to see
   what they were approving. Reuses the existing roster, marks and draft-
   comment reads the Markbook itself already uses; no new backend. */
function SubmissionDetail({ submission, subjectName }) {
  const { data: marksData, isLoading: loadingMarks } = useQuery({
    queryKey: ['mark-submissions', 'detail-marks', submission.id ?? submission._id],
    queryFn: () => assessmentApi.getMarks({
      classId:        submission.classId,
      subjectId:      submission.subjectId,
      termNumber:     submission.termNumber,
      assessmentType: submission.assessmentType,
      academicYearId: submission.academicYearId || undefined,
    }),
    staleTime: 15_000,
  });
  const { data: rosterData, isLoading: loadingRoster } = useQuery({
    queryKey: ['classes', 'roster', 'review-detail', submission.classId, submission.streamId],
    queryFn: () => submission.streamId
      ? streamsApi.students(submission.streamId, { limit: 500, status: 'active' })
      : classesApi.students(submission.classId, { limit: 500, status: 'active', assessmentScope: true }),
    staleTime: 60_000,
  });
  const { data: commentsData } = useQuery({
    queryKey: ['reportCards', 'draftComments', 'review-detail', submission.classId, submission.termNumber, submission.academicYearId],
    queryFn: () => reportCardsApi.draftComments.list({ classId: submission.classId, termNumber: Number(submission.termNumber), academicYearId: submission.academicYearId || undefined }),
    staleTime: 15_000,
  });

  const marksByStudent = useMemo(() => {
    const map = {};
    for (const m of marksData?.data ?? []) {
      if ((m.instance ?? 1) !== (submission.instance ?? 1)) continue;
      map[m.studentId] = m;
    }
    return map;
  }, [marksData, submission.instance]);

  const commentByStudent = useMemo(() => Object.fromEntries(
    (commentsData?.data ?? []).map(c => [c.studentId, c.subjectComments?.[submission.subjectId] ?? ''])
  ), [commentsData, submission.subjectId]);

  const roster = rosterData?.data ?? [];

  if (loadingMarks || loadingRoster) {
    return <p className="text-xs text-slate-400 py-2">Loading marks…</p>;
  }

  return (
    <div className="border border-slate-200 rounded-lg overflow-hidden bg-white mt-1 max-h-80 overflow-y-auto">
      <table className="w-full text-xs">
        <thead className="sticky top-0">
          <tr className="bg-slate-50 border-b border-slate-200">
            <th className="text-left font-medium text-slate-500 px-3 py-1.5">Student</th>
            <th className="text-left font-medium text-slate-500 px-3 py-1.5">
              {subjectName} — {submission.typeCode ?? submission.assessmentType}{submission.instance > 1 ? ` ${submission.instance}` : ''}
            </th>
            <th className="text-left font-medium text-slate-500 px-3 py-1.5">Teacher's comment</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-100">
          {roster.map(st => {
            const sid = st.id ?? st._id;
            const m = marksByStudent[sid];
            return (
              <tr key={sid}>
                <td className="px-3 py-1.5 text-slate-700 whitespace-nowrap">{st.firstName} {st.lastName}</td>
                <td className="px-3 py-1.5">
                  {!m
                    ? <span className="text-red-500">no mark recorded</span>
                    : m.markState && m.markState !== 'present'
                    ? <span className="text-amber-600">{m.markState}</span>
                    : <span className="font-medium text-slate-800">{m.rawScore}</span>}
                </td>
                <td className="px-3 py-1.5 text-slate-500 max-w-[360px]">
                  {commentByStudent[sid] || <span className="italic text-slate-300">no comment entered</span>}
                </td>
              </tr>
            );
          })}
          {roster.length === 0 && (
            <tr><td colSpan={3} className="px-3 py-3 text-center text-slate-400">No active roster found for this class/stream.</td></tr>
          )}
        </tbody>
      </table>
    </div>
  );
}

function ReviewTab({ years }) {
  const qc = useQueryClient();
  const [toast, setToast] = useState(null);
  const [unlockId, setUnlockId] = useState(null);
  const [unlockReason, setUnlockReason] = useState('');
  const [rejectingId, setRejectingId] = useState(null);
  const [rejectReason, setRejectReason] = useState('');
  // Which submission's actual marks/comments are expanded inline — reviewers
  // had Approve/Reject buttons but no way to see what they were approving
  // (reported directly: "how can someone approve marks and comments they
  // can't read?"). One at a time; collapses automatically on review.
  const [expandedId, setExpandedId] = useState(null);

  const [filterYearId, setFilterYearId]     = useState('');
  const [filterClassId, setFilterClassId]   = useState('');
  const [filterStreamId, setFilterStreamId] = useState('');

  const { data: classesData } = useQuery({
    queryKey: ['classes', 'all-active'],
    queryFn:  () => classesApi.list({ limit: 200, status: 'active' }),
    staleTime: 5 * 60_000,
  });
  const classList = classesData?.data ?? [];

  const { data: streamsData } = useQuery({
    queryKey: ['streams', 'by-class', filterClassId],
    queryFn:  () => streamsApi.list({ classId: filterClassId, status: 'active', limit: 50 }),
    enabled:  !!filterClassId,
    staleTime: 5 * 60_000,
  });
  const streamList = filterClassId ? (streamsData?.data ?? []) : [];

  function onClassFilterChange(v) { setFilterClassId(v); setFilterStreamId(''); }

  const { data: subjectsData } = useQuery({ queryKey: ['subjects', 'all-names'], queryFn: () => subjectsApi.list({ limit: 500 }), staleTime: 5 * 60_000 });
  const classNameById   = Object.fromEntries(classList.map(c => [c.id ?? c._id, c.name]));
  const subjectNameById = Object.fromEntries((subjectsData?.data ?? []).map(s => [s.id ?? s._id, s.name]));

  const { data: subsData, isLoading } = useQuery({
    queryKey: ['mark-submissions', 'moderation-queue', { filterYearId, filterClassId, filterStreamId }],
    queryFn:  () => markSubmissionsApi.list({
      academicYearId: filterYearId  || undefined,
      classId:        filterClassId || undefined,
      streamId:       filterStreamId || undefined,
    }),
    staleTime: 15_000,
  });

  // Only non-draft submissions are moderation-relevant; a draft is just a
  // teacher's work in progress, nothing for an admin to act on yet.
  const submissions = (subsData?.data ?? []).filter(s => s.status !== 'draft');

  function invalidate() { qc.invalidateQueries({ queryKey: ['mark-submissions', 'moderation-queue'] }); }

  const { mutate: review, isPending: reviewing } = useMutation({
    mutationFn: ({ id, action, rejectionReason }) => markSubmissionsApi.review(id, { action, rejectionReason }),
    onSuccess: (_res, vars) => {
      invalidate();
      setRejectingId(null); setRejectReason(''); setExpandedId(null);
      setToast({ msg: vars.action === 'approve' ? 'Submission approved.' : 'Submission rejected.', type: 'success' });
    },
    onError: err => setToast({ msg: err?.message ?? 'Failed to review submission.', type: 'error' }),
  });

  const { mutate: lock, isPending: locking } = useMutation({
    mutationFn: (id) => markSubmissionsApi.lock(id),
    onSuccess: () => { invalidate(); setToast({ msg: 'Marks locked.', type: 'success' }); },
    onError: err => setToast({ msg: err?.message ?? 'Failed to lock.', type: 'error' }),
  });

  const { mutate: unlock, isPending: unlocking } = useMutation({
    mutationFn: ({ id, reason }) => markSubmissionsApi.unlock(id, reason),
    onSuccess: () => {
      invalidate();
      setUnlockId(null); setUnlockReason('');
      setToast({ msg: 'Marks unlocked — will auto-relock in 24h if not relocked sooner.', type: 'success' });
    },
    onError: err => setToast({ msg: err?.message ?? 'Failed to unlock.', type: 'error' }),
  });

  return (
    <motion.div initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -6 }}>
      {toast && <Toast {...toast} onClose={() => setToast(null)} />}
      <div className="bg-white border border-slate-200 rounded-xl p-5">
        <h3 className="text-sm font-semibold text-slate-800 mb-1">Locked Marks</h3>
        <p className="text-xs text-slate-400 mb-4">
          Marks lock automatically once a class's report card is published — teachers have full
          autonomy to edit before that. This list is for the rare post-publish correction: review
          an unlock request, or unlock directly, then lock it again once the correction is saved.
        </p>

        <div className="flex flex-wrap gap-2 mb-4">
          <select
            value={filterYearId} onChange={e => setFilterYearId(e.target.value)}
            className="text-xs px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white focus:outline-none focus:ring-2 focus:ring-indigo-400/30"
          >
            <option value="">All years</option>
            {years.map(y => <option key={y.id ?? y._id} value={y.id ?? y._id}>{y.name ?? y.label ?? y.id}</option>)}
          </select>
          <select
            value={filterClassId} onChange={e => onClassFilterChange(e.target.value)}
            className="text-xs px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white focus:outline-none focus:ring-2 focus:ring-indigo-400/30"
          >
            <option value="">All classes</option>
            {classList.map(c => <option key={c.id ?? c._id} value={c.id ?? c._id}>{c.name}</option>)}
          </select>
          <select
            value={filterStreamId} onChange={e => setFilterStreamId(e.target.value)}
            disabled={!filterClassId}
            className="text-xs px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white focus:outline-none focus:ring-2 focus:ring-indigo-400/30 disabled:opacity-50 disabled:cursor-not-allowed"
          >
            <option value="">All streams</option>
            {streamList.map(st => <option key={st.id ?? st._id} value={st.id ?? st._id}>{st.name}</option>)}
          </select>
          {(filterYearId || filterClassId || filterStreamId) && (
            <button
              onClick={() => { setFilterYearId(''); setFilterClassId(''); setFilterStreamId(''); }}
              className="text-xs text-slate-400 hover:text-slate-600 px-2 py-1.5"
            >
              Clear filters
            </button>
          )}
        </div>

        {isLoading ? (
          <Skeleton className="h-20" />
        ) : submissions.length === 0 ? (
          <p className="text-sm text-slate-400 text-center py-4">No locked marks right now — nothing has been published for this filter yet, or every correction is already settled.</p>
        ) : (
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-slate-100">
                <th className="text-left text-xs font-medium text-slate-500 px-3 py-2.5">Class / Subject</th>
                <th className="text-left text-xs font-medium text-slate-500 px-3 py-2.5">Assessment</th>
                <th className="text-left text-xs font-medium text-slate-500 px-3 py-2.5">Status</th>
                <th className="text-right text-xs font-medium text-slate-500 px-3 py-2.5"></th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {submissions.map(s => {
                const sid = s.id ?? s._id;
                const meta = SUBMISSION_STATUS_META[s.status];
                return (
                  <Fragment key={sid}>
                  <tr className="hover:bg-slate-50 transition">
                    <td className="px-3 py-2.5">
                      <button
                        onClick={() => setExpandedId(expandedId === sid ? null : sid)}
                        className="flex items-center gap-1.5 text-left"
                        title={expandedId === sid ? 'Hide marks & comments' : 'View marks & comments before deciding'}
                      >
                        <ChevronRight size={13} className={`text-slate-400 shrink-0 transition-transform ${expandedId === sid ? 'rotate-90' : ''}`} />
                        <span>
                          <div className="text-sm text-slate-800">{classNameById[s.classId] ?? s.classId}</div>
                          <div className="text-xs text-slate-400">{subjectNameById[s.subjectId] ?? s.subjectId}</div>
                        </span>
                      </button>
                    </td>
                    <td className="px-3 py-2.5 text-slate-600">
                      {s.typeCode ?? s.assessmentType}{s.instance > 1 ? ` ${s.instance}` : ''} · Term {s.termNumber}
                    </td>
                    <td className="px-3 py-2.5">
                      {meta && (
                        <span className={`inline-flex items-center gap-1 text-[10px] font-semibold rounded-full px-2 py-0.5 border ${meta.cls}`}>
                          {s.status === 'approved' && <CheckCircle2 size={9} />}
                          {s.status === 'rejected' && <XCircle size={9} />}
                          {s.status === 'locked'   && <Lock size={9} />}
                          {meta.label}
                        </span>
                      )}
                      {s.status === 'rejected' && s.rejectionReason && (
                        <div className="text-[11px] text-red-500 mt-0.5 max-w-[220px]">{s.rejectionReason}</div>
                      )}
                      {s.unlockRequestStatus === 'pending' && (
                        <div className="text-[11px] text-amber-600 mt-0.5">Unlock requested: {s.unlockRequestReason}</div>
                      )}
                    </td>
                    <td className="px-3 py-2.5 text-right">
                      <div className="flex items-center justify-end gap-1.5">
                        {s.status === 'submitted' && rejectingId !== sid && (
                          <>
                            <button
                              onClick={() => review({ id: sid, action: 'approve' })}
                              disabled={reviewing}
                              className="flex items-center gap-1 text-[11px] font-medium text-emerald-700 bg-emerald-50 hover:bg-emerald-100 border border-emerald-200 px-2 py-1 rounded-lg transition disabled:opacity-50"
                            >
                              <CheckCircle2 size={11} /> Approve
                            </button>
                            <button
                              onClick={() => { setRejectingId(sid); setRejectReason(''); }}
                              className="flex items-center gap-1 text-[11px] font-medium text-red-700 bg-red-50 hover:bg-red-100 border border-red-200 px-2 py-1 rounded-lg transition"
                            >
                              <XCircle size={11} /> Reject
                            </button>
                          </>
                        )}
                        {s.status === 'submitted' && rejectingId === sid && (
                          <div className="flex items-center gap-1.5">
                            <input
                              type="text" value={rejectReason} onChange={e => setRejectReason(e.target.value)}
                              placeholder="Reason for rejection" autoFocus
                              className="text-xs px-2 py-1 rounded-lg border border-red-300 focus:outline-none focus:ring-2 focus:ring-red-400/30 w-48"
                            />
                            <button
                              onClick={() => review({ id: sid, action: 'reject', rejectionReason: rejectReason })}
                              disabled={!rejectReason.trim() || reviewing}
                              className="text-[11px] font-medium text-white bg-red-600 hover:bg-red-700 disabled:opacity-50 px-2.5 py-1 rounded-lg transition"
                            >
                              Confirm
                            </button>
                            <button onClick={() => setRejectingId(null)} className="text-[11px] text-slate-400 hover:text-slate-600 px-1">Cancel</button>
                          </div>
                        )}
                        {s.status === 'approved' && (
                          <button
                            onClick={() => lock(sid)}
                            disabled={locking}
                            className="flex items-center gap-1 text-[11px] font-medium text-slate-600 bg-slate-50 hover:bg-slate-100 border border-slate-200 px-2 py-1 rounded-lg transition disabled:opacity-50"
                          >
                            <Lock size={10} /> Lock
                          </button>
                        )}
                        {s.status === 'locked' && (
                          <button
                            onClick={() => { setUnlockId(sid); setUnlockReason(''); }}
                            className="flex items-center gap-1 text-[11px] font-medium text-amber-700 bg-amber-50 hover:bg-amber-100 border border-amber-200 px-2 py-1 rounded-lg transition"
                          >
                            <LockOpen size={11} /> Unlock
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                  {expandedId === sid && (
                    <tr>
                      <td colSpan={4} className="px-3 pb-3 bg-slate-50/60">
                        <SubmissionDetail submission={s} subjectName={subjectNameById[s.subjectId] ?? s.subjectId} />
                      </td>
                    </tr>
                  )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        )}

        {unlockId && (
          <div className="mt-4 p-4 rounded-xl bg-amber-50 border border-amber-200 space-y-3">
            <div className="flex items-center gap-2">
              <LockOpen size={14} className="text-amber-600 shrink-0" />
              <p className="text-sm font-semibold text-amber-800">Unlock submission</p>
            </div>
            <p className="text-xs text-amber-700">Provide a reason for unlocking. This will be recorded in the audit log and auto-relocks after 24 hours.</p>
            <input
              type="text" value={unlockReason} onChange={e => setUnlockReason(e.target.value)}
              placeholder="Reason for unlocking"
              className="w-full text-sm px-3 py-2 rounded-lg border border-amber-300 bg-white focus:outline-none focus:ring-2 focus:ring-amber-400/30"
              autoFocus
            />
            <div className="flex gap-2 justify-end">
              <button onClick={() => { setUnlockId(null); setUnlockReason(''); }} className="text-xs text-slate-500 hover:text-slate-700 px-3 py-1.5 rounded-lg transition">Cancel</button>
              <button
                onClick={() => unlock({ id: unlockId, reason: unlockReason })}
                disabled={!unlockReason.trim() || unlocking}
                className="flex items-center gap-1.5 bg-amber-700 hover:bg-amber-800 disabled:opacity-50 text-white text-xs font-medium px-4 py-1.5 rounded-lg transition"
              >
                {unlocking ? <Loader2 size={11} className="animate-spin" /> : <LockOpen size={11} />}
                Confirm unlock
              </button>
            </div>
          </div>
        )}
      </div>
    </motion.div>
  );
}

/* ══════════════════════════════════════════════════════════════
   ANNOUNCE SITTING SLIDE-OVER
   Teacher-only: announce a specific exam sitting within an
   admin-planned assessment schedule window.
   ══════════════════════════════════════════════════════════════ */
const EMPTY_ANNOUNCE = {
  classId:         '',
  subjectId:       '',
  scheduleEntryId: '',
  date:            '',
  startTime:       '',
  endTime:         '',
  maxScore:        '100',
  topics:          '',
};

function AnnounceSittingSlideOver({ onClose, onCreated }) {
  const [form, setForm]     = useState(EMPTY_ANNOUNCE);
  const [errors, setErrors] = useState({});

  /* Teaching assignments — auto-scoped to this teacher on server */
  const { data: taData } = useQuery({
    queryKey: ['teaching-assignments', 'mine'],
    queryFn:  () => taApi.list(),
    staleTime: 10 * 60_000,
  });
  const assignments = taData?.data ?? [];

  const myClasses = useMemo(() => {
    const seen = new Set();
    return assignments
      .filter(a => a.classId && !seen.has(a.classId) && seen.add(a.classId))
      .map(a => ({ id: a.classId, name: a.className }));
  }, [assignments]);

  const mySubjects = useMemo(() => {
    if (!form.classId) return [];
    const seen = new Set();
    return assignments
      .filter(a => a.classId === form.classId && a.subjectId && !seen.has(a.subjectId) && seen.add(a.subjectId))
      .map(a => ({ id: a.subjectId, name: a.subjectName }));
  }, [assignments, form.classId]);

  /* Assessment schedule */
  const { data: schedData } = useQuery({
    queryKey: ['assessment', 'schedule'],
    queryFn:  () => assessmentApi.getSchedule(),
    staleTime: 5 * 60_000,
  });
  const schedule = schedData?.data ?? [];
  const openEntries = schedule.filter(e => !e.isLocked);

  const selectedEntry = openEntries.find(e => e.id === form.scheduleEntryId);

  function set(field, val) {
    setForm(f => ({ ...f, [field]: val }));
    setErrors(e => { const n = { ...e }; delete n[field]; return n; });
  }

  function validate() {
    const errs = {};
    if (!form.classId)         errs.classId         = 'Select a class';
    if (!form.subjectId)       errs.subjectId        = 'Select a subject';
    if (!form.scheduleEntryId) errs.scheduleEntryId  = 'Select an assessment window';
    if (!form.date)            errs.date             = 'Date is required';
    if (!form.maxScore || isNaN(Number(form.maxScore)) || Number(form.maxScore) <= 0) {
      errs.maxScore = 'Max score must be a positive number';
    }
    if (selectedEntry && form.date) {
      if (form.date < selectedEntry.dateFrom || form.date > selectedEntry.dateTo) {
        errs.date = `Date must be within ${selectedEntry.dateFrom} – ${selectedEntry.dateTo}`;
      }
    }
    if (form.startTime && form.endTime && form.endTime <= form.startTime) {
      errs.endTime = 'End time must be after start time';
    }
    return errs;
  }

  const mutation = useMutation({
    mutationFn: () => examsApi.announceSitting({
      classId:         form.classId,
      subjectId:       form.subjectId,
      scheduleEntryId: form.scheduleEntryId,
      date:            form.date,
      startTime:       form.startTime || undefined,
      endTime:         form.endTime   || undefined,
      maxScore:        Number(form.maxScore),
      topics:          form.topics    || undefined,
    }),
    onSuccess: onCreated,
    onError:   err => setErrors({ _server: err?.message ?? 'Failed to announce sitting' }),
  });

  function handleSubmit() {
    const errs = validate();
    if (Object.keys(errs).length > 0) { setErrors(errs); return; }
    mutation.mutate();
  }

  const slideIn = { initial: { x: '100%', opacity: 0 }, animate: { x: 0, opacity: 1 }, exit: { x: '100%', opacity: 0 }, transition: { type: 'spring', stiffness: 320, damping: 32 } };

  return (
    <motion.div {...slideIn} className="fixed inset-0 z-50 flex justify-end">
      <div className="absolute inset-0 bg-black/30 backdrop-blur-sm" onClick={onClose} />
      <div className="relative w-full max-w-md bg-white shadow-2xl flex flex-col overflow-hidden">
        {/* Header */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-slate-200 bg-violet-50">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-violet-100 border border-violet-200 flex items-center justify-center">
              <PenLine size={15} className="text-violet-700" />
            </div>
            <div>
              <h2 className="text-sm font-bold text-violet-900">Announce Exam Sitting</h2>
              <p className="text-xs text-violet-600 mt-0.5">For your assigned classes & subjects</p>
            </div>
          </div>
          <button onClick={onClose} className="p-1.5 text-slate-400 hover:text-slate-600 hover:bg-slate-100 rounded-lg transition">
            <X size={16} />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-6 space-y-5">
          {errors._server && (
            <div className="flex items-start gap-2 p-3 bg-red-50 border border-red-200 rounded-lg text-sm text-red-700">
              <AlertTriangle size={14} className="mt-0.5 shrink-0" /> {errors._server}
            </div>
          )}

          {/* Class */}
          <div>
            <label className="block text-xs font-semibold text-slate-700 mb-1.5">Class <span className="text-red-500">*</span></label>
            <select
              value={form.classId}
              onChange={e => { set('classId', e.target.value); set('subjectId', ''); }}
              className={selCls}
            >
              <option value="">Select class…</option>
              {myClasses.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
            {errors.classId && <p className="mt-1 text-xs text-red-500">{errors.classId}</p>}
            {myClasses.length === 0 && <p className="mt-1 text-xs text-amber-600">No class assignments found. Contact admin.</p>}
          </div>

          {/* Subject */}
          <div>
            <label className="block text-xs font-semibold text-slate-700 mb-1.5">Subject <span className="text-red-500">*</span></label>
            <select
              value={form.subjectId}
              onChange={e => set('subjectId', e.target.value)}
              disabled={!form.classId}
              className={`${selCls} disabled:opacity-50`}
            >
              <option value="">Select subject…</option>
              {mySubjects.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select>
            {errors.subjectId && <p className="mt-1 text-xs text-red-500">{errors.subjectId}</p>}
          </div>

          {/* Assessment window */}
          <div>
            <label className="block text-xs font-semibold text-slate-700 mb-1.5">Assessment Window <span className="text-red-500">*</span></label>
            <select
              value={form.scheduleEntryId}
              onChange={e => { set('scheduleEntryId', e.target.value); set('date', ''); }}
              className={selCls}
            >
              <option value="">Select assessment window…</option>
              {openEntries.map(e => {
                const st = entryStatus(e);
                const dot = st === 'active' ? '🟢' : st === 'upcoming' ? '🔵' : '🟡';
                return (
                  <option key={e.id} value={e.id}>
                    {dot} {e.label || e.assessmentType} — Term {e.termNumber} ({e.dateFrom} → {e.dateTo})
                  </option>
                );
              })}
            </select>
            {errors.scheduleEntryId && <p className="mt-1 text-xs text-red-500">{errors.scheduleEntryId}</p>}
            {openEntries.length === 0 && (
              <p className="mt-1 text-xs text-amber-600">No open assessment windows. Admin must set up the schedule first.</p>
            )}
          </div>

          {/* Date */}
          <div>
            <label className="block text-xs font-semibold text-slate-700 mb-1.5">
              Exam Date <span className="text-red-500">*</span>
              {selectedEntry && (
                <span className="ml-1.5 font-normal text-slate-400">({selectedEntry.dateFrom} – {selectedEntry.dateTo})</span>
              )}
            </label>
            <input
              type="date"
              value={form.date}
              min={selectedEntry?.dateFrom}
              max={selectedEntry?.dateTo}
              onChange={e => set('date', e.target.value)}
              className={selCls}
            />
            {errors.date && <p className="mt-1 text-xs text-red-500">{errors.date}</p>}
          </div>

          {/* Time */}
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1.5">Start Time</label>
              <input type="time" value={form.startTime} onChange={e => { set('startTime', e.target.value); setErrors(er => { const n = { ...er }; delete n.endTime; return n; }); }} className={selCls} />
            </div>
            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1.5">End Time</label>
              <input type="time" value={form.endTime} onChange={e => set('endTime', e.target.value)} className={selCls} />
              {errors.endTime && <p className="mt-1 text-xs text-red-500">{errors.endTime}</p>}
            </div>
          </div>

          {/* Max Score */}
          <div>
            <label className="block text-xs font-semibold text-slate-700 mb-1.5">Max Score <span className="text-red-500">*</span></label>
            <input
              type="number"
              min="1"
              max="1000"
              value={form.maxScore}
              onChange={e => set('maxScore', e.target.value)}
              className={selCls}
              placeholder="100"
            />
            {errors.maxScore && <p className="mt-1 text-xs text-red-500">{errors.maxScore}</p>}
          </div>

          {/* Topics */}
          <div>
            <label className="block text-xs font-semibold text-slate-700 mb-1.5">Topics / What to expect</label>
            <textarea
              value={form.topics}
              onChange={e => set('topics', e.target.value)}
              rows={3}
              maxLength={500}
              placeholder="e.g. Newton's Laws, Friction, Circular Motion…"
              className={`${selCls} resize-none`}
            />
            <p className="text-[10px] text-slate-400 mt-0.5">{form.topics.length}/500 — visible to students on their calendar</p>
          </div>
        </div>

        {/* Footer */}
        <div className="px-6 py-4 border-t border-slate-200 bg-slate-50 flex items-center justify-between gap-3">
          <button onClick={onClose} className="text-sm text-slate-500 hover:text-slate-700 px-4 py-2 rounded-lg transition">
            Cancel
          </button>
          <button
            onClick={handleSubmit}
            disabled={mutation.isPending}
            className="flex items-center gap-1.5 bg-violet-700 hover:bg-violet-800 disabled:opacity-50 text-white text-sm font-semibold px-5 py-2 rounded-lg transition"
          >
            {mutation.isPending ? <Loader2 size={14} className="animate-spin" /> : <Check size={14} />}
            {mutation.isPending ? 'Announcing…' : 'Announce sitting'}
          </button>
        </div>
      </div>
    </motion.div>
  );
}

/* ══════════════════════════════════════════════════════════════
   CREATE EXAM SLIDE-OVER — v4.33.0
   All dropdowns connected to real data (years, terms, subjects,
   assessment types from academic-config)
   ══════════════════════════════════════════════════════════════ */
const EMPTY_FORM = {
  academicYearId:  '',
  termId:          '',
  termLabel:       '',
  assessmentType:  '',
  assessmentLabel: '',
  subjectId:       '',
  subjectName:     '',
  classId:         '',
  title:           '',
  date:            '',
  startTime:       '',
  endTime:         '',
  maxScore:        '100',
  passMark:        '',
  weightPercent:   '',
  status:          'scheduled',
  description:     '',
};

function CreateExamSlideOver({ years, assessmentWeights, subjectsList, onClose, onCreated }) {
  const [form, setForm]     = useState(EMPTY_FORM);
  const [errors, setErrors] = useState({});
  const [subjectSearch, setSubjectSearch] = useState('');
  const currentPeriod = useCurrentAcademicPeriod();

  // Same fix as ExamsPage's own class picker above — assignedOnly=true is
  // a no-op for admin/principal-tier callers and correctly narrows a
  // teacher scheduling their own exam to classes they actually teach.
  const { data: classesData } = useQuery({
    queryKey: ['classes', 'assignedOnly'],
    queryFn:  () => classesApi.list({ limit: 200, assignedOnly: true }),
    staleTime: 5 * 60_000,
  });
  const classList = classesData?.data ?? [];

  /* Default to the live-resolved current year/term the moment it loads —
     still fully overridable via the pickers below (e.g. to create a
     retroactive or future exam). */
  useEffect(() => {
    if (!currentPeriod.academicYearId || form.academicYearId) return;
    setForm(f => ({
      ...f,
      academicYearId: currentPeriod.academicYearId,
      termId:         currentPeriod.termId ?? '',
      termLabel:      currentPeriod.termName ?? '',
    }));
  }, [currentPeriod.academicYearId, currentPeriod.termId, currentPeriod.termName]); // eslint-disable-line react-hooks/exhaustive-deps

  /* Derived: terms from selected year */
  const selectedYear = years.find(y => (y.id ?? y._id?.toString()) === form.academicYearId);
  const yearTerms    = selectedYear?.terms ?? [];

  /* Subject search */
  const filteredSubjects = useMemo(() =>
    subjectSearch
      ? subjectsList.filter(s => s.name.toLowerCase().includes(subjectSearch.toLowerCase()))
      : subjectsList,
    [subjectsList, subjectSearch]
  );

  const mutation = useMutation({
    mutationFn: d => examsApi.create({
      ...d,
      maxScore:      d.maxScore      ? Number(d.maxScore)      : undefined,
      passMark:      d.passMark      ? Number(d.passMark)      : undefined,
      weightPercent: d.weightPercent ? Number(d.weightPercent) : undefined,
      startTime:     d.startTime     || undefined,
      endTime:       d.endTime       || undefined,
    }),
    onSuccess:  onCreated,
    onError:    err => setErrors({ _server: err?.message ?? 'Failed to create exam' }),
  });

  function set(field, val) {
    setForm(f => ({ ...f, [field]: val }));
    setErrors(e => { const n = { ...e }; delete n[field]; return n; });
  }

  function onYearChange(yearId) {
    setForm(f => {
      const next = { ...f, academicYearId: yearId, termId: '', termLabel: '' };
      // If the picked year is the live-resolved current one, prefill its current term too
      if (yearId === currentPeriod.academicYearId && currentPeriod.termId) {
        next.termId    = currentPeriod.termId;
        next.termLabel = currentPeriod.termName ?? '';
      }
      return next;
    });
    setErrors(e => { const n = { ...e }; delete n.academicYearId; return n; });
  }

  function onTermChange(idx) {
    const t = yearTerms[Number(idx)];
    if (!t) { set('termId', ''); set('termLabel', ''); return; }
    setForm(f => ({ ...f, termId: t.id ?? '', termLabel: t.name }));
  }

  function onAssessmentChange(idx) {
    const w = assessmentWeights[Number(idx)];
    if (!w) {
      setForm(f => ({ ...f, assessmentType: '', assessmentLabel: '', weightPercent: '' }));
      return;
    }
    setForm(f => {
      const next = { ...f, assessmentType: w.assessmentType, assessmentLabel: w.label, weightPercent: String(w.weight) };
      // Auto-suggest title if subject already selected
      if (!next.title && next.subjectName) next.title = `${w.label} — ${next.subjectName}`;
      return next;
    });
    setErrors(e => { const n = { ...e }; delete n.assessmentType; return n; });
  }

  function onSubjectChange(subjectId) {
    const s = subjectsList.find(s => (s.id ?? s._id) === subjectId);
    setForm(f => {
      const next = { ...f, subjectId, subjectName: s?.name ?? '' };
      // Auto-suggest title if assessment type already selected
      if (!next.title && next.assessmentLabel && s?.name) next.title = `${next.assessmentLabel} — ${s.name}`;
      return next;
    });
    setErrors(e => { const n = { ...e }; delete n.subjectId; return n; });
  }

  function validate() {
    const e = {};
    if (!form.title.trim())   e.title   = 'Exam title is required';
    if (!form.subjectId)      e.subjectId = 'Subject is required';
    if (!form.academicYearId) e.academicYearId = 'Academic year is required';
    if (form.startTime && form.endTime && form.endTime <= form.startTime) {
      e.endTime = 'End time must be after start time';
    }
    return e;
  }

  function submit(ev) {
    ev.preventDefault();
    const e = validate();
    if (Object.keys(e).length) { setErrors(e); return; }
    mutation.mutate(form);
  }

  /* Currently selected indices (for controlled selects) */
  const selectedTermIdx   = yearTerms.findIndex(t => (t.id && t.id === form.termId) || t.name === form.termLabel);
  const selectedWeightIdx = assessmentWeights.findIndex(w => w.assessmentType === form.assessmentType && w.label === form.assessmentLabel);

  return (
    <>
      <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
        className="fixed inset-0 bg-slate-900/30 backdrop-blur-sm z-40" onClick={onClose} />
      <motion.div
        initial={{ x: '100%' }} animate={{ x: 0 }} exit={{ x: '100%' }}
        transition={{ type: 'spring', damping: 30, stiffness: 300 }}
        className="fixed right-0 top-0 h-full w-full max-w-lg bg-white shadow-2xl z-50 flex flex-col"
      >
        {/* Header */}
        <div className="flex items-center justify-between px-6 py-5 border-b border-slate-100 bg-gradient-to-r from-blue-700 to-indigo-700">
          <div>
            <h2 className="text-base font-semibold text-white">Create Exam</h2>
            <p className="text-xs text-blue-100 mt-0.5">Schedule a new exam or assessment</p>
          </div>
          <button onClick={onClose} className="text-white/70 hover:text-white p-1 rounded-lg hover:bg-white/10 transition">
            <X size={18} />
          </button>
        </div>

        <form onSubmit={submit} className="flex-1 overflow-y-auto px-6 py-5 space-y-5">
          {errors._server && (
            <div className="flex items-center gap-2 bg-red-50 text-red-700 text-sm px-3 py-2.5 rounded-lg border border-red-200">
              <AlertTriangle size={15} className="shrink-0" />{errors._server}
            </div>
          )}

          {/* ── Academic Period ── */}
          <div>
            <SectionLabel>Academic Period</SectionLabel>
            <div className="grid grid-cols-2 gap-3">
              <FField label="Academic Year *" error={errors.academicYearId}>
                <select value={form.academicYearId} onChange={e => onYearChange(e.target.value)} className={iCls(errors.academicYearId)}>
                  <option value="">Select year…</option>
                  {years.length === 0 && <option disabled>No years set — add in Settings</option>}
                  {years.map(y => (
                    <option key={y.id ?? y._id} value={y.id ?? y._id}>
                      {y.name}{y.isCurrent ? ' (Current)' : ''}
                    </option>
                  ))}
                </select>
              </FField>
              <FField label="Term">
                <select
                  value={selectedTermIdx >= 0 ? selectedTermIdx : ''}
                  onChange={e => onTermChange(e.target.value)}
                  disabled={!form.academicYearId || yearTerms.length === 0}
                  className={`${iCls()} disabled:opacity-50`}
                >
                  <option value="">{yearTerms.length === 0 ? (form.academicYearId ? 'No terms defined' : 'Select year first') : 'Select term…'}</option>
                  {yearTerms.map((t, i) => <option key={t.id ?? i} value={i}>{t.name}</option>)}
                </select>
              </FField>
            </div>
            {yearTerms.length === 0 && form.academicYearId && (
              <p className="text-[11px] text-amber-600 mt-1.5">
                ⚠ No terms defined for this year. Add them in Settings → Academic Years.
              </p>
            )}
          </div>

          {/* ── Assessment Details ── */}
          <div>
            <SectionLabel>Assessment Details</SectionLabel>
            <div className="space-y-3">
              <FField label="Assessment Type">
                <select
                  value={selectedWeightIdx >= 0 ? selectedWeightIdx : ''}
                  onChange={e => onAssessmentChange(e.target.value)}
                  className={iCls()}
                >
                  <option value="">Select type… (optional)</option>
                  {assessmentWeights.map((w, i) => (
                    <option key={i} value={i}>{w.label} — {w.weight}%</option>
                  ))}
                </select>
                {form.weightPercent && (
                  <p className="text-[11px] text-indigo-600 mt-1 flex items-center gap-1">
                    <Percent size={9} /> Auto-weight: {form.weightPercent}% of term grade
                  </p>
                )}
              </FField>

              <FField label="Subject *" error={errors.subjectId}>
                {/* Inline search filter */}
                <div className="relative mb-1.5">
                  <Search size={12} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400" />
                  <input
                    value={subjectSearch}
                    onChange={e => setSubjectSearch(e.target.value)}
                    placeholder="Filter subjects…"
                    className="w-full text-sm pl-7 pr-3 py-1.5 rounded-lg border border-slate-200 bg-slate-50 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-400 placeholder-slate-400"
                  />
                </div>
                <select
                  value={form.subjectId}
                  onChange={e => onSubjectChange(e.target.value)}
                  size={Math.min(5, filteredSubjects.length + 1)}
                  className={`${iCls(errors.subjectId)} min-h-[72px]`}
                >
                  <option value="">— No subject selected —</option>
                  {filteredSubjects.map(s => (
                    <option key={s.id ?? s._id} value={s.id ?? s._id}>
                      {s.name}{s.code ? ` (${s.code})` : ''}
                    </option>
                  ))}
                  {filteredSubjects.length === 0 && subjectsList.length > 0 && (
                    <option disabled>No subjects match "{subjectSearch}"</option>
                  )}
                  {subjectsList.length === 0 && (
                    <option disabled>No subjects found — add them in Subjects module</option>
                  )}
                </select>
              </FField>
            </div>
          </div>

          {/* ── Exam Info ── */}
          <div>
            <SectionLabel>Exam Info</SectionLabel>
            <div className="space-y-3">
              <FField label="Exam Title *" error={errors.title}>
                <input
                  value={form.title}
                  onChange={e => set('title', e.target.value)}
                  placeholder="e.g. Mid-Term Exam — Mathematics"
                  className={iCls(errors.title)}
                />
                {/* Auto-suggest shortcut */}
                {form.assessmentLabel && form.subjectName && form.title !== `${form.assessmentLabel} — ${form.subjectName}` && (
                  <button
                    type="button"
                    onClick={() => set('title', `${form.assessmentLabel} — ${form.subjectName}`)}
                    className="text-[11px] text-indigo-600 hover:text-indigo-800 mt-1 underline underline-offset-2"
                  >
                    ↩ Use: "{form.assessmentLabel} — {form.subjectName}"
                  </button>
                )}
              </FField>

              <FField label="Class">
                <select value={form.classId} onChange={e => set('classId', e.target.value)} className={iCls()}>
                  <option value="">No class (school-wide)</option>
                  {classList.map(c => <option key={c.id ?? c._id} value={c.id ?? c._id}>{c.name}</option>)}
                </select>
              </FField>

              <div className="grid grid-cols-2 gap-3">
                <FField label="Date">
                  <input type="date" value={form.date} onChange={e => set('date', e.target.value)} className={iCls()} />
                </FField>
                <FField label="Status">
                  <select value={form.status} onChange={e => set('status', e.target.value)} className={iCls()}>
                    <option value="scheduled">Scheduled</option>
                    <option value="in_progress">In Progress</option>
                    <option value="completed">Completed</option>
                    <option value="cancelled">Cancelled</option>
                  </select>
                </FField>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <FField label="Start Time">
                  <input type="time" value={form.startTime} onChange={e => { set('startTime', e.target.value); setErrors(er => { const n = { ...er }; delete n.endTime; return n; }); }} className={iCls()} />
                </FField>
                <FField label="End Time" error={errors.endTime}>
                  <input type="time" value={form.endTime} onChange={e => set('endTime', e.target.value)} className={iCls(errors.endTime)} />
                </FField>
              </div>

              <div className="grid grid-cols-3 gap-3">
                <FField label="Max Score">
                  <input type="number" min="1" value={form.maxScore} onChange={e => set('maxScore', e.target.value)} placeholder="100" className={iCls()} />
                </FField>
                <FField label="Pass Mark">
                  <input type="number" min="0" value={form.passMark} onChange={e => set('passMark', e.target.value)} placeholder="50" className={iCls()} />
                </FField>
                <FField label="Weight %">
                  <input type="number" min="0" max="100" value={form.weightPercent} onChange={e => set('weightPercent', e.target.value)} placeholder="auto" className={iCls()} />
                </FField>
              </div>

              <FField label="Notes / Instructions">
                <textarea
                  value={form.description}
                  onChange={e => set('description', e.target.value)}
                  rows={2}
                  placeholder="Optional notes for invigilators or students…"
                  className={`${iCls()} resize-none`}
                />
              </FField>
            </div>
          </div>
        </form>

        <div className="flex items-center justify-end gap-3 px-6 py-4 border-t border-slate-100 bg-slate-50/50">
          <button onClick={onClose} className="px-4 py-2 text-sm font-medium text-slate-600 hover:text-slate-800">Cancel</button>
          <button
            onClick={submit}
            disabled={mutation.isPending}
            className="flex items-center gap-2 bg-indigo-700 hover:bg-indigo-800 disabled:opacity-50 text-white text-sm font-medium px-5 py-2 rounded-lg transition-colors"
          >
            {mutation.isPending ? <Loader2 size={14} className="animate-spin" /> : <CheckCircle2 size={14} />}
            {mutation.isPending ? 'Creating…' : 'Create Exam'}
          </button>
        </div>
      </motion.div>
    </>
  );
}




/* ── Shared helpers ─────────────────────────────────────────── */
const selCls = 'w-full text-sm px-3 py-2 rounded-lg border border-slate-200 bg-white focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-400 text-slate-800';

function SectionLabel({ children }) {
  return (
    <p className="text-[10px] font-bold text-slate-400 uppercase tracking-widest mb-2.5">
      {children}
    </p>
  );
}

function PaginationBar({ page, totalPages, total, limit, onPage }) {
  const start = (page - 1) * limit + 1;
  const end   = Math.min(page * limit, total);
  return (
    <div className="flex items-center justify-between px-4 py-3 border-t border-slate-100 bg-slate-50">
      <p className="text-xs text-slate-500">{total > 0 ? `${start}–${end} of ${total}` : '0 results'}</p>
      <div className="flex items-center gap-1">
        <button onClick={() => onPage(p => Math.max(1, p - 1))} disabled={page <= 1}
          className="p-1.5 rounded-lg hover:bg-slate-200 disabled:opacity-40 transition text-slate-600">
          <ChevronLeft size={14} />
        </button>
        <span className="text-xs text-slate-500 px-2">{page} / {totalPages}</span>
        <button onClick={() => onPage(p => Math.min(totalPages, p + 1))} disabled={page >= totalPages}
          className="p-1.5 rounded-lg hover:bg-slate-200 disabled:opacity-40 transition text-slate-600">
          <ChevronRight size={14} />
        </button>
      </div>
    </div>
  );
}

function EmptyMsg({ icon, title, subtitle }) {
  return (
    <div className="flex flex-col items-center justify-center py-24 text-slate-400">
      <div className="mb-3 opacity-40">{icon}</div>
      <p className="text-sm font-medium text-slate-600">{title}</p>
      {subtitle && <p className="text-xs mt-1 text-slate-400 text-center max-w-xs">{subtitle}</p>}
    </div>
  );
}

function ErrState({ msg, onRetry }) {
  return (
    <div className="flex flex-col items-center justify-center py-24 gap-3">
      <AlertTriangle size={24} className="text-red-400" />
      <p className="text-sm text-slate-500">{msg ?? 'Failed to load'}</p>
      {onRetry && <button onClick={onRetry} className="text-xs font-medium text-slate-700 underline">Retry</button>}
    </div>
  );
}

function FField({ label, error, children }) {
  return (
    <div className="space-y-1.5">
      <label className="block text-xs font-medium text-slate-700">{label}</label>
      {children}
      {error && <p className="text-[11px] text-red-500">{error}</p>}
    </div>
  );
}

function iCls(error) {
  return `w-full text-sm px-3 py-2 rounded-lg border ${
    error ? 'border-red-300' : 'border-slate-200 focus:border-indigo-400'
  } bg-white focus:outline-none focus:ring-2 ${
    error ? 'focus:ring-red-500/20' : 'focus:ring-indigo-500/20'
  } text-slate-800 placeholder-slate-400 transition`;
}
