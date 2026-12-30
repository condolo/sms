/* ============================================================
   Finance → Income → Invoices: extra services, not school fees.
   ============================================================ */
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useSearchParams } from 'react-router-dom';
import { FileText, Plus, Printer, Trash2 } from 'lucide-react';
import { finance as financeApi } from '@/api/client.js';
import { Pagination } from '@/components/ui/Pagination.jsx';
import { esc, escLines, printDoc } from '@/utils/printDoc.js';
import { RowSkeleton, EmptyOrError } from '../components/FinancePrimitives.jsx';
import { LIMIT, INV_STATUS_BADGE } from '../constants.js';
import { Panel, Field, inputCls, primaryBtn, plainBtn, Sheet, Th, Td, RowBtn, localDay, showDay, methodLabel, useSave, useDebounced, MoneyFields, emptyMoney, moneyBody, badAmount } from '../components/FormParts.jsx';
import { CustomerPanel } from './Lists.jsx';
import ReversePanel from '../components/ReversePanel.jsx';

const round = n => Math.round((n + Number.EPSILON) * 100) / 100;
const STATUS = { draft: 'Draft', unpaid: 'Unpaid', partial: 'Part paid', paid: 'Paid', voided: 'Voided' };
export const Status = ({ inv }) => {
  const late = ['unpaid', 'partial'].includes(inv.status) && inv.dueDate && inv.dueDate < localDay();
  return <span className={`inline-flex text-xs font-medium px-2.5 py-1 rounded-full whitespace-nowrap ${late ? INV_STATUS_BADGE.overdue : INV_STATUS_BADGE[inv.status] ?? ''}`}>{STATUS[inv.status] ?? inv.status}{late && ', overdue'}</span>;
};

function printExtra(inv, school, settings, fmt) {
  const rows = inv.lineItems.map(l => `<tr><td>${esc(l.description)}</td><td class="n">${esc(l.quantity)}</td><td class="n">${esc(fmt(l.unitPrice))}</td><td class="n">${esc(fmt(round(l.quantity * l.unitPrice)))}</td></tr>`).join('');
  const sum = (k, v, strong) => `<tr class="${strong ? 'strong' : ''}"><td colspan="3" class="n">${k}</td><td class="n">${esc(fmt(v))}</td></tr>`;
  printDoc(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>${esc(inv.invoiceNumber)}</title><style>
body{font-family:'Segoe UI',Arial,sans-serif;color:#1e293b;max-width:680px;margin:auto;padding:40px;font-size:13px;line-height:1.5}
.top{display:flex;justify-content:space-between;gap:24px;border-bottom:2px solid #1e293b;padding-bottom:18px;margin-bottom:22px}.top img{max-height:60px;max-width:160px;display:block;margin-bottom:8px}
h1{font-size:19px;margin:0}h2{font-size:22px;margin:0;text-align:right}.r{text-align:right}.k{color:#64748b;font-size:11px}.two{display:flex;justify-content:space-between;gap:24px;margin-bottom:22px}
table{width:100%;border-collapse:collapse}th{text-align:left;font-size:11px;color:#64748b;border-bottom:1px solid #94a3b8;padding:8px 6px}td{padding:8px 6px;border-bottom:1px solid #e2e8f0}.n{text-align:right;white-space:nowrap}tr.strong td{font-weight:700;font-size:15px;border:0}
.note{margin-top:22px}@media print{body{padding:16px}}</style></head><body>
<div class="top"><div>${/^(https?:\/\/|\/|data:image\/)/.test(school?.logoUrl || '') ? `<img src="${esc(school.logoUrl)}" alt="">` : ''}<h1>${esc(school?.name ?? 'School')}</h1></div><div class="r"><h2>${inv.status === 'draft' ? 'Draft invoice' : inv.status === 'voided' ? 'Voided invoice' : 'Invoice'}</h2>${esc(inv.invoiceNumber)}</div></div>
<div class="two"><div><div class="k">Invoice to</div><b>${esc(inv.customerName)}</b>${[inv.customerAddress, inv.customerPhone, inv.customerEmail].filter(Boolean).map(v => `<br>${escLines(v)}`).join('')}${inv.studentName ? `<br><span class="k">Learner:</span> ${esc(inv.studentName)}` : ''}</div>
<div class="r"><div class="k">Invoice date</div>${esc(showDay(inv.invoiceDate))}${inv.dueDate ? `<div class="k" style="margin-top:8px">Pay by</div><b>${esc(showDay(inv.dueDate))}</b>` : ''}</div></div>
<p><b>${esc(inv.title)}</b></p><table><thead><tr><th>Description</th><th class="n">Quantity</th><th class="n">Price</th><th class="n">Amount</th></tr></thead><tbody>${rows}
${inv.discountAmount ? sum('Subtotal', inv.subtotal) + sum(`Discount (${esc(inv.discountPct)}%)`, -inv.discountAmount) : ''}${sum('Total', inv.total, true)}${inv.amountPaid ? sum('Received', inv.amountPaid) + sum('Balance due', inv.balance, true) : ''}</tbody></table>
${inv.notes ? `<div class="note">${escLines(inv.notes)}</div>` : ''}${settings?.paymentDetails && inv.balance > 0 ? `<div class="note"><b>How to pay</b><br>${escLines(settings.paymentDetails)}<br>Reference: ${esc(inv.invoiceNumber)}</div>` : ''}
</body></html>`);
}

const blankLine = () => ({ itemId: '', description: '', quantity: '1', unitPrice: '', categoryId: '' });

function CustomerPicker({ value, onPick }) {
  const [q, search, setQ] = useDebounced(250);
  const [adding, setAdding] = useState(false);
  const { data } = useQuery({ queryKey: ['finance', 'customers', 'pick', search], queryFn: () => financeApi.income.customers.list({ limit: 8, ...(search ? { search } : {}) }), enabled: !value });
  if (value) return <div className="flex items-center justify-between bg-slate-50 border border-slate-200 rounded-lg px-3 py-2.5 text-sm"><span className="font-medium text-slate-800">{value.name}{value.studentName && <span className="font-normal text-slate-500"> · {value.studentName}</span>}</span><RowBtn onClick={() => onPick(null)}>Change</RowBtn></div>;
  return (
    <div className="space-y-1.5">
      <div className="flex gap-2"><input aria-label="Find a customer" value={q} onChange={e => setQ(e.target.value)} placeholder="Find a customer" className={inputCls} /><button type="button" onClick={() => setAdding(true)} className={plainBtn}><Plus size={14} />New</button></div>
      <div className="flex flex-wrap gap-1.5">{(data?.data ?? []).map(c => <button type="button" key={c.id} onClick={() => onPick(c)} className="text-xs border border-slate-200 rounded-full px-3 py-1.5 hover:border-slate-400">{c.name}</button>)}</div>
      {adding && <CustomerPanel start={q} onClose={() => setAdding(false)} onSaved={c => { setAdding(false); onPick(c); }} />}
    </div>
  );
}

export function InvoicePanel({ invoice, settings, fmtCurrency, onClose }) {
  const [f, setF] = useState(() => (invoice
    ? { title: invoice.title, invoiceDate: invoice.invoiceDate, dueDate: invoice.dueDate ?? '', discountPct: String(invoice.discountPct || ''), notes: invoice.notes ?? '' }
    : { title: '', invoiceDate: localDay(), dueDate: '', discountPct: '', notes: settings?.invoiceNotes ?? '' }));
  const [customer, setCustomer] = useState(invoice ? { id: invoice.customerId, name: invoice.customerName, studentName: invoice.studentName } : null);
  const [lines, setLines] = useState(() => (invoice ? invoice.lineItems.map(l => ({ itemId: l.itemId ?? '', description: l.description, quantity: String(l.quantity), unitPrice: String(l.unitPrice), categoryId: l.categoryId ?? '' })) : [blankLine()]));
  const { data: itemData } = useQuery({ queryKey: ['finance', 'items', 'pick'], queryFn: () => financeApi.income.items.list({ limit: 100 }) });
  const items = itemData?.data ?? [];
  const { save, saving, problem } = useSave(body => (invoice ? financeApi.income.invoices.update(invoice.id, { ...body, version: invoice._v ?? null }) : financeApi.income.invoices.create(body)), { said: invoice ? 'Invoice saved' : 'Invoice created', done: onClose });
  const set = (k, v) => setF(p => ({ ...p, [k]: v }));
  const setLine = (n, patch) => setLines(p => p.map((l, i) => (i === n ? { ...l, ...patch } : l)));
  const pickItem = (n, id) => { const it = items.find(i => i.id === id); setLine(n, it ? { itemId: id, description: it.description || it.name, unitPrice: String(it.unitPrice), categoryId: it.categoryId ?? '' } : { itemId: '' }); };
  const subtotal = round(lines.reduce((s, l) => s + round((Number(l.unitPrice) || 0) * (Number(l.quantity) || 0)), 0));
  const total = round(subtotal - round(subtotal * (Number(f.discountPct) || 0) / 100));
  const ready = customer && f.title.trim() && total > 0 && lines.every(l => l.description.trim() && Number(l.quantity) > 0 && l.unitPrice !== '');
  const send = issue => save({
    customerId: customer.id, title: f.title.trim(), invoiceDate: f.invoiceDate, dueDate: f.dueDate || null, discountPct: Number(f.discountPct) || 0, notes: f.notes,
    lineItems: lines.map(l => ({ itemId: l.itemId || null, description: l.description.trim(), quantity: Number(l.quantity), unitPrice: Number(l.unitPrice), categoryId: l.categoryId || null })),
    ...(invoice ? {} : { issue }),
  });
  return (
    <Panel wide title={invoice ? `Change ${invoice.invoiceNumber}` : 'New invoice'} onClose={onClose} onSubmit={() => send(true)} saving={saving} problem={problem} saveDisabled={!ready} saveLabel={invoice ? 'Save changes' : 'Create invoice'}>
      <div><p className="text-xs font-medium text-slate-700 mb-1.5">Who is it for?</p><CustomerPicker value={customer} onPick={setCustomer} /></div>
      <Field label="What is it for?"><input value={f.title} maxLength={200} onChange={e => set('title', e.target.value)} className={inputCls} placeholder="Hall hire, 12 December" /></Field>
      <div className="grid grid-cols-2 gap-4">
        <Field label="Invoice date"><input type="date" required value={f.invoiceDate} onChange={e => set('invoiceDate', e.target.value)} className={inputCls} /></Field>
        <Field label="Pay by (optional)"><input type="date" min={f.invoiceDate} value={f.dueDate} onChange={e => set('dueDate', e.target.value)} className={inputCls} /></Field>
      </div>
      <fieldset className="space-y-3"><legend className="text-xs font-medium text-slate-700 mb-1.5">Lines</legend>
        {lines.map((l, n) => (
          <div key={n} className="border border-slate-200 rounded-lg p-3 space-y-2">
            {items.length > 0 && <select aria-label={`Item for line ${n + 1}`} value={l.itemId} onChange={e => pickItem(n, e.target.value)} className={inputCls}><option value="">No saved item</option>{items.map(i => <option key={i.id} value={i.id}>{i.name}</option>)}</select>}
            <input aria-label={`Description ${n + 1}`} placeholder="Description" maxLength={200} value={l.description} onChange={e => setLine(n, { description: e.target.value })} className={inputCls} />
            <div className="flex items-center gap-2">
              <input aria-label={`Quantity ${n + 1}`} type="number" min="0.01" step="any" value={l.quantity} onChange={e => setLine(n, { quantity: e.target.value })} className={`${inputCls} !w-20`} />
              <span className="text-xs text-slate-500">at</span>
              <input aria-label={`Price ${n + 1}`} type="number" min="0" step="0.01" placeholder="Price" value={l.unitPrice} onChange={e => setLine(n, { unitPrice: e.target.value })} className={inputCls} />
              <span className="text-sm font-medium text-slate-700 tabular-nums whitespace-nowrap">{fmtCurrency(round((Number(l.unitPrice) || 0) * (Number(l.quantity) || 0)))}</span>
              {lines.length > 1 && <button type="button" aria-label={`Remove line ${n + 1}`} onClick={() => setLines(p => p.filter((_, i) => i !== n))} className="p-1.5 text-slate-400 hover:text-red-600"><Trash2 size={14} /></button>}
            </div>
          </div>
        ))}
        <button type="button" onClick={() => setLines(p => [...p, blankLine()])} className={plainBtn}><Plus size={14} />Add line</button>
      </fieldset>
      <div className="flex items-end justify-between gap-4">
        <div className="w-32"><Field label="Discount %"><input type="number" min="0" max="100" step="0.01" value={f.discountPct} onChange={e => set('discountPct', e.target.value)} className={inputCls} /></Field></div>
        <p className="text-right"><span className="block text-xs text-slate-500">Total</span><span className="text-xl font-semibold text-slate-900 tabular-nums">{fmtCurrency(total)}</span></p>
      </div>
      <Field label="Note on the invoice (optional)"><textarea rows={2} maxLength={1000} value={f.notes} onChange={e => set('notes', e.target.value)} className={inputCls} /></Field>
      {!invoice && <button type="button" disabled={!ready || saving} onClick={() => send(false)} className={plainBtn}>Save as a draft instead</button>}
    </Panel>
  );
}

function ReceivePanel({ invoice, fmtCurrency, onClose }) {
  const [money, setMoney] = useState(emptyMoney(invoice.balance));
  const { save, saving, problem } = useSave(body => financeApi.income.invoices.receive(invoice.id, body), { said: 'Payment recorded', done: onClose });
  return (
    <Panel title={`Record payment on ${invoice.invoiceNumber}`} onClose={onClose} saving={saving} problem={problem} saveDisabled={badAmount(money.amount) || Number(money.amount) > invoice.balance} saveLabel="Record payment" onSubmit={() => save({ ...moneyBody(money), seenBalance: invoice.balance })}>
      <p className="text-sm text-slate-600">{invoice.customerName} owes {fmtCurrency(invoice.balance)}.</p>
      <MoneyFields value={money} onChange={setMoney} />
    </Panel>
  );
}

function VoidPanel({ invoice, onClose }) {
  const [reason, setReason] = useState('');
  const { save, saving, problem } = useSave(() => financeApi.income.invoices.void(invoice.id, reason.trim()), { said: 'Invoice voided', done: onClose });
  return <Panel title={`Void ${invoice.invoiceNumber}`} onClose={onClose} saving={saving} problem={problem} saveDisabled={reason.trim().length < 3} saveLabel="Void invoice" onSubmit={() => save()}><p className="text-sm text-slate-600">The invoice stays on record, marked voided, and is no longer owed. This cannot be undone.</p><Field label="Reason"><textarea rows={2} maxLength={300} value={reason} onChange={e => setReason(e.target.value)} className={inputCls} /></Field></Panel>;
}

function InvoiceView({ id, school, settings, may, fmtCurrency, onClose }) {
  const [act, setAct] = useState(null);
  const { data, isError, error } = useQuery({ queryKey: ['finance', 'extra-invoice', id], queryFn: () => financeApi.income.invoices.get(id) });
  const issue = useSave(() => financeApi.income.invoices.issue(id), { said: 'Invoice issued' });
  const inv = data?.data;
  if (act === 'edit') return <InvoicePanel invoice={inv} settings={settings} fmtCurrency={fmtCurrency} onClose={() => setAct(null)} />;
  if (act === 'pay') return <ReceivePanel invoice={inv} fmtCurrency={fmtCurrency} onClose={() => setAct(null)} />;
  if (act === 'void') return <VoidPanel invoice={inv} onClose={() => setAct(null)} />;
  if (act?.reverse) return <ReversePanel payment={act.reverse} onInvoice fmtCurrency={fmtCurrency} save={b => financeApi.income.reverse(act.reverse.id, b)} onClose={() => setAct(null)} onDone={() => setAct(null)} />;
  const owes = inv && ['unpaid', 'partial'].includes(inv.status);
  return (
    <Panel wide title={inv?.invoiceNumber ?? 'Invoice'} onClose={onClose} problem={isError ? error?.message : issue.problem} onSubmit={() => printExtra(inv, school, settings, fmtCurrency)} closeLabel="Close" saveLabel={<><Printer size={14} />Print or save as PDF</>} saveDisabled={!inv}>
      {inv && (
        <>
          <div className="flex items-start justify-between gap-4"><div><p className="text-sm font-semibold text-slate-900">{inv.title}</p><p className="text-sm text-slate-600">{inv.customerName}{inv.studentName && ` · ${inv.studentName}`}</p><p className="text-xs text-slate-500 mt-1">{showDay(inv.invoiceDate)}{inv.dueDate && `, pay by ${showDay(inv.dueDate)}`}</p></div><Status inv={inv} /></div>
          {inv.status === 'voided' && <p className="text-sm text-slate-600">Voided: {inv.voidReason}</p>}
          <div className="flex flex-wrap gap-2">
            {owes && may.create && <button type="button" onClick={() => setAct('pay')} className={primaryBtn}>Record payment</button>}
            {inv.status === 'draft' && may.create && <button type="button" disabled={issue.saving} onClick={() => issue.save()} className={primaryBtn}>Issue</button>}
            {inv.status !== 'voided' && may.update && <button type="button" onClick={() => setAct('edit')} className={plainBtn}>Change</button>}
            {inv.status !== 'voided' && !(inv.amountPaid > 0) && may.delete && <button type="button" onClick={() => setAct('void')} className={plainBtn}>Void</button>}
          </div>
          <Sheet><table className="w-full"><tbody className="divide-y divide-slate-100">
            {inv.lineItems.map((l, n) => <tr key={n}><Td>{l.description}</Td><Td right>{l.quantity} × {fmtCurrency(l.unitPrice)}</Td><Td right>{fmtCurrency(round(l.quantity * l.unitPrice))}</Td></tr>)}
            {inv.discountAmount > 0 && <tr><Td>Discount ({inv.discountPct}%)</Td><Td /><Td right>{fmtCurrency(-inv.discountAmount)}</Td></tr>}
            <tr className="font-semibold"><Td>Total</Td><Td /><Td right>{fmtCurrency(inv.total)}</Td></tr>
            {inv.status !== 'voided' && <tr><Td>Still owed</Td><Td /><Td right className="font-semibold">{fmtCurrency(inv.balance)}</Td></tr>}
          </tbody></table></Sheet>
          {inv.receipts.length > 0 && <div><p className="text-xs font-medium text-slate-700 mb-1.5">Payments</p><Sheet><table className="w-full"><tbody className="divide-y divide-slate-100">{inv.receipts.map(r => (
            <tr key={r.id}><Td>{showDay(r.paidAt)}<span className="block text-xs text-slate-500">{r.receiptNumber}</span></Td><Td>{r.reversesPaymentId ? (r.reversalKind === 'refund' ? 'Refund' : 'Reversal') : methodLabel(r.method)}{r.reason && <span className="block text-xs text-slate-500">{r.reason}</span>}</Td><Td right className="font-medium">{fmtCurrency(r.amount)}</Td>
              <Td right>{may.reverse && !r.reversesPaymentId && r.amount > (r.reversedAmount || 0) && <RowBtn onClick={() => setAct({ reverse: r })}>Reverse or refund</RowBtn>}</Td></tr>
          ))}</tbody></table></Sheet></div>}
        </>
      )}
    </Panel>
  );
}

export default function ExtraInvoices({ school, settings, may, fmtCurrency }) {
  const [params, setParams] = useSearchParams();
  const status = params.get('status') ?? '';
  const [q, search, setQ] = useDebounced();
  const [page, setPage] = useState(1);
  const [open, setOpen] = useState(null); // 'new' or an id
  const { data, isLoading, isError, error, refetch } = useQuery({
    queryKey: ['finance', 'extra-invoices', { page, search, status }], placeholderData: p => p,
    queryFn: () => financeApi.income.invoices.list({ page, limit: LIMIT, ...(search ? { search } : {}), ...(status ? { status } : {}) }),
  });
  const rows = data?.data ?? [], p = data?.pagination ?? {};
  const setStatus = v => { setPage(1); setParams(prev => { const n = new URLSearchParams(prev); if (v) n.set('status', v); else n.delete('status'); return n; }, { replace: true }); };
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <input aria-label="Search invoices" placeholder="Search number, customer or title" value={q} onChange={e => { setQ(e.target.value); setPage(1); }} className={`${inputCls} !w-auto flex-1 max-w-sm`} />
        <select aria-label="Status" value={status} onChange={e => setStatus(e.target.value)} className={`${inputCls} !w-auto`}><option value="">All invoices</option><option value="owing">Still owed</option><option value="overdue">Overdue</option>{Object.entries(STATUS).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select>
        {may.create && <button type="button" onClick={() => setOpen('new')} className={`${primaryBtn} ml-auto`}><Plus size={15} />New invoice</button>}
      </div>
      <Sheet>
        {isLoading ? <RowSkeleton count={5} /> : isError ? <EmptyOrError msg={error?.message} onRetry={refetch} /> : !rows.length ? <EmptyOrError icon={<FileText size={26} className="opacity-40" />} msg={search || status ? 'No invoices match' : 'No extra invoices yet. Use them for services that are not school fees, such as hall hire.'} /> : (
          <table className="w-full"><thead className="bg-slate-50 border-b border-slate-100"><tr><Th>Invoice</Th><Th>Customer</Th><Th right>Total</Th><Th right hide="hidden sm:table-cell">Owed</Th><Th>Status</Th><Th hide="hidden md:table-cell">Pay by</Th></tr></thead>
            <tbody className="divide-y divide-slate-50">{rows.map(i => (
              <tr key={i.id} className="hover:bg-slate-50"><Td><RowBtn onClick={() => setOpen(i.id)}>{i.invoiceNumber}</RowBtn><span className="block text-xs text-slate-500">{i.title}</span></Td><Td>{i.customerName}</Td><Td right className="font-semibold">{fmtCurrency(i.total)}</Td><Td right hide="hidden sm:table-cell">{i.status === 'voided' ? '—' : fmtCurrency(i.balance)}</Td><Td><Status inv={i} /></Td><Td hide="hidden md:table-cell">{showDay(i.dueDate)}</Td></tr>
            ))}</tbody></table>
        )}
      </Sheet>
      <Pagination page={page} totalPages={p.pages ?? 1} total={p.total ?? 0} limit={LIMIT} onPage={setPage} />
      {open === 'new' ? <InvoicePanel settings={settings} fmtCurrency={fmtCurrency} onClose={() => setOpen(null)} /> : open && <InvoiceView id={open} school={school} settings={settings} may={may} fmtCurrency={fmtCurrency} onClose={() => setOpen(null)} />}
    </div>
  );
}
