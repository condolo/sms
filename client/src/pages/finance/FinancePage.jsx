/* ============================================================
   FinancePage — opens the section in the address: /finance/<section>
   Sections and who sees them: config/financeSections.js. Until a school
   switches full finance on, /finance is Fees alone, as it always was.
   ============================================================ */
import { useMemo } from 'react';
import { Navigate, useParams } from 'react-router-dom';
import useAuthStore from '@/store/auth.js';
import { financeSections, hasFinanceRow } from '@/config/financeSections.js';
import { useApprovals, useFullFinance, useSchoolWithCurrency } from '@/hooks/useFullFinance.js';
import { makeFmtCurrency } from './constants.js';
import FeesSection     from './sections/FeesSection.jsx';
import OverviewSection from './sections/OverviewSection.jsx';
import IncomeSection   from './sections/IncomeSection.jsx';
import ExpensesSection from './sections/ExpensesSection.jsx';
import AccountsSection from './sections/AccountsSection.jsx';
import BudgetSection   from './sections/BudgetSection.jsx';
import ReportsSection  from './sections/ReportsSection.jsx';
import SettingsSection from './sections/SettingsSection.jsx';
import { SectionFrame } from './components/SubTabs.jsx';

export default function FinancePage() {
  const { tab: wanted } = useParams();
  const school = useSchoolWithCurrency(useAuthStore(s => s.session?.school));
  const user   = useAuthStore(s => s.session?.user);
  const full   = useFullFinance();
  const fmtCurrency = useMemo(() => makeFmtCurrency(school), [school]);

  const { approver, waiting, loading } = useApprovals(full);
  const allowed = financeSections(user, full, approver);
  const has = id => allowed.some(s => s.id === id);
  const section = wanted ? allowed.find(s => s.id === wanted)?.id : full ? allowed[0].id : 'fees';
  if (full === undefined && wanted !== 'fees') return null; // about to know which sections there are
  if (!section && wanted === 'expenses' && loading) return null; // and whether they approve
  if (!section) return full ? <Navigate to="/finance" replace /> : <FeesSection full={full} fmtCurrency={fmtCurrency} school={school} />;

  if (section === 'overview') return <SectionFrame title="Finance" about="Money in, money out, and what needs a look"><OverviewSection fmtCurrency={fmtCurrency} sees={{ income: has('income'), expenses: hasFinanceRow(user, 'expenses'), accounts: has('accounts'), budgets: has('budget') }} waiting={waiting} /></SectionFrame>;
  if (section === 'income')   return <IncomeSection   fmtCurrency={fmtCurrency} school={school} />;
  if (section === 'expenses') return <ExpensesSection fmtCurrency={fmtCurrency} waiting={waiting} />;
  if (section === 'budget')   return <BudgetSection fmtCurrency={fmtCurrency} />;
  if (section === 'reports')  return <ReportsSection fmtCurrency={fmtCurrency} />;
  if (section === 'accounts') return <AccountsSection fmtCurrency={fmtCurrency} />;
  if (section === 'settings') return <SettingsSection />;
  return <FeesSection full={full} fmtCurrency={fmtCurrency} school={school} />;
}
