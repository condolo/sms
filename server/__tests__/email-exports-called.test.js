/* ============================================================
   Every email function the server calls must be exported (v5.293.2).

   Reported 2026-11-30: "Forgot password" said "a reset link is on its way"
   but no email ever arrived. `sendPasswordReset` was written in
   utils/email.js but never added to module.exports (since c7a38b8,
   2026-10-29), so `email.sendPasswordReset(...)` threw "is not a function"
   after the reset ticket was saved; the generic reply hid it. Route tests
   mock utils/email wholesale, so a missing export can't fail them.

   This loads the REAL module and checks every `email.sendX(` /
   `emailUtil.sendX(` call and every destructured `{ sendX } = require(…email)`
   in server code resolves to a function.
   ============================================================ */
'use strict';

const fs = require('fs');
const path = require('path');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'x';
const emailModule = require('../utils/email');

const SERVER = path.join(__dirname, '..');

function walk(dir, out = []) {
  for (const f of fs.readdirSync(dir)) {
    if (f === 'node_modules' || f === '__tests__') continue;
    const p = path.join(dir, f);
    if (fs.statSync(p).isDirectory()) walk(p, out);
    else if (p.endsWith('.js')) out.push(p);
  }
  return out;
}

function calledEmailFunctions() {
  const uses = new Map(); // name -> first "file:line"
  const note = (name, file, src, idx) => {
    if (!uses.has(name)) uses.set(name, `${path.relative(SERVER, file)}:${src.slice(0, idx).split('\n').length}`);
  };
  for (const file of walk(SERVER)) {
    const src = fs.readFileSync(file, 'utf8');
    // Only files that actually import utils/email.
    if (!/require\(\s*['"](?:\.\.?\/)+(?:utils\/)?email['"]\s*\)/.test(src)) continue;
    let m;
    const call = /\b(?:email|emailUtil|emailService|mailer)\.((?:send|outreach)\w*)\s*\(/g;
    while ((m = call.exec(src))) note(m[1], file, src, m.index);
    const destr = /const\s*\{([^}]+)\}\s*=\s*require\(\s*['"](?:\.\.?\/)+(?:utils\/)?email['"]\s*\)/g;
    while ((m = destr.exec(src))) {
      for (const part of m[1].split(',')) {
        const name = part.split(':')[0].trim();
        if (name) note(name, file, src, m.index);
      }
    }
  }
  return uses;
}

test('every email function called by server code exists on utils/email', () => {
  const uses = calledEmailFunctions();
  expect(uses.size).toBeGreaterThan(20); // the scan really found the call sites
  const missing = [...uses].filter(([name]) => typeof emailModule[name] !== 'function').map(([n, at]) => `${n} (${at})`);
  expect(missing).toEqual([]);
});

test('sendPasswordReset in particular is exported (the 2026-11-30 bug)', () => {
  expect(typeof emailModule.sendPasswordReset).toBe('function');
});
