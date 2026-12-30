/* ============================================================
   Finance → Settings: kinds of income and expense, words on extra invoices,
   who approves expenses, and the switch. Each part is saved on its own.
   ============================================================ */
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ArrowUp, Plus } from 'lucide-react';
import { finance as financeApi } from '@/api/client.js';
import useAuthStore from '@/store/auth.js';
import { hasFinanceRow, isFinanceAdmin } from '@/config/financeSections.js';
import { SectionFrame } from '../components/SubTabs.jsx';
import { RowSkeleton, EmptyOrError } from '../components/FinancePrimitives.jsx';
import { Field, Problem, inputCls, primaryBtn, plainBtn, useSave } from '../components/FormParts.jsx';
import TurnOnCard from '../components/TurnOnCard.jsx';

const cardCls = 'bg-white rounded-xl border border-slate-200 p-5 space-y-6 max-w-2xl';
const catBody = cats => cats.map(({ id, name, active }) => ({ ...(id ? { id } : {}), name: name.trim(), active: active !== false }));

function Categories({ title, note, cats, setCats }) {
  const set = (n, patch) => setCats(p => p.map((c, i) => (i === n ? { ...c, ...patch } : c)));
  return (
    <fieldset className="space-y-2"><legend className="text-sm font-semibold text-slate-800 mb-2">{title}</legend>
      {cats.map((c, n) => (
        <div key={c.id ?? `new-${n}`} className="flex items-center gap-3">
          <input aria-label={`${title} ${n + 1}`} value={c.name} maxLength={150} onChange={e => set(n, { name: e.target.value })} className={`${inputCls} ${c.active === false ? 'opacity-60' : ''}`} />
          {c.id ? <label className="flex items-center gap-1.5 text-sm text-slate-600 whitespace-nowrap"><input type="checkbox" checked={c.active !== false} onChange={e => set(n, { active: e.target.checked })} />In use</label>
            : <button type="button" onClick={() => setCats(p => p.filter((_, i) => i !== n))} className="text-sm text-slate-600 underline underline-offset-2">Remove</button>}
        </div>
      ))}
      <button type="button" onClick={() => setCats(p => [...p, { name: '', active: true }])} className={plainBtn}><Plus size={14} />Add</button>
      <p className="text-xs text-slate-500">{note}</p>
    </fieldset>
  );
}

function ExpenseKinds({ saved }) {
  const [cats, setCats] = useState(saved.categories);
  const { save, saving, problem } = useSave(b => financeApi.expenses.settings.save(b), { said: 'Kinds of expense saved' });
  return (
    <form onSubmit={e => { e.preventDefault(); save({ categories: catBody(cats), version: saved.version }); }} className={cardCls}>
      <Categories title="Kinds of expense" note="One no longer needed is switched off, so past expenses keep its name. Budget uses this same list." cats={cats} setCats={setCats} />
      <Problem>{problem}</Problem>
      <button type="submit" disabled={saving || cats.some(c => !c.name.trim())} className={primaryBtn}>Save kinds of expense</button>
    </form>
  );
}

/* Inventory keeps its own, finer list. This says which kind of expense each one is bought under. */
function StockKinds({ saved }) {
  const { data } = useQuery({ queryKey: ['finance', 'expense-settings'], queryFn: () => financeApi.expenses.settings.get() });
  const cats = data?.data?.categories ?? [];
  const [links, setLinks] = useState(saved.links);
  const { save, saving, problem } = useSave(b => financeApi.expenses.stockCategories.save(b), { said: 'Inventory categories saved' });
  const has = name => cats.some(c => c.name.toLowerCase() === name.toLowerCase());
  const pick = (n, v) => setLinks(p => p.map((l, i) => (i === n ? { ...l, asNew: v === 'new', categoryId: v === 'new' ? null : v || null } : l)));
  return (
    <form onSubmit={e => { e.preventDefault(); save({ version: saved.version, links: links.map(({ stockCategoryId, categoryId, asNew }) => ({ stockCategoryId, categoryId, asNew: !!asNew })) }); }} className={cardCls}>
      <fieldset className="space-y-2"><legend className="text-sm font-semibold text-slate-800 mb-1">Inventory categories</legend>
        <p className="text-sm text-slate-600 pb-1">Say which kind of expense each one is bought under. A requisition then arrives in Expenses with its category filled in, and counts in the right line of the budget.</p>
        {!links.length && <p className="text-sm text-slate-500">Inventory has no categories yet. They are added in Inventory, under Categories.</p>}
        {links.map((l, n) => (
          <div key={l.stockCategoryId} className="grid sm:grid-cols-2 gap-x-3 gap-y-1 items-center"><span className="text-sm text-slate-800">{l.name}</span>
            <select aria-label={`${l.name} is bought under`} value={l.asNew ? 'new' : l.categoryId ?? ''} onChange={e => pick(n, e.target.value)} className={inputCls}>
              <option value="">Choose each time</option>{!has(l.name) && <option value="new">Add “{l.name}” as a kind of expense</option>}
              {cats.filter(c => c.active !== false || c.id === l.categoryId).map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
          </div>
        ))}
      </fieldset>
      <Problem>{problem}</Problem>
      {links.length > 0 && <button type="submit" disabled={saving} className={primaryBtn}>Save Inventory categories</button>}
    </form>
  );
}

function ApprovalRules({ saved }) {
  const [steps, setSteps] = useState(() => saved.steps.map(s => ({ who: `${s.assigneeType}:${s.assigneeValue}`, label: s.label, minAmount: s.minAmount ? String(s.minAmount) : '' })));
  const { save, saving, problem } = useSave(b => financeApi.expenses.rules.save(b), { said: 'Approval saved' });
  const { roles, users } = saved.options;
  const known = new Set([...roles.map(r => `role:${r.key}`), ...users.map(u => `user:${u.id}`)]);
  const set = (n, patch) => setSteps(p => p.map((s, i) => (i === n ? { ...s, ...patch } : s)));
  const up = n => setSteps(p => p.map((s, i) => (i === n - 1 ? p[n] : i === n ? p[n - 1] : s)));
  const submit = () => save({ version: saved.version, steps: steps.map(s => { const [assigneeType, ...rest] = s.who.split(':'); return { assigneeType, assigneeValue: rest.join(':'), minAmount: Number(s.minAmount) || 0 }; }) });
  return (
    <form onSubmit={e => { e.preventDefault(); submit(); }} className={cardCls}>
      <fieldset className="space-y-3"><legend className="text-sm font-semibold text-slate-800 mb-1">Who approves expenses</legend>
        <p className="text-sm text-slate-600">Each step in turn. An expense cannot be paid until every step that applies has approved it. {!steps.length && 'With no steps, expenses need no approval.'}</p>
        {steps.map((s, n) => (
          <div key={n} className="grid grid-cols-[1fr_auto] sm:grid-cols-[1.5rem_1fr_10rem_auto] gap-2 items-center">
            <span className="hidden sm:block text-sm text-slate-500">{n + 1}.</span>
            <select aria-label={`Step ${n + 1}: who`} required value={s.who} onChange={e => set(n, { who: e.target.value })} className={`${inputCls} col-span-2 sm:col-span-1`}>
              <option value="">Choose who</option>{s.who && !known.has(s.who) && <option value={s.who}>{s.label} (cannot approve now)</option>}
              <optgroup label="Anyone with this role">{roles.map(r => <option key={r.key} value={`role:${r.key}`} disabled={!r.people}>{r.label} ({r.people})</option>)}</optgroup>
              <optgroup label="One person">{users.map(u => <option key={u.id} value={`user:${u.id}`}>{u.name}, {u.role}</option>)}</optgroup>
            </select>
            <input aria-label={`Step ${n + 1}: from amount`} type="number" min="0" step="0.01" placeholder="Any amount" value={s.minAmount} onChange={e => set(n, { minAmount: e.target.value })} className={inputCls} />
            <span className="flex items-center gap-2">{n > 0 && <button type="button" aria-label={`Move step ${n + 1} up`} onClick={() => up(n)} className="p-1.5 text-slate-500 hover:text-slate-900"><ArrowUp size={15} /></button>}<button type="button" onClick={() => setSteps(p => p.filter((_, i) => i !== n))} className="text-sm text-slate-600 underline underline-offset-2">Remove</button></span>
          </div>
        ))}
        {steps.length < 5 && <button type="button" onClick={() => setSteps(p => [...p, { who: '', minAmount: '' }])} className={plainBtn}><Plus size={14} />Add a step</button>}
        <ul className="text-xs text-slate-500 space-y-1 list-disc pl-4">
          <li>The amount is where a step starts. For example: Finance for any amount, then Principal from 10,000.</li>
          <li>Nobody approves an expense they recorded, or approves twice. If that leaves nobody, another Admin approves it.</li>
          <li>Only people who can open Finance are listed. Expenses already waiting keep the steps they had.</li>
        </ul>
      </fieldset>
      <Problem>{problem}</Problem>
      <button type="submit" disabled={saving || steps.some(s => !s.who)} className={primaryBtn}>Save approval</button>
    </form>
  );
}

/* Drawn again only when its own saved content changes, so saving one part keeps
   what is typed in another. The three share one version number on the server. */
function Part({ name, load, View }) {
  const { data, isLoading, isError, error, refetch } = useQuery({ queryKey: ['finance', name], queryFn: load });
  if (isLoading) return <RowSkeleton count={4} />;
  if (isError) return <EmptyOrError msg={error?.message} onRetry={refetch} />;
  const { version: _version, options: _options, ...content } = data.data;
  return <View key={JSON.stringify(content)} saved={data.data} />;
}

function IncomeForm({ saved }) {
  const [cats, setCats] = useState(saved.categories);
  const [notes, setNotes] = useState(saved.invoiceNotes);
  const [pay, setPay] = useState(saved.paymentDetails);
  const { save, saving, problem } = useSave(b => financeApi.income.settings.save(b), { said: 'Settings saved' });
  return (
    <form onSubmit={e => { e.preventDefault(); save({ categories: catBody(cats), invoiceNotes: notes, paymentDetails: pay, version: saved.version }); }} className={cardCls}>
      <Categories title="Kinds of income" note="One no longer needed is switched off, so past income keeps its name." cats={cats} setCats={setCats} />
      <Field label="How to pay, printed on extra invoices"><textarea rows={3} maxLength={1000} value={pay} onChange={e => setPay(e.target.value)} className={inputCls} placeholder="Bank account or Paybill number" /></Field>
      <Field label="Usual note on extra invoices"><textarea rows={2} maxLength={1000} value={notes} onChange={e => setNotes(e.target.value)} className={inputCls} /></Field>
      <Problem>{problem}</Problem>
      <button type="submit" disabled={saving || cats.some(c => !c.name.trim())} className={primaryBtn}>Save income settings</button>
    </form>
  );
}

export default function SettingsSection() {
  const user = useAuthStore(s => s.session?.user);
  const admin = isFinanceAdmin(user);
  return (
    <SectionFrame title="Finance settings" about="For Income, Expenses and Accounts. Fee settings are under Fees, Fee Structure.">
      {admin && <TurnOnCard on />}
      <div className="space-y-5">
        {admin && <Part name="approval-rules" load={() => financeApi.expenses.rules.get()} View={ApprovalRules} />}
        {hasFinanceRow(user, 'expenses', 'update') && <Part name="expense-settings" load={() => financeApi.expenses.settings.get()} View={ExpenseKinds} />}
        {hasFinanceRow(user, 'expenses', 'update') && <Part name="stock-categories" load={() => financeApi.expenses.stockCategories.get()} View={StockKinds} />}
        {hasFinanceRow(user, 'income', 'update') && <Part name="income-settings" load={() => financeApi.income.settings.get()} View={IncomeForm} />}
      </div>
    </SectionFrame>
  );
}
