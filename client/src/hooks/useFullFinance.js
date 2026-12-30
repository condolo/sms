/* Are Income and Accounts switched on for this school? Off until known, so a
   school that has not switched them on never sees any of it. */
import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { settings as settingsApi } from '@/api/client.js';

const useSchoolSettings = enabled => useQuery({
  queryKey: ['settings', 'school'],
  queryFn:  () => settingsApi.school.get(),
  staleTime: 5 * 60_000,
  enabled,
}).data?.data;

export const useFullFinance = (enabled = true) => useSchoolSettings(enabled)?.fullFinanceEnabled === true;

/** The signed-in school with its currency, which the sign-in details do not carry. */
export function useSchoolWithCurrency(school) {
  const saved = useSchoolSettings(true);
  const currency = saved?.currency, currencySymbol = saved?.currencySymbol;
  return useMemo(() => (currency ? { ...school, currency, currencySymbol } : school), [school, currency, currencySymbol]);
}
