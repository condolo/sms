/* ============================================================
   Finance → Reports: read only, to look at, print or open in Excel.
   ============================================================ */
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ArrowDownToLine, ArrowUpFromLine, CheckCircle2, Scale, Target, Truck } from 'lucide-react';
import { finance as financeApi } from '@/api/client.js';
import useAuthStore from '@/store/auth.js';
import { hasFinanceRow } from '@/config/financeSections.js';
import { SectionFrame, useSubTab } from '../components/SubTabs.jsx';
import { RowSkeleton, EmptyOrError } from '../components/FinancePrimitives.jsx';
import ReportSheet, { ReportActions } from '../components/ReportSheet.jsx';
import { localDay, showDay } from '../components/FormParts.jsx';
import { PeriodPicker, periodRange } from './OverviewSection.jsx';
import { BudgetReport } from './BudgetSection.jsx';

const showMonth = p => new Date(`${p}-15T12:00:00`).toLocaleDateString('en-GB', { month: 'long', year: 'numeric' });
const spell = r => (r.dateFrom || r.dateTo ? `${r.dateFrom ? showDay(r.dateFrom) : 'The start'} to ${showDay(r.dateTo ?? localDay())}` : 'All time');
const total = (...cells) => ({ bold: true, cells });

/* `make` turns what the server sent into the tables of ReportSheet. */
function Report({ name, load, make, dated, empty, fmtCurrency }) {
  const [period, setPeriod] = useState({ id: 'month' });
  const { data: terms } = useQuery({ queryKey: ['finance', 'report-periods'], queryFn: () => financeApi.reports.periods(), staleTime: 5 * 60_000, enabled: !!dated });
  const periods = terms?.data ?? [];
  const range = dated ? periodRange(period.id, period, periods) : { today: localDay() };
  const { data, isLoading, isError, error, refetch } = useQuery({ queryKey: ['finance', 'report', name, range], queryFn: () => load(range), placeholderData: p => p });
  const doc = data?.data && { period: dated ? spell(range) : `On ${showDay(localDay())}`, ...make(data.data) };
  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center gap-3">
        {dated ? <PeriodPicker value={period} onChange={setPeriod} periods={periods} /> : <p className="text-sm text-slate-600">As of today</p>}
        <ReportActions doc={doc} fmtCurrency={fmtCurrency} />
      </div>
      {isError ? <EmptyOrError msg={error?.message} onRetry={refetch} /> : isLoading || !doc ? <RowSkeleton count={6} /> : !doc.tables.some(t => t.rows.length) ? <EmptyOrError icon={<CheckCircle2 size={26} className="opacity-40" />} msg={empty} /> : <ReportSheet doc={doc} fmtCurrency={fmtCurrency} />}
    </div>
  );
}

const moneyTables = d => {
  const { income: i, expenses: e } = d;
  const held = [i.deposits !== 0 && 'Refundable deposits are not counted, because the school holds them and has not earned them.', i.openingBalances !== 0 && 'Money collected before the school used Msingi is not counted.'].filter(Boolean).join(' ');
  return {
    title: 'Income and expenses',
    tables: [
      { title: 'Money in', head: ['', 'Amount'], note: held || undefined, rows: [['School fees', i.fees], ['Extra invoices', i.invoices], ...i.otherByCategory.map(c => [d.names.income[c.categoryId] ?? 'Other income', c.amount]), total('Total money in', i.total)] },
      { title: 'Money out', head: ['', 'Amount'], rows: [...(e.payroll ? [['Salaries, net pay', e.payroll]] : []), ...e.byCategory.map(c => [d.names.expenses[c.categoryId] ?? 'No category', c.amount]), total('Total money out', e.total)] },
      { title: d.left >= 0 ? 'Left over' : 'More went out than came in', head: ['', 'Amount'], rows: [total('Money in less money out', d.left)] },
      ...(d.months?.length > 1 ? [{ title: 'Month by month', head: ['Month', 'Money in', 'Money out', 'Left over'], rows: [...d.months.map(m => [showMonth(m.month), m.in, m.out, m.left]), total('Total', i.total, e.total, d.left)] }] : []),
    ],
  };
};

const LATE = [['notDue', 'Not late'], ['d30', '1 to 30 days late'], ['d60', '31 to 60'], ['d90', '61 to 90'], ['older', 'Over 90']];
const ages = r => LATE.map(([k]) => r[k] || '');
const aged = (title, first, rows, totals, name) => ({ title, head: [first, ...LATE.map(([, l]) => l), 'Total'], rows: rows.length ? [...rows.map(r => [name(r), ...ages(r), r.total]), ...(totals ? [total('Total', ...ages(totals), totals.total)] : [])] : [] });
const addUp = rows => rows.reduce((t, r) => { for (const k of [...LATE.map(([x]) => x), 'total']) t[k] = Math.round(((t[k] || 0) + (r[k] || 0)) * 100) / 100; return t; }, {});

const owedUsTables = d => {
  const fees = d.rows.filter(r => r.kind === 'fees'), extra = d.rows.filter(r => r.kind === 'extra');
  const who = r => [r.name, r.className, r.admissionNumber, r.studentStatus && r.studentStatus !== 'active' && r.studentStatus].filter(Boolean).join(', ');
  return { title: 'Who owes the school', tables: [aged('School fees', 'Learner', fees, addUp(fees), who), aged('Extra invoices', 'Customer', extra, addUp(extra), r => r.name), { title: 'Together', head: ['', 'Amount'], rows: d.rows.length ? [total('Owed to the school', d.totals.total)] : [] }].filter(t => t.rows.length) };
};

const weOweTables = d => {
  const more = [
    ...(d.salaries.amount ? [[`Salaries confirmed in HR and not paid yet (${d.salaries.staff})`, d.salaries.amount]] : []),
    ...d.deductions.map(x => [`Payroll deductions with no bill recorded, ${showMonth(x.payPeriod)}`, x.amount]),
    ...(d.deposits ? [['Refundable deposits the school holds', d.deposits]] : []),
  ];
  return { title: 'Who the school owes', tables: [aged('Bills', 'Paid to', d.rows, d.totals, r => r.name), { title: 'Besides bills', head: ['', 'Amount'], rows: more }, { title: 'Together', head: ['', 'Amount'], rows: d.total ? [total('Owed by the school', d.total)] : [] }].filter(t => t.rows.length) };
};

const paidToTables = d => ({ title: 'Who the school paid', tables: [{ head: ['Paid to', 'Payments', 'Amount'], note: 'Salaries are not listed here. They are under Income and expenses as one total.', rows: d.rows.length ? [...d.rows.map(r => [r.name, String(r.payments), r.amount]), total('Total', '', d.total)] : [] }] });

const TABS = [
  { id: 'money', label: 'Income and expenses', Icon: Scale },
  { id: 'owed-us', label: 'Who owes us', Icon: ArrowDownToLine },
  { id: 'we-owe', label: 'Who we owe', Icon: ArrowUpFromLine },
  { id: 'paid-to', label: 'Who we paid', Icon: Truck },
  { id: 'budget', label: 'Budget', Icon: Target },
];

export default function ReportsSection({ fmtCurrency }) {
  const user = useAuthStore(s => s.session?.user);
  const tabs = TABS.filter(t => t.id !== 'budget' || hasFinanceRow(user, 'budgets'));
  const [tab, pick] = useSubTab(tabs);
  const api = financeApi.reports, shared = { fmtCurrency };
  return (
    <SectionFrame title="Reports" about="To look at, print, or open in Excel" tabs={tabs} tab={tab} onPick={pick}>
      {tab === 'money'   && <Report key="money"   name="money"   dated load={api.money}  make={moneyTables}  empty="Nothing in this period" {...shared} />}
      {tab === 'owed-us' && <Report key="owed-us" name="owed-us" load={api.owedToSchool} make={owedUsTables} empty="Nobody owes the school anything" {...shared} />}
      {tab === 'we-owe'  && <Report key="we-owe"  name="we-owe"  load={api.owedBySchool} make={weOweTables}  empty="The school owes nothing" {...shared} />}
      {tab === 'paid-to' && <Report key="paid-to" name="paid-to" dated load={api.paidTo} make={paidToTables} empty="Nobody was paid in this period" {...shared} />}
      {tab === 'budget'  && <BudgetReport {...shared} />}
    </SectionFrame>
  );
}
