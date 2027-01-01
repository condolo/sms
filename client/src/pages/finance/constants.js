/* ============================================================
   Finance — shared constants
   ============================================================ */
import {
  TrendingUp, FileText, AlertTriangle, CreditCard, ListChecks, Star, Receipt, Clock,
} from 'lucide-react';

export const LIMIT = 20;

// The tabs under Fees. rows: any one of these permission rows opens the tab. strict: the
// server only accepts the row itself ticked, not a general Finance right.
export const TABS = [
  { id: 'summary',  label: 'Overview',      Icon: TrendingUp,    rows: ['invoices', 'payments'] },
  { id: 'invoices', label: 'Invoices',      Icon: FileText,      rows: ['invoices'] },
  { id: 'overdue',  label: 'Overdue',       Icon: AlertTriangle, rows: ['invoices'] },
  { id: 'payments', label: 'Payments',      Icon: CreditCard,    rows: ['payments'] },
  { id: 'feestr',   label: 'Fee Structure', Icon: ListChecks,    rows: ['fee_structure'] },
  { id: 'activities', label: 'Extra-Curricular', Icon: Star, strict: 'activities' },
  { id: 'termbill',   label: 'Term Billing',     Icon: Receipt, strict: 'term_billing' },
  { id: 'parttime',   label: 'Part-time',        Icon: Clock, strict: 'term_billing', learnerTypes: true },
];

export const INV_STATUS_BADGE = {
  paid:    'bg-emerald-50 text-emerald-700 ring-1 ring-emerald-200',
  unpaid:  'bg-amber-50   text-amber-700  ring-1 ring-amber-200',
  partial: 'bg-blue-50    text-blue-700   ring-1 ring-blue-200',
  void:    'bg-slate-100  text-slate-500',
  voided:  'bg-slate-100  text-slate-500',
  overdue: 'bg-red-50     text-red-600    ring-1 ring-red-200',
  // 2026-09: enrollment-triggered admission invoices sit here until
  // Finance reviews and issues them — see PATCH /invoices/:id/issue.
  draft:   'bg-violet-50  text-violet-600 ring-1 ring-violet-200',
};

/** Build a currency formatter from the school object */
export function makeFmtCurrency(school) {
  const currency       = school?.currency       ?? 'KES';
  const currencySymbol = school?.currencySymbol ?? 'KSh';
  return function fmtCurrency(n) {
    if (n == null || isNaN(Number(n))) return '—';
    try {
      return new Intl.NumberFormat('en-KE', {
        style: 'currency', currency, maximumFractionDigits: 0,
      }).format(n);
    } catch {
      return `${currencySymbol} ${Number(n).toLocaleString()}`;
    }
  };
}
