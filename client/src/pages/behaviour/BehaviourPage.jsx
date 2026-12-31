/* ============================================================
   BehaviourPage — tab-routing shell (was 1268 lines)
   Decomposed into: bpsConstants.js (pre-existing) +
   BehaviourPrimitives.jsx + OverviewTab · AwardTab ·
   IncidentsTab · AppealsTab · HousesTab · CategoriesTab
   ============================================================ */
import { useState } from 'react';
import { AnimatePresence } from 'framer-motion';
import { BarChart3, Star, Scale, Send, Home, Tag, MessageCircle } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { behaviour as behaviourApi } from '@/api/client.js';
import useAuthStore from '@/store/auth.js';
import { useAccess } from '@/hooks/useAccess.js';
import OverviewTab   from './components/OverviewTab.jsx';
import AwardTab      from './components/AwardTab.jsx';
import IncidentsTab  from './components/IncidentsTab.jsx';
import AppealsTab    from './components/AppealsTab.jsx';
import HousesTab     from './components/HousesTab.jsx';
import CategoriesTab from './components/CategoriesTab.jsx';
import ParentRepliesTab from './components/ParentRepliesTab.jsx';

export default function BehaviourPage() {
  const [chosen, setTab] = useState('overview');
  const access   = useAccess();
  const canView  = access.row('behaviour', 'view') || access.duty('behaviour');
  const canAward = access.row('behaviour', 'create', 'create') || access.duty('behaviour');
  const role    = useAuthStore(s => s.session?.user?.role ?? '');
  // v5.279.0: role floor, or its own Settings row ticked (the row itself, never the general module grant, so roles never re-saved in Settings look exactly as before). Categories save through
  // behaviourAccess('create'|'update'|'delete') (behaviour.js).
  const can     = useAuthStore(s => s.can);
  const isAdmin = role === 'admin' || role === 'superadmin' || can('behaviour__edit', 'update');

  // Unread parent replies (v5.266.0) — badge on the Parent Replies tab.
  const { data: repliesData } = useQuery({
    queryKey: ['behaviour', 'replies', 'inbox'],
    queryFn: () => behaviourApi.replies.inbox().then(r => r.data),
    refetchInterval: 60_000,
    enabled: canView,
  });
  const unreadReplies = repliesData?.unreadTotal ?? 0;

  const TABS = [
    ...(canView ? [{ id: 'overview', label: 'Overview', icon: BarChart3 }] : []),
    ...(canAward ? [{ id: 'award', label: 'Award Points', icon: Star }] : []),
    ...(canView ? [
    { id: 'incidents',  label: 'Incidents',     icon: Scale     },
    { id: 'appeals',    label: 'Appeals',       icon: Send      },
    { id: 'replies',    label: 'Parent Replies', icon: MessageCircle, badge: unreadReplies },
    { id: 'houses',     label: 'Houses',        icon: Home      },
    ] : []),
    ...(isAdmin ? [{ id: 'categories', label: 'Categories', icon: Tag }] : []),
  ];
  const tab = TABS.some(t => t.id === chosen) ? chosen : TABS[0]?.id;

  return (
    <div className="min-h-screen bg-slate-50">
      {/* Header */}
      <div className="bg-white border-b border-slate-200 px-6 py-5">
        <div className="max-w-screen-xl mx-auto">
          <h1 className="text-xl font-semibold text-slate-900 tracking-tight">Behaviour Points</h1>
          <p className="text-sm text-slate-500 mt-0.5">
            Behaviour Point System — merit awards, demerit logging, intervention stages, and appeals
          </p>
        </div>
      </div>

      {/* Tab bar */}
      <div className="bg-white border-b border-slate-200 px-6">
        <div className="max-w-screen-xl mx-auto flex gap-0 overflow-x-auto">
          {TABS.map(t => {
            const Icon   = t.icon;
            const active = tab === t.id;
            return (
              <button
                key={t.id}
                onClick={() => setTab(t.id)}
                className={`flex items-center gap-2 px-4 py-3.5 text-sm font-medium border-b-2 transition-colors whitespace-nowrap ${
                  active
                    ? 'border-slate-900 text-slate-900'
                    : 'border-transparent text-slate-500 hover:text-slate-700 hover:border-slate-300'
                }`}
              >
                <Icon size={14} />
                {t.label}
                {t.badge > 0 && <span className="ml-0.5 px-1.5 py-0.5 rounded-full bg-indigo-600 text-white text-[10px] font-semibold leading-none">{t.badge}</span>}
              </button>
            );
          })}
        </div>
      </div>

      {/* Tab content */}
      <div className="max-w-screen-xl mx-auto px-6 py-5">
        <AnimatePresence mode="wait">
          {tab === 'overview'   && <OverviewTab   key="overview"   />}
          {tab === 'award'      && <AwardTab      key="award"      />}
          {tab === 'incidents'  && <IncidentsTab  key="incidents"  />}
          {tab === 'appeals'    && <AppealsTab    key="appeals"    />}
          {tab === 'replies'    && <ParentRepliesTab key="replies" />}
          {tab === 'houses'     && <HousesTab     key="houses"     />}
          {tab === 'categories' && <CategoriesTab key="categories" />}
        </AnimatePresence>
      </div>
    </div>
  );
}
