import { useState, useEffect, useLayoutEffect } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { AnimatePresence, motion } from 'framer-motion';
import { Menu, X, ChevronDown } from 'lucide-react';
import { EASE } from '@/utils/animations';
import { setFavicon, DEFAULT_FAVICON } from '@/utils/favicon.js';
import { getPlatformSettings } from '@/utils/landingCMS';

const NAV = [
  {
    label: 'Why Msingi',
    href: '/why',
    children: [
      { label: 'Why We Exist',        href: '/why'      },
      { label: 'The Msingi Difference', href: '/difference' },
      { label: 'Why Schools Choose Us', href: '/why-choose' },
      { label: 'Founder Story',        href: '/about'    },
      { label: 'Vision Roadmap',       href: '/roadmap'  },
    ],
  },
  {
    label: 'Platform',
    href: '/platform-overview',
    children: [
      { label: 'Platform Overview',    href: '/platform-overview'        },
      // Kept under Platform rather than top-level: at the lg breakpoint
      // (~1024px) the top-level row already wraps its longest labels, and
      // one more item crowds it further. The footer and the landing-page
      // CTA still link straight to /schools.
      { label: 'Schools Directory',    href: '/schools'                  },
      { label: 'For Principals',       href: '/solutions/principal'   },
      { label: 'For Teachers',         href: '/solutions/teacher'     },
      { label: 'For Finance',          href: '/solutions/finance'     },
      { label: 'For Parents',          href: '/solutions/parent'      },
      { label: 'For Admissions',       href: '/solutions/admissions'  },
      { label: 'Implementation',       href: '/implementation'  },
    ],
  },
  { label: 'Pricing',   href: '/pricing'  },
  { label: 'Refer & Earn', href: '/refer' },
  { label: 'Security',  href: '/security' },
  { label: 'About',     href: '/about'    },
];

export default function PublicNav() {
  const [scrolled,    setScrolled]    = useState(false);
  const [mobileOpen,  setMobileOpen]  = useState(false);
  const [openDropdown, setOpenDropdown] = useState(null);
  const [branding,    setBranding]    = useState(null); // {logoUrl, faviconUrl, primaryColor} once fetched
  const location = useLocation();

  useEffect(() => { window.scrollTo({ top: 0, behavior: 'instant' }); }, [location.pathname]);

  // Defensive favicon reset — every public/marketing page renders this nav,
  // so this is the one place that guarantees a stray school favicon (left
  // behind by AppShell/Login, which can only clean up via React unmount —
  // a no-op on a hard navigation/reload, since the browser tears down that
  // JS context before any cleanup runs) never lingers on the public site.
  // Runs once immediately with the safe static default, then again once the
  // platform's own custom favicon (if any) has loaded — never the other way
  // around, so a slow settings fetch can't leave the default showing stale.
  // Title is intentionally untouched here — each page sets its own via
  // react-helmet-async.
  useLayoutEffect(() => { setFavicon(DEFAULT_FAVICON); }, []);
  useEffect(() => {
    getPlatformSettings().then(s => {
      setBranding(s);
      if (s.faviconUrl) setFavicon(s.faviconUrl);
    });
  }, []);

  useEffect(() => {
    function onScroll() {
      setScrolled(window.scrollY > 20);
      if (window.scrollY > 10) setMobileOpen(false);
    }
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, []);

  useEffect(() => {
    setMobileOpen(false);
    setOpenDropdown(null);
  }, [location.pathname]);

  return (
    <motion.nav
      initial={{ opacity: 0, y: -8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.35, ease: EASE }}
      className={`fixed top-0 inset-x-0 z-50 transition-all duration-300 ${
        scrolled || mobileOpen
          ? 'bg-indigo-50/90 backdrop-blur-md shadow-sm border-b border-indigo-100'
          : 'bg-indigo-50/70 backdrop-blur-sm'
      }`}
    >
      <div className="max-w-7xl mx-auto px-6 lg:px-8 h-16 flex items-center justify-between">
        {/* Logo only — wordmark dropped per request; the logo now carries
            the whole mark on its own, so it's sized up from the old
            icon-plus-text lockup (h-7 -> h-11). */}
        <Link to="/" className="flex items-center group flex-shrink-0" aria-label={branding?.platformName || 'Msingi — home'}>
          {branding?.logoUrl ? (
            /* The uploaded logo has white lettering and wide clear margins, so it
               needs a dark ground and a small zoom to be readable. */
            <span className="h-11 overflow-hidden rounded-xl bg-[#101A36] flex items-center">
              <img src={branding.logoUrl} alt={branding?.platformName || 'Msingi'} className="h-11 w-auto max-w-[180px] object-contain scale-[1.45]" />
            </span>
          ) : (
            <div
              className={`w-10 h-10 rounded-lg flex items-center justify-center text-white text-sm font-bold transition-colors ${branding?.primaryColor ? '' : 'bg-slate-900 group-hover:bg-indigo-600'}`}
              style={branding?.primaryColor ? { backgroundColor: branding.primaryColor } : undefined}
            >
              M
            </div>
          )}
        </Link>

        {/* Desktop nav */}
        <div className="hidden lg:flex items-center gap-1">
          {NAV.map(item => (
            <div key={item.label} className="relative"
              onMouseEnter={() => item.children && setOpenDropdown(item.label)}
              onMouseLeave={() => setOpenDropdown(null)}
            >
              {item.children ? (
                <>
                  <button className="flex items-center gap-1 px-3.5 py-2 rounded-lg text-base font-medium text-slate-700 hover:text-slate-900 hover:bg-white/60 transition-all">
                    {item.label}
                    <ChevronDown size={13} className={`transition-transform ${openDropdown === item.label ? 'rotate-180' : ''}`} />
                  </button>
                  <AnimatePresence>
                    {openDropdown === item.label && (
                      <motion.div
                        initial={{ opacity: 0, y: 4 }}
                        animate={{ opacity: 1, y: 0 }}
                        exit={{ opacity: 0, y: 4 }}
                        transition={{ duration: 0.15 }}
                        className="absolute top-full left-0 mt-1 w-52 bg-white rounded-xl shadow-lg border border-slate-200/80 py-2 z-50"
                      >
                        {item.children.map(child => (
                          <Link key={child.href} to={child.href}
                            className="block px-4 py-2.5 text-base text-slate-600 hover:text-slate-900 hover:bg-slate-50 transition-colors">
                            {child.label}
                          </Link>
                        ))}
                      </motion.div>
                    )}
                  </AnimatePresence>
                </>
              ) : (
                <Link to={item.href}
                  className={`px-3.5 py-2 rounded-lg text-base font-medium transition-all ${
                    location.pathname === item.href
                      ? 'text-slate-900 bg-white/70'
                      : 'text-slate-700 hover:text-slate-900 hover:bg-white/60'
                  }`}>
                  {item.label}
                </Link>
              )}
            </div>
          ))}
        </div>

        {/* Actions */}
        <div className="flex items-center gap-2">
          <button
            onClick={() => setMobileOpen(o => !o)}
            aria-label="Toggle menu"
            aria-expanded={mobileOpen}
            aria-controls="public-mobile-menu"
            className="lg:hidden w-10 h-10 rounded-lg flex items-center justify-center text-slate-600 hover:bg-white/60 transition-colors focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-indigo-600">
            {mobileOpen ? <X size={18} /> : <Menu size={18} />}
          </button>
          <Link to="/login"
            className="hidden lg:block px-4 py-2 text-base font-medium text-slate-600 hover:text-slate-900 transition-colors">
            Login
          </Link>
          <Link to="/demo"
            className="rounded-xl bg-slate-900 px-4 py-2 text-base font-semibold text-white hover:bg-indigo-600 transition-all shadow-sm">
            Book a Demo
          </Link>
        </div>
      </div>

      {/* Mobile menu */}
      <AnimatePresence>
        {mobileOpen && (
          <motion.div
            key="mobile"
            id="public-mobile-menu"
            role="region"
            aria-label="Mobile menu"
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: 'auto' }}
            exit={{ opacity: 0, height: 0 }}
            transition={{ duration: 0.2, ease: EASE }}
            className="lg:hidden max-h-[calc(100dvh-4rem)] overflow-y-auto overscroll-contain border-t border-indigo-100 bg-indigo-50/95 backdrop-blur-md"
          >
            <div className="px-5 py-4 flex flex-col gap-1">
              {NAV.map(item => (
                <div key={item.label}>
                  <Link to={item.href}
                    className="block px-3 py-2.5 rounded-xl text-base font-medium text-slate-700 hover:bg-white/60 transition-colors">
                    {item.label}
                  </Link>
                  {item.children && (
                    <div className="pl-4 mt-0.5 mb-1 space-y-0.5">
                      {item.children.slice(1).map(child => (
                        <Link key={child.href} to={child.href}
                          className="block px-3 py-2 rounded-lg text-base text-slate-500 hover:text-slate-800 hover:bg-white/60 transition-colors">
                          {child.label}
                        </Link>
                      ))}
                    </div>
                  )}
                </div>
              ))}
              <div className="h-px bg-indigo-100 my-2" />
              <Link to="/login" className="block px-3 py-2.5 rounded-xl text-base font-medium text-slate-600 hover:bg-white/60">Login</Link>
              <Link to="/demo" className="block rounded-xl bg-slate-900 px-4 py-3 text-base font-semibold text-white text-center hover:bg-indigo-600 transition-all">
                Book a Demo
              </Link>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </motion.nav>
  );
}
