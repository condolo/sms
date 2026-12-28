/* ============================================================
   Regular / part-time fields and badges, shared by Add Student,
   Student Profile and Admissions so all three ask the same thing.
   Only rendered for schools that switched it on (useLearnerTypes).
   ============================================================ */
import { Plus, X } from 'lucide-react';
import { TYPE_LABEL, MODE_LABEL, BASIS_LABEL, WEEK, dayLabel, isPartTime, scheduleProblem } from '@/utils/learnerType.js';

const input = 'text-sm px-3 py-2 rounded-lg border border-slate-200 bg-white focus:outline-none focus:ring-2 focus:ring-slate-900/10 focus:border-slate-400 text-slate-800';

/** Small labels beside a learner's name. Regular learners at the centre get none. */
export function LearnerBadges({ learner, className = '' }) {
  const mode = learner?.learningMode;
  if (!isPartTime(learner) && (!mode || mode === 'centre')) return null;
  return (
    <span className={`inline-flex items-center gap-1 shrink-0 ${className}`}>
      {isPartTime(learner) && <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded-full bg-indigo-50 text-indigo-700 border border-indigo-100">Part-time</span>}
      {mode && mode !== 'centre' && <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded-full bg-sky-50 text-sky-700 border border-sky-100">{MODE_LABEL[mode] ?? mode}</span>}
    </span>
  );
}

function Choice({ label, options, value, onChange, error }) {
  return (
    <div className="space-y-1.5" role="group" aria-label={label}>
      <p className="text-xs font-medium text-slate-700">{label}</p>
      <div className="flex flex-wrap gap-1.5">
        {Object.entries(options).map(([id, text]) => (
          <button key={id} type="button" aria-pressed={value === id} onClick={() => onChange(id)}
            className={`rounded-full px-3 py-1.5 text-xs font-semibold border transition-colors ${value === id ? 'border-indigo-500 bg-indigo-50 text-indigo-700' : 'border-slate-200 text-slate-600 hover:bg-slate-50'}`}>
            {text}
          </button>
        ))}
      </div>
      {error && <p className="text-[11px] text-red-500">{error}</p>}
    </div>
  );
}

/** value: { learnerType, learningMode, partTimeSchedule }; rate: from useLearnerRate(). */
export default function LearnerFields({ value, onChange, rate, errors = {} }) {
  const schedule = value.partTimeSchedule ?? [];
  const setRow   = (i, patch) => onChange('partTimeSchedule', schedule.map((r, n) => (n === i ? { ...r, ...patch } : r)));
  // A new row repeats the last one's times on the next day: the usual pattern, still editable.
  const addRow   = () => {
    const last = schedule[schedule.length - 1];
    onChange('partTimeSchedule', [...schedule, last?.day
      ? { ...last, day: WEEK[(WEEK.indexOf(last.day) + 1) % 7] }
      : { day: 'monday', startTime: '', endTime: '' }]);
  };
  const live = schedule.length && schedule.every(r => r.startTime && r.endTime) ? scheduleProblem(schedule) : null;

  return (
    <div className="space-y-4">
      <Choice label="Attends as" options={TYPE_LABEL} value={value.learnerType} onChange={v => onChange('learnerType', v)} error={errors.learnerType} />
      <Choice label="Learns" options={MODE_LABEL} value={value.learningMode} onChange={v => onChange('learningMode', v)} error={errors.learningMode} />

      {isPartTime(value) && (
        <>
          <div className="space-y-2">
            <p className="text-xs font-medium text-slate-700">Days and hours</p>
            {schedule.map((r, i) => (
              <div key={i} className="flex items-center gap-2">
                <select aria-label="Day" value={r.day} onChange={e => setRow(i, { day: e.target.value })} className={`${input} flex-1 min-w-0`}>
                  {WEEK.map(d => <option key={d} value={d}>{dayLabel(d)}</option>)}
                </select>
                <input aria-label="From" type="time" value={r.startTime} onChange={e => setRow(i, { startTime: e.target.value })} className={input} />
                <span className="text-xs text-slate-400">to</span>
                <input aria-label="To" type="time" value={r.endTime} onChange={e => setRow(i, { endTime: e.target.value })} className={input} />
                <button type="button" aria-label="Remove this time" onClick={() => onChange('partTimeSchedule', schedule.filter((_, n) => n !== i))}
                  className="p-1 text-slate-400 hover:text-red-500"><X size={14} /></button>
              </div>
            ))}
            <button type="button" onClick={addRow} className="flex items-center gap-1 text-xs font-medium text-indigo-600 hover:text-indigo-800">
              <Plus size={12} /> Add a day or time
            </button>
            {(errors.partTimeSchedule || live) && <p className="text-[11px] text-red-500">{errors.partTimeSchedule || live}</p>}
            {!schedule.length && <p className="text-[11px] text-slate-500">Without days, the register can't tell when this learner is due.</p>}
          </div>

          {rate?.canSet ? (
            <div className="space-y-1.5">
              <p className="text-xs font-medium text-slate-700">What they pay</p>
              {rate.failed ? <p className="text-[11px] text-red-500">The current rate could not be loaded, so it can't be changed here now.</p> : (
                <div className="flex items-center gap-2">
                  <input aria-label="Amount" type="number" min="0" step="any" placeholder="Amount" value={rate.value.amount} disabled={!rate.ready}
                    onChange={e => rate.set({ amount: e.target.value })} className={`${input} w-36`} />
                  <select aria-label="Charged per" value={rate.value.basis} disabled={!rate.ready} onChange={e => rate.set({ basis: e.target.value })} className={input}>
                    <option value="">Charged per…</option>
                    {Object.entries(BASIS_LABEL).map(([id, text]) => <option key={id} value={id}>{text}</option>)}
                  </select>
                </div>
              )}
              {rate.problem && <p className="text-[11px] text-red-500">{rate.problem}</p>}
              <p className="text-[11px] text-slate-500">Only people with Finance access can see this.</p>
            </div>
          ) : (
            <p className="text-[11px] text-slate-500">What they pay is set by someone with Finance access.</p>
          )}
        </>
      )}
    </div>
  );
}

/** Problems to show before saving; {} when fine. `required` for new learners. */
export function learnerErrors(value, rate, { required = false } = {}) {
  const e = {};
  if (required && !value.learnerType)  e.learnerType  = 'Choose Regular or Part-time';
  if (required && !value.learningMode) e.learningMode = 'Choose where they learn';
  if (isPartTime(value)) {
    const p = scheduleProblem(value.partTimeSchedule);
    if (p) e.partTimeSchedule = p;
    if (rate?.problem) e.rate = rate.problem;
  }
  return e;
}
