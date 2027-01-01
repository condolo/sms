/* ============================================================
   Guard: every signed-in request the web app sends with its own fetch()
   must carry the CSRF header (server/utils/csrf.js).

   Found 2026-12-31: CSV import (importExport.importCSV), every E-Learning
   save (ELearningPage's apiFetch) and the teacher Students page's roster
   batch built their own fetch() without X-CSRF-Token, so the server refused
   each one with "Request could not be verified. Please refresh and try
   again." — every CSV import (invoices, students, timetable…) failed.

   This scans client/src for fetch() calls that send POST/PUT/PATCH/DELETE
   and checks the surrounding function mentions the CSRF token. Pages that
   talk only to public, signed-out routes are listed below.
   ============================================================ */
'use strict';

const fs = require('fs');
const path = require('path');

const CLIENT = path.join(__dirname, '../../client/src');

// Public, signed-out pages: their routes are not behind authMiddleware, so no CSRF cookie applies.
const PUBLIC_ONLY = new Set([
  'pages/Contact.jsx',
  'pages/DemoRequest.jsx',
  'pages/Login.jsx',
  'pages/ReferralHub.jsx',
  'pages/ReferralLogin.jsx',
  'pages/ReferralProgram.jsx',
]);

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(jsx?|tsx?)$/.test(e.name)) out.push(p);
  }
  return out;
}

test('signed-in fetch() calls that change data send the CSRF header', () => {
  const offenders = [];
  for (const file of walk(CLIENT)) {
    const rel = path.relative(CLIENT, file).split(path.sep).join('/');
    if (PUBLIC_ONLY.has(rel)) continue;
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    lines.forEach((line, i) => {
      if (!/method:\s*['"`](POST|PUT|PATCH|DELETE)['"`]/.test(line)) return;
      // Only direct fetch() calls — calls through the shared client (_req/_post/…) add the header there.
      const before = lines.slice(Math.max(0, i - 6), i + 1).join('\n');
      if (!/\bfetch\s*\(/.test(before)) return;
      const ctx = lines.slice(Math.max(0, i - 15), i + 6).join('\n');
      if (!/csrf/i.test(ctx)) offenders.push(`${rel}:${i + 1}`);
    });
  }
  expect(offenders).toEqual([]);
});
