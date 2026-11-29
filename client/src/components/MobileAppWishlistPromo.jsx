import { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { ArrowRight, CheckCircle2, Loader2, Mail, Smartphone, Users, X } from 'lucide-react';

import { mobileApp } from '@/api/client.js';
import useAuthStore from '@/store/auth.js';

const DISMISS_KEY = 'msingi.androidTrialPromoDismissed';

function wasDismissed() {
  try { return sessionStorage.getItem(DISMISS_KEY) === '1'; } catch { return false; }
}

/**
 * Android trial-access wishlist. Rendered by each dashboard because the
 * parent/student/group portals deliberately do not share AppShell.
 */
export default function MobileAppWishlistPromo() {
  const session = useAuthStore(s => s.session);
  const can = useAuthStore(s => s.can.bind(s));
  const canManage = ['admin', 'superadmin'].includes(session?.user?.role) || can('settings');

  const [open, setOpen] = useState(false);
  const [dismissed, setDismissed] = useState(wasDismissed);
  const [email, setEmail] = useState('');
  const [joinedEmail, setJoinedEmail] = useState('');

  const join = useMutation({
    mutationFn: (value) => mobileApp.joinWishlist({ email: value }),
    onSuccess: (res) => {
      setJoinedEmail(res?.data?.email || email);
      setEmail('');
    },
  });

  const requests = useQuery({
    queryKey: ['mobile-app-wishlist'],
    queryFn: () => mobileApp.listWishlist({ limit: 20 }),
    enabled: open && canManage,
  });

  if (dismissed) return null;

  function dismiss() {
    setDismissed(true);
    try { sessionStorage.setItem(DISMISS_KEY, '1'); } catch { /* session-only hint */ }
  }

  const requestRows = requests.data?.data?.items ?? [];

  return (
    <aside
      aria-label="Try Msingi on Android"
      className="fixed bottom-4 right-4 left-4 z-[60] sm:left-auto sm:w-[380px]"
    >
      {!open ? (
        <div className="group flex w-full items-center gap-2 rounded-2xl border border-slate-200 bg-white p-2 pr-3 shadow-xl shadow-slate-900/10 transition hover:-translate-y-0.5 hover:border-indigo-200">
          <button
            type="button"
            onClick={() => setOpen(true)}
            className="flex min-w-0 flex-1 items-center gap-3 rounded-xl text-left"
          >
            <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-indigo-50 text-indigo-600">
              <Smartphone size={20} aria-hidden="true" />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block text-sm font-semibold text-slate-800">Try Msingi on Android</span>
              <span className="block text-xs text-slate-400">Join the mobile app wishlist</span>
            </span>
            <ArrowRight size={16} className="text-slate-300 group-hover:text-indigo-500" aria-hidden="true" />
          </button>
          <button
            type="button"
            aria-label="Dismiss Android app wishlist"
            onClick={dismiss}
            className="rounded-md p-1 text-slate-300 hover:bg-slate-100 hover:text-slate-500"
          >
            <X size={14} aria-hidden="true" />
          </button>
        </div>
      ) : (
        <div className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-xl shadow-slate-900/10">
          <div className="flex items-start gap-3 border-b border-slate-100 px-4 py-4">
            <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-indigo-50 text-indigo-600">
              <Smartphone size={20} aria-hidden="true" />
            </span>
            <div className="min-w-0 flex-1">
              <h2 className="text-sm font-semibold text-slate-800">Try Msingi on Android</h2>
              <p className="mt-0.5 text-xs leading-relaxed text-slate-400">
                Leave a Google email and we&apos;ll add it to the Android testing wishlist.
              </p>
            </div>
            <button type="button" onClick={dismiss} aria-label="Dismiss Android app wishlist" className="rounded-md p-1 text-slate-300 hover:bg-slate-100 hover:text-slate-500">
              <X size={15} aria-hidden="true" />
            </button>
          </div>

          <div className="space-y-3 px-4 py-4">
            {joinedEmail ? (
              <div className="flex items-start gap-2 rounded-xl bg-emerald-50 px-3 py-3 text-emerald-800">
                <CheckCircle2 size={16} className="mt-0.5 shrink-0" aria-hidden="true" />
                <div className="text-xs leading-relaxed">
                  <p className="font-semibold">You&apos;re on the wishlist.</p>
                  <p className="mt-0.5 break-all">{joinedEmail}</p>
                </div>
              </div>
            ) : (
              <form
                onSubmit={(e) => { e.preventDefault(); join.mutate(email.trim()); }}
                className="space-y-2"
              >
                <label htmlFor="android-trial-email" className="text-[11px] font-semibold uppercase tracking-wide text-slate-400">
                  Google email
                </label>
                <div className="flex gap-2">
                  <div className="relative min-w-0 flex-1">
                    <Mail size={14} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-slate-300" aria-hidden="true" />
                    <input
                      id="android-trial-email"
                      type="email"
                      required
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      placeholder="name@gmail.com"
                      className="w-full rounded-lg border border-slate-200 py-2.5 pl-9 pr-3 text-sm text-slate-700 outline-none transition focus:border-indigo-400 focus:ring-2 focus:ring-indigo-100"
                    />
                  </div>
                  <button
                    type="submit"
                    disabled={join.isPending || !email.trim()}
                    className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-indigo-600 px-3.5 py-2.5 text-xs font-semibold text-white transition hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {join.isPending ? <Loader2 size={14} className="animate-spin" aria-hidden="true" /> : null}
                    Join
                  </button>
                </div>
                {join.isError && <p className="text-xs text-red-600">{join.error?.message || 'Could not join the wishlist.'}</p>}
              </form>
            )}

            {canManage && (
              <div className="border-t border-slate-100 pt-3">
                <div className="flex items-center gap-2 text-xs font-semibold text-slate-500">
                  <Users size={14} aria-hidden="true" />
                  {requests.isLoading ? 'Loading requests…' : `${requests.data?.data?.total ?? requestRows.length} wishlist request${(requests.data?.data?.total ?? requestRows.length) === 1 ? '' : 's'}`}
                </div>
                {requestRows.length > 0 && (
                  <ul className="mt-2 max-h-32 space-y-1 overflow-y-auto">
                    {requestRows.map((row) => (
                      <li key={row.id || row.email} className="flex items-center justify-between gap-3 rounded-lg bg-slate-50 px-2.5 py-2 text-xs">
                        <span className="min-w-0 truncate text-slate-600">{row.email}</span>
                        <span className="shrink-0 text-[10px] font-medium text-slate-400">{row.status || 'waiting'}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </aside>
  );
}
