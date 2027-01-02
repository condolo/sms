'use strict';
/* Which rows of Settings → Roles & Permissions answer for themselves (v5.355.0), used by
   middleware/rbac.js. Before this, a route asked only for the module list, which is the sum
   of the module's rows: Delete ticked on "View Classes" let that role delete classes.

   In the modules below a row needs BOTH the module list and the row, and follows the
   module list until the row is saved. So this takes access away where the row is
   unticked and never adds any. The Exams rows keep their own rules (examRows.js).
   client/src/config/access.js says the same for the screens; permission-rows.test.js
   compares the two. */
const { EXAM_ROWS } = require('./examRows');

const ROW_MODULES = new Set(['students', 'teachers', 'classes', 'attendance', 'timetable', 'subjects', 'lessons',
  'report_cards', 'elearning', 'admissions', 'behaviour', 'council', 'messages', 'events', 'resources',
  'growth_profile', 'weekly_snapshot']);

const list = (p, key) => (Array.isArray(p?.[key]) ? p[key] : null);
const row = (p, key, a) => !!list(p, key.split('__')[0])?.includes(a) && (list(p, key)?.includes(a) ?? true);

// The roles that verified Growth Profile records before the Verify row existed (self-service-scope.js).
const GROWTH_STAFF = ['admin', 'teacher', 'section_head', 'deputy_principal'];
const TIMETABLE_FLOOR = new Set(['admin', 'principal', 'deputy_principal', 'deputy', 'timetabler']);
const runsTimetable = (p, roles, a) => roles.some(r => TIMETABLE_FLOOR.has(r)) || !!list(p, 'timetable__manage')?.includes(a);

const SPECIAL = {
  // Whoever may tick a topic as covered may take the tick back (their own; lessons.js checks that).
  lessons__coverage: (p, roles, a) => row(p, 'lessons__coverage', a === 'delete' ? 'create' : a),
  // Delete removes anyone's; a writer may take back their own (growth-recommendations.js checks whose it is).
  growth_profile__recommendations: (p, roles, a) => row(p, 'growth_profile__recommendations', a)
    || (a === 'delete' && row(p, 'growth_profile__recommendations', 'create')),
  // New schools give students read on Growth Profile and edit on this row alone: their own aspirations.
  growth_profile__aspirations: (p, roles, a) => !!list(p, 'growth_profile')?.length
    && (list(p, 'growth_profile__aspirations') ?? list(p, 'growth_profile')).includes(a),
  growth_profile__verify: (p, roles, a) => (list(p, 'growth_profile__verify')
    ? row(p, 'growth_profile__verify', a) : roles.some(r => GROWTH_STAFF.includes(r))),
  timetable__manage: (p, roles, a) => !!list(p, 'timetable')?.includes(a) && runsTimetable(p, roles, a),
  // The whole school's timetable: these two buttons sit inside the admin console.
  timetable__import: (p, roles, a) => row(p, 'timetable__import', a) && runsTimetable(p, roles, 'update'),
  timetable__export: (p, roles, a) => row(p, 'timetable__export', a) && runsTimetable(p, roles, 'read'),
};

/** The rule (permissions, roles, action) => boolean for one row, or undefined when rbac.js decides as it always did. */
function rowRule(key) {
  if (Object.hasOwn(EXAM_ROWS, key)) return EXAM_ROWS[key];
  if (Object.hasOwn(SPECIAL, key)) return SPECIAL[key];
  return ROW_MODULES.has(key.split('__')[0]) ? (p, roles, a) => row(p, key, a) : undefined;
}

module.exports = { ROW_MODULES, rowRule };
