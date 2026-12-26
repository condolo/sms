/* ============================================================
   ApplicantPanel — one job application, its interview rounds and hire
   Props:
     application   job_applications doc (full, from the vacancy list)
     vacancy       { id, title, status }
     canManage     bool (hr__recruitment_manage)
     departments   [{ id, name }]
     staffRoles    [{ key, label }]
     onClose       fn
     onChanged     fn  (refetch the applicant list)
   ============================================================ */
import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  X, Check, CalendarPlus, Download, Mail, Phone,
  Loader2, CheckCircle2, XCircle, Clock, UserCheck, Briefcase, FileText, Bell, Pencil,
} from 'lucide-react';
import { hr as hrApi } from '@/api/client.js';
import { useToast } from '@/hooks/useToast.jsx';
import useFocusTrap from '@/hooks/useFocusTrap.js';
import StaffFormModal from './StaffFormModal.jsx';

const STATUS_STYLE = {
  shortlisted:     'bg-emerald-100 text-emerald-800',
  not_shortlisted: 'bg-slate-100 text-slate-700',
  interviewing:    'bg-blue-100 text-blue-800',
  hired:           'bg-violet-100 text-violet-800',
  rejected:        'bg-red-100 text-red-700',
};
const STATUS_LABEL = {
  shortlisted: 'Shortlisted', not_shortlisted: 'Not shortlisted', interviewing: 'Interviewing',
  hired: 'Hired', rejected: 'Rejected',
};
const OUTCOME_STYLE = {
  pending: 'bg-amber-100 text-amber-800', passed: 'bg-emerald-100 text-emerald-800',
  failed: 'bg-red-100 text-red-700', no_show: 'bg-slate-200 text-slate-700',
};
const MODE_LABEL = { in_person: 'In person', video: 'Video call', phone: 'Phone' };

const fieldCls = 'w-full rounded-lg border border-slate-200 px-2.5 py-1.5 text-sm bg-white focus:outline-none focus:border-violet-700 focus:ring-2 focus:ring-violet-700';
const btnFocus = 'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-violet-700';

function fmtDate(value) {
  if (!value) return '—';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return value;
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
}
function fmtDateTime(value) {
  if (!value) return '—';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return value;
  return d.toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}
function Badge({ cls, children }) {
  return <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-semibold ${cls}`}>{children}</span>;
}

/* ── Reminder recipient picker ──────────────────────────────── */
function RemindPeoplePicker({ staff, loading, error, selected, onChange }) {
  const [q, setQ] = useState('');
  const selectedArr = Array.isArray(selected) ? selected : [];
  const selectedSet = new Set(selectedArr);
  const list = Array.isArray(staff) ? staff : [];
  const knownIds = new Set(list.map(u => u.id));
  const staleIds = selectedArr.filter(id => !knownIds.has(id));
  const query = q.trim().toLowerCase();
  const filtered = query
    ? list.filter(u => `${u.name || ''} ${u.email || ''}`.toLowerCase().includes(query))
    : list;

  function toggle(userId) {
    if (selectedSet.has(userId)) onChange(selected.filter(x => x !== userId));
    else if (selectedSet.size < 20) onChange([...selected, userId]);
  }

  return (
    <fieldset className="rounded-lg border border-slate-200 bg-white p-2.5">
      <legend className="px-1 text-[11px] font-semibold text-slate-600">Remind these people</legend>
      <p className="text-[11px] text-slate-500 mb-2">
        They get a system reminder at 16:00 the day before and 07:00 on the day (school time).
        Leave empty for no staff reminder.
      </p>
      {loading ? (
        <p className="text-xs text-slate-500">Loading staff…</p>
      ) : error ? (
        <div>
          <p className="text-xs text-amber-800">
            The staff list could not be loaded. You can remove saved reminders here, or save and
            edit again once the list loads.
          </p>
          {selectedArr.length > 0 && (
            <div className="mt-1.5 max-h-28 overflow-y-auto rounded-md border border-amber-200 p-1 space-y-0.5">
              {selectedArr.map(id => (
                <label key={`err-${id}`} className="flex items-center gap-2 rounded bg-amber-50 px-2 py-1.5 text-xs text-amber-900 cursor-pointer">
                  <input type="checkbox" checked onChange={() => onChange(selectedArr.filter(x => x !== id))}
                    className="h-4 w-4 shrink-0 accent-amber-700" />
                  <span className="min-w-0 flex-1 truncate">Saved reminder recipient</span>
                  <span className="shrink-0 text-[10px] text-amber-800">remove</span>
                </label>
              ))}
            </div>
          )}
        </div>
      ) : list.length === 0 ? (
        <p className="text-xs text-slate-500">No staff accounts are available to remind.</p>
      ) : (
        <>
          {list.length > 6 && (
            <label className="block mb-1.5">
              <span className="sr-only">Search staff to remind</span>
              <input value={q} onChange={e => setQ(e.target.value)} placeholder="Search staff by name or email…"
                className="w-full rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs bg-white focus:outline-none focus:border-violet-700 focus:ring-2 focus:ring-violet-700" />
            </label>
          )}
          <div className="max-h-36 overflow-y-auto rounded-md border border-slate-100 p-1 space-y-0.5">
            {/* A person deactivated / moved to a parent role after the round
                was saved is not in /remindable any more. Show them so the
                user can remove them (saving also drops them), instead of
                submitting a hidden stale id the server would refuse. */}
            {staleIds.map(id => (
              <label key={`stale-${id}`} className="flex items-center gap-2 rounded bg-amber-50 px-2 py-1.5 text-xs text-amber-900 cursor-pointer">
                <input type="checkbox" checked onChange={() => onChange(selected.filter(x => x !== id))}
                  className="h-4 w-4 shrink-0 accent-amber-700" />
                <span className="min-w-0 flex-1 truncate">No longer eligible</span>
                <span className="shrink-0 text-[10px] text-amber-800">removed on save</span>
              </label>
            ))}
            {filtered.length === 0 && !staleIds.length && <p className="px-2 py-1.5 text-xs text-slate-500">No staff match “{q.trim()}”.</p>}
            {filtered.map(u => (
              <label key={u.id} className="flex items-center gap-2 rounded px-2 py-1.5 text-xs text-slate-700 hover:bg-slate-50 cursor-pointer">
                <input type="checkbox" checked={selectedSet.has(u.id)} onChange={() => toggle(u.id)}
                  className="h-4 w-4 shrink-0 accent-violet-700" />
                <span className="min-w-0 flex-1 truncate">{u.name}</span>
                <span className="shrink-0 text-[10px] text-slate-500 capitalize">{(u.role || '').replace(/_/g, ' ')}</span>
              </label>
            ))}
          </div>
          <p className="mt-1.5 text-[10px] text-slate-500">{selectedSet.size}/20 selected</p>
        </>
      )}
    </fieldset>
  );
}

/* ── Shared schedule fields (create + edit) ─────────────────── */
function RoundFields({ value, onChange, staff, staffLoading, staffError }) {
  const set = (key, val) => onChange({ ...value, [key]: val });
  return (
    <>
      <div className="grid sm:grid-cols-2 gap-3">
        <label className="block">
          <span className="block text-[11px] font-semibold text-slate-600 mb-1">Date & time *</span>
          <input required type="datetime-local" value={value.scheduledAt}
            onChange={e => set('scheduledAt', e.target.value)}
            className={fieldCls} />
        </label>
        <label className="block">
          <span className="block text-[11px] font-semibold text-slate-600 mb-1">Mode *</span>
          <select value={value.mode}
            onChange={e => set('mode', e.target.value)}
            className={fieldCls}>
            <option value="in_person">In person</option>
            <option value="video">Video call</option>
            <option value="phone">Phone</option>
          </select>
        </label>
      </div>
      <label className="block">
        <span className="block text-[11px] font-semibold text-slate-600 mb-1">Location / meeting link *</span>
        <input required maxLength={300} value={value.location}
          onChange={e => set('location', e.target.value)}
          placeholder="e.g. Staff room, or a video meeting URL"
          className={fieldCls} />
      </label>
      <div className="grid sm:grid-cols-2 gap-3">
        <label className="block">
          <span className="block text-[11px] font-semibold text-slate-600 mb-1">Title (optional)</span>
          <input maxLength={120} value={value.title}
            onChange={e => set('title', e.target.value)}
            placeholder="Defaults to “Round N”"
            className={fieldCls} />
        </label>
        <label className="block">
          <span className="block text-[11px] font-semibold text-slate-600 mb-1">Duration (minutes)</span>
          <input type="number" min={5} max={480} value={value.durationMinutes}
            onChange={e => set('durationMinutes', e.target.value)}
            className={fieldCls} />
        </label>
      </div>
      <label className="block">
        <span className="block text-[11px] font-semibold text-slate-600 mb-1">Notes</span>
        <textarea rows={2} maxLength={2000} value={value.notes}
          onChange={e => set('notes', e.target.value)}
          className={`${fieldCls} resize-none`} />
      </label>
      <RemindPeoplePicker staff={staff} loading={staffLoading} error={staffError}
        selected={value.remindUserIds || []} onChange={ids => set('remindUserIds', ids)} />
    </>
  );
}

/* ── One interview round ────────────────────────────────────── */
function InterviewCard({ round, canManage, onSave, saving, staff = [], staffLoading = false, staffError = false }) {
  const [outcome, setOutcome] = useState(round.outcome || 'pending');
  const [feedback, setFeedback] = useState(round.feedback || '');
  const [editing, setEditing] = useState(false);
  const [editForm, setEditForm] = useState(null);
  const roundOutcome = round.outcome || 'pending';
  const roundFeedback = round.feedback || '';
  const dirty = outcome !== roundOutcome || feedback !== roundFeedback;

  /* Sync from the saved round only when this round's id/outcome/feedback
     actually change. Depending on the object identity reset unsaved inputs
     on OTHER round cards whenever any round or status was saved. */
  useEffect(() => {
    setOutcome(roundOutcome);
    setFeedback(roundFeedback);
  }, [round.id, roundOutcome, roundFeedback]);

  const staffById = new Map((staff || []).map(u => [u.id, u]));
  const remindNames = (Array.isArray(round.remindUserIds) ? round.remindUserIds : [])
    .map(id => staffById.get(id)?.name || 'Unavailable staff member');

  function startEdit() {
    setEditForm({
      title: round.title || '',
      scheduledAt: round.scheduledAt || '',
      durationMinutes: round.durationMinutes ?? '',
      mode: round.mode || 'in_person',
      location: round.location || '',
      notes: round.notes || '',
      remindUserIds: Array.isArray(round.remindUserIds) ? [...round.remindUserIds] : [],
    });
    setEditing(true);
  }

  async function saveEdit(e) {
    e.preventDefault();
    if (!editForm || saving) return;
    // Once /remindable has loaded, drop any id that is no longer an active
    // eligible staff account (it is shown as "No longer eligible" in the
    // picker and would otherwise 422 the whole edit). While the list is
    // still loading or failed, keep what was saved and let the server decide.
    const staffReady = !staffLoading && !staffError;
    const knownStaffIds = new Set((staff || []).map(u => u.id));
    const remindUserIds = staffReady
      ? (editForm.remindUserIds || []).filter(id => knownStaffIds.has(id))
      : (editForm.remindUserIds || []);
    const payload = {
      title: String(editForm.title || '').trim(),
      scheduledAt: editForm.scheduledAt,
      durationMinutes: editForm.durationMinutes === '' ? null : Number(editForm.durationMinutes),
      mode: editForm.mode,
      location: String(editForm.location || '').trim(),
      notes: editForm.notes || '',
      remindUserIds,
    };
    const ok = await onSave(round.id, payload);
    if (ok) {
      /* Edit-details save replaces the round without changing outcome/
         feedback; clear any unsaved selection so an accidentally chosen
         "Failed" cannot survive the save and reject the applicant later. */
      setOutcome(roundOutcome);
      setFeedback(roundFeedback);
      setEditing(false);
    }
  }

  return (
    <li className="rounded-xl border border-slate-200 p-3.5">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-sm font-semibold text-slate-800">
            Round {round.round}
            {round.title && round.title !== `Round ${round.round}` ? ` — ${round.title}` : ''}
          </p>
          <p className="text-xs text-slate-600 mt-0.5">
            {fmtDateTime(round.scheduledAt)}
            {round.durationMinutes ? ` · ${round.durationMinutes} min` : ''}
            {' · '}{MODE_LABEL[round.mode] || round.mode}
          </p>
          {round.location && (/^https?:\/\//i.test(round.location) ? (
            <a href={round.location} target="_blank" rel="noopener noreferrer"
              className={`block text-xs text-indigo-700 hover:text-indigo-900 underline break-all rounded ${btnFocus}`}>
              {round.location}
            </a>
          ) : (
            <p className="text-xs text-slate-600 break-words">{round.location}</p>
          ))}
          {round.notes && <p className="text-xs text-slate-500 mt-1 whitespace-pre-line">{round.notes}</p>}
          <p className="text-xs text-slate-600 mt-1 flex items-start gap-1.5">
            <Bell size={11} className="mt-0.5 shrink-0 text-slate-400" />
            <span className="min-w-0 break-words">
              {remindNames.length ? `Reminders: ${remindNames.join(', ')}` : 'No staff reminders set'}
            </span>
          </p>
        </div>
        <div className="flex flex-col items-end gap-1.5 shrink-0">
          <Badge cls={OUTCOME_STYLE[round.outcome] || OUTCOME_STYLE.pending}>
            {(round.outcome || 'pending').replace('_', ' ')}
          </Badge>
          {canManage && !editing && (
            <button type="button" onClick={startEdit}
              className={`inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2 py-1 text-[11px] font-medium text-slate-600 hover:bg-slate-50 ${btnFocus}`}>
              <Pencil size={11} /> Edit details
            </button>
          )}
        </div>
      </div>

      {editing && editForm && (
        <form onSubmit={saveEdit} className="mt-3 rounded-lg border border-violet-200 bg-violet-50/40 p-3 space-y-3">
          <RoundFields value={editForm} onChange={setEditForm} staff={staff}
            staffLoading={staffLoading} staffError={staffError} />
          <div className="flex gap-2">
            <button type="button" onClick={() => setEditing(false)} disabled={saving}
              className={`flex-1 rounded-lg border border-slate-200 py-1.5 text-xs font-medium text-slate-600 hover:bg-white disabled:opacity-50 ${btnFocus}`}>
              Cancel
            </button>
            <button type="submit" disabled={saving || staffLoading}
              className={`flex-1 rounded-lg bg-violet-700 py-1.5 text-xs font-semibold text-white hover:bg-violet-800 disabled:opacity-50 inline-flex items-center justify-center gap-1.5 ${btnFocus}`}>
              {saving ? <Loader2 size={12} className="animate-spin" /> : <Check size={12} />}
              Save details
            </button>
          </div>
        </form>
      )}

      {!canManage && (
        <div className="mt-3 rounded-lg border border-slate-100 bg-slate-50 px-3 py-2">
          <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">Feedback</p>
          <p className="mt-0.5 whitespace-pre-line break-words text-xs text-slate-700">
            {round.feedback ? round.feedback : 'No feedback recorded.'}
          </p>
        </div>
      )}

      {canManage && !editing && (
        <div className="mt-3 grid sm:grid-cols-[140px_minmax(0,1fr)_auto] gap-2 items-end">
          <label className="block">
            <span className="block text-[11px] font-semibold text-slate-600 mb-1">Outcome</span>
            <select value={outcome} onChange={e => setOutcome(e.target.value)} className={fieldCls}>
              <option value="pending">Pending</option>
              <option value="passed">Passed</option>
              <option value="failed">Failed</option>
              <option value="no_show">No-show</option>
            </select>
          </label>
          <label className="block">
            <span className="block text-[11px] font-semibold text-slate-600 mb-1">Feedback</span>
            <input value={feedback} onChange={e => setFeedback(e.target.value)} maxLength={3000}
              placeholder="Notes from the panel…" className={fieldCls} />
          </label>
          <button type="button" disabled={!dirty || saving}
            onClick={() => onSave(round.id, { outcome, feedback })}
            className={`rounded-lg bg-violet-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-violet-800 disabled:opacity-40 inline-flex items-center gap-1 ${btnFocus}`}>
            {saving ? <Loader2 size={12} className="animate-spin" /> : <Check size={12} />} Save
          </button>
        </div>
      )}
    </li>
  );
}

export default function ApplicantPanel({
  application, vacancy, canManage, departments = [], staffRoles = [], onClose, onChanged,
}) {
  const { toast } = useToast();
  const qc = useQueryClient();
  const [app, setApp] = useState(application);
  useEffect(() => setApp(application), [application]);

  const [interviewForm, setInterviewForm] = useState({
    title: '', scheduledAt: '', durationMinutes: 30, mode: 'in_person', location: '', notes: '', remindUserIds: [],
  });
  const [showInterviewForm, setShowInterviewForm] = useState(false);
  const [savingRound, setSavingRound] = useState(null);
  const [staffModal, setStaffModal] = useState(false);
  const [creatingStaff, setCreatingStaff] = useState(false);
  const [existingStaff, setExistingStaff] = useState(null); // from a 409 on hire
  const [linkingExisting, setLinkingExisting] = useState(false);
  const [actionError, setActionError] = useState('');
  const [hireError, setHireError] = useState('');
  const hireBtnRef = useRef(null);
  const staffWasOpen = useRef(false);

  const isHired = app.status === 'hired';
  const canEditProcess = canManage && !isHired;

  const remindableQuery = useQuery({
    queryKey: ['hr', 'recruitment', 'remindable'],
    queryFn: () => hrApi.recruitment.remindable(),
    select: r => r?.data ?? (Array.isArray(r) ? r : []),
    staleTime: 5 * 60_000,
  });
  const remindableStaff = remindableQuery.data ?? [];

  /* The panel's own trap steps aside while the nested staff form is open
     (without restoring focus to the page), and the nested form's trap takes
     over. When it closes, focus goes back to the "Hire as staff" button. */
  const panelRef = useFocusTrap(!staffModal, { restoreFocus: !staffModal });
  const downOnBackdrop = useRef(false);

  useEffect(() => {
    if (staffWasOpen.current && !staffModal && !isHired) {
      hireBtnRef.current?.focus();
    }
    staffWasOpen.current = staffModal;
  }, [staffModal, isHired]);

  useEffect(() => {
    function onKey(e) {
      if (e.key === 'Escape' && !staffModal) onClose();
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, staffModal]);

  function applyUpdated(res) {
    const updated = res?.data ?? res;
    if (updated && updated.id) setApp(updated);
    onChanged?.();
  }

  function reportActionError(err, fallback) {
    const message = err?.message || fallback;
    setActionError(message);
    toast.error(message);
  }

  const setStatus = useMutation({
    mutationFn: (status) => hrApi.recruitment.applications.setStatus(app.id, status),
    onSuccess: (res) => {
      setActionError('');
      applyUpdated(res);
      toast.success('Applicant status updated.');
    },
    onError: err => reportActionError(err, 'Failed to update status.'),
  });

  const addInterview = useMutation({
    mutationFn: (data) => hrApi.recruitment.applications.addInterview(app.id, data),
    onSuccess: (res) => {
      setActionError('');
      applyUpdated(res);
      setShowInterviewForm(false);
      setInterviewForm({ title: '', scheduledAt: '', durationMinutes: 30, mode: 'in_person', location: '', notes: '', remindUserIds: [] });
      const sent = (res?.data ?? res)?.emailSent;
      if (sent === false) toast.error('Interview scheduled, but the invitation email could not be sent.');
      else toast.success(sent === true ? 'Interview scheduled — invitation emailed.' : 'Interview scheduled.');
    },
    onError: err => reportActionError(err, 'Failed to schedule the interview.'),
  });

  const updateInterview = useMutation({
    mutationFn: ({ interviewId, data }) => hrApi.recruitment.applications.updateInterview(app.id, interviewId, data),
    onSuccess: (res) => {
      setActionError('');
      applyUpdated(res);
      const sent = (res?.data ?? res)?.emailSent;
      if (sent === true) toast.success('Interview updated — applicant emailed the new details.');
      else if (sent === false) toast.error('Interview saved, but the update email could not be sent.');
      else toast.success('Interview round saved.');
    },
    onError: err => reportActionError(err, 'Failed to save the interview round.'),
    onSettled: () => setSavingRound(null),
  });

  async function saveRound(interviewId, data) {
    setSavingRound(interviewId);
    try {
      await updateInterview.mutateAsync({ interviewId, data });
      return true;
    } catch {
      return false;
    }
  }

  const hire = useMutation({
    mutationFn: (payload) => hrApi.recruitment.applications.hire(app.id, payload),
    onSuccess: () => {
      toast.success('Applicant marked as hired and linked to their staff record.');
      // The new staff record must show in HR → Staff immediately.
      qc.invalidateQueries({ queryKey: ['teachers'] });
      qc.invalidateQueries({ queryKey: ['hr', 'summary'] });
      qc.invalidateQueries({ queryKey: ['hr', 'recruitment'] });
      onChanged?.();
      onClose();
    },
    // Errors are handled once by the caller (createStaffAndHire / linkExisting):
    // an onError here too would duplicate the toast and fight the 409-existing
    // info branch with a red error toast.
  });

  async function createStaffAndHire(data) {
    setCreatingStaff(true);
    setHireError('');
    try {
      // The staff contract rejects empty-string enums; the form leaves
      // gender/title unset unless the user picks one.
      const payload = { ...data, email: app.email };
      for (const key of ['gender', 'title', 'joinDate']) {
        if (!payload[key]) delete payload[key];
      }
      await hire.mutateAsync(payload);
    } catch (err) {
      const existing = err?.extra?.error?.existingStaff;
      if (err?.status === 409 && existing) {
        setExistingStaff(existing);
        setActionError('');
        setStaffModal(false);
        toast.info('A staff record with this email already exists. Link it below.');
      } else {
        const message = err?.message || 'Failed to hire this applicant.';
        setHireError(message);
        setActionError(message);
        toast.error(message);
      }
    } finally {
      setCreatingStaff(false);
    }
  }

  async function linkExisting() {
    if (!existingStaff) return;
    setLinkingExisting(true);
    setActionError('');
    try {
      await hire.mutateAsync({ staffId: existingStaff.id });
    } catch (err) {
      reportActionError(err, 'Failed to link the staff record.');
    } finally {
      setLinkingExisting(false);
    }
  }

  const interviews = Array.isArray(app.interviews) ? app.interviews : [];
  const canSchedule = interviews.length < 10;

  return (
    <div className="fixed inset-0 z-50 flex">
      <div
        className="flex-1 bg-black/30"
        aria-hidden="true"
        onMouseDown={() => { downOnBackdrop.current = true; }}
        onClick={() => { if (downOnBackdrop.current) onClose(); downOnBackdrop.current = false; }}
      />
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="applicant-panel-heading"
        tabIndex={-1}
        className="w-full max-w-2xl bg-white shadow-2xl border-l border-slate-200 overflow-y-auto"
      >
        {/* Header */}
        <div className="sticky top-0 z-10 bg-white border-b border-slate-100 px-5 py-4 flex items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <h2 id="applicant-panel-heading" className="text-base font-bold text-slate-900 break-words">
              {app.firstName} {app.lastName}
            </h2>
            <p className="mt-0.5 text-xs text-slate-600 break-words">
              {vacancy?.title} · Applied {fmtDate(app.createdAt)}
            </p>
            {/* The reference gets its own wrapping line so it is never clipped
                at 390px (the old single-line truncate cut it off). */}
            <p className="mt-0.5 text-xs text-slate-600">
              Reference: <span className="font-mono break-all">{app.reference}</span>
            </p>
          </div>
          <button onClick={onClose} aria-label="Close applicant panel"
            className={`text-slate-500 hover:text-slate-800 p-1 shrink-0 rounded ${btnFocus}`}>
            <X size={17} />
          </button>
        </div>

        <div className="p-5 space-y-5">
          {/* Contact + score */}
          <div className="flex flex-wrap items-center gap-2">
            <Badge cls={STATUS_STYLE[app.status] || STATUS_STYLE.not_shortlisted}>{STATUS_LABEL[app.status] || app.status}</Badge>
            <Badge cls="bg-indigo-100 text-indigo-800">{app.matchScore ?? 0}% match</Badge>
            {app.hiredStaffId && (
              <Badge cls="bg-violet-100 text-violet-800">
                {app.hiredStaffNumber ? `Staff ID ${app.hiredStaffNumber}` : `Staff record ${app.hiredStaffId.slice(0, 8)}…`}
              </Badge>
            )}
          </div>

          <div className="grid sm:grid-cols-2 gap-2 text-sm">
            <a href={`mailto:${app.email}`} className={`inline-flex items-center gap-2 text-slate-700 hover:text-violet-800 min-w-0 rounded ${btnFocus}`}>
              <Mail size={14} className="shrink-0 text-slate-500" /> <span className="truncate">{app.email}</span>
            </a>
            <a href={`tel:${app.phone}`} className={`inline-flex items-center gap-2 text-slate-700 hover:text-violet-800 min-w-0 rounded ${btnFocus}`}>
              <Phone size={14} className="shrink-0 text-slate-500" /> <span className="truncate">{app.phone}</span>
            </a>
          </div>

          {actionError && (
            <div role="alert" aria-live="assertive"
              className="flex items-start gap-2 rounded-xl border border-red-200 bg-red-50 px-3.5 py-3 text-sm text-red-800">
              <XCircle size={15} className="mt-0.5 shrink-0" /> {actionError}
            </div>
          )}

          {/* Requirement match */}
          <section aria-labelledby="req-match-heading">
            <h3 id="req-match-heading" className="text-xs font-bold text-slate-600 uppercase tracking-wider mb-2">Requirement match</h3>
            <ul className="space-y-1.5">
              {(app.answers || []).map(a => (
                <li key={a.requirementId} className="flex items-start gap-2 text-sm">
                  {a.met
                    ? <CheckCircle2 size={15} className="mt-0.5 shrink-0 text-emerald-700" aria-label="Met" />
                    : <XCircle size={15} className="mt-0.5 shrink-0 text-red-700" aria-label="Not met" />}
                  <span className={`min-w-0 ${a.met ? 'text-slate-800' : 'text-slate-600'}`}>
                    {a.label}
                    {a.mandatory && <span className="ml-1.5 text-[10px] font-semibold text-amber-800 uppercase">Mandatory</span>}
                  </span>
                </li>
              ))}
              {!(app.answers || []).length && <li className="text-sm text-slate-500">No requirement snapshot.</li>}
            </ul>
            <p className="text-[11px] text-slate-500 mt-2">
              Score = share of all requirements met. Shortlisting needs every mandatory requirement met.
            </p>
          </section>

          {/* Cover letter */}
          {app.coverLetter && (
            <section aria-labelledby="cover-heading">
              <h3 id="cover-heading" className="text-xs font-bold text-slate-600 uppercase tracking-wider mb-2">Cover letter</h3>
              <p className="text-sm text-slate-700 whitespace-pre-line rounded-xl bg-slate-50 border border-slate-100 p-3.5">{app.coverLetter}</p>
            </section>
          )}

          {/* Resume */}
          <section aria-labelledby="resume-heading">
            <h3 id="resume-heading" className="text-xs font-bold text-slate-600 uppercase tracking-wider mb-2">Resume</h3>
            {app.resume ? (
              <button
                type="button"
                onClick={async () => {
                  try { await hrApi.recruitment.applications.resume(app.id); }
                  catch (err) { toast.error(err?.message ?? 'Failed to download the resume.'); }
                }}
                className={`inline-flex items-center gap-2 rounded-lg border border-slate-200 px-3 py-2 text-sm text-slate-700 hover:bg-slate-50 ${btnFocus}`}
              >
                <FileText size={14} className="text-slate-500" />
                <span className="max-w-[240px] truncate">{app.resume.filename}</span>
                <span className="text-xs text-slate-500">{Math.max(1, Math.round((app.resume.size || 0) / 1024))} KB</span>
                <Download size={14} className="text-violet-700" />
              </button>
            ) : (
              <p className="text-sm text-slate-500">No resume uploaded.</p>
            )}
          </section>

          {/* Manual status */}
          {canManage && !isHired && (
            <section aria-labelledby="status-heading">
              <h3 id="status-heading" className="text-xs font-bold text-slate-600 uppercase tracking-wider mb-2">Shortlist decision</h3>
              <div className="flex flex-wrap gap-2">
                {[
                  ['shortlisted', 'Shortlist', 'bg-emerald-50 text-emerald-800 border-emerald-200 hover:bg-emerald-100'],
                  ['not_shortlisted', 'Not shortlisted', 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100'],
                  ['rejected', 'Reject', 'bg-red-50 text-red-700 border-red-200 hover:bg-red-100'],
                ].map(([value, label, cls]) => (
                  <button key={value} type="button" disabled={setStatus.isPending || app.status === value}
                    onClick={() => setStatus.mutate(value)}
                    className={`rounded-lg border px-3 py-1.5 text-xs font-medium transition disabled:opacity-40 ${cls} ${btnFocus}`}>
                    {label}
                  </button>
                ))}
              </div>
            </section>
          )}

          {/* Interviews */}
          <section aria-labelledby="interviews-heading">
            <div className="flex items-center justify-between mb-2">
              <h3 id="interviews-heading" className="text-xs font-bold text-slate-600 uppercase tracking-wider">
                Interview rounds ({interviews.length})
              </h3>
              {canEditProcess && app.status !== 'rejected' && (
                <button type="button" onClick={() => setShowInterviewForm(v => !v)} disabled={!canSchedule}
                  className={`inline-flex items-center gap-1.5 rounded-lg border border-violet-300 bg-violet-50 px-2.5 py-1.5 text-xs font-medium text-violet-800 hover:bg-violet-100 disabled:opacity-40 ${btnFocus}`}>
                  <CalendarPlus size={13} /> Schedule interview
                </button>
              )}
            </div>

            {isHired && (
              <p className="mb-2 rounded-lg bg-violet-50 border border-violet-100 px-3 py-2 text-xs text-violet-900">
                This applicant has been hired — interview rounds and outcomes are read-only.
              </p>
            )}

            {canEditProcess && app.status === 'rejected' && (
              <p className="mb-2 rounded-lg bg-amber-50 border border-amber-200 px-3 py-2 text-xs text-amber-900">
                This applicant was rejected. Use <strong>Shortlist</strong> above before scheduling
                another interview.
              </p>
            )}

            {interviews.length === 0 && !(showInterviewForm && canEditProcess && app.status !== 'rejected') && (
              <p className="text-sm text-slate-500">No interview rounds yet.</p>
            )}

            <ul className="space-y-2">
              {interviews.map(r => (
                <InterviewCard
                  key={r.id}
                  round={r}
                  canManage={canEditProcess}
                  saving={savingRound === r.id && updateInterview.isPending}
                  onSave={saveRound}
                  staff={remindableStaff}
                  staffLoading={remindableQuery.isLoading}
                  staffError={remindableQuery.isError}
                />
              ))}
            </ul>

            {showInterviewForm && canEditProcess && app.status !== 'rejected' && (
              <form
                className="mt-3 rounded-xl border border-violet-200 bg-violet-50/40 p-3.5 space-y-3"
                onSubmit={e => { e.preventDefault(); addInterview.mutate(interviewForm); }}
              >
                <RoundFields value={interviewForm} onChange={setInterviewForm}
                  staff={remindableStaff}
                  staffLoading={remindableQuery.isLoading}
                  staffError={remindableQuery.isError} />
                <div className="flex gap-2">
                  <button type="button" onClick={() => setShowInterviewForm(false)}
                    className={`flex-1 rounded-lg border border-slate-200 py-1.5 text-xs font-medium text-slate-600 hover:bg-white ${btnFocus}`}>
                    Cancel
                  </button>
                  <button type="submit" disabled={addInterview.isPending}
                    className={`flex-1 rounded-lg bg-violet-700 py-1.5 text-xs font-semibold text-white hover:bg-violet-800 disabled:opacity-50 inline-flex items-center justify-center gap-1.5 ${btnFocus}`}>
                    {addInterview.isPending ? <Loader2 size={12} className="animate-spin" /> : <CalendarPlus size={12} />}
                    Add round
                  </button>
                </div>
              </form>
            )}
          </section>

          {/* Hire */}
          <section aria-labelledby="hire-heading" className="rounded-xl border border-slate-200 p-4">
            <h3 id="hire-heading" className="text-xs font-bold text-slate-600 uppercase tracking-wider mb-2">Hire as staff</h3>
            {app.status === 'hired' ? (
              <div className="flex items-center gap-2 text-sm text-violet-800">
                <UserCheck size={16} /> Hired{app.hiredAt ? ` on ${fmtDate(app.hiredAt)}` : ''} — linked staff record {app.hiredStaffNumber || app.hiredStaffId}.
              </div>
            ) : canManage ? (
              <>
                <p className="text-sm text-slate-600 mb-3">
                  Creates a real staff record through the existing staff contract, then links it back to this application.
                </p>
                <button type="button" ref={hireBtnRef} onClick={() => { setHireError(''); setStaffModal(true); }}
                  className={`inline-flex items-center gap-2 rounded-lg bg-violet-700 px-3.5 py-2 text-sm font-semibold text-white hover:bg-violet-800 ${btnFocus}`}>
                  <Briefcase size={14} /> Hire as staff
                </button>
              </>
            ) : (
              <p className="text-sm text-slate-500">You need recruitment management permission to hire.</p>
            )}

            {existingStaff && !isHired && (
              <div className="mt-3 rounded-lg border border-amber-300 bg-amber-50 p-3" role="alert">
                <p className="text-xs text-amber-900">
                  A staff record with this email already exists: <strong>{existingStaff.name}</strong>
                  {existingStaff.staffId ? ` (${existingStaff.staffId})` : ''}. Link it to this application instead
                  of creating a duplicate?
                </p>
                <div className="flex flex-wrap gap-2 mt-2">
                  <button type="button" onClick={() => setExistingStaff(null)}
                    className={`rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-600 ${btnFocus}`}>
                    Cancel
                  </button>
                  <button type="button" disabled={linkingExisting} onClick={linkExisting}
                    className={`rounded-lg bg-violet-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-violet-800 disabled:opacity-50 inline-flex items-center gap-1.5 ${btnFocus}`}>
                    {linkingExisting ? <Loader2 size={12} className="animate-spin" /> : <Check size={12} />}
                    Link this staff record
                  </button>
                </div>
              </div>
            )}
          </section>

          {/* Timeline footnote */}
          <p className="flex items-center gap-1.5 text-[11px] text-slate-500">
            <Clock size={11} /> Last updated {fmtDateTime(app.updatedAt)}
          </p>
        </div>
      </div>

      {staffModal && (
        <StaffFormModal
          mode="add"
          teacher={null}
          prefill={{
            firstName: app.firstName,
            lastName:  app.lastName,
            email:     app.email,
            phone:     app.phone,
            departmentId: vacancy?.departmentId || '',
            staffType:    vacancy?.staffType || 'teacher',
            contractType: vacancy?.contractType || 'full_time',
          }}
          departments={departments}
          subjects={[]}
          staffRoles={staffRoles}
          isHR={false}
          saving={creatingStaff}
          serverError={hireError}
          onClose={() => setStaffModal(false)}
          onSave={createStaffAndHire}
        />
      )}
    </div>
  );
}
