import { Link } from 'react-router-dom';
import { Helmet } from 'react-helmet-async';
import AppShell from '@/components/layout/AppShell.jsx';
import ProtectedRoute from '@/components/guards/ProtectedRoute.jsx';
import PublicNav from '@/components/landing/PublicNav.jsx';
import { detectSchool } from '@/utils/schoolDetect.js';
import useAuthStore from '@/store/auth.js';

/**
 * Frame for an unknown address. Signed-in people get "Page not found" inside
 * the app, as before. Everyone else used to be sent to the sign-in page.
 */
export default function NotFoundFrame() {
  const signedIn = useAuthStore(s => !!s.session?.user);
  if (signedIn) return <ProtectedRoute><AppShell /></ProtectedRoute>;

  const { isSchool } = detectSchool();
  return (
    <div className="min-h-screen bg-white">
      <Helmet><title>Page not found</title><meta name="robots" content="noindex" /></Helmet>
      {!isSchool && <PublicNav />}
      <main className="flex flex-col items-center justify-center gap-4 px-6 pt-40 pb-24 text-center">
        <h1 className="text-3xl font-bold text-slate-900">Page not found</h1>
        <p className="text-base text-slate-500 max-w-sm">This address doesn't exist or has moved. Check the spelling, or start again below.</p>
        <div className="flex flex-wrap justify-center gap-3 mt-2">
          {!isSchool && <Link to="/" className="rounded-xl bg-slate-900 px-6 py-3 text-sm font-semibold text-white hover:bg-slate-700">Go to the home page</Link>}
          <Link to="/login" className="rounded-xl border border-slate-300 px-6 py-3 text-sm font-semibold text-slate-700 hover:bg-slate-50">Sign in</Link>
        </div>
      </main>
    </div>
  );
}
