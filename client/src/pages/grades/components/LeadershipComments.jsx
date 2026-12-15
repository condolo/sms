/* ============================================================
   LeadershipComments — the school's extra report comments (v5.315.0),
   such as "Academic Coordinator". The school names them and chooses who
   writes each (a role or one person) in Report Cards → Settings →
   Workflow. Shown on StudentReportCard and KgStudentReportCard under the
   Class Teacher / Principal remarks, and printed after them on the report.

   A comment the viewer may write (Admin, or the role/person it names) is
   a box with its own Save button; anyone else sees it read-only. Nothing
   shows when the school has none set up.
   ============================================================ */
import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Check, Loader2, Save } from 'lucide-react';
import RemarkBox from './RemarkBox';
import { reportCards as reportCardsApi } from '@/api/client.js';

function useCommentSlots() {
  const { data } = useQuery({
    queryKey: ['reportCards', 'comment-slots'],
    queryFn:  () => reportCardsApi.commentSlots(),
    staleTime: 60_000,
  });
  return Array.isArray(data?.data) ? data.data : [];
}

function SlotBox({ slot, entry, onSave }) {
  const saved = entry?.text ?? '';
  const [text, setText] = useState(saved);
  const [dirty, setDirty] = useState(false);
  const [status, setStatus] = useState(null); // null | 'saving' | 'saved'
  const [error, setError] = useState(null);

  // Another save in the class refetches every card: never overwrite text
  // being typed here (same rule as the other remark boxes).
  useEffect(() => { if (!dirty) setText(saved); }, [saved, dirty]);

  async function save() {
    setStatus('saving');
    setError(null);
    try {
      await onSave(text);
      setDirty(false);
      setStatus('saved');
      setTimeout(() => setStatus(s => (s === 'saved' ? null : s)), 2500);
    } catch (err) {
      setStatus(null);
      setError(err?.message ?? 'Could not save — please try again.');
    }
  }

  if (!slot.canWrite || !onSave) {
    return (
      <div className="flex flex-col gap-1">
        <span className="text-[10px] font-semibold text-slate-500 uppercase tracking-wider">{slot.label}&apos;s Comment</span>
        <div className="rounded-md border border-slate-100 bg-slate-50/60 px-2.5 py-1.5 text-xs text-slate-700 whitespace-pre-line min-h-[2.5rem]">
          {saved || <span className="italic text-slate-400">Not written yet</span>}
        </div>
        {entry?.writtenByName && <span className="text-[10px] text-slate-400 self-end">— {entry.writtenByName}</span>}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-1">
      <RemarkBox label={`${slot.label}'s Comment`} value={text} onChange={v => { setText(v); setDirty(true); }} />
      <div className="flex items-center justify-end gap-2">
        {error && <p className="text-[11px] text-red-600">{error}</p>}
        {!error && entry?.writtenByName && !dirty && <span className="text-[10px] text-slate-400">— {entry.writtenByName}</span>}
        <button
          type="button"
          onClick={save}
          disabled={!dirty || status === 'saving'}
          className="flex items-center gap-1 rounded-md border border-indigo-200 px-2.5 py-1 text-[11px] font-semibold text-indigo-700 hover:bg-indigo-50 disabled:opacity-50"
        >
          {status === 'saving' ? <><Loader2 size={11} className="animate-spin" /> Saving…</>
            : status === 'saved' ? <><Check size={11} /> Saved</>
            : <><Save size={11} /> Save</>}
        </button>
      </div>
    </div>
  );
}

/** leadershipComments: the draft's { [slotId]: { text, writtenByName } }.
    onSave: async (slotId, text) => void — omit for read-only. */
export default function LeadershipComments({ leadershipComments, onSave }) {
  const slots = useCommentSlots();
  if (!slots.length) return null;
  return (
    <div className="space-y-2">
      <p className="text-[10px] font-semibold text-slate-500 uppercase tracking-wider">Leadership Comments</p>
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        {slots.map(slot => (
          <SlotBox
            key={slot.id}
            slot={slot}
            entry={leadershipComments?.[slot.id] ?? null}
            onSave={onSave ? (text) => onSave(slot.id, text) : null}
          />
        ))}
      </div>
    </div>
  );
}
