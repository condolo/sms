/* ============================================================
   Wrapped — the term/year recap page (parent + student roles).

   One deck per child for a family (never a sibling comparison), the
   student's own deck for a student. Every card is server-composed and
   already shaped, so this page adds nothing to the copy: it picks the
   audience, hands the deck to the deck component and stays out of the
   way.
   ============================================================ */
import { useMemo } from 'react';
import { Sparkles } from 'lucide-react';
import WrappedDeck from '@/components/share/WrappedDeck.jsx';
import useAuthStore from '@/store/auth.js';

export default function WrappedPage() {
  const role = useAuthStore(s => s.session?.user?.role ?? '');
  const session = useAuthStore(s => s.session);
  const isGuardian = role === 'parent' || role === 'guardian';

  /* The school's own public-safe brand colours — the same two fields the
     server's public share page renders, so a shared card and the app
     agree. Read from the session the school switch already loaded. */
  const school = useMemo(() => {
    const s = session?.school || session?.user?.school || {};
    return {
      name:        s.name || s.shortName || 'School',
      shortName:   s.shortName || s.name || 'School',
      primaryColor: s.primaryColor || null,
      logoUrl:      s.logoUrl || null,
      tagline:      s.tagline || null,
    };
  }, [session]);

  /* The child's sharing consent, for the share dialog's photo toggle.
     Absent for a student viewing their own deck (they are the subject —
     their consent is their own account's, not a flag on a child row). */
  const consent = session?.sharingConsent || null;

  return (
    <div className="min-h-screen bg-slate-50">
      <div className="bg-gradient-to-br from-violet-700 via-purple-700 to-fuchsia-700 px-6 pt-5 pb-6">
        <div className="max-w-3xl mx-auto">
          <div className="flex items-center gap-3.5">
            <div className="w-10 h-10 rounded-xl bg-white/20 border border-white/30 flex items-center justify-center shrink-0">
              <Sparkles size={20} className="text-white" />
            </div>
            <div>
              <h1 className="text-lg font-bold text-white leading-tight">Wrapped</h1>
              <p className="text-violet-100 text-xs mt-0.5">
                {isGuardian ? 'Your family’s term, one card at a time' : 'Your term, one card at a time'}
              </p>
            </div>
          </div>
        </div>
      </div>

      <div className="max-w-3xl mx-auto px-4 sm:px-6 py-5">
        <WrappedDeck
          audience={isGuardian ? 'parent' : 'student'}
          school={school}
          consent={consent}
        />
      </div>
    </div>
  );
}