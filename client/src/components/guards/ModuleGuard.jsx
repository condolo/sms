/* Around every signed-in page: an address whose module this person's role does not
   include shows a plain notice instead of the page (v5.345.0). */
import { Link, Outlet, useLocation } from 'react-router-dom';
import { Lock } from 'lucide-react';
import { useAccess } from '@/hooks/useAccess.js';

export function NotForYourRole() {
  return (
    <div className="flex min-h-[60vh] items-center justify-center p-6" data-testid="not-for-your-role">
      <div className="max-w-sm rounded-xl border border-slate-200 bg-white p-8 text-center">
        <Lock size={26} className="mx-auto text-slate-300" />
        <h1 className="mt-3 text-base font-semibold text-slate-900">This page is not part of your role</h1>
        <p className="mt-1.5 text-sm text-slate-500">If you need it, ask your school admin to tick it for you under Settings → Roles &amp; Permissions.</p>
        <Link to="/dashboard" className="mt-4 inline-block text-sm font-medium text-violet-600 hover:text-violet-700">Back to the dashboard</Link>
      </div>
    </div>
  );
}

export default function ModuleGuard() {
  const { pathname } = useLocation();
  const access = useAccess();
  return access.path(pathname) ? <Outlet /> : <NotForYourRole />;
}
