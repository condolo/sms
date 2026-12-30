/* TurnOnCard — an Admin switches Income, Expenses and Accounts on (or off). Off hides
   the screens and stops new entries; nothing recorded is removed. */
import { useQueryClient } from '@tanstack/react-query';
import { finance as financeApi } from '@/api/client.js';
import { Problem, primaryBtn, plainBtn, useSave } from './FormParts.jsx';

export default function TurnOnCard({ on = false }) {
  const qc = useQueryClient();
  const { save, saving, problem } = useSave(() => financeApi.fullFinance(!on), { said: on ? 'Income, Expenses and Accounts are off' : 'Income, Expenses and Accounts are on', done: () => qc.invalidateQueries({ queryKey: ['settings', 'school'] }) });
  return (
    <section className="bg-white rounded-xl border border-slate-200 p-5 mb-5 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="max-w-2xl">
          <h2 className="text-sm font-semibold text-slate-800">{on ? 'Income, Expenses and Accounts are on' : 'Income, Expenses and Accounts'}</h2>
          <p className="text-sm text-slate-600 mt-1">{on
            ? 'Switching them off hides Income, Expenses and Accounts for everyone. Nothing already recorded is removed, and Fees is not affected.'
            : 'Record money that is not school fees, send invoices for extra services, record what the school spends, and see what is in each bank, cash and M-Pesa account. Fees stays as it is. Other staff see the new pages only after you tick them under Roles & Permissions.'}</p>
        </div>
        <button type="button" disabled={saving} onClick={() => { if (!on || window.confirm('Switch Income, Expenses and Accounts off for this school?')) save(); }} className={on ? plainBtn : primaryBtn}>{on ? 'Switch off' : 'Switch on'}</button>
      </div>
      <Problem>{problem}</Problem>
    </section>
  );
}
