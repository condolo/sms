/* ReportSheet — a report as data: { title, period, tables: [{ title, head, rows, note }] }.
   The screen, the printed page and the spreadsheet are all made from it, so they
   always say the same. A cell is text, or a number, which is always money.
   A row is a list of cells, or { cells, bold, tone }. */
import { Download, Printer } from 'lucide-react';
import useAuthStore from '@/store/auth.js';
import { useToast } from '@/hooks/useToast.jsx';
import { downloadCsv } from '@/utils/csv.js';
import { esc, printDoc } from '@/utils/printDoc.js';
import { plainBtn, Sheet, showDay } from './FormParts.jsx';

const cellsOf = r => r.cells ?? r;

function printReport(doc, school, fmt) {
  const table = t => `${t.title ? `<h2>${esc(t.title)}</h2>` : ''}<table><thead><tr>${t.head.map((h, i) => `<th class="${i ? 'n' : ''}">${esc(h)}</th>`).join('')}</tr></thead><tbody>${t.rows.map(r => `<tr class="${r.bold ? 'b' : ''}">${cellsOf(r).map((c, i) => `<td class="${i ? 'n' : ''}">${esc(typeof c === 'number' ? fmt(c) : c)}</td>`).join('')}</tr>`).join('')}</tbody></table>${t.note ? `<p>${esc(t.note)}</p>` : ''}`;
  return printDoc(`<!doctype html><html><head><meta charset="utf-8"><title>${esc(doc.title)}</title><style>body{font:12px system-ui,sans-serif;color:#0f172a;margin:32px}h1{font-size:18px;margin:0}h2{font-size:13px;margin:22px 0 6px}p{color:#475569;margin:4px 0}table{width:100%;border-collapse:collapse}th,td{text-align:left;padding:5px 6px;border-bottom:1px solid #e2e8f0}th{color:#475569;font-weight:600}.n{text-align:right;font-variant-numeric:tabular-nums}.b td{font-weight:700;border-top:1px solid #64748b}tr{break-inside:avoid}</style></head><body><h1>${esc(doc.title)}</h1><p>${esc(school?.name)}</p><p>${esc(doc.period)}</p>${doc.tables.map(table).join('')}<p style="margin-top:24px">Printed ${esc(showDay(new Date().toISOString()))}</p></body></html>`, { width: 900 });
}

export function ReportActions({ doc, fmtCurrency }) {
  const school = useAuthStore(s => s.session?.school);
  const { toast } = useToast();
  if (!doc) return null;
  const csv = () => downloadCsv(`${doc.title.toLowerCase().replace(/[^a-z0-9]+/g, '-')}.csv`, [[doc.title], [school?.name ?? ''], [doc.period], ...doc.tables.flatMap(t => [[], ...(t.title ? [[t.title]] : []), t.head, ...t.rows.map(cellsOf), ...(t.note ? [[t.note]] : [])])]);
  return (
    <div className="flex gap-2 ml-auto">
      <button type="button" onClick={() => { if (!printReport(doc, school, fmtCurrency)) toast.error('Your browser blocked the print window. Allow pop-ups for this site, then try again.'); }} className={plainBtn}><Printer size={14} />Print</button>
      <button type="button" onClick={csv} className={plainBtn}><Download size={14} />Download for Excel</button>
    </div>
  );
}

export default function ReportSheet({ doc, fmtCurrency }) {
  return (
    <div className="space-y-6">
      {doc.tables.map((t, n) => (
        <section key={t.title ?? n}>
          {t.title && <h2 className="text-sm font-semibold text-slate-800 mb-2">{t.title}</h2>}
          <Sheet><table className="w-full">
            <thead className="bg-slate-50 border-b border-slate-100"><tr>{t.head.map((h, i) => <th key={h || i} className={`py-3 px-4 text-xs font-semibold text-slate-500 whitespace-nowrap ${i ? 'text-right' : 'text-left'}`}>{h}</th>)}</tr></thead>
            <tbody className="divide-y divide-slate-50">{t.rows.map((r, k) => (
              <tr key={k} className={r.bold ? 'font-semibold text-slate-900' : 'text-slate-700'}>{cellsOf(r).map((c, i) => <td key={i} className={`py-2.5 px-4 text-sm ${i ? 'text-right tabular-nums whitespace-nowrap' : ''} ${i && typeof c === 'number' && c < 0 ? 'text-red-700' : ''}`}>{typeof c === 'number' ? fmtCurrency(c) : c}</td>)}</tr>
            ))}</tbody></table></Sheet>
          {t.note && <p className="text-xs text-slate-500 mt-2">{t.note}</p>}
        </section>
      ))}
    </div>
  );
}
