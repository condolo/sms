/* Shared by My Growth, My Team and People & Growth (v5.358.0). */
import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { useToast } from '@/hooks/useToast.jsx';
import { Field, Panel, inputCls, localDay, showDay } from '@/pages/finance/components/FormParts.jsx';

export const RECOGNITION = { achievement: 'Achievement', strength: 'Strength', good_practice: 'Good practice', contribution: 'Contribution', thanks: 'Thank you' };
export const GOALS = { skill: 'A skill', qualification: 'A qualification', role: 'A wider role', strength: 'A strength to share' };
export const SUPPORT = { training: 'Training', time: 'Time', equipment: 'Equipment', coaching: 'Coaching', mentor: 'A mentor' };
export const EXPECTED = { counted: 'Can be counted', described: 'Described in words', growth: 'Learning and growth' };
export const options = map => Object.entries(map);
export const words = v => String(v).replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());

export const Card = ({ title, hint, action, children }) => (
  <section className="rounded-xl border border-slate-200 bg-white">
    <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 border-b border-slate-100">
      <div><h3 className="text-sm font-semibold text-slate-900">{title}</h3>{hint && <p className="text-xs text-slate-500 mt-0.5">{hint}</p>}</div>
      {action}
    </div>
    <div className="px-4 py-3">{children}</div>
  </section>
);
export const Empty = ({ children }) => <p className="text-sm text-slate-500 py-2">{children}</p>;
export const Tag = ({ children, tone = 'slate' }) => <span className={`inline-block rounded-full px-2 py-0.5 text-xs font-medium ${{ slate: 'bg-slate-100 text-slate-700', green: 'bg-emerald-100 text-emerald-800', amber: 'bg-amber-100 text-amber-800', violet: 'bg-violet-100 text-violet-800' }[tone]}`}>{children}</span>;
export const Link = ({ children, ...p }) => <button type="button" {...p} className="text-sm font-medium text-violet-700 hover:underline disabled:opacity-50">{children}</button>;
export const AddBtn = ({ children, ...p }) => <button type="button" {...p} className="rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-sm font-medium text-slate-700 hover:bg-slate-50">{children}</button>;

/** One short form in a side panel. fields: [{ k, label, type, options, required, hint, max, maxDay, minDay }] */
export function FormPanel({ title, fields, initial = {}, save, said, saveLabel, onClose, onSaved, intro }) {
  const { toast } = useToast();
  const [f, setF] = useState(() => Object.fromEntries(fields.map(x => [x.k, initial[x.k] ?? (x.type === 'select' && x.required ? x.options[0]?.[0] : '') ?? ''])));
  const m = useMutation({ mutationFn: () => save(f), onSuccess: r => { toast.success(said ?? 'Saved'); onSaved?.(r); onClose(); } });
  const set = (k, v) => setF(p => ({ ...p, [k]: v }));
  return (
    <Panel title={title} onClose={onClose} onSubmit={() => m.mutate()} saving={m.isPending} saveLabel={saveLabel} problem={m.isError ? m.error?.message ?? 'That could not be saved. Please try again.' : null}>
      {intro && <p className="text-sm text-slate-600">{intro}</p>}
      {fields.map(x => (
        <Field key={x.k} label={x.required ? x.label : `${x.label} (optional)`} hint={x.hint}>
          {x.type === 'select' ? (
            <select required={x.required} value={f[x.k]} onChange={e => { set(x.k, e.target.value); x.onPick?.(e.target.value, set); }} className={inputCls}>
              {!x.required && <option value="">{x.none ?? 'None'}</option>}
              {x.options.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
            </select>
          ) : x.type === 'area' ? <textarea rows={x.rows ?? 3} required={x.required} maxLength={x.max ?? 500} value={f[x.k]} onChange={e => set(x.k, e.target.value)} className={inputCls} />
            : <input type={x.type ?? 'text'} required={x.required} maxLength={x.type === 'date' ? undefined : x.max ?? 200} min={x.minDay} max={x.maxDay} value={f[x.k]} onChange={e => set(x.k, e.target.value)} className={inputCls} />}
        </Field>
      ))}
    </Panel>
  );
}

export const recognitionForm = (save, { own, people } = {}) => ({
  title: own ? 'Add an achievement' : 'Recognise good work', said: 'Added', save,
  initial: { date: localDay() },
  fields: [
    ...(people ? [{ k: 'person', label: 'Who', type: 'select', required: true, options: people.map(p => [p.id, p.name]) }] : []),
    { k: 'kind', label: 'What it is', type: 'select', required: true, options: options(RECOGNITION).filter(([k]) => !own || k !== 'thanks') },
    { k: 'text', label: 'What happened', type: 'area', required: true, hint: 'One or two lines are enough.' },
    { k: 'date', label: 'When', type: 'date', required: true, maxDay: localDay() },
  ],
});
export const Progress = ({ list }) => list.length > 0 && (
  <ul className="mt-2 space-y-1 border-l-2 border-slate-100 pl-3">{list.map((p, i) => <li key={i} className="text-xs text-slate-600"><span className="text-slate-500">{showDay(p.at)}, {p.byName}:</span> {p.text}</li>)}</ul>
);
