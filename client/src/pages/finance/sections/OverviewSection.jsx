/* ============================================================
   Finance → Overview: money in and out for a period, and what needs a look.
   ============================================================ */
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { AlertTriangle, CheckCircle2, ChevronRight } from 'lucide-react';
import { finance as financeApi } from '@/api/client.js';
import { EmptyOrError } from '../components/FinancePrimitives.jsx';
import { inputCls, localDay, methodLabel } from '../components/FormParts.jsx';

const iso = d => d.toLocaleDateString('en-CA');
export function periodRange(id, custom = {}, periods = []) {
  const set = periods.find(p => p.id === id);
  if (set) return { dateFrom: set.dateFrom, dateTo: set.dateTo };
  const now = new Date(), y = now.getFullYear(), m = now.getMonth();
  if (id === 'month') return { dateFrom: iso(new Date(y, m, 1)), dateTo: localDay() };
  if (id === 'last')  return { dateFrom: iso(new Date(y, m - 1, 1)), dateTo: iso(new Date(y, m, 0)) };
  if (id === 'year')  return { dateFrom: iso(new Date(y, 0, 1)), dateTo: localDay() };
  if (id === 'custom') return Object.fromEntries(Object.entries(custom).filter(([, v]) => v));
  return {};
}

/** periods: the school's terms and years, offered besides the months. */
export function PeriodPicker({ value, onChange, periods = [] }) {
  const set = patch => onChange({ ...value, ...patch });
  return (
    <div className="flex flex-wrap items-center gap-2">
      <select aria-label="Period" value={value.id} onChange={e => set({ id: e.target.value })} className={`${inputCls} !w-auto`}>
        <option value="month">This month</option><option value="last">Last month</option><option value="year">This year</option>{periods.map(p => <option key={p.id} value={p.id}>{p.label}</option>)}<option value="all">All time</option><option value="custom">Choose dates</option>
      </select>
      {value.id === 'custom' && ['dateFrom', 'dateTo'].map(k => <input key={k} type="date" aria-label={k === 'dateFrom' ? 'From' : 'To'} max={localDay()} value={value[k] ?? ''} onChange={e => set({ [k]: e.target.value })} className={`${inputCls} !w-auto`} />)}
    </div>
  );
}

export function IncomeTotals({ totals, fmtCurrency }) {
  const parts = [['School fees', totals.fees], ['Extra invoices', totals.invoices], ['Other income', totals.other]];
  return (
    <div className="bg-white rounded-xl border border-slate-200 p-5">
      <p className="text-xs font-medium text-slate-500">Money in</p>
      <p className="text-2xl font-semibold text-slate-900 tabular-nums mt-1">{fmtCurrency(totals.total)}</p>
      <dl className="mt-4 grid sm:grid-cols-3 gap-4">{parts.map(([l, v]) => <div key={l}><dt className="text-xs text-slate-500">{l}</dt><dd className="text-sm font-semibold text-slate-800 tabular-nums mt-0.5">{fmtCurrency(v)}</dd></div>)}</dl>
      {(totals.deposits !== 0 || totals.openingBalances !== 0) && (
        <p className="text-xs text-slate-500 mt-4 pt-3 border-t border-slate-100">
          Not counted above:{totals.deposits !== 0 && ` ${fmtCurrency(totals.deposits)} in refundable deposits, which the school holds but has not earned.`}{totals.openingBalances !== 0 && ` ${fmtCurrency(totals.openingBalances)} collected before the school used Msingi.`}
        </p>
      )}
    </div>
  );
}

export function ExpenseTotals({ totals, categories, fmtCurrency }) {
  const parts = [...totals.byCategory.map(c => [categories.find(x => x.id === c.categoryId)?.name ?? 'No category', c.amount]), ...(totals.payroll ? [['Salaries, net pay', totals.payroll]] : [])].sort((a, b) => b[1] - a[1]);
  return (
    <div className="bg-white rounded-xl border border-slate-200 p-5">
      <p className="text-xs font-medium text-slate-500">Money out</p>
      <p className="text-2xl font-semibold text-slate-900 tabular-nums mt-1">{fmtCurrency(totals.total)}</p>
      {parts.length > 0 && <dl className="mt-4 grid sm:grid-cols-3 gap-4">{parts.map(([l, v]) => <div key={l}><dt className="text-xs text-slate-500">{l}</dt><dd className="text-sm font-semibold text-slate-800 tabular-nums mt-0.5">{fmtCurrency(v)}</dd></div>)}</dl>}
    </div>
  );
}

const Owed = ({ title, amount, children, fmtCurrency }) => (
  <div className="bg-white rounded-xl border border-slate-200 p-5">
    <h2 className="text-sm font-semibold text-slate-800">{title}</h2>
    <p className="text-xl font-semibold text-slate-900 tabular-nums mt-2">{fmtCurrency(amount)}</p>
    <p className="text-xs text-slate-500 mt-1">{children}</p>
  </div>
);
const some = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export default function OverviewSection({ fmtCurrency, sees, waiting }) {
  const [period, setPeriod] = useState({ id: 'month' });
  const range = periodRange(period.id, { dateFrom: period.dateFrom, dateTo: period.dateTo });
  const income = useQuery({ queryKey: ['finance', 'income-overview', range], queryFn: () => financeApi.income.overview(range), placeholderData: p => p, enabled: sees.income });
  const spent  = useQuery({ queryKey: ['finance', 'expense-overview', range], queryFn: () => financeApi.expenses.overview(range), placeholderData: p => p, enabled: sees.expenses });
  const { data: kinds } = useQuery({ queryKey: ['finance', 'expense-settings'], queryFn: () => financeApi.expenses.settings.get(), enabled: sees.expenses });
  const { data: plans } = useQuery({ queryKey: ['finance', 'budgets', 'open'], queryFn: () => financeApi.budgets.list({ limit: 100 }), enabled: sees.budgets });
  const over = (plans?.data ?? []).filter(b => b.over > 0);
  const failed = [income, spent].find(q => q.isError);
  if (failed) return <EmptyOrError icon={<AlertTriangle size={24} className="text-red-400" />} msg={failed.error?.message} onRetry={failed.refetch} />;
  const d = income.data?.data, out = spent.data?.data;
  if ((sees.income && !d) || (sees.expenses && !out)) return <div className="h-40 bg-white rounded-xl border border-slate-200 animate-pulse" />;
  const loose = d?.accounts.notInAccount;
  const look = [
    waiting > 0 && { to: '/finance/expenses?tab=approvals', text: `${some(waiting, 'expense')} waiting for your approval` },
    out?.overdue.count > 0 && { to: '/finance/expenses?tab=bills', text: `${some(out.overdue.count, 'bill')} past the date to pay`, amount: out.overdue.amount },
    out?.toBuy > 0 && { to: '/finance/expenses?tab=requests', text: `${some(out.toBuy, 'approved request')} to buy` },
    ...over.map(b => ({ to: '/finance/budget', text: `${b.name}: ${some(b.over, 'category', 'categories')} over budget` })),
    d?.unmatched.count > 0 && { to: '/finance/fees?tab=payments', text: `${d.unmatched.count} M-Pesa payment${d.unmatched.count === 1 ? '' : 's'} not matched to an invoice`, amount: d.unmatched.amount },
    d?.extraOwed.overdue > 0 && { to: '/finance/income?tab=invoices&status=overdue', text: `${d.extraOwed.overdue} extra invoice${d.extraOwed.overdue === 1 ? '' : 's'} past the due date` },
    d?.drafts > 0 && { to: '/finance/income?tab=invoices&status=draft', text: `${d.drafts} extra invoice${d.drafts === 1 ? '' : 's'} still a draft` },
    sees.accounts && d?.accounts.count > 0 && loose.count > 0 && { to: '/finance/accounts', text: `Money not in an account (${Object.keys(loose.byMethod).map(methodLabel).join(', ')})`, amount: loose.amount },
    sees.accounts && d?.accounts.count === 0 && { to: '/finance/accounts', text: 'Add the school\'s bank, cash and M-Pesa accounts to see what is in each' },
  ].filter(Boolean);
  return (
    <div className="space-y-5">
      <PeriodPicker value={period} onChange={setPeriod} />
      <div className="grid lg:grid-cols-2 gap-5">
        {d && <IncomeTotals totals={d.totals} fmtCurrency={fmtCurrency} />}
        {out && <ExpenseTotals totals={out.totals} categories={kinds?.data?.categories ?? []} fmtCurrency={fmtCurrency} />}
      </div>
      {d && out && (
        <div className="bg-white rounded-xl border border-slate-200 px-5 py-4 flex flex-wrap items-baseline justify-between gap-2">
          <p className="text-sm font-medium text-slate-700">{d.totals.total >= out.totals.total ? 'Left over: money in less money out' : 'More went out than came in, by'}</p>
          <p className={`text-xl font-semibold tabular-nums ${d.totals.total >= out.totals.total ? 'text-emerald-700' : 'text-red-700'}`}>{fmtCurrency(Math.abs(d.totals.total - out.totals.total))}</p>
        </div>
      )}
      <div className="grid lg:grid-cols-2 gap-5">
        <div className="bg-white rounded-xl border border-slate-200 p-5">
          <h2 className="text-sm font-semibold text-slate-800">Needs a look</h2>
          {look.length ? (
            <ul className="mt-2 divide-y divide-slate-100">{look.map(l => (
              <li key={l.text}><Link to={l.to} className="flex items-center justify-between gap-3 py-2.5 text-sm text-slate-700 hover:text-slate-950"><span>{l.text}</span><span className="flex items-center gap-1 shrink-0 tabular-nums font-medium">{l.amount !== undefined && fmtCurrency(l.amount)}<ChevronRight size={14} className="text-slate-400" /></span></Link></li>
            ))}</ul>
          ) : <p className="flex items-center gap-2 text-sm text-slate-500 mt-3"><CheckCircle2 size={16} className="text-emerald-500" />Nothing waiting</p>}
        </div>
        <div className="grid sm:grid-cols-2 gap-5 content-start">
          {out && <Owed title="Bills to pay" amount={out.owed.amount} fmtCurrency={fmtCurrency}>{some(out.owed.count, 'bill')}, as of today.{out.pending.count > 0 && ` Another ${some(out.pending.count, 'expense')} (${fmtCurrency(out.pending.amount)}) waiting for approval.`}</Owed>}
          {d && <Owed title="Still owed on extra invoices" amount={d.extraOwed.amount} fmtCurrency={fmtCurrency}>{some(d.extraOwed.count, 'unpaid invoice')}, as of today. School fees owed are under Fees.</Owed>}
        </div>
      </div>
    </div>
  );
}
