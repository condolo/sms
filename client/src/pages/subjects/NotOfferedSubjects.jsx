/* Students enrolled in a subject their class doesn't offer (v5.350.0).
   Used by Subjects → Warnings, and by Student Profile straight after a
   student changes class. Nothing changes until someone clicks:
     Add to <class>  — the class does teach it: added as an optional subject
     Remove          — the student no longer takes it
   Marks follow the usual rule (UnenrollDialog), except that terms start
   un-ticked: these students did take the subject in their earlier class. */
import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Loader2, Plus, UserMinus } from 'lucide-react';
import { classSubjects as csApi, studentSubjects as enrollApi } from '@/api/client.js';
import { useAccess } from '@/hooks/useAccess.js';
import { refreshCurriculumViews, refreshEnrolmentViews } from './refreshCurriculumViews.js';
import UnenrollDialog from './UnenrollDialog.jsx';

const btn = 'inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition disabled:opacity-50';
const plural = (n) => `${n} student${n !== 1 ? 's' : ''}`;

function groupRows(rows) {
  const groups = new Map();
  for (const r of rows) {
    const key = `${r.classId}|${r.subjectId}`;
    if (!groups.has(key)) groups.set(key, { key, ...r, rows: [] });
    groups.get(key).rows.push(r);
  }
  return [...groups.values()].sort((a, b) => a.className.localeCompare(b.className, undefined, { numeric: true }) || a.subjectName.localeCompare(b.subjectName));
}

export default function NotOfferedSubjects({ rows, flash, onSettled }) {
  const qc = useQueryClient();
  const canEdit = useAccess().row('subjects', 'edit', 'update');
  const [busy, setBusy] = useState(null);         // group key or enrolment id
  const [confirmAll, setConfirmAll] = useState(null);
  const [removal, setRemoval] = useState(null);   // { row, terms }

  async function addToClass(g) {
    setBusy(g.key);
    try {
      await csApi.assign({ classId: g.classId, subjectId: g.subjectId, isCompulsoryForClass: false });
      onSettled?.(g.rows.map(r => r.enrolmentId));
      refreshCurriculumViews(qc);
      flash(`${g.subjectName} added to ${g.className} as an optional subject`);
    } catch (err) { flash(err.message || 'The subject was not added', 'error'); }
    finally { setBusy(null); }
  }

  async function remove(row, force = false, keepTerms = []) {
    setBusy(row.enrolmentId);
    try {
      const r = await enrollApi.unenroll(row.enrolmentId, force, keepTerms);
      onSettled?.([row.enrolmentId]);
      refreshEnrolmentViews(qc);
      setRemoval(null);
      flash(r?.data?.message ?? 'Student unenrolled');
    } catch (err) {
      if (!force && err.code === 'HAS_MARKS') setRemoval({ row, terms: err.extra?.error?.terms ?? [] });
      else flash(err.message || 'The student was not removed', 'error');
    } finally { setBusy(null); }
  }

  /* Students with marks are left for a person to decide, one by one. */
  async function removeAll(g) {
    setBusy(g.key); setConfirmAll(null);
    const done = []; let marked = 0, failed = 0;
    for (const r of g.rows) {
      try { await enrollApi.unenroll(r.enrolmentId); done.push(r.enrolmentId); }
      catch (err) { if (err.code === 'HAS_MARKS') marked++; else failed++; }
    }
    onSettled?.(done);
    refreshEnrolmentViews(qc);
    setBusy(null);
    flash([`${plural(done.length)} removed from ${g.subjectName}`, marked && `${marked} with marks left: remove them one by one`, failed && `${failed} not removed: try again`].filter(Boolean).join('. '), failed ? 'error' : 'success');
  }

  return (
    <div className="space-y-3">
      {removal && (
        <UnenrollDialog studentName={removal.row.studentName} subjectName={removal.row.subjectName} terms={removal.terms} startKept
          busy={busy === removal.row.enrolmentId} onCancel={() => setRemoval(null)} onConfirm={(keep) => remove(removal.row, true, keep)} />
      )}
      {groupRows(rows).map(g => (
        <section key={g.key} className="overflow-hidden rounded-xl border border-amber-200 bg-white">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2 bg-amber-50 px-4 py-3">
            <AlertTriangle size={15} className="shrink-0 text-amber-600" />
            <div className="min-w-0 flex-1 basis-48">
              <p className="text-sm font-semibold text-slate-900">{g.subjectName}</p>
              <p className="text-xs text-slate-600">{g.className} doesn't offer it · {plural(g.rows.length)}{g.subjectActive ? '' : ' · switched off in the Catalog'}</p>
            </div>
            {canEdit && (
              <div className="flex flex-wrap gap-2">
                {g.subjectActive && (
                  <button type="button" disabled={!!busy} onClick={() => addToClass(g)} className={`${btn} border-violet-200 bg-white text-violet-700 hover:bg-violet-50`}>
                    {busy === g.key ? <Loader2 size={12} className="animate-spin" /> : <Plus size={12} />}Add to {g.className}
                  </button>
                )}
                {g.rows.length > 1 && (confirmAll === g.key ? (
                  <button type="button" disabled={!!busy} onClick={() => removeAll(g)} className={`${btn} border-red-600 bg-red-600 text-white hover:bg-red-700`}>Yes, remove {g.rows.length}</button>
                ) : (
                  <button type="button" disabled={!!busy} onClick={() => setConfirmAll(g.key)} className={`${btn} border-slate-300 bg-white text-slate-700 hover:bg-slate-50`}>Remove all…</button>
                ))}
              </div>
            )}
          </div>
          <ul className="max-h-72 divide-y divide-slate-100 overflow-y-auto">
            {g.rows.map(r => (
              <li key={r.enrolmentId} className="flex items-center gap-3 px-4 py-2.5">
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium text-slate-800">{r.studentName}</p>
                  <p className="text-xs text-slate-500">{[r.admissionNumber, r.fromClassName && `enrolled while in ${r.fromClassName}`].filter(Boolean).join(' · ')}</p>
                </div>
                {canEdit && (
                  <button type="button" disabled={!!busy} onClick={() => remove(r)} aria-label={`Remove ${r.studentName} from ${r.subjectName}`} className={`${btn} border-slate-300 text-slate-700 hover:bg-slate-50`}>
                    {busy === r.enrolmentId ? <Loader2 size={12} className="animate-spin" /> : <UserMinus size={12} />}Remove
                  </button>
                )}
              </li>
            ))}
          </ul>
        </section>
      ))}
      {!canEdit && <p className="text-xs text-slate-500">Your role can't change subjects. Ask an admin to settle these under Subjects → Warnings.</p>}
    </div>
  );
}

/* Shown after a student changes class. */
export function MovedStudentSubjects({ rows, studentName, className, flash, onClose }) {
  const [left, setLeft] = useState(rows);
  const settled = (ids) => { const next = left.filter(r => !ids.includes(r.enrolmentId)); setLeft(next); if (!next.length) onClose(); };
  return (
    <div className="fixed inset-0 z-40 flex items-center justify-center bg-slate-900/40 p-4">
      <div role="dialog" aria-modal="true" aria-labelledby="moved-title" className="flex max-h-[90vh] w-full max-w-lg flex-col rounded-2xl bg-white shadow-xl">
        <div className="space-y-1 px-5 pt-5">
          <h2 id="moved-title" className="text-base font-semibold text-slate-900">{studentName} is now in {className}</h2>
          <p className="text-sm text-slate-600">
            {left.length === 1 ? 'One subject they are' : `${left.length} subjects they are`} enrolled in {left.length === 1 ? "isn't" : "aren't"} offered there, so {left.length === 1 ? 'it' : 'they'} can't be marked or timetabled. Nothing has been removed.
          </p>
        </div>
        <div className="flex-1 overflow-y-auto px-5 py-4"><NotOfferedSubjects rows={left} flash={flash} onSettled={settled} /></div>
        <div className="flex items-center justify-between gap-3 border-t border-slate-100 px-5 py-3">
          <p className="text-xs text-slate-500">You can also do this later, under Subjects → Warnings.</p>
          <button type="button" onClick={onClose} className="shrink-0 rounded-lg bg-slate-900 px-4 py-2 text-sm font-medium text-white hover:bg-slate-800">Decide later</button>
        </div>
      </div>
    </div>
  );
}
