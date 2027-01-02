/* What the signed-in person may see, ready for a page to ask (rules: config/access.js). */
import { useMemo } from 'react';
import useAuthStore from '@/store/auth.js';
import { canOpen, canOpenPath, hasDuty, mayExam, mayModule, mayReport, mayRow, mayStrictRow, seesAll } from '@/config/access.js';

export function useAccess() {
  const user = useAuthStore(s => s.session?.user);
  return useMemo(() => ({
    user,
    all:    seesAll(user),
    row:    (mod, row, action) => mayRow(user, mod, row, action),
    strict: (mod, row, action) => mayStrictRow(user, mod, row, action),
    exam:   (mod, row, action) => mayExam(user, mod, row, action),
    module: (mod, action) => mayModule(user, mod, action),
    report: row => mayReport(user, row),
    open:   mod => canOpen(user, mod),
    path:   pathname => canOpenPath(user, pathname),
    duty:   duty => hasDuty(user, duty),
  }), [user]);
}
