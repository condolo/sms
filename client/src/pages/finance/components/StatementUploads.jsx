/* Accounts → Statements: files uploaded for an account, and the lines of one of
   them to look through and confirm, one, several, or all that are ready. */
import { useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, CheckCircle2, FileUp, Landmark, Loader2, Upload } from 'lucide-react';
import { finance as financeApi } from '@/api/client.js';
import { Pagination } from '@/components/ui/Pagination.jsx';
import { RowSkeleton, EmptyOrError } from './FinancePrimitives.jsx';
import { Panel, Field, Problem, Sheet, Th, Td, RowBtn, inputCls, primaryBtn, plainBtn, showDay, useSave } from './FormParts.jsx';
import { TemplateButton, UploadPanel } from './StatementFile.jsx';
import StatementSort from './StatementSort.jsx';

const LIMIT = 20, SHOW = 100;
const STATES = [['ready', 'Ready'], ['check', 'To check'], ['open', 'To choose'], ['waiting', 'Waiting for approval'], ['done', 'Confirmed'], ['left_out', 'Left out']];
const stateOf = l => (l.status !== 'draft' ? l.status : l.waiting ? 'waiting' : l.ready ? 'ready' : l.plan ? 'check' : 'open');
const GROUPS = { match: 'Already recorded, only ticked off', fee: 'School fees', invoice: 'Payments of extra invoices', other: 'Other income', bill: 'Payments of bills', expense: 'New expenses', transfer: 'Moved between accounts' };

function ReasonPanel({ title, about, label, run, said, onClose, onDone = onClose }) {
  const [reason, setReason] = useState('');
  const { save, saving, problem } = useSave(() => run(reason.trim()), { said, done: onDone });
  return <Panel title={title} onClose={onClose} saving={saving} problem={problem} saveLabel={label} saveDisabled={reason.trim().length < 3} onSubmit={() => save()}><p className="text-sm text-slate-600">{about}</p><Field label="Reason"><textarea rows={2} maxLength={300} value={reason} onChange={e => setReason(e.target.value)} className={inputCls} /></Field></Panel>;
}

/* Sends the lines one after the other, so one that is refused does not stop the rest. */
function ConfirmPanel({ lines, statementId, fmtCurrency, onClose }) {
  const qc = useQueryClient();
  const [done, setDone] = useState(null), [failed, setFailed] = useState([]), [over, setOver] = useState(false);
  const groups = Object.entries(GROUPS).map(([k, label]) => [label, lines.filter(l => l.plan.do === k)]).filter(([, g]) => g.length);
  const run = async () => {
    const bad = []; let n = 0;
    const tell = (l, err) => bad.push({ id: l.id, text: l.text || l.reference || showDay(l.date), why: err?.message || 'Not saved' });
    setDone(0);
    const matches = lines.filter(l => l.plan.do === 'match'), rest = lines.filter(l => l.plan.do !== 'match');
    for (let i = 0; i < matches.length; i += 100) {
      const some = matches.slice(i, i + 100);
      try { await financeApi.statements.match(statementId, { lines: some.map(l => ({ id: l.id, v: l.v, keys: l.plan.keys })) }); } catch {
        // One of them was refused, so nothing of this group was saved. Find which.
        for (const l of some) try { await financeApi.statements.confirm(l.id, { v: l.v, plan: { do: 'match', keys: l.plan.keys } }); } catch (err) { tell(l, err); }
      }
      setDone(n += some.length);
    }
    for (const l of rest) { try { await financeApi.statements.confirm(l.id, { v: l.v, plan: l.plan }); } catch (err) { tell(l, err); } setDone(++n); }
    setFailed(bad); setOver(true);
    qc.invalidateQueries({ queryKey: ['finance'] });
  };
  const busy = done !== null && !over;
  return (
    <Panel title={over ? 'Finished' : `Confirm ${lines.length} ${lines.length === 1 ? 'line' : 'lines'}`} onClose={busy ? () => {} : onClose} closeLabel={over ? 'Close' : 'Cancel'} saving={busy} saveDisabled={over} saveLabel={over ? 'Done' : 'Confirm'} onSubmit={run}>
      {done === null && (
        <>
          <Sheet><table className="w-full"><tbody className="divide-y divide-slate-50">{groups.map(([label, g]) => <tr key={label}><Td>{label}</Td><Td right>{g.length}</Td><Td right className="font-semibold">{fmtCurrency(g.reduce((s, l) => s + (l.plan.amount ?? l.left), 0))}</Td></tr>)}</tbody></table></Sheet>
          <p className="text-sm text-slate-600">This adds them to the school's books. One added by mistake can be reversed with a reason, never deleted.</p>
          {lines.some(l => l.plan.do === 'fee') && <p className="text-sm text-slate-600">Families get the usual message for each fee payment.</p>}
        </>
      )}
      {busy && <p className="flex items-center gap-2 text-sm text-slate-700"><Loader2 size={15} className="animate-spin" />{done} of {lines.length}. Keep this page open. If it closes, the lines not reached stay in the draft.</p>}
      {over && <p className="text-sm text-slate-800">{lines.length - failed.length} of {lines.length} confirmed.</p>}
      {failed.length > 0 && <div className="text-sm text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2.5"><p className="font-medium">{failed.length} not confirmed, still in the draft</p><ul className="mt-1 space-y-1 text-xs">{failed.map(x => <li key={x.id}>{x.text}: {x.why}</li>)}</ul></div>}
    </Panel>
  );
}

function Review({ id, fmtCurrency, onBack }) {
  const [state, setState] = useState(null), [ticked, setTicked] = useState(new Set()), [show, setShow] = useState(SHOW);
  const [open, setOpen] = useState(null); // { what, lines }
  const { data, isLoading, isError, error, refetch } = useQuery({ queryKey: ['finance', 'upload', id], queryFn: () => financeApi.statements.get(id) });
  const again = useSave(l => financeApi.statements.reopen(l.id, { v: l.v }), { said: 'Back in the draft' });
  const s = data?.data;
  const by = useMemo(() => { const g = Object.fromEntries(STATES.map(([k]) => [k, []])); for (const l of s?.lines ?? []) g[stateOf(l)].push(l); return g; }, [s]);
  if (isLoading) return <RowSkeleton count={6} />;
  if (isError) return <><button type="button" onClick={onBack} className={plainBtn}><ArrowLeft size={14} />All uploads</button><EmptyOrError msg={error?.message} onRetry={refetch} /></>;
  const { may, names } = s, tab = state ?? STATES.find(([k]) => by[k].length)?.[0] ?? 'done';
  const allowed = l => ({ match: may.match, fee: may.fee, invoice: may.income, other: may.income, bill: may.pay, expense: may.expense, transfer: may.transfer }[l.plan?.do]);
  const rows = by[tab], sortable = ['ready', 'check', 'open'].includes(tab);
  const chosen = rows.filter(l => ticked.has(l.id)), ready = by.ready.filter(allowed), confirmable = chosen.filter(l => l.plan && allowed(l));
  const canSort = may.match, close = () => { setOpen(null); setTicked(new Set()); };
  const tick = (ids, on) => setTicked(p => { const n = new Set(p); ids.forEach(i => (on ? n.add(i) : n.delete(i))); return n; });
  const untouched = s.lines.every(l => l.status === 'draft' && !l.done.length && !l.waiting);
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <button type="button" onClick={onBack} className={plainBtn}><ArrowLeft size={14} />All uploads</button>
        <div className="flex-1 min-w-[12rem]"><p className="text-sm font-semibold text-slate-900 break-all">{s.fileName}</p><p className="text-xs text-slate-500">{s.account.name}, {showDay(s.dateFrom)} to {showDay(s.dateTo)}. Uploaded by {names[s.uploadedBy] ?? 'someone who left'} on {showDay(s.createdAt)}</p></div>
        {ready.length > 0 && <button type="button" onClick={() => setOpen({ what: 'confirm', lines: ready })} className={primaryBtn}><CheckCircle2 size={15} />Confirm all {ready.length} ready</button>}
      </div>
      {s.gaps?.length > 0 && <p className="text-sm text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-4 py-3">The running balance did not add up at file row {s.gaps.join(', ')}. A line may be missing there.</p>}
      {s.unreadCount > 0 && <p className="text-sm text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-4 py-3">{s.unreadCount} {s.unreadCount === 1 ? 'row' : 'rows'} of the file could not be read and {s.unreadCount === 1 ? 'is' : 'are'} not here: file row {s.unread.slice(0, 15).map(u => u.row).join(', ')}{s.unreadCount > 15 && ' and more'}.</p>}
      <div className="flex gap-1 overflow-x-auto" role="group" aria-label="Lines to show">{STATES.filter(([k]) => by[k].length || k === tab).map(([k, label]) => (
        <button key={k} type="button" aria-pressed={k === tab} onClick={() => { setState(k); setTicked(new Set()); setShow(SHOW); }} className={`px-3 py-1.5 text-sm rounded-lg whitespace-nowrap border ${k === tab ? 'bg-white border-slate-400 text-slate-900 font-medium' : 'border-transparent text-slate-600 hover:bg-slate-100'}`}>{label} <span className="tabular-nums text-slate-500">{by[k].length}</span></button>
      ))}</div>
      <Problem>{again.problem}</Problem>
      {sortable && chosen.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 bg-white border border-slate-300 rounded-xl px-4 py-3 text-sm sticky top-2 z-10"><span className="mr-auto">{chosen.length} ticked</span>
          {confirmable.length > 0 && <button type="button" onClick={() => setOpen({ what: 'confirm', lines: confirmable })} className={primaryBtn}>Confirm {confirmable.length === chosen.length ? 'ticked' : `the ${confirmable.length} that have an answer`}</button>}
          {canSort && <button type="button" onClick={() => setOpen({ what: 'sort', lines: chosen })} className={plainBtn}>Say what they are</button>}
          {canSort && <button type="button" onClick={() => setOpen({ what: 'out', lines: chosen })} className={plainBtn}>Leave out</button>}
        </div>
      )}
      {sortable && rows.length > 1 && <label className="sm:hidden flex items-center gap-2 text-sm text-slate-600"><input type="checkbox" checked={rows.slice(0, show).every(l => ticked.has(l.id))} onChange={e => tick(rows.slice(0, show).map(l => l.id), e.target.checked)} />Tick all shown</label>}
      <Sheet>
        {!rows.length ? <EmptyOrError icon={<CheckCircle2 size={26} className="opacity-40" />} msg="No lines here" /> : (
          <table className="w-full block sm:table"><thead className="hidden sm:table-header-group bg-slate-50 border-b border-slate-100"><tr>{sortable && <Th><input type="checkbox" aria-label="Tick all shown" checked={rows.slice(0, show).every(l => ticked.has(l.id))} onChange={e => tick(rows.slice(0, show).map(l => l.id), e.target.checked)} /></Th>}<Th>On the statement</Th><Th right>Amount</Th><Th>In Msingi</Th><Th /></tr></thead>
            <tbody className="block sm:table-row-group divide-y divide-slate-100 sm:divide-slate-50">{rows.slice(0, show).map(l => (
              <tr key={l.id} className={`grid ${sortable ? 'grid-cols-[auto_1fr_auto]' : 'grid-cols-[1fr_auto]'} sm:table-row align-top`}>
                {sortable && <Td><input type="checkbox" aria-label={`${l.text || 'Line'}, ${showDay(l.date)}`} checked={ticked.has(l.id)} onChange={e => tick([l.id], e.target.checked)} /></Td>}
                <Td className="min-w-0 sm:min-w-[11rem] break-words">{l.text || 'No details'}<span className="block text-xs text-slate-500">{[showDay(l.date), l.reference].filter(Boolean).join(', ')}</span></Td>
                <Td right className={`whitespace-nowrap font-semibold ${l.amount > 0 ? '!text-emerald-700' : ''}`}>{fmtCurrency(Math.abs(l.amount))}<span className="block text-xs font-normal text-slate-500">{l.amount > 0 ? 'in' : 'out'}</span>{l.done.length > 0 && l.left > 0 && <span className="block text-xs font-normal text-slate-500">{fmtCurrency(l.left)} left</span>}</Td>
                <Td className="col-span-full !pt-0 sm:!pt-3 sm:min-w-[13rem]">
                  {l.done.map(d => <span key={d.key} className="block">{d.text}<span className="block text-xs text-slate-500">{d.how === 'match' ? 'Matched' : 'Added'} by {names[d.by] ?? 'someone who left'}, {showDay(d.at)}</span>{d.changed && <span className="block text-xs text-amber-700">Its amount or date changed since. Check it.</span>}</span>)}
                  {l.plan && <span>{!l.ready && <span className="text-slate-500">Looks like: </span>}{l.plan.text}</span>}
                  {l.waiting && <span>{l.waiting}</span>}
                  {l.status === 'left_out' && <span>{l.reason}<span className="block text-xs text-slate-500">Left out by {names[l.leftOutBy] ?? 'someone who left'}</span></span>}
                  {l.warn && <span className="block text-xs text-amber-700">{l.warn}</span>}
                  {tab === 'open' && !l.warn && !l.done.length && <span className="text-slate-500">{l.near?.length > 1 ? `${l.near.length} records have this amount` : 'No match found'}</span>}
                </Td>
                <Td right className="col-span-full !pt-0 sm:!pt-3"><span className="inline-flex flex-wrap justify-end gap-x-3 gap-y-1">
                  {l.plan && allowed(l) && <RowBtn onClick={() => setOpen({ what: 'confirm', lines: [l] })}>Confirm</RowBtn>}
                  {sortable && canSort && <RowBtn onClick={() => setOpen({ what: 'sort', lines: [l] })}>{l.plan ? 'Change' : 'Choose'}</RowBtn>}
                  {canSort && (l.status === 'left_out' || (l.status === 'done' && l.done.some(d => d.how === 'match'))) && <RowBtn disabled={again.saving} onClick={() => again.save(l)}>{l.status === 'left_out' ? 'Bring back' : 'Undo match'}</RowBtn>}
                </span></Td>
              </tr>))}</tbody></table>
        )}
      </Sheet>
      {rows.length > show && <button type="button" onClick={() => setShow(n => n + SHOW)} className={plainBtn}>Show {Math.min(SHOW, rows.length - show)} more of {rows.length}</button>}
      {may.upload && untouched && <RowBtn onClick={() => setOpen({ what: 'remove' })}>Wrong file? Remove this upload</RowBtn>}

      {open?.what === 'sort' && <StatementSort lines={open.lines} statementId={id} account={s.account} may={may} fmtCurrency={fmtCurrency} onClose={close} />}
      {open?.what === 'confirm' && <ConfirmPanel lines={open.lines} statementId={id} fmtCurrency={fmtCurrency} onClose={close} />}
      {open?.what === 'out' && <ReasonPanel title={`Leave out ${open.lines.length} ${open.lines.length === 1 ? 'line' : 'lines'}`} about="For lines that should not be added, such as a payment the bank reversed itself. They stay listed here with the reason, and you can bring them back." label="Leave out" said="Left out" run={reason => financeApi.statements.leaveOut(id, { lines: open.lines.map(l => ({ id: l.id, v: l.v })), reason })} onClose={close} />}
      {open?.what === 'remove' && <ReasonPanel title="Remove this upload" about="For a wrong file or the wrong account. Nothing was confirmed from it, so no balance changes, and the same file can be uploaded again." label="Remove upload" said="Upload removed" run={reason => financeApi.statements.remove(id, { reason })} onClose={close} onDone={onBack} />}
    </div>
  );
}

export default function StatementUploads({ accounts, may, fmtCurrency }) {
  const usable = accounts.filter(a => a.active !== false);
  const [accountId, setAccountId] = useState(''), [page, setPage] = useState(1), [open, setOpen] = useState(null), [adding, setAdding] = useState(false);
  const account = accounts.find(a => a.id === accountId) ?? usable[0] ?? accounts[0];
  const { data, isLoading, isError, error, refetch } = useQuery({ queryKey: ['finance', 'uploads', account?.id, page], queryFn: () => financeApi.accounts.uploads.list(account.id, { page, limit: LIMIT }), enabled: !!account && !open });
  if (!account) return <EmptyOrError icon={<Landmark size={26} className="opacity-40" />} msg="Add an account under Balances first" />;
  if (open) return <Review id={open} fmtCurrency={fmtCurrency} onBack={() => setOpen(null)} />;
  const rows = data?.data ?? [], p = data?.pagination ?? {};
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-3">
        <Field label="Account"><select value={account.id} onChange={e => { setAccountId(e.target.value); setPage(1); }} className={`${inputCls} !w-auto`}>{accounts.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}</select></Field>
        {may.create && <div className="flex flex-wrap gap-2 sm:ml-auto"><TemplateButton /><button type="button" disabled={account.active === false} onClick={() => setAdding(true)} className={primaryBtn}><Upload size={15} />Upload statement</button></div>}
      </div>
      <p className="text-sm text-slate-600 max-w-3xl">Upload a CSV statement from the bank or M-Pesa. Msingi finds what is recorded already and lists the rest for you to confirm. Nothing changes until you do.</p>
      <Sheet>
        {isLoading ? <RowSkeleton count={3} /> : isError ? <EmptyOrError msg={error?.message} onRetry={refetch} /> : !rows.length ? <EmptyOrError icon={<FileUp size={26} className="opacity-40" />} msg={`No statement uploaded for ${account.name} yet`} /> : (
          <table className="w-full"><thead className="bg-slate-50 border-b border-slate-100"><tr><Th>Statement</Th><Th hide="hidden sm:table-cell">Uploaded</Th><Th right>To sort</Th><Th right hide="hidden sm:table-cell">Confirmed</Th><Th right hide="hidden md:table-cell">Left out</Th><Th /></tr></thead>
            <tbody className="divide-y divide-slate-50">{rows.map(u => (
              <tr key={u.id}><Td><span className="font-medium">{showDay(u.dateFrom)} to {showDay(u.dateTo)}</span><span className="block text-xs text-slate-500 break-all">{u.fileName}</span></Td><Td hide="hidden sm:table-cell">{showDay(u.createdAt)}<span className="block text-xs text-slate-500">{u.uploadedByName}</span></Td><Td right className={u.toSort ? 'font-semibold !text-amber-700' : ''}>{u.toSort}</Td><Td right hide="hidden sm:table-cell">{u.done}</Td><Td right hide="hidden md:table-cell">{u.leftOut}</Td><Td right><RowBtn onClick={() => setOpen(u.id)}>Open</RowBtn></Td></tr>
            ))}</tbody></table>
        )}
      </Sheet>
      <Pagination page={page} totalPages={p.pages ?? 1} total={p.total ?? 0} limit={LIMIT} onPage={setPage} />
      {adding && <UploadPanel account={account} fmtCurrency={fmtCurrency} onClose={() => setAdding(false)} onDone={u => { setAdding(false); setOpen(u.id); }} />}
    </div>
  );
}
