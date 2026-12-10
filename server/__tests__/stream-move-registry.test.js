/* Every collection the server uses must be placed in utils/stream-move-registry.js,
   so a new module cannot be forgotten when a stream moves to its own class.
   Failing here: add the collection to the ONE list that says what it holds. */
'use strict';

const fs = require('fs');
const path = require('path');
const R = require('../utils/stream-move-registry');

const LISTS = { STUDENT_ROWS: R.STUDENT_ROWS, STREAM_ROWS: R.STREAM_ROWS, CLASS_ROWS: R.CLASS_ROWS, CLASS_LISTS: R.CLASS_LISTS, STUDENT_LABELS: R.STUDENT_LABELS, SPECIAL: R.SPECIAL, HISTORY: R.HISTORY, FILES: R.FILES };
const placed = [...Object.values(LISTS).flatMap(l => Object.keys(l)), ...R.NO_LINK];

function used() {
  const found = new Map();
  const walk = (dir) => {
    for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, f.name);
      if (f.isDirectory()) { if (!['node_modules', '__tests__', 'scripts'].includes(f.name)) walk(p); continue; }
      if (!f.name.endsWith('.js')) continue;
      // collection_name: the example in utils/model.js
      for (const m of fs.readFileSync(p, 'utf8').matchAll(/(?:tenantModel|_model)\(\s*'([a-z_]+)'/g)) if (m[1] !== 'collection_name') found.set(m[1], path.relative(path.join(__dirname, '..'), p));
    }
  };
  walk(path.join(__dirname, '..'));
  return found;
}

test('every collection is in exactly one list', () => {
  const missing = [...used()].filter(([c]) => !placed.includes(c)).map(([c, f]) => `${c} (${f})`);
  expect(missing).toEqual([]);
  expect(placed.filter((c, i) => placed.indexOf(c) !== i)).toEqual([]);
});

test('a collection nobody placed is searched before a move; handled ones and history are not', () => {
  expect(R.isSearched('some_new_module')).toBe(true);
  expect(R.isSearched('events')).toBe(true);
  for (const c of ['attendance', 'students', 'audit_logs', 'stream_moves', 'user_photos', 'system.views']) expect(R.isSearched(c)).toBe(false);
});
