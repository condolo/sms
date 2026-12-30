/* SubTabs — the row of tabs under a Finance section. The open tab lives in the
   address (?tab=), so links and the Back button work. */
import { useSearchParams } from 'react-router-dom';

export function useSubTab(tabs) {
  const [params, setParams] = useSearchParams();
  const wanted = params.get('tab');
  const tab = tabs.some(t => t.id === wanted) ? wanted : tabs[0]?.id;
  return [tab, id => setParams(id === tabs[0]?.id ? {} : { tab: id })];
}

export function SubTabs({ tabs, tab, onPick }) {
  if (tabs.length < 2) return null;
  return (
    <nav aria-label="Finance tabs" className="flex gap-1 overflow-x-auto">
      {tabs.map(t => (
        <button key={t.id} type="button" aria-current={tab === t.id ? 'page' : undefined} onClick={() => onPick(t.id)}
          className={`flex items-center gap-1.5 px-4 py-2 text-sm font-medium rounded-lg transition-colors whitespace-nowrap shrink-0 ${tab === t.id ? 'bg-slate-900 text-white' : 'text-slate-500 hover:text-slate-800 hover:bg-slate-100'}`}>
          {t.Icon && <t.Icon size={14} />}{t.label}
        </button>
      ))}
    </nav>
  );
}

/** Title, tabs and content: the same frame for every section. */
export function SectionFrame({ title, about, actions, tabs = [], tab, onPick, children }) {
  return (
    <div className="min-h-screen bg-slate-50">
      <div className="bg-white border-b border-slate-200 px-6 py-5">
        <div className="max-w-screen-2xl mx-auto flex flex-wrap items-start justify-between gap-4">
          <div><h1 className="text-xl font-semibold text-slate-900 tracking-tight">{title}</h1><p className="text-sm text-slate-500 mt-0.5">{about}</p></div>
          {actions}
        </div>
        {tabs.length > 1 && <div className="max-w-screen-2xl mx-auto mt-4"><SubTabs tabs={tabs} tab={tab} onPick={onPick} /></div>}
      </div>
      <div className="max-w-screen-2xl mx-auto px-6 py-5">{children}</div>
    </div>
  );
}
