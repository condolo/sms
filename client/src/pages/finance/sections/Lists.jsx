/* ============================================================
   Finance → Income → Items and Customers. Neither is ever deleted:
   one no longer used is switched off, and past invoices keep it.
   ============================================================ */
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Package, Plus, Users } from 'lucide-react';
import { finance as financeApi, students as studentsApi } from '@/api/client.js';
import { Pagination } from '@/components/ui/Pagination.jsx';
import { RowSkeleton, EmptyOrError } from '../components/FinancePrimitives.jsx';
import { LIMIT } from '../constants.js';
import { Panel, Field, inputCls, primaryBtn, Sheet, Th, Td, RowBtn, useSave, useDebounced } from '../components/FormParts.jsx';

export const InUse = ({ on, onChange }) => <label className="flex items-center gap-2 text-sm text-slate-700"><input type="checkbox" checked={on} onChange={e => onChange(e.target.checked)} />In use</label>;

/* Something kept in Inventory is picked, not typed again. */
function StockPicker({ value, onPick }) {
  const [q, search, setQ] = useDebounced(250);
  const { data } = useQuery({ queryKey: ['finance', 'stock-pick', search], queryFn: () => financeApi.income.stockItems({ search }), enabled: search.trim().length > 0 && !value });
  const rows = data?.data ?? [];
  if (value) return <div className="flex justify-between bg-slate-50 border border-slate-200 rounded-lg px-3 py-2 text-sm"><span>Linked to a stock item in Inventory</span><RowBtn onClick={() => { setQ(''); onPick(null); }}>Remove</RowBtn></div>;
  return <div className="space-y-1.5"><input aria-label="Find it in Inventory" value={q} onChange={e => setQ(e.target.value)} placeholder="Find it in Inventory" className={inputCls} />{search.trim() && data && !rows.length && <p className="text-xs text-slate-500">Nothing in Inventory with that name that is not already here.</p>}{search.trim() && rows.map(s => <button type="button" key={s.id} onClick={() => onPick(s)} className="block w-full text-left text-sm border border-slate-200 rounded-lg px-3 py-2 hover:bg-slate-50">{s.name} <span className="text-xs text-slate-500">{s.categoryName}</span></button>)}</div>;
}

function ItemPanel({ item, categories, onClose }) {
  const [f, setF] = useState({ stockItemId: item?.stockItemId ?? null, name: item?.name ?? '', description: item?.description ?? '', unitPrice: item ? String(item.unitPrice) : '', categoryId: item?.categoryId ?? '', active: item?.active !== false });
  const set = (k, v) => setF(p => ({ ...p, [k]: v }));
  const { save, saving, problem } = useSave(b => (item ? financeApi.income.items.update(item.id, { ...b, version: item._v ?? null }) : financeApi.income.items.create(b)), { said: 'Item saved', done: onClose });
  return (
    <Panel title={item ? 'Change item' : 'New item'} onClose={onClose} saving={saving} problem={problem} saveDisabled={!f.name.trim() || f.unitPrice === ''} onSubmit={() => save({ ...f, name: f.name.trim(), unitPrice: Number(f.unitPrice), categoryId: f.categoryId || null })}>
      <div><p className="text-xs font-medium text-slate-700 mb-1.5">Is it something in stock? (optional)</p><StockPicker value={f.stockItemId} onPick={s => setF(p => ({ ...p, stockItemId: s?.id ?? null, name: s ? s.name : p.name }))} /><p className="text-[11px] text-slate-500 mt-1">Putting it on an invoice does not take it out of stock. Record that in Inventory.</p></div>
      <Field label="Name"><input value={f.name} maxLength={150} onChange={e => set('name', e.target.value)} className={inputCls} placeholder="Hall hire, half day" /></Field>
      <Field label="Usual price" hint="It can be changed on each invoice."><input type="number" min="0" step="0.01" value={f.unitPrice} onChange={e => set('unitPrice', e.target.value)} className={inputCls} /></Field>
      <Field label="Category"><select value={f.categoryId} onChange={e => set('categoryId', e.target.value)} className={inputCls}><option value="">None</option>{categories.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}</select></Field>
      <Field label="Words on the invoice (optional)"><input value={f.description} maxLength={200} onChange={e => set('description', e.target.value)} className={inputCls} /></Field>
      {item && <InUse on={f.active} onChange={v => set('active', v)} />}
    </Panel>
  );
}

function LearnerPicker({ value, onPick }) {
  const [q, search, setQ] = useDebounced(250);
  const { data } = useQuery({ queryKey: ['finance', 'learner-pick', search], queryFn: () => studentsApi.list({ search, limit: 6 }), enabled: search.length > 1 && !value });
  if (value) return <div className="flex justify-between bg-slate-50 border border-slate-200 rounded-lg px-3 py-2 text-sm"><span>{value.name}</span><RowBtn onClick={() => onPick(null)}>Remove</RowBtn></div>;
  return <div className="space-y-1.5"><input aria-label="Find a learner" value={q} onChange={e => setQ(e.target.value)} placeholder="Find a learner" className={inputCls} />{search.length > 1 && (data?.data ?? []).map(s => <button type="button" key={s.id ?? s._id} onClick={() => onPick({ id: s.id ?? s._id, name: `${s.firstName} ${s.lastName}` })} className="block w-full text-left text-sm border border-slate-200 rounded-lg px-3 py-2 hover:bg-slate-50">{s.firstName} {s.lastName} <span className="text-xs text-slate-500">{s.className}</span></button>)}</div>;
}

/* A parent the school already has is picked, not typed again. */
function ParentPicker({ start, value, onPick, onUse }) {
  const [q, search, setQ] = useDebounced(250, start);
  const on = search.trim().length > 1 && !value;
  const { data, isError } = useQuery({ queryKey: ['finance', 'parent-pick', search], queryFn: () => financeApi.income.parents({ search }), enabled: on });
  const rows = data?.data ?? [];
  if (value) return <div className="flex justify-between bg-slate-50 border border-slate-200 rounded-lg px-3 py-2 text-sm"><span>{value.name}</span><RowBtn onClick={() => { setQ(''); onPick(null); }}>Choose another</RowBtn></div>;
  return (
    <div className="space-y-1.5">
      <input aria-label="Find a parent" value={q} onChange={e => setQ(e.target.value)} placeholder="Parent or child's name, phone or email" className={inputCls} />
      {on && isError && <p className="text-xs text-slate-500">Parents could not be searched. You can still type the details below.</p>}
      {on && data && !rows.length && <p className="text-xs text-slate-500">No parent found. Type the details below.</p>}
      {on && rows.map((p, n) => (
        <button type="button" key={n} disabled={p.customer && (!onUse || !p.customer.active)} onClick={() => (p.customer ? onUse(p.customer) : onPick(p))} className="block w-full text-left text-sm border border-slate-200 rounded-lg px-3 py-2 hover:bg-slate-50 disabled:opacity-60 disabled:hover:bg-white">
          {p.name} <span className="text-xs text-slate-500">{p.phone || p.email}</span>
          <span className="block text-xs text-slate-500">Parent of {p.children.map(c => `${c.name}${c.className ? ` (${c.className})` : ''}`).join(', ')}</span>
          {p.customer && <span className="block text-xs text-slate-700">{!p.customer.active ? 'Already a customer, but not in use' : onUse ? 'Already a customer. Choose to use it.' : 'Already a customer'}</span>}
        </button>
      ))}
      {on && rows.length === 10 && <p className="text-xs text-slate-500">These are the first 10. Type more to narrow it down.</p>}
    </div>
  );
}

export function CustomerPanel({ customer, start = '', onClose, onSaved }) {
  const [f, setF] = useState(Object.fromEntries(['name', 'phone', 'email', 'address', 'notes'].map(k => [k, customer?.[k] ?? (k === 'name' ? start : '')])));
  const [active, setActive] = useState(customer?.active !== false);
  const [learner, setLearner] = useState(customer?.studentId ? { id: customer.studentId, name: customer.studentName } : null);
  const [parent, setParent] = useState(null);
  const pickParent = p => { setParent(p); if (p) setF(x => ({ ...x, name: p.name, phone: p.phone, email: p.email })); else setLearner(null); };
  const { save, saving, problem } = useSave(b => (customer ? financeApi.income.customers.update(customer.id, { ...b, version: customer._v ?? null }) : financeApi.income.customers.create(b)), { said: 'Customer saved', done: r => (onSaved ? onSaved(r.data) : onClose()) });
  const input = (k, label, extra = {}) => <Field label={label}><input value={f[k]} onChange={e => setF(p => ({ ...p, [k]: e.target.value }))} className={inputCls} {...extra} /></Field>;
  return (
    <Panel title={customer ? 'Change customer' : 'New customer'} onClose={onClose} saving={saving} problem={problem} saveDisabled={!f.name.trim()} onSubmit={() => save({ ...f, name: f.name.trim(), studentId: learner?.id ?? null, active })}>
      {!customer && <div><p className="text-xs font-medium text-slate-700 mb-1.5">Is it a parent already in Msingi? (optional)</p><ParentPicker start={start} value={parent} onPick={pickParent} onUse={onSaved} /></div>}
      {input('name', 'Name', { maxLength: 150, placeholder: 'Person, club or company' })}
      {input('phone', 'Phone (optional)', { maxLength: 40 })}
      {input('email', 'Email (optional)', { type: 'email', maxLength: 200 })}
      {input('address', 'Address (optional)', { maxLength: 300 })}
      <div><p className="text-xs font-medium text-slate-700 mb-1.5">Learner this is for (optional)</p>{parent && !learner && <div className="flex flex-wrap gap-1.5 mb-1.5">{parent.children.map(c => <button type="button" key={c.id} onClick={() => setLearner(c)} className="text-xs border border-slate-200 rounded-full px-3 py-1.5 hover:border-slate-400">{c.name}</button>)}</div>}<LearnerPicker value={learner} onPick={setLearner} /><p className="text-[11px] text-slate-500 mt-1">Printed on the invoice. It does not show on the learner's fees, report card or parent portal.</p></div>
      {input('notes', 'Private note (optional)', { maxLength: 500 })}
      {customer && <InUse on={active} onChange={setActive} />}
    </Panel>
  );
}

/** A list the school keeps: search, page, add, change, switch off. */
export function List({ kind, empty, Icon, add, api, head, row, may, panel }) {
  const [q, search, setQ] = useDebounced();
  const [page, setPage] = useState(1);
  const [all, setAll] = useState(false);
  const [open, setOpen] = useState(null);
  const { data, isLoading, isError, error, refetch } = useQuery({ queryKey: ['finance', kind, { page, search, all }], queryFn: () => api.list({ page, limit: LIMIT, ...(search ? { search } : {}), ...(all ? { all: 1 } : {}) }), placeholderData: p => p });
  const rows = data?.data ?? [], p = data?.pagination ?? {};
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <input aria-label="Search" placeholder="Search" value={q} onChange={e => { setQ(e.target.value); setPage(1); }} className={`${inputCls} !w-auto flex-1 max-w-sm`} />
        <label className="flex items-center gap-2 text-sm text-slate-600"><input type="checkbox" checked={all} onChange={e => { setAll(e.target.checked); setPage(1); }} />Include not in use</label>
        {may.create && <button type="button" onClick={() => setOpen('new')} className={`${primaryBtn} ml-auto`}><Plus size={15} />{add}</button>}
      </div>
      <Sheet>
        {isLoading ? <RowSkeleton count={4} /> : isError ? <EmptyOrError msg={error?.message} onRetry={refetch} /> : !rows.length ? <EmptyOrError icon={<Icon size={26} className="opacity-40" />} msg={search ? 'Nothing found' : empty} /> : (
          <table className="w-full"><thead className="bg-slate-50 border-b border-slate-100"><tr>{head}<Th /></tr></thead><tbody className="divide-y divide-slate-50">{rows.map(r => <tr key={r.id} className={r.active === false ? 'opacity-60' : ''}>{row(r)}<Td right>{r.active === false && <span className="text-xs text-slate-500 mr-3">Not in use</span>}{may.update && <RowBtn onClick={() => setOpen(r)}>Change</RowBtn>}</Td></tr>)}</tbody></table>
        )}
      </Sheet>
      <Pagination page={page} totalPages={p.pages ?? 1} total={p.total ?? 0} limit={LIMIT} onPage={setPage} />
      {open && panel(open === 'new' ? undefined : open, () => setOpen(null))}
    </div>
  );
}

export function ItemsTab({ settings, may, fmtCurrency }) {
  const cats = settings?.categories ?? [];
  return <List kind="items" may={may} Icon={Package} add="New item" empty="No items yet. Save the things you charge for often, with their usual price." api={financeApi.income.items}
    head={<><Th>Item</Th><Th hide="hidden sm:table-cell">Category</Th><Th right>Usual price</Th></>}
    row={r => <><Td className="font-medium">{r.name}</Td><Td hide="hidden sm:table-cell">{cats.find(c => c.id === r.categoryId)?.name ?? '—'}</Td><Td right>{fmtCurrency(r.unitPrice)}</Td></>}
    panel={(record, onClose) => <ItemPanel item={record} categories={cats.filter(c => c.active !== false || c.id === record?.categoryId)} onClose={onClose} />} />;
}

export function CustomersTab({ may }) {
  return <List kind="customers" may={may} Icon={Users} add="New customer" empty="No customers yet. Add the people and groups the school sends extra invoices to." api={financeApi.income.customers}
    head={<><Th>Customer</Th><Th hide="hidden sm:table-cell">Phone</Th><Th hide="hidden md:table-cell">Email</Th></>}
    row={r => <><Td className="font-medium">{r.name}{r.studentName && <span className="block text-xs font-normal text-slate-500">For {r.studentName}</span>}</Td><Td hide="hidden sm:table-cell">{r.phone || '—'}</Td><Td hide="hidden md:table-cell">{r.email || '—'}</Td></>}
    panel={(record, onClose) => <CustomerPanel customer={record} onClose={onClose} />} />;
}
