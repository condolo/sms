'use strict';
/* Who counts as a teacher (v5.353.0).

   The `teachers` collection is the whole staff directory: HR, drivers, cooks and
   admissions officers are in it too. A person is teaching staff when ANY of these
   is true: they have a teaching assignment, they have subjects, or their staff
   type, extra roles or login role is a teaching one. When neither a staff type nor
   a login role is saved, we don't know, so they stay listed as a teacher rather
   than disappear. This only decides how lists are grouped and who is suggested:
   anyone can still be chosen to teach. */
const { tenantModel } = require('./tenant-model');

const TEACHING_ROLES = new Set(['teacher', 'hod', 'section_head']);
// Schools name their own roles too, e.g. co_teacher, class_teacher.
const isTeachingRole = (r) => TEACHING_ROLES.has(String(r).toLowerCase()) || /(^|[_\s-])teacher($|[_\s-])/i.test(String(r));
const list = (v) => (Array.isArray(v) ? v : [v]).filter(Boolean);

function isTeachingStaff(staff, login = null, hasAssignment = false) {
  if (hasAssignment || list(staff.subjects).length) return true;
  const roles = [...list(staff.staffType), ...list(staff.extraRoles), ...list(login?.role), ...list(login?.roles), ...list(login?.extraRoles)];
  return roles.length === 0 || roles.some(isTeachingRole);
}

/* (staff) => boolean for one school's staff records. Each record needs id, userId,
   staffType, extraRoles and subjects. */
async function loadTeachingCheck(ctx, schoolId, staff) {
  const userIds = [...new Set(staff.map(t => t.userId).filter(Boolean).map(String))];
  const [logins, assigned] = await Promise.all([
    userIds.length
      ? tenantModel('users', ctx).find({ schoolId, id: { $in: userIds } }).select('id role roles extraRoles').lean()
      : [],
    tenantModel('teaching_assignments', ctx).distinct('teacherId', { schoolId }),
  ]);
  const loginOf = new Map(logins.map(u => [String(u.id), u]));
  const has = new Set(assigned.map(String));
  return (t) => isTeachingStaff(t, loginOf.get(String(t.userId)) || null,
    [t.id, t.userId, t._id].some(x => x && has.has(String(x))));
}

module.exports = { isTeachingStaff, isTeachingRole, loadTeachingCheck };
