/* Mark one salary, or every confirmed one of the month, as paid: when, how and
   from which account, so Finance can show it as money out. */
import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { hr as hrApi } from '@/api/client.js';
import { Panel, MoneyFields, emptyMoney, moneyBody, useSave } from '@/pages/finance/components/FormParts.jsx';

export default function PaySalariesPanel({ records, fmt, periodLabel, onClose }) {
  const qc = useQueryClient();
  const [money, setMoney] = useState({ ...emptyMoney(), method: 'bank_transfer' });
  const [done, setDone] = useState([]);
  const left = records.filter(r => !done.includes(r.id));
  const { save, saving, problem } = useSave(async () => {
    const { amount: _amount, ...payment } = moneyBody(money);
    // One at a time: if one is refused, those before it stay paid and the rest can be tried again.
    try { for (const r of left) { await hrApi.payroll.setStatus(r.id, 'paid', payment); setDone(d => [...d, r.id]); } }
    finally { qc.invalidateQueries({ queryKey: ['hr', 'payroll'] }); qc.invalidateQueries({ queryKey: ['hr', 'summary'] }); }
  }, { said: 'Marked as paid', done: onClose });
  return (
    <Panel title={records.length === 1 ? `Pay ${records[0].staffName}` : `Pay ${records.length} salaries`} onClose={onClose} saving={saving} problem={problem} saveLabel="Mark as paid" onSubmit={() => save()}>
      <p className="text-sm text-slate-600">{fmt(left.reduce((s, r) => s + (r.netSalary || 0), 0))} net pay for {periodLabel}. This records salaries the school has paid; it does not send money. Each person is told their salary was paid.</p>
      {done.length > 0 && <p className="text-sm text-slate-600">{done.length} of {records.length} marked so far.</p>}
      <MoneyFields spending salaries noAmount value={money} onChange={setMoney} dateLabel="Date paid" />
    </Panel>
  );
}
