/* Is Regular / part-time switched on for this school? Off until known, so a
   school that has not switched it on never sees any of it. */
import { useQuery } from '@tanstack/react-query';
import { settings as settingsApi } from '@/api/client.js';

export function useLearnerTypes() {
  const { data } = useQuery({
    queryKey: ['settings', 'school'],
    queryFn:  () => settingsApi.school.get(),
    staleTime: 5 * 60_000,
  });
  return data?.data?.learnerTypesEnabled === true;
}
