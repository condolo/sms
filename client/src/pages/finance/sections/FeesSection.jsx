/* ============================================================
   Finance → Fees: school fees, exactly the tabs Finance always had.

   No manual "New Invoice" entry point on purpose — every fee invoice is
   expected to come from a Fee Structure's Generate Invoices (handles
   class/section/student scope + sibling discounts consistently). A charge that
   is not a school fee is an extra invoice, under Income.
   ============================================================ */
import { useEffect, useState } from 'react';
import { Settings } from 'lucide-react';
import useAuthStore from '@/store/auth.js';
import { feeTabs, isFinanceAdmin } from '@/config/financeSections.js';
import { useLearnerTypes } from '@/hooks/useLearnerTypes.js';
import { useAccess } from '@/hooks/useAccess.js';
import { SectionFrame, useSubTab } from '../components/SubTabs.jsx';
import SummaryTab         from '../components/SummaryTab.jsx';
import OverdueTab         from '../components/OverdueTab.jsx';
import InvoicesTab        from '../components/InvoicesTab.jsx';
import PaymentsTab        from '../components/PaymentsTab.jsx';
import FeeStructureTab    from '../components/FeeStructureTab.jsx';
import ActivitiesTab      from '../components/ActivitiesTab.jsx';
import TermBillingTab     from '../components/TermBillingTab.jsx';
import PartTimeBillingTab from '../components/PartTimeBillingTab.jsx';
import FeeSettingsModal   from '../components/FeeSettingsModal.jsx';
import { RecordPaymentButton }      from '../components/RecordPaymentSlideOver.jsx';
import { CreateFeeStructureButton } from '../components/FeeStructureSlideOver.jsx';
import TurnOnCard from '../components/TurnOnCard.jsx';

export default function FeesSection({ full, fmtCurrency, school }) {
  const user = useAuthStore(s => s.session?.user);
  const access = useAccess();
  const admin = isFinanceAdmin(user);
  // The same rows the server checks, so nobody is shown a button that will be refused.
  const may = (action, row) => access.row('finance', row, action);
  const mayStrict = (action, row) => access.strict('finance', row, action);
  const learnerTypes = useLearnerTypes();   // the Part-time tab only exists for schools that use it

  const tabs = feeTabs(user).filter(t => !t.learnerTypes || learnerTypes);
  const [tab, pick] = useSubTab(tabs);
  const [page, setPage] = useState(1);
  const [showFeeSettings, setShowFeeSettings] = useState(false);
  useEffect(() => { setPage(1); }, [tab]);

  const actions = (
    <>
      {tab === 'payments' && may('create', 'record_payment') && <RecordPaymentButton fmtCurrency={fmtCurrency} currency={school?.currency ?? 'KES'} />}
      {tab === 'feestr' && may('create', 'fee_structure') && (
        <div className="flex items-center gap-2">
          <button onClick={() => setShowFeeSettings(true)} className="flex items-center gap-1.5 border border-slate-200 hover:bg-slate-50 text-slate-600 text-sm font-medium px-4 py-2 rounded-lg transition-colors"><Settings size={14} /> Fee Settings</button>
          <CreateFeeStructureButton fmtCurrency={fmtCurrency} />
        </div>
      )}
    </>
  );
  return (
    <SectionFrame title={full ? 'Fees' : 'Finance'} about={full ? 'School fee invoices and payments' : 'Invoices, payments, and financial overview'} actions={actions} tabs={tabs} tab={tab} onPick={pick}>
      {tab === 'summary' && full === false && admin && <TurnOnCard />}
      {tab === 'summary'  && <SummaryTab      fmtCurrency={fmtCurrency} />}
      {tab === 'invoices' && <InvoicesTab     fmtCurrency={fmtCurrency} page={page} onPage={setPage} school={school}
        canImport={may('create', 'import')} canPrint={may('read', 'print')} canIssue={may('update', 'create_invoice')} canVoid={may('delete', 'void_invoice')} />}
      {tab === 'overdue'  && <OverdueTab      fmtCurrency={fmtCurrency} />}
      {tab === 'payments' && <PaymentsTab     fmtCurrency={fmtCurrency} page={page} onPage={setPage} school={school} full={full} canRecord={may('create', 'record_payment')} canPrint={may('read', 'print')} />}
      {tab === 'feestr'   && <FeeStructureTab fmtCurrency={fmtCurrency} canCreate={may('create', 'fee_structure')} />}
      {tab === 'activities' && <ActivitiesTab fmtCurrency={fmtCurrency} canCreate={mayStrict('create', 'activities')} />}
      {tab === 'termbill'   && <TermBillingTab fmtCurrency={fmtCurrency} canCreate={mayStrict('create', 'term_billing')} canConfirm={mayStrict('create', 'early_payment')} />}
      {tab === 'parttime'   && <PartTimeBillingTab fmtCurrency={fmtCurrency} canCreate={mayStrict('create', 'term_billing')} />}
      {showFeeSettings && <FeeSettingsModal onClose={() => setShowFeeSettings(false)} />}
    </SectionFrame>
  );
}
