/* ============================================================
   RemarkBox — the class teacher / principal / sports remark box on a
   report card (v5.306.0), used by StudentReportCard and
   KgStudentReportCard.

   The old box was three lines tall, could not be stretched, and stopped
   taking text at the limit without saying so. This one grows with the
   text and shows how many characters are left.
   ============================================================ */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { REMARK_MAX } from './remarkForm';

const WARN_AT = 100; // characters left

export default function RemarkBox({ label, value, onChange }) {
  const ref = useRef(null);
  const [focused, setFocused] = useState(false);
  const text = value ?? '';
  const left = REMARK_MAX - text.length;

  const fit = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    // scrollHeight is 0 while the card is hidden: leave the default height.
    if (el.scrollHeight) el.style.height = `${el.scrollHeight + el.offsetHeight - el.clientHeight}px`;
  }, []);

  useLayoutEffect(fit, [text, fit]);

  // A hidden card being opened, or the window changing width, re-wraps the text.
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return undefined;
    let width = el.offsetWidth;
    const ro = new ResizeObserver(() => {
      if (el.offsetWidth === width) return;
      width = el.offsetWidth;
      fit();
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [fit]);

  return (
    <label className="flex flex-col gap-1">
      <span className="text-[10px] font-semibold text-slate-500 uppercase tracking-wider">{label}</span>
      <textarea
        ref={ref}
        value={text}
        onChange={e => onChange(e.target.value)}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        rows={5}
        maxLength={REMARK_MAX}
        className="w-full text-xs leading-relaxed text-slate-700 border border-slate-200 rounded-md px-2.5 py-1.5 resize-none overflow-hidden focus:outline-none focus:ring-1 focus:ring-indigo-400"
      />
      {(focused || left <= WARN_AT) && (
        <span className={`text-[10px] self-end ${left <= 0 ? 'text-red-600 font-semibold' : left <= WARN_AT ? 'text-amber-600' : 'text-slate-400'}`}>
          {left <= 0 ? `Limit reached (${REMARK_MAX} characters)` : `${left} characters left`}
        </span>
      )}
    </label>
  );
}
