/* ============================================================
   Finds parents by their own or their child's name, phone, email or
   admission number: from the student records, since many have no login, and
   from parent logins, since a few are not on the record.
   Children who have left are not searched. Read-only.
   ============================================================ */
'use strict';
const { tenantModel } = require('./tenant-model');
const { stillHere } = require('./student-status');
const { rx } = require('./finance-kit');

const SLOTS = ['parent', 'mother', 'father'];
const PERSON = SLOTS.flatMap(s => ['Name', 'Email', 'Phone'].map(k => s + k));
const CHILD = ['firstName', 'middleName', 'lastName', 'admissionNumber'];
const LIMIT = 10;
const low = v => String(v || '').trim().toLowerCase();
const phone = v => String(v || '').replace(/\D/g, '').slice(-9); // 0712… and +254712… are the same phone

const childOf = s => ({ id: s.id, name: `${s.firstName || ''} ${s.lastName || ''}`.trim(), className: s.className || '' });
const keyOf = (p, studentId) => `${low(p.name)}|${low(p.email) || phone(p.phone) || studentId}`;

/** The people named on one record. The main contact is usually the mother or father again: one person, not two. */
function peopleOn(s) {
  const here = new Map();
  for (const slot of SLOTS) {
    const name = String(s[`${slot}Name`] || '').trim();
    if (!name) continue;
    const p = here.get(low(name)) || { name, email: '', phone: '' };
    here.set(low(name), { ...p, email: p.email || String(s[`${slot}Email`] || '').trim(), phone: p.phone || String(s[`${slot}Phone`] || '').trim() });
  }
  return [...here.values()];
}

async function findParents(ctx, search) {
  const words = low(search).split(/\s+/).filter(Boolean).slice(0, 6);
  if (!words.length) return [];
  const { schoolId } = ctx;
  const allWords = fields => ({ $and: words.map(w => ({ $or: fields.map(k => ({ [k]: rx(w) })) })) });
  const students = extra => tenantModel('students', ctx).find({ schoolId, status: stillHere(), ...extra }).sort({ lastName: 1, firstName: 1 }).select(['id', 'className', ...PERSON, ...CHILD].join(' '));
  // Both this parent and this child together must hold every word, so a child's other parent is left out.
  const fits = (p, s) => { const text = [p.name, p.email, p.phone, ...(s ? CHILD.map(k => s[k]) : [])].map(low).join(' '); return words.every(w => text.includes(w)); };

  const matched = await students(allWords([...PERSON, ...CHILD])).limit(60).lean();
  const found = new Map();
  for (const s of matched) for (const p of peopleOn(s)) if (fits(p, s) && !found.has(keyOf(p, s.id))) found.set(keyOf(p, s.id), { ...p, children: [] });

  // Some have a login but are not on the child's record under that email.
  const Users = tenantModel('users', ctx), ids = matched.map(s => s.id), onRecord = new Set([...found.values()].map(p => low(p.email)));
  const logins = (await Users.find({ schoolId, role: 'parent', isActive: { $ne: false }, $or: [allWords(['name', 'email', 'phone']), { studentIds: { $in: ids } }, { guardianOf: { $in: ids } }] }).select('name email phone studentIds guardianOf').limit(60).lean())
    .filter(u => u.name && !onRecord.has(low(u.email)))
    .map(u => ({ name: String(u.name).trim(), email: u.email || '', phone: u.phone || '', kids: [...new Set([...(u.studentIds || []), ...(u.guardianOf || [])])] }))
    .filter(u => fits(u) || matched.some(s => u.kids.includes(s.id) && fits(u, s)));

  // Every current child of each person, not only the one searched for.
  const names = [...found.values()].map(p => new RegExp(`^\\s*${rx(p.name).source}\\s*$`, 'i'));
  const family = names.length || logins.length
    ? await students({ $or: [...(names.length ? SLOTS.map(slot => ({ [`${slot}Name`]: { $in: names } })) : []), { id: { $in: logins.flatMap(u => u.kids) } }] }).limit(300).lean() : [];
  for (const s of family) {
    for (const p of peopleOn(s)) {
      const known = found.get(keyOf(p, s.id));
      if (known) { known.children.push(childOf(s)); known.phone ||= p.phone; }
    }
  }
  const people = [...found.values(), ...logins.map(({ kids, ...u }) => ({ ...u, children: family.filter(s => kids.includes(s.id)).map(childOf) })).filter(u => u.children.length)]
    .sort((x, y) => x.name.localeCompare(y.name)).slice(0, LIMIT);
  if (!people.length) return people;

  const customers = await tenantModel('finance_customers', ctx)
    .find({ schoolId, name: { $in: people.map(p => new RegExp(`^${rx(p.name).source}$`, 'i')) } }).select('id name email phone studentId studentName active').lean();
  return people.map(p => {
    const same = customers.find(c => low(c.name) === low(p.name) && (
      (p.email && low(c.email) === low(p.email)) || (phone(p.phone) && phone(c.phone) === phone(p.phone)) || p.children.some(k => k.id === c.studentId)));
    return { ...p, customer: same ? { id: same.id, name: same.name, studentName: same.studentName || null, active: same.active !== false } : null };
  });
}

module.exports = { findParents };
