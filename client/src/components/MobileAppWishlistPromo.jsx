import { useState } from 'react';
import { ArrowRight, Smartphone, X } from 'lucide-react';

const DISMISS_KEY = 'msingi.androidTestPromoDismissed';
const TEST_LINK = 'https://play.google.com/apps/testing/io.msingi.app';

function wasDismissed() {
  try { return sessionStorage.getItem(DISMISS_KEY) === '1'; } catch { return false; }
}

/** Android closed-beta promo, rendered by every dashboard shell. */
export default function MobileAppTestPromo() {
  const [dismissed, setDismissed] = useState(wasDismissed);
  if (dismissed) return null;

  function dismiss() {
    setDismissed(true);
    // Return focus to the page rather than leaving it on document.body.
    const main = document.querySelector('main');
    if (main) {
      main.setAttribute('tabindex', '-1');
      main.focus({ preventScroll: true });
      setTimeout(() => main.removeAttribute('tabindex'), 0);
    }
    try { sessionStorage.setItem(DISMISS_KEY, '1'); } catch { /* session-only hint */ }
  }

  return (
    <aside
      aria-label="Try Msingi on Android"
      className="mb-4 w-full max-w-[520px]"
    >
      <div className="flex w-full items-center gap-2 rounded-2xl bg-white p-2 pr-3 ring-1 ring-slate-200 shadow-sm">
        <a
          href={TEST_LINK}
          target="_blank"
          rel="noopener noreferrer"
          className="flex min-w-0 flex-1 touch-manipulation items-center gap-3 rounded-xl text-left focus-visible:ring-2 focus-visible:ring-indigo-600 focus-visible:ring-offset-2"
        >
          <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-indigo-50 text-indigo-600">
            <Smartphone size={20} aria-hidden="true" />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block text-sm font-semibold text-slate-800">Try Msingi on Android</span>
            <span className="block text-xs text-slate-600">Join the Android beta</span>
          </span>
          <ArrowRight size={16} className="shrink-0 text-slate-500" aria-hidden="true" />
        </a>
        <button
          type="button"
          aria-label="Dismiss Android app beta promo"
          onClick={dismiss}
          className="flex min-h-11 min-w-11 shrink-0 touch-manipulation items-center justify-center rounded-md text-slate-500 hover:bg-slate-100 hover:text-slate-700 focus-visible:ring-2 focus-visible:ring-indigo-400 focus-visible:ring-offset-2 sm:min-h-8 sm:min-w-8"
        >
          <X size={16} aria-hidden="true" />
        </button>
      </div>
    </aside>
  );
}