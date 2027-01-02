/* Removing a student who already has marks in the subject (v5.319.0).
   Says what happens to the marks before anything changes, term by term:
   ticked terms are set aside, unticked ones stay on that term's results.
   startKept: begin unticked, for a student who took it in an earlier class. */
import { useState } from 'react';
import { Loader2 } from 'lucide-react';

export default function UnenrollDialog({ studentName, subjectName, terms, busy, onCancel, onConfirm, startKept = false }) {
  const [aside, setAside] = useState(() => new Set(terms.filter(t => !startKept || t.termNumber == null).map(t => t.termNumber)));
  const toggle = (t) => setAside(prev => { const next = new Set(prev); if (next.has(t)) next.delete(t); else next.add(t); return next; });
  const keep = terms.map(t => t.termNumber).filter(t => t != null && !aside.has(t));
  const published = terms.some(t => t.locked > 0 && aside.has(t.termNumber));
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4">
      <div role="dialog" aria-modal="true" aria-labelledby="unenroll-title" className="w-full max-w-md rounded-2xl bg-white p-5 shadow-xl space-y-3">
        <h2 id="unenroll-title" className="text-base font-semibold text-slate-900">Remove {studentName} from {subjectName}?</h2>
        <p className="text-sm text-slate-600">
          This student has marks in this subject. Ticked terms are set aside: they leave the Markbook and new report cards.
          Nothing is deleted, and enrolling the student again brings them back.
        </p>
        <ul className="space-y-1.5">
          {terms.map(t => (
            <li key={t.termNumber ?? 'none'}>
              <label className="flex items-center gap-2 rounded-lg border border-slate-200 px-3 py-2 text-sm text-slate-700">
                <input type="checkbox" checked={aside.has(t.termNumber)} disabled={busy || t.termNumber == null} onChange={() => toggle(t.termNumber)} />
                <span>Set aside {t.termNumber == null ? 'marks with no term' : `Term ${t.termNumber}`}: {t.marks} mark{t.marks !== 1 ? 's' : ''}{t.locked ? ` (${t.locked} on a published report)` : ''}</span>
              </label>
            </li>
          ))}
        </ul>
        <p className="text-xs text-slate-500">Untick a term if the student really took the subject then and has stopped since.</p>
        {published && <p className="text-xs text-amber-700">Report cards already published stay as they are until you publish that term again.</p>}
        <div className="flex justify-end gap-2 pt-1">
          <button onClick={onCancel} disabled={busy} className="px-3 py-2 rounded-lg border border-slate-200 text-sm text-slate-700 hover:bg-slate-50 disabled:opacity-50">Cancel</button>
          <button onClick={() => onConfirm(keep)} disabled={busy} className="flex items-center gap-2 px-3 py-2 rounded-lg bg-red-600 text-white text-sm font-medium hover:bg-red-700 disabled:opacity-50">
            {busy && <Loader2 size={14} className="animate-spin" />} Remove student
          </button>
        </div>
      </div>
    </div>
  );
}
