/* StaffPerformanceSwitch — an Admin switches Staff Performance & Development on or off.
   Off hides it and stops recording; nothing recorded is removed. */
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { staffPerformance as api } from '@/api/client.js';
import { useToast } from '@/hooks/useToast.jsx';
import { useStaffPerformance } from '@/hooks/useStaffPerformance.js';

export default function StaffPerformanceSwitch() {
  const qc = useQueryClient();
  const { toast } = useToast();
  const on = useStaffPerformance();
  const { mutate, isPending } = useMutation({
    mutationFn: () => api.setEnabled(!on),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['settings', 'school'] });
      qc.invalidateQueries({ queryKey: ['settings', 'modules'] });
      toast.success(`Staff Performance & Development is ${on ? 'off' : 'on'}`);
    },
    onError: err => toast.error(err?.message ?? 'Could not save. Please try again.'),
  });
  return (
    <section className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-slate-200 bg-white px-4 py-4">
      <div className="max-w-2xl">
        <h3 className="text-sm font-semibold text-slate-900">Staff Performance &amp; Development{on ? ' is on' : ''}</h3>
        <p className="text-sm text-slate-600 mt-1">{on
          ? 'Everyone on staff has HR → My Growth, and line managers have My Team. HR sees Line managers and People & Growth only after you tick their rows in Roles & Permissions. Switching it off hides everything and removes nothing.'
          : 'Line managers, role expectations, objectives, recognition, development goals and check-ins. Every staff member gets a My Growth page as soon as it is on. Nothing is scored.'}</p>
      </div>
      <button type="button" disabled={isPending}
        onClick={() => { if (!on || window.confirm('Switch Staff Performance & Development off for this school?')) mutate(); }}
        className={`rounded-lg px-4 py-2 text-sm font-medium transition disabled:opacity-60 ${on ? 'border border-slate-200 bg-white text-slate-700 hover:bg-slate-50' : 'bg-slate-900 text-white hover:bg-slate-700'}`}>
        {on ? 'Switch off' : 'Switch on'}
      </button>
    </section>
  );
}
