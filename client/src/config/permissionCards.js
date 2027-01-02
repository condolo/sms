/* How Settings → Roles & Permissions groups its rows (v5.354.0). No imports, so the tests can run this file.
   A registry row may name a `card`: it is shown there, in `order`, whichever module its key belongs to. */

/** Registry modules → cards of { key, label, rows: [{ pk, ...row }] }. A module whose rows all moved has no card. */
export function permissionCards(modules) {
  const cards = modules.map(m => ({ key: m.key, label: m.label, rows: [] }));
  const byKey = Object.fromEntries(cards.map(c => [c.key, c]));
  for (const m of modules) for (const s of m.subs ?? []) {
    (byKey[s.card] ?? byKey[m.key]).rows.push({ ...s, pk: `${m.key}__${s.key}` });
  }
  for (const c of cards) c.rows.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  return cards.filter(c => c.rows.length);
}

/** Exams rows added in v5.354.0 start as the tick that decided them before. `saved` = this role's saved cells. */
export function fillExamRows(cells, saved = {}) {
  const view = cells.grades__view_grades;
  if (!view) return cells;
  const on = (key, box) => !!cells[key]?.[box];
  const start = {
    grades__mark_list:        { v: !!view.v, e: false, d: false },
    grades__reminders:        { v: !!view.v || on('grades__enter_marks', 'e') || on('grades__mark_submissions', 'e'), e: on('assessment__lock', 'e'), d: false },
    grades__past_results:     { v: false, e: on('grades__enter_marks', 'd'), d: false },
    assessment__kg_templates: { v: false, e: on('assessment__lock', 'e'), d: false },
  };
  for (const [key, cell] of Object.entries(start)) if (!saved[key]) cells[key] = cell;
  return cells;
}
