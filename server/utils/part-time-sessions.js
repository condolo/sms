'use strict';
/* ============================================================
   Msingi — part-time sessions (v5.338.0)

   Asked for by a tuition centre (Mascit): part-timers mostly have their
   OWN sessions — one learner, or a few learning together — often in the
   evening or at the weekend, outside the bell schedule. A session is:

     { id, schoolId, subjectId, subjectName, teacherId, teacherName,
       studentIds: [...], repeat: 'weekly' | 'once',
       day          (weekly: 'monday'…'sunday'; once: derived from date)
       date         (once: 'YYYY-MM-DD')
       startDate, endDate   (weekly: the weeks it runs; endDate optional)
       startTime, endTime   ('HH:MM', any time of day)
       roomId, room, notes, isActive }

   teacherId is the staff record's own id (teachers.id, else String(_id)).

   Hard rules (a session isn't saved): a teacher, a learner or a room in
   two places at once — against other sessions, and for teachers and rooms
   against timetable lessons too. Every learner must be a part-timer.
   Soft (saved, with a warning): a session outside a learner's own days and
   hours (utils/learner-type.js partTimeSchedule).

   Pure functions here; routes/part-time-sessions.js loads and saves.
   Step 2 (teachers mark each session) and step 3 (billing from those
   marks) build on these records.
   ============================================================ */
const { z } = require('zod');

const DAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday']; // getUTCDay order
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const ISO = /^\d{4}-\d{2}-\d{2}$/;
const MAX_LEARNERS = 30;

const _validIso = d => ISO.test(d) && !Number.isNaN(Date.parse(`${d}T00:00:00Z`)) && new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) === d;
const weekdayOf = d => DAYS[new Date(`${d}T00:00:00Z`).getUTCDay()];
const dayTitle = d => d.charAt(0).toUpperCase() + d.slice(1);

const SessionSchema = z.object({
  subjectId:  z.string().min(1).max(100),
  teacherId:  z.string().min(1).max(100),
  studentIds: z.array(z.string().min(1).max(100)).min(1, 'Add at least one learner.').max(MAX_LEARNERS),
  repeat:     z.enum(['weekly', 'once']),
  day:        z.enum(DAYS).optional(),
  date:       z.string().optional(),
  startDate:  z.string().optional(),
  endDate:    z.string().nullish(),
  startTime:  z.string().regex(TIME, 'Use a time such as 17:00'),
  endTime:    z.string().regex(TIME, 'Use a time such as 18:30'),
  roomId:     z.string().max(100).nullish(),
  notes:      z.string().max(500).nullish(),
}).strict();

/** Shape problems the schema can't express; null when fine. Fills in `day` for a one-off. */
function sessionProblem(s) {
  if (s.endTime <= s.startTime) return `The session must end after it starts (${s.startTime}–${s.endTime}).`;
  if (s.repeat === 'once') {
    if (!s.date || !_validIso(s.date)) return 'Choose the date of the session.';
    s.day = weekdayOf(s.date);
    s.startDate = null; s.endDate = null;
  } else {
    if (!s.day) return 'Choose the day it repeats on.';
    if (!s.startDate || !_validIso(s.startDate)) return 'Choose the first week it runs.';
    if (s.endDate != null && s.endDate !== '' && !_validIso(s.endDate)) return 'The last date is not a valid date.';
    if (s.endDate === '') s.endDate = null;
    if (s.endDate && s.endDate < s.startDate) return 'The last date must not be before the first.';
    s.date = null;
  }
  return null;
}

/** First and last date a session can fall on ('9999-12-31' = no end). */
function _range(s) {
  return s.repeat === 'once' ? [s.date, s.date] : [s.startDate, s.endDate || '9999-12-31'];
}

/** True when two sessions can happen on the same date at overlapping times. */
function sessionsMeet(a, b) {
  if (a.day !== b.day) return false;
  if (!(a.startTime < b.endTime && a.endTime > b.startTime)) return false;
  const [a1, a2] = _range(a), [b1, b2] = _range(b);
  return a1 <= b2 && b1 <= a2;
}

/** True when a session can meet a weekly timetable lesson (same weekday, overlapping times). */
function meetsLesson(s, lesson) {
  if (!lesson.startTime || !lesson.endTime) return false;
  return String(lesson.day || '').toLowerCase() === s.day && s.startTime < lesson.endTime && s.endTime > lesson.startTime;
}

/** When, in words: "Tuesdays 17:00–18:30 from 2027-01-05" or "Sat 2027-01-09 10:00–11:00". */
function whenText(s) {
  if (s.repeat === 'once') return `${dayTitle(s.day)} ${s.date} ${s.startTime}–${s.endTime}`;
  return `${dayTitle(s.day)}s ${s.startTime}–${s.endTime} from ${s.startDate}${s.endDate ? ` to ${s.endDate}` : ''}`;
}

/**
 * Clashes for a session being saved.
 * ctx: { sessions (other active sessions), lessons (timetable lessons, with teacherIds/roomId/room),
 *        teacherForms (Set of the teacher's id forms), names: { student: id→name } }
 * Returns a list of readable messages; empty when none.
 */
function clashes(s, { sessions = [], lessons = [], teacherForms = new Set(), roomName = null, names = {} }) {
  const out = [];
  const learners = new Set(s.studentIds);
  for (const o of sessions) {
    if (o.id === s.id || !sessionsMeet(s, o)) continue;
    if (teacherForms.has(String(o.teacherId))) out.push(`The teacher already has a ${o.subjectName || 'session'} session then (${whenText(o)}).`);
    const both = (o.studentIds || []).filter(id => learners.has(id));
    for (const id of both) out.push(`${names[id] || 'A learner'} already has a ${o.subjectName || ''} session then (${whenText(o)}).`.replace('  ', ' '));
    if (s.roomId && o.roomId && s.roomId === o.roomId) out.push(`${roomName || 'The room'} is already booked then for another session (${whenText(o)}).`);
  }
  for (const l of lessons) {
    if (!meetsLesson(s, l)) continue;
    const ids = [l.teacherId, ...(l.coTeacherIds || [])].filter(Boolean).map(String);
    if (ids.some(id => teacherForms.has(id))) out.push(`The teacher has a timetable lesson then (${l.subject || 'a lesson'}${l.className ? `, ${l.className}` : ''}, ${dayTitle(s.day)} ${l.startTime}–${l.endTime}).`);
    if (s.roomId && l.roomId && s.roomId === l.roomId) out.push(`${roomName || 'The room'} has a timetable lesson then (${dayTitle(s.day)} ${l.startTime}–${l.endTime}).`);
  }
  return [...new Set(out)];
}

/** Learners whose own days and hours don't cover the session: warnings, never blocks. */
function outsideHours(s, students) {
  const out = [];
  for (const st of students) {
    const slots = (st.partTimeSchedule || []).filter(x => x.day === s.day);
    const covered = slots.some(x => x.startTime <= s.startTime && x.endTime >= s.endTime);
    if (!covered) {
      const when = slots.length ? slots.map(x => `${x.startTime}–${x.endTime}`).join(', ') : 'not set for this day';
      out.push(`${[st.firstName, st.lastName].filter(Boolean).join(' ') || 'A learner'}'s own hours on ${dayTitle(s.day)} are ${when}.`);
    }
  }
  return out;
}

/** The sessions that fall on one date, in time order. */
function onDate(sessions, isoDate) {
  const day = weekdayOf(isoDate);
  return sessions
    .filter(s => s.isActive !== false && s.day === day && (s.repeat === 'once'
      ? s.date === isoDate
      : s.startDate <= isoDate && (!s.endDate || s.endDate >= isoDate)))
    .sort((a, b) => a.startTime.localeCompare(b.startTime));
}

/* ── Learners added part-way (v5.343.1) ───────────────────────
   learnerSince: { [studentId]: 'YYYY-MM-DD' } on a session, set only for a
   learner added to a session that already existed, to the day they were
   added (Nairobi). Learners who were in it from the start have no entry, so
   every date counts for them. Dates before a learner joined are not theirs:
   billing does not hold them for review, and "Mark a day" does not list them.
   Removing a learner drops their entry; adding them back starts again. */
const joinedOn = (session, studentId) => session?.learnerSince?.[studentId] || null;
const inSessionOn = (session, studentId, isoDate) => { const j = joinedOn(session, studentId); return !j || isoDate >= j; };
function learnerSinceFor(existing, studentIds, today) {
  const before = new Set(existing?.studentIds || []);
  const prev = existing?.learnerSince || {};
  const out = {};
  for (const id of studentIds || []) {
    if (before.has(id)) { if (prev[id]) out[id] = prev[id]; }
    else if (existing) out[id] = today;
  }
  return out;
}

/* ── Marking a session (step 2, v5.339.0) ──────────────────────
   The session's teacher (or someone who manages the timetable) marks
   each learner for one date the session falls on. Stored one row per
   learner per date in `part_time_session_marks`:
     { id, schoolId, sessionId, date, studentId, status,
       subjectId, subjectName, teacherId, startTime, endTime,   (copied from the session when marked)
       excusedConfirmedBy, excusedConfirmedAt,                   (step 3 confirms Excused)
       markedBy, markedAt }
   Billing (step 3): Present and Late are billed, Absent is not, Excused is
   not once confirmed (held until then), and an unmarked session is held. */
const MARK_STATUSES = ['present', 'late', 'absent', 'excused'];

/** True when the (active) session falls on this date. */
function fallsOn(session, isoDate) {
  return ISO.test(isoDate) && _validIso(isoDate) && onDate([session], isoDate).length === 1;
}

/** Marks may be made for today and earlier, never ahead (one day's leeway for time zones). */
function tooEarly(isoDate, now = new Date()) {
  const tomorrow = new Date(now.getTime() + 86_400_000).toISOString().slice(0, 10);
  return isoDate > tomorrow;
}

module.exports = {
  DAYS, MAX_LEARNERS, SessionSchema, sessionProblem, sessionsMeet, meetsLesson, whenText, clashes, outsideHours, onDate, weekdayOf,
  joinedOn, inSessionOn, learnerSinceFor,
  MARK_STATUSES, fallsOn, tooEarly,
};
