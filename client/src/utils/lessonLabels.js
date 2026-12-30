/* ============================================================
   Lesson display helpers (v5.270.0) — mirror server/utils/lesson-audience.js.

   A lesson can have co-teachers (coTeacherIds / coTeacherNames) and can be
   for several streams taught together (streamIds). These keep every screen
   showing and filtering them the same way.
   ============================================================ */

/** "Grace Akinyi & Brian Kamau" — the main teacher, then co-teachers. */
export function lessonTeachers(slot) {
  return [slot?.teacherName, ...((slot?.coTeacherNames) || [])].filter(Boolean).join(' & ');
}

/** The streams a lesson is for, or null for the whole class. */
export function lessonStreams(slot) {
  if (Array.isArray(slot?.streamIds) && slot.streamIds.length) return slot.streamIds;
  return slot?.streamId ? [slot.streamId] : null;
}

/** Is this lesson for this stream? Whole-class lessons are for every stream. */
export function lessonIsForStream(slot, streamId) {
  const st = lessonStreams(slot);
  return !st || st.includes(streamId);
}

/** True when several streams are taught together in this lesson. */
export function isCombined(slot) {
  return Array.isArray(slot?.streamIds) && slot.streamIds.length > 1;
}

/* One lesson for several classes (v5.321.0): each class has its own row, joined by
   sharedLessonId. The API adds sharedWith = the other classes' rows; inStep false
   means that class no longer meets at the same time (its bell schedule changed). */

/** The other classes in this lesson, e.g. ["Year 13"]. */
export function sharedClassNames(slot) {
  return (slot?.sharedWith || []).filter(o => o.inStep !== false).map(o => o.label || o.className);
}

/** "Year 12 + Year 13" — this row's class and every class it is taught with. */
export function lessonClasses(slot, ownName) {
  return [ownName || slot?.classLabel || slot?.className, ...sharedClassNames(slot)].filter(Boolean)
    .sort((a, b) => String(a).localeCompare(String(b), undefined, { numeric: true })).join(' + ');
}

/** One entry per lesson, for a teacher's or a room's view. The entry keeps every row's id in rowIds. */
export function mergeSharedLessons(slots = []) {
  const byKey = new Map();
  const out = [];
  for (const s of slots) {
    const id = s.id ?? String(s._id ?? '');
    if (!s.sharedLessonId) { out.push(s); continue; }
    const key = `${s.sharedLessonId}|${s.day}|${s.startTime ? `${s.startTime}-${s.endTime}` : s.period}`;
    const seen = byKey.get(key);
    if (seen) { seen.rowIds.push(id); continue; }
    const entry = { ...s, rowIds: [id] };
    byKey.set(key, entry);
    out.push(entry);
  }
  return out;
}
