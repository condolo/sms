'use strict';
/* Part-time billing: how many hours, days or weeks a part-timer is due for a
   period. Pure functions only; finance.js loads the records and writes invoices.

   Two counts are offered, never mixed:
   • planned  — from the learner's own days and hours. It knows nothing about
     public holidays or closures, and the screen says so.
   • attended — days marked Present or Late in the register. Hours are that
     weekday's planned hours; a day attended outside the plan has no known
     length, so it is reported rather than guessed.
   When a figure can't be worked out it is null and the bursar types it.

   From step 3 of the part-time plan (v5.341.0), a learner who has part-time
   sessions in the period is counted from the session marks instead of the
   register (sessionCountFor). The school's rules:
     Present, Late        billed (Late in full)
     Absent               not billed
     Excused, confirmed   not billed — Finance confirms it
     Excused, unconfirmed held for review
     not marked           held for review (the teacher marks it), never billed
   A learner with held sessions is not invoiced for the period until they are
   cleared, when the rate depends on what was attended (hour, day, week). */
const { slotsOn, hoursOf } = require('./learner-type');
const { onDate, inSessionOn } = require('./part-time-sessions');

const DAY_MS = 86_400_000;
const ISO = /^\d{4}-\d{2}-\d{2}$/;
const MAX_DAYS = 366;
const _utc = d => Date.parse(`${d}T00:00:00Z`);
const _iso = ms => new Date(ms).toISOString().slice(0, 10);
const _round = n => Math.round(n * 100) / 100;
/** Monday of the week a date is in. */
const _week = d => _iso(_utc(d) - ((new Date(_utc(d)).getUTCDay() + 6) % 7) * DAY_MS);

function periodProblem(from, to) {
  if (typeof from !== 'string' || typeof to !== 'string' || !ISO.test(from) || !ISO.test(to)
      || Number.isNaN(_utc(from)) || Number.isNaN(_utc(to)) || _iso(_utc(from)) !== from || _iso(_utc(to)) !== to) return 'Choose the first and last day to bill.';
  if (to < from) return 'The last day must not be before the first day.';
  if ((_utc(to) - _utc(from)) / DAY_MS >= MAX_DAYS) return 'Bill at most one year at a time.';
  return null;
}

function _count(student, dates) {
  let hours = 0, unknown = 0;
  for (const d of dates) {
    const slots = slotsOn(student, d);
    if (slots?.length) hours += hoursOf(slots); else unknown++;
  }
  return { days: dates.length, hours: _round(hours), weeks: new Set(dates.map(_week)).size, daysWithoutHours: unknown };
}

function plannedFor(student, from, to) {
  if (!slotsOn(student, from)) return null;            // no days set
  const dates = [];
  for (let t = _utc(from); t <= _utc(to); t += DAY_MS) {
    const d = _iso(t);
    if (slotsOn(student, d).length) dates.push(d);
  }
  return _count(student, dates);
}

const attendedFor = (student, dates) => _count(student, [...new Set(dates)].sort());

/* A session's dates in the period. A removed session still counts on the
   dates before it was removed. */
function _sessionDates(session, from, to) {
  const removed = session.isActive === false ? String(session.removedAt || '').slice(0, 10) : null;
  if (session.isActive === false && !removed) return [];
  const live = { ...session, isActive: true };
  const out = [];
  for (let t = _utc(from); t <= _utc(to); t += DAY_MS) {
    const d = _iso(t);
    if (removed && d >= removed) break;
    if (onDate([live], d).length) out.push(d);
  }
  return out;
}

const _mins = t => { const [h, m] = String(t || '').split(':').map(Number); return h * 60 + m; };

/**
 * One learner's sessions in the period, counted from their marks.
 * sessions: every session (active or removed) the learner is in; marks: their
 * marks in the period. Returns null when they had no session in the period, so
 * the register count is used instead.
 */
function sessionCountFor(studentId, sessions, marks, from, to, today) {
  const byId = new Map(sessions.map(x => [x.id, x]));
  const markOf = new Map(marks.filter(m => m.studentId === studentId).map(m => [`${m.sessionId}|${m.date}`, m]));
  const keys = new Set(markOf.keys());
  for (const x of sessions) {
    if (!(x.studentIds || []).includes(studentId)) continue;
    for (const d of _sessionDates(x, from, to)) if (inSessionOn(x, studentId, d)) keys.add(`${x.id}|${d}`);
  }
  if (!keys.size) return null;

  const billedDates = new Set(), review = [];
  let hours = 0, sessionsBilled = 0, absent = 0, excused = 0;
  for (const key of [...keys].sort((a, b) => a.split('|')[1].localeCompare(b.split('|')[1]))) {
    const [sessionId, date] = key.split('|');
    const m = markOf.get(key), x = byId.get(sessionId) || {};
    const startTime = m?.startTime || x.startTime, endTime = m?.endTime || x.endTime;
    const item = { sessionId, date, startTime: startTime || null, endTime: endTime || null,
      subjectName: m?.subjectName || x.subjectName || null, teacherName: x.teacherName || null };
    if (!m) { review.push({ ...item, reason: 'unmarked', upcoming: date > today }); continue; }
    if (m.status === 'present' || m.status === 'late') {
      sessionsBilled++; billedDates.add(date);
      if (startTime && endTime) hours += Math.max(0, _mins(endTime) - _mins(startTime)) / 60;
    } else if (m.status === 'absent') absent++;
    else if (m.status === 'excused') {
      if (m.excusedConfirmedAt) excused++;
      else review.push({ ...item, reason: 'excused', markId: m.id });
    }
  }
  const dates = [...billedDates].sort();
  return {
    source: 'sessions', days: dates.length, hours: _round(hours), weeks: new Set(dates.map(_week)).size, daysWithoutHours: 0,
    sessions: sessionsBilled, notBilled: { absent, excused }, review,
  };
}

/** Bases whose amount follows what was attended: held sessions stop the invoice. */
const HOLDS = new Set(['hour', 'day', 'week']);
const holdsBilling = (basis, count) => HOLDS.has(basis) && (count?.review?.length || 0) > 0;

/** Whole calendar months in the period, or null when it isn't whole months. */
function wholeMonths(from, to) {
  if (!from.endsWith('-01') || !_iso(_utc(to) + DAY_MS).endsWith('-01')) return null;
  const [fy, fm] = from.split('-').map(Number), [ty, tm] = to.split('-').map(Number);
  return (ty - fy) * 12 + (tm - fm) + 1;
}

/** The quantity a count gives for a rate's basis; null = the bursar must enter it. */
function quantityFor(basis, count, from, to) {
  if (basis === 'month') return wholeMonths(from, to);
  if (basis === 'term')  return null;                  // the bursar decides how much of a term this is
  if (!count) return null;
  if (basis === 'hour')  return count.daysWithoutHours ? null : count.hours;
  return basis === 'day' ? count.days : count.weeks;
}

const UNIT = { hour: 'hour', day: 'day', week: 'week', month: 'month', term: 'term' };
const describe = (basis, quantity, from, to) =>
  `Part-time tuition ${from} to ${to} (${quantity} ${UNIT[basis]}${quantity === 1 ? '' : 's'})`;

module.exports = { periodProblem, plannedFor, attendedFor, sessionCountFor, holdsBilling, wholeMonths, quantityFor, describe };
