/* Marks these reports would print for an optional subject the student is not
   enrolled in (v5.319.0). The server refuses to publish until each one is
   settled, so the choices are shown here, before anyone presses Publish. */
import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Loader2 } from 'lucide-react';
import { studentSubjects } from '@/api/client.js';
import useAuthStore from '@/store/auth.js';
import { refreshEnrolmentViews } from '../../subjects/refreshCurriculumViews.js';

const CHOICES = [
  { action: 'enrol',     label: 'Enrol student',  title: 'The student takes this subject' },
  { action: 'set_aside', label: 'Set marks aside', title: 'The marks are not theirs, or were entered by mistake. Nothing is deleted.' },
  { action: 'keep',      label: 'Keep for this term', title: 'The student took the subject this term and has stopped since' },
];

export default function EnrolmentIssues({ issues, classId, termNumber }) {
  const qc = useQueryClient();
  const canSettle = useAuthStore(s => s.can)('subjects', 'update');
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  if (!issues?.length) return null;

  async function settle(issue, action) {
    const key = `${issue.studentId}|${issue.subjectId}`;
    setBusy(key); setError('');
    try {
      await studentSubjects.settle({ studentId: issue.studentId, subjectId: issue.subjectId, classId, termNumber: Number(termNumber), action });
    } catch (err) { setError(`${issue.studentName} · ${issue.subjectName}: ${err.message || 'could not be saved'}`); }
    await refreshEnrolmentViews(qc);
    setBusy('');
  }

  return (
    <div className="mt-3 rounded-xl border border-amber-300 bg-amber-50 p-4 space-y-2" data-testid="enrolment-issues">
      <p className="flex items-center gap-2 text-sm font-semibold text-amber-900">
        <AlertTriangle size={15} className="shrink-0" /> Settle before publishing: marks in subjects these students are not enrolled in
      </p>
      <p className="text-xs text-amber-800">
        {canSettle
          ? 'These optional subjects would print on the report card although the student is not enrolled. Check with the subject teacher if you are not sure.'
          : 'These optional subjects would print on the report card although the student is not enrolled. Ask someone who can edit Subjects to settle them.'}
      </p>
      <ul className="space-y-1.5">
        {issues.map(i => {
          const key = `${i.studentId}|${i.subjectId}`;
          return (
            <li key={key} className="flex flex-wrap items-center gap-2 rounded-lg border border-amber-200 bg-white px-3 py-2 text-xs text-slate-700">
              <span className="flex-1 min-w-[180px]">
                <span className="font-semibold">{i.studentName}</span> · {i.subjectName} · {i.marks} mark{i.marks !== 1 ? 's' : ''}
                {i.studentStatus && i.studentStatus !== 'active' ? ` · ${i.studentStatus}` : ''}
              </span>
              {canSettle && (busy === key
                ? <Loader2 size={14} className="animate-spin text-amber-700" />
                : CHOICES.map(c => (
                  <button key={c.action} title={c.title} disabled={!!busy} onClick={() => settle(i, c.action)}
                    className="rounded-lg border border-slate-200 px-2.5 py-1 font-medium hover:bg-slate-50 disabled:opacity-50">{c.label}</button>
                )))}
            </li>
          );
        })}
      </ul>
      {canSettle && <p className="text-xs text-amber-800">“Keep for this term” is for a student who took the subject this term and has stopped since. Setting marks aside deletes nothing.</p>}
      {error && <p role="alert" className="text-xs text-red-600">{error}</p>}
    </div>
  );
}
