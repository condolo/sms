/* What one part-time learner pays. Kept apart from the student record and only
   loaded for people with Finance access (see server/utils/learner-rates.js).

   payload(): undefined = leave alone, null = remove, { basis, amount } = save.
   A rate that could not be loaded is always left alone, never overwritten. */
import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { finance as financeApi } from '@/api/client.js';
import useAuthStore from '@/store/auth.js';

const EMPTY = { basis: '', amount: '' };

export function useLearnerRate({ studentId, applicationId, enabled = true } = {}) {
  const can   = useAuthStore(s => s.can.bind(s));
  const role  = useAuthStore(s => s.session?.user?.role ?? '');
  const admin = role === 'admin' || role === 'superadmin';
  const canSee = admin || can('finance', 'read');
  const canSet = canSee && (admin || can('finance', 'create') || can('finance', 'update'));
  const owner  = studentId ? { studentId } : applicationId ? { applicationId } : null;

  const { data, isSuccess, isError } = useQuery({
    queryKey: ['finance', 'learner-rate', studentId ?? null, applicationId ?? null],
    queryFn:  () => financeApi.learnerRates.get(owner),
    enabled:  enabled && canSee && !!owner,
    staleTime: 0,
  });
  const saved = data?.data ?? null;
  const [value, setValue]     = useState(EMPTY);
  const [touched, setTouched] = useState(false);
  const [opened, setOpened]   = useState(null); // the saved rate when this person began changing it
  useEffect(() => {
    if (!touched) setValue(saved ? { basis: saved.basis, amount: String(saved.amount) } : EMPTY);
  }, [saved?.basis, saved?.amount, touched]); // eslint-disable-line react-hooks/exhaustive-deps

  const ready = !owner || isSuccess;
  const blank = !value.basis && value.amount === '';
  const good  = !!value.basis && value.amount !== '' && Number(value.amount) >= 0;
  return {
    canSee, canSet, ready, failed: isError, saved, value,
    opened: opened && { basis: opened.basis, amount: opened.amount },
    keepMine: () => setOpened(saved),
    set: patch => { if (!touched) setOpened(saved); setTouched(true); setValue(v => ({ ...v, ...patch })); },
    problem: canSet && touched && !blank && !good ? 'Give both the amount and what it is charged per, or clear both.' : null,
    payload: () => {
      if (!canSet || !ready || !touched) return undefined;
      return blank ? null : { basis: value.basis, amount: Number(value.amount) };
    },
    reset: () => setTouched(false),
  };
}
