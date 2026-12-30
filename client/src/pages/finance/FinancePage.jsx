/* ============================================================
   FinancePage — opens the section in the address: /finance/<section>
   Sections and who sees them: config/financeSections.js. Until a school
   switches Income and Accounts on, /finance is Fees alone, as it always was.
   ============================================================ */
import { useMemo } from 'react';
import { Navigate, useParams } from 'react-router-dom';
import useAuthStore from '@/store/auth.js';
import { financeSections } from '@/config/financeSections.js';
import { useFullFinance, useSchoolWithCurrency } from '@/hooks/useFullFinance.js';
import { makeFmtCurrency } from './constants.js';
import FeesSection     from './sections/FeesSection.jsx';
import OverviewSection from './sections/OverviewSection.jsx';
import IncomeSection   from './sections/IncomeSection.jsx';
import AccountsSection from './sections/AccountsSection.jsx';
import SettingsSection from './sections/SettingsSection.jsx';
import { SectionFrame } from './components/SubTabs.jsx';

export default function FinancePage() {
  const { tab: wanted } = useParams();
  const school = useSchoolWithCurrency(useAuthStore(s => s.session?.school));
  const user   = useAuthStore(s => s.session?.user);
  const full   = useFullFinance();
  const fmtCurrency = useMemo(() => makeFmtCurrency(school), [school]);

  const allowed = financeSections(user, full);
  const section = wanted ? allowed.find(s => s.id === wanted)?.id : full ? allowed[0].id : 'fees';
  if (!section) return full ? <Navigate to="/finance" replace /> : <FeesSection full={false} fmtCurrency={fmtCurrency} school={school} />;

  if (section === 'overview') return <SectionFrame title="Finance" about="Money in, and what needs a look"><OverviewSection fmtCurrency={fmtCurrency} seesAccounts={allowed.some(s => s.id === 'accounts')} /></SectionFrame>;
  if (section === 'income')   return <IncomeSection   fmtCurrency={fmtCurrency} school={school} />;
  if (section === 'accounts') return <AccountsSection fmtCurrency={fmtCurrency} />;
  if (section === 'settings') return <SettingsSection />;
  return <FeesSection full={full} fmtCurrency={fmtCurrency} school={school} />;
}
