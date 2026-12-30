/* The sign-in cookie and the saved session belong to the whole browser, not to one
   tab. When someone signs in as another person in a second tab, a tab that is
   already open would keep showing the first person while the server sees the second:
   refusals on every module, and saves recorded under the wrong name (v5.338.0).

   shownId   the person this tab shows
   storedId  the person in the browser's saved session
   serverId  the person the server sees, when it has been asked
   Returns 'ok', 'reload' (take over the newer sign-in) or 'signin' (ask who it is). */
export function sessionOwnerAction(shownId, storedId, serverId) {
  if (!shownId) return 'ok';
  if (storedId && storedId !== shownId) return 'reload';
  if (serverId && serverId !== shownId) return 'signin';
  return 'ok';
}

export function storedUserId(raw) {
  try { return JSON.parse(raw)?.user?.id ?? null; } catch { return null; }
}
