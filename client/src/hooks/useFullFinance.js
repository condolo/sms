/* Are Income, Expenses and Accounts switched on for this school? undefined while that is
   being asked, false if it cannot be found out, so Fees always opens. */
import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { finance as financeApi, settings as settingsApi } from '@/api/client.js';

const useSchoolSettings = enabled => useQuery({
  queryKey: ['settings', 'school'],
  queryFn:  () => settingsApi.school.get(),
  staleTime: 5 * 60_000,
  enabled,
});

export function useFullFinance(enabled = true) {
  const { data, isPending, failureCount } = useSchoolSettings(enabled);
  return isPending && !failureCount ? undefined : data?.data?.fullFinanceEnabled === true;
}

/** Is this person asked to approve expenses, and how many wait for them. */
export function useApprovals(full) {
  const { data, isLoading } = useQuery({ queryKey: ['finance', 'approvals-mine'], queryFn: () => financeApi.expenses.approvals.mine(), staleTime: 60_000, retry: false, enabled: full === true });
  return { approver: data?.data?.approver === true, waiting: data?.data?.waiting ?? 0, loading: isLoading };
}

/** The signed-in school with its currency, which the sign-in details do not carry. */
export function useSchoolWithCurrency(school) {
  const saved = useSchoolSettings(true).data?.data;
  const currency = saved?.currency, currencySymbol = saved?.currencySymbol;
  return useMemo(() => (currency ? { ...school, currency, currencySymbol } : school), [school, currency, currencySymbol]);
}
