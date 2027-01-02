/* ============================================================
   LessonsPage — Syllabus / Lesson Coverage Tracker  (v4.33.0)

   Views:
   • Teacher  — "My Classes" cards  → topic drill-down
   • Admin    — "Overview" grid     (all teachers × classes)
   • HOD      — same as admin, filtered to their department

   Design pillars:
   • Topics are shared per subject (all teachers see the same list)
   • Coverage is per class — co-teachers share the coverage pool
   • Subtopics: when a topic has subtopics, tick each one;
     all subtopics done = topic auto-completes.
   ============================================================ */
import { useState, useMemo, useEffect, useLayoutEffect, useRef } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  BookCheck, ChevronRight, ChevronDown, Check, Plus, X,
  Loader2, AlertTriangle, Pencil, Trash2, Search, GraduationCap,
  Users, Copy, BarChart3, ArrowLeft, BookOpen, Circle,
  CheckCircle2, MinusCircle, NotebookPen, Printer, Calendar, Settings,
  Upload, FileText, Eye,
} from 'lucide-react';
import { lessons as lessonsApi, academicConfig as academicConfigApi } from '@/api/client.js';
import useAuthStore from '@/store/auth.js';
import { useAccess } from '@/hooks/useAccess.js';
import { useCurrentAcademicPeriod } from '@/hooks/useCurrentAcademicPeriod.js';

/* ── Role helpers ────────────────────────────────────────────── */
function useRole() {
  const session = useAuthStore(s => s.session);
  const role    = session?.user?.role ?? '';
  const roles   = session?.user?.roles ?? [];
  const extra   = session?.user?.extraRoles ?? [];
  const all     = new Set([role, ...roles, ...extra]);
  const isAdmin = all.has('admin') || all.has('superadmin') || all.has('principal') || all.has('deputy') || all.has('deputy_principal')
    || all.has('acting_deputy') || all.has('head_of_school'); // extraRoles responsibility tags — see server/config/staffResponsibilities.js
  const isHod   = all.has('hod') || all.has('section_head');
  const isTeacher = all.has('teacher') || isHod;
  // Settings → Lesson Plan → "Manage All Lesson Plans" (v5.298.0). Read strictly, as
  // the server does: the shared can() would fall back to the general Lessons grant.
  const plansAll = session?.user?.permissions?.lessons__plans_all;
  const canSeeAllPlans = isAdmin || isHod || (Array.isArray(plansAll) && plansAll.length > 0);
  return { isAdmin, isHod, isTeacher, canSeeAllPlans, all };
}

/* ── Progress ring component ─────────────────────────────────── */
function ProgressRing({ pct, size = 64, stroke = 5, className = '' }) {
  const r  = (size - stroke) / 2;
  const c  = 2 * Math.PI * r;
  const offset = c - (pct / 100) * c;
  const color = pct >= 80 ? '#10b981' : pct >= 50 ? '#f59e0b' : '#6366f1';
  return (
    <svg width={size} height={size} className={`-rotate-90 ${className}`}>
      <circle cx={size/2} cy={size/2} r={r} fill="none" stroke="#e5e7eb" strokeWidth={stroke} />
      <circle
        cx={size/2} cy={size/2} r={r} fill="none"
        stroke={color} strokeWidth={stroke}
        strokeDasharray={c} strokeDashoffset={offset}
        strokeLinecap="round"
        style={{ transition: 'stroke-dashoffset .4s ease' }}
      />
    </svg>
  );
}

/* ── Class-Subject[-Stream] card ──────────────────────────────── */
function ClassCard({ item, onClick }) {
  const { pct, className, streamName, subjectName, coveredItems, totalItems } = item;
  const color = pct >= 80 ? 'text-emerald-600' : pct >= 50 ? 'text-amber-600' : 'text-indigo-600';
  return (
    <button
      onClick={onClick}
      className="bg-white border border-slate-200 rounded-xl p-5 hover:shadow-md hover:border-slate-300 transition-all text-left group"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex-1 min-w-0">
          <p className="text-xs font-semibold text-indigo-600 uppercase tracking-wide truncate">
            {className}{streamName ? ` · ${streamName}` : ''}
          </p>
          <h3 className="text-sm font-semibold text-slate-800 mt-0.5 truncate">{subjectName}</h3>
          <p className="text-xs text-slate-400 mt-1">{coveredItems} of {totalItems} items covered</p>
        </div>
        <div className="relative shrink-0">
          <ProgressRing pct={pct} size={60} stroke={5} />
          <span className={`absolute inset-0 flex items-center justify-center text-sm font-bold rotate-90 ${color}`}>
            {pct}%
          </span>
        </div>
      </div>
      <div className="flex items-center gap-1 mt-3 text-xs text-slate-400 group-hover:text-indigo-600 transition-colors">
        View topics <ChevronRight size={12} />
      </div>
    </button>
  );
}

/* ── Add / Edit Topic slide-over ─────────────────────────────── */
function TopicSlideOver({ classId, streamId, subjectId, subjectName, academicYear, existing, onClose, onSaved }) {
  const qc = useQueryClient();
  const [title,       setTitle]       = useState(existing?.title ?? '');
  const [description, setDescription] = useState(existing?.description ?? '');
  const [subtopics,   setSubtopics]   = useState(
    existing?.subtopics?.length ? existing.subtopics.map(s => s.title) : ['']
  );
  const [error, setError] = useState('');

  const mutation = useMutation({
    mutationFn: existing
      ? (data) => lessonsApi.topics.update(existing.id, data)
      : (data) => lessonsApi.topics.create(data),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['lessons', 'coverage'] });
      qc.invalidateQueries({ queryKey: ['lessons', 'topics', subjectId] });
      onSaved();
    },
    onError: (err) => setError(err?.message ?? 'Failed to save topic'),
  });

  function submit() {
    if (!title.trim()) { setError('Topic title is required'); return; }
    const validSubs = subtopics.map(s => s.trim()).filter(Boolean);
    mutation.mutate({
      // classId is only sent on CREATE. On EDIT, this slide-over is always
      // opened from whatever class/stream the teacher happens to be
      // viewing (see the classId={classId} prop above, from DrillDown's
      // own ambient scope) — sending it unconditionally on every save used
      // to silently re-scope the topic to THAT class, even a pre-scoping
      // legacy topic with no classId at all (shared across every class
      // that teaches the subject). Editing a typo in "English" from a
      // Year 7 view would silently make that topic disappear from Year 8,
      // Year 9, etc. — real customer report, 2026-09-30. classId remains
      // settable, just not as a side effect of an unrelated edit; a school
      // that wants to scope an existing topic to a class needs a real,
      // explicit action for that (not built yet), not this implicit one.
      ...(existing ? {} : { classId }),
      // streamId is sent on every save (create AND edit), never persisted
      // server-side — it exists purely so a stream-only-scoped teacher (no
      // whole-class grant) is correctly recognized as authorized for their
      // own stream (server: lessons.js's POST/PUT /topics scope check).
      streamId,
      subjectId, subjectName, academicYear,
      title: title.trim(),
      description: description.trim() || undefined,
      subtopics: validSubs.map((t, i) => ({ title: t, order: i })),
    });
  }

  function updateSub(i, val) { setSubtopics(p => p.map((s, idx) => idx === i ? val : s)); }
  function addSub()          { setSubtopics(p => [...p, '']); }
  function removeSub(i)      { setSubtopics(p => p.filter((_, idx) => idx !== i)); }

  return (
    <>
      <div className="fixed inset-0 bg-slate-900/30 backdrop-blur-sm z-40" onClick={onClose} />
      <div className="fixed right-0 top-0 h-full w-full max-w-lg bg-white shadow-2xl z-50 flex flex-col">
        <div className="flex items-center justify-between px-6 py-5 border-b border-slate-100">
          <div>
            <h2 className="text-sm font-semibold text-slate-900">{existing ? 'Edit Topic' : 'Add Topic'}</h2>
            <p className="text-xs text-slate-400 mt-0.5">{subjectName}</p>
          </div>
          <button onClick={onClose} className="p-1 rounded-lg text-slate-400 hover:text-slate-600 hover:bg-slate-100"><X size={18} /></button>
        </div>
        <div className="flex-1 overflow-y-auto px-6 py-5 space-y-4">
          {error && (
            <div className="flex items-center gap-2 bg-red-50 text-red-700 text-sm px-3 py-2 rounded-lg border border-red-200">
              <AlertTriangle size={14} className="shrink-0" />{error}
            </div>
          )}
          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1.5">Topic Title *</label>
            <input
              value={title} onChange={e => setTitle(e.target.value)}
              placeholder="e.g. Forces and Motion"
              className="w-full text-sm px-3 py-2 border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-slate-900/10"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1.5">Description (optional)</label>
            <textarea
              value={description} onChange={e => setDescription(e.target.value)}
              rows={2} placeholder="Brief description of this topic…"
              className="w-full text-sm px-3 py-2 border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-slate-900/10 resize-none"
            />
          </div>
          <div>
            <div className="flex items-center justify-between mb-2">
              <label className="text-xs font-medium text-slate-700">Subtopics</label>
              <button type="button" onClick={addSub} className="text-xs font-medium text-indigo-600 hover:text-indigo-800 flex items-center gap-1">
                <Plus size={11} /> Add subtopic
              </button>
            </div>
            <p className="text-[11px] text-slate-400 mb-2">Leave empty if this topic has no subtopics.</p>
            <div className="space-y-2">
              {subtopics.map((s, i) => (
                <div key={i} className="flex items-center gap-2">
                  <input
                    value={s} onChange={e => updateSub(i, e.target.value)}
                    placeholder={`Subtopic ${i + 1}`}
                    className="flex-1 text-sm px-3 py-2 border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-slate-900/10"
                  />
                  {subtopics.length > 1 && (
                    <button onClick={() => removeSub(i)} className="text-slate-300 hover:text-red-500 p-1"><X size={13} /></button>
                  )}
                </div>
              ))}
            </div>
          </div>
        </div>
        <div className="flex items-center justify-end gap-3 px-6 py-4 border-t border-slate-100 bg-slate-50/50">
          <button onClick={onClose} className="px-4 py-2 text-sm font-medium text-slate-600 hover:text-slate-800">Cancel</button>
          <button
            onClick={submit} disabled={mutation.isPending}
            className="flex items-center gap-2 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white text-sm font-medium px-5 py-2 rounded-lg transition-colors"
          >
            {mutation.isPending ? <Loader2 size={13} className="animate-spin" /> : <Check size={13} />}
            {mutation.isPending ? 'Saving…' : (existing ? 'Update Topic' : 'Add Topic')}
          </button>
        </div>
      </div>
    </>
  );
}

/* ── Topic row ───────────────────────────────────────────────── */
/* Per-student coverage (v5.277.0). In "Selected students" mode a tick
   applies to the picked students only; an item counts as covered for a
   student when the whole class covered it or that student did. */
function coveredFor(item, studentId) {
  return !!item.covered || (item.studentCoverage || []).some(x => x.studentId === studentId);
}
function leafState(item, picked) {
  if (!picked) return { done: !!item.covered, partial: false };
  const k = picked.filter(sid => coveredFor(item, sid)).length;
  return { done: picked.length > 0 && k === picked.length, partial: k > 0 && k < picked.length, k };
}
function IndividualChip({ item }) {
  const list = item.studentCoverage || [];
  if (!list.length || item.covered) return null;
  return (
    <span title={'Covered individually: ' + list.map(x => x.studentName || 'student').join(', ')}
      className="text-[10px] font-medium text-violet-700 bg-violet-50 border border-violet-100 rounded-full px-1.5 py-0.5 shrink-0">
      {list.length} student{list.length !== 1 ? 's' : ''}
    </span>
  );
}

function TopicRow({ topic, classId, streamId, streamName, subjectId, academicYear, canManage, onEdit, onDelete, picked = null }) {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const canTick = useAccess().row('lessons', 'coverage', 'create');

  const hasSubs = topic.subtopics?.length > 0;
  const leaves  = hasSubs ? topic.subtopics.map(st => ({ item: st, subtopicId: st.id })) : [{ item: topic, subtopicId: undefined }];
  const states  = leaves.map(l => leafState(l.item, picked));
  const allDone = picked ? states.every(x => x.done) : topic.covered;
  const partial = picked ? (!allDone && states.some(x => x.done || x.partial)) : topic.partial;
  const invalidate = () => qc.invalidateQueries({ queryKey: ['lessons', 'coverage', classId, subjectId, streamId ?? ''] });

  // marks: [{ subtopicId, studentIds? }]
  const markMutation = useMutation({
    mutationFn: (marks) => Promise.all(marks.map(m => lessonsApi.coverage.mark({
      classId, ...(streamId ? { streamId } : {}), subjectId, topicId: topic.id, subtopicId: m.subtopicId, academicYear,
      ...(m.studentIds ? { studentIds: m.studentIds } : {}),
    }))),
    onSuccess: invalidate,
    onError: (e) => window.alert(e.message || 'Could not mark coverage'),
  });

  const unmarkMutation = useMutation({
    mutationFn: ({ coverageId, subtopicId, ids }) => {
      if (ids) return Promise.all(ids.map(id => lessonsApi.coverage.unmark(id)));
      if (coverageId) return lessonsApi.coverage.unmark(coverageId, streamId);
      return lessonsApi.coverage.unmarkBulk({ classId, ...(streamId ? { streamId } : {}), subjectId, topicId: topic.id, subtopicId });
    },
    onSuccess: invalidate,
    onError: (e) => window.alert(e.message || 'Could not untick'),
  });

  /* A whole-class tick (from before the class had streams) counts for every
     stream; unticking it here takes it off this stream only (v5.283.0). */
  function okToUntick(items) {
    return !items.some(i => i.coverage?.wholeClass)
      || window.confirm(`This was ticked for the whole class. Untick it for ${streamName || 'this stream'} only? Other streams keep it.`);
  }

  /* Selected-students mode: tick = mark for the picked students not yet
     covered; untick = remove their individual marks. A whole-class mark
     can't be removed from here. */
  function toggleForStudents(targets) {
    if (!picked.length) { window.alert('Pick at least one student first.'); return; }
    const anyOpen = targets.some(t => !leafState(t.item, picked).done);
    if (anyOpen) {
      const marks = targets
        .map(t => ({ subtopicId: t.subtopicId, studentIds: picked.filter(sid => !coveredFor(t.item, sid)) }))
        .filter(m => m.studentIds.length);
      if (marks.length) markMutation.mutate(marks);
      return;
    }
    if (targets.some(t => t.item.covered)) {
      window.alert(`This is covered for the whole ${streamId ? 'stream' : 'class'}. To untick it, switch to "Whole ${streamId ? 'stream' : 'class'}" mode.`);
      return;
    }
    const ids = targets.flatMap(t => (t.item.studentCoverage || []).filter(x => picked.includes(x.studentId)).map(x => x.id)).filter(Boolean);
    if (ids.length) unmarkMutation.mutate({ ids });
  }

  function toggleTopic() {
    if (picked) return toggleForStudents(leaves);
    if (allDone) {
      if (okToUntick(leaves.map(l => l.item))) unmarkMutation.mutate({});
    } else if (hasSubs) {
      markMutation.mutate(topic.subtopics.filter(st => !st.covered).map(st => ({ subtopicId: st.id })));
    } else {
      markMutation.mutate([{}]);
    }
  }

  function toggleSubtopic(st) {
    if (picked) return toggleForStudents([{ item: st, subtopicId: st.id }]);
    if (st.covered) {
      if (okToUntick([st])) unmarkMutation.mutate({ coverageId: st.coverage?.id, subtopicId: st.id });
    } else markMutation.mutate([{ subtopicId: st.id }]);
  }

  const isBusy = markMutation.isPending || unmarkMutation.isPending;

  return (
    <div className="border border-slate-100 rounded-xl overflow-hidden">
      <div className="flex items-center gap-3 px-4 py-3 bg-white hover:bg-slate-50/50 transition-colors">
        {/* Check / partial indicator */}
        <button
          onClick={toggleTopic}
          disabled={isBusy || !canTick}
          className={`shrink-0 w-6 h-6 rounded-full border-2 flex items-center justify-center transition-all
            ${allDone ? 'border-emerald-500 bg-emerald-500' : partial ? 'border-amber-400 bg-amber-50' : 'border-slate-200 hover:border-indigo-400'}`}
        >
          {isBusy ? (
            <Loader2 size={12} className="animate-spin text-slate-400" />
          ) : allDone ? (
            <Check size={12} className="text-white" strokeWidth={3} />
          ) : partial ? (
            <MinusCircle size={14} className="text-amber-400" />
          ) : null}
        </button>

        <div className="flex-1 min-w-0">
          <span className={`text-sm font-medium ${allDone ? 'text-slate-400 line-through' : 'text-slate-800'}`}>
            {topic.title}
          </span>
          {topic.description && (
            <p className="text-xs text-slate-400 mt-0.5 truncate">{topic.description}</p>
          )}
        </div>

        <div className="flex items-center gap-1 shrink-0">
          {!hasSubs && !picked && <IndividualChip item={topic} />}
          {hasSubs && (
            <span className="text-[11px] text-slate-400 px-1.5 py-0.5 bg-slate-100 rounded-md">
              {states.filter(x => x.done).length}/{topic.subtopics.length}
            </span>
          )}
          {canManage && (
            <>
              {canManage.edit && <button onClick={() => onEdit(topic)} className="p-1 text-slate-300 hover:text-indigo-500 rounded"><Pencil size={13} /></button>}
              {canManage.remove && <button onClick={() => onDelete(topic)} className="p-1 text-slate-300 hover:text-red-500 rounded"><Trash2 size={13} /></button>}
            </>
          )}
          {hasSubs && (
            <button onClick={() => setOpen(!open)} className="p-1 text-slate-400 hover:text-slate-600">
              {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
            </button>
          )}
        </div>
      </div>

      {hasSubs && open && (
        <div className="border-t border-slate-100 divide-y divide-slate-50 bg-slate-50/30">
          {topic.subtopics.map((st, i) => {
            const stState = states[i];
            return (
              <div key={st.id} className="flex items-center gap-3 px-4 py-2.5 pl-12">
                <button
                  onClick={() => toggleSubtopic(st)}
                  disabled={isBusy || !canTick}
                  className={`shrink-0 w-5 h-5 rounded-full border-2 flex items-center justify-center transition-all
                    ${stState.done ? 'border-emerald-400 bg-emerald-400' : stState.partial ? 'border-amber-400 bg-amber-50' : 'border-slate-200 hover:border-indigo-400'}`}
                >
                  {stState.done && <Check size={10} className="text-white" strokeWidth={3} />}
                </button>
                <span className={`text-xs font-medium ${stState.done ? 'text-slate-400 line-through' : 'text-slate-700'}`}>
                  {st.title}
                </span>
                {picked && stState.partial && (
                  <span className="text-[10px] text-amber-700">{stState.k} of {picked.length}</span>
                )}
                {!picked && <IndividualChip item={st} />}
                {!picked && st.covered && st.coverage?.coveredAt && (
                  <span className="text-[10px] text-slate-400 ml-auto">
                    {st.coverage.wholeClass ? 'Whole class · ' : ''}{new Date(st.coverage.coveredAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })}
                  </span>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

/* ── Drill-down: topics for a class-subject ──────────────────── */
function DrillDown({ item, onBack, canManage }) {
  const { classId, streamId, streamName, subjectId, subjectName, className, academicYear } = item;
  const qc = useQueryClient();
  const [search,     setSearch]     = useState('');
  const [showSlider, setShowSlider] = useState(false);
  const [editing,    setEditing]    = useState(null);
  const [mode,       setMode]       = useState('class');   // 'class' | 'students' (v5.277.0)
  const [picked,     setPicked]     = useState([]);
  const [rosterQ,    setRosterQ]    = useState('');

  const { data: rosterResp, isLoading: rosterLoading } = useQuery({
    queryKey: ['lessons', 'roster', classId, subjectId, streamId ?? ''],
    queryFn:  () => lessonsApi.coverage.roster({ classId, subjectId, ...(streamId ? { streamId } : {}) }),
    enabled:  mode === 'students',
    staleTime: 5 * 60_000,
  });
  const roster = rosterResp?.data?.students ?? [];
  const rosterElective = !!rosterResp?.data?.elective;
  const pickedForRows = mode === 'students' ? picked : null;

  const { data: resp, isLoading } = useQuery({
    queryKey: ['lessons', 'coverage', classId, subjectId, streamId ?? ''],
    queryFn:  () => lessonsApi.coverage.list({ classId, subjectId, ...(streamId ? { streamId } : {}), academicYear }),
    staleTime: 30_000,
  });

  const topics = resp?.data?.topics ?? [];
  const filteredTopics = useMemo(() => {
    if (!search) return topics;
    const s = search.toLowerCase();
    return topics.filter(t =>
      t.title.toLowerCase().includes(s) ||
      (t.subtopics ?? []).some(st => st.title.toLowerCase().includes(s))
    );
  }, [topics, search]);

  // One student picked: the bar shows that student's own progress.
  const soloId  = mode === 'students' && picked.length === 1 ? picked[0] : null;
  const leavesOf = t => (t.subtopics?.length ? t.subtopics : [t]);
  const doneFor  = t => leavesOf(t).every(l => coveredFor(l, soloId));
  const someFor  = t => leavesOf(t).some(l => coveredFor(l, soloId));
  const covered = soloId ? topics.filter(doneFor).length : topics.filter(t => t.covered).length;
  const partial = soloId ? topics.filter(t => !doneFor(t) && someFor(t)).length : topics.filter(t => t.partial).length;
  const total   = topics.length;
  const soloName = soloId ? (roster.find(r => r.id === soloId)?.name || 'Student') : '';

  const deleteMutation = useMutation({
    mutationFn: (topic) => lessonsApi.topics.remove(topic.id),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['lessons', 'coverage', classId, subjectId, streamId ?? ''] }),
  });

  return (
    <div className="space-y-4">
      {/* Back + header */}
      <div className="flex items-start gap-3">
        <button onClick={onBack} className="mt-0.5 p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100">
          <ArrowLeft size={16} />
        </button>
        <div className="flex-1">
          <div className="flex items-center gap-2">
            <h2 className="text-base font-semibold text-slate-900">{subjectName}</h2>
            <span className="text-xs font-medium text-indigo-600 bg-indigo-50 border border-indigo-100 px-2 py-0.5 rounded-full">
              {className}{streamName ? ` · ${streamName}` : ''}
            </span>
          </div>
          <p className="text-xs text-slate-400 mt-0.5">
            {covered} of {total} topic{total !== 1 ? 's' : ''} complete
            {partial > 0 ? `, ${partial} in progress` : ''}
          </p>
        </div>
        {canManage.create && (
          <button
            onClick={() => { setEditing(null); setShowSlider(true); }}
            className="flex items-center gap-1.5 bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-medium px-3 py-2 rounded-lg"
          >
            <Plus size={13} /> Add Topic
          </button>
        )}
      </div>

      {/* Progress bar */}
      {total > 0 && (
        <div className="bg-white border border-slate-100 rounded-xl px-4 py-3">
          <div className="flex items-center justify-between mb-2">
            <span className="text-xs font-medium text-slate-600">{soloId ? `${soloName}'s progress` : 'Curriculum Progress'}</span>
            <span className="text-xs font-semibold text-slate-700">{total > 0 ? Math.round((covered / total) * 100) : 0}%</span>
          </div>
          <div className="h-2 bg-slate-100 rounded-full overflow-hidden">
            <div
              className="h-full bg-gradient-to-r from-indigo-500 to-emerald-500 rounded-full transition-all duration-500"
              style={{ width: `${total > 0 ? (covered / total) * 100 : 0}%` }}
            />
          </div>
          <div className="flex items-center gap-4 mt-2">
            <span className="flex items-center gap-1 text-[11px] text-emerald-600"><span className="w-2 h-2 rounded-full bg-emerald-400 inline-block" />{covered} done</span>
            {partial > 0 && <span className="flex items-center gap-1 text-[11px] text-amber-600"><span className="w-2 h-2 rounded-full bg-amber-400 inline-block" />{partial} in progress</span>}
            <span className="flex items-center gap-1 text-[11px] text-slate-400"><span className="w-2 h-2 rounded-full bg-slate-200 inline-block" />{total - covered - partial} not started</span>
          </div>
        </div>
      )}

      {/* Who ticks apply to (v5.277.0): the whole class/stream, as always,
          or only the students picked here — for tuition-style classes where
          students are at different points of the syllabus. */}
      {total > 0 && (
        <div className="bg-white border border-slate-100 rounded-xl px-4 py-3 space-y-2">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-xs font-medium text-slate-600">Mark coverage for</span>
            <div className="inline-flex rounded-lg border border-slate-200 p-0.5 bg-slate-50">
              {[['class', `Whole ${streamName ? 'stream' : 'class'}`], ['students', 'Selected students']].map(([k, label]) => (
                <button key={k} onClick={() => setMode(k)}
                  className={`text-xs font-medium px-2.5 py-1 rounded-md ${mode === k ? 'bg-white shadow-sm text-indigo-700' : 'text-slate-500 hover:text-slate-700'}`}>
                  {label}
                </button>
              ))}
            </div>
            {mode === 'students' && picked.length > 0 && (
              <span className="text-[11px] text-slate-500">{picked.length} selected</span>
            )}
          </div>
          {mode === 'students' && (
            <>
              <div className="flex items-center gap-2">
                <input value={rosterQ} onChange={e => setRosterQ(e.target.value)} placeholder="Find a student…"
                  className="flex-1 text-xs px-2.5 py-1.5 border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-slate-900/10" />
                <button onClick={() => setPicked(roster.map(r => r.id))} className="text-[11px] text-indigo-600 hover:underline">All</button>
                <button onClick={() => setPicked([])} className="text-[11px] text-slate-500 hover:underline">Clear</button>
              </div>
              {rosterLoading ? (
                <div className="py-2"><Loader2 size={14} className="animate-spin text-slate-400" /></div>
              ) : roster.length === 0 ? (
                <p className="text-xs text-slate-400">No active students on this {streamName ? 'stream' : 'class'}{rosterElective ? ' are enrolled in this subject' : ''}.</p>
              ) : (
                <div className="flex flex-wrap gap-1.5 max-h-32 overflow-y-auto">
                  {roster.filter(r => !rosterQ || `${r.name} ${r.admissionNumber}`.toLowerCase().includes(rosterQ.toLowerCase())).map(r => {
                    const on = picked.includes(r.id);
                    return (
                      <button key={r.id} onClick={() => setPicked(p => (p.includes(r.id) ? p.filter(x => x !== r.id) : [...p, r.id]))}
                        className={`text-[11px] px-2 py-1 rounded-full border ${on ? 'bg-indigo-600 border-indigo-600 text-white' : 'bg-white border-slate-200 text-slate-600 hover:border-indigo-300'}`}>
                        {r.name}
                      </button>
                    );
                  })}
                </div>
              )}
              <p className="text-[11px] text-slate-400">
                Ticks below apply only to the selected students. Pick one student to see their own progress. Items the whole {streamName ? 'stream' : 'class'} has covered count for everyone.
              </p>
            </>
          )}
        </div>
      )}

      {/* Search */}
      {total > 4 && (
        <div className="relative">
          <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
          <input
            value={search} onChange={e => setSearch(e.target.value)}
            placeholder="Search topics…"
            className="w-full text-sm pl-9 pr-3 py-2 border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-slate-900/10"
          />
        </div>
      )}

      {/* Topics list */}
      {isLoading ? (
        <div className="flex justify-center py-12"><Loader2 className="animate-spin text-indigo-400" size={24} /></div>
      ) : filteredTopics.length === 0 ? (
        <div className="text-center py-12 text-slate-400">
          {total === 0 ? (
            <>
              <BookOpen size={32} className="mx-auto mb-2 opacity-30" />
              <p className="text-sm font-medium">No topics yet</p>
              <p className="text-xs mt-1">Add topics to start tracking your lesson coverage.</p>
            </>
          ) : (
            <p className="text-sm">No topics matching "{search}"</p>
          )}
        </div>
      ) : (
        <div className="space-y-2">
          {filteredTopics.map(t => (
            <TopicRow
              key={t.id}
              topic={t}
              classId={classId}
              streamId={streamId}
              streamName={streamName}
              subjectId={subjectId}
              academicYear={academicYear}
              canManage={canManage}
              picked={pickedForRows}
              onEdit={(topic) => { setEditing(topic); setShowSlider(true); }}
              onDelete={(topic) => { if (window.confirm(`Delete topic "${topic.title}"? This will also remove all coverage records for this topic.`)) deleteMutation.mutate(topic); }}
            />
          ))}
        </div>
      )}

      {showSlider && (
        <TopicSlideOver
          classId={classId}
          streamId={streamId}
          subjectId={subjectId}
          subjectName={subjectName}
          academicYear={academicYear}
          existing={editing}
          onClose={() => { setShowSlider(false); setEditing(null); }}
          onSaved={() => { setShowSlider(false); setEditing(null); }}
        />
      )}
    </div>
  );
}

/* ── Teacher: My Classes tab ─────────────────────────────────── */
function MyClassesTab() {
  const { isAdmin, isHod } = useRole();
  // Was: unconditional `true` ("teachers can always manage their own
  // topics") — safe in effect today only because the SERVER'S OWN
  // per-class ownership check (added 2026-09-30, lessons.js's POST/PUT/
  // DELETE /topics) is the real backstop; this client gate had never
  // actually reflected a revoked Settings grant. Matches the rest of the
  // app's convention (real permission check, not a hardcoded assumption).
  const access = useAccess();
  const canManage = {
    create: isAdmin || access.row('lessons', 'create', 'create'),
    edit:   isAdmin || access.row('lessons', 'edit', 'update'),
    remove: isAdmin || access.row('lessons', 'delete', 'delete'),
  };
  const [drilldown, setDrilldown] = useState(null);

  const { data: resp, isLoading } = useQuery({
    queryKey: ['lessons', 'my-classes'],
    queryFn:  () => lessonsApi.myClasses(),
    staleTime: 60_000,
  });

  const items = resp?.data ?? [];

  if (drilldown) {
    return (
      <DrillDown
        item={drilldown}
        onBack={() => setDrilldown(null)}
        canManage={canManage}
      />
    );
  }

  if (isLoading) {
    return <div className="flex justify-center py-16"><Loader2 className="animate-spin text-indigo-400" size={24} /></div>;
  }

  if (!items.length) {
    return (
      <div className="text-center py-16 text-slate-400">
        <GraduationCap size={36} className="mx-auto mb-3 opacity-30" />
        <p className="text-sm font-medium">No teaching assignments found</p>
        <p className="text-xs mt-1">Contact your administrator to set up your teaching assignments.</p>
      </div>
    );
  }

  return (
    <div>
      <p className="text-xs text-slate-500 mb-4">
        {items.length} class–subject assignment{items.length !== 1 ? 's' : ''}. Tap a card to update topic coverage.
      </p>
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
        {items.map(item => (
          <ClassCard
            key={`${item.classId}-${item.subjectId}-${item.streamId ?? ''}`}
            item={item}
            onClick={() => setDrilldown(item)}
          />
        ))}
      </div>
    </div>
  );
}

/* ── Template settings (per-school field customization) ───────
   Configures which builtin fields are shown/required/how they're
   labeled, plus any extra custom fields a school wants — gated
   server-side by hasExplicitSubGrant on lessons__template, not plain
   lessons:update, so this tab is shown only to someone who actually
   holds that grant (or is floor). */
const GROUP_LABELS = { lesson: 'Lesson Content', differentiation: 'Differentiation', assessment: 'Assessment', homework: 'Homework', reflection: 'Reflection' };

function TemplateTab() {
  const qc = useQueryClient();
  const [fields, setFields] = useState(null); // null until loaded
  const [toast, setToast] = useState('');

  const { data: resp, isLoading } = useQuery({
    queryKey: ['lessons', 'template'],
    queryFn:  () => lessonsApi.template.get(),
    staleTime: 30_000,
  });
  useEffect(() => {
    if (fields === null && resp?.data?.fields) setFields(resp.data.fields);
  }, [resp, fields]);

  const mutation = useMutation({
    mutationFn: (data) => lessonsApi.template.update(data),
    onSuccess: (r) => {
      setFields(r?.data?.fields ?? []);
      qc.invalidateQueries({ queryKey: ['lessons', 'template'] });
      setToast('Template saved.');
      setTimeout(() => setToast(''), 2500);
    },
    onError: (err) => setToast(err?.message ?? 'Failed to save template'),
  });

  if (isLoading || fields === null) {
    return <div className="flex justify-center py-16"><Loader2 className="animate-spin text-indigo-400" size={24} /></div>;
  }

  return (
    <div className="max-w-2xl space-y-8">
      <SharingSettingsCard />
      <TemplateFieldsCard fields={fields} setFields={setFields} toast={toast} setToast={setToast} mutation={mutation} />
    </div>
  );
}

/* ── Cross-stream sharing toggle ────────────────────────────────
   Sits in the same tab, gated by the same lessons__template permission,
   as the field-customization settings — both are "how lesson plans work
   at this school" configuration. Default 'own' (today's exact behavior,
   nothing shared); 'shared_within_class' additionally lets a teacher
   copy a colleague's plan for the same class+subject (any stream) as a
   starting point for their own — never live shared access, never
   auto-applied without the copying teacher's own explicit action. */
function SharingSettingsCard() {
  const qc = useQueryClient();
  const [toast, setToast] = useState('');

  const { data: resp, isLoading } = useQuery({
    queryKey: ['lessons', 'sharing-settings'],
    queryFn:  () => lessonsApi.sharingSettings.get(),
    staleTime: 30_000,
  });
  const mode = resp?.data?.mode ?? 'own';

  const mutation = useMutation({
    mutationFn: (data) => lessonsApi.sharingSettings.update(data),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['lessons', 'sharing-settings'] });
      setToast('Sharing setting saved.');
      setTimeout(() => setToast(''), 2500);
    },
    onError: (err) => setToast(err?.message ?? 'Failed to save sharing setting'),
  });

  return (
    <div className="bg-white border border-slate-200 rounded-lg p-4">
      <div className="flex items-start gap-3">
        <div className="mt-0.5 p-1.5 rounded-lg bg-indigo-50 text-indigo-600 shrink-0"><Copy size={16} /></div>
        <div className="flex-1 min-w-0">
          <p className="text-sm font-semibold text-slate-800">Cross-Stream Lesson Plan Sharing</p>
          <p className="text-xs text-slate-500 mt-0.5">
            When on, a teacher can see and copy a colleague's lesson plan for the same class and subject, even if they teach a different stream — useful when several streams of a class follow the same curriculum. Copying always creates the teacher's own independent plan; it never shares live access to someone else's.
          </p>
          {isLoading ? (
            <div className="mt-3"><Loader2 className="animate-spin text-slate-300" size={16} /></div>
          ) : (
            <label className="mt-3 flex items-center gap-2 cursor-pointer w-fit">
              <input
                type="checkbox"
                checked={mode === 'shared_within_class'}
                disabled={mutation.isPending}
                onChange={e => mutation.mutate({ mode: e.target.checked ? 'shared_within_class' : 'own' })}
                className="rounded border-slate-300"
              />
              <span className="text-sm text-slate-700">Allow sharing lesson plans across streams of the same class</span>
            </label>
          )}
          {toast && <p className="text-xs text-emerald-600 mt-2">{toast}</p>}
        </div>
      </div>
    </div>
  );
}

function TemplateFieldsCard({ fields, setFields, toast, setToast, mutation }) {

  function updateField(key, patch) {
    setFields(prev => prev.map(f => f.key === key ? { ...f, ...patch } : f));
  }
  function removeCustomField(key) {
    setFields(prev => prev.filter(f => f.key !== key));
  }
  function addCustomField() {
    const key = `custom_${Date.now().toString(36)}`;
    setFields(prev => [...prev, { key, label: '', enabled: true, required: false, builtin: false, group: 'custom', order: prev.length }]);
  }

  const builtinGroups = ['lesson', 'differentiation', 'assessment', 'homework', 'reflection'];
  const customFields = fields.filter(f => !f.builtin);

  return (
    <div className="space-y-6">
      <p className="text-xs text-slate-500">
        Choose which fields appear on the Lesson Plan form for every teacher at this school, relabel them, mark any as required, and add your own extra fields. Topic, Subtopic, Class, Stream, Subject, and Date are always required and can't be changed here.
      </p>

      {builtinGroups.map(group => {
        const groupFields = fields.filter(f => f.builtin && f.group === group);
        if (!groupFields.length) return null;
        return (
          <div key={group}>
            <p className="text-xs font-semibold text-slate-500 uppercase tracking-wide mb-2">{GROUP_LABELS[group]}</p>
            <div className="space-y-2">
              {groupFields.map(f => (
                <div key={f.key} className="flex items-center gap-3 bg-white border border-slate-200 rounded-lg px-3 py-2">
                  <input type="checkbox" checked={f.enabled} onChange={e => updateField(f.key, { enabled: e.target.checked })} className="rounded border-slate-300" />
                  <input
                    value={f.label} onChange={e => updateField(f.key, { label: e.target.value })}
                    disabled={!f.enabled}
                    className="flex-1 text-sm px-2 py-1 border border-slate-200 rounded-lg disabled:bg-slate-50 disabled:text-slate-400 focus:outline-none focus:ring-2 focus:ring-slate-900/10"
                  />
                  <label className="flex items-center gap-1.5 text-xs text-slate-500 shrink-0">
                    <input type="checkbox" checked={f.required} disabled={!f.enabled} onChange={e => updateField(f.key, { required: e.target.checked })} className="rounded border-slate-300" />
                    Required
                  </label>
                </div>
              ))}
            </div>
          </div>
        );
      })}

      <div>
        <div className="flex items-center justify-between mb-2">
          <p className="text-xs font-semibold text-slate-500 uppercase tracking-wide">Custom Fields</p>
          <button onClick={addCustomField} className="flex items-center gap-1 text-xs font-medium text-indigo-600 hover:text-indigo-700">
            <Plus size={13} /> Add Field
          </button>
        </div>
        {customFields.length === 0 ? (
          <p className="text-xs text-slate-400">No custom fields yet.</p>
        ) : (
          <div className="space-y-2">
            {customFields.map(f => (
              <div key={f.key} className="flex items-center gap-3 bg-white border border-slate-200 rounded-lg px-3 py-2">
                <input type="checkbox" checked={f.enabled} onChange={e => updateField(f.key, { enabled: e.target.checked })} className="rounded border-slate-300" />
                <input
                  value={f.label} onChange={e => updateField(f.key, { label: e.target.value })}
                  placeholder="Field label, e.g. Cross-curricular links"
                  className="flex-1 text-sm px-2 py-1 border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-slate-900/10"
                />
                <label className="flex items-center gap-1.5 text-xs text-slate-500 shrink-0">
                  <input type="checkbox" checked={f.required} onChange={e => updateField(f.key, { required: e.target.checked })} className="rounded border-slate-300" />
                  Required
                </label>
                <button onClick={() => removeCustomField(f.key)} className="p-1 rounded text-slate-400 hover:text-red-500 hover:bg-red-50"><X size={14} /></button>
              </div>
            ))}
          </div>
        )}
      </div>

      {toast && <p className="text-xs text-emerald-600">{toast}</p>}

      <div className="flex justify-end">
        <button
          onClick={() => {
            const invalid = fields.some(f => f.enabled && !f.label.trim());
            if (invalid) { setToast('Every enabled field needs a label.'); return; }
            mutation.mutate({ fields: fields.map((f, i) => ({ key: f.key, label: f.label.trim(), enabled: f.enabled, required: f.required, order: i })) });
          }}
          disabled={mutation.isPending}
          className="flex items-center gap-1.5 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white text-sm font-medium px-4 py-2 rounded-lg"
        >
          {mutation.isPending ? <Loader2 size={14} className="animate-spin" /> : <Check size={14} />}
          Save Template
        </button>
      </div>
    </div>
  );
}

/* Module-level on purpose — must never move back inside
   LessonPlanSlideOver. Declared there, it was a new component type on
   every render, so each keystroke remounted the <textarea> and dropped
   focus ("you have to click it after every single character"). Same bug
   class as the parent-portal compose fixes (v5.211.1, v5.240.0). */
/* Character limits — the same numbers the server enforces (lessons.js's
   LessonPlanSchema). Learning Activities is 5000 since v5.312.0. */
const LESSON_FIELD_LIMITS = Object.freeze({
  objectives: 2000, activities: 5000, assessment: 2000, custom: 2000,
  resources: 1000, remarks: 1000, homework: 1000,
  diff_low: 1000, diff_middle: 1000, diff_high: 1000,
  reflection_went_well: 1000, reflection_better_if: 1000, reflection_improvement: 1000,
});

/* v5.312.0 — the box grows with its text (no inner scrollbar until it is
   very tall), can still be dragged taller, and shows how many characters
   are used. Over the limit the counter turns red and says by how much,
   instead of the plan failing only when Save is pressed. Nothing typed or
   pasted is cut off. */
function LessonPlanField({ label: fieldLabel, value, onChange, rows = 2, placeholder, required = false, maxLength }) {
  const ref = useRef(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight + 2}px`;
  }, [value]);
  const len = (value ?? '').length;
  const over = maxLength ? len - maxLength : 0;
  const near = maxLength && !(over > 0) && len >= maxLength * 0.9;
  return (
    <div>
      <label className="block text-xs font-medium text-slate-700 mb-1.5">{fieldLabel}{required && ' *'}</label>
      <textarea
        ref={ref}
        value={value} onChange={e => onChange(e.target.value)}
        rows={rows} placeholder={placeholder}
        aria-invalid={over > 0 || undefined}
        className={`w-full text-sm px-3 py-2 border rounded-lg focus:outline-none focus:ring-2 resize-y overflow-y-auto max-h-[28rem] ${over > 0 ? 'border-red-300 focus:ring-red-200' : 'border-slate-200 focus:ring-slate-900/10'}`}
      />
      {maxLength && len > 0 && (
        <p className={`mt-1 text-[11px] text-right ${over > 0 ? 'text-red-600 font-medium' : near ? 'text-amber-600' : 'text-slate-400'}`}>
          {over > 0
            ? `${len.toLocaleString()} / ${maxLength.toLocaleString()} — ${over.toLocaleString()} too many, shorten before saving`
            : `${len.toLocaleString()} / ${maxLength.toLocaleString()}`}
        </p>
      )}
    </div>
  );
}

/* ── Lesson Plan slide-over (create / edit) ───────────────────
   Topic/Subtopic are pickers sourced from this subject's existing
   syllabus_topics — never free text. A subject with no topics yet is
   blocked here with a direct pointer to Topics & Coverage, which is the
   whole mechanism behind "teachers must update topics before planning a
   lesson" (the server enforces the same thing independently — this is
   just the friendlier, earlier version of that same rule). */
function LessonPlanSlideOver({ classId, className, subjectId, subjectName, streamId, streamName, existing, initialDate, readOnly = false, onClose, onSaved }) {
  const qc = useQueryClient();
  const isEdit = !!existing;
  const [date,        setDate]        = useState(existing?.date ?? initialDate ?? new Date().toISOString().slice(0, 10));
  const [topicId,     setTopicId]     = useState(existing?.topicId ?? '');
  const [subtopicId,  setSubtopicId]  = useState(existing?.subtopicId ?? '');
  const [objectives,  setObjectives]  = useState(existing?.objectives ?? '');
  const [activities,  setActivities]  = useState(existing?.activities ?? '');
  const [resources,   setResources]   = useState(existing?.resources ?? '');
  const [remarks,     setRemarks]     = useState(existing?.remarks ?? '');
  const [diffLow,     setDiffLow]     = useState(existing?.differentiation?.low ?? '');
  const [diffMid,     setDiffMid]     = useState(existing?.differentiation?.middle ?? '');
  const [diffHigh,    setDiffHigh]    = useState(existing?.differentiation?.high ?? '');
  const [assessment,  setAssessment]  = useState(existing?.assessment ?? '');
  const [homework,    setHomework]    = useState(existing?.homework ?? '');
  const [wentWell,    setWentWell]    = useState(existing?.reflection?.wentWell ?? '');
  const [betterIf,    setBetterIf]    = useState(existing?.reflection?.betterIf ?? '');
  const [improvement, setImprovement] = useState(existing?.reflection?.improvement ?? '');
  const [customValues, setCustomValues] = useState(() =>
    Object.fromEntries((existing?.customFields ?? []).map(f => [f.key, f.value]))
  );
  const [error, setError] = useState('');

  const { data: topicsResp, isLoading: topicsLoading } = useQuery({
    queryKey: ['lessons', 'topics', subjectId, classId],
    queryFn:  () => lessonsApi.topics.list({ subjectId, classId }),
    staleTime: 60_000,
  });
  const topics = topicsResp?.data ?? [];
  const selectedTopic = topics.find(t => t.id === topicId);
  const subtopics = selectedTopic?.subtopics ?? [];

  // Per-school field customization — which builtins show/are required, what
  // they're labeled, and any extra fields this school added. Falls back to
  // BUILTIN_FIELDS' own defaults (all enabled, none required) while loading
  // so the form is still usable the instant it opens.
  const { data: templateResp } = useQuery({
    queryKey: ['lessons', 'template'],
    queryFn:  () => lessonsApi.template.get(),
    staleTime: 30_000,
  });
  const templateFields = templateResp?.data?.fields ?? [];
  const fieldsByKey = Object.fromEntries(templateFields.map(f => [f.key, f]));
  const isOn = (key) => fieldsByKey[key]?.enabled ?? true;
  const label = (key, fallback) => fieldsByKey[key]?.label || fallback;
  const isRequired = (key) => !!fieldsByKey[key]?.required;
  const customFieldDefs = templateFields.filter(f => !f.builtin && f.enabled);

  const mutation = useMutation({
    mutationFn: (data) => isEdit ? lessonsApi.plans.update(existing.id, data) : lessonsApi.plans.create(data),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['lessons', 'plans', classId, subjectId, streamId ?? ''] });
      qc.invalidateQueries({ queryKey: ['lessons', 'week-status'] });
      onSaved();
    },
    onError: (err) => setError(err?.message ?? 'Failed to save lesson plan'),
  });

  function submit() {
    if (!date)    { setError('Date is required'); return; }
    if (!topicId) { setError('Pick a topic for this lesson'); return; }
    const REQUIRED_CHECK = [
      ['objectives', objectives], ['activities', activities], ['resources', resources], ['remarks', remarks],
      ['diff_low', diffLow], ['diff_middle', diffMid], ['diff_high', diffHigh],
      ['assessment', assessment], ['homework', homework],
      ['reflection_went_well', wentWell], ['reflection_better_if', betterIf], ['reflection_improvement', improvement],
    ];
    for (const [key, val] of REQUIRED_CHECK) {
      if (isOn(key) && isRequired(key) && !val.trim()) {
        setError(`"${label(key, key)}" is required`);
        return;
      }
    }
    for (const f of customFieldDefs) {
      if (f.required && !(customValues[f.key] ?? '').trim()) {
        setError(`"${f.label}" is required`);
        return;
      }
    }

    // Custom fields: current enabled ones from the form, plus any
    // previously-saved custom values whose field no longer appears in the
    // (possibly since-changed) template — never silently drop data just
    // because a school disabled or removed that field later.
    const currentKeys = new Set(customFieldDefs.map(f => f.key));
    const orphaned = (existing?.customFields ?? []).filter(f => !currentKeys.has(f.key));
    const customFields = [
      ...customFieldDefs.map(f => ({ key: f.key, label: f.label, value: customValues[f.key] ?? '' })),
      ...orphaned,
    ];

    mutation.mutate({
      classId, subjectId, ...(streamId ? { streamId } : {}),
      date, topicId, subtopicId: subtopicId || undefined,
      objectives, activities, resources, remarks,
      differentiation: { low: diffLow, middle: diffMid, high: diffHigh },
      assessment, homework,
      reflection: { wentWell, betterIf, improvement },
      customFields,
    });
  }

  return (
    <>
      <div className="fixed inset-0 bg-slate-900/30 backdrop-blur-sm z-40" onClick={onClose} />
      <div className="fixed right-0 top-0 h-full w-full max-w-xl bg-white shadow-2xl z-50 flex flex-col">
        <div className="flex items-center justify-between px-6 py-5 border-b border-slate-100 shrink-0">
          <div>
            <h2 className="text-sm font-semibold text-slate-900">{readOnly ? 'Lesson Plan' : isEdit ? 'Edit Lesson Plan' : 'New Lesson Plan'}</h2>
            <p className="text-xs text-slate-400 mt-0.5">{subjectName} · {className}{streamName ? ` · ${streamName}` : ''}</p>
          </div>
          <button onClick={onClose} className="p-1 rounded-lg text-slate-400 hover:text-slate-600 hover:bg-slate-100"><X size={18} /></button>
        </div>

        {/* readOnly: the whole form is one disabled fieldset, so every input,
            select and button inside it is inert without touching each field. */}
        <fieldset disabled={readOnly} className="flex-1 min-h-0 overflow-y-auto px-6 py-5 space-y-5">
          {error && (
            <div className="flex items-center gap-2 bg-red-50 text-red-700 text-sm px-3 py-2 rounded-lg border border-red-200">
              <AlertTriangle size={14} className="shrink-0" />{error}
            </div>
          )}

          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1.5">Date *</label>
            <input
              type="date" value={date} onChange={e => setDate(e.target.value)}
              className="w-full text-sm px-3 py-2 border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-slate-900/10"
            />
          </div>

          {topicsLoading ? (
            <div className="flex justify-center py-6"><Loader2 className="animate-spin text-indigo-400" size={18} /></div>
          ) : topics.length === 0 ? (
            <div className="text-center py-8 bg-amber-50 border border-amber-200 rounded-lg px-4">
              <AlertTriangle size={20} className="mx-auto mb-2 text-amber-500" />
              <p className="text-sm font-medium text-amber-800">No topics yet for {subjectName}</p>
              <p className="text-xs text-amber-700 mt-1">Add topics under the "Topics & Coverage" tab before planning a lesson — a lesson plan always points at a real syllabus topic.</p>
            </div>
          ) : (
            <>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1.5">Topic *</label>
                <select
                  value={topicId} onChange={e => { setTopicId(e.target.value); setSubtopicId(''); }}
                  className="w-full text-sm px-3 py-2 border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-slate-900/10 bg-white"
                >
                  <option value="">Select a topic…</option>
                  {topics.map(t => <option key={t.id} value={t.id}>{t.title}</option>)}
                </select>
              </div>
              {subtopics.length > 0 && (
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1.5">Subtopic (optional)</label>
                  <select
                    value={subtopicId} onChange={e => setSubtopicId(e.target.value)}
                    className="w-full text-sm px-3 py-2 border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-slate-900/10 bg-white"
                  >
                    <option value="">— whole topic —</option>
                    {subtopics.map(st => <option key={st.id} value={st.id}>{st.title}</option>)}
                  </select>
                </div>
              )}
            </>
          )}

          {isOn('objectives') && <LessonPlanField label={label('objectives', 'Lesson Objectives')} required={isRequired('objectives')} value={objectives} onChange={setObjectives} rows={2} maxLength={LESSON_FIELD_LIMITS.objectives} placeholder="By the end of the lesson, learners should be able to…" />}
          {isOn('activities') && <LessonPlanField label={label('activities', 'Learning Activities')} required={isRequired('activities')} value={activities} onChange={setActivities} rows={3} maxLength={LESSON_FIELD_LIMITS.activities} placeholder="Introduction, main activity, plenary…" />}
          {isOn('resources')  && <LessonPlanField label={label('resources', 'Resources / References')} required={isRequired('resources')} value={resources}  onChange={setResources}  rows={2} maxLength={LESSON_FIELD_LIMITS.resources} />}
          {isOn('remarks')    && <LessonPlanField label={label('remarks', 'Remarks')} required={isRequired('remarks')} value={remarks}    onChange={setRemarks}    rows={2} maxLength={LESSON_FIELD_LIMITS.remarks} />}

          {(isOn('diff_low') || isOn('diff_middle') || isOn('diff_high')) && (
            <div>
              <p className="text-xs font-semibold text-slate-500 uppercase tracking-wide mb-2">Differentiation</p>
              <div className="grid grid-cols-1 gap-3">
                {isOn('diff_low')    && <LessonPlanField label={label('diff_low', 'Low Ability')} required={isRequired('diff_low')} value={diffLow}  onChange={setDiffLow}  rows={2} maxLength={LESSON_FIELD_LIMITS.diff_low} />}
                {isOn('diff_middle') && <LessonPlanField label={label('diff_middle', 'Middle Ability')} required={isRequired('diff_middle')} value={diffMid}  onChange={setDiffMid}  rows={2} maxLength={LESSON_FIELD_LIMITS.diff_middle} />}
                {isOn('diff_high')   && <LessonPlanField label={label('diff_high', 'High Ability')} required={isRequired('diff_high')} value={diffHigh} onChange={setDiffHigh} rows={2} maxLength={LESSON_FIELD_LIMITS.diff_high} />}
              </div>
            </div>
          )}

          {isOn('assessment') && <LessonPlanField label={label('assessment', 'Assessment & Evaluation')} required={isRequired('assessment')} value={assessment} onChange={setAssessment} rows={2} maxLength={LESSON_FIELD_LIMITS.assessment} />}
          {isOn('homework')   && <LessonPlanField label={label('homework', 'Lesson / Week Assignment')} required={isRequired('homework')} value={homework}  onChange={setHomework}   rows={2} maxLength={LESSON_FIELD_LIMITS.homework} placeholder="Homework or follow-up task" />}

          {customFieldDefs.map(f => (
            <LessonPlanField key={f.key} label={f.label} required={f.required} value={customValues[f.key] ?? ''} onChange={(v) => setCustomValues(prev => ({ ...prev, [f.key]: v }))} rows={2} maxLength={LESSON_FIELD_LIMITS.custom} />
          ))}

          {(isOn('reflection_went_well') || isOn('reflection_better_if') || isOn('reflection_improvement')) && (
            <div>
              <p className="text-xs font-semibold text-slate-500 uppercase tracking-wide mb-2">Reflection <span className="normal-case font-normal text-slate-400">— fill in after teaching this lesson</span></p>
              <div className="grid grid-cols-1 gap-3">
                {isOn('reflection_went_well')   && <LessonPlanField label={label('reflection_went_well', 'What went well')} required={isRequired('reflection_went_well')} value={wentWell}    onChange={setWentWell}    rows={2} maxLength={LESSON_FIELD_LIMITS.reflection_went_well} />}
                {isOn('reflection_better_if')   && <LessonPlanField label={label('reflection_better_if', 'Even better if')} required={isRequired('reflection_better_if')} value={betterIf}    onChange={setBetterIf}    rows={2} maxLength={LESSON_FIELD_LIMITS.reflection_better_if} />}
                {isOn('reflection_improvement') && <LessonPlanField label={label('reflection_improvement', 'Areas for improvement')} required={isRequired('reflection_improvement')} value={improvement} onChange={setImprovement} maxLength={LESSON_FIELD_LIMITS.reflection_improvement} rows={2} />}
              </div>
            </div>
          )}
        </fieldset>

        <div className="flex items-center justify-end gap-2 px-6 py-4 border-t border-slate-100 shrink-0">
          <button onClick={onClose} className="px-4 py-2 text-sm text-slate-600 hover:bg-slate-50 rounded-lg">{readOnly ? 'Close' : 'Cancel'}</button>
          {!readOnly && (
            <button
              onClick={submit} disabled={mutation.isPending || topics.length === 0}
              className="flex items-center gap-1.5 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white text-sm font-medium px-4 py-2 rounded-lg"
            >
              {mutation.isPending ? <Loader2 size={14} className="animate-spin" /> : <Check size={14} />}
              {isEdit ? 'Save Changes' : 'Save Lesson Plan'}
            </button>
          )}
        </div>
      </div>
    </>
  );
}

/* ── Lesson plan row (list item) ──────────────────────────────── */
function LessonPlanRow({ plan, onEdit, onDelete, readOnly = false, canDelete = true }) {
  const hasReflection = plan.reflection && (plan.reflection.wentWell || plan.reflection.betterIf || plan.reflection.improvement);
  return (
    <div className="bg-white border border-slate-200 rounded-xl p-4 flex items-start justify-between gap-3">
      <div className="flex-1 min-w-0">
        <div className="flex items-center gap-2 flex-wrap">
          <span className="text-xs font-semibold text-indigo-600">
            {new Date(`${plan.date}T00:00:00`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' })}
          </span>
          {hasReflection ? (
            <span className="text-[10px] font-medium text-emerald-700 bg-emerald-50 border border-emerald-200 px-1.5 py-0.5 rounded-full">Reflected</span>
          ) : (
            <span className="text-[10px] font-medium text-slate-500 bg-slate-50 border border-slate-200 px-1.5 py-0.5 rounded-full">Reflection pending</span>
          )}
        </div>
        <h4 className="text-sm font-semibold text-slate-800 mt-1">
          {plan.topicTitle}{plan.subtopicTitle ? ` — ${plan.subtopicTitle}` : ''}
        </h4>
        {plan.objectives && <p className="text-xs text-slate-500 mt-0.5 line-clamp-2">{plan.objectives}</p>}
      </div>
      <div className="flex items-center gap-1 shrink-0">
        <a
          href={undefined} onClick={(e) => { e.preventDefault(); lessonsApi.plans.pdf(plan.id); }}
          title="Print / export" className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 cursor-pointer"
        ><Printer size={14} /></a>
        {readOnly ? (
          <button onClick={() => onEdit(plan)} title="View" className="p-1.5 rounded-lg text-slate-400 hover:text-indigo-600 hover:bg-indigo-50"><Eye size={14} /></button>
        ) : (
          <>
            <button onClick={() => onEdit(plan)} title="Edit" className="p-1.5 rounded-lg text-slate-400 hover:text-indigo-600 hover:bg-indigo-50"><Pencil size={14} /></button>
            {canDelete && <button onClick={() => onDelete(plan)} title="Delete" className="p-1.5 rounded-lg text-slate-400 hover:text-red-500 hover:bg-red-50"><Trash2 size={14} /></button>}
          </>
        )}
      </div>
    </div>
  );
}

/* ── Shareable plans banner — colleague's plan(s) for this class+subject ──
   Invisible whenever there's nothing to offer: sharing off at the school
   level, or no colleague has a plan for this class+subject yet — the
   backend already returns [] for both cases (GET /plans/shareable), so
   this never needs its own "is sharing enabled" check. Copying calls the
   dedicated POST /plans/:id/copy — a one-click adoption, not a form
   prefill, since a colleague's plan may be an imported one with no
   syllabus topicId at all (this page's manual create form requires
   picking a real topic; copying bypasses that entirely, same as the
   server route does). The resulting copy can be opened for editing
   afterward like any other plan. */
function ShareablePlansBanner({ classId, subjectId, streamId, onCopied }) {
  const qc = useQueryClient();
  const [copyingId, setCopyingId] = useState(null);
  const [toast, setToast] = useState('');

  const { data: resp } = useQuery({
    queryKey: ['lessons', 'plans', 'shareable', classId, subjectId],
    queryFn:  () => lessonsApi.shareablePlans({ classId, subjectId }),
    staleTime: 30_000,
  });
  const shareable = resp?.data ?? [];

  const copyMutation = useMutation({
    mutationFn: (plan) => lessonsApi.copyPlan(plan.id, streamId ? { targetStreamId: streamId } : {}),
    onMutate: (plan) => setCopyingId(plan.id),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['lessons', 'plans', classId, subjectId, streamId ?? ''] });
      qc.invalidateQueries({ queryKey: ['lessons', 'week-status'] });
      setToast('Copied — you can now review and edit it as your own.');
      setTimeout(() => setToast(''), 3000);
      onCopied?.();
    },
    onError: (err) => setToast(err?.message ?? 'Failed to copy this plan'),
    onSettled: () => setCopyingId(null),
  });

  if (!shareable.length) return null;

  return (
    <div className="bg-indigo-50 border border-indigo-200 rounded-xl p-4">
      <div className="flex items-center gap-1.5 text-xs font-semibold text-indigo-800">
        <Copy size={13} />
        {shareable.length} colleague plan{shareable.length !== 1 ? 's' : ''} available to copy for this class &amp; subject
      </div>
      <div className="space-y-2 mt-2">
        {shareable.map(plan => (
          <div key={plan.id} className="flex items-center gap-3 bg-white border border-indigo-100 rounded-lg px-3 py-2">
            <div className="flex-1 min-w-0">
              <p className="text-xs font-medium text-slate-800 truncate">
                {plan.topicTitle || 'Untitled lesson'}{plan.subtopicTitle ? ` — ${plan.subtopicTitle}` : ''}
              </p>
              <p className="text-[11px] text-slate-400 mt-0.5">
                {plan.teacherName}{plan.streamName ? ` · ${plan.streamName}` : ''} · {new Date(`${plan.date}T00:00:00`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })}
              </p>
            </div>
            <button
              onClick={() => copyMutation.mutate(plan)}
              disabled={copyingId === plan.id}
              className="flex items-center gap-1 text-xs font-medium bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white px-2.5 py-1.5 rounded-lg shrink-0"
            >
              {copyingId === plan.id ? <Loader2 size={12} className="animate-spin" /> : <Copy size={12} />}
              Copy
            </button>
          </div>
        ))}
      </div>
      {toast && <p className="text-xs text-indigo-700 mt-2">{toast}</p>}
    </div>
  );
}

function ImportStatusBadge({ status }) {
  const map = {
    ready:     { label: 'Ready',            className: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
    duplicate: { label: 'Already imported', className: 'bg-slate-100 text-slate-500 border-slate-200' },
    conflict:  { label: 'Conflict',         className: 'bg-amber-50 text-amber-700 border-amber-200' },
    invalid:   { label: 'Invalid',          className: 'bg-red-50 text-red-700 border-red-200' },
  };
  const cfg = map[status] ?? map.invalid;
  return <span className={`text-[10px] font-semibold px-2 py-0.5 rounded-full border shrink-0 ${cfg.className}`}>{cfg.label}</span>;
}

/* ── Import Lesson Plans (.docx / .csv) — preview then explicit commit ──
   Teacher/class/subject/stream are already fixed by the drill-down this
   opens from — never inferred from the document. Reading the file (POST
   .../import/preview) NEVER creates anything; only "Import N Lessons"
   (POST .../import/commit) does, and only for the rows still checked —
   default-checked is "ready" only, so a duplicate/conflict/invalid row
   needs a deliberate opt-in, never an accidental include. */
function ImportSlideOver({ classId, className, subjectId, subjectName, streamId, streamName, onClose, onDone }) {
  const { academicYearId: currentYearId, termId: currentTermId } = useCurrentAcademicPeriod();
  const [academicYearId, setAcademicYearId] = useState('');
  const [termId, setTermId] = useState('');
  const [file, setFile] = useState(null);
  const [step, setStep] = useState('select'); // select | preview | result
  const [previewData, setPreviewData] = useState(null);
  const [checkedRows, setCheckedRows] = useState({});
  const [error, setError] = useState('');
  const [result, setResult] = useState(null);

  const { data: yearsResp } = useQuery({
    queryKey: ['academic-config', 'years'],
    queryFn:  () => academicConfigApi.years.list(),
    staleTime: 5 * 60_000,
  });
  const years = yearsResp?.data ?? [];

  useEffect(() => { if (!academicYearId && currentYearId) setAcademicYearId(currentYearId); }, [currentYearId, academicYearId]);
  useEffect(() => { if (!termId && currentTermId) setTermId(currentTermId); }, [currentTermId, termId]);

  const selectedYear = years.find(y => y.id === academicYearId);
  const terms = selectedYear?.terms ?? [];

  const previewMutation = useMutation({
    mutationFn: () => {
      const isCsv = file.name.toLowerCase().endsWith('.csv');
      const contentType = isCsv ? 'text/csv' : lessonsApi.import.DOCX_MIME;
      return lessonsApi.import.preview(file, contentType, {
        classId, subjectId, academicYearId, termId,
        ...(streamId ? { streamIds: streamId } : {}),
      });
    },
    onSuccess: (r) => {
      setPreviewData(r.data);
      const initialChecks = {};
      r.data.rows.forEach(row => { initialChecks[row.sourceRowRef] = row.status === 'ready'; });
      setCheckedRows(initialChecks);
      setStep('preview');
    },
    onError: (err) => setError(err?.message ?? 'Failed to read this file'),
  });

  const commitMutation = useMutation({
    mutationFn: () => {
      const rows = previewData.rows.filter(r => checkedRows[r.sourceRowRef]);
      return lessonsApi.import.commit({ batchId: previewData.batchId, sourceFileName: file.name, classId, subjectId, academicYearId, termId, rows });
    },
    onSuccess: (r) => { setResult(r.data); setStep('result'); },
    onError: (err) => setError(err?.message ?? 'Failed to import'),
  });

  function handlePreview() {
    setError('');
    if (!file) { setError('Choose a .docx or .csv file first.'); return; }
    // Real incident: a teacher dragged in a .pdf — the file picker's
    // accept=".docx,.csv" is only a hint (drag-and-drop and "All Files"
    // ignore it), and this used to assume "not .csv" meant ".docx",
    // sending the PDF's bytes with the docx Content-Type straight to the
    // server, which then failed to unzip it and returned a bare 500 with
    // no useful message. Reject anything that isn't actually one of the
    // two supported extensions before it's ever sent.
    const name = file.name.toLowerCase();
    if (!name.endsWith('.docx') && !name.endsWith('.csv')) {
      setError(`"${file.name}" isn't a .docx or .csv file. Convert or re-save it as one of those before uploading.`);
      return;
    }
    if (!academicYearId || !termId) { setError('Pick the academic year and term this document is for.'); return; }
    previewMutation.mutate();
  }

  const checkedCount = Object.values(checkedRows).filter(Boolean).length;

  return (
    <>
      <div className="fixed inset-0 bg-slate-900/30 backdrop-blur-sm z-40" onClick={onClose} />
      <div className="fixed right-0 top-0 h-full w-full max-w-2xl bg-white shadow-2xl z-50 flex flex-col">
        <div className="flex items-center justify-between px-6 py-5 border-b border-slate-100 shrink-0">
          <div>
            <h2 className="text-sm font-semibold text-slate-900">Import Lesson Plans</h2>
            <p className="text-xs text-slate-400 mt-0.5">{subjectName} · {className}{streamName ? ` · ${streamName}` : ''}</p>
          </div>
          <button onClick={onClose} className="p-1 rounded-lg text-slate-400 hover:text-slate-600 hover:bg-slate-100"><X size={18} /></button>
        </div>

        <div className="flex-1 overflow-y-auto px-6 py-5 space-y-5">
          {error && (
            <div className="flex items-center gap-2 bg-red-50 text-red-700 text-sm px-3 py-2 rounded-lg border border-red-200">
              <AlertTriangle size={14} className="shrink-0" />{error}
            </div>
          )}

          {step === 'select' && (
            <>
              <p className="text-xs text-slate-500">
                Upload a completed term document (.docx, your school's usual layout) or a .csv — one lesson per row/block. Nothing is created yet; you'll review every lesson on the next screen before anything is saved.
              </p>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1.5">Academic Year</label>
                  <select value={academicYearId} onChange={e => { setAcademicYearId(e.target.value); setTermId(''); }} className="w-full text-sm px-3 py-2 border border-slate-200 rounded-lg bg-white">
                    <option value="">Select…</option>
                    {years.map(y => <option key={y.id} value={y.id}>{y.name}</option>)}
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1.5">Term</label>
                  <select value={termId} onChange={e => setTermId(e.target.value)} disabled={!terms.length} className="w-full text-sm px-3 py-2 border border-slate-200 rounded-lg bg-white disabled:bg-slate-50">
                    <option value="">Select…</option>
                    {terms.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}
                  </select>
                </div>
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1.5">Document</label>
                <label className="flex flex-col items-center justify-center gap-2 border-2 border-dashed border-slate-200 rounded-lg py-8 cursor-pointer hover:bg-slate-50">
                  <Upload size={20} className="text-slate-400" />
                  <span className="text-sm text-slate-600">{file ? file.name : 'Click to choose a .docx or .csv file'}</span>
                  <input type="file" accept=".docx,.csv" className="hidden" onChange={e => setFile(e.target.files?.[0] ?? null)} />
                </label>
              </div>
            </>
          )}

          {step === 'preview' && previewData && (
            <>
              <div className="flex flex-wrap gap-2 text-xs">
                <span className="px-2 py-1 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200">{previewData.summary.ready ?? 0} ready</span>
                {previewData.summary.duplicate > 0 && <span className="px-2 py-1 rounded-full bg-slate-100 text-slate-500 border border-slate-200">{previewData.summary.duplicate} already imported</span>}
                {previewData.summary.conflict > 0 && <span className="px-2 py-1 rounded-full bg-amber-50 text-amber-700 border border-amber-200">{previewData.summary.conflict} conflicts</span>}
                {previewData.summary.invalid > 0 && <span className="px-2 py-1 rounded-full bg-red-50 text-red-700 border border-red-200">{previewData.summary.invalid} invalid</span>}
              </div>
              {previewData.warnings?.length > 0 && (
                <div className="bg-amber-50 border border-amber-200 rounded-lg px-3 py-2 text-xs text-amber-800 space-y-1">
                  {previewData.warnings.map((w, i) => <p key={i}>{w}</p>)}
                </div>
              )}
              <div className="space-y-2">
                {previewData.rows.map(row => (
                  <div key={row.sourceRowRef} className={`border rounded-lg px-3 py-2 ${row.status === 'invalid' ? 'border-red-100 bg-red-50/50' : 'border-slate-200'}`}>
                    <div className="flex items-start gap-2">
                      <input
                        type="checkbox"
                        checked={!!checkedRows[row.sourceRowRef]}
                        disabled={row.status === 'invalid' || row.status === 'duplicate'}
                        onChange={e => setCheckedRows(prev => ({ ...prev, [row.sourceRowRef]: e.target.checked }))}
                        className="mt-0.5 rounded border-slate-300"
                      />
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          <p className="text-xs font-medium text-slate-800">{row.date || '(no date)'} — {row.topicTitle || 'Untitled'}{row.subtopicTitle ? ` — ${row.subtopicTitle}` : ''}</p>
                          <ImportStatusBadge status={row.status} />
                        </div>
                        {row.error && <p className="text-[11px] text-red-600 mt-0.5">{row.error}</p>}
                        {row.status === 'conflict' && <p className="text-[11px] text-amber-700 mt-0.5">An existing plan for this date has different content — review before including this one.</p>}
                        {row.objectives && <p className="text-[11px] text-slate-500 mt-1 line-clamp-2">{row.objectives}</p>}
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </>
          )}

          {step === 'result' && result && (
            <div className="text-center py-8">
              <CheckCircle2 size={32} className="mx-auto mb-3 text-emerald-500" />
              <p className="text-sm font-semibold text-slate-800">{result.created.length} lesson plan{result.created.length !== 1 ? 's' : ''} created</p>
              <p className="text-xs text-slate-500 mt-1">
                {result.skippedDuplicate.length > 0 && `${result.skippedDuplicate.length} already imported (skipped). `}
                {result.conflicts.length > 0 && `${result.conflicts.length} conflict${result.conflicts.length !== 1 ? 's' : ''} left for manual review. `}
                {result.invalid.length > 0 && `${result.invalid.length} invalid.`}
              </p>
            </div>
          )}
        </div>

        <div className="px-6 py-4 border-t border-slate-100 shrink-0 flex justify-end gap-2">
          {step === 'select' && (
            <button onClick={handlePreview} disabled={previewMutation.isPending} className="flex items-center gap-1.5 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white text-sm font-medium px-4 py-2 rounded-lg">
              {previewMutation.isPending ? <Loader2 size={14} className="animate-spin" /> : <FileText size={14} />}
              Read Document
            </button>
          )}
          {step === 'preview' && (
            <>
              <button onClick={() => setStep('select')} className="text-sm font-medium text-slate-600 px-4 py-2 rounded-lg hover:bg-slate-50">Back</button>
              <button onClick={() => commitMutation.mutate()} disabled={commitMutation.isPending || checkedCount === 0} className="flex items-center gap-1.5 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white text-sm font-medium px-4 py-2 rounded-lg">
                {commitMutation.isPending ? <Loader2 size={14} className="animate-spin" /> : <Check size={14} />}
                Import {checkedCount} Lesson{checkedCount !== 1 ? 's' : ''}
              </button>
            </>
          )}
          {step === 'result' && (
            <button onClick={onDone} className="bg-indigo-600 hover:bg-indigo-700 text-white text-sm font-medium px-4 py-2 rounded-lg">Done</button>
          )}
        </div>
      </div>
    </>
  );
}

/* ── Lesson Plans: drill-down for one class-subject[-stream] ──── */
function PlansDrillDown({ item, onBack, readOnly = false }) {
  const { classId, streamId, streamName, subjectId, subjectName, className } = item;
  const qc = useQueryClient();
  const [showSlider, setShowSlider] = useState(false);
  const [editing,    setEditing]    = useState(null);
  const [prefillDate, setPrefillDate] = useState(null);
  const [showImport, setShowImport] = useState(false);

  // lessons__import specifically (hasExplicitSubGrant, no coarse
  // lessons:create fallback) — bulk-creating many plans from a document
  // is a materially different action from authoring one through the
  // form, same reasoning as lessons__template. See moduleRegistry.js.
  const can  = useAuthStore(s => s.can.bind(s));
  const role = useAuthStore(s => s.session?.user?.role);
  const access        = useAccess();
  const canCreatePlan = !readOnly && access.row('lessons', 'create', 'create');
  const canEditPlan   = access.row('lessons', 'edit', 'update') || access.strict('lessons', 'plans_all', 'update');
  const canDeletePlan = access.row('lessons', 'delete', 'delete') || access.strict('lessons', 'plans_all', 'delete');
  const canImport = ['admin', 'superadmin', 'principal', 'deputy_principal', 'deputy', 'acting_deputy', 'head_of_school'].includes(role) || can('lessons__import', 'create');

  const { data: resp, isLoading } = useQuery({
    queryKey: ['lessons', 'plans', classId, subjectId, streamId ?? ''],
    queryFn:  () => lessonsApi.plans.list({ classId, subjectId, ...(streamId ? { streamId } : {}) }),
    staleTime: 30_000,
  });
  const plans = resp?.data ?? [];

  // Timetable-aware: which of THIS class-subject[-stream]'s real weekly
  // lessons don't have a plan yet — see lessons.js's GET /plans/week-status.
  const { data: weekResp } = useQuery({
    queryKey: ['lessons', 'week-status'],
    queryFn:  () => lessonsApi.plans.weekStatus(),
    staleTime: 5 * 60_000,
  });
  const weekUnplanned = (weekResp?.data?.unplanned ?? []).filter(u =>
    u.classId === classId && u.subjectId === subjectId && (u.streamId ?? null) === (streamId ?? null)
  );

  const deleteMutation = useMutation({
    mutationFn: (plan) => lessonsApi.plans.remove(plan.id),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['lessons', 'plans', classId, subjectId, streamId ?? ''] });
      qc.invalidateQueries({ queryKey: ['lessons', 'week-status'] });
    },
  });

  // Grouped by week (server computes weekStart from each plan's own date —
  // see lessons.js's _weekStartOf) so "plan a whole week" reads as one
  // visual group even though each lesson is its own saved record.
  const groups = useMemo(() => {
    const byWeek = {};
    plans.forEach(p => { (byWeek[p.weekStart ?? 'unscheduled'] ??= []).push(p); });
    return Object.entries(byWeek).sort((a, b) => b[0].localeCompare(a[0]));
  }, [plans]);

  return (
    <div className="space-y-4">
      <div className="flex items-start gap-3">
        <button onClick={onBack} className="mt-0.5 p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100">
          <ArrowLeft size={16} />
        </button>
        <div className="flex-1">
          <div className="flex items-center gap-2">
            <h2 className="text-base font-semibold text-slate-900">{subjectName}</h2>
            <span className="text-xs font-medium text-indigo-600 bg-indigo-50 border border-indigo-100 px-2 py-0.5 rounded-full">
              {className}{streamName ? ` · ${streamName}` : ''}
            </span>
          </div>
          <p className="text-xs text-slate-400 mt-0.5">{plans.length} lesson plan{plans.length !== 1 ? 's' : ''}</p>
        </div>
        {canImport && !readOnly && (
          <button
            onClick={() => setShowImport(true)}
            className="flex items-center gap-1.5 bg-white border border-slate-200 hover:bg-slate-50 text-slate-700 text-xs font-medium px-3 py-2 rounded-lg"
          >
            <Upload size={13} /> Import
          </button>
        )}
        {canCreatePlan && (
          <button
            onClick={() => { setEditing(null); setPrefillDate(null); setShowSlider(true); }}
            className="flex items-center gap-1.5 bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-medium px-3 py-2 rounded-lg"
          >
            <Plus size={13} /> New Lesson Plan
          </button>
        )}
      </div>

      {canCreatePlan && <ShareablePlansBanner classId={classId} subjectId={subjectId} streamId={streamId} />}

      {canCreatePlan && weekUnplanned.length > 0 && (
        <div className="bg-amber-50 border border-amber-200 rounded-xl p-4">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-amber-800">
            <AlertTriangle size={13} />
            {weekUnplanned.length} lesson{weekUnplanned.length !== 1 ? 's' : ''} on your timetable this week {weekUnplanned.length !== 1 ? "aren't" : "isn't"} planned yet
          </div>
          <div className="flex flex-wrap gap-2 mt-2">
            {weekUnplanned.map(u => (
              <button
                key={u.date}
                onClick={() => { setEditing(null); setPrefillDate(u.date); setShowSlider(true); }}
                className="flex items-center gap-1 text-xs bg-white border border-amber-300 text-amber-800 hover:bg-amber-100 px-2.5 py-1 rounded-full"
              >
                <Plus size={11} />
                {new Date(`${u.date}T00:00:00`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' })}
              </button>
            ))}
          </div>
        </div>
      )}

      {isLoading ? (
        <div className="flex justify-center py-12"><Loader2 className="animate-spin text-indigo-400" size={24} /></div>
      ) : plans.length === 0 ? (
        <div className="text-center py-12 text-slate-400">
          <NotebookPen size={32} className="mx-auto mb-2 opacity-30" />
          <p className="text-sm font-medium">No lesson plans yet</p>
          <p className="text-xs mt-1">Plan your first lesson for {subjectName} — you can add several at once for the week ahead.</p>
        </div>
      ) : (
        <div className="space-y-5">
          {groups.map(([weekStart, weekPlans]) => (
            <div key={weekStart}>
              <div className="flex items-center gap-1.5 mb-2 text-xs font-semibold text-slate-500 uppercase tracking-wide">
                <Calendar size={12} />
                {weekStart === 'unscheduled' ? 'Unscheduled' : `Week of ${new Date(`${weekStart}T00:00:00`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })}`}
              </div>
              <div className="space-y-2">
                {weekPlans.map(p => (
                  <LessonPlanRow
                    key={p.id}
                    plan={p}
                    readOnly={readOnly || !canEditPlan}
                    canDelete={canDeletePlan}
                    onEdit={(plan) => { setEditing(plan); setShowSlider(true); }}
                    onDelete={(plan) => { if (window.confirm('Delete this lesson plan?')) deleteMutation.mutate(plan); }}
                  />
                ))}
              </div>
            </div>
          ))}
        </div>
      )}

      {showSlider && (
        <LessonPlanSlideOver
          classId={classId} className={className} subjectId={subjectId} subjectName={subjectName}
          streamId={streamId} streamName={streamName}
          existing={editing} initialDate={prefillDate} readOnly={readOnly || (!!editing && !canEditPlan)}
          onClose={() => { setShowSlider(false); setEditing(null); setPrefillDate(null); }}
          onSaved={() => { setShowSlider(false); setEditing(null); setPrefillDate(null); }}
        />
      )}

      {showImport && (
        <ImportSlideOver
          classId={classId} className={className} subjectId={subjectId} subjectName={subjectName}
          streamId={streamId} streamName={streamName}
          onClose={() => setShowImport(false)}
          onDone={() => {
            setShowImport(false);
            qc.invalidateQueries({ queryKey: ['lessons', 'plans', classId, subjectId, streamId ?? ''] });
            qc.invalidateQueries({ queryKey: ['lessons', 'week-status'] });
          }}
        />
      )}
    </div>
  );
}

/* ── Lesson-plan class card — like ClassCard but shows "this week"
   planning status (from real timetable slots) instead of syllabus
   coverage %. Kept separate from ClassCard rather than overloading it
   with an optional prop: the two show fundamentally different metrics
   (coverage-to-date vs. this-week's plans) and Topics & Coverage's own
   card must stay completely unaffected by this feature. ─────────── */
function LessonPlanCard({ item, weekInfo, onClick }) {
  const { className, streamName, subjectName } = item;
  const required = weekInfo?.required ?? 0;
  const planned  = weekInfo?.planned ?? 0;
  const pct = required > 0 ? Math.round((planned / required) * 100) : null;
  const color = pct === null ? 'text-slate-300' : pct >= 100 ? 'text-emerald-600' : pct >= 50 ? 'text-amber-600' : 'text-red-500';
  return (
    <button
      onClick={onClick}
      className="bg-white border border-slate-200 rounded-xl p-5 hover:shadow-md hover:border-slate-300 transition-all text-left group"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex-1 min-w-0">
          <p className="text-xs font-semibold text-indigo-600 uppercase tracking-wide truncate">
            {className}{streamName ? ` · ${streamName}` : ''}
          </p>
          <h3 className="text-sm font-semibold text-slate-800 mt-0.5 truncate">{subjectName}</h3>
          <p className="text-xs text-slate-400 mt-1">
            {required > 0 ? `${planned} of ${required} lessons planned this week` : 'No timetable slots this week'}
          </p>
        </div>
        {pct !== null && (
          <div className="relative shrink-0">
            <ProgressRing pct={pct} size={60} stroke={5} />
            <span className={`absolute inset-0 flex items-center justify-center text-sm font-bold rotate-90 ${color}`}>
              {pct}%
            </span>
          </div>
        )}
      </div>
      <div className="flex items-center gap-1 mt-3 text-xs text-slate-400 group-hover:text-indigo-600 transition-colors">
        Plan lessons <ChevronRight size={12} />
      </div>
    </button>
  );
}

/* ── Teacher: Lesson Plans tab ─────────────────────────────────
   Same class-subject[-stream] picker as My Classes (myClasses()) —
   planning is per lesson per stream, so the picker has to resolve down
   to the exact same assignment granularity coverage already does.
   Enriched with real timetable-derived "this week" planning status
   (GET /plans/week-status) — the whole point of connecting Lesson Plans
   to Timetable: the system now knows how many lessons a week actually
   need planning, not just which classes exist. */
function LessonPlansTab() {
  const [drilldown, setDrilldown] = useState(null);

  const { data: resp, isLoading } = useQuery({
    queryKey: ['lessons', 'my-classes'],
    queryFn:  () => lessonsApi.myClasses(),
    staleTime: 60_000,
  });
  const items = resp?.data ?? [];

  const { data: weekResp } = useQuery({
    queryKey: ['lessons', 'week-status'],
    queryFn:  () => lessonsApi.plans.weekStatus(),
    staleTime: 5 * 60_000,
  });
  const week = weekResp?.data;
  const weekByKey = useMemo(() => {
    const map = {};
    (week?.assignments ?? []).forEach(a => { map[`${a.classId}__${a.subjectId}__${a.streamId ?? ''}`] = a; });
    return map;
  }, [week]);

  // week-status is deliberately timetable-derived, not teaching_assignments-
  // derived (see that route's own comment) — a real lesson on the teacher's
  // timetable must still show up here even if the assignment record behind
  // it is missing or drifted. That's correct for the REMINDER. It is NOT
  // correct for silently opening a create form that the server will then
  // reject: POST /plans' own ownership check IS teaching_assignments-based
  // (ScopeEngine), so a timetable-only entry can never actually be saved.
  // Checked against `items` — the same assignment-backed list this tab
  // already fetches — before the click is allowed to open anything, so the
  // dead-end (type content, submit, get blocked) never happens; the
  // reminder itself, and its "N of M planned" count, are untouched.
  const assignedKeys = useMemo(
    () => new Set(items.map(i => `${i.classId}__${i.subjectId}__${i.streamId ?? ''}`)),
    [items],
  );
  function isAssigned(u) {
    return assignedKeys.has(`${u.classId}__${u.subjectId}__${u.streamId ?? ''}`);
  }

  // Plan directly from the week-status reminder, bypassing the class-card
  // picker entirely — see quickPlan below for why this matters.
  const [quickPlan, setQuickPlan] = useState(null); // null | one entry from week.unplanned
  const [unassignedNotice, setUnassignedNotice] = useState(null); // null | one entry from week.unplanned

  if (drilldown) {
    return <PlansDrillDown item={drilldown} onBack={() => setDrilldown(null)} />;
  }

  if (isLoading) {
    return <div className="flex justify-center py-16"><Loader2 className="animate-spin text-indigo-400" size={24} /></div>;
  }

  if (!items.length && !(week?.totalRequired > 0)) {
    return (
      <div className="text-center py-16 text-slate-400">
        <GraduationCap size={36} className="mx-auto mb-3 opacity-30" />
        <p className="text-sm font-medium">No teaching assignments found</p>
        <p className="text-xs mt-1">Contact your administrator to set up your teaching assignments.</p>
      </div>
    );
  }

  return (
    <div>
      {week && week.totalRequired > 0 && (
        <div className="mb-4">
          <div className={`flex items-center gap-2 rounded-xl px-4 py-3 text-sm font-medium ${
            week.totalPlanned >= week.totalRequired
              ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
              : 'bg-amber-50 text-amber-800 border border-amber-200'
          }`}>
            {week.totalPlanned >= week.totalRequired ? <Check size={15} /> : <AlertTriangle size={15} />}
            {week.totalPlanned} of {week.totalRequired} lessons on your timetable planned this week
          </div>
          {/* Plan directly here, not just via the class cards below — a
              class-subject can be missing from "My Classes" (sourced from
              teaching_assignments) even though it's genuinely on this
              teacher's real timetable (a data-completeness gap between the
              two, not something this feature can silently paper over — see
              DEVELOPER_GUIDE.md §51/§52). Without this, a lesson the
              reminder correctly flags could be un-plannable through the UI
              at all. */}
          {week.unplanned.length > 0 && (
            <div className="flex flex-wrap gap-2 mt-2">
              {week.unplanned.map(u => (
                <button
                  key={`${u.classId}-${u.subjectId}-${u.streamId ?? ''}-${u.date}`}
                  onClick={() => (isAssigned(u) ? setQuickPlan(u) : setUnassignedNotice(u))}
                  title={isAssigned(u) ? undefined : "On your timetable, but there's no matching teaching assignment yet"}
                  className={`flex items-center gap-1 text-xs border px-2.5 py-1 rounded-full ${
                    isAssigned(u)
                      ? 'bg-white border-amber-300 text-amber-800 hover:bg-amber-100'
                      : 'bg-white border-slate-300 text-slate-500 hover:bg-slate-50'
                  }`}
                >
                  {isAssigned(u) ? <Plus size={11} /> : <AlertTriangle size={11} />}
                  {u.subjectName} · {new Date(`${u.date}T00:00:00`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' })}
                </button>
              ))}
            </div>
          )}
        </div>
      )}
      {items.length > 0 && (
        <>
          <p className="text-xs text-slate-500 mb-4">Tap a card to plan or review lessons for that class.</p>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
            {items.map(item => (
              <LessonPlanCard
                key={`${item.classId}-${item.subjectId}-${item.streamId ?? ''}`}
                item={item}
                weekInfo={weekByKey[`${item.classId}__${item.subjectId}__${item.streamId ?? ''}`]}
                onClick={() => setDrilldown(item)}
              />
            ))}
          </div>
        </>
      )}

      {quickPlan && isAssigned(quickPlan) && (
        <LessonPlanSlideOver
          classId={quickPlan.classId} className={quickPlan.className}
          subjectId={quickPlan.subjectId} subjectName={quickPlan.subjectName}
          streamId={quickPlan.streamId ?? undefined} streamName={quickPlan.streamName}
          initialDate={quickPlan.date}
          onClose={() => setQuickPlan(null)}
          onSaved={() => setQuickPlan(null)}
        />
      )}

      {unassignedNotice && (
        <>
          <div className="fixed inset-0 bg-slate-900/30 backdrop-blur-sm z-40" onClick={() => setUnassignedNotice(null)} />
          <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
            <div className="bg-white rounded-2xl shadow-2xl max-w-sm w-full p-6 text-center">
              <AlertTriangle size={28} className="mx-auto mb-3 text-amber-500" />
              <h3 className="text-sm font-semibold text-slate-900">No teaching assignment for this lesson</h3>
              <p className="text-xs text-slate-500 mt-2">
                {unassignedNotice.subjectName} · {unassignedNotice.className}{unassignedNotice.streamName ? ` · ${unassignedNotice.streamName}` : ''} is on your timetable, but you don't have a matching teaching assignment yet — the system can't let you save a lesson plan for it until that's set up. Ask your administrator to add it under Teaching Assignments.
              </p>
              <button
                onClick={() => setUnassignedNotice(null)}
                className="mt-4 bg-indigo-600 hover:bg-indigo-700 text-white text-sm font-medium px-4 py-2 rounded-lg"
              >
                Got it
              </button>
            </div>
          </div>
        </>
      )}
    </div>
  );
}

/* ── Admin: Overview tab ─────────────────────────────────────── */
/* Filters (v5.288.0): teacher, class, stream, subject and department narrow
   the table on screen, and Export downloads exactly what they select; no
   filter = the whole school. The same rules as the server
   (utils/coverage-report.js): a stream also shows the class's whole-class
   subjects; department is the subject's current department. Each list offers
   only values that exist with the other filters chosen. */
const NO_FILTERS = { teacherId: '', classId: '', streamId: '', subjectId: '', departmentId: '' };

function rowMatches(r, f, skip) {
  if (skip !== 'teacherId' && f.teacherId && r.teacherId !== f.teacherId) return false;
  if (skip !== 'classId' && f.classId && r.classId !== f.classId) return false;
  if (skip !== 'streamId' && f.streamId && r.streamId && r.streamId !== f.streamId) return false;
  if (skip !== 'subjectId' && f.subjectId && r.subjectId !== f.subjectId) return false;
  if (skip !== 'departmentId' && f.departmentId && r.departmentId !== f.departmentId) return false;
  return true;
}

function OverviewTab() {
  const [search, setSearch] = useState('');
  const [filters, setFilters] = useState(NO_FILTERS);
  // Opening a row shows the same topic list a teacher sees, read-only, so an
  // admin can check what teachers actually added (not only the progress %).
  const [drill, setDrill] = useState(null);
  const { isAdmin } = useRole();

  const { data: resp, isLoading } = useQuery({
    queryKey: ['lessons', 'summary'],
    queryFn:  () => lessonsApi.summary(),
    staleTime: 60_000,
  });

  const rows = resp?.data ?? [];

  const options = useMemo(() => {
    const collect = (key, idKey, nameKey, fallback) => {
      const m = new Map();
      rows.filter(r => rowMatches(r, filters, key)).forEach(r => {
        if (r[idKey] && !m.has(r[idKey])) m.set(r[idKey], { id: r[idKey], name: r[nameKey] || fallback });
      });
      return [...m.values()].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    };
    return {
      teachers:    collect('teacherId', 'teacherId', 'teacherName', '(no name)'),
      classes:     collect('classId', 'classId', 'className', '(class not found)'),
      streams:     filters.classId ? collect('streamId', 'streamId', 'streamName', '(no name)') : [],
      subjects:    collect('subjectId', 'subjectId', 'subjectName', '(no name)'),
      departments: collect('departmentId', 'departmentId', 'departmentName', '(department not found)'),
    };
  }, [rows, filters]);

  const filteredByFilters = useMemo(() => rows.filter(r => rowMatches(r, filters)), [rows, filters]);
  const filtered = useMemo(() => {
    if (!search) return filteredByFilters;
    const s = search.toLowerCase();
    return filteredByFilters.filter(r =>
      r.teacherName?.toLowerCase().includes(s) ||
      r.className?.toLowerCase().includes(s) ||
      r.streamName?.toLowerCase().includes(s) ||
      r.subjectName?.toLowerCase().includes(s) ||
      r.departmentName?.toLowerCase().includes(s)
    );
  }, [filteredByFilters, search]);

  const totals = useMemo(() => {
    const total = filtered.reduce((n, r) => n + r.totalItems, 0);
    const covered = filtered.reduce((n, r) => n + r.coveredItems, 0);
    return { total, covered, pct: total ? Math.round((covered / total) * 100) : 0 };
  }, [filtered]);

  const setFilter = (key, value) => setFilters(f => ({ ...f, [key]: value, ...(key === 'classId' ? { streamId: '' } : {}) }));
  const anyFilter = Object.values(filters).some(Boolean);

  function pctBadge(pct) {
    if (pct >= 80) return 'bg-emerald-50 text-emerald-700 border-emerald-200';
    if (pct >= 50) return 'bg-amber-50 text-amber-700 border-amber-200';
    return 'bg-red-50 text-red-700 border-red-200';
  }

  if (drill) {
    return drill.view === 'plans'
      ? <PlansDrillDown item={drill.item} onBack={() => setDrill(null)} readOnly />
      : <DrillDown item={drill.item} onBack={() => setDrill(null)} canManage={false} />;
  }

  const sel = 'text-sm px-3 py-2 border border-slate-200 rounded-lg bg-white min-w-[10rem] max-w-[14rem]';
  const filter = (label, k, list, all) => (
    <label className="flex flex-col gap-1 text-xs text-slate-500">
      {label}
      <select value={filters[k]} onChange={e => setFilter(k, e.target.value)} className={sel}>
        <option value="">{all}</option>
        {list.map(o => <option key={o.id} value={o.id}>{o.name}</option>)}
      </select>
    </label>
  );

  return (
    <div className="space-y-4">
      {rows.length > 0 && (
        <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-3">
          <div className="flex flex-wrap items-end gap-2">
            {filter('Department', 'departmentId', options.departments, 'All departments')}
            {filter('Class', 'classId', options.classes, 'All classes')}
            {filters.classId && options.streams.length > 0 && filter('Stream', 'streamId', options.streams, 'All streams')}
            {filter('Subject', 'subjectId', options.subjects, 'All subjects')}
            {filter('Teacher', 'teacherId', options.teachers, 'All teachers')}
            {anyFilter && (
              <button type="button" onClick={() => setFilters(NO_FILTERS)} className="text-xs font-medium text-indigo-600 hover:text-indigo-800 px-2 py-2">
                Clear filters
              </button>
            )}
          </div>
          {filters.streamId && <p className="text-[11px] text-slate-400">A stream also shows the subjects taught to the whole class.</p>}
          <CoverageExport filters={filters} count={filteredByFilters.length} />
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="relative w-full max-w-sm">
          <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
          <input
            value={search} onChange={e => setSearch(e.target.value)}
            placeholder="Search teacher, class, subject or department…"
            className="w-full text-sm pl-9 pr-3 py-2 border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-slate-900/10"
          />
        </div>
        {filtered.length > 0 && (
          <p className="text-xs text-slate-500">
            {filtered.length} of {rows.length} rows · <span className="font-semibold text-slate-700">{totals.covered} of {totals.total} items covered{totals.total ? ` (${totals.pct}%)` : ''}</span>
          </p>
        )}
      </div>

      {isLoading ? (
        <div className="flex justify-center py-12"><Loader2 className="animate-spin text-indigo-400" size={24} /></div>
      ) : filtered.length === 0 ? (
        <div className="text-center py-12 text-slate-400">
          <Users size={32} className="mx-auto mb-2 opacity-30" />
          <p className="text-sm font-medium">{rows.length === 0 ? 'No teaching assignments' : 'No matches'}</p>
        </div>
      ) : (
        <div className="bg-white border border-slate-200 rounded-xl overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="bg-slate-50 border-b border-slate-100">
                <th className="text-left px-4 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wide">Teacher</th>
                <th className="text-left px-4 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wide">Class</th>
                <th className="text-left px-4 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wide">Subject</th>
                <th className="text-left px-4 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wide">Department</th>
                <th className="text-left px-4 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wide">Coverage</th>
                <th className="text-right px-4 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wide">Progress</th>
                <th className="text-right px-4 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wide">Lesson plans</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-50">
              {filtered.map((r, i) => (
                <tr key={i} onClick={() => setDrill({ item: r, view: 'topics' })} className="hover:bg-slate-50/50 transition-colors cursor-pointer">
                  <td className="px-4 py-3 font-medium text-slate-800">{r.teacherName}</td>
                  <td className="px-4 py-3 text-slate-600">{r.className}{r.streamName ? ` · ${r.streamName}` : ''}</td>
                  <td className="px-4 py-3 text-slate-600">{r.subjectName}</td>
                  <td className="px-4 py-3 text-slate-500 text-xs">{r.departmentName || '—'}</td>
                  <td className="px-4 py-3 text-slate-500 text-xs">
                    {r.coveredItems}/{r.totalItems} items
                  </td>
                  <td className="px-4 py-3 text-right">
                    <div className="flex items-center justify-end gap-2">
                      <div className="w-20 h-1.5 bg-slate-100 rounded-full overflow-hidden">
                        <div
                          className={`h-full rounded-full transition-all ${r.pct >= 80 ? 'bg-emerald-400' : r.pct >= 50 ? 'bg-amber-400' : 'bg-indigo-400'}`}
                          style={{ width: `${r.pct}%` }}
                        />
                      </div>
                      <span className={`text-[11px] font-semibold px-1.5 py-0.5 rounded border ${pctBadge(r.pct)}`}>
                        {r.pct}%
                      </span>
                    </div>
                  </td>
                  <td className="px-4 py-3 text-right">
                    {/* stopPropagation: this button opens the plans, not the row's topics. */}
                    <button
                      onClick={(e) => { e.stopPropagation(); setDrill({ item: r, view: 'plans' }); }}
                      className="text-xs font-medium text-indigo-600 hover:text-indigo-800"
                    >
                      View plans
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {isAdmin && <TopicDiagnostic />}
    </div>
  );
}

/* ── Export coverage (v5.287.0, filters v5.288.0) ────────────────
   Downloads exactly what the Overview filters select (none = whole school),
   as PDF or a CSV that opens in Excel. The search box narrows the table only.
   Figures are the same as the table (GET /lessons/coverage-report). */
const PDF_TOPIC_ROWS = 150;   // same limit as the server

function CoverageExport({ filters, count }) {
  const [topics, setTopics] = useState(true);
  const [busy, setBusy]     = useState('');
  const [error, setError]   = useState('');
  const anyFilter = Object.values(filters).some(Boolean);
  const pdfTooBig = topics && count > PDF_TOPIC_ROWS;

  async function download(format) {
    setError('');
    setBusy(format);
    const params = { ...filters, topics: topics ? '1' : '', format };
    const stamp = new Date().toISOString().slice(0, 10);
    try {
      await lessonsApi.coverageReport(params, `lesson-coverage-${anyFilter ? 'filtered' : 'whole-school'}-${stamp}.${format}`);
    } catch (err) {
      setError(err?.message ?? 'Download failed');
    } finally {
      setBusy('');
    }
  }

  return (
    <div className="border-t border-slate-100 pt-3 space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <p className="text-xs text-slate-600 mr-1">
          <span className="font-semibold text-slate-800">Export</span> {anyFilter ? `what the filters show (${count} rows)` : `the whole school (${count} rows)`}
        </p>
        <label className="flex items-center gap-2 text-xs text-slate-600">
          <input type="checkbox" checked={topics} onChange={e => setTopics(e.target.checked)} />
          List every topic
        </label>
        <button type="button" disabled={!count || !!busy || pdfTooBig} onClick={() => download('pdf')}
          className="flex items-center gap-1.5 bg-slate-900 hover:bg-slate-800 disabled:opacity-40 text-white text-xs font-medium px-3 py-2 rounded-lg">
          {busy === 'pdf' ? <Loader2 size={13} className="animate-spin" /> : <FileText size={13} />} PDF
        </button>
        <button type="button" disabled={!count || !!busy} onClick={() => download('csv')}
          className="flex items-center gap-1.5 bg-white border border-slate-200 hover:bg-slate-50 disabled:opacity-40 text-slate-700 text-xs font-medium px-3 py-2 rounded-lg">
          {busy === 'csv' ? <Loader2 size={13} className="animate-spin" /> : <FileText size={13} />} Excel (CSV)
        </button>
      </div>
      {pdfTooBig && (
        <p className="text-[11px] text-amber-700">A PDF listing every topic can hold up to {PDF_TOPIC_ROWS} rows. Narrow the filters, untick List every topic, or use Excel (CSV).</p>
      )}
      <p className="text-[11px] text-slate-400">Exports follow the filters above; the search box narrows the table only.</p>
      {error && <p className="text-xs text-red-600">{error}</p>}
    </div>
  );
}

/* ── Topic diagnostic (admin, read-only) ─────────────────────────
   Shows where each syllabus topic was saved: its subject record, class and
   academic year. A class view shows a topic only when all three match, so
   this is how a topic that "disappeared" is traced. Changes nothing. */
function TopicDiagnostic() {
  const [open, setOpen]       = useState(false);
  const [subject, setSubject] = useState('science');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo]     = useState('');
  const [classId, setClassId]   = useState('');
  // Topics added on or after Saturday 3 Oct 2026 (Africa/Nairobi) are highlighted.
  const SINCE = new Date('2026-10-03T00:00:00+03:00');
  const filters = { subject, dateFrom, dateTo, classId };

  const { data: resp, isLoading, error } = useQuery({
    queryKey: ['lessons', 'topic-diagnostic', filters],
    queryFn:  () => lessonsApi.topics.diagnostic(filters),
    enabled:  open,
    staleTime: 0,
  });
  const d = resp?.data;

  // Class choices for topics saved before class scoping. Nothing is saved
  // until the admin presses Save; the server only fills topics that have no class.
  const [pending, setPending] = useState({});
  const [assignResult, setAssignResult] = useState(null);
  const qc = useQueryClient();
  const assignMutation = useMutation({
    mutationFn: (assignments) => lessonsApi.topics.assignClass({ assignments }),
    onSuccess: (r) => {
      setPending({});
      setAssignResult(r?.data ?? null);
      qc.invalidateQueries({ queryKey: ['lessons', 'topic-diagnostic'] });
    },
    onError: (err) => setAssignResult({ error: err?.message ?? 'Could not assign classes' }),
  });

  return (
    <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-3">
      <div className="flex items-center justify-between gap-3">
        <div>
          <p className="text-sm font-semibold text-slate-800">Topic diagnostic (read-only)</p>
          <p className="text-xs text-slate-500">Where each topic was saved: subject record, class and academic year.</p>
        </div>
        <button onClick={() => setOpen(o => !o)} className="text-xs font-medium text-indigo-600 hover:text-indigo-800">
          {open ? 'Hide' : 'Show'}
        </button>
      </div>

      {open && (
        <>
          <div className="flex flex-wrap items-end gap-2">
            <label className="flex flex-col gap-1 text-xs text-slate-500">
              Subject record name
              <input
                value={subject} onChange={e => setSubject(e.target.value)}
                placeholder="e.g. science"
                className="text-sm px-3 py-2 border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-slate-900/10 w-44"
              />
            </label>
            <label className="flex flex-col gap-1 text-xs text-slate-500">
              Added from
              <input type="date" value={dateFrom} onChange={e => setDateFrom(e.target.value)} className="text-sm px-3 py-2 border border-slate-200 rounded-lg" />
            </label>
            <label className="flex flex-col gap-1 text-xs text-slate-500">
              Added to
              <input type="date" value={dateTo} onChange={e => setDateTo(e.target.value)} className="text-sm px-3 py-2 border border-slate-200 rounded-lg" />
            </label>
            <label className="flex flex-col gap-1 text-xs text-slate-500">
              Class
              <select value={classId} onChange={e => setClassId(e.target.value)} className="text-sm px-3 py-2 border border-slate-200 rounded-lg bg-white min-w-[10rem]">
                <option value="">All classes</option>
                {(d?.classes ?? []).map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
              </select>
            </label>
            <button
              type="button"
              onClick={() => lessonsApi.topics.diagnosticCsv(filters).catch(err => window.alert(err?.message ?? 'Download failed'))}
              className="flex items-center gap-1.5 bg-white border border-slate-200 hover:bg-slate-50 text-slate-700 text-xs font-medium px-3 py-2 rounded-lg"
            >
              <FileText size={13} /> Download CSV
            </button>
          </div>
          <p className="text-[11px] text-slate-400">Topics are saved against a class, not a stream, so the diagnostic filters by date and class only. The CSV uses the same filters.</p>

          {isLoading && <div className="flex justify-center py-6"><Loader2 className="animate-spin text-indigo-400" size={20} /></div>}
          {error && <p className="text-xs text-red-600">{error.message ?? 'Could not load diagnostic'}</p>}

          {d && (
            <>
              <div>
                <p className="text-xs font-semibold text-slate-500 uppercase tracking-wide mb-1">Subject records matching "{subject}"</p>
                {d.subjects.length === 0 ? (
                  <p className="text-xs text-slate-400">None</p>
                ) : (
                  <ul className="text-xs text-slate-700 space-y-0.5">
                    {d.subjects.map(s => (
                      <li key={s.id}>{s.name} · code {s.code ?? '—'} · <span className="font-mono text-[11px] text-slate-500 break-all">{s.id}</span></li>
                    ))}
                  </ul>
                )}
              </div>

              <div>
                <div className="flex flex-wrap items-center justify-between gap-2 mb-1">
                  <p className="text-xs font-semibold text-slate-500 uppercase tracking-wide">Topics in this school ({d.topics.length}, newest first)</p>
                  <button
                    type="button"
                    disabled={Object.keys(pending).length === 0 || assignMutation.isPending}
                    onClick={() => assignMutation.mutate(Object.entries(pending).filter(([, c]) => c).map(([topicId, classId]) => ({ topicId, classId })))}
                    className="flex items-center gap-1.5 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white text-xs font-medium px-3 py-1.5 rounded-lg"
                  >
                    {assignMutation.isPending && <Loader2 size={12} className="animate-spin" />}
                    Save class assignments ({Object.values(pending).filter(Boolean).length})
                  </button>
                </div>
                {assignResult?.error && <p className="text-xs text-red-600 mb-1">{assignResult.error}</p>}
                {assignResult && !assignResult.error && (
                  <p className="text-xs text-emerald-700 mb-1">
                    Assigned {assignResult.assigned} topic{assignResult.assigned === 1 ? '' : 's'}.
                    {assignResult.skipped?.length > 0 && ` Skipped ${assignResult.skipped.length}: ${assignResult.skipped.map(s => s.reason).filter((v, i, a) => a.indexOf(v) === i).join('; ')}.`}
                  </p>
                )}
                {d.topics.length === 0 ? (
                  <p className="text-xs text-slate-400">No topics saved in this school.</p>
                ) : (
                  <div className="overflow-x-auto border border-slate-200 rounded-lg">
                    <table className="w-full text-xs">
                      <thead>
                        <tr className="bg-slate-50 text-left text-slate-500">
                          <th className="px-3 py-2 font-semibold">Added</th>
                          <th className="px-3 py-2 font-semibold">Topic</th>
                          <th className="px-3 py-2 font-semibold">Subject record</th>
                          <th className="px-3 py-2 font-semibold">Class</th>
                          <th className="px-3 py-2 font-semibold">Academic year</th>
                          <th className="px-3 py-2 font-semibold">Created by</th>
                          <th className="px-3 py-2 font-semibold">Record IDs (subject · class)</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {d.topics.map(t => {
                          const recent = t.createdAt && new Date(t.createdAt) >= SINCE;
                          return (
                            <tr key={t.id} className={recent ? 'bg-amber-50' : ''}>
                              <td className="px-3 py-2 whitespace-nowrap text-slate-600">{t.createdAt ? new Date(t.createdAt).toLocaleString('en-GB', { timeZone: 'Africa/Nairobi' }) : '—'}</td>
                              <td className="px-3 py-2 text-slate-800">{t.title}</td>
                              <td className="px-3 py-2 text-slate-700">{t.subjectRecordName}</td>
                              <td className="px-3 py-2 text-slate-700">
                                {t.classId ? t.className : (
                                  <select
                                    value={pending[t.id] ?? ''}
                                    onChange={e => setPending(p => ({ ...p, [t.id]: e.target.value }))}
                                    className="text-xs px-2 py-1 border border-amber-300 rounded bg-white max-w-[12rem]"
                                  >
                                    <option value="">Choose class…</option>
                                    {(d.classes ?? []).map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
                                  </select>
                                )}
                              </td>
                              <td className="px-3 py-2 text-slate-700">{t.academicYear ?? '—'}</td>
                              <td className="px-3 py-2 text-slate-700">{t.createdByName ?? '—'}</td>
                              <td className="px-3 py-2 font-mono text-[10px] text-slate-500 break-all">{t.subjectId ?? '—'} · {t.classId ?? '—'}</td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
                <p className="text-[11px] text-slate-400 mt-1">Highlighted rows were added on or after 3 Oct 2026.</p>
              </div>
            </>
          )}
        </>
      )}
    </div>
  );
}

/* ── Copy from year slide-over ───────────────────────────────── */
function CopyYearSlideOver({ subjectId, subjectName, currentYear, onClose, onCopied }) {
  const qc = useQueryClient();
  const [fromYear, setFromYear] = useState('');
  const [toYear,   setToYear]   = useState(currentYear ?? '');
  const [error,    setError]    = useState('');

  const mutation = useMutation({
    mutationFn: () => lessonsApi.topics.copyFrom({ subjectId, fromAcademicYear: fromYear.trim(), toAcademicYear: toYear.trim() }),
    onSuccess: (resp) => {
      qc.invalidateQueries({ queryKey: ['lessons', 'topics', subjectId] });
      onCopied(resp?.data?.copied ?? 0);
    },
    onError: (err) => setError(err?.message ?? 'Failed to copy topics'),
  });

  return (
    <>
      <div className="fixed inset-0 bg-slate-900/30 backdrop-blur-sm z-40" onClick={onClose} />
      <div className="fixed right-0 top-0 h-full w-full max-w-sm bg-white shadow-2xl z-50 flex flex-col">
        <div className="flex items-center justify-between px-6 py-5 border-b border-slate-100">
          <div>
            <h2 className="text-sm font-semibold text-slate-900">Copy Topics from Year</h2>
            <p className="text-xs text-slate-400 mt-0.5">{subjectName}</p>
          </div>
          <button onClick={onClose} className="p-1 rounded-lg text-slate-400 hover:text-slate-600 hover:bg-slate-100"><X size={18} /></button>
        </div>
        <div className="flex-1 px-6 py-5 space-y-4">
          {error && (
            <div className="flex items-center gap-2 bg-red-50 text-red-700 text-sm px-3 py-2 rounded-lg border border-red-200">
              <AlertTriangle size={14} className="shrink-0" />{error}
            </div>
          )}
          <p className="text-sm text-slate-600">Copy all topics and subtopics from a previous academic year to a new year. Coverage records are NOT copied — only the curriculum structure.</p>
          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1.5">Copy FROM year</label>
            <input
              value={fromYear} onChange={e => setFromYear(e.target.value)}
              placeholder="e.g. 2024/2025"
              className="w-full text-sm px-3 py-2 border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-slate-900/10"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1.5">Copy INTO year</label>
            <input
              value={toYear} onChange={e => setToYear(e.target.value)}
              placeholder="e.g. 2025/2026"
              className="w-full text-sm px-3 py-2 border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-slate-900/10"
            />
          </div>
        </div>
        <div className="flex items-center justify-end gap-3 px-6 py-4 border-t border-slate-100 bg-slate-50/50">
          <button onClick={onClose} className="px-4 py-2 text-sm font-medium text-slate-600 hover:text-slate-800">Cancel</button>
          <button
            onClick={() => mutation.mutate()}
            disabled={mutation.isPending || !fromYear.trim() || !toYear.trim()}
            className="flex items-center gap-2 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white text-sm font-medium px-5 py-2 rounded-lg transition-colors"
          >
            {mutation.isPending ? <Loader2 size={13} className="animate-spin" /> : <Copy size={13} />}
            {mutation.isPending ? 'Copying…' : 'Copy Topics'}
          </button>
        </div>
      </div>
    </>
  );
}

/* ── Main page ───────────────────────────────────────────────── */
export default function LessonsPage() {
  const { isTeacher, canSeeAllPlans } = useRole();
  const school = useAuthStore(s => s.session?.school);
  const can = useAuthStore(s => s.can.bind(s));
  const role = useAuthStore(s => s.session?.user?.role);
  const isAdminLevel = ['admin', 'superadmin', 'principal', 'deputy_principal', 'deputy', 'acting_deputy', 'head_of_school'].includes(role);
  // Gated by lessons__template specifically (hasExplicitSubGrant server-
  // side, no coarse lessons:update fallback) — see moduleRegistry.js's own
  // comment for why this is deliberately narrower than plain "Edit Lesson
  // Plan".
  const canConfigureTemplate = isAdminLevel || can('lessons__template', 'update');

  // Default tab: admin/hod (and anyone allowed every teacher's plans) see overview; teachers see their classes
  const defaultTab = canSeeAllPlans ? 'overview' : 'my-classes';
  const [tab, setTab] = useState(defaultTab);

  // Teaching tabs follow what a person actually teaches, not only the
  // 'teacher' role: a principal or other admin-level user with class/subject
  // assignments plans lessons like any teacher. Same query MyClassesTab uses,
  // so the cache is shared.
  const { data: myClassesData } = useQuery({
    queryKey: ['lessons', 'my-classes'],
    queryFn:  () => lessonsApi.myClasses(),
    staleTime: 5 * 60_000,
  });
  const hasAssignments = (myClassesData?.data ?? []).length > 0;
  const canTeach = isTeacher || hasAssignments;

  const tabs = [
    ...(canTeach ? [{ key: 'my-classes', label: 'Topics & Coverage', Icon: BookCheck }] : []),
    ...(canTeach ? [{ key: 'plans',      label: 'Lesson Plans',      Icon: NotebookPen }] : []),
    ...(canSeeAllPlans ? [{ key: 'overview', label: 'Overview', Icon: BarChart3 }] : []),
    ...(canConfigureTemplate ? [{ key: 'template', label: 'Template', Icon: Settings }] : []),
  ];

  return (
    <div className="p-4 md:p-6 max-w-7xl mx-auto space-y-6">
      {/* Header */}
      <div className="flex items-start justify-between gap-4">
        <div>
          <div className="flex items-center gap-2">
            <BookCheck size={20} className="text-indigo-600" />
            <h1 className="text-xl font-bold text-slate-900">Lesson Plan</h1>
          </div>
          <p className="text-sm text-slate-500 mt-0.5">
            Track curriculum coverage across all classes and subjects
            {school?.academicYear ? ` — ${school.academicYear}` : ''}
          </p>
        </div>
      </div>

      {/* Tabs */}
      {tabs.length > 1 && (
        <div className="flex gap-1 bg-slate-100 p-1 rounded-xl w-fit">
          {tabs.map(t => (
            <button
              key={t.key}
              onClick={() => setTab(t.key)}
              className={`flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium transition-all ${
                tab === t.key
                  ? 'bg-white text-slate-900 shadow-sm'
                  : 'text-slate-500 hover:text-slate-700'
              }`}
            >
              <t.Icon size={15} />
              {t.label}
            </button>
          ))}
        </div>
      )}

      {/* Content */}
      {tab === 'my-classes' && <MyClassesTab />}
      {tab === 'plans'      && <LessonPlansTab />}
      {tab === 'overview'   && <OverviewTab />}
      {tab === 'template'   && <TemplateTab />}
    </div>
  );
}
