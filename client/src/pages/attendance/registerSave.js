/* ============================================================
   Attendance register — what one Save sends (v5.292.0)

   Before v5.292.0 every student left unmarked was sent as 'absent'
   (`edits[id] ?? r.status ?? 'absent'`). Their guardians got an absence
   alert, the absentee officer was alerted, and the register was filed with
   absences nobody had recorded. Skipping a student is legitimate: a pupil
   who joined after that day, or a past day being filled in for the rest of
   the class. So a student with no status is now simply not sent, and
   stays "not recorded".

   Pure function, no React: server/__tests__/client/register-save.test.js
   loads this file directly.

   merged        rows on screen: { studentId, status } (status null = unmarked)
   edits         { [studentId]: status } changed on screen since the last save
   registerFiled true when this class already has a saved day register

   Returns { mode, records }:
     'nothing'  no student has a status, nothing to send
     'file'     first save of the day: every marked student
     'add'      the register is filed, and only students with no saved
                record were marked: send just those. Nothing already filed
                changes, so no amend is needed (the server's once-a-day
                check looks only at the students submitted).
     'amend'    the register is filed and a saved student was changed:
                every marked student, sent as an amend after confirmation
   records       [{ studentId, status }] — the caller adds classId/date
   ============================================================ */

export function buildRegisterSave({ merged = [], edits = {}, registerFiled = false }) {
  const marked = merged
    .map(r => ({ studentId: r.studentId, status: edits[r.studentId] ?? r.status ?? null, saved: !!r.status }))
    .filter(r => r.status);

  if (marked.length === 0) return { mode: 'nothing', records: [] };

  const strip = list => list.map(({ studentId, status }) => ({ studentId, status }));
  if (!registerFiled) return { mode: 'file', records: strip(marked) };

  const changedSaved = merged.some(r => r.status && edits[r.studentId] !== undefined && edits[r.studentId] !== r.status);
  if (!changedSaved) {
    const added = marked.filter(r => !r.saved && edits[r.studentId] !== undefined);
    if (added.length) return { mode: 'add', records: strip(added) };
    return { mode: 'nothing', records: [] };
  }
  return { mode: 'amend', records: strip(marked) };
}
