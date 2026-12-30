/* ============================================================
   PaymentsTab — paginated payment list with receipt print, reverse or
   refund, and M-Pesa money that is not on an invoice yet.
   Props: fmtCurrency fn, page, onPage, school, full, canRecord
   ============================================================ */
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useSearchParams } from 'react-router-dom';
import { AlertTriangle, CreditCard, Printer } from 'lucide-react';
import { finance as financeApi } from '@/api/client.js';
import useAuthStore from '@/store/auth.js';
import { hasFinanceRow } from '@/config/financeSections.js';
import { Pagination } from '@/components/ui/Pagination.jsx';
import { esc, printDoc } from '@/utils/printDoc.js';
import { RowSkeleton, EmptyOrError } from './FinancePrimitives.jsx';
import { RowBtn, showDay, methodLabel } from './FormParts.jsx';
import ReversePanel from './ReversePanel.jsx';
import UnmatchedMpesa from './UnmatchedMpesa.jsx';
import { LIMIT } from '../constants.js';

const isOpening = p => p.openingBalance === true || p.reference === 'Opening balance import';

export default function PaymentsTab({ fmtCurrency, page, onPage, school, full, canRecord }) {
  const user = useAuthStore(s => s.session?.user);
  const canReverse = hasFinanceRow(user, 'reverse_payment', 'create');
  const [params, setParams] = useSearchParams();
  const unmatched = params.get('view') === 'unmatched';
  const [reversing, setReversing] = useState(null);
  const { data, isLoading, isError, error, refetch } = useQuery({
    queryKey: ['finance', 'payments', { page }],
    queryFn:  () => financeApi.payments.list({ page, limit: LIMIT }),
    placeholderData: prev => prev,
  });
  const { data: loose } = useQuery({ queryKey: ['finance', 'unmatched', false], queryFn: () => financeApi.unmatched.list({}) });
  const waiting = loose?.data?.rows?.length ?? 0;
  const rows       = data?.data       ?? [];
  const pagination = data?.pagination ?? {};

  function printReceipt(p) {
    const schoolName = esc(school?.name ?? 'School');
    const receiptNo  = esc(p.receiptNumber ?? `PMT-${(p._id ?? p.id ?? '').slice(-6).toUpperCase()}`);
    const back = p.reversedAmount > 0 ? `<div class="row"><span class="k">${p.reversalKind === 'mistake' ? 'Reversed' : 'Refunded since'}</span><span class="v">${esc(fmtCurrency(p.reversedAmount))}</span></div>` : '';
    printDoc(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>Payment Receipt — ${receiptNo}</title>
<style>
  body{font-family:'Segoe UI',Arial,sans-serif;margin:0;padding:40px;color:#1e293b;max-width:480px;margin:auto}
  .hdr{text-align:center;border-bottom:2px solid #e2e8f0;padding-bottom:20px;margin-bottom:24px}
  .hdr h1{margin:0 0 4px;font-size:22px}.hdr p{margin:0;font-size:12px;color:#64748b}
  .ref{background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;padding:12px 16px;margin-bottom:20px;display:flex;justify-content:space-between;align-items:center}
  .ref .label{font-size:11px;color:#64748b;text-transform:uppercase;letter-spacing:.05em}.ref .val{font-weight:700;font-size:15px}
  .row{display:flex;justify-content:space-between;padding:8px 0;border-bottom:1px solid #f1f5f9;font-size:13px}
  .row .k{color:#64748b}.row .v{font-weight:500}
  .total{display:flex;justify-content:space-between;padding:14px 0 0;font-size:16px;font-weight:700}
  .footer{margin-top:32px;text-align:center;font-size:11px;color:#94a3b8}
  @media print{body{padding:20px}}
</style></head><body>
<div class="hdr"><h1>${schoolName}</h1><p>Official Payment Receipt</p></div>
<div class="ref">
  <span><div class="label">Receipt No.</div><div class="val">${receiptNo}</div></span>
  <span><div class="label">Date</div><div class="val">${esc(showDay(p.paidAt))}</div></span>
</div>
<div class="row"><span class="k">Student</span><span class="v">${esc(p.studentName ?? p.studentId ?? '—')}</span></div>
<div class="row"><span class="k">Payment Method</span><span class="v">${esc(methodLabel(p.method))}</span></div>
${p.notes ? `<div class="row"><span class="k">Notes</span><span class="v">${esc(p.notes)}</span></div>` : ''}${back}
<div class="total"><span>Amount Received</span><span style="color:#059669">${esc(fmtCurrency(p.amount))}</span></div>
<div class="footer">Thank you. This is an official receipt from ${schoolName}.</div>
</body></html>`, { width: 540, height: 720 });
  }

  const view = (on, label, to) => <button type="button" aria-pressed={on} onClick={() => setParams({ tab: 'payments', ...to })} className={`text-sm font-medium px-3 py-1.5 rounded-md ${on ? 'bg-white shadow-sm text-slate-900' : 'text-slate-600 hover:text-slate-900'}`}>{label}</button>;
  return (
    <div className="space-y-4">
      <div className="inline-flex gap-1 bg-slate-100 rounded-lg p-1">
        {view(!unmatched, 'All payments', {})}
        {view(unmatched, waiting ? `Unmatched M-Pesa (${waiting})` : 'Unmatched M-Pesa', { view: 'unmatched' })}
      </div>
      {unmatched ? <UnmatchedMpesa fmtCurrency={fmtCurrency} canFees={canRecord} canIncome={full && hasFinanceRow(user, 'income', 'create')} /> : (
      <>
      <div className="bg-white rounded-xl border border-slate-200 overflow-x-auto">
        {isLoading ? (
          <RowSkeleton count={6} />
        ) : isError ? (
          <EmptyOrError icon={<AlertTriangle size={24} className="text-red-400" />} msg={error?.message} onRetry={refetch} />
        ) : rows.length === 0 ? (
          <EmptyOrError icon={<CreditCard size={28} className="opacity-40" />} msg="No payments recorded yet" />
        ) : (
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-slate-100 bg-slate-50">
                <th className="text-left py-3 px-5 text-xs font-semibold text-slate-500 uppercase tracking-wide">Receipt</th>
                <th className="text-left py-3 px-4 text-xs font-semibold text-slate-500 uppercase tracking-wide hidden sm:table-cell">Student</th>
                <th className="text-right py-3 px-4 text-xs font-semibold text-slate-500 uppercase tracking-wide">Amount</th>
                <th className="text-left py-3 px-4 text-xs font-semibold text-slate-500 uppercase tracking-wide hidden sm:table-cell">Method</th>
                <th className="text-left py-3 px-4 text-xs font-semibold text-slate-500 uppercase tracking-wide">Date</th>
                <th className="py-3 px-4" />
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-50">
              {rows.map(p => {
                const back = p.reversedAmount > 0, isReversal = !!p.reversesPaymentId;
                return (
                <tr key={p._id ?? p.id} className="hover:bg-slate-50 transition">
                  <td className="py-3.5 px-5">
                    <span className="font-mono text-xs text-slate-500">{p.receiptNumber ?? '—'}</span>
                    {isReversal && <p className="text-xs text-slate-600 mt-0.5">{p.reversalKind === 'refund' ? 'Refund' : 'Reversal'}: {p.reason}</p>}
                    {back && <p className="text-xs text-red-700 mt-0.5">{p.reversalKind === 'mistake' ? 'Reversed' : `${fmtCurrency(p.reversedAmount)} refunded`}</p>}
                    {isOpening(p) && <p className="text-xs text-slate-500 mt-0.5">Collected before Msingi</p>}
                  </td>
                  <td className="py-3.5 px-4 hidden sm:table-cell text-sm text-slate-700">{p.studentName ?? p.studentId ?? '—'}</td>
                  <td className={`py-3.5 px-4 text-right font-semibold tabular-nums ${p.amount < 0 ? 'text-red-700' : back && p.reversalKind === 'mistake' ? 'text-slate-400 line-through' : 'text-emerald-600'}`}>{fmtCurrency(p.amount)}</td>
                  <td className="py-3.5 px-4 hidden sm:table-cell">
                    <span className="text-xs bg-slate-100 text-slate-600 px-2 py-0.5 rounded-full">{methodLabel(p.method)}</span>
                  </td>
                  <td className="py-3.5 px-4 text-xs text-slate-500 whitespace-nowrap">{showDay(p.paidAt)}</td>
                  <td className="py-3.5 px-4">
                    <div className="flex items-center justify-end gap-3 whitespace-nowrap">
                      {canReverse && !isReversal && !isOpening(p) && p.amount > (p.reversedAmount || 0) && <RowBtn onClick={() => setReversing(p)}>Reverse or refund</RowBtn>}
                      {!isReversal && <button onClick={() => printReceipt(p)} title="Print receipt" aria-label="Print receipt" className="p-1.5 text-slate-400 hover:text-slate-700 hover:bg-slate-100 rounded-lg transition"><Printer size={13} /></button>}
                    </div>
                  </td>
                </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
      <Pagination page={page} totalPages={pagination.pages ?? 1} total={pagination.total ?? 0} limit={LIMIT} onPage={onPage} />
      </>
      )}
      {reversing && <ReversePanel payment={reversing} onInvoice={!!reversing.invoiceId} fmtCurrency={fmtCurrency} save={b => financeApi.payments.reverse(reversing.id, b)} onClose={() => setReversing(null)} onDone={() => setReversing(null)} />}
    </div>
  );
}
