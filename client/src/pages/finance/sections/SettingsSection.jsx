/* ============================================================
   Finance → Settings: categories, words on extra invoices, and the switch.
   ============================================================ */
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Plus } from 'lucide-react';
import { finance as financeApi } from '@/api/client.js';
import useAuthStore from '@/store/auth.js';
import { isFinanceAdmin } from '@/config/financeSections.js';
import { SectionFrame } from '../components/SubTabs.jsx';
import { RowSkeleton, EmptyOrError } from '../components/FinancePrimitives.jsx';
import { Field, Problem, inputCls, primaryBtn, plainBtn, useSave } from '../components/FormParts.jsx';
import TurnOnCard from '../components/TurnOnCard.jsx';

function Form({ saved }) {
  const [cats, setCats] = useState(saved.categories);
  const [notes, setNotes] = useState(saved.invoiceNotes);
  const [pay, setPay] = useState(saved.paymentDetails);
  const { save, saving, problem } = useSave(b => financeApi.income.settings.save(b), { said: 'Settings saved' });
  const set = (n, patch) => setCats(p => p.map((c, i) => (i === n ? { ...c, ...patch } : c)));
  return (
    <form onSubmit={e => { e.preventDefault(); save({ categories: cats.map(({ id, name, active }) => ({ ...(id ? { id } : {}), name: name.trim(), active: active !== false })), invoiceNotes: notes, paymentDetails: pay, version: saved.version }); }} className="bg-white rounded-xl border border-slate-200 p-5 space-y-6 max-w-2xl">
      <fieldset className="space-y-2"><legend className="text-sm font-semibold text-slate-800 mb-2">Kinds of income</legend>
        {cats.map((c, n) => (
          <div key={c.id ?? `new-${n}`} className="flex items-center gap-3">
            <input aria-label={`Category ${n + 1}`} value={c.name} maxLength={150} onChange={e => set(n, { name: e.target.value })} className={`${inputCls} ${c.active === false ? 'opacity-60' : ''}`} />
            {c.id ? <label className="flex items-center gap-1.5 text-sm text-slate-600 whitespace-nowrap"><input type="checkbox" checked={c.active !== false} onChange={e => set(n, { active: e.target.checked })} />In use</label>
              : <button type="button" onClick={() => setCats(p => p.filter((_, i) => i !== n))} className="text-sm text-slate-600 underline underline-offset-2">Remove</button>}
          </div>
        ))}
        <button type="button" onClick={() => setCats(p => [...p, { name: '', active: true }])} className={plainBtn}><Plus size={14} />Add</button>
        <p className="text-xs text-slate-500">One no longer needed is switched off, so past income keeps its name.</p>
      </fieldset>
      <Field label="How to pay, printed on extra invoices"><textarea rows={3} maxLength={1000} value={pay} onChange={e => setPay(e.target.value)} className={inputCls} placeholder="Bank account or Paybill number" /></Field>
      <Field label="Usual note on extra invoices"><textarea rows={2} maxLength={1000} value={notes} onChange={e => setNotes(e.target.value)} className={inputCls} /></Field>
      <Problem>{problem}</Problem>
      <button type="submit" disabled={saving || cats.some(c => !c.name.trim())} className={primaryBtn}>Save settings</button>
    </form>
  );
}

export default function SettingsSection() {
  const user = useAuthStore(s => s.session?.user);
  const { data, isLoading, isError, error, refetch } = useQuery({ queryKey: ['finance', 'income-settings'], queryFn: () => financeApi.income.settings.get() });
  return (
    <SectionFrame title="Finance settings" about="For Income and Accounts. Fee settings are under Fees, Fee Structure.">
      {isFinanceAdmin(user) && <TurnOnCard on />}
      {isLoading ? <RowSkeleton count={4} /> : isError ? <EmptyOrError msg={error?.message} onRetry={refetch} /> : <Form key={data.data.version ?? 'first'} saved={data.data} />}
    </SectionFrame>
  );
}
