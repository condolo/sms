/* ============================================================
   Class Detail — manages streams within a year group
   Route: /classes/:classId
   ============================================================ */
import { useState } from 'react';
import { useParams, useNavigate, Link } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { motion, AnimatePresence } from 'framer-motion';
import {
  ArrowLeft, BookOpen, Users, Plus, X, Loader2,
  CheckCircle2, AlertTriangle, Trash2, Home,
  Hash, UserCheck, Layers, ChevronRight, Pencil,
  Search, UserPlus, UserMinus, FolderOutput,
} from 'lucide-react';
import { classes as classesApi, streams as streamsApi, teachers as teachersApi, students as studentsApi } from '@/api/client.js';
import { teacherPortalApi } from '@/api/client.js';
import { useAccess } from '@/hooks/useAccess.js';
import { useSections } from '@/hooks/useSections.js';
import { useSafeEdit } from '@/hooks/useSafeEdit.js';
import EditClash from '@/components/ui/EditClash.jsx';
import NeedsStreamNotice from '@/components/NeedsStreamNotice.jsx';
import { MoveStreamDialog, StreamMoves, useStreamMoves } from './MoveStream.jsx';
import { lessonTeachers, lessonIsForStream, isCombined } from '@/utils/lessonLabels.js';

const STREAM_COLORS = [
  'from-violet-500 to-purple-600','from-blue-500 to-cyan-500',
  'from-emerald-500 to-teal-500', 'from-amber-500 to-orange-500',
  'from-pink-500 to-rose-500',    'from-indigo-500 to-blue-600',
  'from-teal-500 to-cyan-500',    'from-orange-500 to-red-500',
];
function streamColor(name='') { return STREAM_COLORS[(name.charCodeAt(0)||0) % STREAM_COLORS.length]; }

/* ══════════════════════════════════════════════════════════ */
export default function ClassDetail() {
  const { classId } = useParams();
  const qc          = useQueryClient();
  const navigate    = useNavigate();
  const access      = useAccess();
  // Streams are the Sections row; the server also needs the matching Classes right.
  const canManage   = access.row('classes', 'section', 'create') && access.module('classes', 'create');
  const canEdit     = access.row('classes', 'section', 'update') && access.module('classes', 'update');
  const canDelete   = access.row('classes', 'section', 'delete') && access.module('classes', 'delete');
  const canMove     = access.row('classes', 'move_stream', 'update');

  const { sectionMap } = useSections();
  const [showAdd,              setShowAdd]              = useState(false);
  const [needsStream,          setNeedsStream]          = useState([]);   // teachers left on the whole class by a new stream
  const [editTarget,           setEditTarget]           = useState(null);
  const [deleteTarget,         setDeleteTarget]         = useState(null);
  const [moveTarget,           setMoveTarget]           = useState(null);
  const [streamStudentsTarget, setStreamStudentsTarget] = useState(null);

  const { data: clsData, isLoading: clsLoading, isError: clsError, error: clsErrorObj } = useQuery({
    queryKey: ['classes', classId],
    queryFn:  () => classesApi.get(classId),
    staleTime: 5 * 60_000,
  });
  const cls = clsData?.data ?? null;

  // Reported directly: deleting a stream (DELETE /:id soft-deletes to
  // status:'inactive') appeared to do nothing — the confirm modal
  // closed, but the stream "just appeared again". Root cause: this
  // query never filtered by status at all, so the post-delete refetch
  // (triggered by the mutation's own onSuccess below) faithfully
  // re-fetched the now-inactive stream right along with every active
  // one — the delete had actually succeeded; this screen just has no
  // concept of "show inactive streams" to begin with, so it should
  // never have been asking for them.
  const { data: streamData, isLoading: streamsLoading, isError: streamsError, refetch: refetchStreams } = useQuery({
    queryKey: ['streams', { classId, status: 'active' }],
    queryFn:  () => streamsApi.list({ classId, status: 'active', limit: 200 }),
    staleTime: 60_000,
    enabled:  !!classId,
  });
  const streamRows = streamData?.data ?? [];
  // A class with one stream already is that stream's own class, unless it is the last one left of a class being split.
  const moves       = useStreamMoves(classId, canMove);
  const offerMove   = canMove && (streamRows.length > 1 || moves.some(m => m.status === 'done' && m.fromClassId === classId));

  // The class's own roster (GET /classes/:id/students — already scope-safe,
  // already used by the Students module) — NOT filtered by stream. Streams
  // are an optional layer: a class with zero streams still has real,
  // directly-enrolled students, and the header count above needs to reflect
  // them too instead of the stream-only sum, which is 0 for any class that
  // doesn't use streams.
  const { data: rosterData, isLoading: rosterLoading, error: rosterError, refetch: refetchRoster } = useQuery({
    queryKey: ['classes', classId, 'students'],
    queryFn:  () => classesApi.students(classId, { limit: 500, status: 'active' }),
    staleTime: 30_000,
    enabled:  !!classId,
  });
  const classRoster       = rosterData?.data ?? [];
  const classStudentTotal = rosterData?.pagination?.total ?? classRoster.length;
  const unstreamedRoster  = classRoster.filter(s => !s.streamId);
  // A refused roster is not an empty class: say so instead of "no students".
  const rosterProblem     = rosterMessage(rosterError);

  // Class overview (class teacher only) — shows attendance %, subject averages,
  // top performers, and students needing attention.
  const { data: overviewData } = useQuery({
    queryKey: ['teacher', 'class-overview', classId],
    queryFn: () => teacherPortalApi.classOverview(classId),
    staleTime: 60_000,
    enabled: !!classId,
    retry: false,
  });
  const overview = overviewData?.data ?? null;

  const { mutate: deleteStream, isPending: deleting } = useMutation({
    mutationFn: id => streamsApi.remove(id),
    onSuccess:  () => { setDeleteTarget(null); qc.invalidateQueries({ queryKey: ['streams', { classId }] }); },
    onError:    err => alert(err?.message ?? 'Failed to delete stream'),
  });

  if (clsLoading) return (
    <div className="min-h-screen bg-slate-50 flex items-center justify-center">
      <Loader2 size={24} className="animate-spin text-slate-400" />
    </div>
  );

  if (clsError || !cls) return (
    <div className="min-h-screen bg-slate-50 flex flex-col items-center justify-center gap-3">
      <AlertTriangle size={28} className="text-red-400" />
      <p className="text-sm text-slate-600 font-medium">
        {clsError ? (clsErrorObj?.message ?? 'Failed to load class') : 'Class not found'}
      </p>
      {clsError && clsErrorObj?.status !== 404 && (
        <p className="text-xs text-slate-400">Error {clsErrorObj?.status ?? ''} · Check console for details</p>
      )}
      <Link to="/classes" className="text-xs text-violet-600 hover:text-violet-800 font-medium">
        ← Back to Classes
      </Link>
    </div>
  );

  const sec = cls.sectionKey ? sectionMap[cls.sectionKey] : null;

  return (
    <div className="min-h-screen bg-slate-50">
      {/* Header */}
      <div className="bg-white border-b border-slate-200 px-6 py-5">
        <div className="max-w-screen-2xl mx-auto">
          <div className="flex items-center gap-3 mb-4">
            <button
              onClick={() => navigate('/classes')}
              className="flex items-center gap-1.5 text-sm text-slate-500 hover:text-slate-700 transition-colors"
            >
              <ArrowLeft size={15} /> Classes
            </button>
            <span className="text-slate-300">/</span>
            <span className="text-sm font-medium text-slate-700">{cls.name}</span>
          </div>

          <div className="flex items-start justify-between gap-4">
            <div className="flex items-start gap-4">
              <div className="w-12 h-12 bg-gradient-to-br from-violet-500 to-purple-600 rounded-xl flex items-center justify-center shrink-0">
                <BookOpen size={20} className="text-white" />
              </div>
              <div>
                <div className="flex items-center gap-2 flex-wrap">
                  <h1 className="text-xl font-semibold text-slate-900">{cls.name}</h1>
                  {sec && (
                    <span className="text-xs font-medium px-2 py-0.5 rounded-full"
                      style={{ backgroundColor: sec.color + '18', color: sec.color }}>
                      {sec.name}
                    </span>
                  )}
                </div>
                {cls.description && (
                  <p className="text-sm text-slate-500 mt-0.5">{cls.description}</p>
                )}
                <p className="text-xs text-slate-400 mt-1">
                  {streamRows.length} stream{streamRows.length !== 1 ? 's' : ''} ·{' '}
                  {rosterError ? 'students not shown' : `${classStudentTotal.toLocaleString()} student${classStudentTotal !== 1 ? 's' : ''}`}
                </p>
              </div>
            </div>

            {canManage && (
              <button
                onClick={() => setShowAdd(true)}
                className="flex items-center gap-1.5 bg-slate-900 hover:bg-slate-800 text-white text-sm font-medium px-4 py-2 rounded-lg transition-colors shrink-0"
              >
                <Plus size={15} /> Add Stream
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Class overview (class teacher only) */}
      {overview && (
        <div className="max-w-screen-2xl mx-auto px-6 pt-6">
          <div className="bg-white rounded-xl border border-slate-200 p-5">
            <div className="flex items-center justify-between mb-4">
              <h2 className="text-sm font-semibold text-slate-900">Class overview</h2>
              <span className="text-xs text-slate-400">Class teacher view</span>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mb-5">
              <div className="bg-slate-50 rounded-lg p-3 text-center">
                <div className="text-2xl font-bold text-slate-900">{overview.studentCount}</div>
                <div className="text-[11px] text-slate-500 mt-0.5">Students</div>
              </div>
              <div className="bg-slate-50 rounded-lg p-3 text-center">
                <div className={"text-2xl font-bold " + (overview.attendancePct == null ? "text-slate-400" : overview.attendancePct >= 90 ? "text-emerald-600" : overview.attendancePct >= 75 ? "text-amber-600" : "text-red-600")}>
                  {overview.attendancePct == null ? "—" : `${overview.attendancePct}%`}
                </div>
                <div className="text-[11px] text-slate-500 mt-0.5">Attendance</div>
              </div>
              <div className="bg-slate-50 rounded-lg p-3 text-center">
                <div className="text-2xl font-bold text-slate-900">{overview.subjects?.length ?? 0}</div>
                <div className="text-[11px] text-slate-500 mt-0.5">Subjects</div>
              </div>
              <div className="bg-slate-50 rounded-lg p-3 text-center">
                <div className={"text-2xl font-bold " + ((overview.needsAttention?.length ?? 0) > 0 ? "text-red-600" : "text-emerald-600")}>
                  {overview.needsAttention?.length ?? 0}
                </div>
                <div className="text-[11px] text-slate-500 mt-0.5">Need attention</div>
              </div>
            </div>

            {overview.subjects?.length > 0 && (
              <div className="mb-5">
            {/* Attendance trend */}
            {overview.attendanceTrend?.length > 0 && (
              <div className="mb-5">
                <h3 className="text-xs font-semibold text-slate-500 uppercase tracking-wide mb-3">Attendance trend (monthly)</h3>
                <div className="flex items-end gap-2 h-20">
                  {overview.attendanceTrend.map((t) => {
                    const pct = typeof t.pct === 'number' && Number.isFinite(t.pct) ? t.pct : null;
                    const barH = pct == null ? 4 : Math.max(4, Math.round((pct / 100) * 64));
                    const barColor = pct == null ? 'bg-slate-200' : pct >= 90 ? 'bg-emerald-500' : pct >= 75 ? 'bg-amber-500' : 'bg-red-500';
                    return (
                      <div key={t.month} className="flex-1 flex flex-col items-center gap-1">
                        <div className={barColor + ' w-full rounded-t'} style={{ height: barH + 'px' }} />
                        <span className="text-[9px] text-slate-400">{t.month.slice(5)}</span>
                        <span className="text-[9px] font-bold text-slate-400">{pct == null ? '—' : `${pct}%`}</span>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Behaviour summary */}
            {overview.behaviour && (overview.behaviour.merits > 0 || overview.behaviour.demerits > 0) && (
              <div className="mb-5">
                <h3 className="text-xs font-semibold text-slate-500 uppercase tracking-wide mb-3">Behaviour summary</h3>
                <div className="flex gap-4 mb-2">
                  <div className="flex items-center gap-2 bg-emerald-50 rounded-lg px-3 py-2">
                    <span className="text-lg font-bold text-emerald-700">{overview.behaviour.merits}</span>
                    <span className="text-xs text-emerald-600">Merits</span>
                  </div>
                  <div className="flex items-center gap-2 bg-red-50 rounded-lg px-3 py-2">
                    <span className="text-lg font-bold text-red-700">{overview.behaviour.demerits}</span>
                    <span className="text-xs text-red-600">Demerits</span>
                  </div>
                  <div className="flex items-center gap-2 bg-violet-50 rounded-lg px-3 py-2">
                    <span className="text-lg font-bold text-violet-700">{overview.behaviour.points}</span>
                    <span className="text-xs text-violet-600">Points</span>
                  </div>
                </div>
                {overview.behaviour.trend?.length > 0 && (
                  <div className="flex gap-3 flex-wrap">
                    {overview.behaviour.trend.map((t) => (
                      <div key={t.month} className="text-xs text-slate-500">
                        {t.month}: +{t.merits} merits, -{t.demerits} demerits
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

                <h3 className="text-xs font-semibold text-slate-500 uppercase tracking-wide mb-3">Subject performance (sorted lowest first)</h3>
                <div className="space-y-2">
                  {[...overview.subjects].sort((a, b) => (a.classAverage ?? 0) - (b.classAverage ?? 0)).map((s) => {
                    const pct = s.classAverage ?? 0;
                    const barColor = pct >= 70 ? 'bg-emerald-500' : pct >= 50 ? 'bg-amber-500' : 'bg-red-500';
                    const textColor = pct >= 70 ? 'text-emerald-700' : pct >= 50 ? 'text-amber-700' : 'text-red-700';
                    return (
                      <div key={s.subjectId} className="flex items-center gap-3">
                        <div className="w-32 text-xs text-slate-600 truncate" title={s.subjectName}>{s.subjectName}</div>
                        <div className="flex-1 h-5 bg-slate-100 rounded-full overflow-hidden">
                          <div className={"h-full " + barColor + " rounded-full transition-all"} style={{ width: pct + '%' }} />
                        </div>
                        <div className={"w-10 text-right text-xs font-bold " + textColor}>{pct}</div>
                        <div className="w-16 text-right text-[10px] text-slate-400">{s.assessedCount} assessed</div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            <div className="grid sm:grid-cols-2 gap-4">
              {overview.topPerformers?.length > 0 && (
                <div>
                  <h3 className="text-xs font-semibold text-slate-500 uppercase tracking-wide mb-2">Top performers</h3>
                  <div className="space-y-1.5">
                    {overview.topPerformers.map((p, i) => (
                      <div key={p.studentId} className="flex items-center gap-2 bg-emerald-50/60 rounded-lg px-3 py-2">
                        <span className="text-xs font-bold text-emerald-700 w-5">#{i + 1}</span>
                        <span className="text-sm text-slate-700 flex-1 truncate">{p.name}</span>
                        <span className="text-sm font-bold text-emerald-700">{p.average}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
              {overview.needsAttention?.length > 0 && (
                <div>
                  <h3 className="text-xs font-semibold text-red-500 uppercase tracking-wide mb-2">Needs attention</h3>
                  <div className="space-y-1.5">
                    {overview.needsAttention.map((p) => (
                      <div key={p.studentId} className="flex items-center gap-2 bg-red-50/60 rounded-lg px-3 py-2">
                        <span className="text-xs font-bold text-red-600">!</span>
                        <span className="text-sm text-slate-700 flex-1 truncate">{p.name}</span>
                        <span className="text-xs text-red-600 truncate max-w-[120px]">{p.reason}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>

            {/* Student progress (term-over-term) */}
            {overview.studentProgress?.length > 0 && (
              <div className="mt-5">
                <h3 className="text-xs font-semibold text-slate-500 uppercase tracking-wide mb-2">Student progress (term-over-term)</h3>
                <div className="space-y-1.5">
                  {overview.studentProgress.slice(0, 8).map((p) => (
                    <div key={p.studentId} className="flex items-center gap-2 bg-slate-50 rounded-lg px-3 py-2">
                      <span className="text-sm text-slate-700 flex-1 truncate">{p.name}</span>
                      {p.previousAverage != null && (
                        <span className="text-xs text-slate-400">{p.previousAverage} →</span>
                      )}
                      <span className="text-sm font-bold text-slate-900">{p.currentAverage}</span>
                      {p.delta != null && (
                        <span className={"text-xs font-bold " + (p.improving ? "text-emerald-600" : p.delta < 0 ? "text-red-600" : "text-slate-400")}>
                          {p.improving ? "\u2191" : p.delta < 0 ? "\u2193" : "\u2192"} {Math.abs(p.delta)}
                        </span>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Subject trend (term-over-term) */}
            {overview.subjectTrend?.some((s) => s.terms.length > 1) && (
              <div className="mt-5">
                <h3 className="text-xs font-semibold text-slate-500 uppercase tracking-wide mb-2">Subject trend (term-over-term)</h3>
                <div className="space-y-1.5">
                  {overview.subjectTrend.filter((s) => s.terms.length > 1).map((s) => (
                    <div key={s.subjectId} className="flex items-center gap-2 bg-slate-50 rounded-lg px-3 py-2">
                      <span className="text-sm text-slate-700 w-32 truncate">{s.subjectName}</span>
                      <div className="flex gap-2 flex-1">
                        {s.terms.map((t) => (
                          <span key={t.term} className="text-xs text-slate-500">{t.term}: <span className="font-bold text-slate-700">{t.average}</span></span>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Streams grid */}
      <div className="max-w-screen-2xl mx-auto px-6 py-6">
        {streamsLoading ? (
          <div className="grid sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
            {[...Array(4)].map((_, i) => (
              <div key={i} className="bg-white rounded-xl border border-slate-200 p-5 animate-pulse">
                <div className="w-10 h-10 rounded-xl bg-slate-100 mb-4" />
                <div className="h-4 bg-slate-100 rounded w-20 mb-2" />
                <div className="h-3 bg-slate-100 rounded w-16" />
              </div>
            ))}
          </div>
        ) : streamsError ? (
          <div className="flex flex-col items-center justify-center py-20 gap-3">
            <AlertTriangle size={24} className="text-red-400" />
            <p className="text-sm text-slate-500">Failed to load streams</p>
            <button onClick={refetchStreams} className="text-xs font-medium text-slate-700 underline">Retry</button>
          </div>
        ) : streamRows.length === 0 && rosterError ? (
          <RosterProblem message={rosterProblem} onRetry={rosterError.status === 403 ? null : refetchRoster} />
        ) : streamRows.length === 0 && unstreamedRoster.length === 0 && !rosterLoading ? (
          <div className="flex flex-col items-center justify-center py-24 text-slate-400">
            <Layers size={36} className="mb-3 opacity-40" />
            <p className="text-sm font-medium text-slate-600">No streams or students yet</p>
            <p className="text-xs mt-1 text-center">
              Streams are optional teaching groups within <span className="font-medium">{cls.name}</span> (e.g. A, B, East) —
              add students to this class first, then organize them into streams if you need to.
            </p>
            {canManage && (
              <button onClick={() => setShowAdd(true)} className="mt-4 flex items-center gap-1.5 text-sm font-medium text-violet-600 hover:text-violet-800 transition">
                <Plus size={14} /> Add first stream
              </button>
            )}
          </div>
        ) : streamRows.length === 0 ? (
          /* No streams configured for this class — streams are optional, so
             show the class's own roster directly instead of a dead end that
             implies (falsely) that the class has no students. */
          <ClassRosterCard
            title={cls.name}
            subtitle="This class doesn't use streams — showing all enrolled students."
            students={unstreamedRoster}
            loading={rosterLoading}
            canManage={canManage}
            onAddStream={() => setShowAdd(true)}
          />
        ) : (
          <div className="grid sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
            {streamRows.map(s => {
              const id  = s.id ?? s._id;
              const col = streamColor(s.name);
              const cap = Number(s.capacity) || 0;
              const cnt = Number(s.studentCount) || 0;
              const fillPct   = cap > 0 ? Math.min(Math.round((cnt / cap) * 100), 100) : 0;
              const fillColor = fillPct >= 100 ? 'bg-red-500' : fillPct >= 80 ? 'bg-amber-400' : 'bg-emerald-500';
              return (
                <motion.div
                  key={id}
                  layout
                  initial={{ opacity: 0, y: 8 }}
                  animate={{ opacity: 1, y: 0 }}
                  className="bg-white rounded-xl border border-slate-200 hover:shadow-md hover:border-slate-300 transition-all group relative overflow-hidden"
                >
                  <div className={`h-1 bg-gradient-to-r ${col}`} />

                  <div className="p-5">
                    <div className="flex items-start justify-between gap-2">
                      <div className={`w-10 h-10 rounded-xl bg-gradient-to-br ${col} flex items-center justify-center shrink-0`}>
                        <span className="text-white text-sm font-bold">{s.name.charAt(0).toUpperCase()}</span>
                      </div>
                      {(canEdit || canDelete) && (
                        <div className="opacity-0 group-hover:opacity-100 flex items-center gap-0.5">
                          {canEdit && <button
                            onClick={() => setEditTarget(s)}
                            className="p-1.5 text-slate-400 hover:text-violet-600 hover:bg-violet-50 rounded-lg transition"
                            title="Edit stream"
                          >
                            <Pencil size={13} />
                          </button>}
                          {canDelete && <button
                            onClick={() => setDeleteTarget(s)}
                            className="p-1.5 text-slate-400 hover:text-red-500 hover:bg-red-50 rounded-lg transition"
                            title="Delete stream"
                          >
                            <Trash2 size={13} />
                          </button>}
                        </div>
                      )}
                    </div>

                    <div className="mt-3">
                      <h3 className="font-semibold text-slate-900">Stream {s.name}</h3>
                      <p className="text-xs text-slate-400 mt-0.5">{cls.name}</p>
                    </div>

                    <div className="mt-4 space-y-1.5">
                      <div className="flex items-center gap-2 text-xs text-slate-500">
                        <Users size={12} className="shrink-0" />
                        <span>{cnt.toLocaleString()} student{cnt !== 1 ? 's' : ''}</span>
                        {cap > 0 && (
                          <span className={`ml-auto text-[10px] font-semibold ${fillPct >= 100 ? 'text-red-500' : fillPct >= 80 ? 'text-amber-500' : 'text-emerald-600'}`}>
                            {fillPct}%
                          </span>
                        )}
                      </div>
                      {cap > 0 && (
                        <div className="w-full bg-slate-100 rounded-full h-1.5 overflow-hidden">
                          <div className={`h-1.5 rounded-full transition-all ${fillColor}`} style={{ width: `${fillPct}%` }} />
                        </div>
                      )}
                      {lessonTeachers(s) && (
                        <div className="flex items-center gap-2 text-xs text-slate-500">
                          <UserCheck size={12} className="shrink-0" />
                          <span className="truncate">{lessonTeachers(s)}</span>
                        </div>
                      )}
                      {s.assistantTeacherName && (
                        <div className="flex items-center gap-2 text-xs text-slate-400">
                          <UserCheck size={12} className="shrink-0" />
                          <span className="truncate">{s.assistantTeacherName} (Assistant)</span>
                        </div>
                      )}
                      {s.room && (
                        <div className="flex items-center gap-2 text-xs text-slate-500">
                          <Home size={12} className="shrink-0" />
                          <span>{s.room}</span>
                        </div>
                      )}
                      {cap > 0 && (
                        <div className="flex items-center gap-2 text-xs text-slate-500">
                          <Hash size={12} className="shrink-0" />
                          <span>Capacity: {cap}</span>
                        </div>
                      )}
                    </div>

                    <div className="mt-4 pt-3 border-t border-slate-100 space-y-2">
                      <button
                        onClick={() => setStreamStudentsTarget(s)}
                        className="text-xs font-medium text-violet-600 hover:text-violet-800 transition flex items-center gap-1"
                      >
                        <Users size={11} />
                        View / assign students
                        <ChevronRight size={10} />
                      </button>
                      {offerMove && (
                        <button
                          onClick={() => setMoveTarget(s)}
                          aria-label={`Move ${s.name} to its own class`}
                          className="text-xs font-medium text-slate-500 hover:text-slate-800 transition flex items-center gap-1"
                        >
                          <FolderOutput size={11} />
                          Move to its own class
                        </button>
                      )}
                    </div>
                  </div>
                </motion.div>
              );
            })}
          </div>
        )}

        {/* Students enrolled in this class but not yet placed in any of
            its streams — invisible everywhere else on this page (each
            stream card only counts its own students), so without this a
            teacher/admin has no way to see who still needs assigning. */}
        {streamRows.length > 0 && !rosterLoading && unstreamedRoster.length > 0 && (
          <div className="mt-6">
            <ClassRosterCard
              title="Not yet in a stream"
              subtitle={`${unstreamedRoster.length} student${unstreamedRoster.length !== 1 ? 's' : ''} in ${cls.name} ${unstreamedRoster.length !== 1 ? "haven't" : "hasn't"} been assigned to a stream yet.`}
              students={unstreamedRoster}
              loading={false}
              canManage={false}
              compact
            />
          </div>
        )}

        <StreamMoves moves={moves} />
      </div>

      {needsStream.length > 0 && (
        <div className="fixed bottom-6 right-6 z-40 max-w-sm shadow-lg rounded-xl">
          <NeedsStreamNotice items={needsStream} onClose={() => setNeedsStream([])} />
        </div>
      )}
      <AnimatePresence>
        {showAdd && (
          <AddStreamSlideOver
            cls={cls}
            onClose={() => setShowAdd(false)}
            onCreated={(res) => {
              setShowAdd(false);
              setNeedsStream(res?.data?.needsStream ?? []);
              qc.invalidateQueries({ queryKey: ['timetable'] });
              qc.invalidateQueries({ queryKey: ['streams', { classId }] });
              qc.invalidateQueries({ queryKey: ['classes', 'list'] });
            }}
          />
        )}
        {editTarget && (
          <EditStreamSlideOver
            stream={editTarget}
            cls={cls}
            onClose={() => setEditTarget(null)}
            onSaved={() => {
              setEditTarget(null);
              qc.invalidateQueries({ queryKey: ['streams', { classId }] });
            }}
          />
        )}
        {streamStudentsTarget && (
          <StreamStudentsPanel
            stream={streamStudentsTarget}
            cls={cls}
            onClose={() => setStreamStudentsTarget(null)}
          />
        )}
        {moveTarget && (
          <MoveStreamDialog key="move" stream={moveTarget} cls={cls} onClose={() => setMoveTarget(null)} />
        )}
        {deleteTarget && (
          <DeleteStreamModal
            stream={deleteTarget}
            onClose={() => setDeleteTarget(null)}
            onConfirm={() => deleteStream(deleteTarget.id ?? deleteTarget._id)}
            isLoading={deleting}
          />
        )}
      </AnimatePresence>
    </div>
  );
}

/* ── A roster that could not be shown ────────────────────── */
function rosterMessage(err) {
  if (!err) return null;
  return err.status === 403
    ? 'You are not assigned to this class, so its students are not shown to you. A school admin can assign you, or see them.'
    : 'The students could not be loaded.';
}

function RosterProblem({ message, onRetry }) {
  return (
    <div className="flex flex-col items-center justify-center py-16 px-6 text-center">
      <AlertTriangle size={24} className="text-amber-500 mb-2" />
      <p className="text-sm text-slate-600 max-w-md">{message}</p>
      {onRetry && <button onClick={() => onRetry()} className="mt-2 text-xs font-medium text-slate-700 underline">Try again</button>}
    </div>
  );
}

/* ── Class Roster Card ─────────────────────────────────────
   Shows students enrolled directly on the class (no streamId).
   Used both as the primary view for a class with no streams at all,
   and as a secondary "not yet in a stream" section for a class that
   has streams but still has some unassigned students. */
function ClassRosterCard({ title, subtitle, students, loading, canManage, onAddStream, compact = false }) {
  if (loading) {
    return (
      <div className="bg-white rounded-xl border border-slate-200 p-5 animate-pulse space-y-2">
        {[...Array(3)].map((_, i) => <div key={i} className="h-10 bg-slate-100 rounded-lg" />)}
      </div>
    );
  }

  return (
    <div className={`bg-white rounded-xl border border-slate-200 ${compact ? '' : 'overflow-hidden'}`}>
      <div className={`px-5 py-4 border-b border-slate-100 flex items-center justify-between gap-3 ${compact ? 'bg-amber-50/40' : ''}`}>
        <div>
          <h3 className="text-sm font-semibold text-slate-900">{title}</h3>
          {subtitle && <p className="text-xs text-slate-400 mt-0.5">{subtitle}</p>}
        </div>
        {!compact && canManage && onAddStream && (
          <button
            onClick={onAddStream}
            className="flex items-center gap-1.5 text-xs font-medium text-violet-600 hover:text-violet-800 transition shrink-0"
          >
            <Plus size={13} /> Organize into streams
          </button>
        )}
      </div>

      {students.length === 0 ? (
        <div className="flex flex-col items-center justify-center py-14 text-slate-400">
          <Users size={26} className="mb-2 opacity-40" />
          <p className="text-sm text-slate-500">No students enrolled in this class yet</p>
        </div>
      ) : (
        <div className="divide-y divide-slate-50 max-h-96 overflow-y-auto">
          {students.map(st => (
            <div key={st.id ?? st._id} className="flex items-center justify-between gap-3 px-5 py-2.5">
              <div>
                <p className="text-sm font-medium text-slate-800">{st.firstName} {st.lastName}</p>
                <p className="text-[11px] text-slate-400">
                  {[st.admissionNumber, st.gender].filter(Boolean).join(' · ')}
                </p>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/* ── Delete Stream Modal ──────────────────────────────────── */
function DeleteStreamModal({ stream, onClose, onConfirm, isLoading }) {
  return (
    <>
      <motion.div initial={{ opacity:0 }} animate={{ opacity:1 }} exit={{ opacity:0 }}
        className="fixed inset-0 bg-slate-900/40 backdrop-blur-sm z-40" onClick={onClose} />
      <motion.div
        initial={{ opacity:0, scale:0.95 }} animate={{ opacity:1, scale:1 }} exit={{ opacity:0, scale:0.95 }}
        className="fixed inset-0 z-50 flex items-center justify-center p-4"
      >
        <div className="bg-white rounded-2xl shadow-xl w-full max-w-sm p-6" onClick={e => e.stopPropagation()}>
          <div className="flex items-center gap-3 mb-4">
            <div className="w-10 h-10 bg-red-100 rounded-xl flex items-center justify-center shrink-0">
              <Trash2 size={18} className="text-red-600" />
            </div>
            <div>
              <h3 className="font-semibold text-slate-900">Delete Stream</h3>
              <p className="text-xs text-slate-500 mt-0.5">This cannot be undone</p>
            </div>
          </div>
          <p className="text-sm text-slate-600 mb-5">
            Delete <span className="font-medium text-slate-900">Stream {stream.name}</span>?
            {(stream.studentCount ?? 0) > 0 && (
              <span className="block mt-1 text-amber-600 text-xs">
                This stream has {stream.studentCount} active student{stream.studentCount !== 1 ? 's' : ''} — reassign them first.
              </span>
            )}
          </p>
          <div className="flex items-center gap-3 justify-end">
            <button onClick={onClose} className="px-4 py-2 text-sm font-medium text-slate-600 hover:text-slate-800 transition-colors">
              Cancel
            </button>
            <button
              onClick={onConfirm}
              disabled={isLoading || (stream.studentCount ?? 0) > 0}
              className="flex items-center gap-2 bg-red-600 hover:bg-red-700 disabled:opacity-50 text-white text-sm font-medium px-4 py-2 rounded-lg transition-colors"
            >
              {isLoading ? <Loader2 size={13} className="animate-spin" /> : <Trash2 size={13} />}
              Delete
            </button>
          </div>
        </div>
      </motion.div>
    </>
  );
}

/* ── Add Stream Slide-Over ────────────────────────────────── */
const EMPTY_STREAM = { name:'', formTeacherId:'', assistantFormTeacherId:'', room:'', capacity:'', status:'active' };

function AddStreamSlideOver({ cls, onClose, onCreated }) {
  const [form, setForm] = useState(EMPTY_STREAM);
  const [errors, setErrors] = useState({});

  const { data: teachersData } = useQuery({
    queryKey: ['teachers', { limit: 200, status: 'active' }],
    queryFn:  () => teachersApi.list({ limit: 200, status: 'active' }),
    staleTime: 5 * 60_000,
  });
  const teacherList = teachersData?.data ?? [];

  const mutation = useMutation({
    mutationFn: data => streamsApi.create({
      ...data,
      classId:  cls.id,
      capacity: data.capacity ? Number(data.capacity) : undefined,
    }),
    onSuccess:  onCreated,
    onError:    err => setErrors({ _server: err?.message ?? 'Failed to create stream' }),
  });

  function set(field, val) {
    setForm(f => ({ ...f, [field]: val }));
    setErrors(e => { const n={...e}; delete n[field]; return n; });
  }

  function validate() {
    const e = {};
    if (!form.name.trim()) e.name = 'Stream name is required';
    return e;
  }

  function submit(ev) {
    ev.preventDefault();
    const e = validate();
    if (Object.keys(e).length) { setErrors(e); return; }
    mutation.mutate(form);
  }

  return (
    <>
      <motion.div initial={{ opacity:0 }} animate={{ opacity:1 }} exit={{ opacity:0 }}
        className="fixed inset-0 bg-slate-900/30 backdrop-blur-sm z-40" onClick={onClose} />
      <motion.div
        initial={{ x:'100%' }} animate={{ x:0 }} exit={{ x:'100%' }}
        transition={{ type:'spring', damping:30, stiffness:300 }}
        className="fixed right-0 top-0 h-full w-full max-w-md bg-white shadow-2xl z-50 flex flex-col"
      >
        <div className="flex items-center justify-between px-6 py-5 border-b border-slate-100">
          <div>
            <h2 className="text-base font-semibold text-slate-900">New Stream</h2>
            <p className="text-xs text-slate-400 mt-0.5">
              Teaching group within <span className="font-medium text-slate-600">{cls.name}</span>
              {cls.sectionKey && <span> · Section inherited</span>}
            </p>
          </div>
          <button onClick={onClose} className="text-slate-400 hover:text-slate-600 p-1 rounded-lg hover:bg-slate-100 transition">
            <X size={18} />
          </button>
        </div>

        <form onSubmit={submit} className="flex-1 overflow-y-auto px-6 py-5 space-y-4">
          {errors._server && (
            <div className="flex items-center gap-2 bg-red-50 text-red-700 text-sm px-3 py-2.5 rounded-lg border border-red-200">
              <AlertTriangle size={15} className="shrink-0" />{errors._server}
            </div>
          )}

          <FField label="Stream Name *" error={errors.name}
            hint="e.g. A, B, East, Red — a short label to identify this teaching group">
            <input value={form.name} onChange={e => set('name', e.target.value)}
              placeholder="e.g. A" className={iCls(errors.name)} />
          </FField>

          <FField label="Form Teacher">
            <select value={form.formTeacherId} onChange={e => set('formTeacherId', e.target.value)} className={iCls()}>
              <option value="">No teacher assigned</option>
              {teacherList.map(t => (
                <option key={t.id ?? t._id} value={t.id ?? t._id}>
                  {t.title ? `${t.title} ` : ''}{t.firstName} {t.lastName}
                </option>
              ))}
            </select>
          </FField>

          <FField label="Assistant / Co-Homeroom Teacher" hint="Shares the form teacher's homeroom rights — attendance, class remark, full report access — for this stream.">
            <select value={form.assistantFormTeacherId} onChange={e => set('assistantFormTeacherId', e.target.value)} className={iCls()}>
              <option value="">No assistant assigned</option>
              {teacherList.filter(t => (t.id ?? t._id) !== form.formTeacherId).map(t => (
                <option key={t.id ?? t._id} value={t.id ?? t._id}>
                  {t.title ? `${t.title} ` : ''}{t.firstName} {t.lastName}
                </option>
              ))}
            </select>
          </FField>

          <div className="grid grid-cols-2 gap-4">
            <FField label="Room">
              <input value={form.room} onChange={e => set('room', e.target.value)}
                placeholder="e.g. Room 12" className={iCls()} />
            </FField>
            <FField label="Capacity">
              <input type="number" min="1" max="500" value={form.capacity}
                onChange={e => set('capacity', e.target.value)}
                placeholder="Max students" className={iCls()} />
            </FField>
          </div>

          <FField label="Status">
            <select value={form.status} onChange={e => set('status', e.target.value)} className={iCls()}>
              <option value="active">Active</option>
              <option value="inactive">Inactive</option>
            </select>
          </FField>
        </form>

        <div className="flex items-center justify-end gap-3 px-6 py-4 border-t border-slate-100 bg-slate-50/50">
          <button onClick={onClose} className="px-4 py-2 text-sm font-medium text-slate-600 hover:text-slate-800 transition-colors">
            Cancel
          </button>
          <button
            onClick={submit}
            disabled={mutation.isPending}
            className="flex items-center gap-2 bg-slate-900 hover:bg-slate-800 disabled:opacity-50 text-white text-sm font-medium px-5 py-2 rounded-lg transition-colors"
          >
            {mutation.isPending ? <Loader2 size={14} className="animate-spin" /> : <CheckCircle2 size={14} />}
            {mutation.isPending ? 'Creating…' : 'Create Stream'}
          </button>
        </div>
      </motion.div>
    </>
  );
}

function FField({ label, error, hint, children }) {
  return (
    <div className="space-y-1.5">
      <label className="block text-xs font-medium text-slate-700">{label}</label>
      {children}
      {hint && !error && <p className="text-[11px] text-slate-400">{hint}</p>}
      {error && <p className="text-[11px] text-red-500">{error}</p>}
    </div>
  );
}
function iCls(error) {
  return `w-full text-sm px-3 py-2 rounded-lg border ${error ? 'border-red-300' : 'border-slate-200 focus:border-slate-400'} bg-white focus:outline-none focus:ring-2 ${error ? 'focus:ring-red-500/20' : 'focus:ring-slate-900/10'} text-slate-800 placeholder-slate-400 transition`;
}

/* ── Edit Stream Slide-Over ───────────────────────────────── */
function EditStreamSlideOver({ stream, cls, onClose, onSaved }) {
  const edit = useSafeEdit({
    record: stream,
    load: () => streamsApi.get(stream.id ?? stream._id),
    toForm: s => ({
      name:          s.name          ?? '',
      formTeacherId: s.formTeacherId ?? '',
      assistantFormTeacherId: s.assistantFormTeacherId ?? '',
      room:          s.room          ?? '',
      capacity:      s.capacity != null ? String(s.capacity) : '',
      status:        s.status        ?? 'active',
    }),
    send: (k, v) => (k === 'capacity' ? (v === '' ? null : Number(v)) : v),
  });
  const { form, setForm } = edit;
  const [errors, setErrors] = useState({});

  const { data: teachersData } = useQuery({
    queryKey: ['teachers', { limit: 200, status: 'active' }],
    queryFn:  () => teachersApi.list({ limit: 200, status: 'active' }),
    staleTime: 5 * 60_000,
  });
  const teacherList = teachersData?.data ?? [];

  const clash = edit.rows(
    { name: 'Stream name', formTeacherId: 'Form teacher', assistantFormTeacherId: 'Assistant / co-homeroom teacher', room: 'Room', capacity: 'Capacity', status: 'Status' },
    (k, v) => {
      if (k === 'status') return v === 'inactive' ? 'Inactive' : 'Active';
      if (!v || !k.endsWith('TeacherId')) return v;
      const t = teacherList.find(x => (x.id ?? x._id) === v);
      return t ? `${t.title ? `${t.title} ` : ''}${t.firstName} ${t.lastName}` : 'Someone no longer in the list';
    },
  );

  const mutation = useMutation({
    mutationFn: data => streamsApi.update(stream.id ?? stream._id, data),
    onSuccess:  onSaved,
    onError:    async err => { const m = await edit.failed(err, 'Failed to update stream'); setErrors(m ? { _server: m } : {}); },
  });

  function set(field, val) {
    setForm(f => ({ ...f, [field]: val }));
    setErrors(e => { const n={...e}; delete n[field]; return n; });
  }

  function validate() {
    const e = {};
    if (!form.name.trim()) e.name = 'Stream name is required';
    return e;
  }

  function submit(ev) {
    ev.preventDefault();
    const e = validate();
    if (Object.keys(e).length) { setErrors(e); return; }
    if (clash.length) return;
    const payload = edit.payload();
    if (!payload) { onClose(); return; }
    mutation.mutate(payload);
  }

  return (
    <>
      <motion.div initial={{ opacity:0 }} animate={{ opacity:1 }} exit={{ opacity:0 }}
        className="fixed inset-0 bg-slate-900/30 backdrop-blur-sm z-40" onClick={onClose} />
      <motion.div
        initial={{ x:'100%' }} animate={{ x:0 }} exit={{ x:'100%' }}
        transition={{ type:'spring', damping:30, stiffness:300 }}
        className="fixed right-0 top-0 h-full w-full max-w-md bg-white shadow-2xl z-50 flex flex-col"
      >
        <div className="flex items-center justify-between px-6 py-5 border-b border-slate-100">
          <div>
            <h2 className="text-base font-semibold text-slate-900">Edit Stream</h2>
            <p className="text-xs text-slate-400 mt-0.5">
              Stream {stream.name} · <span className="font-medium text-slate-600">{cls.name}</span>
            </p>
          </div>
          <button onClick={onClose} className="text-slate-400 hover:text-slate-600 p-1 rounded-lg hover:bg-slate-100 transition">
            <X size={18} />
          </button>
        </div>

        <form onSubmit={submit} className="flex-1 overflow-y-auto px-6 py-5 space-y-4">
          {errors._server && (
            <div className="flex items-center gap-2 bg-red-50 text-red-700 text-sm px-3 py-2.5 rounded-lg border border-red-200">
              <AlertTriangle size={15} className="shrink-0" />{errors._server}
            </div>
          )}

          <EditClash rows={clash} what="this stream" />

          <FField label="Stream Name *" error={errors.name}
            hint="e.g. A, B, East, Red — a short label to identify this teaching group">
            <input value={form.name} onChange={e => set('name', e.target.value)}
              placeholder="e.g. A" className={iCls(errors.name)} />
          </FField>

          <FField label="Form Teacher">
            <select value={form.formTeacherId} onChange={e => set('formTeacherId', e.target.value)} className={iCls()}>
              <option value="">No teacher assigned</option>
              {teacherList.map(t => (
                <option key={t.id ?? t._id} value={t.id ?? t._id}>
                  {t.title ? `${t.title} ` : ''}{t.firstName} {t.lastName}
                </option>
              ))}
            </select>
          </FField>

          <FField label="Assistant / Co-Homeroom Teacher" hint="Shares the form teacher's homeroom rights — attendance, class remark, full report access — for this stream.">
            <select value={form.assistantFormTeacherId} onChange={e => set('assistantFormTeacherId', e.target.value)} className={iCls()}>
              <option value="">No assistant assigned</option>
              {teacherList.filter(t => (t.id ?? t._id) !== form.formTeacherId).map(t => (
                <option key={t.id ?? t._id} value={t.id ?? t._id}>
                  {t.title ? `${t.title} ` : ''}{t.firstName} {t.lastName}
                </option>
              ))}
            </select>
          </FField>

          <div className="grid grid-cols-2 gap-4">
            <FField label="Room">
              <input value={form.room} onChange={e => set('room', e.target.value)}
                placeholder="e.g. Room 12" className={iCls()} />
            </FField>
            <FField label="Capacity">
              <input type="number" min="1" max="500" value={form.capacity}
                onChange={e => set('capacity', e.target.value)}
                placeholder="Max students" className={iCls()} />
            </FField>
          </div>

          <FField label="Status">
            <select value={form.status} onChange={e => set('status', e.target.value)} className={iCls()}>
              <option value="active">Active</option>
              <option value="inactive">Inactive</option>
            </select>
          </FField>
        </form>

        <div className="flex items-center justify-end gap-3 px-6 py-4 border-t border-slate-100 bg-slate-50/50">
          <button onClick={onClose} className="px-4 py-2 text-sm font-medium text-slate-600 hover:text-slate-800 transition-colors">
            Cancel
          </button>
          <button
            onClick={submit}
            disabled={mutation.isPending || clash.length > 0}
            className="flex items-center gap-2 bg-slate-900 hover:bg-slate-800 disabled:opacity-50 text-white text-sm font-medium px-5 py-2 rounded-lg transition-colors"
          >
            {mutation.isPending ? <Loader2 size={14} className="animate-spin" /> : <CheckCircle2 size={14} />}
            {mutation.isPending ? 'Saving…' : 'Save Changes'}
          </button>
        </div>
      </motion.div>
    </>
  );
}

/* ── Stream Students Panel ────────────────────────────────── */
function StreamStudentsPanel({ stream, cls, onClose }) {
  const qc = useQueryClient();
  const [showPicker, setShowPicker] = useState(false);
  const [search,     setSearch]     = useState('');
  const [toast,      setToast]      = useState(null);

  const streamId = stream.id ?? stream._id;
  const classId  = cls.id ?? cls._id;

  const { data: streamStudentsData, isLoading: loadingStream, error: streamError, refetch: refetchStream } = useQuery({
    queryKey: ['stream-students', streamId],
    queryFn:  () => streamsApi.students(streamId, { limit: 200, status: 'active' }),
    staleTime: 30_000,
  });
  const streamStudents = streamStudentsData?.data ?? [];

  const { data: classStudentsData, isLoading: loadingClass } = useQuery({
    queryKey: ['class-students-unassigned', classId, streamId],
    queryFn:  () => studentsApi.list({ classId, limit: 300, status: 'active' }),
    enabled:  showPicker,
    staleTime: 30_000,
  });
  const classStudents = classStudentsData?.data ?? [];
  const streamStudentIds = new Set(streamStudents.map(s => s.id ?? s._id));
  const unassigned = classStudents.filter(s => {
    const id = s.id ?? s._id;
    if (streamStudentIds.has(id)) return false;
    if (!search.trim()) return true;
    const q = search.toLowerCase();
    return `${s.firstName} ${s.lastName}`.toLowerCase().includes(q) ||
           (s.admissionNumber ?? '').toLowerCase().includes(q);
  });

  const { mutate: assign, isPending: assigning } = useMutation({
    mutationFn: studentId => studentsApi.update(studentId, {
      streamId:   streamId,
      streamName: stream.name,
    }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['stream-students', streamId] });
      qc.invalidateQueries({ queryKey: ['class-students-unassigned', classId, streamId] });
      qc.invalidateQueries({ queryKey: ['streams', { classId }] });
      setToast({ msg: 'Student assigned to stream', type: 'success' });
      setTimeout(() => setToast(null), 3000);
    },
    onError: err => setToast({ msg: err?.message ?? 'Failed to assign student', type: 'error' }),
  });

  const { mutate: unassign, isPending: unassigning } = useMutation({
    mutationFn: studentId => studentsApi.update(studentId, {
      streamId:   null,
      streamName: null,
    }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['stream-students', streamId] });
      qc.invalidateQueries({ queryKey: ['class-students-unassigned', classId, streamId] });
      qc.invalidateQueries({ queryKey: ['streams', { classId }] });
      setToast({ msg: 'Student removed from stream', type: 'success' });
      setTimeout(() => setToast(null), 3000);
    },
    onError: err => setToast({ msg: err?.message ?? 'Failed to remove student', type: 'error' }),
  });

  return (
    <>
      <motion.div initial={{ opacity:0 }} animate={{ opacity:1 }} exit={{ opacity:0 }}
        className="fixed inset-0 bg-slate-900/30 backdrop-blur-sm z-40" onClick={onClose} />
      <motion.div
        initial={{ x:'100%' }} animate={{ x:0 }} exit={{ x:'100%' }}
        transition={{ type:'spring', damping:30, stiffness:300 }}
        className="fixed right-0 top-0 h-full w-full max-w-lg bg-white shadow-2xl z-50 flex flex-col"
      >
        {/* Header */}
        <div className="flex items-center justify-between px-6 py-5 border-b border-slate-100">
          <div>
            <h2 className="text-base font-semibold text-slate-900">Stream {stream.name} — Students</h2>
            <p className="text-xs text-slate-400 mt-0.5">
              <span className="font-medium text-slate-600">{cls.name}</span>{!streamError && ` · ${streamStudents.length} enrolled`}
            </p>
          </div>
          <button onClick={onClose} className="text-slate-400 hover:text-slate-600 p-1 rounded-lg hover:bg-slate-100 transition">
            <X size={18} />
          </button>
        </div>

        {/* Toast */}
        <AnimatePresence>
          {toast && (
            <motion.div
              initial={{ opacity:0, y:-8 }} animate={{ opacity:1, y:0 }} exit={{ opacity:0, y:-8 }}
              className={`mx-6 mt-4 flex items-center gap-2 px-3 py-2.5 rounded-lg text-sm ${
                toast.type === 'success' ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                                         : 'bg-red-50 text-red-700 border border-red-200'
              }`}
            >
              {toast.type === 'success' ? <CheckCircle2 size={14} /> : <AlertTriangle size={14} />}
              {toast.msg}
            </motion.div>
          )}
        </AnimatePresence>

        {/* Assign button */}
        <div className="px-6 pt-4 pb-2 flex items-center justify-between">
          <span className="text-xs font-medium text-slate-500 uppercase tracking-wide">Enrolled students</span>
          <button
            onClick={() => setShowPicker(p => !p)}
            className="flex items-center gap-1.5 text-xs font-medium text-violet-600 hover:text-violet-800 transition"
          >
            <UserPlus size={13} />
            {showPicker ? 'Hide picker' : 'Assign student'}
          </button>
        </div>

        {/* Inline student picker */}
        <AnimatePresence>
          {showPicker && (
            <motion.div
              initial={{ height:0, opacity:0 }} animate={{ height:'auto', opacity:1 }} exit={{ height:0, opacity:0 }}
              className="overflow-hidden border-b border-slate-100"
            >
              <div className="px-6 pb-4 space-y-3">
                <div className="relative">
                  <Search size={13} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
                  <input
                    value={search}
                    onChange={e => setSearch(e.target.value)}
                    placeholder="Search by name or admission number…"
                    className="w-full text-sm pl-8 pr-3 py-2 rounded-lg border border-slate-200 focus:border-slate-400 focus:outline-none focus:ring-2 focus:ring-slate-900/10 text-slate-800 placeholder-slate-400"
                  />
                </div>
                {loadingClass ? (
                  <div className="flex items-center gap-2 text-xs text-slate-400 py-2">
                    <Loader2 size={12} className="animate-spin" /> Loading class students…
                  </div>
                ) : unassigned.length === 0 ? (
                  <p className="text-xs text-slate-400 py-2">
                    {search ? 'No matching students' : 'All students in this class are already assigned to a stream'}
                  </p>
                ) : (
                  <div className="max-h-48 overflow-y-auto space-y-1">
                    {unassigned.map(st => (
                      <div key={st.id ?? st._id} className="flex items-center justify-between gap-3 px-3 py-2 rounded-lg hover:bg-slate-50">
                        <div>
                          <p className="text-sm font-medium text-slate-800">{st.firstName} {st.lastName}</p>
                          {st.admissionNumber && (
                            <p className="text-[11px] text-slate-400">{st.admissionNumber}</p>
                          )}
                        </div>
                        <button
                          onClick={() => assign(st.id ?? st._id)}
                          disabled={assigning}
                          className="flex items-center gap-1 text-xs font-medium text-violet-600 hover:text-violet-800 disabled:opacity-50 transition shrink-0"
                        >
                          {assigning ? <Loader2 size={11} className="animate-spin" /> : <UserPlus size={11} />}
                          Assign
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </motion.div>
          )}
        </AnimatePresence>

        {/* Current stream students */}
        <div className="flex-1 overflow-y-auto px-6 py-3">
          {loadingStream ? (
            <div className="flex items-center gap-2 text-xs text-slate-400 py-4">
              <Loader2 size={12} className="animate-spin" /> Loading students…
            </div>
          ) : streamError ? (
            <RosterProblem message={rosterMessage(streamError)} onRetry={streamError.status === 403 ? null : refetchStream} />
          ) : streamStudents.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-16 text-slate-400">
              <Users size={28} className="mb-2 opacity-40" />
              <p className="text-sm font-medium text-slate-600">No students in this stream</p>
              <p className="text-xs mt-1">Use "Assign student" above to add students from {cls.name}</p>
            </div>
          ) : (
            <div className="space-y-1">
              {streamStudents.map(st => (
                <div key={st.id ?? st._id} className="flex items-center justify-between gap-3 px-3 py-2.5 rounded-lg hover:bg-slate-50 group">
                  <div>
                    <p className="text-sm font-medium text-slate-800">{st.firstName} {st.lastName}</p>
                    <p className="text-[11px] text-slate-400">
                      {[st.admissionNumber, st.gender].filter(Boolean).join(' · ')}
                    </p>
                  </div>
                  <button
                    onClick={() => unassign(st.id ?? st._id)}
                    disabled={unassigning}
                    className="opacity-0 group-hover:opacity-100 flex items-center gap-1 text-xs font-medium text-slate-400 hover:text-red-500 disabled:opacity-50 transition shrink-0"
                    title="Remove from stream"
                  >
                    {unassigning ? <Loader2 size={11} className="animate-spin" /> : <UserMinus size={11} />}
                    Remove
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="px-6 py-4 border-t border-slate-100 bg-slate-50/50 flex items-center justify-between">
          <p className="text-xs text-slate-400">{!streamError && `${streamStudents.length} student${streamStudents.length !== 1 ? 's' : ''} enrolled`}</p>
          <button onClick={onClose} className="px-4 py-2 text-sm font-medium text-slate-600 hover:text-slate-800 transition-colors">
            Close
          </button>
        </div>
      </motion.div>
    </>
  );
}
