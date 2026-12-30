/* ============================================================
   Finance → Accounts: what is in each bank, cash and M-Pesa account.
   Balances are worked out from what was recorded, never typed over.
   ============================================================ */
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { FileUp, ArrowLeftRight, Landmark, Plus, Smartphone, ListChecks } from 'lucide-react';
import AccountStatement from '../components/AccountStatement.jsx';
import StatementUploads from '../components/StatementUploads.jsx';
import { finance as financeApi } from '@/api/client.js';
import useAuthStore from '@/store/auth.js';
import { hasFinanceRow, isFinanceAdmin } from '@/config/financeSections.js';
import { Pagination } from '@/components/ui/Pagination.jsx';
import { SectionFrame, useSubTab } from '../components/SubTabs.jsx';
import { RowSkeleton, EmptyOrError } from '../components/FinancePrimitives.jsx';
import UnmatchedMpesa from '../components/UnmatchedMpesa.jsx';
import { LIMIT } from '../constants.js';
import { Panel, Field, inputCls, primaryBtn, plainBtn, Sheet, Th, Td, RowBtn, localDay, showDay, methodLabel, METHOD_LABELS, useSave, badAmount } from '../components/FormParts.jsx';

const TYPES = { bank: 'Bank', cash: 'Cash', mobile: 'Mobile money', other: 'Other' };

function AccountPanel({ account, onClose }) {
  const [f, setF] = useState({ name: account?.name ?? '', type: account?.type ?? 'bank', openingBalance: account ? String(account.openingBalance) : '', openingDate: account?.openingDate ?? localDay(), active: account?.active !== false });
  const set = (k, v) => setF(p => ({ ...p, [k]: v }));
  const { save, saving, problem } = useSave(b => (account ? financeApi.accounts.update(account.id, { ...b, version: account._v ?? null }) : financeApi.accounts.create(b)), { said: 'Account saved', done: onClose });
  return (
    <Panel title={account ? 'Change account' : 'New account'} onClose={onClose} saving={saving} problem={problem} saveDisabled={!f.name.trim() || f.openingBalance === ''} onSubmit={() => save({ ...f, name: f.name.trim(), openingBalance: Number(f.openingBalance) })}>
      <Field label="Name"><input value={f.name} maxLength={150} onChange={e => set('name', e.target.value)} className={inputCls} placeholder="Main bank account" /></Field>
      <Field label="Kind"><select value={f.type} onChange={e => set('type', e.target.value)} className={inputCls}>{Object.entries(TYPES).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></Field>
      <Field label="Start counting from"><input type="date" required max={localDay()} value={f.openingDate} onChange={e => set('openingDate', e.target.value)} className={inputCls} /></Field>
      <Field label="What was in it at the start of that day" hint="Money received and spent from that day on is counted. Anything earlier is taken to be in it already."><input type="number" step="0.01" value={f.openingBalance} onChange={e => set('openingBalance', e.target.value)} className={inputCls} /></Field>
      {account && <label className="flex items-center gap-2 text-sm text-slate-700"><input type="checkbox" checked={f.active} onChange={e => set('active', e.target.checked)} />In use</label>}
    </Panel>
  );
}

function RulePanel({ method, now, accounts, version, onClose }) {
  const [accountId, setAccountId] = useState(now ?? '');
  const [from, setFrom] = useState(now ? localDay() : accounts.map(a => a.openingDate).sort()[0] ?? localDay());
  const { save, saving, problem } = useSave(b => financeApi.accounts.methodRule(b), { said: 'Saved', done: onClose });
  return (
    <Panel title={`Where ${methodLabel(method)} money goes`} onClose={onClose} saving={saving} problem={problem} onSubmit={() => save({ method, accountId: accountId || null, from, version })}>
      <Field label="Account"><select value={accountId} onChange={e => setAccountId(e.target.value)} className={inputCls}><option value="">None</option>{accounts.filter(a => a.active !== false).map(a => <option key={a.id} value={a.id}>{a.name}</option>)}</select></Field>
      <Field label="From" hint="Money received before this day stays where it was."><input type="date" required max={localDay()} value={from} onChange={e => setFrom(e.target.value)} className={inputCls} /></Field>
    </Panel>
  );
}

function Balances({ may, fmtCurrency }) {
  const [open, setOpen] = useState(null);
  const { data, isLoading, isError, error, refetch } = useQuery({ queryKey: ['finance', 'accounts'], queryFn: () => financeApi.accounts.list() });
  if (isLoading) return <RowSkeleton count={3} />;
  if (isError) return <EmptyOrError msg={error?.message} onRetry={refetch} />;
  const { accounts, methodRules, notInAccount: loose, spentNotInAccount: spentLoose, total, version } = data.data;
  const today = localDay();
  const ruleFor = m => methodRules.filter(r => r.method === m && r.from <= today).sort((a, b) => b.from.localeCompare(a.from))[0];
  const close = () => setOpen(null);
  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div><p className="text-xs text-slate-500">In all accounts</p><p className="text-2xl font-semibold text-slate-900 tabular-nums">{fmtCurrency(total)}</p></div>
        {may.create && <button type="button" onClick={() => setOpen({ account: null })} className={primaryBtn}><Plus size={15} />New account</button>}
      </div>
      <Sheet>
        {!accounts.length ? <EmptyOrError icon={<Landmark size={26} className="opacity-40" />} msg="No accounts yet. Add the bank, cash and M-Pesa accounts the school uses." /> : (
          <table className="w-full"><thead className="bg-slate-50 border-b border-slate-100"><tr><Th>Account</Th><Th right hide="hidden md:table-cell">At the start</Th><Th right hide="hidden sm:table-cell">Received</Th><Th right hide="hidden sm:table-cell">Spent</Th><Th right hide="hidden md:table-cell">Moved</Th><Th right>Balance</Th><Th /></tr></thead>
            <tbody className="divide-y divide-slate-50">{accounts.map(a => (
              <tr key={a.id} className={a.active === false ? 'opacity-60' : ''}><Td className="font-medium">{a.name}<span className="block text-xs font-normal text-slate-500">{TYPES[a.type]}, since {showDay(a.openingDate)}{a.active === false && ', not in use'}</span></Td><Td right hide="hidden md:table-cell">{fmtCurrency(a.openingBalance)}</Td><Td right hide="hidden sm:table-cell">{fmtCurrency(a.received)}</Td><Td right hide="hidden sm:table-cell">{fmtCurrency(a.spent)}</Td><Td right hide="hidden md:table-cell">{fmtCurrency(a.movedIn - a.movedOut)}</Td><Td right className="font-semibold">{fmtCurrency(a.balance)}</Td><Td right>{may.update && <RowBtn onClick={() => setOpen({ account: a })}>Change</RowBtn>}</Td></tr>
            ))}</tbody></table>
        )}
      </Sheet>
      {accounts.length > 0 && (
        <>
          {loose.count > 0 && <p className="text-sm text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-4 py-3">{fmtCurrency(loose.amount)} is not in an account: {Object.entries(loose.byMethod).map(([m, n]) => `${methodLabel(m)} ${fmtCurrency(n)}`).join(', ')}. Choose where each goes below.</p>}
          {spentLoose.count > 0 && <p className="text-sm text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-4 py-3">{fmtCurrency(spentLoose.amount)} was paid out without naming an account, so it did not come off any balance.</p>}
          <section><h2 className="text-sm font-semibold text-slate-800 mb-2">Where each kind of payment received goes</h2>
            <Sheet><table className="w-full"><tbody className="divide-y divide-slate-50">{Object.keys(METHOD_LABELS).map(m => { const r = ruleFor(m), acc = r && accounts.find(a => a.id === r.accountId); return (
              <tr key={m}><Td className="font-medium">{methodLabel(m)}</Td><Td>{acc ? <>{acc.name}<span className="text-xs text-slate-500"> since {showDay(r.from)}</span></> : <span className="text-slate-500">No account</span>}</Td><Td right>{may.update && <RowBtn onClick={() => setOpen({ method: m, now: acc?.id })}>Change</RowBtn>}</Td></tr>); })}</tbody></table></Sheet>
          </section>
        </>
      )}
      {open && 'account' in open && <AccountPanel account={open.account} onClose={close} />}
      {open?.method && <RulePanel method={open.method} now={open.now} accounts={accounts} version={version} onClose={close} />}
    </div>
  );
}

function TransferPanel({ accounts, onClose }) {
  const [f, setF] = useState({ fromAccountId: '', toAccountId: '', amount: '', date: localDay(), reference: '' });
  const set = (k, v) => setF(p => ({ ...p, [k]: v }));
  const { save, saving, problem } = useSave(b => financeApi.transfers.create(b), { said: 'Transfer recorded', done: onClose });
  const pick = (k, label) => <Field label={label}><select value={f[k]} onChange={e => set(k, e.target.value)} className={inputCls}><option value="">Choose</option>{accounts.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}</select></Field>;
  return (
    <Panel title="Record a transfer" onClose={onClose} saving={saving} problem={problem} saveLabel="Record transfer" saveDisabled={badAmount(f.amount) || !f.fromAccountId || !f.toAccountId || f.fromAccountId === f.toAccountId} onSubmit={() => save({ ...f, amount: Number(f.amount) })}>
      <p className="text-sm text-slate-600">For money the school already moved between its own accounts, such as banking cash. This records it here; it does not move money.</p>
      {pick('fromAccountId', 'From')}{pick('toAccountId', 'To')}
      <div className="grid grid-cols-2 gap-4"><Field label="Amount"><input type="number" min="0.01" step="0.01" value={f.amount} onChange={e => set('amount', e.target.value)} className={inputCls} /></Field><Field label="Date"><input type="date" required max={localDay()} value={f.date} onChange={e => set('date', e.target.value)} className={inputCls} /></Field></div>
      <Field label="Reference (optional)"><input value={f.reference} maxLength={100} onChange={e => set('reference', e.target.value)} className={inputCls} /></Field>
    </Panel>
  );
}

function CancelPanel({ transfer, onClose }) {
  const [reason, setReason] = useState('');
  const { save, saving, problem } = useSave(() => financeApi.transfers.cancel(transfer.id, reason.trim()), { said: 'Transfer cancelled', done: onClose });
  return <Panel title="Cancel transfer" onClose={onClose} saving={saving} problem={problem} saveLabel="Cancel transfer" saveDisabled={reason.trim().length < 3} onSubmit={() => save()}><p className="text-sm text-slate-600">It stays on record, marked cancelled, and no longer changes the balances.</p><Field label="Reason"><textarea rows={2} maxLength={300} value={reason} onChange={e => setReason(e.target.value)} className={inputCls} /></Field></Panel>;
}

function Transfers({ may, fmtCurrency }) {
  const [page, setPage] = useState(1);
  const [open, setOpen] = useState(null);
  const { data, isLoading, isError, error, refetch } = useQuery({ queryKey: ['finance', 'transfers', page], queryFn: () => financeApi.transfers.list({ page, limit: LIMIT }), placeholderData: p => p });
  const { data: opts } = useQuery({ queryKey: ['finance', 'account-options'], queryFn: () => financeApi.accounts.options() });
  const rows = data?.data ?? [], p = data?.pagination ?? {}, accounts = opts?.data ?? [];
  return (
    <div className="space-y-4">
      <div className="flex justify-end">{may.create && <button type="button" disabled={accounts.length < 2} title={accounts.length < 2 ? 'Add two accounts first' : undefined} onClick={() => setOpen('new')} className={primaryBtn}><Plus size={15} />Record a transfer</button>}</div>
      <Sheet>
        {isLoading ? <RowSkeleton count={4} /> : isError ? <EmptyOrError msg={error?.message} onRetry={refetch} /> : !rows.length ? <EmptyOrError icon={<ArrowLeftRight size={26} className="opacity-40" />} msg="No transfers yet" /> : (
          <table className="w-full"><thead className="bg-slate-50 border-b border-slate-100"><tr><Th>Date</Th><Th>From</Th><Th>To</Th><Th right>Amount</Th><Th /></tr></thead>
            <tbody className="divide-y divide-slate-50">{rows.map(t => <tr key={t.id} className={t.cancelledAt ? 'opacity-60' : ''}><Td>{showDay(t.date)}<span className="block text-xs text-slate-500">{t.reference}</span></Td><Td>{t.fromName}</Td><Td>{t.toName}</Td><Td right className={`font-semibold ${t.cancelledAt ? 'line-through' : ''}`}>{fmtCurrency(t.amount)}</Td><Td right>{t.cancelledAt ? <span className="text-xs text-slate-600">Cancelled: {t.cancelReason}</span> : may.delete && <RowBtn onClick={() => setOpen(t)}>Cancel</RowBtn>}</Td></tr>)}</tbody></table>
        )}
      </Sheet>
      <Pagination page={page} totalPages={p.pages ?? 1} total={p.total ?? 0} limit={LIMIT} onPage={setPage} />
      {open === 'new' ? <TransferPanel accounts={accounts} onClose={() => setOpen(null)} /> : open && <CancelPanel transfer={open} onClose={() => setOpen(null)} />}
    </div>
  );
}

function WithAccounts({ Show, ...props }) {
  const { data, isLoading, isError, error, refetch } = useQuery({ queryKey: ['finance', 'accounts'], queryFn: () => financeApi.accounts.list() });
  if (isLoading) return <RowSkeleton count={4} />;
  if (isError) return <EmptyOrError msg={error?.message} onRetry={refetch} />;
  return <Show accounts={data.data.accounts} {...props} />;
}

export default function AccountsSection({ fmtCurrency }) {
  const user = useAuthStore(s => s.session?.user);
  const can = useAuthStore(s => s.can);
  const admin = isFinanceAdmin(user);
  const may = Object.fromEntries(['create', 'update', 'delete'].map(a => [a, hasFinanceRow(user, 'accounts', a)]));
  const tabs = [{ id: 'balances', label: 'Balances', Icon: Landmark }, { id: 'transfers', label: 'Transfers', Icon: ArrowLeftRight }, { id: 'uploads', label: 'Statements', Icon: FileUp }, { id: 'statement', label: 'Bank matching', Icon: ListChecks }, ...(admin || can('finance', 'read', 'payments') ? [{ id: 'matching', label: 'Unmatched M-Pesa', Icon: Smartphone }] : [])];
  const [tab, pick] = useSubTab(tabs);
  return (
    <SectionFrame title="Accounts" about="What is in each bank, cash and M-Pesa account" tabs={tabs} tab={tab} onPick={pick}>
      {tab === 'balances'  && <Balances may={may} fmtCurrency={fmtCurrency} />}
      {tab === 'transfers' && <Transfers may={may} fmtCurrency={fmtCurrency} />}
      {tab === 'uploads'   && <WithAccounts Show={StatementUploads} may={may} fmtCurrency={fmtCurrency} />}
      {tab === 'statement' && <WithAccounts Show={AccountStatement} may={may} fmtCurrency={fmtCurrency} />}
      {tab === 'matching'  && <UnmatchedMpesa fmtCurrency={fmtCurrency} canFees={admin || can('finance', 'create', 'record_payment')} canIncome={hasFinanceRow(user, 'income', 'create')} />}
    </SectionFrame>
  );
}
