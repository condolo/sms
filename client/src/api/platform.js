/* ============================================================
   Platform-session API client (engineering console).

   The console reads the platform_token cookie, which is INDEPENDENT of the
   school session. _get()'s 401 path clears msingi_session and dispatches
   api:unauthorized, so a platform token that expired while the operator
   also had a school session open would silently sign them out of the
   school app. This client keeps the two sessions separate: it never
   touches localStorage, and a 401 is announced to the console, which
   re-probes /api/platform/me and shows its own gate.
   ============================================================ */
import { APIError } from '@/api/client.js';

export const PLATFORM_UNAUTHORIZED_EVENT = 'platform:unauthorized';

export async function platformGet(path) {
  const res = await fetch(`/api${path}`, {
    method: 'GET',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
  });
  const json = await res.json().catch(() => null);

  if (res.status === 401) {
    window.dispatchEvent(new CustomEvent(PLATFORM_UNAUTHORIZED_EVENT));
    throw new APIError('UNAUTHORIZED', 'Platform session expired.', 401, json ?? {});
  }

  if (!res.ok) {
    const errBody = json?.error;
    const code = typeof errBody === 'object' ? (errBody?.code ?? 'SERVER_ERROR') : 'SERVER_ERROR';
    const message = typeof errBody === 'string'
      ? errBody
      : errBody?.message ?? json?.message ?? 'An error occurred';
    throw new APIError(code, message, res.status, json ?? {});
  }

  return json;
}
