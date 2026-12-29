/* What an edit form sends: only what changed, plus what those fields held when
   the form was opened. See server/utils/edit-clash.js. */
const norm = v => {
  if (v === undefined || v === null || v === '' || v === false) return null;
  if (Array.isArray(v)) return v.length ? v.map(norm) : null;
  if (typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().map(k => [k, norm(v[k])]).filter(([, x]) => x !== null));
  return v;
};
export const sameValue = (a, b) => JSON.stringify(norm(a)) === JSON.stringify(norm(b));

/* Fields that only make sense together. */
const LINKED = [
  [['classId', 'streamId'], ['classId', 'streamId']],
  [['learnerType', 'partTimeSchedule'], ['learnerType', 'partTimeSchedule']],
  ...['parent', 'mother', 'father'].map(p => [['Email', 'Phone', 'IdNumber', 'Relationship'].map(f => p + f), [`${p}Name`]]),
];

export function changedFields(opened, form) {
  const changes = {}, base = {};
  for (const k of Object.keys(form)) {
    if (sameValue(form[k], opened[k])) continue;
    changes[k] = form[k];
    base[k] = opened[k] ?? null;
  }
  for (const [any, also] of LINKED) {
    if (any.some(k => k in changes)) for (const k of also) base[k] ??= opened[k] ?? null;
  }
  return { changes, base };
}
