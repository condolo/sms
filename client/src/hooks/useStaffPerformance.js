/* Is Staff Performance & Development switched on for this school? False while that is
   being asked and when it cannot be found out, so nothing about it flashes up. */
import { useQuery } from '@tanstack/react-query';
import { settings as settingsApi } from '@/api/client.js';

export function useStaffPerformance() {
  const { data } = useQuery({ queryKey: ['settings', 'school'], queryFn: () => settingsApi.school.get(), staleTime: 5 * 60_000 });
  return data?.data?.staffPerformanceEnabled === true;
}
