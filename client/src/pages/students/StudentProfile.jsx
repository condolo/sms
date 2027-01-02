/* ============================================================
   Student Profile — Premium Enterprise Rebuild
   /platform-audit: 5 tabs, BPS stage/milestone, house assignment,
   lucide icons, no emoji, currency from session, correct API shapes
   ============================================================ */
import { useState, useMemo, useRef, useCallback, useEffect } from 'react';
import { useParams, useNavigate, useLocation, Link } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { motion, AnimatePresence } from 'framer-motion';
import {
  User, Users, CalendarCheck, Receipt, Scale, GraduationCap,
  ChevronLeft, ChevronRight, Edit2, Save, X, Loader2, AlertTriangle,
  Star, ShieldAlert, TrendingUp, TrendingDown, Award,
  Hash, Mail, Phone, MapPin, Shield, BookOpen, Home,
  CheckCircle2, Clock, XCircle, CheckCheck, Heart, Printer,
  KeyRound, UserX, UserCheck, Copy, RefreshCcw, Camera, Calendar,
} from 'lucide-react';
import {
  students  as studentsApi,
  attendance as attendanceApi,
  finance    as financeApi,
  behaviour  as behaviourApi,
  assessment as assessmentApi,
  settings   as settingsApi,
  classes    as classesApi,
  streams    as streamsApi,
  timetable  as timetableApi,
  pastResults as pastResultsApi,
  _csrfToken,
} from '@/api/client.js';
import useAuthStore from '@/store/auth.js';
import { useAccess } from '@/hooks/useAccess.js';
import GoLink from '@/components/access/GoLink.jsx';
import { useToast } from '@/hooks/useToast.jsx';
import { useCurrentAcademicPeriod } from '@/hooks/useCurrentAcademicPeriod.js';
import { studentStage, studentMilestone, demeritTotal, meritTotal, STAGES, MILESTONES } from '@/pages/behaviour/bpsConstants.js';
import LearnerFields, { LearnerBadges, learnerErrors } from '@/components/learners/LearnerFields.jsx';
import { useLearnerTypes } from '@/hooks/useLearnerTypes.js';
import PartTimeSessionsList from '@/components/learners/PartTimeSessionsList.jsx';
import { partTimeSessions as sessionsApi } from '@/api/client.js';
import { useLearnerRate } from '@/hooks/useLearnerRate.js';
import EditClash from '@/components/ui/EditClash.jsx';
import { MovedStudentSubjects } from '@/pages/subjects/NotOfferedSubjects.jsx';
import { changedFields } from '@/utils/editChanges.js';
import { TYPE_LABEL, MODE_LABEL, BASIS_LABEL, scheduleLines, lessonInHours } from '@/utils/learnerType.js';
import { lessonTeachers, lessonIsForStream, isCombined } from '@/utils/lessonLabels.js';
import { subjectColors, colorStyle } from '@/utils/lessonColors.js';

/* ── Tab config — may: which permission rows open the tab ───── */
const TABS = [
  { id: 'overview',   label: 'Overview',   Icon: User           },
  { id: 'attendance', label: 'Attendance',  Icon: CalendarCheck, may: a => a.row('attendance', 'view') },
  { id: 'finance',    label: 'Finance',     Icon: Receipt,       may: a => a.row('finance', 'invoices') },
  { id: 'behaviour',  label: 'Behaviour',   Icon: Scale,         may: a => a.row('behaviour', 'view') || a.duty('behaviour') },
  { id: 'grades',     label: 'Grades',      Icon: GraduationCap, may: a => a.row('grades', 'view_grades') },
  { id: 'timetable',  label: 'Timetable',   Icon: Calendar,      may: a => a.row('timetable', 'view') },
  { id: 'medical',    label: 'Medical',     Icon: Heart,         may: (a, student) => student?.medicalAccess?.view !== false },
  { id: 'portal',     label: 'Portal',      Icon: KeyRound,      may: a => a.row('students', 'edit', 'update') || a.row('students', 'delete', 'delete') || a.portalAccounts },
];

/* ── Gradient avatar ─────────────────────────────────────────── */
const AVATAR_GRADIENTS = [
  'from-violet-500 to-purple-600', 'from-blue-500 to-cyan-500',
  'from-emerald-500 to-teal-500',  'from-amber-500 to-orange-500',
  'from-pink-500 to-rose-500',     'from-indigo-500 to-blue-500',
];
function avatarGradient(name = '') {
  return AVATAR_GRADIENTS[(name.charCodeAt(0) || 0) % AVATAR_GRADIENTS.length];
}

/* ── Status chip ─────────────────────────────────────────────── */
const STATUS_CHIP = {
  active:     'bg-emerald-50 text-emerald-700 border-emerald-200',
  inactive:   'bg-slate-100 text-slate-500 border-slate-200',
  suspended:  'bg-amber-50 text-amber-700 border-amber-200',
  expelled:   'bg-red-50 text-red-700 border-red-200',
  graduated:  'bg-blue-50 text-blue-700 border-blue-200',
  transferred:'bg-purple-50 text-purple-700 border-purple-200',
};
function StatusChip({ status }) {
  const cls = STATUS_CHIP[status] ?? 'bg-slate-100 text-slate-500 border-slate-200';
  return (
    <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-medium border capitalize ${cls}`}>
      {status ?? 'unknown'}
    </span>
  );
}

/* ── Invoice status chip ─────────────────────────────────────── */
const INV_CHIP = {
  paid:      'bg-emerald-50 text-emerald-700 border-emerald-200',
  unpaid:    'bg-amber-50 text-amber-700 border-amber-200',
  overdue:   'bg-red-50 text-red-700 border-red-200',
  partial:   'bg-blue-50 text-blue-700 border-blue-200',
  cancelled: 'bg-slate-100 text-slate-400 border-slate-200',
};
function InvChip({ status }) {
  const cls = INV_CHIP[status] ?? 'bg-slate-100 text-slate-500 border-slate-200';
  return (
    <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-medium border capitalize ${cls}`}>
      {status}
    </span>
  );
}

/* ── Skeleton loader ─────────────────────────────────────────── */
function Skeleton({ className = '' }) {
  return <div className={`animate-pulse bg-slate-100 rounded ${className}`} />;
}

/* ══════════════════════════════════════════════════════════════ */
export default function StudentProfile() {
  const { studentId } = useParams();
  const navigate       = useNavigate();
  const location       = useLocation();
  const qc            = useQueryClient();
  const access        = useAccess();
  const canEditStudent = access.row('students', 'edit', 'update');
  const currency      = useAuthStore(s => s.session?.school?.currency ?? 'KES');
  const { toast }     = useToast();
  const [tab, setTab] = useState('overview');
  const [editing, setEditing] = useState(false);

  // Reported directly: after saving/editing a student, going back to find
  // the next one meant returning to the list and re-searching. StudentList
  // now passes the current page's ordered id list (+ the filters that
  // produced it) via router state when opening a profile; Prev/Next below
  // navigates within that same captured list, carrying the state forward
  // on every hop so the whole list stays reachable without a round trip.
  const listCtx = location.state?.studentListCtx ?? null;
  const listIds = listCtx?.ids ?? null;
  const listPos = listIds ? listIds.indexOf(studentId) : -1;

  function goToListIndex(i) {
    if (!listIds || i < 0 || i >= listIds.length) return;
    navigate(`/students/${listIds[i]}`, { state: { studentListCtx: listCtx } });
  }

  // This is the SAME route component across a Prev/Next hop (only the
  // :studentId param changes, React Router doesn't remount it) — reset
  // per-student local UI state explicitly rather than carrying stale
  // edit-mode/tab state over onto the next student.
  useEffect(() => { setEditing(false); setTab('overview'); }, [studentId]);

  /* ── Student ── */
  const { data: studentRes, isLoading, isError, error, refetch } = useQuery({
    queryKey: ['students', studentId],
    queryFn:  () => studentsApi.get(studentId),
    enabled:  !!studentId,
  });
  const student = studentRes?.data ?? null;
  const portalAccounts = ['principal', 'deputy_principal'].includes(access.user?.role) || access.strict('students', 'portal_accounts', 'update');
  const tabs = TABS.filter(t => !t.may || t.may({ ...access, portalAccounts }, student));

  /* Houses — for resolving/editing a student's house (id) to a display name.
     Always fetched (not tab/edit-gated) since the header and print view need
     the resolved name too, not just the edit-mode dropdown. */
  const { data: settingsData } = useQuery({
    queryKey: ['settings', 'school'],
    queryFn:  () => settingsApi.school.get(),
    staleTime: 5 * 60_000,
  });
  const houses = Array.isArray(settingsData?.data?.houses) ? settingsData.data.houses : [];
  const learnerTypes = settingsData?.data?.learnerTypesEnabled === true;

  /* ── Cross-module queries (lazy by tab) ── */
  // Academic Year & Term Dependency Map, finding #3 — attendance has no
  // year/term concept anywhere in the system, so this call previously had
  // no date filter at all: a true lifetime aggregate, shown with no
  // indication it wasn't "this year". Scoped to the current academic
  // year to date, the same reused pattern as the Dashboard's leadership
  // filter (useCurrentAcademicPeriod -> year.startDate) — not a new
  // mechanism. No schema change: attendance_records still carry only a
  // raw date; this filters by date range, same as every other consumer.
  const { year: currentAcademicYear } = useCurrentAcademicPeriod();
  const { data: attData, isLoading: attLoading } = useQuery({
    queryKey: ['attendance', 'summary', studentId, currentAcademicYear?.startDate],
    queryFn:  () => attendanceApi.summary({ studentId, dateFrom: currentAcademicYear?.startDate }),
    enabled:  tab === 'attendance' && !!studentId,
    staleTime: 5 * 60_000,
  });

  const { data: invoicesData, isLoading: invLoading } = useQuery({
    queryKey: ['finance', 'invoices', studentId],
    queryFn:  () => financeApi.invoices.list({ studentId, limit: 100 }),
    enabled:  tab === 'finance' && !!studentId,
    staleTime: 5 * 60_000,
  });

  const { data: bpsData, isLoading: bpsLoading } = useQuery({
    queryKey: ['behaviour', 'incidents', studentId],
    queryFn:  () => behaviourApi.incidents.list({ studentId, limit: 200 }),
    enabled:  tab === 'behaviour' && !!studentId,
    staleTime: 60_000,
  });

  const { data: gradesData, isLoading: gradesLoading } = useQuery({
    queryKey: ['assessment', 'report', studentId],
    queryFn:  () => assessmentApi.report({ studentId }),
    enabled:  tab === 'grades' && !!studentId,
    staleTime: 5 * 60_000,
  });

  const { data: timetableData, isLoading: timetableLoading } = useQuery({
    queryKey: ['timetable', 'student', studentId],
    queryFn:  () => timetableApi.byStudent(studentId),
    enabled:  tab === 'timetable' && !!studentId,
    staleTime: 60_000,
  });

  /* ── Update mutation ──
     Previously had no onError handler and no success toast at all — a
     failed save (validation error, 409 version conflict, network drop,
     500) silently set react-query's internal error state with nothing
     rendering it, and even a successful save just closed the edit form
     with zero confirmation. From the user's side this looked exactly
     like "no response from the system, whether saved or not". Both
     branches now surface via the app's standard toast system. */
  // Subjects the new class doesn't offer, after a change of class (v5.350.0).
  const [moved, setMoved] = useState(null);
  const { mutate: updateStudent, isPending: saving } = useMutation({
    mutationFn: data => studentsApi.update(studentId, data),
    onSuccess: (res) => {
      const saved = res?.data ?? res;
      if (saved?.subjectsNotOffered?.length) {
        setMoved({ rows: saved.subjectsNotOffered, studentName: `${saved.firstName} ${saved.lastName}`, className: saved.subjectsNotOffered[0].className });
      }
      qc.invalidateQueries({ queryKey: ['enrolments-not-offered'] });
      qc.invalidateQueries({ queryKey: ['students', studentId] });
      qc.invalidateQueries({ queryKey: ['students'] });
      qc.invalidateQueries({ queryKey: ['finance', 'learner-rate'] });
      // Class and stream lists feed the attendance register.
      if (learnerTypes) { qc.invalidateQueries({ queryKey: ['classes'] }); qc.invalidateQueries({ queryKey: ['streams'] }); }
      setEditing(false);
      toast.success('Student profile saved.');
      // A changed guardian email also moves that parent's login (v5.277.0);
      // say so, and say when it could not (address already in use).
      for (const s of (res?.data ?? res)?.guardianAccountSync ?? []) {
        if (s.status === 'updated') toast.success(`Parent login and notifications now use ${s.to}.`);
        // v5.295.0: a corrected email unlinks the old parent's account from this student.
        else if (s.status === 'unlinked') toast.success(s.reason);
        else toast.error(s.reason);
      }
    },
    onError: async (err) => {
      // Load what the other person saved before the form shows both (v5.323.0).
      if (err?.code === 'EDIT_CLASH') {
        await Promise.allSettled([
          qc.refetchQueries({ queryKey: ['students', studentId] }),
          qc.refetchQueries({ queryKey: ['finance', 'learner-rate', studentId] }),
        ]);
      }
      // The server's top-level message for a 422 is always the same generic
      // "Validation failed" regardless of which field or why — the actual
      // reason only ever lives in error.issues (per-field {field, message}),
      // which until now was thrown away here. Surface the first issue too,
      // so a bad value (e.g. a stale dropdown option) is diagnosable from
      // the toast alone instead of needing someone to read server logs.
      const issues = err?.extra?.error?.issues;
      const detail = Array.isArray(issues) && issues.length
        ? ` (${issues[0].field}: ${issues[0].message})`
        : '';
      toast.error((err?.message || 'Failed to save student profile. Please try again.') + detail);
    },
  });

  /* ── Photo upload ── */
  const photoInputRef = useRef(null);
  const [photoUploading, setPhotoUploading] = useState(false);

  const resizeToDataUrl = useCallback((file) => new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Could not read file'));
    reader.onload = e => {
      const img = new Image();
      img.onerror = () => reject(new Error('Image failed to load'));
      img.onload = () => {
        const MAX_W = 300, MAX_H = 375;
        let w = img.width, h = img.height;
        if (w > MAX_W) { h = Math.round(h * MAX_W / w); w = MAX_W; }
        if (h > MAX_H) { w = Math.round(w * MAX_H / h); h = MAX_H; }
        const canvas = document.createElement('canvas');
        canvas.width = w; canvas.height = h;
        canvas.getContext('2d').drawImage(img, 0, 0, w, h);
        resolve(canvas.toDataURL('image/jpeg', 0.85));
      };
      img.src = e.target.result;
    };
    reader.readAsDataURL(file);
  }), []);

  async function handlePhotoChange(e) {
    const file = e.target.files?.[0];
    if (!file) return;
    if (file.size > 5 * 1024 * 1024) { toast.error('Image must be under 5 MB'); return; }
    setPhotoUploading(true);
    try {
      const dataUrl = await resizeToDataUrl(file);
      await studentsApi.update(studentId, { photo: dataUrl });
      qc.invalidateQueries({ queryKey: ['students', studentId] });
      toast.success('Photo updated.');
    } catch (err) {
      toast.error(err?.message || 'Photo upload failed');
    } finally {
      setPhotoUploading(false);
      if (photoInputRef.current) photoInputRef.current.value = '';
    }
  }

  async function handleRemovePhoto() {
    if (!window.confirm('Remove student photo?')) return;
    setPhotoUploading(true);
    try {
      await studentsApi.update(studentId, { photo: '' });
      qc.invalidateQueries({ queryKey: ['students', studentId] });
      toast.success('Photo removed.');
    } catch (err) {
      toast.error(err?.message || 'Failed to remove photo');
    } finally {
      setPhotoUploading(false);
    }
  }

  /* ── Loading ── */
  if (isLoading) return (
    <div className="min-h-screen bg-slate-50">
      <div className="bg-white border-b border-slate-200 px-6 py-5">
        <div className="max-w-4xl mx-auto">
          <Skeleton className="h-4 w-24 mb-5" />
          <div className="flex items-center gap-4">
            <Skeleton className="w-14 h-14 rounded-2xl" />
            <div className="space-y-2">
              <Skeleton className="h-5 w-40" />
              <Skeleton className="h-3 w-56" />
            </div>
          </div>
        </div>
      </div>
    </div>
  );

  /* ── Error ── */
  if (isError || !student) return (
    <div className="min-h-screen bg-slate-50">
      <div className="max-w-4xl mx-auto px-6 py-8 space-y-4">
        <Link to="/students" className="inline-flex items-center gap-1.5 text-sm text-slate-500 hover:text-slate-700 transition">
          <ChevronLeft size={14} /> Students
        </Link>
        <div className="bg-white border border-slate-200 rounded-xl p-8 flex flex-col items-center gap-3">
          <AlertTriangle size={24} className="text-red-400" />
          <p className="text-sm text-slate-600">{error?.message ?? 'Student not found.'}</p>
          <button onClick={refetch} className="text-xs font-medium text-slate-700 underline">Retry</button>
        </div>
      </div>
    </div>
  );

  const grad = avatarGradient(student.firstName ?? '');
  const initials = `${student.firstName?.charAt(0) ?? ''}${student.lastName?.charAt(0) ?? ''}`.toUpperCase();
  // houseId is canonical; house (legacy field name, pre-cleanup) is read as a fallback
  // for records saved before this fix — never written to going forward.
  const studentHouseRef = student.houseId ?? student.house ?? null;
  const houseName = houses.find(h => (h.id ?? h.name) === studentHouseRef)?.name ?? null;

  function printProfile() {
    const fmtDate = d => d ? new Date(d).toLocaleDateString('en-GB', { day:'numeric', month:'short', year:'numeric' }) : '—';
    const rows = [
      ['Admission No.',   student.admissionNumber ?? '—'],
      ['Date of Birth',   fmtDate(student.dateOfBirth)],
      ['Gender',          student.gender ?? '—'],
      ['Class',           student.className ?? '—'],
      ['House',           houseName ?? '—'],
      ['Status',          student.status ?? '—'],
      ['School Email',    student.schoolEmail ?? '—'],
      ['Personal Email',  student.email ?? '—'],
      ['Phone',           student.phone ?? '—'],
      ['Parent/Guardian', student.parentName ?? '—'],
      ['Parent Phone',    student.parentPhone ?? '—'],
      ['Address',         student.address ?? '—'],
    ].filter(([, v]) => v && v !== '—');
    const html = `<!DOCTYPE html><html><head><title>Student Profile — ${student.firstName} ${student.lastName}</title>
<style>body{font-family:'Segoe UI',Arial,sans-serif;margin:0;padding:40px;color:#1e293b;max-width:600px;margin:auto}
.hdr{border-bottom:2px solid #e2e8f0;padding-bottom:20px;margin-bottom:24px;display:flex;align-items:center;gap:20px}
.avatar{width:60px;height:60px;border-radius:14px;background:linear-gradient(135deg,#8b5cf6,#6d28d9);display:flex;align-items:center;justify-content:center;color:#fff;font-size:20px;font-weight:700;flex-shrink:0}
.name{font-size:22px;font-weight:700;margin:0 0 4px}.sub{font-size:12px;color:#64748b;margin:0}
.status{display:inline-block;background:#d1fae5;color:#065f46;border-radius:20px;padding:2px 10px;font-size:11px;font-weight:600;margin-left:8px}
table{width:100%;border-collapse:collapse;font-size:13px}
tr:nth-child(odd){background:#f8fafc}
td{padding:8px 12px}td:first-child{color:#64748b;font-size:11px;text-transform:uppercase;letter-spacing:.05em;width:38%}
td:last-child{font-weight:500}
.footer{margin-top:32px;text-align:center;font-size:11px;color:#94a3b8}
@media print{body{padding:20px}}</style></head><body>
<div class="hdr">${student.photo ? `<img src="${student.photo}" style="width:60px;height:60px;border-radius:14px;object-fit:cover;flex-shrink:0" alt="Photo" />` : `<div class="avatar">${initials}</div>`}
<div><p class="name">${student.firstName} ${student.lastName}<span class="status">${student.status ?? 'active'}</span></p>
<p class="sub">${student.className ? `${student.className} · ` : ''}${houseName ? `${houseName} · ` : ''}ID: ${student.admissionNumber ?? '—'}</p></div></div>
<table>${rows.map(([k,v])=>`<tr><td>${k}</td><td>${v}</td></tr>`).join('')}</table>
<div class="footer">Printed ${new Date().toLocaleString('en-GB')}</div>
</body></html>`;
    const win = window.open('', '_blank', 'width=680,height=900');
    if (!win) return;
    win.document.write(html);
    win.document.close();
    setTimeout(() => win.print(), 400);
  }

  return (
    <div className="min-h-screen bg-slate-50">
      {moved && (
        <MovedStudentSubjects {...moved} onClose={() => setMoved(null)}
          flash={(msg, type) => (type === 'error' ? toast.error(msg) : toast.success(msg))} />
      )}

      {/* ── Profile header ─────────────────────────────────── */}
      <div className="bg-white border-b border-slate-200">
        <div className="max-w-4xl mx-auto px-6 py-5">
          <div className="flex items-center justify-between mb-4 gap-3">
            <Link to="/students" className="inline-flex items-center gap-1.5 text-sm text-slate-500 hover:text-slate-700 transition">
              <ChevronLeft size={14} /> Students
            </Link>
            {listIds && listIds.length > 1 && (
              <div className="flex items-center gap-1 text-xs text-slate-400 shrink-0">
                <button
                  onClick={() => goToListIndex(listPos - 1)}
                  disabled={listPos <= 0}
                  title="Previous student"
                  className="p-1 rounded-md hover:bg-slate-100 hover:text-slate-700 disabled:opacity-30 disabled:hover:bg-transparent transition"
                >
                  <ChevronLeft size={15} />
                </button>
                <span className="tabular-nums px-1">
                  {listPos >= 0 ? `${listPos + 1} of ${listIds.length}` : `of ${listIds.length}`}
                </span>
                <button
                  onClick={() => goToListIndex(listPos + 1)}
                  disabled={listPos === -1 || listPos >= listIds.length - 1}
                  title="Next student"
                  className="p-1 rounded-md hover:bg-slate-100 hover:text-slate-700 disabled:opacity-30 disabled:hover:bg-transparent transition"
                >
                  <ChevronRight size={15} />
                </button>
              </div>
            )}
          </div>

          <div className="flex items-start gap-4">
            {/* Avatar / Photo */}
            <div className="relative shrink-0 group">
              {student.photo ? (
                <img
                  src={student.photo}
                  alt={`${student.firstName} ${student.lastName}`}
                  className="w-16 h-16 rounded-2xl object-cover border border-slate-200"
                />
              ) : (
                <div className={`w-16 h-16 rounded-2xl bg-gradient-to-br ${grad} flex items-center justify-center text-white text-lg font-bold select-none`}>
                  {initials}
                </div>
              )}
              {/* Upload overlay — visible on hover for users with edit rights */}
              {canEditStudent && (
                <button
                  type="button"
                  onClick={() => photoInputRef.current?.click()}
                  disabled={photoUploading}
                  className="absolute inset-0 flex flex-col items-center justify-center rounded-2xl bg-black/50 opacity-0 group-hover:opacity-100 transition-opacity cursor-pointer"
                  title="Change photo"
                >
                  {photoUploading
                    ? <Loader2 size={16} className="text-white animate-spin" />
                    : <Camera size={16} className="text-white" />}
                </button>
              )}
              <input
                ref={photoInputRef}
                type="file"
                accept="image/*"
                className="hidden"
                onChange={handlePhotoChange}
              />
            </div>

            {/* Name + meta */}
            <div className="flex-1 min-w-0">
              <div className="flex flex-wrap items-center gap-2.5">
                <h1 className="text-xl font-semibold text-slate-900">
                  {student.firstName} {student.lastName}
                </h1>
                <StatusChip status={student.status} />
                {learnerTypes && <LearnerBadges learner={student} />}
              </div>
              <div className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1 text-xs text-slate-500">
                {student.admissionNumber && (
                  <span className="flex items-center gap-1"><Hash size={11} />{student.admissionNumber}</span>
                )}
                {student.className && (
                  <span className="flex items-center gap-1"><BookOpen size={11} />{student.className}</span>
                )}
                {houseName && (
                  <span className="flex items-center gap-1"><Home size={11} />{houseName}</span>
                )}
                {student.schoolEmail && (
                  <span className="flex items-center gap-1"><Mail size={11} />{student.schoolEmail}</span>
                )}
              </div>
              {/* Remove photo link — only when a photo exists */}
              {student.photo && canEditStudent && (
                <button
                  type="button"
                  onClick={handleRemovePhoto}
                  className="mt-1 text-[11px] text-slate-400 hover:text-red-500 transition-colors"
                >
                  Remove photo
                </button>
              )}
            </div>

            {/* Action buttons */}
            <div className="flex items-center gap-2 shrink-0">
              <button
                onClick={printProfile}
                className="flex items-center gap-1.5 text-sm font-medium text-slate-600 hover:text-slate-900 border border-slate-200 hover:border-slate-300 rounded-lg px-3 py-1.5 transition"
                title="Print student profile"
              >
                <Printer size={13} />
              </button>
              <GoLink
                to={`/growth-profile/${studentId}`}
                className="flex items-center gap-1.5 text-sm font-medium text-violet-600 hover:text-violet-800 border border-violet-200 hover:border-violet-300 bg-violet-50 hover:bg-violet-100 rounded-lg px-3 py-1.5 transition"
              >
                <TrendingUp size={13} />
                Growth Profile
              </GoLink>
              {canEditStudent && !editing && (
                <button
                  onClick={() => setEditing(true)}
                  className="flex items-center gap-1.5 text-sm font-medium text-slate-600 hover:text-slate-900 border border-slate-200 hover:border-slate-300 rounded-lg px-3 py-1.5 transition"
                >
                  <Edit2 size={13} /> Edit
                </button>
              )}
            </div>
          </div>

          {/* Tabs */}
          <nav className="flex gap-1 mt-5 -mb-px overflow-x-auto">
            {tabs.map(({ id, label, Icon }) => (
              <button
                key={id}
                onClick={() => setTab(id)}
                className={`flex items-center gap-1.5 px-4 py-2.5 text-sm font-medium border-b-2 whitespace-nowrap transition ${
                  tab === id
                    ? 'border-slate-900 text-slate-900'
                    : 'border-transparent text-slate-500 hover:text-slate-700 hover:border-slate-300'
                }`}
              >
                <Icon size={13} />
                {label}
              </button>
            ))}
          </nav>
        </div>
      </div>

      {/* ── Tab panels ─────────────────────────────────────── */}
      <div className="max-w-4xl mx-auto px-6 py-6">
        <AnimatePresence mode="wait">
          <motion.div
            key={tab}
            initial={{ opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -6 }}
            transition={{ duration: 0.15 }}
          >
            {tab === 'overview' && (
              <OverviewTab
                key={studentId}
                student={student}
                houses={houses}
                houseName={houseName}
                learnerTypes={learnerTypes}
                editing={editing}
                saving={saving}
                onSave={updateStudent}
                onCancel={() => setEditing(false)}
              />
            )}
            {tab === 'attendance' && (
              <AttendanceTab data={attData?.data} loading={attLoading} />
            )}
            {tab === 'finance' && (
              <FinanceTab data={invoicesData?.data} loading={invLoading} currency={currency} />
            )}
            {tab === 'behaviour' && (
              <BehaviourTab data={bpsData?.data} loading={bpsLoading} studentId={studentId} />
            )}
            {tab === 'grades' && (
              <div className="space-y-4">
                <GradesTab data={gradesData?.data?.students?.[0]?.subjects} loading={gradesLoading} />
                <ClassHistoryCard studentId={studentId} />
              </div>
            )}
            {tab === 'timetable' && (
              <div className="space-y-4">
                {learnerTypes && student.learnerType === 'part_time' && <LearnerSessions studentId={student.id ?? studentId} />}
                <TimetableTab data={timetableData?.data} loading={timetableLoading} learner={learnerTypes ? student : null} />
              </div>
            )}
            {tab === 'medical' && (
              <MedicalTab key={studentId} student={student} saving={saving} onSave={updateStudent} canEdit={canEditStudent && student.medicalAccess?.edit !== false} />
            )}
            {tab === 'portal' && (
              <PortalTab student={student} canEdit={canEditStudent} />
            )}
          </motion.div>
        </AnimatePresence>
      </div>
    </div>
  );
}

/* ══════════════════════════════════════════════════════════════
   OVERVIEW TAB
   ══════════════════════════════════════════════════════════════ */
/* Fields shown when two people changed the same thing; linked fields share a row. */
const day = v => (v ? new Date(v).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' }) : null);
const CLASH_ROWS = [
  { keys: ['classId', 'streamId', 'className', 'streamName'], label: 'Class and stream', show: s => [s.className, s.streamName].filter(Boolean).join(' · ') },
  { keys: ['learnerType', 'partTimeSchedule'], label: 'Regular or part-time, days and hours', show: s => [TYPE_LABEL[s.learnerType] ?? 'Not set', ...(s.learnerType === 'part_time' ? scheduleLines(s) : [])].join('\n') },
  { keys: ['learningMode'], label: 'Learns', show: s => MODE_LABEL[s.learningMode] },
  { keys: ['dateOfBirth'], label: 'Date of birth', show: s => day(s.dateOfBirth) },
  { keys: ['enrollmentDate'], label: 'Enrolment date', show: s => day(s.enrollmentDate) },
  { keys: ['houseId'], label: 'House' },
  { keys: ['isDirectorFamily'], label: 'Director family', show: s => !!s.isDirectorFamily },
  { keys: ['isReferralFamily'], label: 'Referral family', show: s => !!s.isReferralFamily },
  ...Object.entries({
    firstName: 'First name', lastName: 'Last name', gender: 'Gender', nationality: 'Nationality', religion: 'Religion',
    schoolEmail: 'School email', email: 'Personal email', phone: 'Phone', address: 'Address',
    admissionNumber: 'Admission No.', status: 'Status',
    parentName: 'Parent or guardian name', parentRelationship: 'Relationship', parentPhone: 'Parent phone', parentEmail: 'Parent email',
    motherName: "Mother's name", motherPhone: "Mother's phone", motherEmail: "Mother's email", motherIdNumber: "Mother's ID No.",
    fatherName: "Father's name", fatherPhone: "Father's phone", fatherEmail: "Father's email", fatherIdNumber: "Father's ID No.",
  }).map(([k, label]) => ({ keys: [k], label })),
];

function OverviewTab({ student, houses, houseName, learnerTypes, editing, saving, onSave, onCancel }) {
  const [form, setForm] = useState({ ...student });
  function set(k, v) { setForm(f => ({ ...f, [k]: v })); }
  const rate = useLearnerRate({ studentId: student.id ?? student._id, enabled: learnerTypes });
  const [learnerErr, setLearnerErr] = useState({});

  // Each edit starts from the student as last loaded, not from when the tab was
  // first opened; `opened` is what this person saw, to tell what they changed.
  const [opened, setOpened] = useState(student);
  const [clash, setClash]   = useState([]);
  useEffect(() => {
    if (!editing) return;
    setForm({ ...student });
    setOpened(student);
    setClash([]);
    setClassReassigned(false);
    setStreamError('');
    setLearnerErr({});
    rate.reset();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editing]);

  const clashRows = CLASH_ROWS.filter(r => r.keys.some(k => clash.includes(k))).map(r => {
    const show = s => (r.keys[0] === 'houseId' ? houses.find(h => (h.id ?? h.name) === s.houseId)?.name ?? s.houseId : r.show ? r.show(s) : s[r.keys[0]]);
    const done = () => setClash(c => c.filter(k => !r.keys.includes(k)));
    const take = () => Object.fromEntries(r.keys.map(k => [k, student[k]]));
    return {
      id: r.keys[0], label: r.label, theirs: show(student), mine: show(form),
      onMine:   () => { setOpened(o => ({ ...o, ...take() })); done(); },
      onTheirs: () => {
        setOpened(o => ({ ...o, ...take() })); setForm(f => ({ ...f, ...take() }));
        if (r.keys[0] === 'classId') { setClassReassigned(false); setStreamError(''); }
        done();
      },
    };
  });
  if (clash.includes('partTimeRate')) {
    const show = r => (r?.basis ? `${Number(r.amount).toLocaleString()} ${BASIS_LABEL[r.basis]}` : null);
    const done = () => setClash(c => c.filter(k => k !== 'partTimeRate'));
    clashRows.push({
      id: 'partTimeRate', label: 'What this learner pays', theirs: show(rate.saved), mine: show(rate.value),
      onMine: () => { rate.keepMine(); done(); }, onTheirs: () => { rate.reset(); done(); },
    });
  }

  // Class/stream reassignment — reported directly: no way to move a
  // student to a different class after enrollment (e.g. correcting a
  // mistake made at admission). PUT /api/students/:id already accepts
  // classId/streamId (the promotion route sets them the same way), this
  // form just never exposed them. className/streamName are denormalized
  // fields the backend does NOT derive from the id — resolved here from
  // the picked option and sent alongside, the same convention the
  // bulk-promote route already uses.
  const { data: classesData } = useQuery({
    queryKey: ['classes', 'all-active-for-reassign'],
    queryFn:  () => classesApi.list({ limit: 200, status: 'active' }),
    enabled:  editing,
    staleTime: 5 * 60_000,
  });
  const classList = classesData?.data ?? [];
  const { data: streamsData } = useQuery({
    queryKey: ['streams', 'by-class-for-reassign', form.classId],
    queryFn:  () => streamsApi.list({ classId: form.classId, status: 'active', limit: 50 }),
    enabled:  editing && !!form.classId,
    staleTime: 5 * 60_000,
  });
  const streamList = form.classId ? (streamsData?.data ?? []) : [];

  // Reported directly: a student reassigned to a different class via this
  // form disappeared from that class's Markbook/Attendance for any
  // non-floor teacher, despite showing up fine on the Classes page. Root
  // cause — Markbook/Attendance scope a non-floor teacher to their own
  // assigned STREAM within the class (teaching_assignments requires one
  // whenever the class has streams at all), but onClassChange above
  // always resets streamId to null, and "No stream" was a fully valid,
  // silent choice even when the new class has streams — an admin/floor
  // role viewing the Classes page never hits that stream filter at all,
  // so the student looked present everywhere they happened to check.
  // classReassigned only flips true from an actual class-dropdown change
  // in THIS editing session — an unrelated edit of an existing student
  // who already has no stream (legacy data, untouched here) is never
  // blocked by this.
  const [classReassigned, setClassReassigned] = useState(false);
  const [streamError, setStreamError] = useState('');

  function onClassChange(classId) {
    const c = classList.find(cl => (cl.id ?? cl._id) === classId);
    setForm(f => ({ ...f, classId, className: c?.name ?? '', streamId: null, streamName: null }));
    setClassReassigned(true);
    setStreamError('');
  }
  function onStreamChange(streamId) {
    const s = streamList.find(st => (st.id ?? st._id) === streamId);
    setForm(f => ({ ...f, streamId: streamId || null, streamName: streamId ? (s?.name ?? '') : null }));
    setStreamError('');
  }

  // The new class has exactly one stream — auto-pick it rather than
  // leaving an ambiguous "No stream" an admin has to notice and fix.
  // Only after a genuine reassignment (never overrides an existing,
  // already-chosen value on an ordinary re-render).
  useEffect(() => {
    if (classReassigned && streamList.length === 1 && !form.streamId) {
      const only = streamList[0];
      setForm(f => ({ ...f, streamId: only.id ?? only._id, streamName: only.name ?? '' }));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [classReassigned, streamList]);

  /* ── View mode ── */
  if (!editing) {
    return (
      <div className="grid gap-4 md:grid-cols-2">
        <InfoCard title="Personal Information" icon={<User size={14} />}>
          <InfoRow label="First name"    value={student.firstName} />
          <InfoRow label="Last name"     value={student.lastName} />
          <InfoRow label="Date of birth" value={student.dateOfBirth ? new Date(student.dateOfBirth).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' }) : null} />
          <InfoRow label="Gender"        value={student.gender === 'M' ? 'Male' : student.gender === 'F' ? 'Female' : student.gender} />
          <InfoRow label="Nationality"   value={student.nationality} />
          <InfoRow label="Religion"      value={student.religion} />
        </InfoCard>

        <InfoCard title="Contact" icon={<Phone size={14} />}>
          <InfoRow label="School email" value={student.schoolEmail} />
          <InfoRow label="Personal email" value={student.email} />
          <InfoRow label="Phone"         value={student.phone} />
          <InfoRow label="Address"       value={student.address} />
        </InfoCard>

        <InfoCard title="Academic" icon={<BookOpen size={14} />}>
          <InfoRow label="Admission No." value={student.admissionNumber} />
          <InfoRow label="Class"         value={student.className} />
          {student.streamName && <InfoRow label="Stream" value={student.streamName} />}
          <InfoRow label="House"         value={houseName} />
          <InfoRow label="Status"        value={student.status} />
          <InfoRow label="Enrolled"      value={student.enrollmentDate ? new Date(student.enrollmentDate).toLocaleDateString('en-GB') : null} />
        </InfoCard>

        {learnerTypes && (
          <InfoCard title="Attendance Type" icon={<Clock size={14} />}>
            <InfoRow label="Attends as" value={TYPE_LABEL[student.learnerType] ?? 'Not set (treated as Regular)'} />
            <InfoRow label="Learns"     value={MODE_LABEL[student.learningMode] ?? 'Not set'} />
            {student.learnerType === 'part_time' && (
              <>
                <InfoRow label="Days and hours" value={scheduleLines(student).length ? scheduleLines(student).map(l => <span key={l} className="block">{l}</span>) : 'Not set'} />
                {rate.canSee && <InfoRow label="Pays" value={rate.failed ? 'Could not be loaded' : !rate.ready ? 'Loading…' : rate.saved ? `${rate.saved.amount.toLocaleString()} ${BASIS_LABEL[rate.saved.basis]}` : 'Not set'} />}
              </>
            )}
          </InfoCard>
        )}

        <InfoCard title="Guardian" icon={<Shield size={14} />}>
          <InfoRow label="Name"         value={student.parentName} />
          <InfoRow label="Relationship" value={student.parentRelationship} />
          <InfoRow label="Phone"        value={student.parentPhone} />
          <InfoRow label="Email"        value={student.parentEmail} />
          {(student.motherName || student.motherPhone || student.motherEmail || student.motherIdNumber) && (
            <>
              <InfoRow label="Mother's name"  value={student.motherName} />
              <InfoRow label="Mother's phone" value={student.motherPhone} />
              <InfoRow label="Mother's email" value={student.motherEmail} />
              <InfoRow label="Mother's ID No." value={student.motherIdNumber} />
            </>
          )}
          {(student.fatherName || student.fatherPhone || student.fatherEmail || student.fatherIdNumber) && (
            <>
              <InfoRow label="Father's name"  value={student.fatherName} />
              <InfoRow label="Father's phone" value={student.fatherPhone} />
              <InfoRow label="Father's email" value={student.fatherEmail} />
              <InfoRow label="Father's ID No." value={student.fatherIdNumber} />
            </>
          )}
        </InfoCard>
      </div>
    );
  }

  /* ── Edit mode ── */
  return (
    <form onSubmit={e => {
      e.preventDefault();
      if (classReassigned && streamList.length > 0 && !form.streamId) {
        setStreamError('This class has streams — pick one before saving, or the student will be invisible to that stream\'s teacher in the Markbook and Attendance.');
        return;
      }
      // Same gap, different trigger — reported directly: a student already
      // assigned to a stream was found cleared to "No stream" while still
      // in the SAME class, after an unrelated edit. Nothing in this form
      // ever asks for a deliberate "remove from stream" while keeping the
      // student in a streamed class, so block it the same way.
      if (!classReassigned && student.streamId && !form.streamId && streamList.length > 0) {
        setStreamError('This class has streams — a student already assigned to one can\'t be cleared to "No stream" here.');
        return;
      }
      if (learnerTypes) {
        const problems = learnerErrors(form, rate);
        setLearnerErr(problems);
        if (Object.keys(problems).length) return;
      }
      const pays = learnerTypes && form.learnerType === 'part_time' ? rate.payload() : undefined;
      // Only what this person changed is sent, so it cannot undo someone else's work.
      const { changes, base } = changedFields(opened, form);
      if (pays !== undefined) { changes.partTimeRate = pays; base.partTimeRate = rate.opened; }
      if (!Object.keys(changes).length) { onCancel(); return; }
      onSave({ ...changes, _base: base }, {
        onError: err => { if (err?.code === 'EDIT_CLASH') setClash(err.extra?.error?.fields ?? []); },
      });
    }} className="space-y-4">
      <div className="grid gap-4 md:grid-cols-2">
        {/* Personal */}
        <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
          <h3 className="text-xs font-semibold text-slate-500 uppercase tracking-wider">Personal</h3>
          <div className="grid grid-cols-2 gap-3">
            <FField label="First name">
              <input className={iCls()} value={form.firstName ?? ''} onChange={e => set('firstName', e.target.value)} required />
            </FField>
            <FField label="Last name">
              <input className={iCls()} value={form.lastName ?? ''} onChange={e => set('lastName', e.target.value)} required />
            </FField>
          </div>
          <FField label="Date of birth">
            <input type="date" className={iCls()} value={form.dateOfBirth?.slice(0,10) ?? ''} onChange={e => set('dateOfBirth', e.target.value)} />
          </FField>
          <FField label="Gender">
            <select className={iCls()} value={form.gender ?? ''} onChange={e => set('gender', e.target.value)}>
              <option value="">—</option>
              <option value="male">Male</option>
              <option value="female">Female</option>
              <option value="other">Other</option>
              <option value="prefer_not_to_say">Prefer not to say</option>
            </select>
          </FField>
          <FField label="Nationality">
            <input className={iCls()} value={form.nationality ?? ''} onChange={e => set('nationality', e.target.value)} />
          </FField>
          <FField label="Religion">
            <input className={iCls()} value={form.religion ?? ''} onChange={e => set('religion', e.target.value)} />
          </FField>
        </div>

        {/* Contact */}
        <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
          <h3 className="text-xs font-semibold text-slate-500 uppercase tracking-wider">Contact</h3>
          <FField label="School email" hint="School-issued email — used for student portal login">
            <input type="email" className={iCls()} value={form.schoolEmail ?? ''} onChange={e => set('schoolEmail', e.target.value)} placeholder="firstname.lastname@school.ac.ke" />
          </FField>
          <FField label="Personal email">
            <input type="email" className={iCls()} value={form.email ?? ''} onChange={e => set('email', e.target.value)} />
          </FField>
          <FField label="Phone">
            <input className={iCls()} value={form.phone ?? ''} onChange={e => set('phone', e.target.value)} />
          </FField>
          <FField label="Address">
            <textarea rows={3} className={`${iCls()} resize-none`} value={form.address ?? ''} onChange={e => set('address', e.target.value)} />
          </FField>
        </div>

        {/* Academic */}
        <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
          <h3 className="text-xs font-semibold text-slate-500 uppercase tracking-wider">Academic</h3>
          <FField label="Admission No.">
            <input className={iCls()} value={form.admissionNumber ?? ''} onChange={e => set('admissionNumber', e.target.value)} />
          </FField>
          <FField label="Class" hint="Reassigns this student to a different class — e.g. to correct an admission mistake">
            <select className={iCls()} value={form.classId ?? ''} onChange={e => onClassChange(e.target.value)}>
              <option value="">— Select class —</option>
              {classList.map(c => (
                <option key={c.id ?? c._id} value={c.id ?? c._id}>{c.name}</option>
              ))}
            </select>
          </FField>
          {form.classId && streamList.length > 0 && (
            <FField label="Stream" hint={streamList.length > 1 ? "Required — this class has more than one stream" : undefined}>
              <select className={iCls()} value={form.streamId ?? ''} onChange={e => onStreamChange(e.target.value)}>
                <option value="">No stream</option>
                {streamList.map(s => (
                  <option key={s.id ?? s._id} value={s.id ?? s._id}>{s.name}</option>
                ))}
              </select>
              {streamError && <p className="text-[11px] text-red-600 mt-1">{streamError}</p>}
            </FField>
          )}
          <FField label="House">
            {/* Always a dropdown sourced from school.houses (Behaviour →
               Houses), same as the Admissions form — never a free-text
               fallback. A typed house name could never resolve back to a
               real house later (houseName lookup above matches by id/name
               against the configured list), so accepting arbitrary text
               here just produced silently-orphaned data once houses WERE
               configured. With zero houses configured, the single
               placeholder option makes that reachable and clear instead
               of inviting a value nothing will ever match. */}
            <select className={iCls()} value={form.houseId ?? form.house ?? ''} onChange={e => set('houseId', e.target.value)}>
              <option value="">{houses.length ? 'No house assigned' : 'No houses configured yet'}</option>
              {houses.map(h => (
                <option key={h.id ?? h.name} value={h.id ?? h.name}>
                  {h.name}
                </option>
              ))}
            </select>
          </FField>
          <FField label="Status">
            <select className={iCls()} value={form.status ?? 'active'} onChange={e => set('status', e.target.value)}>
              <option value="active">Active</option>
              <option value="inactive">Inactive</option>
              <option value="suspended">Suspended</option>
              <option value="graduated">Graduated</option>
              <option value="transferred">Transferred</option>
              <option value="withdrawn">Withdrawn</option>
            </select>
          </FField>
          <FField label="Enrollment date">
            <input type="date" className={iCls()} value={form.enrollmentDate?.slice(0,10) ?? ''} onChange={e => set('enrollmentDate', e.target.value)} />
          </FField>
        </div>

        {learnerTypes && (
          <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
            <h3 className="text-xs font-semibold text-slate-500 uppercase tracking-wider">Attendance Type</h3>
            <LearnerFields value={form} onChange={set} rate={rate} errors={learnerErr} />
          </div>
        )}

        {/* Fee Discounts — 2026-09: flat-rate discount policies (Finance →
            Fee Settings) resolve against these two flags the same way the
            sibling discount resolves against enrollmentDate; see
            _resolveAutoDiscounts() in server/routes/finance.js. */}
        <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-3">
          <h3 className="text-xs font-semibold text-slate-500 uppercase tracking-wider">Fee Discounts</h3>
          <p className="text-[11px] text-slate-400 -mt-2">Applied automatically at invoice generation if the school has an active Director's or Referral discount policy — see Finance → Fee Settings.</p>
          <div className="flex flex-wrap gap-4">
            <label className="flex items-center gap-2 text-sm text-slate-700 cursor-pointer">
              <input type="checkbox" checked={!!form.isDirectorFamily} onChange={e => set('isDirectorFamily', e.target.checked)} className="rounded border-slate-300 text-violet-600 focus:ring-violet-500/20" />
              Director's family
            </label>
            <label className="flex items-center gap-2 text-sm text-slate-700 cursor-pointer">
              <input type="checkbox" checked={!!form.isReferralFamily} onChange={e => set('isReferralFamily', e.target.checked)} className="rounded border-slate-300 text-violet-600 focus:ring-violet-500/20" />
              Referred family
            </label>
          </div>
        </div>

        {/* Guardian */}
        <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
          <h3 className="text-xs font-semibold text-slate-500 uppercase tracking-wider">Guardian</h3>
          <FField label="Guardian name">
            <input className={iCls()} value={form.parentName ?? ''} onChange={e => set('parentName', e.target.value)} />
          </FField>
          <FField label="Relationship">
            <input className={iCls()} value={form.parentRelationship ?? ''} onChange={e => set('parentRelationship', e.target.value)} />
          </FField>
          <FField label="Guardian phone">
            <input className={iCls()} value={form.parentPhone ?? ''} onChange={e => set('parentPhone', e.target.value)} />
          </FField>
          <FField label="Guardian email">
            <input type="email" className={iCls()} value={form.parentEmail ?? ''} onChange={e => set('parentEmail', e.target.value)} />
          </FField>
          {/* Mother's/Father's email — previously only ever settable at
              admission time (AddSlideOver.jsx); once a student existed
              here, a bad value (e.g. a CSV import artifact) had no way to
              be corrected at all, and — since this whole form resubmits
              every field on save, not just the ones with a visible input —
              silently blocked saving ANY other Overview change too, since
              the stale bad value still failed the server's validation on
              every submit. */}
          {/* Mother's/Father's name, phone and ID number — captured at
              admission (AddSlideOver.jsx) but, until now, this was the
              only place to correct any of it afterward, and it had no
              fields for them at all: only the two emails were editable
              post-enrollment. Reported directly: fields visible during
              admission "hidden as soon as you save/enroll a student". */}
          <FField label="Mother's name">
            <input className={iCls()} value={form.motherName ?? ''} onChange={e => set('motherName', e.target.value)} />
          </FField>
          <FField label="Mother's phone">
            <input className={iCls()} value={form.motherPhone ?? ''} onChange={e => set('motherPhone', e.target.value)} />
          </FField>
          <FField label="Mother's email">
            <input type="email" className={iCls()} value={form.motherEmail ?? ''} onChange={e => set('motherEmail', e.target.value)} />
          </FField>
          <FField label="Mother's ID / Passport No.">
            <input className={iCls()} value={form.motherIdNumber ?? ''} onChange={e => set('motherIdNumber', e.target.value)} />
          </FField>
          <FField label="Father's name">
            <input className={iCls()} value={form.fatherName ?? ''} onChange={e => set('fatherName', e.target.value)} />
          </FField>
          <FField label="Father's phone">
            <input className={iCls()} value={form.fatherPhone ?? ''} onChange={e => set('fatherPhone', e.target.value)} />
          </FField>
          <FField label="Father's email">
            <input type="email" className={iCls()} value={form.fatherEmail ?? ''} onChange={e => set('fatherEmail', e.target.value)} />
          </FField>
          <FField label="Father's ID / Passport No.">
            <input className={iCls()} value={form.fatherIdNumber ?? ''} onChange={e => set('fatherIdNumber', e.target.value)} />
          </FField>
        </div>
      </div>

      <EditClash rows={clashRows} />

      {/* Actions */}
      <div className="flex items-center gap-3 pt-2">
        <button
          type="submit"
          disabled={saving || clashRows.length > 0}
          className="flex items-center gap-1.5 bg-slate-900 hover:bg-slate-800 disabled:opacity-50 text-white text-sm font-medium px-4 py-2 rounded-lg transition"
        >
          {saving ? <Loader2 size={13} className="animate-spin" /> : <Save size={13} />}
          {saving ? 'Saving…' : 'Save changes'}
        </button>
        <button
          type="button"
          onClick={onCancel}
          disabled={saving}
          className="flex items-center gap-1.5 text-sm font-medium text-slate-600 hover:text-slate-800 border border-slate-200 hover:border-slate-300 px-4 py-2 rounded-lg transition"
        >
          <X size={13} /> Cancel
        </button>
      </div>
    </form>
  );
}

/* ══════════════════════════════════════════════════════════════
   ATTENDANCE TAB
   ══════════════════════════════════════════════════════════════ */
function AttendanceTab({ data, loading }) {
  if (loading) return (
    <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
      {[...Array(4)].map((_, i) => <Skeleton key={i} className="h-24 rounded-xl" />)}
    </div>
  );

  const summary = Array.isArray(data) ? data[0] : data;
  if (!summary) return (
    <div className="bg-white border border-slate-200 rounded-xl p-8 text-center">
      <CalendarCheck size={24} className="mx-auto text-slate-300 mb-2" />
      <p className="text-sm text-slate-500">No attendance data recorded yet.</p>
    </div>
  );

  // Field names below match the server's actual /attendance/summary
  // response (total/present/absent/late/authorised/attendanceRate — see
  // server/routes/attendance.js) — previously read as rate/presentCount/
  // absentCount/lateCount, which don't exist on that response, so this
  // card silently showed "—" for every value regardless of real data.
  const rate = summary?.attendanceRate != null ? Math.round(summary.attendanceRate) : null;
  const rateColor = rate == null ? 'text-slate-400' : rate >= 90 ? 'text-emerald-600' : rate >= 75 ? 'text-amber-600' : 'text-red-600';

  const stats = [
    { label: 'Attendance rate',   value: rate != null ? `${rate}%` : '—', color: rateColor, Icon: CheckCheck },
    { label: 'Days present',      value: summary?.present ?? '—',         color: 'text-emerald-600', Icon: CheckCircle2 },
    { label: 'Days absent',       value: summary?.absent ?? '—',          color: 'text-red-500',    Icon: XCircle },
    { label: 'Days late',         value: summary?.late ?? '—',            color: 'text-amber-600',  Icon: Clock },
  ];

  return (
    <div className="space-y-4">
      {/* Rate ring card */}
      <div className="bg-white border border-slate-200 rounded-xl p-5">
        <div className="flex items-center justify-between mb-1">
          <h3 className="text-sm font-medium text-slate-700">Attendance rate — this academic year</h3>
          <span className={`text-2xl font-bold ${rateColor}`}>{rate != null ? `${rate}%` : '—'}</span>
        </div>
        <div className="w-full h-2 bg-slate-100 rounded-full overflow-hidden">
          <div
            className={`h-2 rounded-full transition-all ${rate >= 90 ? 'bg-emerald-500' : rate >= 75 ? 'bg-amber-400' : 'bg-red-400'}`}
            style={{ width: `${Math.min(rate ?? 0, 100)}%` }}
          />
        </div>
        {rate != null && rate < 90 && (
          <p className="text-xs text-slate-400 mt-2">
            {rate < 75 ? 'Below acceptable threshold — pastoral review recommended.' : 'Below 90% target.'}
          </p>
        )}
      </div>

      {/* Stats grid */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        {stats.map(({ label, value, color, Icon }) => (
          <div key={label} className="bg-white border border-slate-200 rounded-xl p-4">
            <div className="flex items-center justify-between mb-2">
              <Icon size={14} className={color} />
            </div>
            <p className={`text-xl font-bold ${color}`}>{value}</p>
            <p className="text-xs text-slate-500 mt-0.5">{label}</p>
          </div>
        ))}
      </div>
    </div>
  );
}

/* ══════════════════════════════════════════════════════════════
   FINANCE TAB
   ══════════════════════════════════════════════════════════════ */
function FinanceTab({ data, loading, currency }) {
  if (loading) return <Skeleton className="h-48 rounded-xl" />;
  const invoices = Array.isArray(data) ? data : [];

  const fmt = (n) => {
    const num = Number(n ?? 0);
    return `${currency} ${num.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  };

  if (!invoices.length) return (
    <div className="bg-white border border-slate-200 rounded-xl p-8 text-center">
      <Receipt size={24} className="mx-auto text-slate-300 mb-2" />
      <p className="text-sm text-slate-500">No invoices found for this student.</p>
    </div>
  );

  const outstanding = invoices
    .filter(i => ['unpaid', 'overdue', 'partial'].includes(i.status))
    .reduce((s, i) => s + Number(i.balance ?? i.total ?? 0), 0);
  const totalBilled  = invoices.reduce((s, i) => s + Number(i.total ?? 0), 0);
  const totalPaid    = invoices.filter(i => i.status === 'paid').reduce((s, i) => s + Number(i.total ?? 0), 0);

  return (
    <div className="space-y-4">
      {/* Summary strip */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        {[
          { label: 'Total billed',    value: fmt(totalBilled),  color: 'text-slate-800' },
          { label: 'Total paid',      value: fmt(totalPaid),    color: 'text-emerald-600' },
          { label: 'Outstanding',     value: fmt(outstanding),  color: outstanding > 0 ? 'text-red-600' : 'text-slate-500' },
        ].map(({ label, value, color }) => (
          <div key={label} className="bg-white border border-slate-200 rounded-xl p-4">
            <p className={`text-base font-bold ${color}`}>{value}</p>
            <p className="text-xs text-slate-500 mt-0.5">{label}</p>
          </div>
        ))}
      </div>

      {/* Table */}
      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-slate-100 bg-slate-50/50">
              <th className="text-left text-xs font-medium text-slate-500 px-4 py-3">Invoice No.</th>
              <th className="text-left text-xs font-medium text-slate-500 px-4 py-3 hidden sm:table-cell">Description</th>
              <th className="text-right text-xs font-medium text-slate-500 px-4 py-3">Amount</th>
              <th className="text-left text-xs font-medium text-slate-500 px-4 py-3">Status</th>
              <th className="text-left text-xs font-medium text-slate-500 px-4 py-3 hidden md:table-cell">Due</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {invoices.map(inv => (
              <tr key={inv._id ?? inv.id} className="hover:bg-slate-50 transition">
                <td className="px-4 py-3 font-mono text-xs text-slate-600">{inv.invoiceNumber ?? '—'}</td>
                <td className="px-4 py-3 text-slate-500 text-xs hidden sm:table-cell truncate max-w-[160px]">{inv.description ?? '—'}</td>
                <td className="px-4 py-3 text-right font-medium text-slate-800">{fmt(inv.total)}</td>
                <td className="px-4 py-3"><InvChip status={inv.status} /></td>
                <td className="px-4 py-3 text-xs text-slate-400 hidden md:table-cell">
                  {inv.dueDate ? new Date(inv.dueDate).toLocaleDateString('en-GB') : '—'}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/* ══════════════════════════════════════════════════════════════
   BEHAVIOUR TAB — BPS stage + milestones + incident log
   ══════════════════════════════════════════════════════════════ */
const STAGE_COLORS = {
  'Stage 1 — Monitor':          { bg: 'bg-amber-50',  border: 'border-amber-200',  text: 'text-amber-700',  icon: 'text-amber-500'  },
  'Stage 2 — Caution':          { bg: 'bg-orange-50', border: 'border-orange-200', text: 'text-orange-700', icon: 'text-orange-500' },
  'Stage 3 — Intervention':     { bg: 'bg-red-50',    border: 'border-red-200',    text: 'text-red-700',    icon: 'text-red-500'    },
  'Stage 4 — Formal Support':   { bg: 'bg-red-100',   border: 'border-red-300',    text: 'text-red-800',    icon: 'text-red-600'    },
  'Stage 5 — Senior Review':    { bg: 'bg-red-200',   border: 'border-red-400',    text: 'text-red-900',    icon: 'text-red-700'    },
};
const MILESTONE_COLORS = {
  'Bronze Award':        'text-amber-600',
  'Silver Award':        'text-slate-500',
  'Gold Award':          'text-yellow-500',
  "Principal's Award":   'text-violet-600',
  'Platinum Award':      'text-cyan-600',
};

function BehaviourTab({ data, loading, studentId }) {
  if (loading) return <Skeleton className="h-64 rounded-xl" />;
  const logs = Array.isArray(data) ? data : [];

  const stage     = studentStage(logs, studentId);
  const milestone = studentMilestone(logs, studentId);
  const demerits  = demeritTotal(logs, studentId);
  const merits    = meritTotal(logs, studentId);

  // Next stage threshold
  const currentStageIdx = stage ? STAGES.findIndex(s => s.stage === stage.stage) : -1;
  const nextStage       = STAGES[currentStageIdx + 1] ?? null;

  // Next milestone threshold
  const currentMilestoneIdx = milestone ? MILESTONES.findIndex(m => m.name === milestone.name) : -1;
  const nextMilestone       = MILESTONES[currentMilestoneIdx + 1] ?? null;

  const stageStyle = stage ? (STAGE_COLORS[stage.stage] ?? { bg:'bg-slate-50', border:'border-slate-200', text:'text-slate-700', icon:'text-slate-400' }) : null;

  return (
    <div className="space-y-4">
      {/* BPS summary cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">

        {/* Demerit / Stage card */}
        <div className={`rounded-xl border p-4 ${stage ? `${stageStyle.bg} ${stageStyle.border}` : 'bg-white border-slate-200'}`}>
          <div className="flex items-center justify-between mb-3">
            <div className="flex items-center gap-2">
              <ShieldAlert size={15} className={stage ? stageStyle.icon : 'text-slate-300'} />
              <span className="text-xs font-semibold text-slate-600 uppercase tracking-wider">Demerit Stage</span>
            </div>
            <span className={`text-sm font-bold ${stage ? stageStyle.text : 'text-slate-400'}`}>
              {demerits} pts
            </span>
          </div>

          {stage ? (
            <>
              <p className={`font-semibold text-sm ${stageStyle.text}`}>{stage.stage}</p>
              <p className="text-xs text-slate-500 mt-0.5">{stage.action}</p>
              {nextStage && (
                <div className="mt-3">
                  <div className="flex justify-between text-xs text-slate-400 mb-1">
                    <span>Progress to {nextStage.stage.split('—')[0].trim()}</span>
                    <span>{demerits}/{nextStage.pts}</span>
                  </div>
                  <div className="h-1.5 bg-slate-200/60 rounded-full overflow-hidden">
                    <div
                      className="h-1.5 bg-red-400 rounded-full"
                      style={{ width: `${Math.min((demerits / nextStage.pts) * 100, 100)}%` }}
                    />
                  </div>
                </div>
              )}
            </>
          ) : (
            <>
              <p className="font-semibold text-sm text-emerald-600">No active stage</p>
              <p className="text-xs text-slate-400 mt-0.5">
                {STAGES[0].pts - demerits > 0
                  ? `${STAGES[0].pts - demerits} demerit pts before Stage 1`
                  : 'Clean record (90-day window)'}
              </p>
            </>
          )}
        </div>

        {/* Merit / Milestone card */}
        <div className="bg-white border border-slate-200 rounded-xl p-4">
          <div className="flex items-center justify-between mb-3">
            <div className="flex items-center gap-2">
              <Star size={15} className={milestone ? 'text-amber-500' : 'text-slate-300'} />
              <span className="text-xs font-semibold text-slate-600 uppercase tracking-wider">Merit Milestone</span>
            </div>
            <span className="text-sm font-bold text-emerald-600">{merits} pts</span>
          </div>

          {milestone ? (
            <>
              <p className={`font-semibold text-sm ${MILESTONE_COLORS[milestone.name] ?? 'text-slate-700'}`}>
                {milestone.name}
              </p>
              <p className="text-xs text-slate-400 mt-0.5">{milestone.pts} pts achieved</p>
              {nextMilestone && (
                <div className="mt-3">
                  <div className="flex justify-between text-xs text-slate-400 mb-1">
                    <span>Progress to {nextMilestone.name}</span>
                    <span>{merits}/{nextMilestone.pts}</span>
                  </div>
                  <div className="h-1.5 bg-slate-100 rounded-full overflow-hidden">
                    <div
                      className="h-1.5 bg-amber-400 rounded-full"
                      style={{ width: `${Math.min((merits / nextMilestone.pts) * 100, 100)}%` }}
                    />
                  </div>
                </div>
              )}
            </>
          ) : (
            <>
              <p className="font-semibold text-sm text-slate-500">No milestone yet</p>
              <p className="text-xs text-slate-400 mt-0.5">
                {MILESTONES[0].pts - merits > 0
                  ? `${MILESTONES[0].pts - merits} merit pts to Bronze Award`
                  : 'Accumulate merit points'}
              </p>
              {merits > 0 && (
                <div className="mt-3">
                  <div className="h-1.5 bg-slate-100 rounded-full overflow-hidden">
                    <div
                      className="h-1.5 bg-amber-300 rounded-full"
                      style={{ width: `${Math.min((merits / MILESTONES[0].pts) * 100, 100)}%` }}
                    />
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </div>

      {/* Incident log */}
      {logs.length === 0 ? (
        <div className="bg-white border border-slate-200 rounded-xl p-8 text-center">
          <Scale size={24} className="mx-auto text-slate-300 mb-2" />
          <p className="text-sm text-slate-500">No behaviour records found.</p>
        </div>
      ) : (
        <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
          <div className="px-4 py-3 border-b border-slate-100 flex items-center justify-between">
            <h3 className="text-sm font-medium text-slate-700">Incident log</h3>
            <span className="text-xs text-slate-400">{logs.length} record{logs.length !== 1 ? 's' : ''}</span>
          </div>
          <div className="divide-y divide-slate-100 max-h-[480px] overflow-y-auto">
            {logs.map(inc => {
              const isMerit = inc.type === 'merit';
              const pts     = inc.points ?? 0;
              return (
                <div key={inc._id ?? inc.id} className="flex items-start gap-3 px-4 py-3 hover:bg-slate-50 transition">
                  <div className={`mt-0.5 shrink-0 w-7 h-7 rounded-full flex items-center justify-center ${isMerit ? 'bg-emerald-50' : 'bg-red-50'}`}>
                    {isMerit
                      ? <TrendingUp size={12} className="text-emerald-600" />
                      : <TrendingDown size={12} className="text-red-500" />
                    }
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center justify-between gap-2">
                      <p className="text-sm font-medium text-slate-700 truncate">
                        {inc.category ?? inc.description ?? 'Behaviour incident'}
                      </p>
                      <span className={`text-xs font-bold shrink-0 ${isMerit ? 'text-emerald-600' : 'text-red-500'}`}>
                        {pts > 0 ? `+${pts}` : pts} pts
                      </span>
                    </div>
                    {inc.description && inc.category && (
                      <p className="text-xs text-slate-400 mt-0.5 truncate">{inc.description}</p>
                    )}
                    <p className="text-xs text-slate-400 mt-1">
                      {inc.date ? new Date(inc.date).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : ''}
                      {inc.recordedByName ? ` · ${inc.recordedByName}` : ''}
                      {inc.status === 'overturned' ? ' · Overturned' : ''}
                      {inc.status === 'appealing' ? ' · Under appeal' : ''}
                    </p>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

/* ══════════════════════════════════════════════════════════════
   GRADES TAB
   ══════════════════════════════════════════════════════════════ */
/* Class per academic year (v5.278.0) — saved when students are promoted
   and by the past-results import. Hidden until there is any. */
function ClassHistoryCard({ studentId }) {
  const { data } = useQuery({
    queryKey: ['past-results', 'class-history', studentId],
    queryFn:  () => pastResultsApi.classHistory({ studentId }),
    enabled:  !!studentId,
    staleTime: 5 * 60_000,
  });
  const rows = data?.data ?? [];
  if (!rows.length) return null;
  return (
    <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
      <div className="px-4 py-3 border-b border-slate-100 text-sm font-medium text-slate-700">Class history</div>
      <div className="divide-y divide-slate-100">
        {rows.map(r => (
          <div key={r.id || r.academicYearId} className="px-4 py-2.5 flex items-center justify-between text-sm">
            <span className="text-slate-500">{r.yearName || 'Academic year'}</span>
            <span className="font-medium text-slate-800">{r.className}{r.streamName ? ` · ${r.streamName}` : ''}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

function GradesTab({ data, loading }) {
  if (loading) return <Skeleton className="h-48 rounded-xl" />;
  const subjects = Array.isArray(data) ? data : [];

  if (!subjects.length) return (
    <div className="bg-white border border-slate-200 rounded-xl p-8 text-center">
      <GraduationCap size={24} className="mx-auto text-slate-300 mb-2" />
      <p className="text-sm text-slate-500">No grade data available yet.</p>
    </div>
  );

  const avg = subjects.length
    ? Math.round(subjects.reduce((s, r) => s + (r.avgPct ?? 0), 0) / subjects.length)
    : null;

  return (
    <div className="space-y-4">
      {/* Overall average */}
      {avg != null && (
        <div className="bg-white border border-slate-200 rounded-xl p-4 flex items-center gap-4">
          <div className={`text-3xl font-bold ${pctColor(avg)}`}>{avg}%</div>
          <div>
            <p className="text-sm font-medium text-slate-700">Overall average</p>
            <p className="text-xs text-slate-400">{subjects.length} subject{subjects.length !== 1 ? 's' : ''}</p>
          </div>
          <div className="flex-1 ml-4">
            <div className="h-2 bg-slate-100 rounded-full overflow-hidden">
              <div
                className={`h-2 rounded-full ${avg >= 70 ? 'bg-emerald-500' : avg >= 50 ? 'bg-amber-400' : 'bg-red-400'}`}
                style={{ width: `${avg}%` }}
              />
            </div>
          </div>
        </div>
      )}

      {/* Subject table */}
      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-slate-100 bg-slate-50/50">
              <th className="text-left text-xs font-medium text-slate-500 px-4 py-3">Subject</th>
              <th className="text-right text-xs font-medium text-slate-500 px-4 py-3">Average %</th>
              <th className="text-right text-xs font-medium text-slate-500 px-4 py-3">Grade</th>
              <th className="text-right text-xs font-medium text-slate-500 px-4 py-3 hidden sm:table-cell">Exams</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {subjects.map(row => (
              <tr key={row.subjectId ?? row.subject} className="hover:bg-slate-50 transition">
                <td className="px-4 py-3 font-medium text-slate-800">{row.subject ?? row._id}</td>
                <td className="px-4 py-3 text-right">
                  <span className={`font-semibold ${pctColor(row.avgPct)}`}>
                    {/* 1 decimal, not rounded to a whole number — row.grade
                        is banded off this exact value server-side, so
                        rounding alone made two subjects at e.g. 79.6%/80.3%
                        both read "80%" while landing in different grade
                        bands with nothing visible to explain why. */}
                    {row.avgPct != null ? `${row.avgPct.toFixed(1)}%` : '—'}
                  </span>
                </td>
                <td className="px-4 py-3 text-right font-medium text-slate-700">{row.grade ?? '—'}</td>
                <td className="px-4 py-3 text-right text-slate-400 text-xs hidden sm:table-cell">{row.examCount ?? '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/* ══════════════════════════════════════════════════════════════
   MEDICAL TAB
   ══════════════════════════════════════════════════════════════ */
const BLOOD_GROUPS = ['A+','A-','B+','B-','O+','O-','AB+','AB-','Unknown'];

/* ══════════════════════════════════════════════════════════════
   TIMETABLE TAB — this student's own class+stream weekly schedule.
   There is no per-student/elective slot granularity anywhere in the
   timetable schema — this shows whatever that class+stream's lessons
   are, the same thing a form teacher already sees on the class grid,
   just filtered to one student's own week.
   ══════════════════════════════════════════════════════════════ */
const WEEKDAY_ORDER = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
/* A part-timer's own sessions (v5.338.0), above their class timetable. */
function LearnerSessions({ studentId }) {
  const { data } = useQuery({
    queryKey: ['part-time-sessions', 'student', studentId],
    queryFn:  () => sessionsApi.forStudent(studentId),
    staleTime: 60_000,
  });
  const sessions = data?.data ?? [];
  if (!sessions.length) return (
    <p className="text-xs text-slate-400">No part-time sessions yet. They are added under Timetable → Part-time sessions.</p>
  );
  return <PartTimeSessionsList sessions={sessions} heading="Their part-time sessions" />;
}

function TimetableTab({ data, loading, learner }) {
  if (loading) return (
    <div className="space-y-3">
      {[...Array(3)].map((_, i) => <Skeleton key={i} className="h-28 rounded-xl" />)}
    </div>
  );

  const slots = Array.isArray(data?.slots) ? data.slots : [];
  if (!data?.classId) return (
    <div className="bg-white border border-slate-200 rounded-xl p-8 text-center">
      <Calendar size={24} className="mx-auto text-slate-300 mb-2" />
      <p className="text-sm text-slate-500">This student has no class assigned yet — a timetable needs a class.</p>
    </div>
  );
  if (!slots.length) return (
    <div className="bg-white border border-slate-200 rounded-xl p-8 text-center">
      <Calendar size={24} className="mx-auto text-slate-300 mb-2" />
      <p className="text-sm text-slate-500">No timetable slots scheduled yet for {data.className ?? 'this class'}{data.streamName ? ` — ${data.streamName}` : ''}.</p>
    </div>
  );

  const byDay = new Map();
  for (const slot of slots) {
    const day = (slot.day || '').toLowerCase();
    if (!byDay.has(day)) byDay.set(day, []);
    byDay.get(day).push(slot);
  }
  const orderedDays = WEEKDAY_ORDER.filter(d => byDay.has(d));
  const colorOf = subjectColors(slots);

  return (
    <div className="space-y-4">
      <p className="text-xs text-slate-400">{data.className ?? 'Class'}{data.streamName ? ` — ${data.streamName}` : ''}</p>
      {orderedDays.map(day => (
        <div key={day} className="bg-white border border-slate-200 rounded-xl overflow-hidden">
          <div className="px-4 py-2 bg-slate-50 border-b border-slate-100">
            <h3 className="text-xs font-semibold text-slate-600 uppercase tracking-wider capitalize">{day}</h3>
          </div>
          <div className="divide-y divide-slate-50">
            {byDay.get(day)
              .slice()
              .sort((a, b) => (a.startTime || '').localeCompare(b.startTime || ''))
              .map((slot, i) => (
                <div key={slot.id ?? i} className="flex items-center gap-3 px-4 py-2.5">
                  <div className="text-xs text-slate-400 min-w-[90px] flex-shrink-0">
                    {slot.startTime}{slot.endTime ? `–${slot.endTime}` : ''}
                  </div>
                  <div className="flex-1 min-w-0">
                    <p className="text-sm font-medium text-slate-800 truncate">
                      <span className="inline-block rounded-md border px-2 py-0.5" style={colorStyle(colorOf(slot))}>{slot.subject || '—'}</span>
                      {!lessonInHours(learner, slot) && <span className="ml-2 text-[11px] font-normal text-amber-700">Outside their hours</span>}</p>
                    <p className="text-xs text-slate-400 truncate">
                      {lessonTeachers(slot)}{slot.room ? `${lessonTeachers(slot) ? ' · ' : ''}${slot.room}` : ''}
                    </p>
                  </div>
                </div>
              ))}
          </div>
        </div>
      ))}
    </div>
  );
}

const MEDICAL_LABELS = {
  bloodGroup: 'Blood group', allergies: 'Allergies', conditions: 'Conditions', disabilities: 'Disabilities', notes: 'Notes',
  emergencyName: 'Emergency contact name', emergencyPhone: 'Emergency contact phone', emergencyRelation: 'Emergency contact relationship',
  doctorName: 'Doctor name', doctorPhone: 'Doctor phone', vaccinations: 'Vaccinations',
  parentConsentGiven: 'Parent medical consent', parentConsentNotes: 'Consent notes',
  severeAllergy: 'Severe allergy', hasAsthma: 'Asthma', hasEpilepsy: 'Epilepsy', otherCriticalAlert: 'Other critical alert',
};

function MedicalTab({ student, saving, onSave, canEdit }) {
  const [editing, setEditing] = useState(false);
  const med = student.medical ?? {};
  const fromStudent = () => ({
    bloodGroup:        med.bloodGroup        ?? '',
    allergies:         med.allergies         ?? '',
    conditions:        med.conditions        ?? '',
    disabilities:      med.disabilities      ?? '',
    notes:             med.notes             ?? '',
    emergencyName:     med.emergencyName     ?? '',
    emergencyPhone:    med.emergencyPhone    ?? '',
    emergencyRelation: med.emergencyRelation ?? '',
    doctorName:        med.doctorName        ?? '',
    doctorPhone:       med.doctorPhone       ?? '',
    vaccinations:      med.vaccinations      ?? '',
    parentConsentGiven: med.parentConsentGiven ?? false,
    parentConsentNotes: med.parentConsentNotes ?? '',
    severeAllergy:      med.severeAllergy      ?? false,
    hasAsthma:          med.hasAsthma          ?? false,
    hasEpilepsy:        med.hasEpilepsy        ?? false,
    otherCriticalAlert: med.otherCriticalAlert ?? '',
  });
  const [form, setForm]     = useState(fromStudent);
  const [opened, setOpened] = useState(form);
  const [clash, setClash]   = useState([]);
  function startEditing() { const now = fromStudent(); setForm(now); setOpened(now); setClash([]); setEditing(true); }
  const clashRows = clash.map(f => f.replace('medical.', '')).filter(k => k in form).map(k => {
    const theirs = fromStudent()[k];
    const done = () => setClash(c => c.filter(f => f !== `medical.${k}`));
    return {
      id: k, label: MEDICAL_LABELS[k], theirs, mine: form[k],
      onMine:   () => { setOpened(o => ({ ...o, [k]: theirs })); done(); },
      onTheirs: () => { setOpened(o => ({ ...o, [k]: theirs })); set(k, theirs); done(); },
    };
  });
  const hasAnyAlert = med.severeAllergy || med.hasAsthma || med.hasEpilepsy || med.otherCriticalAlert;
  function set(k, v) { setForm(f => ({ ...f, [k]: v })); }

  // Only the emergency contact and alert flags are sent without the profile row (v5.285.0).
  if (student.medicalAccess && !student.medicalAccess.view) {
    return (
      <div className="space-y-4">
        {hasAnyAlert && (
          <div className="flex items-start gap-2.5 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
            <ShieldAlert size={16} className="text-red-500 mt-0.5 shrink-0" />
            <span><span className="font-semibold">Critical alerts: </span>{[med.severeAllergy && 'Severe allergy', med.hasAsthma && 'Asthma', med.hasEpilepsy && 'Epilepsy', med.otherCriticalAlert].filter(Boolean).join(' · ')}</span>
          </div>
        )}
        <InfoCard title="Emergency Contact" icon={<Phone size={14} />}>
          <InfoRow label="Name"         value={med.emergencyName} />
          <InfoRow label="Relationship" value={med.emergencyRelation} />
          <InfoRow label="Phone"        value={med.emergencyPhone} />
        </InfoCard>
        <p className="text-xs text-slate-500">The full medical profile is open only to roles with Medical Centre → Student Medical Profile.</p>
      </div>
    );
  }

  if (!editing) {
    return (
      <div className="space-y-4">
        {hasAnyAlert && (
          <div className="flex items-start gap-2.5 rounded-xl border border-red-200 bg-red-50 px-4 py-3">
            <ShieldAlert size={16} className="text-red-500 mt-0.5 shrink-0" />
            <div className="text-sm text-red-800">
              <span className="font-semibold">Critical alerts: </span>
              {[
                med.severeAllergy && 'Severe allergy',
                med.hasAsthma && 'Asthma',
                med.hasEpilepsy && 'Epilepsy',
                med.otherCriticalAlert,
              ].filter(Boolean).join(' · ')}
            </div>
          </div>
        )}
        <div className="grid gap-4 md:grid-cols-2">
          <InfoCard title="Medical Information" icon={<Heart size={14} />}>
            <InfoRow label="Blood group"   value={med.bloodGroup} />
            <InfoRow label="Allergies"     value={med.allergies} />
            <InfoRow label="Conditions"    value={med.conditions} />
            <InfoRow label="Disabilities"  value={med.disabilities} />
            <InfoRow label="Vaccinations"  value={med.vaccinations} />
            <InfoRow label="Notes"         value={med.notes} />
          </InfoCard>
          <div className="space-y-4">
            <InfoCard title="Emergency Contact" icon={<Phone size={14} />}>
              <InfoRow label="Name"         value={med.emergencyName} />
              <InfoRow label="Relationship" value={med.emergencyRelation} />
              <InfoRow label="Phone"        value={med.emergencyPhone} />
            </InfoCard>
            <InfoCard title="Doctor" icon={<User size={14} />}>
              <InfoRow label="Doctor name"  value={med.doctorName} />
              <InfoRow label="Doctor phone" value={med.doctorPhone} />
            </InfoCard>
            <InfoCard title="Parent Medical Consent" icon={<Shield size={14} />}>
              <InfoRow
                label="Status"
                value={med.parentConsentGiven
                  ? <span className="inline-flex items-center gap-1 text-emerald-600"><CheckCircle2 size={13} /> Given</span>
                  : <span className="inline-flex items-center gap-1 text-slate-400"><XCircle size={13} /> Not recorded</span>}
              />
              {med.parentConsentRecordedAt && (
                <InfoRow label="Recorded" value={new Date(med.parentConsentRecordedAt).toLocaleDateString()} />
              )}
              <InfoRow label="Notes" value={med.parentConsentNotes} />
            </InfoCard>
          </div>
        </div>
        {canEdit && (
          <div className="flex justify-end">
            <button
              onClick={startEditing}
              className="flex items-center gap-1.5 text-sm font-medium text-slate-600 hover:text-slate-900 border border-slate-200 hover:border-slate-300 rounded-lg px-3 py-1.5 transition"
            >
              <Edit2 size={13} /> Edit medical info
            </button>
          </div>
        )}
      </div>
    );
  }

  return (
    <form
      onSubmit={e => {
        e.preventDefault();
        const { changes, base } = changedFields(opened, form);
        if (!Object.keys(changes).length) { setEditing(false); return; }
        onSave({ medical: changes, _base: { medical: base } }, {
          onSuccess: () => setEditing(false),
          onError: err => { if (err?.code === 'EDIT_CLASH') setClash(err.extra?.error?.fields ?? []); },
        });
      }}
      className="space-y-4"
    >
      <div className="bg-white border border-red-200 rounded-xl p-5 space-y-3">
        <h3 className="text-xs font-semibold text-red-600 uppercase tracking-wider flex items-center gap-1.5"><ShieldAlert size={13} /> Critical Alerts</h3>
        <p className="text-[11px] text-slate-400 -mt-2">Visible to teachers with alert access — never the full medical profile.</p>
        <div className="flex flex-wrap gap-4">
          <label className="flex items-center gap-2 text-sm text-slate-700 cursor-pointer">
            <input type="checkbox" checked={form.severeAllergy} onChange={e => set('severeAllergy', e.target.checked)} className="rounded border-slate-300 text-red-600 focus:ring-red-500/20" />
            Severe allergy
          </label>
          <label className="flex items-center gap-2 text-sm text-slate-700 cursor-pointer">
            <input type="checkbox" checked={form.hasAsthma} onChange={e => set('hasAsthma', e.target.checked)} className="rounded border-slate-300 text-red-600 focus:ring-red-500/20" />
            Asthma
          </label>
          <label className="flex items-center gap-2 text-sm text-slate-700 cursor-pointer">
            <input type="checkbox" checked={form.hasEpilepsy} onChange={e => set('hasEpilepsy', e.target.checked)} className="rounded border-slate-300 text-red-600 focus:ring-red-500/20" />
            Epilepsy
          </label>
        </div>
        <FField label="Other critical alert">
          <input className={iCls()} value={form.otherCriticalAlert} onChange={e => set('otherCriticalAlert', e.target.value)} placeholder="e.g. Severe diabetes, cardiac condition…" />
        </FField>
      </div>

      <div className="grid gap-4 md:grid-cols-2">
        {/* Medical info */}
        <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
          <h3 className="text-xs font-semibold text-slate-500 uppercase tracking-wider">Medical Information</h3>
          <FField label="Blood group">
            <select className={iCls()} value={form.bloodGroup} onChange={e => set('bloodGroup', e.target.value)}>
              <option value="">— Select —</option>
              {BLOOD_GROUPS.map(g => <option key={g} value={g}>{g}</option>)}
            </select>
          </FField>
          <FField label="Allergies">
            <textarea
              rows={3}
              className={`${iCls()} resize-none`}
              placeholder="e.g. Penicillin, peanuts, latex…"
              value={form.allergies}
              onChange={e => set('allergies', e.target.value)}
            />
          </FField>
          <FField label="Chronic conditions">
            <textarea
              rows={3}
              className={`${iCls()} resize-none`}
              placeholder="e.g. Asthma, diabetes, epilepsy…"
              value={form.conditions}
              onChange={e => set('conditions', e.target.value)}
            />
          </FField>
          <FField label="Disabilities">
            <textarea
              rows={2}
              className={`${iCls()} resize-none`}
              placeholder="e.g. Visual impairment, mobility support needed…"
              value={form.disabilities}
              onChange={e => set('disabilities', e.target.value)}
            />
          </FField>
          <FField label="Vaccination notes">
            <textarea
              rows={2}
              className={`${iCls()} resize-none`}
              placeholder="e.g. BCG, MMR, Hepatitis B…"
              value={form.vaccinations}
              onChange={e => set('vaccinations', e.target.value)}
            />
          </FField>
          <FField label="Notes">
            <textarea
              rows={3}
              className={`${iCls()} resize-none`}
              placeholder="Any other medical information the clinic should know…"
              value={form.notes}
              onChange={e => set('notes', e.target.value)}
            />
          </FField>
        </div>

        {/* Emergency + Doctor */}
        <div className="space-y-4">
          <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
            <h3 className="text-xs font-semibold text-slate-500 uppercase tracking-wider">Emergency Contact</h3>
            <FField label="Full name">
              <input className={iCls()} value={form.emergencyName} onChange={e => set('emergencyName', e.target.value)} placeholder="Contact name" />
            </FField>
            <FField label="Relationship">
              <input className={iCls()} value={form.emergencyRelation} onChange={e => set('emergencyRelation', e.target.value)} placeholder="e.g. Parent, sibling, uncle" />
            </FField>
            <FField label="Phone number">
              <input className={iCls()} value={form.emergencyPhone} onChange={e => set('emergencyPhone', e.target.value)} placeholder="+254 7xx xxx xxx" />
            </FField>
          </div>
          <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
            <h3 className="text-xs font-semibold text-slate-500 uppercase tracking-wider">Doctor / Clinic</h3>
            <FField label="Doctor name">
              <input className={iCls()} value={form.doctorName} onChange={e => set('doctorName', e.target.value)} placeholder="Dr. …" />
            </FField>
            <FField label="Doctor / clinic phone">
              <input className={iCls()} value={form.doctorPhone} onChange={e => set('doctorPhone', e.target.value)} placeholder="+254 7xx xxx xxx" />
            </FField>
          </div>
          <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
            <h3 className="text-xs font-semibold text-slate-500 uppercase tracking-wider">Parent Medical Consent</h3>
            <label className="flex items-center gap-2 text-sm text-slate-700 cursor-pointer">
              <input
                type="checkbox"
                checked={form.parentConsentGiven}
                onChange={e => set('parentConsentGiven', e.target.checked)}
                className="rounded border-slate-300 text-slate-900 focus:ring-slate-900/10"
              />
              Parent/guardian has given consent for medical treatment
            </label>
            <FField label="Notes" hint="e.g. specific limits or instructions from the parent">
              <textarea
                rows={2}
                className={`${iCls()} resize-none`}
                value={form.parentConsentNotes}
                onChange={e => set('parentConsentNotes', e.target.value)}
              />
            </FField>
            {med.parentConsentRecordedAt && (
              <p className="text-[11px] text-slate-400">
                Last recorded {new Date(med.parentConsentRecordedAt).toLocaleDateString()}
              </p>
            )}
          </div>
        </div>
      </div>

      <EditClash rows={clashRows} />

      <div className="flex items-center gap-3 pt-2">
        <button
          type="submit"
          disabled={saving || clashRows.length > 0}
          className="flex items-center gap-1.5 bg-slate-900 hover:bg-slate-800 disabled:opacity-50 text-white text-sm font-medium px-4 py-2 rounded-lg transition"
        >
          {saving ? <Loader2 size={13} className="animate-spin" /> : <Save size={13} />}
          {saving ? 'Saving…' : 'Save medical info'}
        </button>
        <button
          type="button"
          onClick={() => setEditing(false)}
          disabled={saving}
          className="flex items-center gap-1.5 text-sm font-medium text-slate-600 hover:text-slate-800 border border-slate-200 hover:border-slate-300 px-4 py-2 rounded-lg transition"
        >
          <X size={13} /> Cancel
        </button>
      </div>
    </form>
  );
}

/* ── Shared helpers ──────────────────────────────────────────── */
function InfoCard({ title, icon, children }) {
  return (
    <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-3">
      <div className="flex items-center gap-2 pb-2 border-b border-slate-100">
        <span className="text-slate-400">{icon}</span>
        <h3 className="text-xs font-semibold text-slate-500 uppercase tracking-wider">{title}</h3>
      </div>
      <dl className="space-y-2">{children}</dl>
    </div>
  );
}

function InfoRow({ label, value }) {
  return (
    <div className="flex justify-between gap-3 text-sm">
      <dt className="text-slate-400 shrink-0">{label}</dt>
      <dd className="text-slate-700 text-right truncate">{value ?? <span className="text-slate-300">—</span>}</dd>
    </div>
  );
}

function FField({ label, hint, children }) {
  return (
    <div className="space-y-1.5">
      <label className="block text-xs font-medium text-slate-600">{label}</label>
      {children}
      {hint && <p className="text-[10px] text-slate-400">{hint}</p>}
    </div>
  );
}

function iCls() {
  return 'w-full text-sm px-3 py-2 rounded-lg border border-slate-200 focus:border-slate-400 bg-white focus:outline-none focus:ring-2 focus:ring-slate-900/10 text-slate-800 placeholder-slate-400 transition';
}

function pctColor(pct) {
  if (pct == null) return 'text-slate-400';
  if (pct >= 70)   return 'text-emerald-600';
  if (pct >= 50)   return 'text-amber-600';
  return 'text-red-500';
}

/* `has*Account` only ever means "a login was created at some point" —
   nothing ever unset it, so it kept reading "Active" even after the
   login was disabled (student deactivation now cascades to it; see
   server/routes/students.js's _cascadePortalOnDeactivate). The matching
   `*AccountActive` field GET /students/:id now sends reports whether
   that login can actually sign in right now — `false`/`null` (no
   matching login at all) both mean "not working", so both render the
   same "Inactive" state rather than a misleading green "Active". */
function PortalBadge({ has, active }) {
  const label = !has ? 'Not created' : active === true ? 'Active' : 'Inactive';
  const cls   = !has
    ? 'bg-slate-100 text-slate-500'
    : active === true
      ? 'bg-emerald-50 text-emerald-700'
      : 'bg-amber-50 text-amber-700';
  return <span className={`ml-auto text-[10px] font-semibold px-2 py-0.5 rounded-full ${cls}`}>{label}</span>;
}

/* ══════════════════════════════════════════════════════════════
   PORTAL TAB — Create / manage student & parent portal accounts
   ══════════════════════════════════════════════════════════════ */
function PortalTab({ student, canEdit }) {
  const role  = useAuthStore(s => s.session?.user?.role);
  const can   = useAuthStore(s => s.can.bind(s));

  const [studentAccResult, setStudentAccResult] = useState(null);
  const [parentAccResult,  setParentAccResult]  = useState(null);
  const [motherAccResult,  setMotherAccResult]  = useState(null);
  const [fatherAccResult,  setFatherAccResult]  = useState(null);
  const [deactivating,     setDeactivating]     = useState(false);
  const [working,          setWorking]          = useState('');
  const [error,            setError]            = useState('');

  /* Was: isAdmin = ['superadmin','admin','principal','deputy_principal']
     .includes(role) — an independent, separately-hardcoded copy of the
     EXACT same bug fixed in StudentList.jsx (v5.115.0): a role granted
     real, explicit access via Settings still couldn't act, because this
     component never read the real permission at all. Missed in that
     pass because this file uses raw fetch() calls, not the studentsApi
     client methods that pass was grepped for — a real gap, not assumed
     fixed. canDeactivate/canReactivate mirror the plain coarse RBAC
     those two routes actually check (no special floor, same as
     StudentList.jsx's own Deactivate); canManagePortals mirrors the
     dedicated students__portal_accounts sub + its own floor (same
     PORTAL_ACCOUNTS_FLOOR as students.js — principal/deputy_principal
     keep their pre-existing, unconditional access unchanged). */
  const isFloor        = role === 'admin' || role === 'superadmin';
  const isPortalFloor  = isFloor || role === 'principal' || role === 'deputy_principal';
  const access          = useAccess();
  const canDeactivate   = access.row('students', 'delete', 'delete');
  const canReactivate   = access.row('students', 'edit', 'update');
  const canManagePortals = isPortalFloor || can('students__portal_accounts', 'update');

  async function _call(method, path, setResult, body, workingKey) {
    const key = workingKey || path;
    setWorking(key); setError('');
    try {
      const sid = student.id || student._id;
      const csrf = _csrfToken();
      const res  = await fetch(`/api/students/${sid}${path}`, {
        method,
        headers: { 'Content-Type': 'application/json', ...(csrf ? { 'X-CSRF-Token': csrf } : {}) },
        credentials: 'include',
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      const json = await res.json();
      if (!json.success) throw new Error(json.error?.message || 'Request failed');
      setResult(json.data);
    } catch (err) {
      setError(err.message);
    } finally {
      setWorking('');
    }
  }

  async function handleDeactivateStudent() {
    setDeactivating(true); setError('');
    try {
      const sid = student.id || student._id;
      const csrf = _csrfToken();
      const res  = await fetch(`/api/students/${sid}/deactivate`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', ...(csrf ? { 'X-CSRF-Token': csrf } : {}) },
        credentials: 'include',
        body: JSON.stringify({ reason: 'withdrawn', notes: '' }),
      });
      const json = await res.json();
      if (!json.success) throw new Error(json.error?.message || 'Failed');
      window.location.reload();
    } catch (err) {
      setError(err.message);
    } finally {
      setDeactivating(false);
    }
  }

  // Raised directly: a student deactivated via StudentList.jsx's row action
  // (DELETE /:id, which sets status='inactive') had no way back — this only
  // ever recognized 'withdrawn'/'graduated', the two outcomes THIS page's
  // own Deactivate button produces (PATCH /:id/deactivate). Two different
  // deactivation paths in this app land on different status values; this
  // flag now covers every one of them, since PATCH /:id/reactivate itself
  // already accepts any non-active status (its only guard is `status ===
  // 'active'`) — the gap was purely this client-side visibility check.
  const isWithdrawn = student.status !== 'active';

  return (
    <div className="space-y-5 max-w-2xl">
      {/* ── Student portal account ──────────────────────── */}
      <div className="bg-white border border-slate-200 rounded-xl p-5">
        <div className="flex items-center gap-3 mb-4 pb-3 border-b border-slate-100">
          <div className="w-8 h-8 rounded-lg bg-indigo-50 flex items-center justify-center">
            <User size={14} className="text-indigo-600" />
          </div>
          <div>
            <h3 className="text-sm font-semibold text-slate-800">Student Portal Account</h3>
            <p className="text-[11px] text-slate-400">Login: admission number · Student tier required</p>
          </div>
          <PortalBadge has={student.hasPortalAccount} active={student.portalAccountActive} />
        </div>

        {studentAccResult && (
          <div className="mb-4 p-3.5 bg-emerald-50 border border-emerald-200 rounded-xl">
            <p className="text-xs font-semibold text-emerald-800 mb-2">Account {studentAccResult.action} — share these credentials with the student:</p>
            <div className="grid grid-cols-2 gap-2 text-sm">
              <div className="bg-white rounded-lg px-3 py-2">
                <p className="text-[10px] text-slate-400 mb-0.5">Admission number (username)</p>
                <p className="font-mono font-semibold text-slate-800">{studentAccResult.username}</p>
              </div>
              <div className="bg-white rounded-lg px-3 py-2">
                <p className="text-[10px] text-slate-400 mb-0.5">Temporary password</p>
                <p className="font-mono font-semibold text-slate-800">{studentAccResult.tempPassword}</p>
              </div>
            </div>
            <p className="text-[10px] text-amber-700 mt-2">Student must change this password on first login.</p>
          </div>
        )}

        {canManagePortals && !isWithdrawn && (
          <button
            onClick={() => _call('POST', '/portal-account', setStudentAccResult)}
            disabled={!!working}
            className="flex items-center gap-2 px-4 py-2.5 bg-indigo-600 text-white text-sm font-semibold rounded-lg hover:bg-indigo-700 disabled:opacity-50 transition-colors"
          >
            {working === '/portal-account' ? <Loader2 size={13} className="animate-spin" /> : <KeyRound size={13} />}
            {student.hasPortalAccount ? 'Reset Student Password' : 'Create Student Account'}
          </button>
        )}
        {isWithdrawn && (
          <p className="text-xs text-slate-400">Cannot create account for a withdrawn or graduated student.</p>
        )}
      </div>

      {/* ── Parent portal account(s) ─────────────────────────
          A record with the Mother/Father split (motherEmail and/or
          fatherEmail on file) gets one card PER parent — each its own
          independent login, so neither parent has to share a password
          with the other. A legacy record (only the old combined
          parentEmail/parentName, never split) keeps the single
          shared-account card it always had. ──────────────────── */}
      {(student.motherEmail || student.fatherEmail) ? (
        <>
          {(student.motherName || student.motherEmail) && (
            <div className="bg-white border border-slate-200 rounded-xl p-5">
              <div className="flex items-center gap-3 mb-4 pb-3 border-b border-slate-100">
                <div className="w-8 h-8 rounded-lg bg-violet-50 flex items-center justify-center">
                  <Users size={14} className="text-violet-600" />
                </div>
                <div>
                  <h3 className="text-sm font-semibold text-slate-800">Mother's Portal Account</h3>
                  <p className="text-[11px] text-slate-400">
                    {student.motherEmail ? `Login: ${student.motherEmail}` : 'No email on record — add it in Overview first'}
                    {' · Family tier required'}
                  </p>
                </div>
                <PortalBadge has={student.hasMotherAccount} active={student.motherAccountActive} />
              </div>

              {motherAccResult && (
                <div className="mb-4 p-3.5 bg-violet-50 border border-violet-200 rounded-xl">
                  <p className="text-xs font-semibold text-violet-800 mb-1">
                    Account {motherAccResult.action} — credentials sent to <span className="font-mono">{motherAccResult.email}</span>
                  </p>
                  <p className="text-[10px] text-slate-500">She'll receive a welcome email with her login details. If she already has an account for another child here, this just adds this child to it.</p>
                </div>
              )}

              {canManagePortals && student.motherEmail && !isWithdrawn && (
                <button
                  onClick={() => _call('POST', '/parent-account', setMotherAccResult, { guardian: 'mother' }, '/parent-account:mother')}
                  disabled={!!working}
                  className="flex items-center gap-2 px-4 py-2.5 bg-violet-600 text-white text-sm font-semibold rounded-lg hover:bg-violet-700 disabled:opacity-50 transition-colors"
                >
                  {working === '/parent-account:mother' ? <Loader2 size={13} className="animate-spin" /> : <Mail size={13} />}
                  {student.hasMotherAccount ? 'Resend Mother\'s Credentials' : "Create Mother's Account"}
                </button>
              )}
            </div>
          )}

          {(student.fatherName || student.fatherEmail) && (
            <div className="bg-white border border-slate-200 rounded-xl p-5">
              <div className="flex items-center gap-3 mb-4 pb-3 border-b border-slate-100">
                <div className="w-8 h-8 rounded-lg bg-violet-50 flex items-center justify-center">
                  <Users size={14} className="text-violet-600" />
                </div>
                <div>
                  <h3 className="text-sm font-semibold text-slate-800">Father's Portal Account</h3>
                  <p className="text-[11px] text-slate-400">
                    {student.fatherEmail ? `Login: ${student.fatherEmail}` : 'No email on record — add it in Overview first'}
                    {' · Family tier required'}
                  </p>
                </div>
                <PortalBadge has={student.hasFatherAccount} active={student.fatherAccountActive} />
              </div>

              {fatherAccResult && (
                <div className="mb-4 p-3.5 bg-violet-50 border border-violet-200 rounded-xl">
                  <p className="text-xs font-semibold text-violet-800 mb-1">
                    Account {fatherAccResult.action} — credentials sent to <span className="font-mono">{fatherAccResult.email}</span>
                  </p>
                  <p className="text-[10px] text-slate-500">He'll receive a welcome email with his login details. If he already has an account for another child here, this just adds this child to it.</p>
                </div>
              )}

              {canManagePortals && student.fatherEmail && !isWithdrawn && (
                <button
                  onClick={() => _call('POST', '/parent-account', setFatherAccResult, { guardian: 'father' }, '/parent-account:father')}
                  disabled={!!working}
                  className="flex items-center gap-2 px-4 py-2.5 bg-violet-600 text-white text-sm font-semibold rounded-lg hover:bg-violet-700 disabled:opacity-50 transition-colors"
                >
                  {working === '/parent-account:father' ? <Loader2 size={13} className="animate-spin" /> : <Mail size={13} />}
                  {student.hasFatherAccount ? 'Resend Father\'s Credentials' : "Create Father's Account"}
                </button>
              )}
            </div>
          )}
        </>
      ) : (
        <div className="bg-white border border-slate-200 rounded-xl p-5">
          <div className="flex items-center gap-3 mb-4 pb-3 border-b border-slate-100">
            <div className="w-8 h-8 rounded-lg bg-violet-50 flex items-center justify-center">
              <Users size={14} className="text-violet-600" />
            </div>
            <div>
              <h3 className="text-sm font-semibold text-slate-800">Parent Portal Account</h3>
              <p className="text-[11px] text-slate-400">
                {student.parentEmail ? `Login: ${student.parentEmail}` : 'No parent email on record — add it in Overview first'}
                {' · Family tier required'}
              </p>
            </div>
            <PortalBadge has={student.hasParentAccount} active={student.parentAccountActive} />
          </div>

          {parentAccResult && (
            <div className="mb-4 p-3.5 bg-violet-50 border border-violet-200 rounded-xl">
              <p className="text-xs font-semibold text-violet-800 mb-1">
                Account {parentAccResult.action} — credentials sent to <span className="font-mono">{parentAccResult.email}</span>
              </p>
              <p className="text-[10px] text-slate-500">Parent will receive a welcome email with their login details.</p>
            </div>
          )}

          {canManagePortals && student.parentEmail && !isWithdrawn && (
            <button
              onClick={() => _call('POST', '/parent-account', setParentAccResult)}
              disabled={!!working}
              className="flex items-center gap-2 px-4 py-2.5 bg-violet-600 text-white text-sm font-semibold rounded-lg hover:bg-violet-700 disabled:opacity-50 transition-colors"
            >
              {working === '/parent-account' ? <Loader2 size={13} className="animate-spin" /> : <Mail size={13} />}
              {student.hasParentAccount ? 'Resend Parent Credentials' : 'Create Parent Account'}
            </button>
          )}
        </div>
      )}

      {/* ── Deactivate student ───────────────────────────── */}
      {canDeactivate && !isWithdrawn && (
        <div className="bg-white border border-red-100 rounded-xl p-5">
          <div className="flex items-center gap-3 mb-3 pb-3 border-b border-red-50">
            <div className="w-8 h-8 rounded-lg bg-red-50 flex items-center justify-center">
              <UserX size={14} className="text-red-500" />
            </div>
            <div>
              <h3 className="text-sm font-semibold text-slate-800">Deactivate Student</h3>
              <p className="text-[11px] text-slate-400">Mark as withdrawn. Records are preserved. Excluded from next billing snapshot.</p>
            </div>
          </div>
          {error && <p className="text-xs text-red-600 mb-3">{error}</p>}
          <button
            onClick={handleDeactivateStudent}
            disabled={deactivating}
            className="flex items-center gap-2 px-4 py-2.5 border border-red-200 text-red-600 text-sm font-semibold rounded-lg hover:bg-red-50 disabled:opacity-50 transition-colors"
          >
            {deactivating ? <Loader2 size={13} className="animate-spin" /> : <UserX size={13} />}
            Deactivate Student
          </button>
        </div>
      )}

      {isWithdrawn && canReactivate && (
        <div className="bg-white border border-slate-200 rounded-xl p-5">
          <div className="flex items-center gap-3">
            <div className="w-8 h-8 rounded-lg bg-amber-50 flex items-center justify-center">
              <UserCheck size={14} className="text-amber-600" />
            </div>
            <div className="flex-1">
              <h3 className="text-sm font-semibold text-slate-800">Student is {student.status}</h3>
              <p className="text-[11px] text-slate-400">Reactivate to restore portal access and re-include in billing.</p>
            </div>
            <button
              onClick={async () => {
                setError('');
                try {
                  const sid = student.id || student._id;
                  const csrf = _csrfToken();
                  const res  = await fetch(`/api/students/${sid}/reactivate`, {
                    method: 'PATCH',
                    credentials: 'include',
                    ...(csrf ? { headers: { 'X-CSRF-Token': csrf } } : {}),
                  });
                  const json = await res.json();
                  if (!json.success) { setError(json.error?.message || 'Failed to reactivate'); return; }
                  window.location.reload();
                } catch (err) {
                  setError(err.message || 'Failed to reactivate');
                }
              }}
              className="flex items-center gap-2 px-4 py-2.5 bg-amber-500 text-white text-sm font-semibold rounded-lg hover:bg-amber-600 transition-colors"
            >
              <UserCheck size={13} /> Reactivate
            </button>
          </div>
        </div>
      )}

      {error && !deactivating && (
        <div className="flex items-center gap-2 text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2.5">
          <AlertTriangle size={14} /> {error}
        </div>
      )}
    </div>
  );
}
