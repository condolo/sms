/* ============================================================
   Finance → Expenses: everything the school paid, bills still to pay,
   suppliers, approvals, and payroll as monthly totals.
   ============================================================ */
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { CheckCircle2, ClipboardCheck, List as ListIcon, Plus, Receipt, ShoppingCart, Truck, Users, Wallet } from 'lucide-react';
import { finance as financeApi } from '@/api/client.js';
import useAuthStore from '@/store/auth.js';
import { hasFinanceRow } from '@/config/financeSections.js';
import { Pagination } from '@/components/ui/Pagination.jsx';
import { SectionFrame, useSubTab } from '../components/SubTabs.jsx';
import { RowSkeleton, EmptyOrError } from '../components/FinancePrimitives.jsx';
import { LIMIT } from '../constants.js';
import { inputCls, primaryBtn, Sheet, Th, Td, RowBtn, localDay, showDay, methodLabel, METHOD_LABELS, useDebounced } from '../components/FormParts.jsx';
import { PeriodPicker, periodRange, ExpenseTotals } from './OverviewSection.jsx';
import { List } from './Lists.jsx';
import { undoName } from '../components/ReversePanel.jsx';
import { ExpensePanel, ExpenseView, ExpenseStatus, SupplierPanel, EXPENSE_STATUS, SayWhy } from './ExpensePanels.jsx';

const showMonth = p => new Date(`${p}-15T12:00:00`).toLocaleDateString('en-GB', { month: 'long', year: 'numeric' });
const NewButton = ({ may, onClick }) => (may.create ? <button type="button" onClick={onClick} className={`${primaryBtn} ml-auto`}><Plus size={15} />New expense</button> : null);

/** The panel for a new expense, or for one that is open. */
const Opened = ({ open, setOpen, ...shared }) => (!open ? null : open === 'new' ? <ExpensePanel {...shared} onClose={() => setOpen(null)} /> : <ExpenseView key={open} id={open} {...shared} onClose={() => setOpen(null)} />);

function AllExpenses(shared) {
  const { categories, may, fmtCurrency } = shared;
  const [period, setPeriod] = useState({ id: 'month' });
  const [pick, setPick] = useState({ categoryId: '', source: '', method: '' });
  const [q, search, setQ] = useDebounced();
  const [page, setPage] = useState(1);
  const [open, setOpen] = useState(null);
  const params = { ...periodRange(period.id, period), ...Object.fromEntries(Object.entries({ ...pick, search }).filter(([, v]) => v)), page, limit: LIMIT };
  const { data, isLoading, isError, error, refetch } = useQuery({ queryKey: ['finance', 'expense-rows', params], queryFn: () => financeApi.expenses.list(params), placeholderData: p => p });
  const rows = data?.data?.rows ?? [], p = data?.pagination ?? {};
  const first = fn => v => { fn(v); setPage(1); };
  const filter = (k, label, all, options) => <select aria-label={label} value={pick[k]} onChange={e => first(v => setPick(s => ({ ...s, [k]: v })))(e.target.value)} className={`${inputCls} !w-auto`}><option value="">{all}</option>{options.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>;
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <PeriodPicker value={period} onChange={first(setPeriod)} />
        <input aria-label="Search expenses" placeholder="Search payee, title or number" value={q} onChange={e => first(setQ)(e.target.value)} className={`${inputCls} !w-auto flex-1 max-w-xs`} />
        {filter('source', 'Kind', 'Expenses and salaries', [['expense', 'Expenses only'], ['payroll', 'Salaries only']])}
        {filter('categoryId', 'Category', 'Any category', categories.map(c => [c.id, c.name]))}
        {filter('method', 'Paid by', 'Any method', Object.entries(METHOD_LABELS))}
        <NewButton may={may} onClick={() => setOpen('new')} />
      </div>
      {data?.data && <ExpenseTotals totals={data.data.totals} categories={categories} fmtCurrency={fmtCurrency} />}
      <Sheet>
        {isLoading ? <RowSkeleton count={5} /> : isError ? <EmptyOrError msg={error?.message} onRetry={refetch} /> : !rows.length ? <EmptyOrError icon={<Wallet size={26} className="opacity-40" />} msg="Nothing paid out that matches. Expenses not paid yet are under Bills to pay." /> : (
          <table className="w-full"><thead className="bg-slate-50 border-b border-slate-100"><tr><Th>Date paid</Th><Th>Paid to</Th><Th hide="hidden md:table-cell">Category</Th><Th hide="hidden sm:table-cell">How</Th><Th right>Amount</Th><Th /></tr></thead>
            <tbody className="divide-y divide-slate-50">{rows.map(r => (
              <tr key={r.id}>
                <Td className="whitespace-nowrap">{showDay(r.paidAt)}<span className="block text-xs text-slate-500">{r.receiptNumber}</span></Td>
                {r.source === 'payroll'
                  ? <><Td>Salaries, {showMonth(r.payPeriod)}<span className="block text-xs text-slate-500">{r.staff} staff, net pay</span></Td><Td hide="hidden md:table-cell">Salaries</Td></>
                  : <><Td>{r.payeeName}<span className="block text-xs text-slate-500">{r.reversesPaymentId ? `${undoName(r, 'Money back')}: ${r.reason}` : r.title}</span></Td><Td hide="hidden md:table-cell">{r.categoryIds.map(c => categories.find(x => x.id === c)?.name ?? '—').join(', ')}</Td></>}
                <Td hide="hidden sm:table-cell">{methodLabel(r.method)}</Td>
                <Td right className={`font-semibold ${r.amount < 0 ? 'text-emerald-700' : 'text-slate-900'}`}>{fmtCurrency(r.amount)}</Td>
                <Td right>{r.expenseId && <RowBtn onClick={() => setOpen(r.expenseId)}>Open</RowBtn>}</Td>
              </tr>
            ))}</tbody></table>
        )}
      </Sheet>
      <Pagination page={page} totalPages={p.pages ?? 1} total={p.total ?? 0} limit={LIMIT} onPage={setPage} />
      <Opened open={open} setOpen={setOpen} {...shared} />
    </div>
  );
}

function Bills(shared) {
  const { may, fmtCurrency } = shared;
  const [status, setStatus] = useState('owing');
  const [q, search, setQ] = useDebounced();
  const [page, setPage] = useState(1);
  const [open, setOpen] = useState(null);
  const params = { page, limit: LIMIT, ...(status ? { status } : {}), ...(search ? { search } : {}) };
  const { data, isLoading, isError, error, refetch } = useQuery({ queryKey: ['finance', 'expense-bills', params], queryFn: () => financeApi.expenses.bills.list(params), placeholderData: p => p });
  const rows = data?.data ?? [], p = data?.pagination ?? {};
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <input aria-label="Search bills" placeholder="Search payee, title or number" value={q} onChange={e => { setQ(e.target.value); setPage(1); }} className={`${inputCls} !w-auto flex-1 max-w-sm`} />
        <select aria-label="Status" value={status} onChange={e => { setStatus(e.target.value); setPage(1); }} className={`${inputCls} !w-auto`}><option value="owing">Still to pay</option><option value="overdue">Overdue</option>{Object.entries(EXPENSE_STATUS).filter(([k]) => k !== 'unpaid').map(([k, l]) => <option key={k} value={k}>{l}</option>)}<option value="">All expenses</option></select>
        <NewButton may={may} onClick={() => setOpen('new')} />
      </div>
      <Sheet>
        {isLoading ? <RowSkeleton count={5} /> : isError ? <EmptyOrError msg={error?.message} onRetry={refetch} /> : !rows.length ? <EmptyOrError icon={<Receipt size={26} className="opacity-40" />} msg={status === 'owing' && !search ? 'No bills to pay' : 'No expenses match'} /> : (
          <table className="w-full"><thead className="bg-slate-50 border-b border-slate-100"><tr><Th>Expense</Th><Th>Paid to</Th><Th right hide="hidden sm:table-cell">Total</Th><Th right>To pay</Th><Th>Status</Th><Th hide="hidden md:table-cell">Pay by</Th></tr></thead>
            <tbody className="divide-y divide-slate-50">{rows.map(e => <tr key={e.id} className="hover:bg-slate-50"><Td><RowBtn onClick={() => setOpen(e.id)}>{e.expenseNumber}</RowBtn><span className="block text-xs text-slate-500">{e.title}</span></Td><Td>{e.payeeName}</Td><Td right hide="hidden sm:table-cell">{fmtCurrency(e.total)}</Td><Td right className="font-semibold">{['voided', 'rejected'].includes(e.status) ? '—' : fmtCurrency(e.balance)}</Td><Td><ExpenseStatus e={e} /></Td><Td hide="hidden md:table-cell">{showDay(e.dueDate)}</Td></tr>)}</tbody></table>
        )}
      </Sheet>
      <Pagination page={page} totalPages={p.pages ?? 1} total={p.total ?? 0} limit={LIMIT} onPage={setPage} />
      <Opened open={open} setOpen={setOpen} {...shared} />
    </div>
  );
}

/* Approved requisitions from Inventory that nobody has recorded the purchase of. */
function Requests(shared) {
  const { may, fmtCurrency } = shared;
  const [page, setPage] = useState(1);
  const [open, setOpen] = useState(null);
  const params = { page, limit: LIMIT }, close = () => setOpen(null);
  const { data, isLoading, isError, error, refetch } = useQuery({ queryKey: ['finance', 'purchase-requests', params], queryFn: () => financeApi.expenses.requests.list(params), placeholderData: p => p });
  const rows = data?.data ?? [], p = data?.pagination ?? {};
  const what = r => r.itemName || r.description;
  const asExpense = r => ({ requisitionId: r.id, title: `${what(r)}, ${r.quantity} ${r.unit}`.slice(0, 200), budgetId: r.budgetId, budgetName: r.budgetName, lineItems: [{ categoryId: r.categoryId ?? '', description: '', amount: r.estimatedCost || '' }] });
  return (
    <div className="space-y-4">
      <p className="text-sm text-slate-600">Requisitions approved in Inventory. Record each purchase here once you know the real price, so it counts as an expense.</p>
      <Sheet>
        {isLoading ? <RowSkeleton count={4} /> : isError ? <EmptyOrError msg={error?.message} onRetry={refetch} /> : !rows.length ? <EmptyOrError icon={<ShoppingCart size={26} className="opacity-40" />} msg="Nothing to buy. Requisitions appear here once they are approved in Inventory." /> : (
          <table className="w-full"><thead className="bg-slate-50 border-b border-slate-100"><tr><Th>Request</Th><Th hide="hidden md:table-cell">Asked for by</Th><Th hide="hidden sm:table-cell">Budget</Th><Th right hide="hidden sm:table-cell">Estimate</Th><Th /></tr></thead>
            <tbody className="divide-y divide-slate-50">{rows.map(r => (
              <tr key={r.id}>
                <Td><span className="font-medium text-slate-900">{what(r)}</span><span className="block text-xs text-slate-500">{r.quantity} {r.unit}{r.status === 'fulfilled' && ', already received into stock'}</span><span className="block text-xs text-slate-500 sm:hidden">{[r.budgetName, r.estimatedCost && `about ${fmtCurrency(r.estimatedCost)}`].filter(Boolean).join(', ')}</span></Td>
                <Td hide="hidden md:table-cell">{r.requesterName || '—'}{r.departmentName && <span className="block text-xs text-slate-500">{r.departmentName}</span>}</Td>
                <Td hide="hidden sm:table-cell">{r.budgetName ?? '—'}</Td>
                <Td right hide="hidden sm:table-cell">{r.estimatedCost ? fmtCurrency(r.estimatedCost) : '—'}</Td>
                <Td right><span className="inline-flex flex-col sm:flex-row gap-x-3 gap-y-1.5 items-end">{may.create && <RowBtn onClick={() => setOpen({ record: r })}>Record purchase</RowBtn>}{may.update && <RowBtn onClick={() => setOpen({ drop: r })}>Not buying</RowBtn>}</span></Td>
              </tr>
            ))}</tbody></table>
        )}
      </Sheet>
      <Pagination page={page} totalPages={p.pages ?? 1} total={p.total ?? 0} limit={LIMIT} onPage={setPage} />
      {open?.record && <ExpensePanel {...shared} start={asExpense(open.record)} onClose={close} />}
      {open?.drop && <SayWhy title="Not buying this" label="Reason" about={`${what(open.drop)}: it leaves this list and no expense is recorded. The requisition stays in Inventory.`} saveLabel="Remove from the list" said="Removed from the list" send={reason => financeApi.expenses.requests.close(open.drop.id, reason)} onClose={close} />}
    </div>
  );
}

function Approvals(shared) {
  const { fmtCurrency } = shared;
  const [open, setOpen] = useState(null);
  const { data, isLoading, isError, error, refetch } = useQuery({ queryKey: ['finance', 'approvals'], queryFn: () => financeApi.expenses.approvals.list() });
  if (isLoading) return <RowSkeleton count={4} />;
  if (isError) return <EmptyOrError msg={error?.message} onRetry={refetch} />;
  const { mine, others, more } = data.data;
  const table = rows => (
    <Sheet><table className="w-full"><thead className="bg-slate-50 border-b border-slate-100"><tr><Th>Expense</Th><Th>Paid to</Th><Th right>Amount</Th><Th hide="hidden sm:table-cell">Recorded by</Th><Th hide="hidden md:table-cell">Waiting for</Th></tr></thead>
      <tbody className="divide-y divide-slate-50">{rows.map(e => <tr key={e.id}><Td><RowBtn onClick={() => setOpen(e.id)}>{e.expenseNumber}</RowBtn><span className="block text-xs text-slate-500">{e.title}</span></Td><Td>{e.payeeName}</Td><Td right className="font-semibold">{fmtCurrency(e.total)}</Td><Td hide="hidden sm:table-cell">{e.createdByName ?? '—'}</Td><Td hide="hidden md:table-cell">{e.waitingFor.join(' or ') || 'Nobody can approve it'}</Td></tr>)}</tbody></table></Sheet>
  );
  return (
    <div className="space-y-6">
      <section><h2 className="text-sm font-semibold text-slate-800 mb-2">Waiting for you</h2>{mine.length ? table(mine) : <p className="flex items-center gap-2 text-sm text-slate-500"><CheckCircle2 size={16} className="text-emerald-500" />Nothing to approve</p>}</section>
      {others.length > 0 && <section><h2 className="text-sm font-semibold text-slate-800 mb-2">Waiting for someone else</h2>{table(others)}</section>}
      {more && <p className="text-xs text-slate-500">The oldest 200 are shown. The rest appear as these are decided.</p>}
      <Opened open={open} setOpen={setOpen} {...shared} />
    </div>
  );
}

function Payroll(shared) {
  const { categories, may, fmtCurrency } = shared;
  const seesHr = useAuthStore(s => s.can)('hr', 'read', 'payroll_view');
  const [period, setPeriod] = useState(localDay().slice(0, 7));
  const [open, setOpen] = useState(null);
  const { data, isLoading, isError, error, refetch } = useQuery({ queryKey: ['finance', 'payroll-month', period], queryFn: () => financeApi.expenses.payroll({ period }), enabled: !!period });
  const m = data?.data;
  const categoryId = categories.find(c => c.id === 'statutory' && c.active !== false)?.id ?? '';
  const asBill = () => ({
    title: `Payroll deductions, ${showMonth(period)}`, payrollPeriod: period, seenRecorded: m.recorded,
    lineItems: m.recorded ? [{ categoryId, description: '', amount: m.left }] : m.statutory.map(s => ({ categoryId, description: s.label, amount: s.total })),
  });
  const tile = (label, value, note) => <div className="bg-white rounded-xl border border-slate-200 p-5"><p className="text-xs text-slate-500">{label}</p><p className="text-xl font-semibold text-slate-900 tabular-nums mt-1">{fmtCurrency(value)}</p>{note && <p className="text-xs text-slate-500 mt-1">{note}</p>}</div>;
  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center gap-3">
        <input type="month" aria-label="Month" value={period} onChange={e => e.target.value && setPeriod(e.target.value)} className={`${inputCls} !w-auto`} />
        {seesHr && <Link to="/hr" className="text-sm text-slate-600 underline underline-offset-2">Open payroll in HR</Link>}
      </div>
      <p className="text-sm text-slate-600">Totals only, taken from HR. A salary becomes money out on the day HR marks it as paid.</p>
      {isLoading ? <RowSkeleton count={3} /> : isError ? <EmptyOrError msg={error?.message} onRetry={refetch} /> : !m.staff ? <EmptyOrError icon={<Users size={26} className="opacity-40" />} msg={`No payroll for ${showMonth(period)}`} /> : (
        <>
          <div className="grid sm:grid-cols-3 gap-4">
            {tile('Salaries before deductions', m.gross, `${m.staff - m.drafts} staff${m.drafts ? `, and ${m.drafts} still a draft and not counted` : ''}`)}
            {tile('To pay staff', m.net)}
            {tile('Paid to staff so far', m.netPaid, `${m.paidStaff} of ${m.staff - m.drafts}`)}
          </div>
          {m.statutory.length > 0 && (
            <section className="space-y-3">
              <h2 className="text-sm font-semibold text-slate-800">To send to the authorities</h2>
              <Sheet><table className="w-full"><thead className="bg-slate-50 border-b border-slate-100"><tr><Th /><Th right>Held back from staff</Th><Th right>School's own share</Th><Th right>Total</Th></tr></thead>
                <tbody className="divide-y divide-slate-50">{m.statutory.map(s => <tr key={s.key}><Td className="font-medium">{s.label}</Td><Td right>{fmtCurrency(s.staff)}</Td><Td right>{s.employer ? fmtCurrency(s.employer) : '—'}</Td><Td right className="font-semibold">{fmtCurrency(s.total)}</Td></tr>)}
                  <tr><Td className="font-semibold">Total</Td><Td /><Td /><Td right className="font-semibold">{fmtCurrency(m.owed)}</Td></tr></tbody></table></Sheet>
              <p className="text-xs text-slate-500">Worked out from the rates in HR payroll. Check them against the official returns before paying.{m.withoutStatutory > 0 && ` ${m.withoutStatutory} staff have no such deductions on their record.`}</p>
              {m.bills.length > 0 && <p className="text-sm text-slate-600">Already recorded: {m.bills.map((b, n) => <span key={b.id}>{n > 0 && ', '}<RowBtn onClick={() => setOpen(b.id)}>{b.expenseNumber}</RowBtn> {fmtCurrency(b.total)} ({EXPENSE_STATUS[b.status].toLowerCase()})</span>)}</p>}
              {may.create && m.left > 0 && <button type="button" onClick={() => setOpen({ start: asBill() })} className={primaryBtn}>Record {fmtCurrency(m.left)} as a bill</button>}
            </section>
          )}
          {m.otherDeductions > 0 && <p className="text-xs text-slate-500">Another {fmtCurrency(m.otherDeductions)} was held back from staff, such as advances or loans. It is not counted as money out.</p>}
        </>
      )}
      {open?.start ? <ExpensePanel {...shared} start={open.start} onClose={() => setOpen(null)} /> : <Opened open={open} setOpen={setOpen} {...shared} />}
    </div>
  );
}

const Suppliers = ({ may }) => (
  <List kind="suppliers" may={may} Icon={Truck} add="New supplier" empty="No suppliers yet. Save the shops, companies and people the school pays often." api={financeApi.expenses.suppliers}
    head={<><Th>Supplier</Th><Th hide="hidden sm:table-cell">Phone</Th><Th hide="hidden md:table-cell">How they are paid</Th></>}
    row={r => <><Td className="font-medium">{r.name}</Td><Td hide="hidden sm:table-cell">{r.phone || '—'}</Td><Td hide="hidden md:table-cell" className="whitespace-pre-line">{r.paymentDetails || '—'}</Td></>}
    panel={(record, onClose) => <SupplierPanel supplier={record} onClose={onClose} />} />
);

const TABS = [
  { id: 'all', label: 'All expenses', Icon: ListIcon, Tab: AllExpenses },
  { id: 'bills', label: 'Bills to pay', Icon: Receipt, Tab: Bills },
  { id: 'requests', label: 'Requests to buy', Icon: ShoppingCart, Tab: Requests },
  { id: 'suppliers', label: 'Suppliers', Icon: Truck, Tab: Suppliers },
  { id: 'approvals', label: 'Approvals', Icon: ClipboardCheck, Tab: Approvals },
  { id: 'payroll', label: 'Payroll', Icon: Users, Tab: Payroll },
];

/** Someone asked only to approve sees Approvals and nothing else. */
export default function ExpensesSection({ fmtCurrency, waiting }) {
  const user = useAuthStore(s => s.session?.user);
  const row = a => hasFinanceRow(user, 'expenses', a);
  const may = { create: row('create'), update: row('update'), edit: row('update'), delete: row('delete'), pay: hasFinanceRow(user, 'pay_expenses', 'create'), reverse: hasFinanceRow(user, 'reverse_payment', 'create') };
  const tabs = TABS.filter(t => t.id === 'approvals' || row('read')).map(t => (t.id === 'approvals' && waiting ? { ...t, label: `Approvals (${waiting})` } : t));
  const [tab, pick] = useSubTab(tabs);
  const { data } = useQuery({ queryKey: ['finance', 'expense-settings'], queryFn: () => financeApi.expenses.settings.get() });
  const { Tab } = tabs.find(t => t.id === tab);
  return (
    <SectionFrame title="Expenses" about="Everything the school pays for. Salaries appear here once HR marks them as paid." tabs={tabs} tab={tab} onPick={pick}>
      <Tab categories={data?.data?.categories ?? []} may={may} fmtCurrency={fmtCurrency} />
    </SectionFrame>
  );
}
