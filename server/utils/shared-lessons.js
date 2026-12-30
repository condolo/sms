/* ============================================================
   Msingi — one lesson for several classes (v5.321.0)

   A tuition centre teaches Year 12 and Year 13 Pure Maths in one room,
   with one teacher, at one time. Until now that could not be saved: the
   second class's lesson was refused as a teacher clash.

   How it is stored: ONE ROW PER CLASS in `timetable`, as always, joined
   by the same `sharedLessonId`. Everything that reads lessons by class
   (registers, portals, marks scope, class grids) works unchanged. Each
   row keeps its own class, stream(s), period key and bell schedule;
   subject, day, clock time, teachers, room, type and lock are the same
   on every row.

   Rows are the same lesson only while they share the id AND the day AND
   the clock time. If a bell schedule change moves one class's row, the
   rows are two lessons again: a real teacher clash is reported as one,
   and driftWarnings() says which lesson came apart.

   Not to be confused with teaching_assignments.lessonGroupId, which says
   which ASSIGNMENTS are taught together (what the generator places).
   ============================================================ */
'use strict';

const { tenantModel } = require('./tenant-model');
const { lessonStreams } = require('./lesson-audience');

const MAX_CLASSES = 10;   // in one shared lesson, the first class included

const _when = l => `${l.day}|${l.startTime && l.endTime ? `${l.startTime}-${l.endTime}` : `p${l.period}`}`;

/** Are these two rows one and the same lesson? */
function sameSharedLesson(a, b) {
  return !!a?.sharedLessonId && a.sharedLessonId === b?.sharedLessonId && _when(a) === _when(b);
}

/** A key that is equal for the rows of one lesson; null for an ordinary lesson. */
function sharedKey(l) {
  return l?.sharedLessonId ? `${l.sharedLessonId}|${_when(l)}` : null;
}

/** One entry per lesson: the first row of each shared lesson, and every ordinary row. */
function uniqueLessons(rows) {
  const seen = new Set();
  return (rows || []).filter(l => {
    const k = sharedKey(l);
    if (!k) return true;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** Lessons whose classes no longer meet at the same time (after a bell schedule change). */
function driftWarnings(rows, classNameOf = id => id) {
  const sets = new Map();
  for (const l of rows || []) {
    if (!l.sharedLessonId) continue;
    if (!sets.has(l.sharedLessonId)) sets.set(l.sharedLessonId, []);
    sets.get(l.sharedLessonId).push(l);
  }
  const out = [];
  for (const set of sets.values()) {
    if (new Set(set.map(_when)).size < 2) continue;
    out.push(`${set[0].subject || 'A lesson'} is shared by several classes that no longer meet at the same time: ${set.map(l => `${classNameOf(l.classId)} ${l.day} ${l.startTime ? `${l.startTime}–${l.endTime}` : `period ${l.period}`}`).join(', ')}. Open it and save it again, or remove a class from it.`);
  }
  return out;
}

/** Class and stream names by id (any class id form). */
async function loadNames(ctx, schoolId, rows) {
  const classIds = [...new Set(rows.map(r => r.classId).filter(Boolean).map(String))];
  const streamIds = [...new Set(rows.flatMap(r => lessonStreams(r) || []))];
  const oids = classIds.filter(id => /^[a-f\d]{24}$/i.test(id));
  const [classes, streams] = await Promise.all([
    classIds.length
      ? tenantModel('classes', ctx).find({ schoolId, $or: [{ id: { $in: classIds } }, ...(oids.length ? [{ _id: { $in: oids } }] : [])] }).select('id name').lean()
      : [],
    streamIds.length ? tenantModel('streams', ctx).find({ schoolId, id: { $in: streamIds } }).select('id name').lean() : [],
  ]);
  const className = new Map();
  for (const c of classes) { if (c.id) className.set(String(c.id), c.name); if (c._id) className.set(String(c._id), c.name); }
  const streamName = new Map(streams.map(s => [String(s.id), s.name]));
  return { className: id => className.get(String(id)) || String(id || ''), streamName: id => streamName.get(String(id)) || String(id || '') };
}

const _label = (row, names) => {
  const st = lessonStreams(row);
  return `${names.className(row.classId)}${st ? ` ${st.map(names.streamName).join(' + ')}` : ''}`;
};

/** Add `classLabel` ("Year 8 I") to each row, so a teacher of two streams can tell them apart. */
async function attachClassLabels(ctx, schoolId, rows) {
  const names = await loadNames(ctx, schoolId, rows);
  // A class that no longer exists has no name: keep whatever the lesson stored.
  return rows.map(r => ({ ...r, classLabel: names.className(r.classId) === String(r.classId || '') ? (r.className || '') : _label(r, names) }));
}

/**
 * Add `sharedWith` to each row of a shared lesson: the other classes in it.
 * [{ id, classId, className, streamId, streamIds, label, inStep }] — inStep
 * false when that class's row is no longer at the same time.
 * `reader` is the collection the rows came from (the draft, or the live
 * version from publishedReader), so a published lesson never names a class
 * that is only in the draft. Rows are returned in the same order.
 */
async function attachShared(ctx, schoolId, reader, rows) {
  const ids = [...new Set((rows || []).map(r => r.sharedLessonId).filter(Boolean))];
  if (!ids.length) return rows;
  const all = await reader.find({ schoolId, sharedLessonId: { $in: ids }, isActive: true }).lean();
  const names = await loadNames(ctx, schoolId, all);
  const byId = new Map();
  for (const r of all) {
    if (!byId.has(r.sharedLessonId)) byId.set(r.sharedLessonId, []);
    byId.get(r.sharedLessonId).push(r);
  }
  return rows.map(r => {
    if (!r.sharedLessonId) return r;
    const others = (byId.get(r.sharedLessonId) || []).filter(o => String(o.classId) !== String(r.classId));
    if (!others.length) return r;
    return {
      ...r,
      sharedWith: others.map(o => ({
        id: o.id, classId: o.classId, className: names.className(o.classId),
        streamId: o.streamId || null, streamIds: o.streamIds || [], label: _label(o, names),
        inStep: sameSharedLesson(o, r),
      })).sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true })),
    };
  });
}

/** A shared lesson left with one class is an ordinary lesson: clear its link. */
async function tidyShared(ctx, schoolId, ids) {
  const Timetable = tenantModel('timetable', ctx);
  for (const id of [...new Set((ids || []).filter(Boolean))]) {
    const left = await Timetable.find({ schoolId, sharedLessonId: id }).select('id').lean();
    if (left.length === 1) await Timetable.updateMany({ schoolId, sharedLessonId: id }, { $set: { sharedLessonId: null } });
  }
}

module.exports = {
  MAX_CLASSES, sameSharedLesson, sharedKey, uniqueLessons, driftWarnings, loadNames, rowLabel: _label, attachClassLabels, attachShared, tidyShared,
};
