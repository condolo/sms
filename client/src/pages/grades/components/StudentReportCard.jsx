/* ============================================================
   StudentReportCard — multi-page report card
   On-screen: three editable/interactive sections (Marks / Comments /
              Behaviour), rendered directly in React — unchanged by RC3.
   Print:     fetches server-rendered HTML (the shared IR + HTML
              adapter in report-cards.js — Consolidation Plan Phase 4)
              and opens it in a new window for the browser to print.
              A published snapshot fetches its persisted render; a
              draft sends exactly what's already on screen.

   Props:
     student          — generate output: { studentId, subjects, totalScore, averageScore,
                          gpa, subjectCount, rankings, classTeacherId, classTeacherName }
     studentInfo      — { firstName, lastName, admissionNumber }
     classId          — the class's real id, for the preview's own
                          subject-teacher-name lookup (teaching_assignments)
     className        — class name string
     subjectMap       — { [subjectId]: { name } }
     customTypes      — [{ key, label, instances, weight }]
     gradeScale       — { bands: [{ min, grade, points, label }] }
     instanceMarks    — { [subjectId]: { [`${typeKey}_${instance}`]: rawScore } }
     draftComment     — { classTeacherName, classTeacherRemark, sportsAndTalent,
                          principalName, principalRemark, closingDate, nextTermBegin,
                          subjectComments: { [subjectId]: string } }
     onSaveComment    — async (data) => void
     termNum          — number
     school           — { name, tagline, logoUrl }
     academicYear     — string
     studentDeviations — { subjects: { [subjectId]: number|null }, mean: number|null } | null
     behaviourSummary — { merits, demerits, points, total } | null
   ============================================================ */
import { Fragment, useState, useCallback, useEffect, useRef, forwardRef, useImperativeHandle } from 'react';
import { mergeRemarks, remarksDirty } from './remarkForm';
import RemarkBox from './RemarkBox';
import LeadershipComments from './LeadershipComments';
import { Printer, Download, Save, Check, BarChart2, MessageSquare, Award, CheckCircle, Loader2, CalendarCheck, Share2 } from 'lucide-react';
import SharePreviewModal, { minimiseName } from '@/components/share/SharePreviewModal.jsx';
import { DEFAULT_CUSTOM_TYPES, _gradeFromScale } from '../constants.js';
import { reportCards as reportCardsApi } from '@/api/client.js';
import useAuthStore from '@/store/auth.js';

/* ── Helpers ─────────────────────────────────────────────── */
/* coveredKeys (v5.271.0): 'TYPE|instance' a cycle report covers — a
   Mid-Term preview shows CA 1/HW 1/MT, not CA 2/HW 2/ET. null = all. */
function buildColumns(types, coveredKeys = null) {
  const covered = coveredKeys ? new Set(coveredKeys) : null;
  const cols = [];
  for (const t of types) {
    const n = t.instances ?? 1;
    for (let i = 1; i <= n; i++) {
      if (covered && !covered.has(`${t.key}|${i}`)) continue;
      cols.push({ typeKey: t.key, instance: i, label: n > 1 ? `${t.label || t.key} ${i}` : (t.label || t.key) });
    }
  }
  return cols;
}


function fmtDev(dev) {
  if (dev == null) return '—';
  const n = parseFloat(dev.toFixed(1));
  return n >= 0 ? `+${n}` : String(n);
}

// Matches CommentSchema.subjectComments' cap in report-cards.js — keep in sync.
const SUBJECT_COMMENT_MAX = 1000;

/* ── Editable field ──────────────────────────────────────── */
/* One subject's comment. Grows with its text; saves on blur, only when changed.
   Reported directly: a teacher's subject comments were typed and never seen
   again, with marks for the exact same class/subject saving fine and every
   permission/curriculum check for it passing — the write path itself works.
   This field gave NO feedback either way on save: no "saved" confirmation
   (unlike the class/principal remark save button elsewhere on this card),
   and its only error display lived on the parent, scoped to whichever
   section tab happened to be open, generic across every subject field at
   once — easy to never see at all while moving quickly through many
   students. A failed save now shows inline, on the exact field it
   happened to, and a successful one confirms too, so neither can go
   unnoticed again. */
const bulkRemarksOf = (d) => ({
  classTeacherName:   d?.classTeacherName   ?? '',
  classTeacherRemark: d?.classTeacherRemark ?? '',
  sportsAndTalent:    d?.sportsAndTalent    ?? '',
  principalName:      d?.principalName      ?? '',
  principalRemark:    d?.principalRemark    ?? '',
  closingDate:        d?.closingDate        ?? '',
  nextTermBegin:      d?.nextTermBegin      ?? '',
  observationRatings: d?.observationRatings ?? {},
});

function SubjectCommentField({ label, value, onSave, readOnly = false }) {
  const [text, setText] = useState(value);
  const [status, setStatus] = useState(null); // null | 'saving' | 'saved' | 'error'
  const ref = useRef(null);
  // Reported directly, traced to a real data-loss mechanism (2026-10-18,
  // multiple teachers over several days — "all my comments disappeared"
  // after entering many in a row): saving ANY student's subject comment
  // invalidates the whole class's draftComments query, handing every
  // mounted field a `value` prop that changed reference even when ITS
  // OWN text hadn't. This used to resync unconditionally, so typing
  // quickly across a roster (tab from field to field, each blur
  // triggering a save-then-refetch) silently wiped whatever was being
  // typed in the NEXT field before it was ever blurred/saved. Guard: a
  // local edit in progress (dirty) always wins over an incoming prop
  // update, until it's actually been saved.
  const dirtyRef = useRef(false);
  useEffect(() => {
    if (dirtyRef.current) return;
    setText(value);
  }, [value]);
  useEffect(() => {
    if (!ref.current) return;
    ref.current.style.height = 'auto';
    ref.current.style.height = `${ref.current.scrollHeight}px`;
  }, [text]);

  function handleChange(e) {
    dirtyRef.current = true;
    setText(e.target.value);
  }

  async function handleBlur() {
    if (text === value) { dirtyRef.current = false; return; }
    setStatus('saving');
    try {
      await onSave(text);
      dirtyRef.current = false;
      setStatus('saved');
      setTimeout(() => setStatus(s => (s === 'saved' ? null : s)), 2500);
    } catch {
      setStatus('error');
    }
  }

  // Subject teachers write their comments in the Markbook; here they are
  // shown read-only, except to management / school-wide mark editors.
  if (readOnly) {
    return (
      <div className="flex gap-3 items-start rounded-lg border border-slate-100 bg-slate-50/60 px-3 py-2">
        <span className="text-xs font-semibold text-slate-700 min-w-[120px] shrink-0 pt-1">{label}</span>
        <p className={`flex-1 min-w-0 text-xs pt-1 whitespace-pre-wrap ${value ? 'text-slate-700' : 'text-slate-400 italic'}`}>
          {value || 'No comment entered'}
        </p>
      </div>
    );
  }

  return (
    <div className="flex gap-3 items-start rounded-lg border border-slate-100 bg-slate-50/60 px-3 py-2">
      <span className="text-xs font-semibold text-slate-700 min-w-[120px] shrink-0 pt-1">{label}</span>
      <div className="flex-1 min-w-0">
        <textarea
          ref={ref}
          rows={1}
          maxLength={SUBJECT_COMMENT_MAX}
          value={text}
          onChange={handleChange}
          onBlur={handleBlur}
          placeholder="No comment entered"
          className={`w-full text-xs text-slate-700 bg-white border rounded-md px-2.5 py-1.5 resize-none overflow-hidden focus:outline-none focus:ring-1 focus:ring-indigo-400 ${status === 'error' ? 'border-red-300' : 'border-slate-200'}`}
        />
        <div className="flex items-center justify-between mt-1">
          <p className="text-[10px]">
            {status === 'saving' && <span className="text-slate-400">Saving…</span>}
            {status === 'saved' && <span className="text-emerald-600">Saved</span>}
            {status === 'error' && <span className="text-red-600">Could not save this comment — please try again.</span>}
          </p>
          {/* Reported directly: "my 85-word comment won't fit, only 73
              words accepted" — nothing told the teacher a limit existed
              until typing simply stopped doing anything. Warns well
              before the cap, not just at it. */}
          {text.length > SUBJECT_COMMENT_MAX - 100 && (
            <p className={`text-[10px] shrink-0 ${text.length >= SUBJECT_COMMENT_MAX ? 'text-red-600 font-semibold' : 'text-amber-600'}`}>
              {text.length}/{SUBJECT_COMMENT_MAX}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}

// Platform audit (2026-10-18): these fields had no client-side maxLength
// at all — caps now match the server's DraftCommentBodySchema in
// report-cards.js (keep in sync): 200 for a name, 100 for the closing/next-
// term date strings (plain text inputs, not pickers). Remarks: RemarkBox.
function Field({ label, value, onChange, readOnly = false, placeholder = '', maxLength }) {
  return (
    <div className="flex flex-col gap-1">
      <label className="text-[10px] font-semibold text-slate-500 uppercase tracking-wider">{label}</label>
      {readOnly ? (
        <p className="text-xs text-slate-700 border border-slate-100 bg-slate-50 rounded-md px-2.5 py-1.5 min-h-[30px]">
          {value || <span className="text-slate-300 italic">{placeholder || 'Not set'}</span>}
        </p>
      ) : (
        <input type="text" value={value} onChange={e => onChange(e.target.value)} maxLength={maxLength}
          className="w-full text-xs text-slate-700 border border-slate-200 rounded-md px-2.5 py-1.5 focus:outline-none focus:ring-1 focus:ring-indigo-400" />
      )}
    </div>
  );
}

/* ── Class-teacher observation ratings (2026-09) ─────────────
   School-defined categories (Settings → Report Cards → General),
   each rated on a fixed Excellent/Good/Improve scale — the fixed
   scale keeps the print grid's 3 columns meaningful across schools
   even though the category list itself is fully configurable. ── */
const RATING_VALUES = [
  { value: 'excellent', label: 'Excellent' },
  { value: 'good',      label: 'Good' },
  { value: 'improve',   label: 'Improve' },
];

function ObservationRatingsGrid({ categories, ratings, onChange }) {
  function setRating(category, value) {
    onChange({ ...ratings, [category]: value });
  }
  return (
    <div className="border-t border-slate-100 pt-3">
      <p className="text-[10px] font-semibold text-slate-500 uppercase tracking-wider mb-2">Class Teacher Observations</p>
      <div className="space-y-1.5">
        {categories.map(category => (
          <div key={category} className="flex items-center gap-3 rounded-lg border border-slate-100 bg-slate-50/60 px-3 py-2">
            <span className="text-xs font-medium text-slate-700 min-w-[130px]">{category}</span>
            <div className="flex gap-4">
              {RATING_VALUES.map(({ value, label }) => (
                <label key={value} className="flex items-center gap-1.5 text-xs text-slate-600 cursor-pointer">
                  <input
                    type="radio"
                    name={`obs-${category}`}
                    checked={ratings[category] === value}
                    onChange={() => setRating(category, value)}
                    className="accent-indigo-600"
                  />
                  {label}
                </label>
              ))}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

/* ── Section tab button ──────────────────────────────────── */
function SectionTab({ active, onClick, icon: Icon, label }) {
  return (
    <button onClick={onClick}
      className={`flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg transition ${
        active
          ? 'bg-slate-800 text-white'
          : 'text-slate-500 hover:text-slate-700 hover:bg-slate-100'
      }`}>
      <Icon size={12} />{label}
    </button>
  );
}

const StudentReportCard = forwardRef(function StudentReportCard({
  student, studentInfo, classId, className, subjectMap,
  customTypes, gradeScale, instanceMarks,
  draftComment, onSaveComment, onSaveSubjectComment, onSaveLeadershipComment, termNum, school, academicYear,
  studentDeviations, behaviourSummary, snapshot,
  observationConfig, showRanking,
  attendanceSummary, showAttendance,
  reportLabel, coveredKeys = null, canEditSubjectComments = true,
}, ref) {
  /* Individual-student sharing is admin-only (the server refuses teaching
     staff). Hiding the button on staff surfaces avoids a guaranteed 403. */
  const canShareReport = ['admin', 'superadmin'].includes(useAuthStore(s => s.session?.user?.role ?? ''));
  const types      = customTypes ?? DEFAULT_CUSTOM_TYPES;
  // No local fallback — the server always returns the exact bands it used
  // to grade this student's subjects (report-cards.js's _normalizeGradeScaleBands).
  // An empty array here means "fail visibly" (─ / no grade shown), never
  // "silently compute against a different scale than the subject grades did."
  const bands      = [...(gradeScale?.bands ?? [])].sort((a, b) => b.min - a.min);
  const columns    = buildColumns(types, coveredKeys);
  const meanGrade  = _gradeFromScale(student.averageScore, bands);

  const name  = studentInfo ? `${studentInfo.firstName} ${studentInfo.lastName}` : student.studentId;
  const admNo = studentInfo?.admissionNumber ?? '';

  const subjectEntries = Object.entries(student.subjects ?? {})
    .map(([subId, data]) => ({ subId, data, name: subjectMap?.[subId]?.name ?? subId }))
    .sort((a, b) => a.name.localeCompare(b.name));

  // Reported directly: "Rank 1/undefined" on screen, and still showing
  // after the school turned Ranking off in Report Card settings. Two
  // separate bugs — the field read here was .total, but ranking.js's
  // mergeRankings always writes .outOf, so this was never populated; and
  // nothing here checked the config the PDF already respects (rankings
  // are still computed/attached by /generate whenever Class Ranking is
  // on even if "Show Rank on Report Card" is off, since other, non-report
  // uses of ranking still need the data) — so a school using that exact
  // combination still saw it here.
  const classRank = (showRanking && student.rankings?.class)
    ? `${student.rankings.class.rank}/${student.rankings.class.outOf}`
    : null;

  const meanDev = studentDeviations?.mean ?? null;

  // Auto-resolved class teacher from generate endpoint
  const autoClassTeacherName = student.classTeacherName ?? null;

  const [section, setSection] = useState('marks');
  /* Report sharing (Phase 1) — a published report can be shared as an
     expiring, revocable link to a minimised snapshot. The PDF itself is
     deliberately NOT shareable through the link (QA D2): the file stays a
     direct download for the account that owns it. */
  const [shareOpen, setShareOpen] = useState(false);

  const [comment, setComment] = useState(() => ({
    ...bulkRemarksOf(draftComment),
    subjectComments: draftComment?.subjectComments ?? {},
  }));
  // The remarks this card was last loaded with or saved (remarkForm.js).
  const baseRef = useRef(null);
  if (baseRef.current === null) baseRef.current = bulkRemarksOf(draftComment);

  // Reported directly, traced to a real and serious data-loss mechanism
  // (2026-10-18, multiple teachers over several days — "all my comments
  // disappeared" after entering many in a row): saveSubjectComment's own
  // success handler invalidates the WHOLE CLASS's draftComments query
  // (ReportCardsTab.jsx), not just this student's — correct, since other
  // students' own data could also have changed — but that rebuilds
  // `commentsMap` for every student, handing every mounted card a brand
  // new `draftComment` object reference even when ITS OWN data hasn't
  // changed. This effect used to resync unconditionally on any such
  // reference change, so saving ONE student's subject comment silently
  // wiped whatever a teacher was mid-typing (not yet blurred/saved) in
  // every OTHER field, for every OTHER student, the instant that refetch
  // landed — exactly what rapid-fire entry across a class roster would
  // trigger over and over. Guarded the same way flushIfDirty's own
  // comparison already does: never resync over an unsaved local edit.
  // v5.280.0: compared with what was last loaded (baseRef), field by field —
  // see remarkForm.js.
  const computeBulkDirty = () => {
    const { subjectComments: _sc, ...bulk } = comment;
    return { bulk, isDirty: remarksDirty(bulk, baseRef.current) };
  };

  useEffect(() => {
    if (!draftComment) return;
    const base = baseRef.current;
    const incoming = bulkRemarksOf(draftComment);
    baseRef.current = incoming;
    setComment(c => ({ ...mergeRemarks(c, base, incoming), subjectComments: draftComment.subjectComments ?? {} }));
  }, [draftComment]);

  const [saving, setSaving] = useState(false);
  const [saved,  setSaved]  = useState(false);
  // Reported directly: saving the class teacher remark showed no success
  // message and the button never changed — handleSave had no catch block
  // at all, so a rejected save (e.g. 403 "Only this stream's form teacher
  // can write the class teacher remark") threw silently: setSaved(true)
  // never ran (correct), but nothing told the caller WHY either. Same
  // pattern saveSubjectComment below already uses correctly.
  const [commentError, setCommentError] = useState(null);
  const set = (key) => (val) => setComment(c => ({ ...c, [key]: val }));

  // Subject comments are never sent in this bulk save. Each one is saved on its
  // own (saveSubjectComment) so the server checks it against the caller's subject.
  const handleSave = useCallback(async () => {
    if (!onSaveComment) return;
    setSaving(true);
    setCommentError(null);
    try {
      const { subjectComments: _subjectComments, ...rest } = comment;
      await onSaveComment(rest);
      baseRef.current = rest;
      setSaved(true);
      setTimeout(() => setSaved(false), 2500);
    } catch (err) {
      setCommentError(err?.message ?? 'Could not save — please try again.');
    } finally {
      setSaving(false);
    }
  }, [comment, onSaveComment]);

  // computeBulkDirty is defined above (same function now reused by the
  // draftComment-resync effect) — the parent calls flushIfDirty via ref
  // before changing Class/Stream/Term/Year context; subject comments
  // already save on blur so they're excluded here, same as handleSave.
  useImperativeHandle(ref, () => ({
    isDirty: () => computeBulkDirty().isDirty,
    flushIfDirty: async () => {
      const { bulk, isDirty } = computeBulkDirty();
      if (!isDirty || !onSaveComment) return true;
      try {
        await onSaveComment(bulk);
        baseRef.current = bulk;
        setSaved(true);
        setTimeout(() => setSaved(false), 2500);
        return true;
      } catch (err) {
        setCommentError(err?.message ?? 'Could not save — please try again.');
        return false;
      }
    },
  }), [comment, draftComment, onSaveComment]);

  // Rethrows on failure — SubjectCommentField catches it to show its OWN
  // inline saved/error state, right on the field that failed, instead of
  // one shared banner easy to miss while moving through many fields.
  const saveSubjectComment = useCallback(async (subjectId, text) => {
    if (!onSaveSubjectComment) return;
    await onSaveSubjectComment(subjectId, text);
    setComment(c => ({ ...c, subjectComments: { ...c.subjectComments, [subjectId]: text } }));
  }, [onSaveSubjectComment]);

  /* ── Print (RC3) — renders through the shared server-side IR +
     HTML adapter instead of hand-building its own document (see
     docs/audits/REPORT_CARD_ARCHITECTURE_CONSOLIDATION_PLAN.md
     Phase 4). A published snapshot (snapshot?.id present) fetches the
     already-persisted, versioned render; otherwise this sends exactly
     the data already on screen — the same trust level printCard()
     already had when it built this document entirely client-side. ── */
  const [printing, setPrinting] = useState(false);

  async function printCard() {
    // Printing stays on the HTML adapter (the accepted school standard:
    // cover + academic page + comments/sign-off, rendered by the
    // browser's own print-to-PDF). The class-wide bulk action on the
    // Report Cards tab renders every student through this SAME route,
    // so "Print Class" and "Print this student" are byte-for-byte the
    // same document - a published snapshot uses its frozen render,
    // a draft uses the live preview.
    setPrinting(true);
    try {
      const { data } = snapshot?.id
        ? await reportCardsApi.html(snapshot.id)
        : await reportCardsApi.previewHtml({
            student, studentInfo, classId, className, termNum, academicYear, school,
            draftComment: { ...comment, leadershipComments: draftComment?.leadershipComments ?? {} },
            studentDeviations, behaviourSummary,
            config: { gradeScale, customTypes: types, reportLabel },
          });

      const w = window.open('', '_blank', 'width=1200,height=900');
      if (!w) return;
      w.document.write(data.html);
      w.document.close();
      w.focus();
      setTimeout(() => w.print(), 600);
    } catch (err) {
      console.error('[StudentReportCard] print failed', err);
      window.alert('Failed to generate the report card for printing. Please try again.');
    } finally {
      setPrinting(false);
    }
  }

  /* ── Download PDF (direct, 2026-10) — one click instead of Print's
     browser-dialog "Save as PDF". A published snapshot downloads its
     already-persisted render (GET /:id/pdf, already existed); a draft
     now has its own direct route (POST /preview-pdf) instead of being
     stuck with Print-to-PDF as the only option before publish. ── */
  const [downloadingPdf, setDownloadingPdf] = useState(false);

  async function downloadPdf() {
    setDownloadingPdf(true);
    try {
      if (snapshot?.id) {
        await reportCardsApi.pdf(snapshot.id);
      } else {
        await reportCardsApi.previewPdf({
          student, studentInfo, classId, className, termNum, academicYear, school,
          draftComment: { ...comment, leadershipComments: draftComment?.leadershipComments ?? {} },
          studentDeviations, behaviourSummary,
          config: { gradeScale, customTypes: types, reportLabel },
        });
      }
    } catch (err) {
      console.error('[StudentReportCard] PDF download failed', err);
      window.alert('Failed to generate the PDF. Please try again.');
    } finally {
      setDownloadingPdf(false);
    }
  }

  /* ── On-screen render ───────────────────────────────────── */
  return (
    <div className="bg-white border border-slate-200 rounded-xl overflow-hidden shadow-sm">

      {/* Card header */}
      <div className="px-5 py-3 bg-slate-50 border-b border-slate-200 flex items-center justify-between gap-4">
        <div className="min-w-0">
          <p className="text-sm font-semibold text-slate-800 truncate">{name}</p>
          <p className="text-xs text-slate-400">
            {admNo && `ADM: ${admNo} · `}
            {className && `${className} · `}
            {classRank && `Rank ${classRank} · `}
            {autoClassTeacherName && `Class Teacher: ${autoClassTeacherName}`}
          </p>
        </div>
        <div className="flex items-center gap-3 shrink-0">
          {snapshot?.reportId && (
            <span
              className="hidden sm:flex items-center gap-1 text-[10px] font-mono font-medium text-emerald-700 bg-emerald-50 border border-emerald-200 rounded px-2 py-0.5"
              title={`Published - report ID ${snapshot.reportId}${snapshot.version ? ` (version ${snapshot.version})` : ''}${snapshot.publishedAt ? `, published ${new Date(snapshot.publishedAt).toLocaleString()}` : ''}. The Markbook for this class and term is locked, so marks and comments for this student are read-only.`}
            >
              <CheckCircle size={10} /> Published{snapshot.version ? ` v${snapshot.version}` : ''} · {snapshot.reportId}
            </span>
          )}
          <div className="text-right hidden sm:block">
            <p className="text-xs text-slate-500">Mean</p>
            <p className="text-sm font-bold text-slate-800">
              {student.averageScore != null ? `${Number(student.averageScore).toFixed(1)}%` : '—'}
              <span className="ml-1.5 text-indigo-600">{meanGrade?.grade ?? ''}</span>
            </p>
          </div>
          <button onClick={downloadPdf} disabled={downloadingPdf} title="Download PDF directly"
            className="flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-50 disabled:opacity-50 transition">
            {downloadingPdf ? <Loader2 size={13} className="animate-spin" /> : <Download size={13} />} Download PDF
          </button>
          <button onClick={printCard} disabled={printing} title="Print / Save PDF"
            className="flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-50 disabled:opacity-50 transition">
            {printing ? <Loader2 size={13} className="animate-spin" /> : <Printer size={13} />} Print
          </button>
          {/* Share — published snapshots only: a draft has nothing stable to
              point a link at, and the server refuses one anyway. */}
          {snapshot?.id && canShareReport && (
            <button onClick={() => setShareOpen(true)} title="Share a private link to this report"
              aria-label={`Share ${name}'s report card as a private link`}
              className="flex items-center gap-1.5 rounded-lg border border-teal-200 bg-teal-50 px-3 py-1.5 text-xs font-medium text-teal-700 hover:bg-teal-100 transition focus:outline-none focus-visible:ring-2 focus-visible:ring-teal-500">
              <Share2 size={13} /> Share
            </button>
          )}
        </div>
      </div>

      {snapshot?.id && (
        <SharePreviewModal
          open={shareOpen}
          onClose={() => setShareOpen(false)}
          entityType="report"
          entityId={snapshot.id}
          variant="report"
          card={{
            title: `Term ${termNum ?? '—'}${reportLabel ? ` · ${reportLabel}` : ''}`,
            who: minimiseName(studentInfo ? `${studentInfo.firstName} ${studentInfo.lastName}` : ''),
            averageScore: student.averageScore,
            subjectCount: subjectEntries.length,
            subjects: Object.fromEntries(subjectEntries.map(e => [e.name, e.data?.finalScore ?? e.data?.score ?? '—'])),
            periodLabel: academicYear,
          }}
          school={school ? { name: school.name, shortName: school.shortName || school.name, primaryColor: school.primaryColor, logoUrl: school.logoUrl || null } : null}
          meta={{ source: 'report-cards', classId, termNumber: termNum, academicYear }}
        />
      )}

      {/* Stats bar */}
      <div className="grid grid-cols-4 sm:grid-cols-8 divide-x divide-slate-100 border-b border-slate-100 bg-slate-50/40 text-center text-xs">
        {[
          { label: 'Total',      value: student.totalScore != null ? Number(student.totalScore).toFixed(1) : '—' },
          { label: 'Mean',       value: student.averageScore != null ? `${Number(student.averageScore).toFixed(1)}%` : '—' },
          { label: 'Grade',      value: meanGrade?.grade ?? '—' },
          { label: 'GPA',        value: student.gpa != null ? Number(student.gpa).toFixed(2) : '—' },
          { label: 'Subjects',   value: student.subjectCount ?? subjectEntries.length },
          { label: 'Rank',       value: classRank },
          { label: 'Dev',        value: fmtDev(meanDev), color: meanDev == null ? '' : meanDev >= 0 ? 'text-emerald-600' : 'text-red-500' },
          { label: 'Term',       value: `Term ${termNum ?? '—'}` },
        ].map(({ label, value, color = '' }) => (
          <div key={label} className="py-2 px-1 col-span-2 sm:col-span-1">
            <p className="text-[9px] font-semibold text-slate-400 uppercase tracking-wider leading-tight">{label}</p>
            <p className={`text-xs font-bold mt-0.5 truncate ${color || 'text-slate-700'}`}>{value}</p>
          </div>
        ))}
      </div>

      {/* Section tabs */}
      <div className="flex items-center gap-1 px-4 py-2 border-b border-slate-100 bg-slate-50/60">
        <SectionTab active={section === 'marks'}    onClick={() => setSection('marks')}    icon={BarChart2}     label="Marks" />
        <SectionTab active={section === 'comments'} onClick={() => setSection('comments')} icon={MessageSquare} label="Comments" />
        <SectionTab active={section === 'behaviour'} onClick={() => setSection('behaviour')} icon={Award}       label="Behaviour" />
        {showAttendance !== false && (
          <SectionTab active={section === 'attendance'} onClick={() => setSection('attendance')} icon={CalendarCheck} label="Attendance" />
        )}
      </div>

      {/* ── MARKS SECTION ─────────────────────────────────── */}
      {section === 'marks' && (
        <div className="overflow-x-auto">
          <table className="w-full text-xs border-collapse">
            <thead>
              <tr className="bg-slate-800 text-white">
                <th className="text-left px-3 py-2 font-semibold text-[10px] uppercase tracking-wide sticky left-0 bg-slate-800 min-w-[120px]">Subject</th>
                {columns.map(c => (
                  <th key={`${c.typeKey}_${c.instance}`} className="px-2 py-2 font-semibold text-[10px] uppercase tracking-wide text-center whitespace-nowrap min-w-[52px]">
                    {c.label}
                  </th>
                ))}
                <th className="px-2 py-2 font-semibold text-[10px] uppercase tracking-wide text-center min-w-[52px]">Avg %</th>
                <th className="px-2 py-2 font-semibold text-[10px] uppercase tracking-wide text-center min-w-[52px]">Grade</th>
                <th className="px-2 py-2 font-semibold text-[10px] uppercase tracking-wide text-center min-w-[52px]">Rank</th>
                <th className="px-2 py-2 font-semibold text-[10px] uppercase tracking-wide text-center min-w-[48px]">Dev</th>
              </tr>
            </thead>
            <tbody>
              {subjectEntries.map(({ subId, data, name: sName }) => {
                const marks  = instanceMarks?.[subId] ?? {};
                const rawDev = studentDeviations?.subjects?.[subId] ?? null;
                const dev    = fmtDev(rawDev);
                const devCls = rawDev == null ? 'text-slate-400' : rawDev >= 0 ? 'text-emerald-600 font-semibold' : 'text-red-500 font-semibold';
                return (
                  <Fragment key={subId}>
                    <tr className="border-b border-slate-100 hover:bg-slate-50/60 transition-colors">
                      <td className="px-3 py-2 font-semibold text-slate-800 sticky left-0 bg-white">{sName}</td>
                      {columns.map(c => {
                        const raw = marks[`${c.typeKey}_${c.instance}`];
                        return (
                          <td key={`${c.typeKey}_${c.instance}`} className="px-2 py-2 text-center tabular-nums text-slate-700">
                            {raw != null ? raw : <span className="text-slate-300">—</span>}
                          </td>
                        );
                      })}
                      <td className="px-2 py-2 text-center tabular-nums font-bold text-slate-800">
                        {data.finalScore != null ? Number(data.finalScore).toFixed(1) : '—'}
                      </td>
                      <td className="px-2 py-2 text-center">
                        <span className="inline-block rounded-full bg-indigo-50 text-indigo-700 border border-indigo-200 px-2 py-0.5 font-bold leading-none">
                          {data.grade ?? '—'}
                        </span>
                      </td>
                      <td className="px-2 py-2 text-center text-slate-500">{classRank}</td>
                      <td className={`px-2 py-2 text-center tabular-nums ${devCls}`}>{dev}</td>
                    </tr>
                    {data.remarks && (
                      <tr className="bg-slate-50/40 border-b border-slate-100">
                        <td colSpan={columns.length + 4} className="px-3 py-1 text-[10px] text-slate-500 italic">
                          {data.remarks}
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {/* ── COMMENTS SECTION ──────────────────────────────── */}
      {section === 'comments' && (
        <div className="p-5 space-y-5">

          {/* Subject teacher comments — one per subject, written by whoever teaches it */}
          <div>
            <p className="text-[10px] font-semibold text-slate-500 uppercase tracking-wider mb-2">Subject Teacher Comments</p>
            {!canEditSubjectComments && (
              <p className="text-[11px] text-slate-500 mb-2">Subject teachers enter these in the Markbook.</p>
            )}
            <div className="space-y-1.5">
              {subjectEntries.map(({ subId, name: sName }) => (
                <SubjectCommentField
                  key={subId}
                  label={sName}
                  value={comment.subjectComments?.[subId] ?? ''}
                  readOnly={!canEditSubjectComments}
                  onSave={(text) => saveSubjectComment(subId, text)}
                />
              ))}
            </div>
          </div>

          {/* Class teacher + principal comments */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4 pt-2 border-t border-slate-100">
            <div className="space-y-2">
              <Field
                label={`Class Teacher${autoClassTeacherName ? ` — ${autoClassTeacherName}` : ''}`}
                value={autoClassTeacherName || comment.classTeacherName}
                onChange={set('classTeacherName')}
                readOnly={!!autoClassTeacherName}
                placeholder="Auto-resolved from stream"
                maxLength={200}
              />
              <RemarkBox label="Class Teacher Remarks" value={comment.classTeacherRemark} onChange={set('classTeacherRemark')} />
            </div>
            <div className="space-y-2">
              <Field label="Principal / Section Head Name" value={comment.principalName} onChange={set('principalName')} maxLength={200} />
              <RemarkBox label="Principal / Section Head Remarks" value={comment.principalRemark} onChange={set('principalRemark')} />
            </div>
          </div>

          {/* Leadership comments (v5.315.0) — saved one at a time, each by its own writer */}
          <LeadershipComments leadershipComments={draftComment?.leadershipComments} onSave={onSaveLeadershipComment} />

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <RemarkBox label="Sports & Talent / Co-Curricular" value={comment.sportsAndTalent} onChange={set('sportsAndTalent')} />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <Field label="Closing Date" value={comment.closingDate} onChange={set('closingDate')} maxLength={100} />
            <Field label="Next Term Begins" value={comment.nextTermBegin} onChange={set('nextTermBegin')} maxLength={100} />
          </div>

          {observationConfig?.enabled && observationConfig.categories?.length > 0 && (
            <ObservationRatingsGrid
              categories={observationConfig.categories}
              ratings={comment.observationRatings}
              onChange={ratings => setComment(c => ({ ...c, observationRatings: ratings }))}
            />
          )}

          {onSaveComment && (
            <div className="flex justify-end items-center gap-2 pt-1">
              {commentError && <p className="text-xs text-red-600">{commentError}</p>}
              <button onClick={handleSave} disabled={saving}
                className="flex items-center gap-1.5 rounded-lg bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-60 transition">
                {saved
                  ? <><Check size={13} /> Saved</>
                  : saving
                  ? <><span className="animate-spin inline-block w-3 h-3 border-2 border-white/30 border-t-white rounded-full" /> Saving…</>
                  : <><Save size={13} /> Save Comments</>}
              </button>
            </div>
          )}
        </div>
      )}

      {/* ── BEHAVIOUR SECTION ─────────────────────────────── */}
      {section === 'behaviour' && (
        <div className="p-5">
          {behaviourSummary ? (
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
              {[
                { label: 'Merits',         value: behaviourSummary.merits   ?? 0, cls: 'text-emerald-600' },
                { label: 'Demerits',       value: behaviourSummary.demerits ?? 0, cls: 'text-red-500' },
                { label: 'Net Points',     value: behaviourSummary.points   ?? 0, cls: (behaviourSummary.points ?? 0) >= 0 ? 'text-emerald-600' : 'text-red-500' },
                { label: 'Total Incidents',value: behaviourSummary.total    ?? 0, cls: 'text-slate-700' },
              ].map(({ label, value, cls }) => (
                <div key={label} className="rounded-xl border border-slate-200 p-4 text-center">
                  <p className="text-[10px] font-semibold text-slate-400 uppercase tracking-wider mb-1">{label}</p>
                  <p className={`text-3xl font-black ${cls}`}>{value}</p>
                </div>
              ))}
            </div>
          ) : (
            <div className="flex flex-col items-center gap-2 py-10">
              <Award size={28} className="text-slate-300" />
              <p className="text-sm text-slate-400 italic">No behaviour data for this student / term.</p>
            </div>
          )}
        </div>
      )}

      {/* ── ATTENDANCE SECTION ────────────────────────────── */}
      {/* Reported directly: "attendance summary is on but I'm not seeing
          it" — this screen never fetched attendance at all before now,
          only the published PDF did. Mirrors the Behaviour section above.
          Reported again, 2026-10-18: the 4 big stat cards didn't explain
          themselves — Present + Absent not summing to Total Days (an
          authorised/excused absence is neither) read as a bug rather than
          a third category. Rebuilt as a small table, same dark-header
          style as the Marks table above, with every status that can make
          up Total Days broken out explicitly so the numbers always add up
          on screen, not just in the arithmetic. */}
      {section === 'attendance' && showAttendance !== false && (
        <div className="p-5">
          {attendanceSummary ? (
            <div className="overflow-x-auto">
              <table className="w-full text-xs border-collapse max-w-md">
                <thead>
                  <tr className="bg-slate-800 text-white">
                    <th className="text-left px-3 py-2 font-semibold text-[10px] uppercase tracking-wide">Status</th>
                    <th className="px-3 py-2 font-semibold text-[10px] uppercase tracking-wide text-center">Days</th>
                  </tr>
                </thead>
                <tbody>
                  {[
                    { label: 'Present',             value: attendanceSummary.present    ?? 0, cls: 'text-emerald-600' },
                    { label: 'Absent (unexcused)',  value: attendanceSummary.absent     ?? 0, cls: 'text-red-500' },
                    { label: 'Authorised Absence',  value: attendanceSummary.authorised ?? 0, cls: 'text-amber-600' },
                    { label: 'Late',                value: attendanceSummary.late       ?? 0, cls: 'text-amber-600' },
                  ].map(({ label, value, cls }) => (
                    <tr key={label} className="border-b border-slate-100">
                      <td className="px-3 py-2 text-slate-700">{label}</td>
                      <td className={`px-3 py-2 text-center font-semibold ${cls}`}>{value}</td>
                    </tr>
                  ))}
                  <tr className="border-b border-slate-100 bg-slate-50">
                    <td className="px-3 py-2 font-semibold text-slate-800">Total Days</td>
                    <td className="px-3 py-2 text-center font-semibold text-slate-800">{attendanceSummary.total ?? 0}</td>
                  </tr>
                  <tr className="bg-slate-50">
                    <td className="px-3 py-2 font-semibold text-slate-800">Attendance Rate</td>
                    <td className="px-3 py-2 text-center font-semibold text-indigo-600">
                      {attendanceSummary.attendanceRate != null ? `${attendanceSummary.attendanceRate}%` : '—'}
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          ) : (
            <div className="flex flex-col items-center gap-2 py-10">
              <CalendarCheck size={28} className="text-slate-300" />
              <p className="text-sm text-slate-400 italic">No attendance data for this student / term.</p>
            </div>
          )}
        </div>
      )}
    </div>
  );
});

export default StudentReportCard;
