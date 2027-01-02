'use strict';
/* The rules for the rows of Settings → Roles & Permissions → Exams (v5.354.0), used by
   middleware/rbac.js. client/src/config/access.js (mayExam) repeats the ones a screen
   needs; server/__tests__/client/exam-rows.test.js compares the two.

   Every rule needs BOTH the module list and the row. The list is the sum of the rows, so
   this takes nothing from a saved role; it keeps out roles that hold leftover row ticks
   with the module switched off.
   `p` is the person's permission map, `roles` every role they hold, `a` the action. */
const { FAMILY_ROLES } = require('../utils/family-finance');

const FLOOR = new Set(['deputy_principal', 'exams_officer']);
const list = (p, key) => (Array.isArray(p?.[key]) ? p[key] : null);
const has = (p, key, a) => !!list(p, key)?.includes(a);
const isAdmin = roles => roles.includes('admin');

/* The row once it was saved; until then the module list decides. */
const row = key => (p, roles, a) => has(p, key.split('__')[0], a) && (list(p, key)?.includes(a) ?? true);

/* Configuration. Until it is saved only these roles have it, never the module list:
   teachers hold the general Assessment list by default. */
const configure = (p, roles, a) => isAdmin(roles)
  || (has(p, 'assessment', a) && (list(p, 'assessment__lock')?.includes(a) ?? roles.some(r => FLOOR.has(r))));

/* Rows added in v5.354.0 follow, until they are saved, what decided them before. */
const EXAM_ROWS = {
  exams__create: row('exams__create'),
  exams__delete: row('exams__delete'),
  grades__enter_marks: row('grades__enter_marks'),
  grades__export: row('grades__export'),
  grades__comment_banks: row('grades__comment_banks'),
  assessment__lock: configure,
  assessment__kg_templates: (p, roles, a) => isAdmin(roles)
    || (list(p, 'assessment__kg_templates') ? row('assessment__kg_templates')(p, roles, a) : configure(p, roles, a)),
  // Names, weights and dates: staff who open marks or exams need them, whoever may change them.
  assessment__setup_read: (p, roles) => has(p, 'assessment', 'read')
    || (!roles.every(r => FAMILY_ROLES.has(r)) && (has(p, 'grades', 'read') || has(p, 'exams', 'read'))),
  grades__mark_list: p => has(p, 'grades', 'read')
    && ((list(p, 'grades__mark_list') ?? list(p, 'grades__view_grades'))?.includes('read') !== false
      || has(p, 'reports__mark_list_school_wide', 'read')),
  grades__reminders: (p, roles, a) => (list(p, 'grades__reminders') ? row('grades__reminders')(p, roles, a)
    : has(p, a === 'read' ? 'grades' : 'assessment', a)),
  grades__past_results: (p, roles, a) => isAdmin(roles) || (has(p, 'grades', a)
    && (list(p, 'grades__past_results')?.includes(a) ?? has(p, 'grades__enter_marks', 'delete'))),
};

module.exports = { EXAM_ROWS };
