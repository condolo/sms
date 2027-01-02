'use strict';
/* ============================================================
   Msingi — Regular / part-time learners (v5.322.0)

   For schools such as tuition centres, where some learners come for an
   hour, a day or only some evenings. OFF for every school until it is
   switched on in Settings (admissionConfig.learnerTypes.enabled === true).
   While off, none of these fields is accepted or shown.

   On students and admissions:
     learnerType       'regular' | 'part_time' | null
     learningMode      'centre' | 'virtual' | 'homeschool' | null (either type)
     partTimeSchedule  [{ day, startTime, endTime }]  several a day allowed

   A learner with no type is treated as regular, exactly as before.
   The schedule only counts while learnerType is 'part_time'; switching a
   learner to regular keeps the days on file but stops using them.

   What a learner PAYS is never stored on the student or the application:
   those documents are read by teachers, portals and many other screens.
   It lives in learner_rates (utils/learner-rates.js), Finance only.
   ============================================================ */
const { z } = require('zod');

const LEARNER_TYPES  = ['regular', 'part_time'];
const LEARNING_MODES = ['centre', 'virtual', 'homeschool'];
const DAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday']; // getUTCDay order
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

const _slot = z.object({
  day:       z.enum(DAYS),
  startTime: z.string().regex(TIME, 'Use a time such as 08:00'),
  endTime:   z.string().regex(TIME, 'Use a time such as 09:00'),
});

/** Fields to spread into the student and application schemas. */
const LEARNER_SHAPE = {
  learnerType:      z.enum(LEARNER_TYPES).nullish(),
  learningMode:     z.enum(LEARNING_MODES).nullish(),
  partTimeSchedule: z.array(_slot).max(42).nullish(),
};
const LEARNER_FIELDS = Object.keys(LEARNER_SHAPE);

const learnerTypesEnabled = admissionConfig => admissionConfig?.learnerTypes?.enabled === true;
const isPartTime = s => s?.learnerType === 'part_time';

/** Why this learner has no full day at school to fill ('partTime' | 'atHome'), or null (v5.356.0). */
const leftOutOfDay = s => (isPartTime(s) ? 'partTime' : ['virtual', 'homeschool'].includes(s?.learningMode) ? 'atHome' : null);

const _mins = t => Number(t.slice(0, 2)) * 60 + Number(t.slice(3));
const _title = d => d[0].toUpperCase() + d.slice(1);

/** null when the days and hours make sense, otherwise a plain message. */
function scheduleProblem(schedule) {
  for (const s of schedule || []) {
    if (_mins(s.endTime) <= _mins(s.startTime)) {
      return `${_title(s.day)}: the end time (${s.endTime}) must be after the start time (${s.startTime}).`;
    }
  }
  const sorted = sortSchedule(schedule);
  for (let i = 1; i < sorted.length; i++) {
    const a = sorted[i - 1], b = sorted[i];
    if (a.day === b.day && b.startTime < a.endTime) {
      return `${_title(a.day)}: ${a.startTime}–${a.endTime} and ${b.startTime}–${b.endTime} overlap.`;
    }
  }
  return null;
}

/** Monday first, then by time. */
function sortSchedule(schedule) {
  const order = d => (DAYS.indexOf(d) + 6) % 7;
  return [...(schedule || [])].sort((a, b) => order(a.day) - order(b.day) || a.startTime.localeCompare(b.startTime));
}

/**
 * Applies the rules to data about to be saved. Mutates `data`.
 * Returns null, or a zod-shaped error list.
 */
function applyLearnerFields(data, admissionConfig) {
  if (!learnerTypesEnabled(admissionConfig)) {
    for (const k of LEARNER_FIELDS) delete data[k];
    return null;
  }
  if (data.partTimeSchedule) {
    const problem = scheduleProblem(data.partTimeSchedule);
    if (problem) return [{ field: 'partTimeSchedule', message: problem }];
    data.partTimeSchedule = sortSchedule(data.partTimeSchedule);
  }
  return null;
}

/** 'YYYY-MM-DD' → 'monday'… Calendar date only, so no time zone can shift it. */
const weekdayOf = isoDate => DAYS[new Date(`${isoDate}T00:00:00Z`).getUTCDay()];

/** This learner's lessons on a date; [] when none, null when no days are set. */
function slotsOn(student, isoDate) {
  const schedule = student?.partTimeSchedule;
  if (!Array.isArray(schedule) || !schedule.length) return null;
  const day = weekdayOf(isoDate);
  return schedule.filter(s => s.day === day);
}

/** True only for a part-timer whose days are set and do not include this date.
    A part-timer with no days set stays "expected", so the gap stays visible. */
const isDayOff = (student, isoDate) => isPartTime(student) && slotsOn(student, isoDate)?.length === 0;

const hoursOf = slots => (slots || []).reduce((n, s) => n + (_mins(s.endTime) - _mins(s.startTime)) / 60, 0);

/** Does a fee structure's "who pays" cover this learner? Missing = everyone. */
function paysStructure(fs, student) {
  if (fs?.appliesToLearners === 'part_time') return isPartTime(student);
  if (fs?.appliesToLearners === 'regular')   return !isPartTime(student);
  return true;
}

module.exports = {
  LEARNER_TYPES, LEARNING_MODES, DAYS, LEARNER_SHAPE, LEARNER_FIELDS,
  learnerTypesEnabled, isPartTime, leftOutOfDay, scheduleProblem, sortSchedule, applyLearnerFields,
  weekdayOf, slotsOn, isDayOff, hoursOf, paysStructure,
};
