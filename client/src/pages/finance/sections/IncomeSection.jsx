/* ============================================================
   Finance → Income: everything the school received, and the extra
   invoices, items and customers behind it.
   ============================================================ */
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { FileText, HandCoins, List as ListIcon, Package, Plus, Users } from 'lucide-react';
import { finance as financeApi } from '@/api/client.js';
import useAuthStore from '@/store/auth.js';
import { hasFinanceRow } from '@/config/financeSections.js';
import { Pagination } from '@/components/ui/Pagination.jsx';
import { SectionFrame, useSubTab } from '../components/SubTabs.jsx';
import { RowSkeleton, EmptyOrError } from '../components/FinancePrimitives.jsx';
import { LIMIT } from '../constants.js';
import { Panel, Field, inputCls, primaryBtn, Sheet, Th, Td, RowBtn, showDay, methodLabel, METHOD_LABELS, useSave, useDebounced, MoneyFields, emptyMoney, moneyBody, badAmount } from '../components/FormParts.jsx';
import ReversePanel from '../components/ReversePanel.jsx';
import { PeriodPicker, IncomeTotals, periodRange } from './OverviewSection.jsx';
import ExtraInvoices from './ExtraInvoices.jsx';
import { ItemsTab, CustomersTab } from './Lists.jsx';

const TABS = [
  { id: 'all', label: 'All income', Icon: ListIcon },
  { id: 'invoices', label: 'Invoices', Icon: FileText },
  { id: 'items', label: 'Items', Icon: Package },
  { id: 'customers', label: 'Customers', Icon: Users },
  { id: 'other', label: 'Other income', Icon: HandCoins },
];
const SOURCE = { fees: 'School fees', invoice: 'Extra invoice', other: 'Other income' };

function OtherPanel({ settings, onClose }) {
  const [money, setMoney] = useState(emptyMoney());
  const [f, setF] = useState({ categoryId: '', receivedFrom: '', description: '' });
  const { save, saving, problem } = useSave(b => financeApi.income.other(b), { said: 'Income recorded', done: onClose });
  const set = (k, v) => setF(p => ({ ...p, [k]: v }));
  return (
    <Panel title="Record other income" onClose={onClose} saving={saving} problem={problem} saveDisabled={badAmount(money.amount) || !f.categoryId || !f.receivedFrom.trim()} saveLabel="Record income" onSubmit={() => save({ ...moneyBody(money), ...f })}>
      <p className="text-sm text-slate-600">For money that needed no invoice, such as a donation or canteen sales. School fees are recorded under Fees.</p>
      <Field label="Received from"><input value={f.receivedFrom} maxLength={150} onChange={e => set('receivedFrom', e.target.value)} className={inputCls} /></Field>
      <Field label="Category"><select value={f.categoryId} onChange={e => set('categoryId', e.target.value)} className={inputCls}><option value="">Choose</option>{(settings?.categories ?? []).filter(c => c.active !== false).map(c => <option key={c.id} value={c.id}>{c.name}</option>)}</select></Field>
      <MoneyFields value={money} onChange={setMoney} />
      <Field label="What it was for (optional)"><input value={f.description} maxLength={300} onChange={e => set('description', e.target.value)} className={inputCls} /></Field>
    </Panel>
  );
}

function IncomeList({ only, settings, may, fmtCurrency }) {
  const [period, setPeriod] = useState({ id: 'month' });
  const [source, setSource] = useState('');
  const [method, setMethod] = useState('');
  const [q, search, setQ] = useDebounced();
  const [page, setPage] = useState(1);
  const [open, setOpen] = useState(null); // 'new' or a row to reverse
  const params = { ...periodRange(period.id, { dateFrom: period.dateFrom, dateTo: period.dateTo }), ...(only || source ? { source: only || source } : {}), ...(method ? { method } : {}), ...(search ? { search } : {}), page, limit: LIMIT };
  const { data, isLoading, isError, error, refetch } = useQuery({ queryKey: ['finance', 'income-rows', params], queryFn: () => financeApi.income.list(params), placeholderData: p => p });
  const rows = data?.data?.rows ?? [], p = data?.pagination ?? {};
  const first = fn => v => { fn(v); setPage(1); };
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <PeriodPicker value={period} onChange={first(setPeriod)} />
        <input aria-label="Search income" placeholder="Search name or receipt" value={q} onChange={e => first(setQ)(e.target.value)} className={`${inputCls} !w-auto flex-1 max-w-xs`} />
        {!only && <select aria-label="Kind of income" value={source} onChange={e => first(setSource)(e.target.value)} className={`${inputCls} !w-auto`}><option value="">All kinds</option>{Object.entries(SOURCE).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select>}
        <select aria-label="Paid by" value={method} onChange={e => first(setMethod)(e.target.value)} className={`${inputCls} !w-auto`}><option value="">Any method</option>{Object.entries(METHOD_LABELS).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select>
        {only && may.create && <button type="button" onClick={() => setOpen('new')} className={`${primaryBtn} ml-auto`}><Plus size={15} />Record other income</button>}
      </div>
      {!only && data?.data && <IncomeTotals totals={data.data.totals} fmtCurrency={fmtCurrency} />}
      <Sheet>
        {isLoading ? <RowSkeleton count={5} /> : isError ? <EmptyOrError msg={error?.message} onRetry={refetch} /> : !rows.length ? <EmptyOrError icon={<HandCoins size={26} className="opacity-40" />} msg="Nothing received that matches" /> : (
          <table className="w-full"><thead className="bg-slate-50 border-b border-slate-100"><tr><Th>Date</Th><Th>From</Th><Th hide="hidden md:table-cell">For</Th><Th hide="hidden sm:table-cell">How</Th><Th right>Amount</Th><Th /></tr></thead>
            <tbody className="divide-y divide-slate-50">{rows.map(r => (
              <tr key={`${r.source}-${r.id}`}>
                <Td className="whitespace-nowrap">{showDay(r.paidAt)}<span className="block text-xs text-slate-500">{r.receiptNumber}</span></Td>
                <Td>{r.source === 'fees' ? r.studentName ?? '—' : r.receivedFrom}{r.reversesPaymentId && <span className="block text-xs text-slate-500">{r.reversalKind === 'refund' ? 'Refund' : 'Reversal'}: {r.reason}</span>}</Td>
                <Td hide="hidden md:table-cell">{r.source === 'invoice' ? `Invoice ${r.invoiceNumber ?? ''}` : r.source === 'other' ? r.categoryName : SOURCE.fees}{r.description && <span className="block text-xs text-slate-500">{r.description}</span>}{r.deposit !== 0 && <span className="block text-xs text-slate-500">{fmtCurrency(r.deposit)} is a refundable deposit</span>}</Td>
                <Td hide="hidden sm:table-cell">{methodLabel(r.method)}</Td>
                <Td right className={`font-semibold ${r.amount < 0 ? 'text-red-700' : 'text-slate-900'}`}>{fmtCurrency(r.amount)}</Td>
                <Td right>{r.source !== 'fees' && may.reverse && !r.reversesPaymentId && r.amount > (r.reversedAmount || 0) && <RowBtn onClick={() => setOpen(r)}>Reverse or refund</RowBtn>}</Td>
              </tr>
            ))}</tbody></table>
        )}
      </Sheet>
      <Pagination page={page} totalPages={p.pages ?? 1} total={p.total ?? 0} limit={LIMIT} onPage={setPage} />
      {open === 'new' ? <OtherPanel settings={settings} onClose={() => setOpen(null)} />
        : open && <ReversePanel payment={open} onInvoice={!!open.invoiceId} fmtCurrency={fmtCurrency} save={b => financeApi.income.reverse(open.id, b)} onClose={() => setOpen(null)} onDone={() => setOpen(null)} />}
    </div>
  );
}

export default function IncomeSection({ fmtCurrency, school }) {
  const user = useAuthStore(s => s.session?.user);
  const may = { ...Object.fromEntries(['create', 'update', 'delete'].map(a => [a, hasFinanceRow(user, 'income', a)])), reverse: hasFinanceRow(user, 'reverse_payment', 'create') };
  const [tab, pick] = useSubTab(TABS);
  const { data } = useQuery({ queryKey: ['finance', 'income-settings'], queryFn: () => financeApi.income.settings.get() });
  const shared = { settings: data?.data, may, fmtCurrency };
  return (
    <SectionFrame title="Income" about="Everything the school receives. Fee payments appear here by themselves." tabs={TABS} tab={tab} onPick={pick}>
      {tab === 'all'       && <IncomeList key="all" {...shared} />}
      {tab === 'invoices'  && <ExtraInvoices {...shared} school={school} />}
      {tab === 'items'     && <ItemsTab {...shared} />}
      {tab === 'customers' && <CustomersTab {...shared} />}
      {tab === 'other'     && <IncomeList key="other" only="other" {...shared} />}
    </SectionFrame>
  );
}
