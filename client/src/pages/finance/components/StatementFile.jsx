/* Accounts → Statements: choosing a CSV file, checking how it was read, and keeping
   it as a draft. Nothing here changes a balance. */
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Download, FileUp, Loader2 } from 'lucide-react';
import { finance as financeApi } from '@/api/client.js';
import { downloadCsv } from '@/utils/csv.js';
import { Panel, Field, Problem, Sheet, Th, Td, inputCls, plainBtn, showDay, useSave } from './FormParts.jsx';

const COLUMNS = [['date', 'Date'], ['text', 'Details'], ['reference', 'Reference'], ['in', 'Money in'], ['out', 'Money out'], ['amount', 'One amount, minus for money out'], ['balance', 'Balance'], ['number', 'Admission or invoice number'], ['category', 'Category'], ['status', 'Status']];

const day = n => new Date(Date.now() - n * 864e5).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }).replace(/ /g, '-');

export function TemplateButton() {
  const { data: income } = useQuery({ queryKey: ['finance', 'income-settings'], queryFn: () => financeApi.income.settings.get(), retry: false });
  const { data: spending } = useQuery({ queryKey: ['finance', 'expense-settings'], queryFn: () => financeApi.expenses.settings.get(), retry: false });
  const names = d => (d?.data?.categories ?? []).filter(c => c.active !== false).map(c => c.name).join(' / ');
  const get = () => downloadCsv('msingi-statement-template.csv', [
    ['Fill in one row for each line of the bank or M-Pesa statement, below the headings. Save it as CSV, then upload it.'],
    ['Date and Details are needed. Put the amount under Money in or Money out, not both. The other columns can stay empty.'],
    ['Balance lets Msingi check that no line is missing. Rows that start with EXAMPLE are never uploaded.'],
    ...(names(income) ? [[`Categories for money in: ${names(income)}`]] : []),
    ...(names(spending) ? [[`Categories for money out: ${names(spending)}`]] : []),
    [],
    ['Date', 'Details', 'Reference', 'Money in', 'Money out', 'Balance', 'Admission or invoice number', 'Category'],
    [day(2), 'EXAMPLE school fees by bank transfer', 'FT26001ABC', 15000, '', 115000, 'ADM-001', ''],
    [day(1), 'EXAMPLE bank charges', 'CHG0012', '', 350, 114650, '', 'Bank and M-Pesa charges'],
  ]);
  return <button type="button" onClick={get} className={plainBtn}><Download size={15} />Download template</button>;
}

/* Excel on Windows does not always save UTF-8. */
async function readText(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { return new TextDecoder('windows-1252').decode(bytes); }
}

const Say = ({ children, tone = 'amber' }) => <p className={`text-sm rounded-lg border px-3 py-2.5 ${tone === 'amber' ? 'text-amber-800 bg-amber-50 border-amber-200' : 'text-emerald-800 bg-emerald-50 border-emerald-200'}`}>{children}</p>;
const lines = n => `${n} ${n === 1 ? 'line' : 'lines'}`;

export function UploadPanel({ account, fmtCurrency, onClose, onDone }) {
  const [file, setFile] = useState(null); // { fileName, csv }
  const [columns, setColumns] = useState(null);
  const [order, setOrder] = useState(null);
  const [matching, setMatching] = useState(false);
  const [broken, setBroken] = useState(null);
  const body = file && { ...file, ...(columns ? { columns } : {}), ...(order ? { order } : {}) };
  const { data, isFetching, error } = useQuery({
    queryKey: ['finance', 'statement-check', account.id, file?.stamp, columns, order], enabled: !!file, retry: false, gcTime: 0, placeholderData: p => p,
    queryFn: () => financeApi.accounts.uploads.check(account.id, { ...body, stamp: undefined }),
  });
  const { save, saving, problem } = useSave(b => financeApi.accounts.uploads.create(account.id, b), { said: 'Uploaded as a draft', done: r => onDone(r.data) });
  const choose = async e => {
    const f = e.target.files?.[0];
    if (!f) return;
    setColumns(null); setOrder(null); setMatching(false); setBroken(null); setFile(null);
    if (f.size > 3_000_000) return setBroken('This file is too large. Upload one month at a time');
    try { setFile({ fileName: f.name.slice(0, 200), csv: await readText(f), stamp: Date.now() }); } catch { setBroken('This file could not be opened. Choose it again'); }
  };
  const read = file && !error ? data?.data : null, layout = read?.layout, s = read?.summary;
  const pick = (k, v) => setColumns({ ...layout.columns, [k]: v === '' ? null : Number(v) });
  const showColumns = layout && (matching || read.needs || layout.headerRow < 0);
  return (
    <Panel wide title={`Upload a statement for ${account.name}`} onClose={onClose} saving={saving} problem={problem || broken || (file && error?.message)} saveLabel={s ? `Keep ${lines(s.fresh)} as a draft` : 'Keep as a draft'} saveDisabled={!s?.fresh || isFetching}
      onSubmit={() => save({ ...body, stamp: undefined, headerRow: layout.headerRow, columns: layout.columns, ...(s.orderAsked ? { order: s.order } : {}) })}>
      <p className="text-sm text-slate-600">Use the CSV file from the bank or M-Pesa, or the template filled in. It is kept as a draft: no balance, income or expense changes until someone confirms the lines.</p>
      <Field label="CSV file"><input type="file" accept=".csv,.txt,text/csv" onChange={choose} className="block w-full text-sm text-slate-700 file:mr-3 file:px-4 file:py-2 file:rounded-lg file:border-0 file:bg-slate-900 file:text-white file:text-sm" /></Field>
      {isFetching && <p className="flex items-center gap-2 text-sm text-slate-600"><Loader2 size={14} className="animate-spin" />Reading the file</p>}
      {read?.needs && <Problem>{read.needs}</Problem>}
      {showColumns && (
        <fieldset className="space-y-3"><legend className="text-sm font-semibold text-slate-800 mb-2">Which column is which?</legend>
          <div className="grid sm:grid-cols-2 gap-3">{COLUMNS.map(([k, label]) => (
            <Field key={k} label={label}><select value={layout.columns[k] ?? ''} onChange={e => pick(k, e.target.value)} className={inputCls}><option value="">Not in this file</option>{layout.names.map((n, i) => <option key={i} value={i}>{n}{layout.sample[0]?.[i] ? ` (${layout.sample[0][i].slice(0, 24)})` : ''}</option>)}</select></Field>
          ))}</div>
        </fieldset>
      )}
      {(read?.askOrder || s?.orderAsked) && (
        <Field label={read.askOrder ? `How is ${read.askOrder} written in this file?` : 'How are the dates written?'}><select value={order ?? s?.order ?? ''} onChange={e => setOrder(e.target.value || null)} className={inputCls}><option value="">Choose</option><option value="dmy">Day first (31/12/2026)</option><option value="mdy">Month first (12/31/2026)</option></select></Field>
      )}
      {s && (
        <>
          {s.lines > 0 && <p className="text-sm text-slate-700"><b>{lines(s.fresh)}</b> to add{s.dateFrom && `, ${showDay(s.dateFrom)} to ${showDay(s.dateTo)}`}. In {fmtCurrency(s.moneyIn)}, out {fmtCurrency(s.moneyOut)}.</p>}
          {!s.lines && !s.unread.length && <Say>No line with an amount was found{s.early ? ' that this account still needs' : ''}.</Say>}
          {s.balanceChecked && s.lines > 1 && !s.gaps.length && !s.unread.length && <Say tone="green">The running balance adds up from the first line to the last.</Say>}
          {s.gaps.length > 0 && <Say>The running balance does not add up at file row {s.gaps.join(', ')}. A line may be missing or misread there. Check the file before you go on.</Say>}
          {s.repeated > 0 && <Say>{lines(s.repeated)} {s.repeated === 1 ? 'was' : 'were'} uploaded before and will not be added again.</Say>}
          {s.early > 0 && <Say>{lines(s.early)} before {showDay(s.openingDate)} left out: that money is already in the account's opening balance.</Say>}
          {s.failed > 0 && <p className="text-xs text-slate-500">{lines(s.failed)} marked as failed or cancelled left out.</p>}
          {s.unread.length > 0 && (
            <div className="text-sm text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2.5"><p className="font-medium">{lines(s.unread.length)} could not be read and will not be added</p>
              <ul className="mt-1 space-y-1 text-xs">{s.unread.slice(0, 8).map(u => <li key={u.row}>Row {u.row}: {u.why} <span className="text-amber-700">({u.cells.join(', ')})</span></li>)}</ul>{s.unread.length > 8 && <p className="text-xs mt-1">and {s.unread.length - 8} more</p>}</div>
          )}
          {s.first.length > 0 && (
            <div><p className="text-xs font-medium text-slate-700 mb-1.5">The first lines, as Msingi read them</p>
              <Sheet><table className="w-full"><thead className="bg-slate-50 border-b border-slate-100"><tr><Th>Date</Th><Th>Details</Th><Th right>In</Th><Th right>Out</Th></tr></thead><tbody className="divide-y divide-slate-50">{s.first.map(l => (
                <tr key={l.row}><Td className="whitespace-nowrap">{showDay(l.date)}</Td><Td>{l.text || 'No details'}<span className="block text-xs text-slate-500">{l.reference}</span></Td><Td right>{l.amount > 0 && fmtCurrency(l.amount)}</Td><Td right>{l.amount < 0 && fmtCurrency(-l.amount)}</Td></tr>
              ))}</tbody></table></Sheet></div>
          )}
        </>
      )}
      {layout && !showColumns && <p className="text-xs text-slate-500">{layout.remembered ? 'Read the same way as the last file for this account. ' : ''}<button type="button" onClick={() => setMatching(true)} className="underline underline-offset-2 text-slate-700">Something in the wrong column?</button></p>}
      {!file && <p className="flex items-center gap-2 text-xs text-slate-500"><FileUp size={14} />A PDF or Excel file has to be saved as CSV first.</p>}
    </Panel>
  );
}
