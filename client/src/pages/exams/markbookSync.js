/* ============================================================
   Markbook — how saved marks from the server and what the teacher has
   typed are combined on screen, and what one Save sends (v5.315.2).

   Reported live (Mascit, 2026-12-15): marks a teacher had entered and
   saved "disappeared", the sheet looked empty, she typed them again and
   they vanished again. The database held every mark. Three causes in the
   Markbook screen, all fixed with the help of this file:

   1. The grid was drawn, blank and typeable, before the saved marks had
      arrived. A blank sheet looked like "nothing entered yet".
   2. When the saved marks arrived they replaced everything on screen,
      wiping whatever the teacher had typed meanwhile.
   3. Returning to a sheet opened a few minutes earlier (or switching the
      stream) could clear the grid after the saved marks were already
      in place, leaving it blank until the page was reloaded.

   Plain ESM with no imports, so server/__tests__/client/markbook-sync.test.js
   can load and exercise this exact file (the client has no test runner).
   ============================================================ */

/** The on-screen column id for a saved mark: "CA" for instance 1, "CA_2" for 2. */
export function colIdForMark(m) {
  return m.instance > 1 ? `${m.assessmentType}_${m.instance}` : m.assessmentType;
}

export function cellKey(studentId, colId) {
  return `${studentId}|${colId}`;
}

function splitKey(key) {
  const i = key.lastIndexOf('|');
  return [key.slice(0, i), key.slice(i + 1)];
}

/**
 * Combine the saved marks with what is on screen.
 *
 * Every cell shows the saved mark, except a cell in `keepKeys` (typed
 * since the last save, or still in conflict) that holds a typed score or
 * a chosen state (Absent, Exempt…): that cell keeps what the teacher put
 * there. A cell typed into and then emptied again shows the saved mark,
 * because an empty cell is never sent and so never replaces it.
 * Versions always come from the server, so the next save is checked
 * against what is really stored.
 *
 * Returns { scores, versions, markStates, kept } where `kept` lists the
 * keys that still hold unsaved typing.
 */
export function mergeServerMarks({ serverMarks, prevScores = {}, prevStates = {}, keepKeys = [] }) {
  const scores = {};
  const versions = {};
  const markStates = {};
  for (const m of serverMarks || []) {
    const colId = colIdForMark(m);
    (scores[m.studentId] ??= {})[colId] = m.rawScore;
    (versions[m.studentId] ??= {})[colId] = m._v ?? 0;
    (markStates[m.studentId] ??= {})[colId] = m.markState ?? 'present';
  }
  const kept = [];
  for (const key of keepKeys) {
    const [sid, colId] = splitKey(key);
    const v = prevScores[sid]?.[colId];
    const st = prevStates[sid]?.[colId] ?? 'present';
    if (v == null && st === 'present') continue;
    (scores[sid] ??= {})[colId] = v;
    (markStates[sid] ??= {})[colId] = st;
    kept.push(key);
  }
  return { scores, versions, markStates, kept };
}

/**
 * The marks one Save sends. A cell with no score and the default
 * "present" state has nothing to save; a cell set to a non-present state
 * is saved even with no score. Read-only (locked) columns are never sent.
 * `_v` goes only with a cell that already exists on the server.
 */
export function collectMarksToSave({ students, cols, scores, markStates, versions, isReadOnly, base }) {
  const out = [];
  for (const s of students) {
    const sid = s.id ?? s._id;
    for (const col of cols) {
      if (isReadOnly(col.instance)) continue;
      const v = scores[sid]?.[col.colId];
      const markState = markStates[sid]?.[col.colId] ?? 'present';
      if (v == null && markState === 'present') continue;
      const existingV = versions[sid]?.[col.colId];
      out.push({
        studentId: sid,
        subjectId: base.subjectId,
        classId: base.classId,
        academicYearId: base.academicYearId || undefined,
        termNumber: base.termNumber,
        assessmentType: col.typeKey,
        instance: col.instance,
        markState,
        ...(markState === 'present' ? { rawScore: v } : {}),
        ...(existingV !== undefined ? { _v: existingV } : {}),
      });
    }
  }
  return out;
}

/**
 * Which cells still count as unsaved after a save. `edited` maps each
 * typed cell to the edit number it had; `sent` maps each cell sent to the
 * edit number it had when the save started. A cell drops out only when
 * the server accepted it (not in `conflictKeys`) and it was not typed into
 * again while the save was on its way.
 */
export function remainingEdits({ edited, sent, conflictKeys }) {
  const next = new Map(edited);
  for (const [key, seq] of sent) {
    if (conflictKeys.has(key)) continue;
    if (next.get(key) === seq) next.delete(key);
  }
  return next;
}
