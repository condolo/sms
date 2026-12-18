/**
 * marks-follow-stream.js — when a student moves to another stream of the
 * SAME class, re-file their marks for that class under the new stream
 * (v5.315.4).
 *
 * Why: every assessment mark carries the student's streamId as it was when
 * the mark was saved. Teachers' reads (restrictToTaught, the class-teacher
 * view of v5.315.3) narrow by stream, so a student given a stream late, or
 * moved from 9A to 9B, kept their older marks under the old (or empty)
 * stream: those marks dropped out of the new stream's views (Mascit,
 * 2026-12-17: Maluak Madhieu's Physics End-Term stayed on streamId "").
 *
 * Only marks of this student, in this class, still filed under the OLD
 * stream (or under none: null, "" or missing) are moved. Scores, states,
 * locks and authorship are untouched; only streamId changes. A class
 * change is NOT handled here: marks stay with the class they were earned in.
 */
'use strict';

const { tenantModel } = require('./tenant-model');

async function moveMarksToNewStream(ctx, { schoolId, studentId, classId, oldStreamId, newStreamId }) {
  if (!schoolId || !studentId || !classId || !newStreamId) return 0;
  if (oldStreamId === newStreamId) return 0;
  const oldForms = [null, ''];
  if (oldStreamId) oldForms.push(oldStreamId);
  const res = await tenantModel('assessment_marks', ctx).updateMany(
    {
      schoolId, studentId, classId,
      $or: [{ streamId: { $in: oldForms } }, { streamId: { $exists: false } }],
    },
    { $set: { streamId: newStreamId } },
  );
  return res?.modifiedCount ?? res?.nModified ?? 0;
}

module.exports = { moveMarksToNewStream };
