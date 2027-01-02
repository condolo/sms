/**
 * Student Portal Dashboard
 * Layout: Sidebar + Main. Sidebar brand (name/logo/badge colour) inherits
 * the signed-in student's own school via session.school + useSchoolTheme —
 * same pattern as the admin Sidebar.jsx, not hardcoded to any one school.
 * Sidebar becomes an off-canvas drawer below the lg breakpoint.
 * Data: all fetched from /api/student-portal/dashboard (unchanged).
 */
import { useState, useEffect, useMemo, useRef } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { useNavigate } from 'react-router-dom';
import useAuthStore from '@/store/auth.js';
import { useSchoolTheme } from '@/hooks/useSchoolTheme.js';
import {
  LayoutDashboard, Calendar, BookCheck, Bus, CheckCircle, Clock,
  Download, GraduationCap, LogOut, AlertCircle,
  BookOpen, Lock, Bell, MessageSquare, Activity, Star, Megaphone,
  MapPin, Play, MonitorPlay, CalendarCheck, Menu, X, LifeBuoy,
  KeyRound, Eye, EyeOff, Loader2, Send,
} from 'lucide-react';
import NotificationBell from '@/components/layout/NotificationBell.jsx';
import MobileAppWishlistPromo from '@/components/MobileAppWishlistPromo.jsx';
import FloatingHelp from '@/components/help/FloatingHelp.jsx';
import TransportRideCard from '@/components/transport/TransportRideCard.jsx';
import OversightNotice from '@/pages/messages/components/OversightNotice.jsx';
import { useDialogBehavior, trapTabKey } from '@/ui/Dialog.jsx';
import { auth as authApi, studentMessaging, studentPortalApi } from '@/api/client.js';
import { lessonTeachers, lessonIsForStream, isCombined } from '@/utils/lessonLabels.js';

/* The school's own name for its homework mark, e.g. "Presentation"; null while it is still called homework. */
const ownName = (label) => (label && !/homework|assignment/i.test(label) ? label : null);

/* ── API ────────────────────────────────────────────────────────── */
const API_BASE = import.meta.env.VITE_API_BASE || '';
async function _fetch(path) {
  const res  = await fetch(`${API_BASE}${path}`, { credentials: 'include' });
  const json = await res.json();
  if (res.status === 401) {
    const err = new Error(json.error?.message || 'Session expired — please sign in again');
    err.code = 'auth_expired';
    throw err;
  }
  /* A 403 is a real access answer, not an expired session — show its
     (deliberately neutral) message instead of forcing a logout. */
  if (res.status === 403) {
    const err = new Error(json.error?.message || 'Unable to access this account. Please contact your school administrator.');
    err.code = json.error?.code || 'forbidden';
    throw err;
  }
  if (!json.success) throw new Error(json.error?.message || 'Failed to load');
  return json.data;
}

async function _downloadReport(rcId, label) {
  const res = await fetch(`${API_BASE}/api/report-cards/${rcId}/pdf`, { credentials: 'include' });
  if (!res.ok) {
    // b.error is { code, message } — reading it directly rendered
    // "[object Object]" so every failure looked the same. See the
    // identical fix in ParentDashboard.jsx's helpers.
    const b = await res.json().catch(() => ({}));
    throw new Error(b.error?.message || b.message || `Download failed (HTTP ${res.status})`);
  }
  const blob = await res.blob();
  const a    = document.createElement('a');
  a.href     = URL.createObjectURL(blob);
  a.download = `report-card-${label}.pdf`;
  a.click();
  URL.revokeObjectURL(a.href);
}

async function _downloadSnapshot(weekStart, label) {
  const res = await fetch(`${API_BASE}/api/student-portal/weekly-snapshot/${weekStart}/pdf`, { credentials: 'include' });
  if (!res.ok) {
    const b = await res.json().catch(() => ({}));
    throw new Error(b.error?.message || b.message || `Download failed (HTTP ${res.status})`);
  }
  const blob = await res.blob();
  const a    = document.createElement('a');
  a.href     = URL.createObjectURL(blob);
  a.download = `weekly-snapshot-${label}.pdf`;
  a.click();
  URL.revokeObjectURL(a.href);
}

/* ── Helpers ────────────────────────────────────────────────────── */
function _greeting() {
  const h = new Date().getHours();
  if (h < 12) return 'Good morning';
  if (h < 17) return 'Good afternoon';
  return 'Good evening';
}
function _fmtDate(iso) {
  if (!iso) return '—';
  return new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
}
function _daysUntil(dateStr) {
  if (!dateStr) return null;
  return Math.ceil((new Date(dateStr) - new Date()) / 86_400_000);
}
function _weekday(dateStr) {
  if (!dateStr) return '';
  return new Date(dateStr).toLocaleDateString('en-GB', { weekday: 'short' });
}
function _timeToMins(t = '') {
  const [h, m] = t.split(':').map(Number);
  return (h || 0) * 60 + (m || 0);
}
function _nowMins() {
  const n = new Date();
  return n.getHours() * 60 + n.getMinutes();
}
function _initials(name = '') {
  return name.trim().split(/\s+/).map(w => w[0]?.toUpperCase() ?? '').join('').slice(0, 2) || '??';
}

/* ── Sidebar nav items ──────────────────────────────────────────── */
const MY_SPACE_NAV = [
  { id: 'section-dashboard',   label: 'Dashboard',    Icon: LayoutDashboard },
  { id: 'section-timetable',   label: 'My Timetable', Icon: Calendar        },
  { id: 'section-grades',      label: 'My Grades',    Icon: BookCheck       },
  { id: 'section-attendance',  label: 'Attendance',   Icon: Activity        },
  { id: 'section-messages',    label: 'Messages',     Icon: MessageSquare   },
];
/* Shown only to a student who actually rides: a nav item that scrolls to an
   empty "no transport" card is noise on a dashboard. */
const TRANSPORT_NAV = { id: 'section-transport', label: 'Transport', Icon: Bus };
const LEARNING_NAV = [
  { id: 'section-lessons',     label: 'Lesson Notes', Icon: BookOpen      },
  { id: 'section-exams',       label: 'Exams',        Icon: CalendarCheck },
];

/* ── Stat card ──────────────────────────────────────────────────── */
function StatCard({ id, iconBg, Icon, iconColor, label, value, valueColor, sub, subHighlight }) {
  return (
    <div id={id} className="bg-white rounded-[10px] border border-slate-200 shadow-sm p-[18px]">
      <div className={`w-[38px] h-[38px] rounded-[9px] flex items-center justify-center mb-3 ${iconBg}`}>
        <Icon size={18} className={iconColor} />
      </div>
      <div className="text-[11px] font-semibold text-slate-500 uppercase tracking-[0.04em] mb-2">{label}</div>
      <div className={`text-[26px] font-extrabold leading-none ${valueColor ?? 'text-slate-900'}`}>{value}</div>
      <div className="text-[12px] text-slate-500 mt-1.5">
        {subHighlight && <span className="font-semibold">{subHighlight} </span>}
        {sub}
      </div>
    </div>
  );
}

/* ── Progress bar (animated) ────────────────────────────────────── */
function GradeBar({ id, label, pct, delay = 0 }) {
  const color = pct >= 80 ? 'bg-emerald-500' : pct >= 60 ? 'bg-indigo-500' : 'bg-amber-400';
  const textColor = pct >= 80 ? 'text-emerald-600' : pct >= 60 ? 'text-indigo-600' : 'text-amber-500';
  return (
    <div id={id}>
      <div className="flex items-center justify-between mb-1">
        <span className="text-[12px] text-slate-600">{label}</span>
        <span className={`text-[12px] font-bold ${textColor}`}>{pct}%</span>
      </div>
      <div className="h-[7px] bg-slate-100 rounded-full overflow-hidden">
        <motion.div
          className={`h-full rounded-full ${color}`}
          initial={{ width: 0 }}
          animate={{ width: `${pct}%` }}
          transition={{ duration: 0.7, delay, ease: 'easeOut' }}
        />
      </div>
    </div>
  );
}

/* Reported directly 2026-10-28: "parents dont have that clickable
   profile to update or change their password" — same gap on the
   Student Portal, same fix. POST /api/auth/change-password already
   works for any authenticated role (no role check at all, just
   authMiddleware scoped to the caller's own userId/schoolId); there
   was simply nowhere in this portal to reach it, since there's no
   /profile route nested under /student-dashboard. A self-contained
   modal, not a new page — same reasoning as ParentDashboard.jsx's own
   identical addition.

   Hoisted to a top-level component (not nested inside the main
   component's body) for the same reason ParentDashboard.jsx's
   ComposeMessageModal is — a function defined inside a render body gets
   a new identity every render, which would unmount/remount this modal
   and drop input focus on every keystroke. */
function ChangePasswordModal({ open, currentPw, newPw, confirmPw, onCurrentChange, onNewChange, onConfirmChange, showPws, onToggleShow, banner, saving, onClose, onSubmit }) {
  if (!open) return null;
  return (
    <AnimatePresence>
      <motion.div key="pw-backdrop" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
        className="fixed inset-0 bg-black/30 z-40" onClick={onClose} />
      <motion.div key="pw-dialog" initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: 12 }}
        role="dialog" aria-modal="true" aria-label="Change password"
        className="fixed inset-0 z-50 flex items-center justify-center p-4">
        <div className="bg-white rounded-2xl shadow-2xl w-full max-w-sm" onClick={e => e.stopPropagation()}>
          <div className="flex items-center justify-between px-5 py-4 border-b border-slate-100">
            <h3 className="text-sm font-semibold text-slate-900 flex items-center gap-2">
              <KeyRound size={14} className="text-slate-400" /> Change Password
            </h3>
            <button onClick={onClose} className="p-1 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100">
              <X size={16} />
            </button>
          </div>

          <form onSubmit={onSubmit} className="px-5 py-4 space-y-3">
            <div>
              <label className="text-[11px] font-semibold text-slate-500 uppercase tracking-wider">Current password</label>
              <input
                type={showPws ? 'text' : 'password'} autoComplete="current-password" autoFocus
                className="w-full mt-1 text-[13px] border border-slate-200 rounded-lg px-3 py-2 focus:outline-none focus:ring-1"
                value={currentPw} onChange={e => onCurrentChange(e.target.value)}
              />
            </div>
            <div>
              <label className="text-[11px] font-semibold text-slate-500 uppercase tracking-wider">New password</label>
              <input
                type={showPws ? 'text' : 'password'} autoComplete="new-password"
                className="w-full mt-1 text-[13px] border border-slate-200 rounded-lg px-3 py-2 focus:outline-none focus:ring-1"
                value={newPw} onChange={e => onNewChange(e.target.value)}
              />
            </div>
            <div>
              <label className="text-[11px] font-semibold text-slate-500 uppercase tracking-wider">Confirm new password</label>
              <input
                type={showPws ? 'text' : 'password'} autoComplete="new-password"
                className="w-full mt-1 text-[13px] border border-slate-200 rounded-lg px-3 py-2 focus:outline-none focus:ring-1"
                value={confirmPw} onChange={e => onConfirmChange(e.target.value)}
              />
            </div>
            <button type="button" onClick={onToggleShow} className="flex items-center gap-1.5 text-[11px] text-slate-400 hover:text-slate-600">
              {showPws ? <EyeOff size={12} /> : <Eye size={12} />} {showPws ? 'Hide' : 'Show'} passwords
            </button>

            {banner?.msg && (
              <p className={`text-[12px] ${banner.type === 'success' ? 'text-emerald-600' : 'text-red-600'}`}>{banner.msg}</p>
            )}

            <div className="flex justify-end gap-2 pt-1">
              <button type="button" onClick={onClose} className="text-[12px] font-medium text-slate-500 px-3 py-2 rounded-lg hover:bg-slate-50">
                Cancel
              </button>
              <button
                type="submit" disabled={saving}
                className="flex items-center gap-1.5 text-[12px] font-semibold text-white bg-emerald-700 hover:bg-emerald-800 px-4 py-2 rounded-lg disabled:opacity-50 transition"
              >
                {saving ? <Loader2 size={12} className="animate-spin" /> : <KeyRound size={12} />} {saving ? 'Updating…' : 'Update password'}
              </button>
            </div>
          </form>
        </div>
      </motion.div>
    </AnimatePresence>
  );
}

/* Student compose modal — recipients are server-resolved categories
   (subject teachers, class teacher, discipline, administration), never a
   free-text address. Hoisted to top level so keystrokes in the textarea
   never unmount it (same root-cause fix as ParentDashboard.jsx's
   ComposeMessageModal — a function defined inside a render body gets a
   new identity every render and would remount on each keystroke). */
function ComposeMessageModal({ open, sent, recipientOptions, form, onFormChange, error, sending, onClose, onSend, primary }) {
  /* Shared dialog behavior: Escape closes, page scroll locks, focus
     moves inside and returns to the trigger. Hooks run before the
     early return below. */
  const dialogRef = useRef(null);
  useDialogBehavior(open, onClose, dialogRef);
  if (!open) return null;
  return (
    <AnimatePresence>
      <motion.div key="compose-backdrop" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
        className="fixed inset-0 bg-black/30 z-40" onClick={onClose} />
      <motion.div key="compose-dialog" ref={dialogRef} initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: 12 }}
        role="dialog" aria-modal="true" aria-labelledby="student-compose-title"
        tabIndex={-1}
        onKeyDown={e => { if (e.key !== 'Escape') trapTabKey(e, e.currentTarget); }}
        className="fixed inset-0 z-50 flex items-center justify-center p-4">
        <div className="bg-white rounded-2xl shadow-2xl w-full max-w-md" onClick={e => e.stopPropagation()}>
          <div className="flex items-center justify-between px-5 py-4 border-b border-slate-100">
            <h3 id="student-compose-title" className="text-sm font-semibold text-slate-900">New Message</h3>
            <button onClick={onClose} aria-label="Close new message" className="p-1 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100">
              <X size={16} />
            </button>
          </div>

          {sent ? (
            <div className="px-5 py-8 text-center">
              <CheckCircle size={28} className="text-emerald-500 mx-auto mb-2" />
              <p className="text-sm font-medium text-slate-800">Message sent</p>
              <button onClick={onClose} className="mt-4 text-[12px] font-semibold px-4 py-2 rounded-lg text-white" style={{ background: primary }}>
                Done
              </button>
            </div>
          ) : (
            <div className="px-5 py-4 space-y-3">
              <div>
                <label className="text-[11px] font-semibold text-slate-500 uppercase tracking-wider">To</label>
                {recipientOptions === null ? (
                  <div className="h-9 rounded-lg bg-slate-100 animate-pulse mt-1" />
                ) : recipientOptions.length === 0 ? (
                  <p className="text-[12px] text-slate-400 mt-1">No one is set up to receive messages for you yet — contact the school office directly.</p>
                ) : (
                  <select
                    aria-label="Recipient"
                    className="w-full mt-1 text-[13px] border border-slate-200 rounded-lg px-3 py-2 focus:outline-none focus:ring-1"
                    value={form.category}
                    onChange={e => onFormChange(f => ({ ...f, category: e.target.value }))}
                  >
                    <option value="">Select who to message…</option>
                    {recipientOptions.map(opt => (
                      <option key={opt.key} value={opt.key}>{opt.label}</option>
                    ))}
                  </select>
                )}
              </div>
              <div>
                <label className="text-[11px] font-semibold text-slate-500 uppercase tracking-wider">Subject</label>
                <input
                  aria-label="Subject"
                  className="w-full mt-1 text-[13px] border border-slate-200 rounded-lg px-3 py-2 focus:outline-none focus:ring-1"
                  value={form.subject}
                  onChange={e => onFormChange(f => ({ ...f, subject: e.target.value }))}
                />
              </div>
              <div>
                <label className="text-[11px] font-semibold text-slate-500 uppercase tracking-wider">Message</label>
                <textarea
                  aria-label="Message"
                  rows={4}
                  className="w-full mt-1 text-[13px] border border-slate-200 rounded-lg px-3 py-2 resize-none focus:outline-none focus:ring-1"
                  value={form.body}
                  onChange={e => onFormChange(f => ({ ...f, body: e.target.value }))}
                />
              </div>
              {error && <p className="text-[12px] text-red-600">{error}</p>}
              <div className="flex justify-end gap-2 pt-1">
                <button onClick={onClose} className="text-[12px] font-medium text-slate-500 px-3 py-2 rounded-lg hover:bg-slate-50">
                  Cancel
                </button>
                <button
                  onClick={onSend}
                  disabled={sending || recipientOptions === null || recipientOptions.length === 0}
                  className="flex items-center gap-1.5 text-[12px] font-semibold text-white px-4 py-2 rounded-lg disabled:opacity-50"
                  style={{ background: primary }}
                >
                  <Send size={12} /> {sending ? 'Sending…' : 'Send'}
                </button>
              </div>
            </div>
          )}
        </div>
      </motion.div>
    </AnimatePresence>
  );
}

/* Student thread modal — the inbox half of the compose route. The
   server already exposes /student-portal/inbox and /threads/:id; this is
   the missing surface that made a student unable to read a teacher's
   reply. Hoisted to top level for the same input-focus reason as
   ComposeMessageModal. */
function StudentThreadModal({ open, thread, data, loading, error, reply, onReplyChange, sending, onSend, onClose, primary }) {
  const messages = data?.messages ?? [];
  const person = data?.counterpart ?? thread;
  /* Shared dialog behavior: Escape closes, page scroll locks, focus
     moves inside and returns to the trigger. Hooks run before the
     early return below. */
  const dialogRef = useRef(null);
  useDialogBehavior(open, onClose, dialogRef);
  if (!open) return null;
  return (
    <AnimatePresence>
      <motion.div key="thread-backdrop" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
        className="fixed inset-0 bg-black/30 z-40" onClick={onClose} />
      <motion.div key="thread-dialog" ref={dialogRef} initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: 12 }}
        role="dialog" aria-modal="true"
        aria-labelledby={person?.name ? 'student-thread-title' : undefined}
        aria-label={person?.name ? undefined : 'Conversation with the school office'}
        tabIndex={-1}
        onKeyDown={e => { if (e.key !== 'Escape') trapTabKey(e, e.currentTarget); }}
        className="fixed inset-0 z-50 flex items-center justify-center p-4">
        <div className="bg-white rounded-2xl shadow-2xl w-full max-w-2xl max-h-[85vh] flex flex-col" onClick={e => e.stopPropagation()}>
          <div className="flex items-start justify-between px-5 py-4 border-b border-slate-100">
            <div className="min-w-0">
              <h3 id="student-thread-title" className="text-sm font-semibold text-slate-900 truncate">{person?.name || 'School office'}</h3>
              <p className="text-[11px] text-slate-400 capitalize">{String(person?.role || 'staff').replace(/_/g, ' ')}</p>
            </div>
            <button onClick={onClose} aria-label="Close conversation" className="p-1 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100">
              <X size={16} />
            </button>
          </div>

          <div className="flex-1 overflow-y-auto px-5 py-4 space-y-3 bg-slate-50/60">
            {loading ? (
              <div className="flex items-center justify-center py-10 text-slate-400"><Loader2 size={18} className="animate-spin" /></div>
            ) : error ? (
              <p className="text-[12px] text-red-600 text-center py-6">{error}</p>
            ) : messages.length === 0 ? (
              <p className="text-[12px] text-slate-400 text-center py-8">No messages in this conversation yet.</p>
            ) : messages.map(m => (
              <div key={m.id} className={`flex ${m.mine ? 'justify-end' : 'justify-start'}`}>
                <div className={`max-w-[82%] rounded-2xl px-3.5 py-2.5 ${m.mine ? 'text-white rounded-br-md' : 'bg-white border border-slate-200 text-slate-700 rounded-bl-md'}`}
                  style={m.mine ? { background: primary } : undefined}>
                  {m.subject && <p className={`text-[11px] font-semibold mb-1 ${m.mine ? 'text-white/80' : 'text-slate-400'}`}>{m.subject}</p>}
                  <p className="text-[12.5px] leading-relaxed whitespace-pre-wrap">{m.body}</p>
                  <p className={`text-[9.5px] mt-1.5 ${m.mine ? 'text-white/60' : 'text-slate-400'}`}>{m.from} · {_fmtDate(m.at)}</p>
                </div>
              </div>
            ))}
          </div>

          <div className="border-t border-slate-100 px-5 py-3">
            {error && <p className="text-[11px] text-red-600 mb-2">{error}</p>}
            <div className="flex items-end gap-2">
              <textarea
                rows={2}
                aria-label="Write a reply"
                placeholder="Write a reply…"
                className="flex-1 text-[12.5px] border border-slate-200 rounded-xl px-3 py-2 resize-none focus:outline-none focus:ring-1"
                value={reply}
                onChange={e => onReplyChange(e.target.value)}
              />
              <button
                onClick={onSend}
                disabled={sending || !reply.trim()}
                className="flex items-center gap-1.5 text-[12px] font-semibold text-white px-4 py-2.5 rounded-xl disabled:opacity-50"
                style={{ background: primary }}
              >
                <Send size={12} /> {sending ? 'Sending…' : 'Send'}
              </button>
            </div>
          </div>
        </div>
      </motion.div>
    </AnimatePresence>
  );
}

/* ══════════════════════════════════════════════════════════════════
   MAIN COMPONENT
   ══════════════════════════════════════════════════════════════════ */
export default function StudentDashboard() {
  const navigate    = useNavigate();
  const logout      = useAuthStore(s => s.logout);
  const session     = useAuthStore(s => s.session);
  const mainRef     = useRef(null);

  const [data,        setData]        = useState(null);
  const [loading,     setLoading]     = useState(true);
  const [error,       setError]       = useState('');
  const [activeNav,   setActiveNav]   = useState('section-dashboard');
  const [downloading, setDownloading] = useState(null);
  const [dlError,     setDlError]     = useState('');
  const [latestWeek,  setLatestWeek]  = useState(null); // most recent Weekly Snapshot, or undefined if none generated yet
  // The dashboard payload carries only the next 4 exams — a glance, not a
  // list. GET /student-portal/exams is the wider read (a real window, up to
  // 200 rows), fetched on demand when the student asks to see them all.
  const [allExams,     setAllExams]     = useState(null);
  const [examsLoading, setExamsLoading] = useState(false);
  const [examsError,   setExamsError]   = useState('');
  // The bus this student rides. Its own read (the dashboard payload does not
  // carry transport), and the section only exists once we know there is a ride.
  const [ride,         setRide]         = useState(null);
  const [rideLoading,  setRideLoading]  = useState(false);
  const [rideError,    setRideError]    = useState('');
  const [mobileNavOpen, setMobileNavOpen] = useState(false);

  // Self-service password change — see ChangePasswordModal's own comment above.
  const [pwModalOpen, setPwModalOpen] = useState(false);
  const [currentPw,   setCurrentPw]   = useState('');
  const [newPw,       setNewPw]       = useState('');
  const [confirmPw,   setConfirmPw]   = useState('');
  const [pwShow,      setPwShow]      = useState(false);
  const [pwSaving,    setPwSaving]    = useState(false);
  const [pwBanner,    setPwBanner]    = useState({ type: '', msg: '' });

  // Student → teacher messaging — recipients are a server-resolved category
  // list (never a free-text address). See server/utils/parent-message-recipients.js.
  const [composeOpen,      setComposeOpen]      = useState(false);
  const [composeSent,      setComposeSent]      = useState(false);
  const [composeForm,      setComposeForm]      = useState({ category: '', subject: '', body: '' });
  const [composeError,     setComposeError]     = useState('');
  const [composeSending,   setComposeSending]   = useState(false);
  const [recipientOptions, setRecipientOptions] = useState(null); // null = loading

  // Student inbox — the read half. Backend routes already existed
  // (/student-portal/inbox and /threads/:id); this state gives them a UI.
  const [threads,         setThreads]         = useState([]);
  const [threadsLoading,  setThreadsLoading]  = useState(true);
  const [messagesTab,     setMessagesTab]     = useState('inbox'); // inbox | announcements
  const [activeThread,    setActiveThread]    = useState(null);
  const [threadData,      setThreadData]      = useState(null);
  const [threadLoading,   setThreadLoading]   = useState(false);
  const [threadError,     setThreadError]     = useState('');
  const [replyBody,       setReplyBody]       = useState('');
  const [replySending,    setReplySending]    = useState(false);

  function handlePasswordChange(e) {
    e.preventDefault();
    if (!currentPw) { setPwBanner({ type: 'error', msg: 'Current password is required.' }); return; }
    if (newPw.length < 8) { setPwBanner({ type: 'error', msg: 'New password must be at least 8 characters.' }); return; }
    if (newPw !== confirmPw) { setPwBanner({ type: 'error', msg: 'Passwords do not match.' }); return; }
    setPwSaving(true);
    setPwBanner({ type: '', msg: '' });
    authApi.changePassword({ currentPassword: currentPw, newPassword: newPw })
      .then(() => {
        setPwBanner({ type: 'success', msg: 'Password changed successfully. Use your new password next time you sign in.' });
        setCurrentPw(''); setNewPw(''); setConfirmPw('');
      })
      .catch(err => setPwBanner({ type: 'error', msg: err.message || 'Failed to change password.' }))
      .finally(() => setPwSaving(false));
  }

  /* ── Student → teacher messaging compose ─────────────────────────
     Recipients come from GET /student-portal/message-recipients — the
     server resolves the category to real staff userId(s) at send time,
     so a student can only ever reach their subject teachers, class
     teacher, discipline office, or administration. Never another
     student, never a parent. */
  function openCompose() {
    setComposeForm({ category: '', subject: '', body: '' });
    setComposeError('');
    setComposeSent(false);
    setComposeOpen(true);
    setRecipientOptions(null);
    studentMessaging.recipients()
      .then(r => setRecipientOptions(r?.data ?? []))
      .catch(() => setRecipientOptions([]));
  }
  function sendCompose() {
    if (!composeForm.category) { setComposeError('Choose who to message'); return; }
    if (!composeForm.subject.trim()) { setComposeError('Subject is required'); return; }
    if (!composeForm.body.trim()) { setComposeError('Message is required'); return; }
    setComposeSending(true);
    setComposeError('');
    studentMessaging.send({
      category: composeForm.category,
      subject:  composeForm.subject.trim(),
      body:     composeForm.body.trim(),
    })
      .then(() => {
        setComposeSent(true);
        setComposeForm({ category: '', subject: '', body: '' });
        loadThreads();
      })
      .catch(err => setComposeError(err.message || 'Could not send — please try again.'))
      .finally(() => setComposeSending(false));
  }

  function loadThreads() {
    setThreadsLoading(true);
    studentMessaging.inbox()
      .then(r => setThreads(r?.data?.threads ?? []))
      .catch(() => setThreads([]))
      .finally(() => setThreadsLoading(false));
  }

  function openThread(thread) {
    setActiveThread(thread);
    setThreadData(null);
    setThreadError('');
    setReplyBody('');
    setThreadLoading(true);
    studentMessaging.thread(thread.counterpartUserId)
      .then(r => {
        setThreadData(r?.data ?? null);
        // The thread endpoint marks the conversation read server-side;
        // tell the bell and refresh the list's unread dots.
        window.dispatchEvent(new Event('messages:read'));
        loadThreads();
      })
      .catch(err => setThreadError(err?.message || 'Could not load this conversation.'))
      .finally(() => setThreadLoading(false));
  }

  function sendReply() {
    const counterpartUserId = activeThread?.counterpartUserId;
    if (!counterpartUserId || !replyBody.trim()) return;
    setReplySending(true);
    setThreadError('');
    studentMessaging.reply(counterpartUserId, {
      body: replyBody.trim(),
      subject: activeThread.subject ? `Re: ${activeThread.subject}` : undefined,
    })
      .then(() => {
        setReplyBody('');
        return studentMessaging.thread(counterpartUserId);
      })
      .then(r => {
        setThreadData(r?.data ?? null);
        loadThreads();
      })
      .catch(err => setThreadError(err?.message || 'Could not send your reply.'))
      .finally(() => setReplySending(false));
  }

  /* ── Live per-school branding — same pattern as Sidebar.jsx (admin shell).
     The session snapshot is only the fallback: it is frozen at login time,
     so a school rename never showed until re-login, while the dashboard
     payload (data.school.name, live-read server-side) was already on
     screen below the header, visibly disagreeing with it. The spinner
     guard above means `data` is always present by the time this renders,
     so the live name wins in practice. ── */
  const authSchool      = data?.school?.name ? data.school : session?.school;
  const { primary, accent } = useSchoolTheme();
  const schoolBrandName = authSchool?.name ?? 'Student Portal';
  const schoolInitial   = schoolBrandName.trim().charAt(0).toUpperCase() || 'M';
  const schoolLogoUrl   = authSchool?.logoUrl ?? session?.school?.logoUrl ?? null;

  /* ── Auth guard + fetch ── */
  useEffect(() => {
    if (!session?.user)                  { navigate('/login',     { replace: true }); return; }
    if (session.user?.role !== 'student') { navigate('/dashboard', { replace: true }); return; }
    _fetch('/api/student-portal/dashboard')
      .then(d  => { setData(d); setLoading(false); })
      .catch(e => {
        if (e.code === 'auth_expired') { logout(); navigate('/login', { replace: true }); return; }
        setError(e.message); setLoading(false);
      });
    // Independent of the dashboard payload — its own endpoint, per the
    // confirmed self-service architecture (weekly-snapshots.js's shared
    // read logic, reached here via student-portal.js's RBAC-bypassed route).
    _fetch('/api/student-portal/weekly-snapshot/weeks')
      .then(({ weeks }) => setLatestWeek(weeks?.[0] ?? undefined))
      .catch(() => setLatestWeek(undefined));
    // The bus this student rides — its own endpoint (the dashboard payload does
    // not carry transport). A failure leaves the section hidden; a dashboard is
    // no place for a red box about a bus.
    setRideLoading(true);
    studentPortalApi.transport()
      .then(r => { setRide(r?.data ?? null); setRideError(''); })
      .catch(err => {
        setRide(null);
        if (err?.code === 'auth_expired') { logout(); navigate('/login', { replace: true }); return; }
        setRideError(err?.message || 'Transport details could not be loaded.');
      })
      .finally(() => setRideLoading(false));
    loadThreads();
  }, []);

  /* ── "See all exams" ──     One request for the whole window, not a second dashboard payload: the
     route clamps to 120 days and 200 rows itself, so the client asks plainly
     and shows whatever comes back. Collapsing restores the dashboard's 4. */
  async function loadAllExams() {
    setExamsLoading(true);
    setExamsError('');
    try {
      const from = new Date().toISOString().slice(0, 10);
      const to = new Date(Date.now() + 120 * 86400000).toISOString().slice(0, 10);
      const res = await studentPortalApi.exams({ from, to });
      setAllExams(Array.isArray(res?.data) ? res.data : []);
    } catch (err) {
      setExamsError(err?.message || 'Could not load the full exam list.');
    } finally {
      setExamsLoading(false);
    }
  }

  function toggleAllExams() {
    if (allExams) { setAllExams(null); setExamsError(''); return; }
    loadAllExams();
  }

  /* ── Scroll to section helper ──
     scrollIntoView (not el.offsetTop math) — robust regardless of any
     transformed/positioned ancestor between the anchor and mainRef, and
     regardless of the topbar's height offsetting main from the document
     origin. See ParentDashboard.jsx's scrollToSection for the full story. */
  function scrollToSection(sectionId) {    setActiveNav(sectionId);
    setMobileNavOpen(false);
    if (sectionId === 'section-messages') setMessagesTab('inbox');
    const el = document.getElementById(sectionId);
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  /* The sidebar (and the scroll-spy below) gain a Transport entry only when
     there is a ride to show — see TRANSPORT_NAV. Declared BEFORE the spy,
     which lists it in its dependency array. */
  const hasRide  = (ride?.assignments ?? []).length > 0;
  const mySpaceNav = useMemo(
    () => (hasRide ? [...MY_SPACE_NAV, TRANSPORT_NAV] : MY_SPACE_NAV),
    [hasRide],
  );

  /* ── Scroll-spy — keep the sidebar highlight in sync with the section
     actually in view. Without this the highlight went stale the moment a
     student scrolled by hand (it only ever changed on a nav click).
     The dashboard is a two-column grid, so DOM order ≠ nav order: pick
     whichever nav-linked section's top edge has passed the scroll
     container's top edge and sits closest to it, rather than trusting
     either list's order. Depends on `data` because the section anchors
     only exist once the dashboard payload has rendered (this component
     returns a spinner before that, so mainRef is null on first mount). ── */
  useEffect(() => {
    const main = mainRef.current;
    if (!main) return;
    const ids = [...mySpaceNav, ...LEARNING_NAV].map(n => n.id);

    function onScroll() {
      const mainTop = main.getBoundingClientRect().top;
      let best = null;
      let bestDelta = -Infinity; // largest delta that has still passed the top edge
      let closest = ids[0];
      let closestAbs = Infinity; // fallback: nearest to the top edge either way
      for (const id of ids) {
        const el = document.getElementById(id);
        if (!el) continue;
        const delta = el.getBoundingClientRect().top - mainTop;
        const abs = Math.abs(delta);
        if (abs < closestAbs) { closestAbs = abs; closest = id; }
        if (delta <= 12 && delta > bestDelta) { bestDelta = delta; best = id; }
      }
      const next = best ?? closest;
      setActiveNav(prev => (prev === next ? prev : next));
    }

    main.addEventListener('scroll', onScroll, { passive: true });
    return () => main.removeEventListener('scroll', onScroll);
  }, [data, mySpaceNav]);

  /* ── Loading state ── */
  if (loading) return (
    <div id="student-portal-loading" className="min-h-screen bg-slate-50 flex items-center justify-center">
      <div className="flex flex-col items-center gap-3">
        <div className="w-10 h-10 border-4 border-emerald-500 border-t-transparent rounded-full animate-spin" />
        <p className="text-sm text-slate-500">Loading your dashboard…</p>
      </div>
    </div>
  );

  /* ── Error state ── */
  if (error) return (
    <div id="student-portal-error" className="min-h-screen bg-slate-50 flex items-center justify-center p-6">
      <div className="bg-white rounded-2xl border border-red-100 p-8 max-w-md text-center">
        <AlertCircle size={32} className="text-red-400 mx-auto mb-3" />
        <p className="text-slate-700 font-medium mb-1">
          {error.startsWith('Unable to access') ? 'Unable to access account' : 'Could not load dashboard'}
        </p>
        <p className="text-sm text-slate-400 mb-4">
          {error.startsWith('Unable to access') ? 'Please contact your school administrator.' : error}
        </p>
        <button onClick={() => { logout(); navigate('/login', { replace: true }); }}
          className="text-sm text-emerald-600 hover:underline">Sign out</button>
      </div>
    </div>
  );

  /* ── Destructure API response ── */
  const {
    student, school, attendance, feeBalance, feeClearancePct, nextFeeDueDate,
    lessonsCoverage, subjectMarks, assignmentLabel, timetableToday, reportCards,
    classTeacher, behaviourSummary, upcomingExams, announcements, upcomingEvents, calendarEvents = upcomingEvents,
    borrowedBooks,
  } = data;

  const unreadThreads = threads.reduce((sum, t) => sum + (Number(t.unread) || 0), 0);

  /* ── Derived values ── */
  const portalConfig   = school?.portalConfig ?? {};
  const rcThreshold    = portalConfig.reportCardFeeThreshold ?? 100;
  const rcLocked       = rcThreshold > 0 && (feeClearancePct ?? 100) < rcThreshold;

  const firstName  = student.firstName ?? student.name?.split(' ')[0] ?? student.name ?? 'Student';
  const initials   = _initials(student.name);
  const nowMins    = _nowMins();
  const activeSlot = timetableToday.find(s => _timeToMins(s.startTime) <= nowMins && nowMins < _timeToMins(s.endTime)) ?? null;
  const nextSlot   = timetableToday.find(s => _timeToMins(s.startTime) > nowMins) ?? null;

  /* My Average — the latest published report card's real average. Used
     to be computed from lessonsCoverage (curriculum coverage % — how much
     of the syllabus has been taught, not how the student actually did),
     which showed on this exact stat card as if it were an academic
     average. A student/parent has no permission to read live Markbook
     marks at all (see server/utils/repairPermissions.js), so this is the
     one real number available to them — never anything provisional. */
  const myAvg = reportCards[0]?.averageScore ?? null;

  /* Fee display — feeBalance is null when portalConfig.studentCanSeeFees
     is off (Security Baseline Register, CFG-09); null <= 0 is true in JS,
     which previously made an unpaid-but-hidden balance render as "Cleared"
     the moment the server started correctly withholding it. Currently
     unused in this file's JSX, but fixed here rather than left wrong for
     whoever reaches for it next. */
  const feesVisible = feeBalance !== null;
  const feePaid     = feesVisible && feeBalance <= 0;
  const feeDisplay  = !feesVisible ? null : feePaid ? 'Cleared' : `KSh ${feeBalance.toLocaleString()}`;

  /* Behaviour */
  const { totalPoints = 0, badgeLevel } = behaviourSummary ?? {};

  /* Current term label */
  const termLabel = school?.currentTerm
    ? `${school.currentTerm} · ${school.academicYear ?? ''}`
    : school?.academicYear ?? 'Current Term';

  function handleLogout() { logout(); navigate('/login', { replace: true }); }

  /* ════════════════════════════════════════════════════════════════
     RENDER
     ════════════════════════════════════════════════════════════════ */
  return (
    <div id="student-portal-root" className="flex h-screen overflow-hidden bg-[#f8fafc]">

      {/* ══ MOBILE SIDEBAR BACKDROP ══════════════════════════════ */}
      {mobileNavOpen && (
        <div
          id="student-sidebar-backdrop"
          className="fixed inset-0 bg-black/40 z-30 lg:hidden"
          onClick={() => setMobileNavOpen(false)}
        />
      )}

      {/* ══ SIDEBAR ══════════════════════════════════════════════ */}
      <aside
        id="student-sidebar"
        className={`fixed lg:static inset-y-0 left-0 z-40 w-[220px] bg-[#064e3b] flex flex-col flex-shrink-0 h-full transition-transform duration-200 lg:translate-x-0 ${mobileNavOpen ? 'translate-x-0' : '-translate-x-full'}`}
      >

        {/* Brand */}
        <div id="sidebar-brand" className="px-4 py-5 border-b border-[#065f46] flex items-center justify-between">
          <div className="flex items-center gap-2.5 min-w-0">
            {schoolLogoUrl ? (
              <img
                src={schoolLogoUrl}
                alt={schoolBrandName}
                id="sidebar-logo-icon"
                className="w-[34px] h-[34px] rounded-[8px] object-contain bg-white/10 p-0.5 flex-shrink-0"
              />
            ) : (
              <div
                id="sidebar-logo-icon"
                className="w-[34px] h-[34px] rounded-[8px] flex items-center justify-center text-white font-extrabold text-base flex-shrink-0"
                style={{ background: `linear-gradient(135deg, ${primary}, ${accent})` }}
              >
                {schoolInitial}
              </div>
            )}
            <div className="min-w-0">
              <div id="sidebar-brand-name" className="text-white font-bold text-[15px] leading-tight truncate">{schoolBrandName}</div>
              <div className="text-[11px] text-emerald-300 mt-0.5">Student Portal</div>
            </div>
          </div>
          <button
            id="sidebar-mobile-close"
            onClick={() => setMobileNavOpen(false)}
            className="lg:hidden flex-shrink-0 p-1 text-emerald-300 hover:text-white"
            aria-label="Close menu"
          >
            <X size={18} />
          </button>
        </div>

        {/* Navigation */}
        <nav id="sidebar-nav" className="flex-1 px-2 py-3 overflow-y-auto">

          <p className="text-[10px] font-semibold text-emerald-400 uppercase tracking-[0.06em] px-2 py-2 mb-1">
            My Space
          </p>

          {mySpaceNav.map(({ id, label, Icon }) => (
            <button
              key={id}
              id={`nav-btn-${id}`}
              onClick={() => scrollToSection(id)}
              className={`w-full flex items-center gap-2.5 px-2.5 py-[8px] rounded-[7px] mb-[1px] text-[13px] font-medium transition-colors text-left
                ${activeNav === id
                  ? 'bg-[#065f46] text-white'
                  : 'text-emerald-200 hover:bg-[#065f46]/60 hover:text-white'
                }`}
            >
              <Icon size={15} className="flex-shrink-0 opacity-85" />
              <span className="flex-1">{label}</span>
              {/* Messages badge — unread direct conversations, not every
                  announcement (which has no read state of its own). */}
              {id === 'section-messages' && unreadThreads > 0 && (
                <span
                  id="sidebar-messages-badge"
                  className="bg-red-500 text-white text-[10px] font-bold px-[6px] py-[1px] rounded-full leading-snug"
                >
                  {unreadThreads}
                </span>
              )}
            </button>
          ))}

          <p className="text-[10px] font-semibold text-emerald-400 uppercase tracking-[0.06em] px-2 py-2 mt-3 mb-1">
            Learning
          </p>

          {LEARNING_NAV.map(({ id, label, Icon }) => (
            <button
              key={id}
              id={`nav-btn-${id}`}
              onClick={() => scrollToSection(id)}
              className={`w-full flex items-center gap-2.5 px-2.5 py-[8px] rounded-[7px] mb-[1px] text-[13px] font-medium transition-colors text-left
                ${activeNav === id
                  ? 'bg-[#065f46] text-white'
                  : 'text-emerald-200 hover:bg-[#065f46]/60 hover:text-white'
                }`}
            >
              <Icon size={15} className="flex-shrink-0 opacity-85" />
              <span>{label}</span>
            </button>
          ))}
        </nav>

        {/* User footer */}
        <div id="sidebar-footer" className="px-2 py-3 border-t border-[#065f46]">
          <div className="flex items-center gap-2.5 px-2.5 py-2 rounded-[7px]">
            <div
              id="sidebar-user-avatar"
              className="w-[30px] h-[30px] rounded-full flex items-center justify-center text-white text-xs font-bold flex-shrink-0"
              style={{ background: 'linear-gradient(135deg, #10b981, #059669)' }}
            >
              {initials}
            </div>
            <div className="flex-1 min-w-0">
              <div className="text-white text-[12px] font-semibold truncate">{student.name}</div>
              <div className="text-emerald-400 text-[10px] truncate">
                {student.className ? `${student.className} · Student` : 'Student'}
              </div>
            </div>
            <button
              id="sidebar-change-password-btn"
              onClick={() => { setPwBanner({ type: '', msg: '' }); setPwModalOpen(true); }}
              title="Change Password"
              className="text-emerald-500 hover:text-emerald-300 transition flex-shrink-0"
            >
              <KeyRound size={14} />
            </button>
            <button
              id="sidebar-council-btn"
              onClick={() => navigate('/student-council')}
              title="Student Council"
              className="text-emerald-500 hover:text-emerald-300 transition flex-shrink-0"
            >
              <Megaphone size={14} />
            </button>
            <button
              id="sidebar-support-btn"
              onClick={() => navigate('/support')}
              title="Support"
              className="text-emerald-500 hover:text-emerald-300 transition flex-shrink-0"
            >
              <LifeBuoy size={14} />
            </button>
            <button
              id="sidebar-logout-btn"
              onClick={handleLogout}
              title="Sign out"
              className="text-emerald-500 hover:text-red-400 transition flex-shrink-0"
            >
              <LogOut size={14} />
            </button>
          </div>
        </div>
      </aside>

      {/* ══ MAIN AREA ═════════════════════════════════════════════ */}
      <div id="student-main-wrapper" className="flex-1 flex flex-col overflow-hidden">

        {/* Topbar */}
        <header id="student-topbar" className="bg-white border-b border-slate-200 min-h-14 flex flex-wrap items-center px-3 sm:px-6 py-2 gap-2 sm:gap-4 flex-shrink-0">
          <button
            id="sidebar-mobile-open"
            onClick={() => setMobileNavOpen(true)}
            className="lg:hidden flex-shrink-0 p-1.5 -ml-1 text-slate-500 hover:text-slate-800 rounded-lg hover:bg-slate-100"
            aria-label="Open menu"
          >
            <Menu size={20} />
          </button>
          <h1 id="topbar-greeting" className="text-[14px] sm:text-[16px] font-bold text-slate-900 flex-1 min-w-0 truncate">
            {_greeting()}, {firstName} 👋
          </h1>
          <span id="topbar-term-badge" className="inline text-[12px] font-medium text-slate-500 bg-slate-100 px-3 py-1 rounded-full whitespace-nowrap">
            {termLabel}
          </span>
          <NotificationBell myUserId={session?.user?.id} onSelect={() => { setMessagesTab('inbox'); scrollToSection('section-messages'); }} />
          <div className="flex items-center gap-2 w-full sm:w-auto order-last sm:order-none">
            <button
              id="btn-report-card"
              onClick={() => scrollToSection('section-grades')}
              className="flex-1 sm:flex-initial px-3 sm:px-3.5 py-[7px] rounded-[7px] bg-slate-100 text-slate-600 text-[11px] sm:text-[12px] font-semibold hover:bg-slate-200 transition whitespace-nowrap"
            >
              My Report Card
            </button>
            <button
              id="btn-view-timetable"
              onClick={() => scrollToSection('section-timetable')}
              className="flex-1 sm:flex-initial px-3 sm:px-3.5 py-[7px] rounded-[7px] bg-emerald-600 text-white text-[11px] sm:text-[12px] font-semibold hover:bg-emerald-700 transition whitespace-nowrap"
            >
              View Timetable
            </button>
          </div>
        </header>

        {/* Scrollable content */}
        <main
          id="student-main-content"
          ref={mainRef}
          className="flex-1 overflow-y-auto p-3 sm:p-5 space-y-4"
        >

          <MobileAppWishlistPromo />

          <a href="/wrapped" id="wrapped-entry" aria-label="Open my Wrapped recap" className="flex items-center gap-3 rounded-2xl border border-teal-200 bg-teal-50 px-4 py-3 transition hover:bg-teal-100/70 focus:outline-none focus-visible:ring-2 focus-visible:ring-teal-500">
            <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-teal-600 text-white"><Star size={16} /></span>
            <span className="min-w-0 flex-1">
              <span className="block text-[13px] font-bold text-teal-900">My Wrapped</span>
              <span className="block text-[11px] text-teal-700">Your term in highlights — attendance, subjects and merits</span>
            </span>
            <span aria-hidden="true" className="text-lg leading-none text-teal-600">›</span>
          </a>

          {/* ── Stat cards ─────────────────────────────────────── */}
          <div id="section-dashboard" className="grid grid-cols-2 sm:grid-cols-4 gap-3.5">

            <StatCard
              id="stat-card-average"
              iconBg="bg-emerald-50"
              Icon={BookCheck}
              iconColor="text-emerald-600"
              label="My Average"
              value={myAvg != null ? `${myAvg}%` : '—'}
              valueColor="text-emerald-600"
              subHighlight={null}
              sub={myAvg != null ? 'This term' : 'No data yet'}
            />

            <StatCard
              id="stat-card-attendance"
              iconBg="bg-green-50"
              Icon={CheckCircle}
              iconColor="text-green-600"
              label="Attendance"
              value={attendance?.percentage != null ? `${attendance.percentage}%` : '—'}
              valueColor="text-slate-900"
              subHighlight={null}
              sub={attendance?.total ? `${attendance.present ?? 0}/${attendance.total} days present` : 'Not marked yet'}
            />

            <StatCard
              id="stat-card-exams"
              iconBg="bg-amber-50"
              Icon={Clock}
              iconColor="text-amber-500"
              label="Exams Due"
              value={upcomingExams?.length ?? 0}
              valueColor={upcomingExams?.length > 0 ? 'text-amber-500' : 'text-slate-900'}
              subHighlight={null}
              sub={
                upcomingExams?.[0]
                  ? `Next: ${upcomingExams[0].subjectName ?? upcomingExams[0].title ?? 'Exam'} · ${_weekday(upcomingExams[0].date)}${upcomingExams[0].venue ? ` · ${upcomingExams[0].venue}` : ''}`
                  : 'None scheduled'
              }
            />

            <StatCard
              id="stat-card-rank"
              iconBg="bg-blue-50"
              Icon={GraduationCap}
              iconColor="text-blue-600"
              label="Class Rank"
              value={student.classRank ? `#${student.classRank}` : '—'}
              valueColor="text-blue-600"
              subHighlight={null}
              sub={
                student.classSize && student.className
                  ? `of ${student.classSize} in ${student.className}`
                  : student.className ?? 'Your class'
              }
            />
          </div>

          {/* ── Two-column grid ────────────────────────────────── */}
          <div className="grid grid-cols-1 lg:[grid-template-columns:1fr_380px] gap-3.5">

            {/* LEFT: Today's Schedule */}
            <div id="section-timetable" className="bg-white rounded-[10px] border border-slate-200 shadow-sm overflow-hidden">
              <div className="px-[18px] py-3.5 border-b border-slate-100 flex items-center justify-between">
                <div>
                  <h2 className="text-[13px] font-bold text-slate-900">Today's Schedule</h2>
                  <p className="text-[11px] text-slate-400 mt-0.5">
                    {new Date().toLocaleDateString('en-GB', { weekday: 'long' })}
                    {student.className ? ` · ${student.className}` : ''}
                  </p>
                </div>
                {activeSlot && (
                  <span
                    id="timetable-live-badge"
                    className="text-[11px] font-semibold text-emerald-700 bg-emerald-50 border border-emerald-200 px-2.5 py-[5px] rounded-full"
                  >
                    In Session
                  </span>
                )}
              </div>

              {/* Emergency online mode banner */}
              {school?.emergencyOnlineMode && (
                <div id="emergency-online-banner" className="mx-4 mt-3 flex items-center gap-2 px-3 py-2 rounded-xl bg-sky-50 border border-sky-200">
                  <MonitorPlay size={12} className="text-sky-600 flex-shrink-0" />
                  <p className="text-[11px] font-semibold text-sky-700">
                    Emergency Online Learning — all lessons are online today
                  </p>
                </div>
              )}

              {timetableToday.length === 0 ? (
                <div id="timetable-empty" className="flex flex-col items-center justify-center py-12 text-slate-400">
                  <Calendar size={22} className="mb-2 opacity-40" />
                  <p className="text-[12px]">No lessons scheduled today</p>
                </div>
              ) : (
                <div id="timetable-slots" className="divide-y divide-slate-50">
                  {timetableToday.map((slot, i) => {
                    const start = _timeToMins(slot.startTime);
                    const end   = _timeToMins(slot.endTime);
                    const isNow  = start <= nowMins && nowMins < end;
                    const isNext = !activeSlot && slot === nextSlot;

                    return (
                      <div
                        key={`slot-${slot.id ?? i}`}
                        id={`timetable-slot-${slot.id ?? i}`}
                        className={`flex items-center gap-3 px-4 py-3 transition-colors
                          ${isNow  ? 'bg-emerald-50 border-l-[3px] border-l-emerald-500' : ''}
                          ${isNext ? 'bg-amber-50'   : ''}
                        `}
                      >
                        {/* Time column */}
                        <div className="text-center min-w-[60px] flex-shrink-0">
                          {isNow ? (
                            <>
                              <div className="text-[10px] font-bold text-emerald-700 uppercase tracking-wide">NOW</div>
                              <div className="text-[10px] text-slate-400">{slot.startTime}</div>
                            </>
                          ) : isNext ? (
                            <>
                              <div className="text-[10px] font-bold text-amber-600 uppercase tracking-wide">NEXT</div>
                              <div className="text-[10px] text-slate-400">{slot.startTime}</div>
                            </>
                          ) : (
                            <div className="text-[10px] text-slate-400">{slot.startTime}</div>
                          )}
                        </div>

                        {/* Subject + room */}
                        <div className="flex-1 min-w-0">
                          <p className={`text-[13px] font-bold truncate ${isNow ? 'text-slate-900' : 'text-slate-700'}`}>
                            {slot.subjectName}
                          </p>
                          <p className="text-[11px] text-slate-400 truncate mt-0.5">
                            {[slot.room, lessonTeachers(slot)].filter(Boolean).join(' · ')}
                          </p>
                        </div>

                        {/* Badges / join button */}
                        {isNow && !slot.meetingLink && !slot.privateStudy && (
                          <span className="text-[11px] font-semibold text-emerald-600 bg-emerald-100 px-2.5 py-[4px] rounded-full flex-shrink-0">
                            Live
                          </span>
                        )}
                        {slot.meetingLink && (
                          <a
                            id={`join-btn-slot-${slot.id ?? i}`}
                            href={slot.meetingLink}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="flex items-center gap-1 flex-shrink-0 px-2.5 py-1.5 rounded-lg bg-sky-600 hover:bg-sky-700 text-white text-[11px] font-semibold transition"
                          >
                            <Play size={9} /> Join
                          </a>
                        )}
                        {slot.room && !slot.meetingLink && !isNow && (
                          <div className="flex items-center gap-1 text-[10px] text-slate-400 flex-shrink-0">
                            <MapPin size={9} /> {slot.room}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {/* RIGHT column */}
            <div className="flex flex-col gap-3.5">

              {/* My Grades */}
              <div id="section-grades" className="bg-white rounded-[10px] border border-slate-200 shadow-sm overflow-hidden">
                <div className="px-[18px] py-3.5 border-b border-slate-100 flex items-center justify-between">
                  <h2 className="text-[13px] font-bold text-slate-900">My Grades — {termLabel}</h2>
                  {student.className && (
                    <span
                      id="grades-class-badge"
                      className="text-[11px] font-semibold text-blue-600 bg-blue-50 px-2.5 py-[5px] rounded-full"
                    >
                      {student.className}
                    </span>
                  )}
                </div>

                <div id="grades-list" className="px-[18px] py-3.5 space-y-3.5">
                  {/* subjectMarks — the student's real per-subject scores from their
                     most recently PUBLISHED report card. Used to show curriculum
                     coverage % here instead (mislabeled as grades) — that data is
                     still shown, correctly labelled, in Curriculum Coverage below. */}
                  {subjectMarks.length === 0 ? (
                    <p id="grades-empty" className="text-[12px] text-slate-400 text-center py-4">
                      No published report card yet
                    </p>
                  ) : (
                    subjectMarks.map((sub, i) => (
                      <GradeBar
                        key={`grade-${sub.subjectId ?? i}`}
                        id={`grade-bar-${sub.subjectId ?? i}`}
                        label={sub.grade ? `${sub.subjectName} · ${sub.grade}` : sub.subjectName}
                        pct={sub.finalScore ?? 0}
                        delay={i * 0.07}
                      />
                    ))
                  )}

                  {/* Report card download — shown below grades */}
                  {reportCards.length > 0 && (
                    <div id="report-cards-section" className="pt-2 border-t border-slate-100 space-y-2">
                      {rcLocked && (
                        <div id="rc-locked-notice" className="flex items-start gap-2 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2 text-[11px] text-amber-800">
                          <Lock size={11} className="mt-0.5 flex-shrink-0 text-amber-500" />
                          <span>
                            Reports locked — <strong>{feeClearancePct}%</strong> fees cleared,{' '}
                            minimum <strong>{rcThreshold}%</strong> required.
                          </span>
                        </div>
                      )}
                      {dlError && (
                        <p id="dl-error-msg" className="text-[11px] text-red-600">{dlError}</p>
                      )}
                      {reportCards.map(rc => {
                        // Disambiguates two independently-published reports
                        // for the same term (e.g. Mid-Term vs End-of-Term).
                        const label = rc.reportLabel ? `${rc.academicYear} · ${rc.reportLabel}` : `${rc.academicYear}-T${rc.termNumber}`;
                        const busy  = downloading === rc.id;
                        return (
                          <div
                            key={`rc-${rc.id}`}
                            id={`report-card-${rc.id}`}
                            className="flex items-center gap-2.5 px-3 py-2 rounded-lg border border-slate-200 bg-slate-50"
                          >
                            <div className={`w-7 h-7 rounded-lg flex items-center justify-center flex-shrink-0 ${rcLocked ? 'bg-slate-100' : 'bg-violet-50'}`}>
                              {rcLocked
                                ? <Lock size={12} className="text-slate-400" />
                                : <GraduationCap size={12} className="text-violet-600" />
                              }
                            </div>
                            <div className="flex-1 min-w-0">
                              <p className="text-[12px] font-semibold text-slate-700">
                                {rc.academicYear} · Term {rc.termNumber}
                              </p>
                              {rc.averageScore != null && (
                                <p className="text-[10px] text-slate-400">Avg: {rc.averageScore}%</p>
                              )}
                            </div>
                            {rcLocked ? (
                              <span className="text-[10px] font-semibold text-amber-600 bg-amber-50 border border-amber-200 px-2 py-0.5 rounded-full">
                                Locked
                              </span>
                            ) : (
                              <button
                                id={`download-rc-${rc.id}`}
                                onClick={() => {
                                  setDlError('');
                                  setDownloading(rc.id);
                                  _downloadReport(rc.id, label)
                                    .catch(e => setDlError(e.message))
                                    .finally(() => setDownloading(null));
                                }}
                                disabled={busy}
                                className="flex items-center gap-1 text-[10px] font-semibold text-violet-700 bg-violet-50 hover:bg-violet-100 border border-violet-200 px-2.5 py-1 rounded-full transition disabled:opacity-50"
                              >
                                {busy
                                  ? <span className="w-3 h-3 border-2 border-violet-500 border-t-transparent rounded-full animate-spin" />
                                  : <Download size={10} />
                                }
                                {busy ? 'Saving…' : 'PDF'}
                              </button>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              </div>

              {/* Assignments — the Homework / Assignment mark per subject,
                 from the same published report-card snapshot as My Grades.
                 Reported directly: "assignments should be included with
                 their score." Rendered only when a published report card
                 actually carries an HW component. */}
              {subjectMarks.some(s => s.assignmentScore != null) && (
                <div id="section-assignments" className="bg-white rounded-[10px] border border-slate-200 shadow-sm overflow-hidden">
                  <div className="px-[18px] py-3.5 border-b border-slate-100 flex items-center justify-between">
                    <h2 className="text-[13px] font-bold text-slate-900">{ownName(assignmentLabel) ?? 'Assignments'}</h2>
                    <span className="text-[11px] font-semibold text-purple-600 bg-purple-50 px-2.5 py-[5px] rounded-full">{ownName(assignmentLabel) ? 'Report card' : 'Homework'}</span>
                  </div>
                  <div id="assignments-list" className="divide-y divide-slate-50">
                    {subjectMarks.filter(s => s.assignmentScore != null).map((sub, i) => (
                      <div key={`assign-${sub.subjectId ?? i}`} id={`assignment-${sub.subjectId ?? i}`} className="flex items-center gap-3 px-[18px] py-3">
                        <div className="flex-1 min-w-0">
                          <p className="text-[13px] font-medium text-slate-800 truncate">{sub.subjectName}</p>
                          <p className="text-[11px] text-slate-400">{assignmentLabel ?? 'Homework / Assignment'}</p>
                        </div>
                        <span className="text-[13px] font-bold text-slate-700">{Math.round(sub.assignmentScore)}%</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* This Week's Snapshot — auto-generated every Saturday
                 (weekly-snapshot-cron.js). `latestWeek === undefined`
                 means "checked, none generated yet" vs. `null` = "still
                 loading" — the card only appears once there's something
                 real to show. */}
              {latestWeek && (
                <div id="section-weekly-snapshot" className="bg-white rounded-[10px] border border-slate-200 shadow-sm overflow-hidden">
                  <div className="px-[18px] py-3.5 border-b border-slate-100 flex items-center gap-2">
                    <CalendarCheck size={14} className="text-sky-500" />
                    <h2 className="text-[13px] font-bold text-slate-900">This Week's Snapshot</h2>
                  </div>
                  <div className="px-[18px] py-4 flex items-center justify-between gap-3">
                    <div>
                      <p className="text-[12px] font-semibold text-slate-700">
                        Week of {latestWeek.weekStart} – {latestWeek.weekEnd}
                      </p>
                      <p className="text-[10px] text-slate-400">
                        Topics, assignments, attendance, behaviour, and more
                      </p>
                    </div>
                    <button
                      id="download-weekly-snapshot"
                      onClick={() => {
                        setDlError('');
                        setDownloading(`snap-${latestWeek.weekStart}`);
                        _downloadSnapshot(latestWeek.weekStart, latestWeek.weekStart)
                          .catch(e => setDlError(e.message))
                          .finally(() => setDownloading(null));
                      }}
                      disabled={downloading === `snap-${latestWeek.weekStart}`}
                      className="flex items-center gap-1 text-[10px] font-semibold text-sky-700 bg-sky-50 hover:bg-sky-100 border border-sky-200 px-2.5 py-1 rounded-full transition disabled:opacity-50 shrink-0"
                    >
                      {downloading === `snap-${latestWeek.weekStart}`
                        ? <span className="w-3 h-3 border-2 border-sky-500 border-t-transparent rounded-full animate-spin" />
                        : <Download size={10} />
                      }
                      {downloading === `snap-${latestWeek.weekStart}` ? 'Saving…' : 'PDF'}
                    </button>
                  </div>
                </div>
              )}

              {/* Upcoming Exams — id matches the sidebar's "Exams" nav item
                  (was section-assignments, which mislabelled this card). */}
              <div id="section-exams" className="bg-white rounded-[10px] border border-slate-200 shadow-sm overflow-hidden">
                <div className="px-[18px] py-3.5 border-b border-slate-100 flex items-center justify-between gap-2">
                  <h2 className="text-[13px] font-bold text-slate-900">Upcoming Exams</h2>
                  <div className="flex items-center gap-2">
                    {upcomingExams?.length > 0 && (
                      <span
                        id="exams-count-badge"
                        className="text-[11px] font-semibold text-amber-600 bg-amber-50 px-2.5 py-[5px] rounded-full"
                      >
                        {allExams ? `${allExams.length} ahead` : `${upcomingExams.length} scheduled`}
                      </span>
                    )}
                    {/* The card shows the next 4; this opens the real window
                        (up to 120 days) from GET /student-portal/exams. */}
                    <button
                      id="exams-view-all"
                      type="button"
                      onClick={toggleAllExams}
                      disabled={examsLoading}
                      className="text-[11px] font-semibold text-blue-600 hover:text-blue-800 disabled:opacity-50 inline-flex items-center gap-1"
                    >
                      {examsLoading
                        ? <><Loader2 size={11} className="animate-spin" /> Loading…</>
                        : allExams ? 'Show fewer' : 'View all'}
                    </button>
                  </div>
                </div>

                <div id="exams-list" className="px-[18px] py-3.5">
                  {examsError && (
                    <p className="mb-2 flex items-center gap-1 text-[11px] text-rose-600">
                      <AlertCircle size={11} /> {examsError}
                    </p>
                  )}
                  {allExams && (
                    <p className="mb-2 text-[10px] text-slate-400">
                      Showing every exam in the next 120 days.
                    </p>
                  )}
                  {(() => {
                    const examsToShow = allExams ?? upcomingExams ?? [];
                    const isUpcoming   = !allExams;
                    if (!examsToShow.length) {
                      return (
                        <p id="exams-empty" className="text-[12px] text-slate-400 text-center py-4">
                          {isUpcoming ? 'No upcoming exams' : 'No exams in the next 120 days'}
                        </p>
                      );
                    }
                    return (
                    <div className="space-y-3.5">
                      {examsToShow.map((ex, i) => {
                        const days = ex.daysUntil ?? _daysUntil(ex.date);
                        const dotColor = days === 0 ? '#ef4444' : days != null && days <= 3 ? '#f59e0b' : '#22c55e';
                        const topics = Array.isArray(ex.topics)
                          ? ex.topics.filter(Boolean)
                          : (typeof ex.topics === 'string' && ex.topics.trim()
                            ? ex.topics.split(',').map(t => t.trim()).filter(Boolean)
                            : []);
                        const heading = ex.title || ex.subjectName || 'Exam';
                        return (
                          <div
                            key={`exam-${ex.id ?? i}`}
                            id={`exam-item-${ex.id ?? i}`}
                            className="flex items-start gap-3"
                          >
                            <div
                              className="w-2 h-2 rounded-full mt-[5px] flex-shrink-0"
                              style={{ background: dotColor }}
                            />
                            <div className="flex-1 min-w-0">
                              <div className="flex items-start justify-between gap-2">
                                <p className="text-[12px] font-semibold text-slate-800 truncate">{heading}</p>
                                <div className="flex shrink-0 items-center gap-1">
                                  {ex.status === 'in_progress' && (
                                    <span className="rounded-full bg-amber-50 px-2 py-[2px] text-[9px] font-bold uppercase tracking-wide text-amber-700">
                                      In progress
                                    </span>
                                  )}
                                  {ex.type && (
                                    <span className="rounded-full bg-slate-100 px-2 py-[2px] text-[9px] font-semibold uppercase tracking-wide text-slate-500">
                                      {ex.type}
                                    </span>
                                  )}
                                </div>
                              </div>
                              {ex.title && ex.subjectName && ex.title !== ex.subjectName && (
                                <p className="text-[11px] text-slate-500 mt-0.5">{ex.subjectName}</p>
                              )}
                              <p className="text-[11px] text-slate-400 mt-0.5">
                                {_weekday(ex.date)}, {_fmtDate(ex.date)}
                                {days === 0
                                  ? ' · Today'
                                  : days === 1
                                  ? ' · Tomorrow'
                                  : days != null
                                  ? ` · ${days} days left`
                                  : ''}
                                {ex.startTime ? ` · ${ex.startTime}${ex.endTime ? `–${ex.endTime}` : ''}` : ''}
                              </p>
                              {(ex.venue || ex.durationMinutes) && (
                                <p className="text-[11px] text-slate-400 mt-0.5">
                                  {ex.venue ? `Venue: ${ex.venue}` : ''}
                                  {ex.venue && ex.durationMinutes ? ' · ' : ''}
                                  {ex.durationMinutes ? `${ex.durationMinutes} min` : ''}
                                </p>
                              )}
                              {topics.length > 0 && (
                                <div className="mt-1.5 flex flex-wrap items-center gap-1">
                                  {topics.slice(0, 4).map(topic => (
                                    <span
                                      key={topic}
                                      className="rounded-full border border-slate-200 bg-slate-50 px-2 py-[2px] text-[10px] text-slate-500"
                                    >
                                      {topic}
                                    </span>
                                  ))}
                                  {topics.length > 4 && (
                                    <span className="text-[10px] text-slate-400">+{topics.length - 4} more</span>
                                  )}
                                </div>
                              )}
                              {ex.instructions && (
                                <p className="mt-1 line-clamp-2 text-[11px] italic text-slate-400">
                                  {ex.instructions}
                                </p>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                    );
                  })()}
                </div>
              </div>

              {/* The bus this student rides — only for a student who rides one. */}
              {hasRide && (
                <div id="section-transport">
                  <TransportRideCard
                    assignments={ride?.assignments ?? []}
                    loading={rideLoading}
                    error={rideError}
                    emptyMessage="No school transport is on file for you. The school office can add you to a route."
                    title="My Transport"
                  />
                </div>
              )}

              {/* Borrowed Books */}
              <div id="section-library" className="bg-white rounded-[10px] border border-slate-200 shadow-sm overflow-hidden">
                <div className="px-[18px] py-3.5 border-b border-slate-100 flex items-center justify-between">
                  <h2 className="text-[13px] font-bold text-slate-900">Borrowed Books</h2>
                  {borrowedBooks?.length > 0 && (
                    <span className="text-[11px] font-semibold text-blue-600 bg-blue-50 px-2.5 py-[5px] rounded-full">
                      {borrowedBooks.length} out
                    </span>
                  )}
                </div>
                <div className="px-[18px] py-3.5">
                  {!borrowedBooks?.length ? (
                    <p className="text-[12px] text-slate-400 text-center py-4">No books currently borrowed</p>
                  ) : (
                    <div className="space-y-3.5">
                      {borrowedBooks.map((loan, i) => {
                        const days = _daysUntil(loan.dueDate);
                        const isLost = loan.status === 'lost';
                        const isOverdue = !isLost && days != null && days < 0;
                        const dotColor = isLost ? '#64748b' : isOverdue ? '#ef4444' : days != null && days <= 3 ? '#f59e0b' : '#22c55e';
                        return (
                          <div key={loan.id ?? i} className="flex items-start gap-3">
                            <div className="w-2 h-2 rounded-full mt-[5px] flex-shrink-0" style={{ background: dotColor }} />
                            <div className="flex-1 min-w-0">
                              <p className="text-[12px] font-semibold text-slate-800 truncate">{loan.bookTitle}</p>
                              <p className="text-[11px] text-slate-400 mt-0.5">
                                {isLost
                                  ? 'Reported lost — see the library for next steps'
                                  : isOverdue
                                  ? `Overdue by ${Math.abs(days)} day${Math.abs(days) === 1 ? '' : 's'} — return as soon as possible`
                                  : days === 0
                                  ? 'Due today'
                                  : `Due ${_fmtDate(loan.dueDate)} · ${days} day${days === 1 ? '' : 's'} left`}
                              </p>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              </div>

            </div>
            {/* end RIGHT column */}
          </div>
          {/* end two-column grid */}

          {/* ── Attendance detail ───────────────────────────────── */}
          <div id="section-attendance" className="bg-white rounded-[10px] border border-slate-200 shadow-sm overflow-hidden">
            <div className="px-[18px] py-3.5 border-b border-slate-100 flex items-center gap-2">
              <Activity size={14} className="text-emerald-500" />
              <h2 className="text-[13px] font-bold text-slate-900">Attendance Detail</h2>
            </div>
            <div className="px-[18px] py-4 grid grid-cols-2 sm:grid-cols-4 gap-4">
              {[
                { id: 'att-present', label: 'Present',  value: attendance.present ?? 0,  color: 'bg-emerald-500', text: 'text-emerald-600' },
                { id: 'att-absent',  label: 'Absent',   value: attendance.absent  ?? 0,  color: 'bg-red-400',     text: 'text-red-600'     },
                { id: 'att-late',    label: 'Late',     value: attendance.late    ?? 0,  color: 'bg-amber-400',   text: 'text-amber-600'   },
                { id: 'att-total',   label: 'Total Days', value: attendance.total ?? 0,  color: 'bg-slate-300',   text: 'text-slate-700'   },
              ].map(({ id, label, value, color, text }) => (
                <div key={id} id={id} className="text-center">
                  <div className={`text-[22px] font-extrabold ${text}`}>{value}</div>
                  <div className="text-[11px] text-slate-500 mt-0.5">{label}</div>
                  <div className="h-1.5 bg-slate-100 rounded-full mt-2 overflow-hidden">
                    <div
                      className={`h-full rounded-full ${color}`}
                      style={{ width: attendance.total ? `${Math.round((value / attendance.total) * 100)}%` : '0%' }}
                    />
                  </div>
                </div>
              ))}
            </div>
          </div>

          {/* ── Curriculum / Lesson coverage ──────────────────────
              Always rendered (never gated on `lessonsCoverage.length`)
              so the sidebar's "Lesson Notes" item always has a scroll
              target — an empty section with an empty state is far less
              confusing than a nav click that silently does nothing. */}
          <div id="section-lessons" className="bg-white rounded-[10px] border border-slate-200 shadow-sm overflow-hidden">
            <div className="px-[18px] py-3.5 border-b border-slate-100 flex items-center gap-2">
              <BookOpen size={14} className="text-indigo-500" />
              <h2 className="text-[13px] font-bold text-slate-900">Curriculum Coverage</h2>
            </div>
            {lessonsCoverage.length === 0 ? (
              <p id="coverage-empty" className="text-[12px] text-slate-400 text-center py-6">
                No curriculum coverage recorded yet
              </p>
            ) : (
              <div id="coverage-list" className="px-[18px] py-4 space-y-4">
                {lessonsCoverage.map((sub, i) => (
                  <div key={`cov-${sub.subjectId ?? i}`} id={`coverage-subject-${sub.subjectId ?? i}`}>
                    <div className="flex items-center justify-between mb-1.5">
                      <div>
                        <span className="text-[13px] font-medium text-slate-800">{sub.subjectName}</span>
                        <span className="text-[10px] text-slate-400 ml-2">
                          {sub.coveredTopics}/{sub.totalTopics} topics
                        </span>
                      </div>
                      <span className={`text-[12px] font-bold ${
                        sub.percentage >= 80 ? 'text-emerald-600' :
                        sub.percentage >= 50 ? 'text-amber-600'   : 'text-red-500'
                      }`}>
                        {sub.percentage}%
                      </span>
                    </div>
                    <GradeBar
                      id={`coverage-bar-${sub.subjectId ?? i}`}
                      label=""
                      pct={sub.percentage ?? 0}
                      delay={i * 0.07}
                    />
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* ── Messages / Announcements ───────────────────────────
              The sidebar's "Messages" item and the bell's onSelect both
              land here. Inbox is the default now — the server has exposed
              /student-portal/inbox and /threads/:id for a while, but this
              section only ever rendered announcements, so a teacher's
              reply had nowhere to appear. */}
          <div id="section-messages" className="bg-white rounded-[10px] border border-slate-200 shadow-sm overflow-hidden">
            <div className="px-[18px] py-3.5 border-b border-slate-100 flex items-center justify-between gap-3">
              <div className="flex items-center gap-2 min-w-0">
                <MessageSquare size={14} className="text-violet-500 flex-shrink-0" />
                <h2 className="text-[13px] font-bold text-slate-900">Messages</h2>
                {unreadThreads > 0 && (
                  <span className="text-[10px] font-bold text-white bg-red-500 px-2 py-[2px] rounded-full">
                    {unreadThreads} unread
                  </span>
                )}
              </div>
              <button
                id="messages-new-btn"
                onClick={openCompose}
                disabled={composeSending}
                className="text-[11px] font-semibold text-slate-700 bg-slate-50 hover:bg-slate-100 border border-slate-200 px-3 py-[6px] rounded-lg disabled:opacity-50 disabled:cursor-not-allowed flex-shrink-0"
              >
                New Message
              </button>
            </div>
            <OversightNotice className="px-[18px] pt-2" />

            <div className="px-[18px] pt-2 border-b border-slate-100 flex items-center gap-1">
              <button
                onClick={() => setMessagesTab('inbox')}
                className={`px-3 py-2 text-[11px] font-semibold border-b-2 -mb-px ${messagesTab === 'inbox' ? 'border-violet-500 text-violet-700' : 'border-transparent text-slate-400 hover:text-slate-600'}`}
              >
                Inbox{unreadThreads > 0 ? ` · ${unreadThreads}` : ''}
              </button>
              <button
                onClick={() => setMessagesTab('announcements')}
                className={`px-3 py-2 text-[11px] font-semibold border-b-2 -mb-px ${messagesTab === 'announcements' ? 'border-amber-500 text-amber-700' : 'border-transparent text-slate-400 hover:text-slate-600'}`}
              >
                Announcements{announcements?.length ? ` · ${announcements.length}` : ''}
              </button>
            </div>

            {messagesTab === 'inbox' ? (
              threadsLoading ? (
                <div className="flex items-center justify-center py-8 text-slate-400"><Loader2 size={16} className="animate-spin" /></div>
              ) : threads.length === 0 ? (
                <div className="px-5 py-8 text-center">
                  <p className="text-[12px] text-slate-400">No messages yet.</p>
                  <button onClick={openCompose} className="mt-2 text-[11px] font-semibold text-violet-700 hover:text-violet-900">
                    Message a teacher →
                  </button>
                </div>
              ) : (
                <div id="student-inbox-list" className="divide-y divide-slate-50">
                  {threads.map(t => {
                    const unread = Number(t.unread) > 0;
                    return (
                      <button
                        key={t.counterpartUserId}
                        onClick={() => openThread(t)}
                        className={`w-full text-left px-[18px] py-3.5 flex items-start gap-3 hover:bg-slate-50 transition-colors ${unread ? 'bg-violet-50/40' : ''}`}
                      >
                        <div className="w-8 h-8 rounded-full bg-violet-100 text-violet-700 flex items-center justify-center text-[10px] font-bold flex-shrink-0">
                          {_initials(t.name || 'School office')}
                        </div>
                        <div className="flex-1 min-w-0">
                          <div className="flex items-center gap-2">
                            <p className={`text-[12px] truncate ${unread ? 'font-bold text-slate-900' : 'font-semibold text-slate-700'}`}>{t.name || 'School office'}</p>
                            <span className="text-[9px] uppercase tracking-wide text-slate-400">{String(t.role || 'staff').replace(/_/g, ' ')}</span>
                            <span className="ml-auto text-[10px] text-slate-400 flex-shrink-0">{_fmtDate(t.lastAt)}</span>
                          </div>
                          <p className={`text-[11.5px] truncate mt-0.5 ${unread ? 'text-slate-700' : 'text-slate-500'}`}>{t.subject || '(no subject)'}</p>
                          <p className="text-[11px] text-slate-400 truncate mt-0.5">{t.preview}</p>
                        </div>
                        {unread && <span className="w-2 h-2 rounded-full bg-violet-500 mt-1.5 flex-shrink-0" aria-label="Unread" />}
                      </button>
                    );
                  })}
                </div>
              )
            ) : (
              !announcements?.length ? (
                <p id="announcements-empty" className="text-[12px] text-slate-400 text-center py-6">
                  No announcements right now
                </p>
              ) : (
                <div id="announcements-list" className="divide-y divide-slate-50">
                  {announcements.map((ann, i) => (
                    <div key={`ann-${ann.id ?? i}`} id={`announcement-${ann.id ?? i}`} className="px-[18px] py-3.5">
                      <p className="text-[13px] font-semibold text-slate-800 mb-0.5">{ann.title}</p>
                      {ann.body && (
                        <p className="text-[12px] text-slate-500 line-clamp-2 leading-relaxed">{ann.body}</p>
                      )}
                      <p className="text-[10px] text-slate-400 mt-1.5">{_fmtDate(ann.createdAt)}</p>
                    </div>
                  ))}
                </div>
              )
            )}
          </div>

          {/* ── Upcoming school events ───────────────────────────── */}
          {calendarEvents?.length > 0 && (
            <div id="section-events" className="bg-white rounded-[10px] border border-slate-200 shadow-sm overflow-hidden">
              <div className="px-[18px] py-3.5 border-b border-slate-100 flex items-center gap-2">
                <Calendar size={14} className="text-blue-500" />
                <h2 className="text-[13px] font-bold text-slate-900">School Events</h2>
              </div>
              <div id="events-list" className="divide-y divide-slate-50">
                {calendarEvents.map((ev, i) => {
                  const days = _daysUntil(ev.date);
                  return (
                    <div key={`ev-${ev.id ?? i}`} id={`event-${ev.id ?? i}`} className="flex items-center gap-3 px-[18px] py-3">
                      <div
                        className="w-2 h-2 rounded-full flex-shrink-0"
                        style={{ background: ev.color ?? '#6366f1' }}
                      />
                      <div className="flex-1 min-w-0">
                        <p className="text-[13px] font-medium text-slate-800 truncate">{ev.title}</p>
                        <p className="text-[11px] text-slate-400">
                          {_weekday(ev.date)}, {_fmtDate(ev.date)}
                        </p>
                      </div>
                      <span className="text-[11px] text-slate-400 flex-shrink-0">
                        {days === 0 ? 'Today' : days === 1 ? 'Tomorrow' : `${days}d`}
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* ── Behaviour & Rewards ──────────────────────────────── */}
          {behaviourSummary && (
            <div id="section-behaviour" className="bg-white rounded-[10px] border border-slate-200 shadow-sm overflow-hidden">
              <div className="px-[18px] py-3.5 border-b border-slate-100 flex items-center gap-2">
                <Star size={14} className="text-amber-500" />
                <h2 className="text-[13px] font-bold text-slate-900">Behaviour &amp; Rewards</h2>
              </div>
              <div className="px-[18px] py-4 flex items-center gap-4">
                <div
                  id="behaviour-points-badge"
                  className="w-14 h-14 rounded-xl bg-amber-50 border border-amber-100 flex items-center justify-center flex-shrink-0"
                >
                  <span className="text-lg font-extrabold text-amber-600">+{totalPoints}</span>
                </div>
                <div>
                  <p className="text-[13px] font-semibold text-slate-800">Behaviour Points</p>
                  {badgeLevel && (
                    <span
                      id="behaviour-badge-level"
                      className="inline-flex items-center gap-1 text-[10px] font-bold px-2 py-0.5 rounded-full border bg-amber-50 text-amber-600 border-amber-200 mt-1"
                    >
                      {badgeLevel === 'gold' ? '🥇' : badgeLevel === 'silver' ? '🥈' : '🥉'}
                      {badgeLevel.charAt(0).toUpperCase() + badgeLevel.slice(1)} Badge
                    </span>
                  )}
                  {!badgeLevel && (
                    <p className="text-[11px] text-slate-400 mt-0.5">No badge yet</p>
                  )}
                </div>
              </div>
            </div>
          )}

          {/* Bottom spacer */}
          <div className="h-4" />

        </main>
      </div>
      {/* end MAIN AREA */}

      <ChangePasswordModal
        open={pwModalOpen}
        currentPw={currentPw} newPw={newPw} confirmPw={confirmPw}
        onCurrentChange={setCurrentPw} onNewChange={setNewPw} onConfirmChange={setConfirmPw}
        showPws={pwShow} onToggleShow={() => setPwShow(s => !s)}
        banner={pwBanner} saving={pwSaving}
        onClose={() => setPwModalOpen(false)}
        onSubmit={handlePasswordChange}
      />

      <ComposeMessageModal
        open={composeOpen}
        sent={composeSent}
        recipientOptions={recipientOptions}
        form={composeForm}
        onFormChange={setComposeForm}
        error={composeError}
        sending={composeSending}
        onClose={() => setComposeOpen(false)}
        onSend={sendCompose}
        primary={primary}
      />

      <StudentThreadModal
        open={!!activeThread}
        thread={activeThread}
        data={threadData}
        loading={threadLoading}
        error={threadError}
        reply={replyBody}
        onReplyChange={setReplyBody}
        sending={replySending}
        onSend={sendReply}
        onClose={() => { setActiveThread(null); setThreadData(null); setThreadError(''); }}
        primary={primary}
      />

      <FloatingHelp />
    </div>
  );
}
