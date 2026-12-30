/* ============================================================
   ReversePanel — undo a payment, or refund all or part of it.
   Used for fee payments, for other income, and (`spending`) for money the
   school paid out; `save` sends it.
   Nothing is deleted: a second, minus entry is added.
   ============================================================ */
import { useState } from 'react';
import { Panel, Field, inputCls, MoneyFields, emptyMoney, moneyBody, badAmount, useSave } from './FormParts.jsx';

export const Choice = ({ on, onPick, title, children }) => (
  <button type="button" aria-pressed={on} onClick={onPick} className={`w-full text-left rounded-lg border px-3 py-2.5 transition-colors ${on ? 'border-slate-900 bg-slate-50 ring-1 ring-slate-900' : 'border-slate-200 hover:border-slate-400'}`}>
    <span className="block text-sm font-medium text-slate-800">{title}</span>
    <span className="block text-xs text-slate-500 mt-0.5">{children}</span>
  </button>
);

/** Can this row still be reversed or refunded? A refund can only be undone, once. */
export const canUndo = p => (p.reversesPaymentId ? p.reversalKind === 'refund' && p.amount < 0 : p.amount > (p.reversedAmount || 0));
export const undoLabel = p => (p.reversesPaymentId ? 'Undo refund' : 'Reverse or refund');
/** What a reversing row is called. */
export const undoName = (p, refund = 'Refund') => (p.reversalKind === 'refund' || p.wasRefund ? refund : 'Reversal');

export default function ReversePanel({ spending, payment, onInvoice, fmtCurrency, save: send, onClose, onDone }) {
  const undoing = !!payment.reversesPaymentId; // a refund that was entered by mistake
  const left = undoing ? payment.amount : Math.round((payment.amount - (payment.reversedAmount || 0)) * 100) / 100;
  const partGone = left !== payment.amount;
  const [kind, setKind] = useState(undoing ? 'mistake' : partGone ? 'refund' : '');
  const [owed, setOwed] = useState(onInvoice ? null : false);
  const [money, setMoney] = useState({ ...emptyMoney(left), method: payment.method ?? 'cash' });
  const [reason, setReason] = useState('');
  const { save, saving, problem } = useSave(send, { said: kind === 'refund' ? 'Refund recorded' : undoing ? 'Refund undone' : 'Payment reversed', done: onDone });
  const ready = reason.trim().length > 2 && (kind === 'mistake' || (kind === 'refund' && owed !== null && !badAmount(money.amount) && Number(money.amount) <= left));

  return (
    <Panel title={undoing ? `Undo refund ${payment.receiptNumber}` : `Reverse or refund ${payment.receiptNumber ?? 'payment'}`} onClose={onClose} saving={saving} problem={problem} saveDisabled={!ready}
      saveLabel={kind === 'refund' ? 'Record refund' : undoing ? 'Undo refund' : 'Reverse payment'}
      onSubmit={() => save({ kind, reason: reason.trim(), ...(kind === 'refund' ? { ...moneyBody(money), stillOwed: owed } : {}) })}>
      {undoing ? <p className="text-sm text-slate-600">Use this only if {spending ? 'the money never came back' : 'the money was never given back'}. The refund of {fmtCurrency(-payment.amount)} is undone and the first payment counts in full again{payment.invoiceId ? `, so the ${spending ? 'expense' : 'invoice'} no longer owes this amount` : ''}. Every entry stays on record.</p> : <>
      <p className="text-sm text-slate-600">{fmtCurrency(payment.amount)} {spending ? `to ${payment.payeeName}` : `from ${payment.studentName ?? payment.receivedFrom ?? 'unknown'}`}.{partGone && ` ${fmtCurrency(left)} is left after an earlier refund.`} The original entry stays on record.</p>
      {!partGone && <Choice on={kind === 'mistake'} onPick={() => setKind('mistake')} title="It was entered by mistake">{spending ? 'The money was never paid, or it is on the wrong expense. The whole payment is undone and the expense is to be paid again.' : <>The money was never received, or it is on the wrong {onInvoice ? 'invoice' : 'entry'}. The whole payment is undone{onInvoice ? ' and the invoice owes it again' : ''}.</>}</Choice>}
      <Choice on={kind === 'refund'} onPick={() => setKind('refund')} title={spending ? 'Money came back to the school' : 'Money was given back'}>All or part of it was refunded.</Choice>
      </>}
      {kind === 'refund' && (
        <>
          <MoneyFields spending={spending} value={money} onChange={setMoney} dateLabel={spending ? 'Date it came back' : 'Date given back'} accountLabel={spending ? 'Paid into' : 'Paid from'} />
          {onInvoice && (
            <div className="space-y-2">
              <p className="text-xs font-medium text-slate-700">{spending ? 'Does the school still have to pay this amount?' : 'Is this amount still owed on the invoice?'}</p>
              <Choice on={owed === false} onPick={() => setOwed(false)} title={spending ? 'No, the expense stays settled' : 'No, the invoice stays settled'}>{spending ? 'For example goods were returned.' : 'For example a deposit handed back when a learner leaves.'}</Choice>
              <Choice on={owed === true} onPick={() => setOwed(true)} title={spending ? 'Yes, it is to be paid again' : 'Yes, it is owed again'}>{spending ? 'For example a transfer bounced.' : 'For example the wrong amount was taken and will be paid again.'}</Choice>
            </div>
          )}
        </>
      )}
      {kind && <Field label="Reason"><textarea rows={2} required maxLength={300} value={reason} onChange={e => setReason(e.target.value)} className={inputCls} placeholder="Kept with the record" /></Field>}
    </Panel>
  );
}
