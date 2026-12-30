/* ============================================================
   ReversePanel — undo a payment, or refund all or part of it.
   Used for fee payments and for other income; `save` sends it.
   Nothing is deleted: a second, minus entry is added.
   ============================================================ */
import { useState } from 'react';
import { Panel, Field, inputCls, MoneyFields, emptyMoney, moneyBody, badAmount, useSave } from './FormParts.jsx';

const Choice = ({ on, onPick, title, children }) => (
  <button type="button" aria-pressed={on} onClick={onPick} className={`w-full text-left rounded-lg border px-3 py-2.5 transition-colors ${on ? 'border-slate-900 bg-slate-50 ring-1 ring-slate-900' : 'border-slate-200 hover:border-slate-400'}`}>
    <span className="block text-sm font-medium text-slate-800">{title}</span>
    <span className="block text-xs text-slate-500 mt-0.5">{children}</span>
  </button>
);

export default function ReversePanel({ payment, onInvoice, fmtCurrency, save: send, onClose, onDone }) {
  const left = Math.round((payment.amount - (payment.reversedAmount || 0)) * 100) / 100;
  const partGone = left !== payment.amount;
  const [kind, setKind] = useState(partGone ? 'refund' : '');
  const [owed, setOwed] = useState(onInvoice ? null : false);
  const [money, setMoney] = useState({ ...emptyMoney(left), method: payment.method ?? 'cash' });
  const [reason, setReason] = useState('');
  const { save, saving, problem } = useSave(send, { said: kind === 'refund' ? 'Refund recorded' : 'Payment reversed', done: onDone });
  const ready = reason.trim().length > 2 && (kind === 'mistake' || (kind === 'refund' && owed !== null && !badAmount(money.amount) && Number(money.amount) <= left));

  return (
    <Panel title={`Reverse or refund ${payment.receiptNumber ?? 'payment'}`} onClose={onClose} saving={saving} problem={problem} saveDisabled={!ready}
      saveLabel={kind === 'refund' ? 'Record refund' : 'Reverse payment'}
      onSubmit={() => save({ kind, reason: reason.trim(), ...(kind === 'refund' ? { ...moneyBody(money), stillOwed: owed } : {}) })}>
      <p className="text-sm text-slate-600">{fmtCurrency(payment.amount)} from {payment.studentName ?? payment.receivedFrom ?? 'unknown'}.{partGone && ` ${fmtCurrency(left)} is left after an earlier refund.`} The original entry stays on record.</p>
      {!partGone && <Choice on={kind === 'mistake'} onPick={() => setKind('mistake')} title="It was entered by mistake">The money was never received, or it is on the wrong {onInvoice ? 'invoice' : 'entry'}. The whole payment is undone{onInvoice ? ' and the invoice owes it again' : ''}.</Choice>}
      <Choice on={kind === 'refund'} onPick={() => setKind('refund')} title="Money was given back">All or part of it was refunded.</Choice>
      {kind === 'refund' && (
        <>
          <MoneyFields value={money} onChange={setMoney} dateLabel="Date given back" accountLabel="Paid from" />
          {onInvoice && (
            <div className="space-y-2">
              <p className="text-xs font-medium text-slate-700">Is this amount still owed on the invoice?</p>
              <Choice on={owed === false} onPick={() => setOwed(false)} title="No, the invoice stays settled">For example a deposit handed back when a learner leaves.</Choice>
              <Choice on={owed === true} onPick={() => setOwed(true)} title="Yes, it is owed again">For example the wrong amount was taken and will be paid again.</Choice>
            </div>
          )}
        </>
      )}
      {kind && <Field label="Reason"><textarea rows={2} required maxLength={300} value={reason} onChange={e => setReason(e.target.value)} className={inputCls} placeholder="Kept with the record" /></Field>}
    </Panel>
  );
}
