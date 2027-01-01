import { useState, useEffect } from 'react';
import { Link } from 'react-router-dom';
import { ArrowRight, MessageCircle, ShieldCheck } from 'lucide-react';
import { useWaUrl } from '@/hooks/useWaUrl';
import { getPlatformSettings } from '@/utils/landingCMS';
import { PARTNER_SCHOOLS } from '@/data/landingData';
import SocialLinks from '@/components/landing/SocialLinks';
import { reopenCookiePreferences } from '@/utils/analytics.js';

const COLS = [
  {
    heading: 'Product',
    links: [
      { label: 'Platform',          href: '/platform-overview' },
      { label: 'Schools Directory', href: '/schools'        },
      { label: 'Pricing',           href: '/pricing'        },
      { label: 'Security',          href: '/security'       },
      { label: 'Implementation',    href: '/implementation' },
      { label: 'Vision Roadmap',    href: '/roadmap'        },
    ],
  },
  {
    heading: 'Solutions',
    links: [
      { label: 'For Principals',    href: '/solutions/principal'  },
      { label: 'For Teachers',      href: '/solutions/teacher'    },
      { label: 'For Finance',       href: '/solutions/finance'    },
      { label: 'For Parents',       href: '/solutions/parent'     },
      { label: 'For Admissions',    href: '/solutions/admissions' },
    ],
  },
  {
    heading: 'Company',
    links: [
      { label: 'Why Msingi Exists', href: '/why'         },
      { label: 'Founder Story',     href: '/about'       },
      { label: 'Why Schools Choose Us', href: '/why-choose' },
      { label: 'The Msingi Difference', href: '/difference' },
      { label: 'Knowledge Centre',  href: '/knowledge'   },
      { label: 'Refer a School',    href: '/refer'       },
      { label: 'Affiliate Sign-In', href: '/refer/login' },
      { label: 'Contact',           href: '/contact'     },
    ],
  },
  {
    heading: 'Legal',
    links: [
      { label: 'Privacy Policy',    href: '/privacy'     },
      { label: 'Terms of Service',  href: '/terms'       },
      { label: 'Data Processing Agreement', href: '/legal/dpa' },
      { label: 'SLA',               href: '/legal/sla'   },
      { label: 'Accessibility',     href: '/legal/accessibility' },
      { label: 'Responsible AI',    href: '/legal/responsible-ai' },
    ],
  },
];

export default function PublicFooter() {
  const waUrl = useWaUrl();
  // getPlatformSettings() is module-level cached (client/src/utils/landingCMS.js),
  // so this costs nothing extra beyond PublicNav's own identical fetch.
  const [branding, setBranding] = useState(null);
  useEffect(() => { getPlatformSettings().then(setBranding); }, []);
  /* AA on the slate-950 background: slate-500/600/700 all fall short
     (4.2/2.7/2.0:1), so body copy is slate-400 and links slate-300. The
     focus ring is white because the default UA outline is invisible here. */
  const focusOnDark = 'focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-white/90';
  return (
    <footer className="bg-slate-950 text-slate-400">
      <div className="h-px bg-gradient-to-r from-transparent via-slate-800 to-transparent" />

      <div className="max-w-7xl mx-auto px-6 lg:px-8 pt-16 pb-10">
        <div className="grid md:grid-cols-2 lg:grid-cols-6 gap-10 lg:gap-6 mb-12">

          {/* Brand col — spans 2 */}
          <div className="lg:col-span-2">
            <Link to="/" className={`inline-flex items-center gap-2.5 mb-5 group rounded-lg ${focusOnDark}`}>
              {branding?.logoUrl ? (
                <img src={branding.logoUrl} alt="Msingi" className="h-9 w-auto max-w-[160px] object-contain group-hover:scale-105 transition-transform" />
              ) : (
                <div
                  className="w-9 h-9 rounded-xl flex items-center justify-center text-white text-sm font-bold shadow-lg group-hover:scale-105 transition-transform"
                  style={{ backgroundColor: branding?.primaryColor || '#4f46e5' }}
                >
                  M
                </div>
              )}
              <span className="text-lg font-bold text-white tracking-tight">{branding?.platformName || 'Msingi'}</span>
            </Link>
            <p className="text-sm text-slate-400 leading-relaxed mb-6 max-w-xs">
              School management built for Africa — attendance, grades, M-Pesa fees, admissions, report cards, and parent portals in one platform.
            </p>

            <div className="space-y-3 mb-6">
              <a href="mailto:support@msingi.io"
                className={`flex items-center gap-3 text-sm text-slate-300 hover:text-white transition-colors group rounded-lg ${focusOnDark}`}>
                <span className="w-8 h-8 rounded-lg bg-slate-800 group-hover:bg-slate-700 flex items-center justify-center text-[11px] font-bold transition-colors">@</span>
                support@msingi.io
              </a>
              <a href={waUrl} target="_blank" rel="noopener noreferrer"
                className={`flex items-center gap-3 text-sm text-slate-300 hover:text-white transition-colors group rounded-lg ${focusOnDark}`}>
                <span className="w-8 h-8 rounded-lg bg-slate-800 group-hover:bg-[#25D366]/20 flex items-center justify-center transition-colors">
                  <MessageCircle size={13} className="text-[#25D366]" />
                </span>
                WhatsApp us
              </a>
            </div>

            {/* Addresses come from Platform Console → Branding & Settings. */}
            <div className="mb-6 empty:hidden"><SocialLinks links={branding?.socialLinks} /></div>

            <Link to="/contact"
              className={`inline-flex items-center gap-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 px-5 py-2.5 text-sm font-semibold text-white transition-all shadow-lg shadow-indigo-900/40 ${focusOnDark}`}>
              Book a 30-min session <ArrowRight size={13} />
            </Link>

            <div className="mt-6 flex items-start gap-2 p-3 rounded-xl bg-slate-900 border border-slate-800">
              <ShieldCheck size={14} className="text-emerald-500 flex-shrink-0 mt-0.5" />
              <p className="text-[10px] text-slate-400 leading-relaxed">
                African data residency · AES-256 backups · Tenant isolation · Full audit trail · Kenya DPA 2019
              </p>
            </div>
          </div>

          {/* Link cols */}
          {COLS.map(col => (
            <div key={col.heading}>
              <p className="text-[10px] font-bold uppercase tracking-widest text-slate-400 mb-5">{col.heading}</p>
              <ul className="space-y-3">
                {col.links.map(link => (
                  <li key={link.href}>
                    <Link to={link.href} className={`text-sm text-slate-300 hover:text-white transition-colors rounded ${focusOnDark}`}>
                      {link.label}
                    </Link>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>

        {/* Partner school notice */}
        <div className="rounded-xl bg-slate-900 border border-slate-800 p-4 mb-8 flex flex-col sm:flex-row sm:items-center gap-3">
          <div className="flex items-center gap-2 flex-shrink-0">
            <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse" />
            <span className="text-xs font-semibold text-emerald-400">Now Live</span>
          </div>
          <p className="text-xs text-slate-400">
            Msingi is live in <span className="text-slate-200 font-medium">{PARTNER_SCHOOLS.length} schools across Kenya</span> and onboarding partner schools for the 2027 academic year.{' '}
            <Link to="/schools" className={`text-indigo-400 hover:text-indigo-300 transition-colors rounded ${focusOnDark}`}>See the schools</Link>
            {' · '}
            <Link to="/contact" className={`text-indigo-400 hover:text-indigo-300 transition-colors rounded ${focusOnDark}`}>Talk to us about joining →</Link>
          </p>
        </div>
      </div>

      <div className="border-t border-slate-800/60">
        <div className="max-w-7xl mx-auto px-6 lg:px-8 py-5 flex flex-col sm:flex-row items-center justify-between gap-3">
          <p className="text-xs text-slate-400">© {new Date().getFullYear()} Msingi. All rights reserved.</p>
          <div className="flex items-center gap-2">
            <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse" />
            <span className="text-xs text-slate-400">All systems operational</span>
          </div>
          <div className="flex gap-5 text-xs text-slate-400">
            <Link to="/privacy" className={`hover:text-white transition-colors rounded ${focusOnDark}`}>Privacy</Link>
            <Link to="/terms"   className={`hover:text-white transition-colors rounded ${focusOnDark}`}>Terms</Link>
            <Link to="/security" className={`hover:text-white transition-colors rounded ${focusOnDark}`}>Security</Link>
            <button type="button" onClick={reopenCookiePreferences} className={`hover:text-white transition-colors rounded ${focusOnDark}`}>Cookie Preferences</button>
          </div>
        </div>
      </div>
    </footer>
  );
}
