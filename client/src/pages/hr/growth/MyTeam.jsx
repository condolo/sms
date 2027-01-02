/* My Growth, and My Team: direct reports in name order, with nothing compared between them. */
import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { staffGrowth as api } from '@/api/client.js';
import { Problem, showDay } from '@/pages/finance/components/FormParts.jsx';
import GrowthRecord from './GrowthRecord.jsx';
import { Card, Empty, Link, Tag } from './parts.jsx';

const Loading = () => <p className="text-sm text-slate-500 py-10 text-center">Loading…</p>;

function Live({ queryKey, queryFn, as, staffTypeName }) {
  const qc = useQueryClient();
  const q = useQuery({ queryKey, queryFn, staleTime: 60_000, refetchOnWindowFocus: false });
  if (q.isLoading) return <Loading />;
  if (q.isError) return <Problem>{q.error?.message ?? 'Could not load this.'}</Problem>;
  return <GrowthRecord record={q.data.data} as={as} staffTypeName={staffTypeName} reload={() => { q.refetch(); qc.invalidateQueries({ queryKey: ['staff-growth', 'team'] }); }}
    onRecord={r => { qc.setQueryData(queryKey, { data: r }); qc.invalidateQueries({ queryKey: ['staff-growth', 'team'] }); }} />;
}

export const MyGrowth = ({ staffTypeName }) => <Live queryKey={['staff-growth', 'mine']} queryFn={api.mine} as="employee" staffTypeName={staffTypeName} />;

export function MyTeam({ staffTypeName }) {
  const [open, setOpen] = useState(null);
  const { data, isLoading, isError, error } = useQuery({ queryKey: ['staff-growth', 'team'], queryFn: api.team });
  const team = data?.data ?? [];
  if (open) return <div className="space-y-3"><Link onClick={() => setOpen(null)}>← My Team</Link><Live queryKey={['staff-growth', 'person', open]} queryFn={() => api.person(open)} as="manager" staffTypeName={staffTypeName} /></div>;
  if (isLoading) return <Loading />;
  if (isError) return <Problem>{error?.message ?? 'Could not load your team.'}</Problem>;
  const promised = team.flatMap(p => p.support.map(s => ({ ...s, person: p })));
  const Person = ({ p }) => <Link onClick={() => setOpen(p.id)}>{p.name}</Link>;
  return (
    <div className="space-y-4">
      {promised.length > 0 && <Card title="Support I promised" hint="Open the person to mark it as given.">
        <ul className="space-y-1.5">{promised.map(s => <li key={s.id} className="text-sm text-slate-700"><Person p={s.person} />: {s.what}{s.dueDate && <span className="text-xs text-slate-500"> by {showDay(s.dueDate)}</span>}</li>)}</ul></Card>}
      <Card title="My Team" hint="The people who report to you, in name order.">
        {!team.length && <Empty>Nobody reports to you.</Empty>}
        <ul className="divide-y divide-slate-100">{team.map(p => (
          <li key={p.id} className="flex flex-wrap items-center justify-between gap-2 py-3">
            <div><Person p={p} /><p className="text-xs text-slate-500">{p.staffType ? staffTypeName(p.staffType) : 'No staff type'}</p></div>
            <div className="flex flex-wrap items-center gap-2 text-xs text-slate-600">
              {p.toAgree > 0 && <Tag tone="violet">{p.toAgree} to agree</Tag>}
              {p.due && <Tag>Good time for a check-in</Tag>}
              <span>{p.next ? `Next conversation ${showDay(p.next)}` : p.last ? `Last spoke ${showDay(p.last)}` : 'No check-in yet'}</span>
            </div>
          </li>))}</ul>
      </Card>
    </div>
  );
}
