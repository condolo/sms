/* What an edit form sends: only what changed, plus what those fields held when
   the form was opened. See server/utils/edit-clash.js. */
const norm = v => {
  if (v === undefined || v === null || v === '' || v === false) return null;
  if (Array.isArray(v)) return v.length ? v.map(norm) : null;
  if (typeof v === 'object') {
    const set = Object.keys(v).sort().map(k => [k, norm(v[k])]).filter(([, x]) => x !== null);
    return set.length ? Object.fromEntries(set) : null; // all blank is the same as none
  }
  return v;
};
export const sameValue = (a, b) => JSON.stringify(norm(a)) === JSON.stringify(norm(b));

/* Fields that only make sense together. */
const LINKED = [
  [['classId', 'streamId'], ['classId', 'streamId']],
  [['learnerType', 'partTimeSchedule'], ['learnerType', 'partTimeSchedule']],
  [['departmentId', 'extraRoles'], ['departmentId', 'extraRoles']],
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

/** The value a record holds for a form field. keys: { field: [record fields, first found wins] }. */
export const held = (record, k, keys = {}) => (keys[k] ?? [k]).map(f => record?.[f]).find(v => v !== undefined);

/** What a form should save: its changes and `_base`, or null when nothing was changed. */
export function editPayload({ opened, form, toForm, send = (_k, v) => v, keys = {} }) {
  const before = toForm(opened);
  // A default the form shows for an empty field is still something to save.
  for (const k of Object.keys(before)) if (held(opened, k, keys) == null) before[k] = null;
  const { changes, base } = changedFields(before, form);
  if (!Object.keys(changes).length) return null;
  return {
    ...Object.fromEntries(Object.entries(changes).map(([k, v]) => [k, send(k, v)])),
    _base: Object.fromEntries(Object.keys(base).map(k => [k, held(opened, k, keys) ?? null])),
  };
}
