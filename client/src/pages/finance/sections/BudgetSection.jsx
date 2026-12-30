/* ============================================================
   Finance → Budget: what the school plans to spend, and how far it has got.
   Over budget is a warning. It never stops an expense.
   ============================================================ */
import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { AlertTriangle, ListChecks, Plus, Target, Trash2 } from 'lucide-react';
import { finance as financeApi } from '@/api/client.js';
import useAuthStore from '@/store/auth.js';
import { hasFinanceRow } from '@/config/financeSections.js';
import { Pagination } from '@/components/ui/Pagination.jsx';
import { SectionFrame, useSubTab } from '../components/SubTabs.jsx';
import { RowSkeleton, EmptyOrError } from '../components/FinancePrimitives.jsx';
import ReportSheet, { ReportActions } from '../components/ReportSheet.jsx';
import { LIMIT } from '../constants.js';
import { Panel, Field, inputCls, primaryBtn, plainBtn, Sheet, Th, Td, RowBtn, badAmount, localDay, showDay, useSave } from '../components/FormParts.jsx';
import { Choice } from '../components/ReversePanel.jsx';
import { InUse } from './Lists.jsx';

const SALARIES = 'salaries', SALARIES_NAME = 'Salaries, net pay';
const KIND = { school: 'Whole school', activity: 'Activity, department or project' };
export const categoryName = (categories, id) => (id === SALARIES ? SALARIES_NAME : categories.find(c => c.id === id)?.name ?? 'No category');
const useCategories = () => useQuery({ queryKey: ['finance', 'expense-settings'], queryFn: () => financeApi.expenses.settings.get() }).data?.data?.categories ?? [];
const blank = () => ({ categoryId: '', amount: '', note: '' });

const lastDay = m => new Date(Date.UTC(Number(m.slice(0, 4)), Number(m.slice(5, 7)), 0)).toISOString().slice(0, 10);
const showMonth = m => new Date(`${m}-15T12:00:00`).toLocaleDateString('en-GB', { month: 'long', year: 'numeric' });

/** A month, one of the school's terms or years, or any dates. Whichever it is, the budget keeps only the two dates. */
function BudgetDates({ from, to, onChange }) {
  const { data } = useQuery({ queryKey: ['finance', 'budget-periods'], queryFn: () => financeApi.budgets.periods(), staleTime: 5 * 60_000 });
  const periods = data?.data ?? [];
  const same = periods.find(p => p.dateFrom === from && p.dateTo === to);
  const isMonth = from.endsWith('-01') && to === lastDay(from.slice(0, 7));
  const [mode, setMode] = useState(null); // chosen here, else read from the dates
  const now = mode ?? (same ? same.id : isMonth ? 'month' : from || to ? 'custom' : '');
  const month = m => m && onChange({ dateFrom: `${m}-01`, dateTo: lastDay(m) }, showMonth(m));
  const choose = id => {
    setMode(id);
    const p = periods.find(x => x.id === id);
    if (p) onChange({ dateFrom: p.dateFrom, dateTo: p.dateTo }, p.label);
    else if (id === 'month') month(isMonth ? from.slice(0, 7) : localDay().slice(0, 7));
  };
  return (
    <div className="space-y-3">
      <div className="grid sm:grid-cols-2 gap-4">
        <Field label="Period" hint={data && !periods.length ? 'To choose a term or an academic year, first add their dates under Settings.' : undefined}>
          <select value={now} onChange={e => choose(e.target.value)} className={inputCls}>
            <option value="" disabled>Choose a period</option><option value="month">One month</option>{periods.map(p => <option key={p.id} value={p.id}>{p.label}</option>)}<option value="custom">Choose dates</option>
          </select>
        </Field>
        {now === 'month' && <Field label="Month"><input type="month" required value={from.slice(0, 7)} onChange={e => month(e.target.value)} className={inputCls} /></Field>}
      </div>
      {now === 'custom' ? (
        <div className="grid grid-cols-2 gap-4">
          <Field label="From"><input type="date" required value={from} onChange={e => onChange({ dateFrom: e.target.value })} className={inputCls} /></Field>
          <Field label="To"><input type="date" required min={from} value={to} onChange={e => onChange({ dateTo: e.target.value })} className={inputCls} /></Field>
        </div>
      ) : from && to && <p className="text-xs text-slate-500">{showDay(from)} to {showDay(to)}</p>}
    </div>
  );
}

/** from: an earlier budget to start a new one with the same lines. */
function BudgetPanel({ budget, from, categories, fmtCurrency, onClose }) {
  const start = budget ?? from;
  const [kind, setKind] = useState(start?.kind ?? null);
  const [f, setF] = useState({ name: budget?.name ?? '', dateFrom: budget?.dateFrom ?? '', dateTo: budget?.dateTo ?? '' });
  const [active, setActive] = useState(budget?.active !== false);
  const [lines, setLines] = useState(() => (start?.lines ?? [blank()]).map(l => ({ ...l, amount: String(l.amount) })));
  const { save, saving, problem } = useSave(b => (budget ? financeApi.budgets.update(budget.id, { ...b, version: budget._v ?? null }) : financeApi.budgets.create({ ...b, kind })), { said: 'Budget saved', done: onClose });
  const set = (k, v) => setF(p => ({ ...p, [k]: v }));
  // A budget for the whole school is named after its period until a name is typed.
  const [named, setNamed] = useState(null);
  useEffect(() => { if (kind === 'school' && !budget && named) setF(p => (p.name === '' || p.name === named.before ? { ...p, name: named.now } : p)); }, [named, kind, budget]);
  const setDates = (dates, label) => { setF(p => ({ ...p, ...dates })); if (label) setNamed(n => ({ before: n?.now ?? '', now: label })); };
  const setLine = (n, patch) => setLines(p => p.map((l, i) => (i === n ? { ...l, ...patch } : l)));
  const total = Math.round(lines.reduce((s, l) => s + (Number(l.amount) || 0), 0) * 100) / 100;
  const cats = categories.filter(c => c.active !== false || lines.some(l => l.categoryId === c.id));
  return (
    <Panel wide title={budget ? 'Change budget' : 'New budget'} onClose={onClose} saving={saving} problem={problem} saveLabel="Save budget"
      saveDisabled={!kind || !f.name.trim() || !f.dateFrom || !f.dateTo || lines.some(l => !l.categoryId || badAmount(l.amount))}
      onSubmit={() => save({ ...f, name: f.name.trim(), active, lines: lines.map(l => ({ categoryId: l.categoryId, amount: Number(l.amount), note: l.note.trim() })) })}>
      {!budget && (
        <div className="space-y-2"><p className="text-xs font-medium text-slate-700">What is it for?</p>
          <div className="grid sm:grid-cols-2 gap-2">
            <Choice on={kind === 'school'} onPick={() => setKind('school')} title="The whole school">Every expense in its dates counts by itself, and so do salaries.</Choice>
            <Choice on={kind === 'activity'} onPick={() => { setKind('activity'); setLines(p => p.filter(l => l.categoryId !== SALARIES).concat(p.every(l => l.categoryId === SALARIES) ? [blank()] : [])); }} title="One activity, department or project">Only the expenses you put in it count. For example Sports Day, or a new classroom.</Choice>
          </div>
        </div>
      )}
      <Field label="Name"><input value={f.name} maxLength={150} onChange={e => set('name', e.target.value)} className={inputCls} placeholder={kind === 'activity' ? 'Sports Day' : 'Year 2027'} /></Field>
      <BudgetDates from={f.dateFrom} to={f.dateTo} onChange={setDates} />
      <fieldset className="space-y-3"><legend className="text-xs font-medium text-slate-700 mb-1.5">Planned spending</legend>
        {lines.map((l, n) => (
          <div key={n} className="grid grid-cols-[1fr_auto] sm:grid-cols-[12rem_1fr_8rem_auto] gap-2 items-center">
            <select aria-label={`Line ${n + 1} category`} value={l.categoryId} onChange={e => setLine(n, { categoryId: e.target.value })} className={`${inputCls} col-span-2 sm:col-span-1`}>
              <option value="">Category</option>
              {[...(kind === 'school' ? [{ id: SALARIES, name: SALARIES_NAME }] : []), ...cats].map(c => <option key={c.id} value={c.id} disabled={lines.some((x, i) => i !== n && x.categoryId === c.id)}>{c.name}</option>)}
            </select>
            <input aria-label={`Line ${n + 1} note`} placeholder="Note (optional)" maxLength={200} value={l.note} onChange={e => setLine(n, { note: e.target.value })} className={`${inputCls} col-span-2 sm:col-span-1`} />
            <input aria-label={`Line ${n + 1} amount`} placeholder="Amount" type="number" min="0.01" step="0.01" value={l.amount} onChange={e => setLine(n, { amount: e.target.value })} className={inputCls} />
            {lines.length > 1 ? <button type="button" aria-label={`Remove line ${n + 1}`} onClick={() => setLines(p => p.filter((_, i) => i !== n))} className="p-2 text-slate-400 hover:text-red-600"><Trash2 size={15} /></button> : <span className="w-8" />}
          </div>
        ))}
        <div className="flex items-center justify-between"><button type="button" onClick={() => setLines(p => [...p, blank()])} className={plainBtn}><Plus size={14} />Add a line</button><p className="text-sm text-slate-600">Total <b className="text-base text-slate-900 tabular-nums ml-2">{fmtCurrency(total)}</b></p></div>
      </fieldset>
      {kind === 'school' && <p className="text-xs text-slate-500">Salaries are net pay. PAYE, NSSF, SHIF and housing levy count when they are recorded as a bill, under the category that bill is given.</p>}
      {budget && <InUse on={active} onChange={setActive} />}
    </Panel>
  );
}

/** How much of the plan is used: paid, then approved and not paid yet. */
function Bar({ planned, spent, toPay }) {
  const used = spent + toPay, over = used > planned, whole = Math.max(planned, used, 0.01);
  const pct = Math.round(used / (planned || used || 1) * 100);
  return (
    <div role="img" aria-label={`${pct}% used`} className="flex items-center gap-2 min-w-[8rem]">
      <div className="h-1.5 flex-1 rounded-full bg-slate-100 overflow-hidden flex"><span className={over ? 'bg-red-500' : 'bg-emerald-600'} style={{ width: `${Math.max(0, spent) / whole * 100}%` }} /><span className={over ? 'bg-red-300' : 'bg-emerald-300'} style={{ width: `${toPay / whole * 100}%` }} /></div>
      <span className={`text-xs tabular-nums ${over ? 'text-red-700 font-semibold' : 'text-slate-500'}`}>{pct}%</span>
    </div>
  );
}
const Left = ({ n, fmtCurrency }) => (n < 0 ? <span className="text-red-700 font-semibold">{fmtCurrency(-n)} over</span> : <span className="font-semibold text-slate-900">{fmtCurrency(n)}</span>);

function Budgets({ may, categories, fmtCurrency, onLook }) {
  const [closed, setClosed] = useState(false);
  const [page, setPage] = useState(1);
  const [open, setOpen] = useState(null);
  const params = { page, limit: LIMIT, ...(closed ? { all: 1 } : {}) };
  const { data, isLoading, isError, error, refetch } = useQuery({ queryKey: ['finance', 'budgets', params], queryFn: () => financeApi.budgets.list(params), placeholderData: p => p });
  const rows = data?.data ?? [], p = data?.pagination ?? {};
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <label className="flex items-center gap-2 text-sm text-slate-600"><input type="checkbox" checked={closed} onChange={e => { setClosed(e.target.checked); setPage(1); }} />Show closed budgets</label>
        {may.create && <button type="button" onClick={() => setOpen({})} className={`${primaryBtn} ml-auto`}><Plus size={15} />New budget</button>}
      </div>
      <Sheet>
        {isLoading ? <RowSkeleton count={4} /> : isError ? <EmptyOrError msg={error?.message} onRetry={refetch} /> : !rows.length ? <EmptyOrError icon={<Target size={26} className="opacity-40" />} msg="No budgets yet. Make one for the whole school, or for an activity such as Sports Day." /> : (
          <table className="w-full"><thead className="bg-slate-50 border-b border-slate-100"><tr><Th>Budget</Th><Th right hide="hidden sm:table-cell">Planned</Th><Th hide="hidden md:table-cell">Used</Th><Th right>Left</Th><Th /></tr></thead>
            <tbody className="divide-y divide-slate-50">{rows.map(b => (
              <tr key={b.id} className={b.active === false ? 'opacity-60' : ''}>
                <Td><RowBtn onClick={() => onLook(b.id)}>{b.name}</RowBtn><span className="block text-xs text-slate-500">{KIND[b.kind]}, {showDay(b.dateFrom)} to {showDay(b.dateTo)}{b.active === false && ', closed'}</span>{b.over > 0 && <span className="flex items-center gap-1 text-xs text-red-700 mt-0.5"><AlertTriangle size={12} />{b.over} {b.over === 1 ? 'category' : 'categories'} over budget</span>}</Td>
                <Td right hide="hidden sm:table-cell">{fmtCurrency(b.totals.planned)}</Td><Td hide="hidden md:table-cell"><Bar {...b.totals} /></Td><Td right><Left n={b.totals.left} fmtCurrency={fmtCurrency} /></Td>
                <Td right><span className="inline-flex gap-3">{may.update && <RowBtn onClick={() => setOpen({ budget: b })}>Change</RowBtn>}{may.create && <RowBtn onClick={() => setOpen({ from: b })}>Copy</RowBtn>}</span></Td>
              </tr>
            ))}</tbody></table>
        )}
      </Sheet>
      <Pagination page={page} totalPages={p.pages ?? 1} total={p.total ?? 0} limit={LIMIT} onPage={setPage} />
      {open && <BudgetPanel {...open} categories={categories} fmtCurrency={fmtCurrency} onClose={() => setOpen(null)} />}
    </div>
  );
}

/** Planned against spent for one budget, on screen, printed or in Excel. */
export function BudgetReport({ fmtCurrency, chosen, onChoose }) {
  const categories = useCategories();
  const [own, setOwn] = useState('');
  const { data, isLoading, isError, error, refetch } = useQuery({ queryKey: ['finance', 'budgets', 'choose'], queryFn: () => financeApi.budgets.list({ all: 1, limit: 100 }) });
  const list = data?.data ?? [], id = chosen || own || list[0]?.id;
  const { data: one, error: oneError, refetch: again } = useQuery({ queryKey: ['finance', 'budget', id], queryFn: () => financeApi.budgets.get(id), enabled: !!id });
  const b = one?.data;
  if (isError || oneError) return <EmptyOrError msg={(error ?? oneError)?.message} onRetry={isError ? refetch : again} />;
  if (!isLoading && !id) return <EmptyOrError icon={<Target size={26} className="opacity-40" />} msg="No budgets yet" />;
  const planned = r => (r.planned === null ? 'Not planned' : r.planned);
  const doc = b && {
    title: `Budget: ${b.name}`, period: `${KIND[b.kind]}, ${showDay(b.dateFrom)} to ${showDay(b.dateTo)}`,
    tables: [{
      head: ['Category', 'Planned', 'Spent', 'Approved, to pay', 'Left', 'Waiting for approval'],
      rows: [...b.rows.map(r => [categoryName(categories, r.categoryId) + (r.note ? ` (${r.note})` : ''), planned(r), r.spent, r.toPay, r.left, r.waiting]), { bold: true, cells: ['Total', b.totals.planned, b.totals.spent, b.totals.toPay, b.totals.left, b.totals.waiting] }],
      note: `${b.kind === 'school' ? 'Counts every expense dated in this period, and salaries of its months.' : 'Counts only the expenses put in this budget.'} An expense counts on its bill date, so the figures can differ from Money out, which goes by the day of payment. Expenses waiting for approval are not taken off yet.${b.requested ? ` Requisitions not bought yet come to about ${fmtCurrency(b.requested)}, also not taken off.` : ''}`,
    }, ...(b.months.length > 1 ? [{ title: 'Month by month', head: ['Month', 'Spent', 'Approved, to pay'], rows: b.months.map(m => [showMonth(m.month), m.spent, m.toPay]) }] : [])],
  };
  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center gap-3">
        <select aria-label="Budget" value={id ?? ''} onChange={e => (onChoose ?? setOwn)(e.target.value)} className={`${inputCls} !w-auto max-w-full`}>{list.map(x => <option key={x.id} value={x.id}>{x.name}{x.active === false ? ' (closed)' : ''}</option>)}</select>
        <ReportActions doc={doc} fmtCurrency={fmtCurrency} />
      </div>
      {!doc ? <RowSkeleton count={5} /> : (
        <>
          <div className="bg-white rounded-xl border border-slate-200 p-5 grid sm:grid-cols-3 gap-4 items-center">
            <div><p className="text-xs text-slate-500">Planned</p><p className="text-xl font-semibold tabular-nums">{fmtCurrency(b.totals.planned)}</p></div>
            <div><p className="text-xs text-slate-500">Left</p><p className="text-xl tabular-nums"><Left n={b.totals.left} fmtCurrency={fmtCurrency} /></p></div>
            <Bar {...b.totals} />
          </div>
          {b.over > 0 && <p className="flex items-start gap-2 text-sm text-red-700 bg-red-50 border border-red-200 rounded-lg px-3 py-2.5"><AlertTriangle size={15} className="shrink-0 mt-0.5" />Over budget: {b.rows.filter(r => r.planned !== null && r.left < 0).map(r => `${categoryName(categories, r.categoryId)} by ${fmtCurrency(-r.left)}`).join(', ')}</p>}
          <ReportSheet doc={doc} fmtCurrency={fmtCurrency} />
        </>
      )}
    </div>
  );
}

/** What an expense would do to the budgets it falls in. Said, never enforced. */
export function BudgetWarnings({ list, categories, fmtCurrency }) {
  if (!list?.length) return null;
  return (
    <div role="status" className="flex items-start gap-2 text-sm text-amber-900 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2.5">
      <AlertTriangle size={15} className="shrink-0 mt-0.5" />
      <ul className="space-y-1">{list.map(w => <li key={`${w.budgetId}${w.categoryId}`}>{w.planned === null
        ? <>{categoryName(categories, w.categoryId)} is not planned in the budget {w.budgetName}.</>
        : <>{categoryName(categories, w.categoryId)} would be {fmtCurrency(w.over)} over in the budget {w.budgetName}: {fmtCurrency(w.after)} of {fmtCurrency(w.planned)}, with what is waiting for approval.</>}</li>)}</ul>
    </div>
  );
}

const TABS = [{ id: 'budgets', label: 'Budgets', Icon: Target }, { id: 'spent', label: 'Planned and spent', Icon: ListChecks }];

export default function BudgetSection({ fmtCurrency }) {
  const user = useAuthStore(s => s.session?.user);
  const may = Object.fromEntries(['create', 'update'].map(a => [a, hasFinanceRow(user, 'budgets', a)]));
  const categories = useCategories();
  const [tab, pick] = useSubTab(TABS);
  const [chosen, setChosen] = useState('');
  return (
    <SectionFrame title="Budget" about="What the school plans to spend, and how much is left. Going over gives a warning; it never stops an expense." tabs={TABS} tab={tab} onPick={pick}>
      {tab === 'budgets' ? <Budgets may={may} categories={categories} fmtCurrency={fmtCurrency} onLook={id => { setChosen(id); pick('spent'); }} /> : <BudgetReport fmtCurrency={fmtCurrency} chosen={chosen} onChoose={setChosen} />}
    </SectionFrame>
  );
}
