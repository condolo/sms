/* Shown when someone else changed the same field while this form was open.
   rows: [{ id, label, theirs, mine, onTheirs, onMine }] */
const text = v => (v === true ? 'Yes' : v === false ? 'No' : v === undefined || v === null || v === '' ? 'Empty' : String(v));

export default function EditClash({ rows, what = 'this student' }) {
  if (!rows.length) return null;
  return (
    <div role="alert" className="rounded-xl border border-amber-300 bg-amber-50 p-4 space-y-3">
      <div>
        <p className="text-sm font-semibold text-amber-900">Someone else changed {what} while you were editing</p>
        <p className="text-xs text-amber-800 mt-0.5">Nothing has been overwritten and your changes are still here. Choose which to keep, then save again.</p>
      </div>
      {rows.map(r => (
        <div key={r.id} className="rounded-lg border border-amber-200 bg-white p-3">
          <p className="text-xs font-semibold text-slate-700 mb-2">{r.label}</p>
          <div className="grid gap-2 sm:grid-cols-2">
            {[['Saved by the other person', r.theirs, r.onTheirs, 'Use theirs'], ['In your form', r.mine, r.onMine, 'Keep mine']].map(([head, value, pick, label]) => (
              <div key={label} className="flex items-start justify-between gap-2 text-xs">
                <span className="min-w-0"><span className="block text-slate-400">{head}</span><span className="text-slate-800 break-words whitespace-pre-line">{text(value)}</span></span>
                <button type="button" onClick={pick} className="shrink-0 rounded-md border border-slate-200 px-2 py-1 font-medium text-slate-700 hover:border-slate-400">{label}</button>
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}
