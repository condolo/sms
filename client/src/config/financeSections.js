/* ============================================================
   The Finance menu (v5.329.0), used by the sidebar drop-down and by
   FinancePage so the two always agree on what a person can open.
   ============================================================ */
import { LayoutDashboard, GraduationCap, HandCoins, Landmark, SlidersHorizontal } from 'lucide-react';

export const isFinanceAdmin = user => [user?.role, ...(user?.roles ?? [])].some(r => r === 'admin' || r === 'superadmin');

/** A strict row under Finance: Admin, or ticked by name. A general Finance right does not count (as on the server). */
export function hasFinanceRow(user, row, action = 'read') {
  if (!user) return false;
  if (isFinanceAdmin(user) || user.permissions === null) return true;
  const ticks = user.permissions?.[`finance__${row}`];
  return Array.isArray(ticks) && ticks.includes(action);
}

const SECTIONS = [
  { id: 'overview', label: 'Overview', Icon: LayoutDashboard,   row: 'income' },
  { id: 'fees',     label: 'Fees',     Icon: GraduationCap },
  { id: 'income',   label: 'Income',   Icon: HandCoins,         row: 'income' },
  { id: 'accounts', label: 'Accounts', Icon: Landmark,          row: 'accounts' },
  { id: 'settings', label: 'Settings', Icon: SlidersHorizontal, row: 'income', action: 'update' },
];

/** What this person can open. While Income and Accounts are off, that is Fees alone. */
export const financeSections = (user, full) => SECTIONS.filter(s => !s.row || (full && hasFinanceRow(user, s.row, s.action)));
