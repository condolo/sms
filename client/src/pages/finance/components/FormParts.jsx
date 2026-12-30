/* ============================================================
   FormParts — the small pieces every Finance form is built from
   ============================================================ */
import { useState } from 'react';
import { createPortal } from 'react-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { motion } from 'framer-motion';
import { AlertTriangle, Loader2, X } from 'lucide-react';
import { finance as financeApi, hr as hrApi } from '@/api/client.js';
import { useToast } from '@/hooks/useToast.jsx';

// Today where the person is, which can be a day ahead of UTC.
export const localDay = () => new Date().toLocaleDateString('en-CA');
export const showDay = v => (v ? new Date(String(v).length === 10 ? `${v}T12:00:00` : v).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : '—');
export const METHOD_LABELS = { cash: 'Cash', mpesa: 'M-Pesa', bank_transfer: 'Bank transfer', cheque: 'Cheque', card: 'Card', online: 'Online', other: 'Other' };
export const methodLabel = m => METHOD_LABELS[m] ?? m ?? '—';

export const inputCls = 'w-full text-sm px-3 py-2 bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-slate-900/10 focus:border-slate-400';
export const primaryBtn = 'inline-flex items-center justify-center gap-1.5 bg-slate-900 hover:bg-slate-800 disabled:opacity-50 text-white text-sm font-medium px-4 py-2 rounded-lg transition-colors';
export const plainBtn = 'inline-flex items-center justify-center gap-1.5 border border-slate-200 bg-white hover:bg-slate-50 disabled:opacity-50 text-slate-700 text-sm font-medium px-4 py-2 rounded-lg transition-colors';

export function Field({ label, hint, children }) {
  return (
    <label className="block">
      <span className="block text-xs font-medium text-slate-700 mb-1.5">{label}</span>
      {children}
      {hint && <span className="block text-[11px] text-slate-500 mt-1">{hint}</span>}
    </label>
  );
}

export function Problem({ children }) {
  if (!children) return null;
  return <div role="alert" className="flex items-start gap-2 bg-red-50 text-red-700 text-sm px-3 py-2.5 rounded-lg border border-red-200"><AlertTriangle size={15} className="shrink-0 mt-0.5" /><span>{children}</span></div>;
}

export function Panel({ title, onClose, onSubmit, saving, saveLabel = 'Save', closeLabel = 'Cancel', saveDisabled, problem, wide, children }) {
  // Drawn on the page itself: a panel can open over another one (a new customer
  // while making an invoice), and one form inside another is not allowed.
  return createPortal(
    <>
      <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="fixed inset-0 bg-slate-900/30 backdrop-blur-sm z-40" onClick={onClose} />
      <motion.form
        role="dialog" aria-label={title}
        initial={{ x: '100%' }} animate={{ x: 0 }} transition={{ type: 'spring', damping: 30, stiffness: 300 }}
        onSubmit={e => { e.preventDefault(); e.stopPropagation(); if (!saving) onSubmit(); }}
        className={`fixed right-0 top-0 h-full w-full ${wide ? 'max-w-2xl' : 'max-w-md'} bg-white shadow-2xl z-50 flex flex-col`}
      >
        <div className="flex items-center justify-between px-6 py-5 border-b border-slate-100">
          <h2 className="text-base font-semibold text-slate-900">{title}</h2>
          <button type="button" onClick={onClose} aria-label="Close" className="text-slate-400 hover:text-slate-600 p-1 rounded-lg hover:bg-slate-100"><X size={18} /></button>
        </div>
        <div className="flex-1 overflow-y-auto px-6 py-5 space-y-4"><Problem>{problem}</Problem>{children}</div>
        <div className="flex items-center justify-end gap-3 px-6 py-4 border-t border-slate-100 bg-slate-50/50">
          <button type="button" onClick={onClose} className="px-4 py-2 text-sm font-medium text-slate-600 hover:text-slate-800">{closeLabel}</button>
          <button type="submit" disabled={saving || saveDisabled} className={primaryBtn}>{saving && <Loader2 size={14} className="animate-spin" />}{saveLabel}</button>
        </div>
      </motion.form>
    </>,
    document.body,
  );
}

/** Saves, refreshes every Finance screen, says so, and keeps any refusal to show in the form. */
export function useSave(fn, { done, said } = {}) {
  const qc = useQueryClient();
  const { toast } = useToast();
  const m = useMutation({
    mutationFn: fn,
    onSuccess: r => { qc.invalidateQueries({ queryKey: ['finance'] }); if (said) toast.success(said); done?.(r); },
    // Refused because someone else changed it: show it as it is now.
    onError: err => { if (['CHANGED', 'PAYMENT_CHANGED', 'INVOICE_CHANGED'].includes(err?.code)) qc.invalidateQueries({ queryKey: ['finance'] }); },
  });
  return { save: m.mutate, saving: m.isPending, problem: m.error ? (m.error.message || 'That could not be saved. Please try again.') : null, clear: m.reset };
}

const NO_ACCOUNT = 'none';
/** "Paid into" (or "Paid from"). Shown only when the school has accounts. */
export function AccountPicker({ label, method, value, onChange, spending, salaries }) {
  const { data } = useQuery({ queryKey: ['finance', 'account-options', !!salaries], queryFn: () => (salaries ? hrApi.payroll.accounts() : financeApi.accounts.options()), staleTime: 60_000, retry: false });
  const accounts = data?.data ?? [];
  if (!accounts.length) return null;
  // Where money coming in goes has a rule; what spending was taken from has to be said.
  if (spending) return (
    <Field label={label ?? 'Paid from'}>
      <select required value={value} onChange={e => onChange(e.target.value)} className={inputCls}>
        <option value="">Choose</option>
        {accounts.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
        <option value={NO_ACCOUNT}>None of these accounts</option>
      </select>
    </Field>
  );
  const usual = accounts.find(a => a.methods?.includes(method));
  return (
    <Field label={label ?? 'Paid into'}>
      <select value={value} onChange={e => onChange(e.target.value)} className={inputCls}>
        <option value="">{usual ? `Usual for ${methodLabel(method)}: ${usual.name}` : `No usual account for ${methodLabel(method)}`}</option>
        {accounts.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
      </select>
    </Field>
  );
}

export const emptyMoney = amount => ({ amount: amount === undefined ? '' : String(amount), method: 'cash', date: localDay(), accountId: '', reference: '' });
/** What the server expects. Today keeps the exact time; another day is saved as chosen. */
export const moneyBody = m => ({
  amount: Number(m.amount), method: m.method,
  ...(m.date && m.date !== localDay() ? { paidAt: m.date } : {}),
  ...(m.accountId && m.accountId !== NO_ACCOUNT ? { accountId: m.accountId } : {}),
  ...(m.reference?.trim() ? { reference: m.reference.trim() } : {}),
});
export const badAmount = v => !(Number(v) > 0);

export function MoneyFields({ value, onChange, dateLabel = 'Date received', accountLabel, spending, salaries, noAmount }) {
  const set = (k, v) => onChange({ ...value, [k]: v });
  return (
    <>
      <div className="grid grid-cols-2 gap-4">
        {!noAmount && <Field label="Amount"><input type="number" min="0.01" step="0.01" required value={value.amount} onChange={e => set('amount', e.target.value)} className={inputCls} /></Field>}
        <Field label={dateLabel}><input type="date" required max={localDay()} value={value.date} onChange={e => set('date', e.target.value)} className={inputCls} /></Field>
      </div>
      <div className="grid grid-cols-2 gap-4">
        <Field label="How"><select value={value.method} onChange={e => set('method', e.target.value)} className={inputCls}>{Object.entries(METHOD_LABELS).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></Field>
        <Field label="Reference (optional)"><input value={value.reference} maxLength={100} onChange={e => set('reference', e.target.value)} className={inputCls} placeholder="Slip or code" /></Field>
      </div>
      <AccountPicker spending={spending} salaries={salaries} label={accountLabel} method={value.method} value={value.accountId} onChange={v => set('accountId', v)} />
    </>
  );
}

export function useDebounced(delay = 350, start = '') {
  const [now, setNow] = useState(start), [settled, setSettled] = useState(start), [timer] = useState({ id: 0 });
  return [now, settled, v => { setNow(v); clearTimeout(timer.id); timer.id = setTimeout(() => setSettled(v), delay); }];
}

export const Th = ({ children, right, hide = '' }) => <th className={`${right ? 'text-right' : 'text-left'} py-3 px-4 text-xs font-semibold text-slate-500 ${hide}`}>{children}</th>;
export const Td = ({ children, right, hide = '', className = '' }) => <td className={`${right ? 'text-right tabular-nums' : ''} py-3 px-4 text-sm text-slate-700 ${hide} ${className}`}>{children}</td>;
export const Sheet = ({ children }) => <div className="bg-white rounded-xl border border-slate-200 overflow-x-auto">{children}</div>;
export const RowBtn = ({ children, ...p }) => <button type="button" {...p} className="text-xs font-medium text-slate-600 hover:text-slate-900 underline underline-offset-2 whitespace-nowrap disabled:opacity-40">{children}</button>;
