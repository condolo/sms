import { BUILTIN_STAFF_RESPONSIBILITIES } from '@/config/staffResponsibilities.js';

/* How staff details read when two people changed the same one. */
export const STAFF_LABELS = {
  title: 'Title', firstName: 'First name', lastName: 'Last name', middleName: 'Middle name', email: 'Email', phone: 'Phone',
  gender: 'Gender', dateOfBirth: 'Date of birth', address: 'Address', staffType: 'Staff type', contractType: 'Contract type',
  joinDate: 'Join date', status: 'Status', departmentId: 'Department', specialization: 'Specialization', qualifications: 'Qualifications',
  subjects: 'Subjects', extraRoles: 'Responsibilities', formClassId: 'Form class', nationalId: 'National ID', nssfNo: 'NSSF No.',
  shaNo: 'SHA No.', kraPinNo: 'KRA PIN', nextOfKin: 'Next of kin',
};
const day   = v => (v ? new Date(v).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' }) : v);
const words = v => (v ? String(v).replace(/_/g, ' ').replace(/^./, c => c.toUpperCase()) : v);

export const staffText = ({ departments = [], subjects = [], responsibilities, staffRoles = [] }) => (k, v) => {
  const roles = responsibilities?.length ? responsibilities : BUILTIN_STAFF_RESPONSIBILITIES;
  if (k === 'departmentId') return departments.find(d => (d.id ?? d._id) === v)?.name ?? v;
  if (k === 'subjects')     return (v ?? []).map(id => subjects.find(s => (s.id ?? s._id) === id)?.name ?? id).join(', ');
  if (k === 'extraRoles')   return (v ?? []).map(r => roles.find(x => x.value === r)?.label ?? words(r)).join(', ');
  if (k === 'staffType')    return staffRoles.find(r => r.value === v)?.label ?? words(v);
  if (k === 'nextOfKin')    return [v?.name, v?.phone, v?.relationship].filter(Boolean).join(', ');
  if (k === 'dateOfBirth' || k === 'joinDate') return day(v);
  if (['gender', 'contractType', 'status'].includes(k)) return words(v);
  return v;
};
