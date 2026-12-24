/* ============================================================
   useFocusTrap — modal/slide-over keyboard containment

   Returns a ref to attach to the dialog container. While `active`:
   • moves focus to [data-autofocus] (or the first focusable element)
   • keeps Tab / Shift+Tab inside the container
   • restores focus to whatever was focused before on close
     (pass { restoreFocus: false } when the trap is suspended because a
     nested dialog opened, so the nested dialog's own trap decides where
     focus lands)

   Escape handling stays with each dialog, because nested dialogs
   (e.g. the staff form inside an applicant panel) must decide which
   one closes first.
   ============================================================ */
import { useEffect, useRef } from 'react';

const FOCUSABLE = [
  'a[href]',
  'button:not([disabled])',
  'textarea:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

export default function useFocusTrap(active = true, { restoreFocus = true } = {}) {
  const ref = useRef(null);
  const restoreRef = useRef(restoreFocus);
  restoreRef.current = restoreFocus;

  useEffect(() => {
    if (!active) return undefined;
    const node = ref.current;
    if (!node) return undefined;
    const previous = document.activeElement;

    const focusables = () => [...node.querySelectorAll(FOCUSABLE)].filter(el => (
      el.getAttribute('aria-hidden') !== 'true'
      && !el.hasAttribute('hidden')
      && (el.offsetWidth > 0 || el.offsetHeight > 0 || el === document.activeElement)
    ));

    const target = node.querySelector('[data-autofocus]') || focusables()[0] || node;
    if (target && typeof target.focus === 'function') target.focus();

    function onKeyDown(e) {
      if (e.key !== 'Tab') return;
      const items = focusables();
      if (!items.length) {
        e.preventDefault();
        node.focus();
        return;
      }
      const first = items[0];
      const last = items[items.length - 1];
      const current = document.activeElement;
      if (e.shiftKey) {
        if (current === first || !node.contains(current)) {
          e.preventDefault();
          last.focus();
        }
      } else if (current === last || !node.contains(current)) {
        e.preventDefault();
        first.focus();
      }
    }

    node.addEventListener('keydown', onKeyDown);
    return () => {
      node.removeEventListener('keydown', onKeyDown);
      if (restoreRef.current && previous && typeof previous.focus === 'function' && document.contains(previous)) {
        previous.focus();
      }
    };
  }, [active]);

  return ref;
}
