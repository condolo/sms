/* ============================================================
   What a signed-in person may see (v5.345.0): the menu, page addresses,
   dashboard, tabs and buttons all ask here, so they always agree.

   Settings saves each ticked row on its own (`students__delete`) and a
   module list (`students`) that is the sum of its rows. Asking only the
   module list showed everything as soon as one row was ticked. Here a row
   answers for itself; a role never saved in Settings has no rows and
   follows its module list, as before.

   This only decides what is shown. The server still checks every request.
   No imports, so the tests can run this very file.
   ============================================================ */

const ticks = (user, key) => (Array.isArray(user?.permissions?.[key]) ? user.permissions[key] : null);

/** Admin and Super Admin see everything. So does a sign-in whose permissions have not arrived yet. */
export function seesAll(user) {
  if (!user) return false;
  if ([user.role, ...(user.roles ?? [])].some(r => r === 'admin' || r === 'superadmin')) return true;
  return user.permissions === null || user.permissions === undefined;
}

/** May this person do `action` (read, create, update, delete) on one row of Roles & Permissions? */
export function mayRow(user, mod, row, action = 'read') {
  if (seesAll(user)) return true;
  return (ticks(user, `${mod}__${row}`) ?? ticks(user, mod) ?? []).includes(action);
}

/** The same for a row the server only accepts when ticked by name: the module list does not count. */
export function mayStrictRow(user, mod, row, action = 'read') {
  if (seesAll(user)) return true;
  return (ticks(user, `${mod}__${row}`) ?? []).includes(action);
}

/** The module list alone, for requests the server checks that way. */
export function mayModule(user, mod, action = 'read') {
  if (seesAll(user)) return true;
  return (ticks(user, mod) ?? []).includes(action);
}

/** A duty given to someone by name in the school's settings, e.g. 'behaviour' for the Behaviour Officer. */
export const hasDuty = (user, duty) => Array.isArray(user?.duties) && user.duties.includes(duty);

const anyTick = (user, mod, row) => (ticks(user, `${mod}__${row}`) ?? ticks(user, mod) ?? []).length > 0;

/* The rows that give a module something to show. With none of them ticked
   the module stays out of the menu, even if e.g. only its export is ticked. */
const OPENING_ROWS = {
  students:   ['list'],
  teachers:   ['list'],
  classes:    ['view'],
  attendance: ['view', 'mark', 'edit', 'all_classes', 'report', 'absentees', 'conflicts'],
  timetable:  ['view', 'edit', 'manage'],
  subjects:   ['view', 'create', 'edit', 'delete'],
  lessons:    ['view', 'create', 'edit', 'coverage', 'template', 'import', 'plans_all'],
  admissions: ['view'],
  behaviour:  ['view', 'create', 'edit'],
  council:    ['view', 'manage', 'elections', 'members'],
  messages:   ['view', 'send', 'moderate', 'oversight'],
  events:     ['view'],
  resources:  ['read'],
  library:    ['view', 'issue', 'manage', 'reports'],
  transport:  ['view', 'manage', 'assign'],
  hostel:     ['view', 'manage', 'assign'],
  medical:    ['view', 'record', 'delete', 'alerts', 'reports', 'settings'],
  inventory:  ['view', 'requisition'],   // the server answers these two; the others act on what they show
  exams:      ['view', 'create', 'delete'],
  grades:     ['view_grades', 'enter_marks', 'mark_submissions'],
};

/* A report also needs the module its figures come from: the server refuses them otherwise. */
const REPORT_SOURCE = {
  view: 'students', attendance_analytics: 'attendance', finance_analytics: 'finance',
  behaviour_analytics: 'behaviour', enrollment_analytics: 'students', academic_analytics_school_wide: 'grades',
};
export const mayReport = (user, row) => mayRow(user, 'reports', row) && mayModule(user, REPORT_SOURCE[row]);

const DUTY_MODULES = ['behaviour', 'attendance'];

/** Does this module have anything for this person? The menu and every link to the module ask this. */
export function canOpen(user, mod) {
  if (!user) return false;
  if (mod === 'hr' || seesAll(user)) return true;      // everyone on staff has "My HR"
  if (DUTY_MODULES.includes(mod) && hasDuty(user, mod)) return true;
  // The Exams page holds exams and marks, two groups in Settings.
  if (mod === 'grades') return opens(user, 'grades') || opens(user, 'exams') || mayModule(user, 'assessment');
  return opens(user, mod);
}

function opens(user, mod) {
  const list = ticks(user, mod) ?? [];
  if (mod === 'settings' || mod === 'report_cards') return list.length > 0;   // their pages choose their own tabs
  if (!list.includes('read')) return false;
  if (mod === 'reports') return Object.keys(REPORT_SOURCE).some(row => mayReport(user, row));
  const rows = OPENING_ROWS[mod];
  return !rows || rows.some(row => anyTick(user, mod, row));
}

const PAGES = {
  students: 'students', teachers: 'teachers', classes: 'classes', attendance: 'attendance',
  finance: 'finance', behaviour: 'behaviour', council: 'council', exams: 'grades',
  'report-cards': 'report_cards', admissions: 'admissions', timetable: 'timetable', subjects: 'subjects',
  messages: 'messages', settings: 'settings', events: 'events', reports: 'reports',
  'growth-profile': 'growth_profile', 'weekly-snapshot': 'weekly_snapshot', library: 'library',
  resources: 'resources', transport: 'transport', hostel: 'hostel', medical: 'medical',
  inventory: 'inventory', lessons: 'lessons', elearning: 'elearning',
};

/** May this person open this address? Anything that belongs to no module (dashboard, help, profile) is open to all. */
export function canOpenPath(user, pathname) {
  const [first, second] = String(pathname ?? '').split('/').filter(Boolean);
  const mod = PAGES[first];
  if (!mod) return true;
  if (first === 'students' && second) return canOpen(user, 'students') && mayRow(user, 'students', 'profile');
  if (first === 'reports' && second === 'academic') return canOpen(user, 'reports') && mayModule(user, 'grades');
  if (pathname === '/elearning/assignments/new' && !mayRow(user, 'elearning', 'create', 'create')) return false;
  // Who holds a duty is asked just after signing in: until then nobody is turned away from its page.
  if (DUTY_MODULES.includes(mod) && user && user.duties === undefined) return true;
  return canOpen(user, mod);
}
