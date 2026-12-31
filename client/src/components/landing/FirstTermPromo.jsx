import { useCallback, useEffect, useRef, useState } from 'react';
import useAuthStore from '@/store/auth';
import { detectSchool } from '@/utils/schoolDetect';
import { getPlatformSettings } from '@/utils/landingCMS';
import { getCookieConsent } from '@/utils/analytics.js';
import './FirstTermPromo.css';

/* First-term offer: a floating 3D card on the public site (v5.342.0).

   Mounted once in main.jsx beside FloatingWidgets, outside RouterProvider,
   so it gets the router as a prop: it follows route changes with
   router.subscribe and goes to the contact form with router.navigate.

   Where it shows: the main site only (never a school's own pages, the
   demo school, a signed-in user or the Platform Console), on the public
   marketing pages below, and only until PROMO_ENDS.

   Order of things for a new visitor: the cookie banner first; once they
   have chosen, the card slides in 3 seconds later. Closing it leaves a
   small round launcher for the rest of the browser session (sessionStorage),
   so it never pops up again on the next page. It also steps aside while
   any modal is open, the same way the cookie banner does. */

export const PROMO_CTA = '/contact?offer=first-term-2027';
const PROMO_ENDS = Date.parse('2027-02-01T00:00:00+03:00');
const STATE_KEY = 'msingi_promo_first_term_2027';
const SHOW_DELAY_MS = 3000;

// The contact form is where the button goes, so the card is not shown there.
const PUBLIC_PATHS = new Set([
  '/', '/why', '/about', '/platform-overview', '/pricing', '/security',
  '/difference', '/why-choose', '/roadmap', '/implementation', '/knowledge',
  '/plans', '/schools', '/demo', '/refer', '/support', '/privacy', '/terms',
]);
const PUBLIC_PREFIXES = ['/solutions/', '/legal/'];

export function isPromoPath(pathname) {
  const p = (pathname || '/').replace(/\/+$/, '') || '/';
  return PUBLIC_PATHS.has(p) || PUBLIC_PREFIXES.some(pre => p.startsWith(pre));
}

const MODAL_SELECTOR = [
  '[role="dialog"]:not([aria-label="Cookie consent"])',
  '[aria-modal="true"]',
  '.fixed.inset-0.z-50',
].join(', ');

function readState() {
  try { return sessionStorage.getItem(STATE_KEY); } catch { return null; }
}
function writeState(v) {
  try { sessionStorage.setItem(STATE_KEY, v); } catch { /* private mode */ }
}

function prefersReducedMotion() {
  return typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
}

export default function FirstTermPromo({ router }) {
  const { isSchool } = detectSchool();
  const isAuthenticated = useAuthStore(s => !!s.session?.user);
  const [path, setPath] = useState(() => window.location.pathname);
  // 'wait' → not yet shown; 'open' → card; 'min' → launcher only
  const [phase, setPhase] = useState(() => {
    const saved = readState();
    return saved === 'min' ? 'min' : saved === 'open' ? 'open' : 'wait';
  });
  const [entered, setEntered] = useState(false);
  const [modalOpen, setModalOpen] = useState(false);
  const [logoUrl, setLogoUrl] = useState(null);
  const [logoFailed, setLogoFailed] = useState(false);
  const cardRef = useRef(null);
  const launcherRef = useRef(null);
  const closeRef = useRef(null);
  const focusAfter = useRef(null);

  const eligible = !isSchool && !isAuthenticated && Date.now() < PROMO_ENDS && isPromoPath(path);

  useEffect(() => router?.subscribe?.(state => setPath(state.location.pathname)), [router]);

  // The real logo, as uploaded in Platform Console → Branding.
  useEffect(() => {
    if (!eligible || logoUrl) return;
    getPlatformSettings().then(s => { if (s?.logoUrl) setLogoUrl(s.logoUrl); }).catch(() => {});
  }, [eligible, logoUrl]);

  // First appearance: after the cookie decision, then a 3 second pause.
  useEffect(() => {
    if (!eligible || phase !== 'wait') return undefined;
    let timer = 0;
    const poll = setInterval(() => {
      if (getCookieConsent() === null || timer) return;
      clearInterval(poll);
      timer = setTimeout(() => setPhase('open'), SHOW_DELAY_MS);
    }, 500);
    return () => { clearInterval(poll); if (timer) clearTimeout(timer); };
  }, [eligible, phase]);

  // Slide-in: mount hidden, then flip to the entered state on the next frame.
  useEffect(() => {
    if (phase !== 'open' || !eligible) { setEntered(false); return undefined; }
    const f = requestAnimationFrame(() => requestAnimationFrame(() => setEntered(true)));
    return () => cancelAnimationFrame(f);
  }, [phase, eligible]);

  // Step aside while a modal is open.
  useEffect(() => {
    if (!eligible || phase === 'wait') return undefined;
    const update = () => setModalOpen(!!document.querySelector(MODAL_SELECTOR));
    update();
    let frame = 0;
    const observer = new MutationObserver(() => {
      if (frame) return;
      frame = requestAnimationFrame(() => { frame = 0; update(); });
    });
    observer.observe(document.body, { childList: true, subtree: true });
    return () => { observer.disconnect(); if (frame) cancelAnimationFrame(frame); };
  }, [eligible, phase]);

  // Move focus to whichever control replaced the one that was clicked.
  useEffect(() => {
    const target = focusAfter.current;
    if (!target) return;
    focusAfter.current = null;
    (target === 'launcher' ? launcherRef : closeRef).current?.focus();
  }, [phase]);

  const minimise = useCallback(() => {
    const hadFocus = cardRef.current?.contains(document.activeElement);
    if (hadFocus) focusAfter.current = 'launcher';
    writeState('min');
    setPhase('min');
  }, []);

  const reopen = useCallback(() => {
    focusAfter.current = 'close';
    writeState('open');
    setPhase('open');
  }, []);

  function onKeyDown(e) {
    if (e.key === 'Escape') { e.stopPropagation(); minimise(); }
  }

  // A gentle tilt that follows the pointer (mouse and pen only).
  function onPointerMove(e) {
    if (e.pointerType === 'touch' || prefersReducedMotion()) return;
    const el = cardRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const x = (e.clientX - r.left) / r.width - 0.5;
    const y = (e.clientY - r.top) / r.height - 0.5;
    el.style.setProperty('--ftp-ry', `${(-5 + x * 10).toFixed(2)}deg`);
    el.style.setProperty('--ftp-rx', `${(3 - y * 8).toFixed(2)}deg`);
  }
  function onPointerLeave() {
    const el = cardRef.current;
    if (!el) return;
    el.style.removeProperty('--ftp-ry');
    el.style.removeProperty('--ftp-rx');
  }

  function goToForm(e) {
    if (!router || e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
    e.preventDefault();
    router.navigate(PROMO_CTA);
  }

  if (!eligible || phase === 'wait' || modalOpen) return null;

  if (phase === 'min') {
    return (
      <button
        ref={launcherRef}
        type="button"
        className="ftp-launcher"
        onClick={reopen}
        aria-label="Show the offer: 100% off your first term"
        title="100% off your first term"
      >
        <span className="ftp-launcher-ring" aria-hidden="true" />
        <span className="ftp-launcher-pct" aria-hidden="true">%</span>
      </button>
    );
  }

  return (
    <aside
      className="ftp-root"
      data-entered={entered ? 'true' : 'false'}
      aria-label="Msingi ERP offer: 100% off your first term"
      onKeyDown={onKeyDown}
    >
      <div className="ftp-stage">
        <div ref={cardRef} className="ftp-card" onPointerMove={onPointerMove} onPointerLeave={onPointerLeave}>
          <span className="ftp-glass" aria-hidden="true" />
          <span className="ftp-ring" aria-hidden="true" />
          <span className="ftp-prism" aria-hidden="true" />

          <button ref={closeRef} type="button" className="ftp-close" onClick={minimise} aria-label="Minimise the offer">
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" aria-hidden="true">
              <path d="M6 6l12 12M18 6L6 18" />
            </svg>
          </button>

          <div className="ftp-brand">
            {logoUrl && !logoFailed ? (
              <img src={logoUrl} alt="Msingi ERP" className="ftp-logo" onError={() => setLogoFailed(true)} />
            ) : (
              <span className="ftp-brand-text">Msingi ERP</span>
            )}
          </div>

          <div className="ftp-hero">
            <p className="ftp-off">
              <span className="ftp-off-num">100%</span>
              <span className="ftp-off-word">OFF</span>
            </p>
            <div className="ftp-coin-wrap" aria-hidden="true">
              <div className="ftp-coin">
                {Array.from({ length: 10 }, (_, i) => (
                  <span key={i} className="ftp-coin-edge" style={{ transform: `translateZ(${((i - 4.5) * 1.3).toFixed(1)}px)` }} />
                ))}
                <span className="ftp-coin-face ftp-coin-front">%</span>
                <span className="ftp-coin-face ftp-coin-back">%</span>
              </div>
              <span className="ftp-coin-shadow" />
            </div>
          </div>

          <p className="ftp-term">YOUR FIRST TERM</p>
          <p className="ftp-fee">You only pay the one-time setup fee.</p>
          <p className="ftp-live">REGISTER TODAY AND BE LIVE IN JANUARY 2027.</p>

          <a href={PROMO_CTA} className="ftp-cta" onClick={goToForm}>
            REGISTER TODAY <span aria-hidden="true">→</span>
          </a>

          <p className="ftp-tagline">Your School. One Connected System.</p>
        </div>
      </div>
    </aside>
  );
}
