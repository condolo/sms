/* Regular / part-time learners — labels and day rules shared by Students,
   Admissions, Attendance and Finance. Same rules as server/utils/learner-type.js. */
export const TYPE_LABEL = { regular: 'Regular', part_time: 'Part-time' };
export const MODE_LABEL = { centre: 'At the centre', virtual: 'Virtual', homeschool: 'Homeschooling' };
export const BASIS_LABEL = { hour: 'per hour', day: 'per day', week: 'per week', month: 'per month', term: 'per term' };
export const WEEK = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
export const dayLabel = d => d.charAt(0).toUpperCase() + d.slice(1);

export const isPartTime = s => s?.learnerType === 'part_time';
const daysSet = s => Array.isArray(s?.partTimeSchedule) && s.partTimeSchedule.length > 0;
const weekdayOf = isoDate => WEEK[(new Date(`${isoDate}T00:00:00Z`).getUTCDay() + 6) % 7];

/** Part-timer whose own days are set and do not include this date. */
export const isDayOff = (s, isoDate) => isPartTime(s) && daysSet(s) && !s.partTimeSchedule.some(x => x.day === weekdayOf(isoDate));
/** Part-timer with no days on file yet: nobody can say if they are due. */
export const daysUnknown = s => isPartTime(s) && !daysSet(s);
/** "08:00–10:00, 17:00–18:30" for a date, or ''. */
export const hoursOn = (s, isoDate) => (daysSet(s) ? s.partTimeSchedule : [])
  .filter(x => x.day === weekdayOf(isoDate)).map(x => `${x.startTime}–${x.endTime}`).join(', ');

/** Is this timetable lesson inside the learner's own hours? True for anyone who isn't part-time. */
export const lessonInHours = (s, lesson) => !isPartTime(s) || !daysSet(s) || s.partTimeSchedule.some(x =>
  x.day === (lesson.day || '').toLowerCase() && x.startTime <= (lesson.startTime || '') && x.endTime >= (lesson.endTime || ''));

/** ['Monday 08:00–10:00', …] for display. */
export const scheduleLines = s => (daysSet(s) ? s.partTimeSchedule : []).map(x => `${dayLabel(x.day)} ${x.startTime}–${x.endTime}`);

/** null when the days and hours make sense, otherwise what to fix. */
export function scheduleProblem(schedule) {
  for (const x of schedule || []) {
    if (!x.day || !x.startTime || !x.endTime) return 'Fill in the day, start and end time on every row, or remove the row.';
    if (x.endTime <= x.startTime) return `${dayLabel(x.day)}: the end time must be after the start time.`;
  }
  for (const [i, a] of (schedule || []).entries()) {
    for (const b of schedule.slice(i + 1)) {
      if (a.day === b.day && a.startTime < b.endTime && b.startTime < a.endTime) return `${dayLabel(a.day)}: two of the times overlap.`;
    }
  }
  return null;
}
