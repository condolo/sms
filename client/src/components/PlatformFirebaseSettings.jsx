import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, Loader2, Lock, Save, Trash2 } from 'lucide-react';

import { platformSettings } from '@/api/client.js';

export default function PlatformFirebaseSettings() {
  const qc = useQueryClient();
  const [json, setJson] = useState('');

  const settings = useQuery({
    queryKey: ['platform', 'settings'],
    queryFn: () => platformSettings.get(),
    staleTime: 60_000,
  });

  const save = useMutation({
    mutationFn: (value) => platformSettings.update({ firebaseServiceAccountJson: value }),
    onSuccess: () => {
      setJson('');
      qc.invalidateQueries({ queryKey: ['platform', 'settings'] });
    },
  });

  const clear = useMutation({
    mutationFn: () => platformSettings.update({ firebaseServiceAccountJson: '' }),
    onSuccess: () => {
      setJson('');
      qc.invalidateQueries({ queryKey: ['platform', 'settings'] });
    },
  });

  const configured = Boolean(settings.data?.firebaseConfigured);
  const busy = save.isPending || clear.isPending;

  return (
    <section className="bg-white border border-slate-200 rounded-xl overflow-hidden">
      <div className="flex items-center gap-2 px-5 py-4 border-b border-slate-100">
        <Lock size={14} className="text-slate-500" aria-hidden="true" />
        <h2 className="text-sm font-semibold text-slate-700 flex-1">Firebase credentials</h2>
        <span className={`text-[11px] font-bold px-2 py-0.5 rounded-full ${configured ? 'bg-emerald-100 text-emerald-700' : 'bg-slate-100 text-slate-500'}`}>
          {settings.isLoading ? 'Loading…' : configured ? 'Configured' : 'Not configured'}
        </span>
      </div>

      <div className="space-y-3 p-5">
        <p className="text-xs leading-relaxed text-slate-500">
          Paste a Firebase Admin SDK service-account JSON key. It is encrypted before storage in MongoDB and is never returned to the browser.
        </p>
        {configured && (
          <div className="flex items-start gap-2 rounded-lg bg-emerald-50 px-3 py-2.5 text-xs text-emerald-800">
            <CheckCircle2 size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
            <span>
              Active project: <strong>{settings.data?.firebaseProjectId || 'unknown'}</strong>
            </span>
          </div>
        )}

        <label htmlFor="firebase-service-account" className="block text-[11px] font-semibold uppercase tracking-wide text-slate-400">
          Service-account JSON
        </label>
        <textarea
          id="firebase-service-account"
          value={json}
          onChange={(e) => setJson(e.target.value)}
          rows={7}
          spellCheck={false}
          placeholder='{"type":"service_account","project_id":"msingi-app",...}'
          className="w-full resize-y rounded-lg border border-slate-200 bg-slate-50 p-3 font-mono text-xs text-slate-700 outline-none transition focus:border-violet-400 focus:ring-2 focus:ring-violet-100"
        />

        {(save.isError || clear.isError) && (
          <p className="text-xs text-red-600">
            {(save.error || clear.error)?.message || 'Could not update Firebase credentials.'}
          </p>
        )}

        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={busy || !json.trim()}
            onClick={() => save.mutate(json.trim())}
            className="inline-flex items-center gap-1.5 rounded-lg bg-violet-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-violet-700 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {save.isPending ? <Loader2 size={13} className="animate-spin" aria-hidden="true" /> : <Save size={13} aria-hidden="true" />}
            Save encrypted key
          </button>
          {configured && (
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                if (window.confirm('Remove the stored Firebase service-account key? Google sign-in and push will stop working.')) clear.mutate();
              }}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 px-3 py-2 text-xs font-semibold text-slate-500 hover:bg-red-50 hover:text-red-600 disabled:opacity-50"
            >
              <Trash2 size={13} aria-hidden="true" />
              Clear
            </button>
          )}
        </div>
      </div>
    </section>
  );
}
