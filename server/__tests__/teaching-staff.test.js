'use strict';
const { isTeachingStaff } = require('../utils/teaching-staff');
const { computeAllocation } = require('../utils/allocation');

describe('who counts as a teacher', () => {
  const login = role => ({ role, roles: [role] });
  test.each([
    ['HR', { staffType: 'hr' }, login('hr'), false, false],
    ['finance, no staff type', {}, login('finance'), false, false],
    ['cook', { staffType: 'kitchen_assistant' }, null, false, false],
    ['deputy with no classes', { staffType: 'deputy' }, login('deputy'), false, false],
    ['deputy who teaches', { staffType: 'deputy' }, login('deputy'), true, true],
    ['finance with subjects', { subjects: ['s1'] }, login('finance'), false, true],
    ['teacher, no staff type', {}, login('teacher'), false, true],
    ['custom co-teacher role', { staffType: 'co_teacher' }, login('co_teacher'), false, true],
    ['finance who is also a teacher', { staffType: 'finance', extraRoles: ['teacher'] }, login('finance'), false, true],
    ['second login role is teacher', {}, { role: 'finance', roles: ['finance', 'teacher'] }, false, true],
    ['nothing known', {}, null, false, true],
  ])('%s', (_n, staff, user, assigned, want) => expect(isTeachingStaff(staff, user, assigned)).toBe(want));

  test('allocation counts only teaching staff as having no classes, but still returns everyone', () => {
    const r = computeAllocation({
      teachers: [{ id: 't1', firstName: 'A', lastName: 'Teacher' }, { id: 'h1', firstName: 'B', lastName: 'Hr', staffType: 'hr' }],
      isTeaching: t => t.staffType !== 'hr',
    });
    expect(r.summary.teachers).toBe(1);
    expect(r.summary.teachersWithNoClasses).toBe(1);
    expect(r.teachers.map(t => [t.teacherId, t.teaching]).sort()).toEqual([['h1', false], ['t1', true]]);
  });
});
