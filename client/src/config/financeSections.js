/* ============================================================
   The Finance menu (v5.329.0), used by the sidebar drop-down and by
   FinancePage so the two always agree on what a person can open.
   ============================================================ */
import { LayoutDashboard, GraduationCap, HandCoins, Landmark, Wallet, Target, BarChart3, SlidersHorizontal } from 'lucide-react';
import { TABS as FEE_TABS } from '@/pages/finance/constants.js';
import { mayRow, mayStrictRow } from './access.js';

export const isFinanceAdmin = user => [user?.role, ...(user?.roles ?? [])].some(r => r === 'admin' || r === 'superadmin');

/** A strict row under Finance: Admin, or ticked by name. A general Finance right does not count (as on the server). */
export function hasFinanceRow(user, row, action = 'read') {
  if (!user) return false;
  if (isFinanceAdmin(user) || user.permissions === null) return true;
  const ticks = user.permissions?.[`finance__${row}`];
  return Array.isArray(ticks) && ticks.includes(action);
}

/** The tabs under Fees this person can open. */
export const feeTabs = user => FEE_TABS.filter(t => (t.strict
  ? ['read', 'create', 'update'].some(a => mayStrictRow(user, 'finance', t.strict, a))
  : t.rows.some(r => mayRow(user, 'finance', r))));

const SECTIONS = [
  { id: 'overview', label: 'Overview', Icon: LayoutDashboard,   rows: ['income', 'expenses'] },
  { id: 'fees',     label: 'Fees',     Icon: GraduationCap },
  { id: 'income',   label: 'Income',   Icon: HandCoins,         rows: ['income'] },
  { id: 'expenses', label: 'Expenses', Icon: Wallet,            rows: ['expenses'], approvers: true },
  { id: 'budget',   label: 'Budget',   Icon: Target,            rows: ['budgets'] },
  { id: 'accounts', label: 'Accounts', Icon: Landmark,          rows: ['accounts'] },
  { id: 'reports',  label: 'Reports',  Icon: BarChart3,         rows: ['reports'] },
  { id: 'settings', label: 'Settings', Icon: SlidersHorizontal, rows: ['income', 'expenses'], action: 'update' },
];

/** What this person can open. While full finance is off, that is Fees alone (or nothing, with no Fees tab).
    approver: the school's approval rules name this person (useApprovals). */
export const financeSections = (user, full, approver = false) =>
  SECTIONS.filter(s => (s.id === 'fees' ? feeTabs(user).length > 0 : full && ((s.approvers && approver) || s.rows.some(r => hasFinanceRow(user, r, s.action)))));
