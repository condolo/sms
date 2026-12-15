/* ============================================================
   scripts/load-bearing-proof.js

   Proves every guard added in v5.297.3 is LOAD-BEARING: each
   mutation removes exactly one guard, the named regression test
   MUST go red, and the file is restored byte-for-byte afterwards.

   A test that passes both with and without the guard proves
   nothing. This script makes that failure mode impossible to
   ship by accident.

   Run:  node scripts/load-bearing-proof.js
   ============================================================ */
'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const JEST = path.join(ROOT, 'node_modules', 'jest', 'bin', 'jest.js');

/* ── the mutations ─────────────────────────────────────────── */

const MUTATIONS = [
  {
    id: 'M1',
    name: 'strict routing - drop the "custom SMTP unusable" guard',
    file: 'server/utils/email.js',
    old: '  if (resolved.error) {',
    new: '  if (false && resolved.error) {',
    tests: [
      { file: 'server/__tests__/email-platform-fallback.test.js', name: 'a school whose SMTP password cannot be decrypted does NOT use the platform sender' },
      { file: 'server/__tests__/email-platform-fallback.test.js', name: 'a school whose server SMTP_ENCRYPTION_KEY is missing does NOT use the platform sender' },
    ],
  },
  {
    id: 'M2',
    name: 'strict routing - restore the original "retry via platform" block',
    file: 'server/utils/email.js',
    old: '  if (resolved.isCustom) {\n    _recordSmtpOutcome(schoolId, result ? { ok: true } : { ok: false, error: customError }).catch(() => {});\n  }\n\n  return result;',
    new: '  if (resolved.isCustom) {\n    _recordSmtpOutcome(schoolId, result ? { ok: true } : { ok: false, error: customError }).catch(() => {});\n  }\n\n  /* If custom SMTP failed, retry once with platform SMTP */\n  if (!result && resolved.isCustom && SMTP_READY) {\n    const platformFrom = schoolName ? \`"\${schoolName} via Msingi" <\${SMTP_USER}>\` : PLATFORM_FROM;\n    return _send(to, subject, html, {\n      from:    platformFrom,\n      replyTo: schoolEmail || PLATFORM_EMAIL,\n      schoolId,\n    });\n  }\n\n  return result;',
    tests: [
      { file: 'server/__tests__/email-platform-fallback.test.js', name: 'a failed custom-SMTP send is NOT retried through the platform sender' },
      { file: 'server/__tests__/email-platform-fallback.test.js', name: 'a failed custom-SMTP send is recorded as via:custom (never as a platform send)' },
    ],
  },
  {
    id: 'M3',
    name: 'daily cap - drop the platform quota gate',
    file: 'server/utils/email.js',
    old: '  if (schoolId && !resolved.isCustom) {',
    new: '  if (false && schoolId && !resolved.isCustom) {',
    tests: [
      { file: 'server/__tests__/email-platform-fallback.test.js', name: 'the 9th platform email of the day for the same school is blocked' },
      { file: 'server/__tests__/email-platform-fallback.test.js', name: 'a blocked 9th email is recorded as via:platform-quota' },
    ],
  },
  {
    id: 'M4',
    name: 'demo suppression - revert to flag-only detection',
    file: 'server/utils/demo.js',
    old: 'function isDemoSchoolDoc(school) {\n  return !!(school && (school.isDemo || school.slug === DEMO_SLUG));\n}',
    new: 'function isDemoSchoolDoc(school) {\n  return !!(school && school.isDemo);\n}',
    tests: [
      { file: 'server/__tests__/demo-suppression.test.js', name: 'the shared demo template IS a demo (it is the school that sent 25 real emails)' },
      { file: 'server/__tests__/demo-suppression.test.js', name: 'the shared demo template is suppressed even when isDemo was never set' },
    ],
  },
  {
    id: 'M5',
    name: 'daily cap - drop the "one counter per school-day" fail-closed guard',
    file: 'server/utils/email.js',
    old: '    if (rowCount > 1) {',
    new: '    if (false && rowCount > 1) {',
    tests: [
      { file: 'server/__tests__/email-platform-fallback.test.js', name: 'a duplicated quota counter (a missing unique index) fails the cap closed instead of sending' },
    ],
  },
  {
    id: 'M6',
    name: 'strict routing - drop the "school settings could not be read" guard',
    file: 'server/utils/email.js',
    old: '  if (readError) {',
    new: '  if (false && readError) {',
    tests: [
      { file: 'server/__tests__/email-platform-fallback.test.js', name: 'a school whose settings cannot be READ does NOT use the platform sender' },
      { file: 'server/__tests__/email-resolve-transporter.test.js', name: 'school lookup fails (DB error) — the platform sender is NOT used, and it never throws' },
    ],
  },
  {
    id: 'M6b',
    name: 'strict routing - drop the "the school does not exist" guard',
    file: 'server/utils/email.js',
    old: '  if (!school) {',
    new: '  if (false && !school) {',
    tests: [
      { file: 'server/__tests__/email-resolve-transporter.test.js', name: 'a school that does not exist is a visible failure, not a platform send' },
    ],
  },
  {
    id: 'M7',
    name: 'daily cap - let a NEGATIVE limit silently become the default 8',
    file: 'server/utils/email.js',
    old: 'const PLATFORM_DAILY_LIMIT = Number.isFinite(_quotaLimitRaw)\n  ? (_quotaLimitRaw < 0 ? 0 : _quotaLimitRaw)\n  : 8;',
    new: 'const PLATFORM_DAILY_LIMIT = Number.isFinite(_quotaLimitRaw)\n  ? 8\n  : 8;',
    tests: [
      { file: 'server/__tests__/email-platform-limit-env.test.js', name: 'it must not silently become the default 8' },
    ],
  },
  {
    id: 'M8',
    name: 'failure reporting - drop the sender from the email_failures dedupe key',
    file: 'server/utils/email.js',
    old: '        via:     via || \'unknown\',',
    new: '        via:     \'unknown\',',
    tests: [
      { file: 'server/__tests__/email-platform-fallback.test.js', name: 'two failures with the same text but different senders are two different rows' },
    ],
  },
  {
    id: 'M9',
    name: 'demo sandbox - let an UNKNOWN demo status send anyway',
    file: 'server/utils/email.js',
    old: '    if (verdict !== DEMO_SANDBOX.ALLOW) {',
    new: '    if (false) {',
    tests: [
      { file: 'server/__tests__/email-platform-fallback.test.js', name: 'a school whose demo status cannot be verified does NOT send (the sandbox fails closed)' },
    ],
  },
  {
    id: 'M10',
    name: 'routing - drop the "platform sender is not configured" guard',
    file: 'server/utils/email.js',
    old: '    if (!SMTP_READY) {\n      const error = new Error(PLATFORM_SMTP_UNCONFIGURED_MESSAGE);',
    new: '    if (false && !SMTP_READY) {\n      const error = new Error(PLATFORM_SMTP_UNCONFIGURED_MESSAGE);',
    tests: [
      { file: 'server/__tests__/email-routing-guards.test.js', name: 'no quota slot is taken' },
    ],
  },
  {
    id: 'M11',
    name: 'failure reporting - file an unreadable school as "custom SMTP broken"',
    file: 'server/utils/email.js',
    old: '    const via = resolved.unresolved ? \'custom-unresolved\' : \'custom\';',
    new: '    const via = \'custom\';',
    tests: [
      { file: 'server/__tests__/email-routing-guards.test.js', name: 'the failure is filed as custom-unresolved, not custom' },
    ],
  },
  {
    id: 'M12',
    name: 'failure reporting - drop the persisted trace of an unverifiable demo refusal',
    file: 'server/utils/email.js',
    old: '      if (verdict === DEMO_SANDBOX.UNKNOWN) {',
    new: '      if (false && verdict === DEMO_SANDBOX.UNKNOWN) {',
    tests: [
      { file: 'server/__tests__/email-routing-guards.test.js', name: 'the refusal is recorded as sandbox-unknown' },
    ],
  },
  {
    id: 'M13',
    name: 'failure reporting - report an unreadable quota counter as an exhausted quota',
    file: 'server/utils/email.js',
    old: '    if (!read.ok) {',
    new: '    if (false && !read.ok) {',
    tests: [
      { file: 'server/__tests__/email-routing-guards.test.js', name: 'the refusal says platform-quota-error' },
    ],
  },
  {
    id: 'M14',
    name: 'failure reporting - show a live allowance while every send is refused',
    file: 'server/utils/email.js',
    old: '    if (rows > 1) {',
    new: '    if (false && rows > 1) {',
    tests: [
      { file: 'server/__tests__/email-routing-guards.test.js', name: 'duplicate counters report NO allowance, not a live number' },
    ],
  },
  {
    id: 'M15',
    name: 'failure reporting - count a refused send as a delivered one',
    file: 'server/utils/email-queue.js',
    old: '      else if (r.value === false) failed++;',
    new: '      else if (false && r.value === false) failed++;',
    tests: [
      { file: 'server/__tests__/email-queue-refused-sends.test.js', name: 'a thunk that resolves with FALSE is counted as a failure' },
    ],
  },
  {
    id: 'M16',
    name: 'diagnostics - attribute every 5.4.6 to Zoho, whoever sent it',
    file: 'server/utils/email.js',
    old: '    test: (raw) => /UnblockMe|unusual sending activity/i.test(raw)\n              || (/zoho/i.test(raw) && /5\\.4\\.6/i.test(raw)),',
    new: '    test: (raw) => /5\\.4\\.6|UnblockMe|unusual sending activity/i.test(raw),',
    tests: [
      { file: 'server/__tests__/email-platform-error-classify.test.js', name: 'a 5.4.6 from a provider we CANNOT identify is NOT attributed to Zoho' },
    ],
  },
  {
    id: 'M17',
    name: 'diagnostics - answer a throwing canary with a 500',
    file: 'server/routes/platform.js',
    old: '      return res.json({\n        success: false,\n        mode: \'alert\',\n        recipients: [],',
    new: '      return res.status(500).json({\n        success: false,\n        mode: \'alert\',\n        recipients: [],',
    tests: [
      { file: 'server/__tests__/routes/platform-test-email-alert-canary.test.js', name: 'a throwing canary answers with the NORMAL envelope, never a 500' },
    ],
  },
  {
    id: 'M18',
    name: 'diagnostics - drop the onFailure hop from sendServerErrorAlert',
    file: 'server/utils/email.js',
    old: '    onFailure: opts.onFailure,',
    new: '    onFailure: undefined,',
    tests: [
      { file: 'server/__tests__/email-alert-failure-forwarding.test.js', name: 'HOP 1: email.sendServerErrorAlert forwards opts.onFailure to the transport failure' },
    ],
  },
  {
    id: 'M19',
    name: 'diagnostics - hardcode the unconfigured wording instead of deriving it',
    file: 'server/utils/email.js',
    old: '  PLATFORM_SMTP_UNCONFIGURED_MESSAGE.replace(/[.*+?^\${}()|[\\]\\\\]/g, \'\\\\$&\')',
    new: '  \'Platform SMTP \\\\(SMTP_USER/SMTP_PASS\\\\) is not configured\'',
    tests: [
      { file: 'server/__tests__/email-platform-error-classify.test.js', name: 'the unconfigured message is recognised however the producer words it' },
    ],
  },
  {
    id: 'M20',
    name: 'demo lifecycle - stamp emailSentAt for a send that was never attempted',
    file: 'server/utils/weekly-snapshot-cron.js',
    old: '      if (emailAttempted.has(d.id) && !emailNotDelivered.has(d.id)) set[\'notified.emailSentAt\'] = nowIso;',
    new: '      set[\'notified.emailSentAt\'] = nowIso;',
    tests: [
      { file: 'server/__tests__/billing-cron-demo.test.js', name: 'a school whose EMAIL channel is switched off gets NO emailSentAt stamp — no send was attempted at all' },
      { file: 'server/__tests__/billing-cron-demo.test.js', name: 'a school on a daily_digest frequency gets NO emailSentAt stamp — the mail was queued, not sent' },
    ],
  },
  {
    id: 'M21',
    name: 'demo lifecycle - let a DEMO tenant consume the referee\'s first-invoice discount',
    file: 'server/services/referralService.js',
    old: '  if (demo.isDemoSchoolDoc(school)) return null;',
    new: '  if (false && demo.isDemoSchoolDoc(school)) return null;',
    tests: [
      { file: 'server/__tests__/demo-clone-and-referral.test.js', name: 'a demo CLONE gets NO first-invoice discount — its snapshot is not a paid invoice' },
      { file: 'server/__tests__/demo-clone-and-referral.test.js', name: 'the shared TEMPLATE gets NO first-invoice discount either (slug, not flag)' },
    ],
  },
  {
    id: 'M22',
    name: 'demo lifecycle - let the shared demo template be attributed to a referral partner',
    file: 'server/services/referralService.js',
    old: '  if (demo.isSharedDemoTemplate(school)) {\n    return {\n      ok: false,\n      code: \'DEMO_TEMPLATE\',',
    new: '  if (false && demo.isSharedDemoTemplate(school)) {\n    return {\n      ok: false,\n      code: \'DEMO_TEMPLATE\',',
    tests: [
      { file: 'server/__tests__/demo-clone-and-referral.test.js', name: 'the shared TEMPLATE cannot be attributed to a partner at all' },
    ],
  },
  {
    id: 'M23',
    name: 'demo lifecycle - record nothing when a support reply is refused for an unverifiable demo status',
    file: 'server/routes/platform.js',
    old: '          email._logEmailFailure({\n            schoolId: updated.schoolId,\n            subject: `Re: ${updated.subject || \'support request\'}`,\n            to: updated.requesterEmail,\n            via: \'sandbox-unknown\',\n            error: new Error(\n              `The demo status of this school could not be verified, so the support reply was recorded but NOT emailed.`\n              + \' Nothing was delivered.\'\n            ),\n          }).catch(() => {});',
    new: '          void 0;   /* MUTATION: the refusal is no longer recorded anywhere */',
    tests: [
      { file: 'server/__tests__/routes/platform-support-reply-sandbox.test.js', name: 'an unverifiable demo status: the reply is recorded, the requester is NOT emailed, AND the refusal is recorded as sandbox-unknown' },
    ],
  },
  {
    id: 'M24',
    name: 'demo lifecycle - claim a support reply was emailed when the demo sandbox suppressed it',
    file: 'server/routes/platform.js',
    old: '          emailSent = false;\n          emailReason = \'demo-sandbox\';',
    new: '          emailSent = true;\n          emailReason = null;',
    tests: [
      { file: 'server/__tests__/routes/platform-support-reply-sandbox.test.js', name: 'a confirmed demo tenant: the reply is recorded, the requester is NOT emailed, and the response says so' },
    ],
  },
  {
    id: 'M25',
    name: 'diagnostics - classify by list order instead of the primary reply code',
    file: 'server/utils/email.js',
    old: '  const byPrimary = _PROVIDER_FAILURES.find((p) => p.test(raw) && matchesPrimary(p));',
    new: '  const byPrimary = _PROVIDER_FAILURES.find((p) => p.test(raw));',
    tests: [
      { file: 'server/__tests__/email-platform-error-classify.test.js', name: 'the PRIMARY reply code decides when several codes appear in one message' },
    ],
  },
  {
    id: 'M26',
    name: 'diagnostics - let a throwing onSuccess hook turn a delivered mail into a failure',
    file: 'server/utils/email.js',
    old: '    if (opts.onSuccess) {\n      try {\n        opts.onSuccess({ messageId: info?.messageId || null });\n      } catch (hookErr) {\n        console.error(\'[EMAIL] The onSuccess diagnostic callback threw (ignored):\', hookErr?.message || hookErr);\n      }\n    }',
    new: '    if (opts.onSuccess) opts.onSuccess({ messageId: info?.messageId || null });',
    tests: [
      { file: 'server/__tests__/email-alert-failure-forwarding.test.js', name: 'a THROWING onSuccess callback cannot turn a delivered mail into a reported failure' },
    ],
  },
  {
    id: 'M27',
    name: 'diagnostics - drop the error key from the normal canary answer',
    file: 'server/routes/platform.js',
    old: '      error: alert.error || null,',
    new: '      error: undefined,',
    tests: [
      { file: 'server/__tests__/routes/platform-test-email-alert-canary.test.js', name: 'the error key is present on EVERY canary answer, with one meaning' },
    ],
  },
];
/* ── runner ────────────────────────────────────────────────── */

/* The repo files are CRLF on Windows; the anchors above are written with
   LF. Normalise for matching, and restore the file's own ending on write. */
function readLf(abs) {
  const raw = fs.readFileSync(abs, 'utf8');
  return { raw, lf: raw.replace(/\r\n/g, '\n'), crlf: raw.includes('\r\n') };
}
function writeLf(abs, lf, crlf) {
  fs.writeFileSync(abs, crlf ? lf.replace(/\n/g, '\r\n') : lf, 'utf8');
}

/* Jest's -t argument is a REGEX. A test name containing ( ) [ ] etc.
   would otherwise match nothing, and "no test ran" looks exactly like
   "the test passed" — a silent false negative. Escape the pattern, and
   treat "nothing ran" as a failure of the proof, not as a pass. */
function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function runJest(testFile, testName) {
  const r = spawnSync(
    process.execPath,
    [JEST, '--runInBand', '--forceExit', '--silent', '--testPathPattern', testFile, '-t', escapeRe(testName)],
    { cwd: ROOT, encoding: 'utf8', timeout: 300000, env: { ...process.env, FORCE_COLOR: '0' } },
  );
  const out = `${r.stdout || ''}\n${r.stderr || ''}`;
  const summary = (out.match(/Tests:.*$/m) || [''])[0].trim();
  const failedMatch = summary.match(/(\d+) failed/);
  const passedMatch = summary.match(/(\d+) passed/);
  const skippedMatch = summary.match(/(\d+) skipped/);
  const failedCount = failedMatch ? Number(failedMatch[1]) : 0;
  const passedCount = passedMatch ? Number(passedMatch[1]) : 0;
  const skippedCount = skippedMatch ? Number(skippedMatch[1]) : 0;
  /* Ran exactly the one named test? If everything was skipped, the filter
     matched nothing and the mutation was never actually exercised. */
  const ranNothing = passedCount + failedCount === 0;
  const ranTheOne  = passedCount + failedCount === 1;
  return {
    exit: r.status,
    failed: failedCount >= 1 && !ranNothing,
    ranNothing,
    ranTheOne,
    failedCount,
    passedCount,
    skippedCount,
    summary,
  };
}

/* Run a whole test file, with no -t filter. This is the BASELINE:
   the file must be green BEFORE any mutation is applied. A proof whose
   baseline is red proves nothing - a named test that fails with AND
   without the guard is indistinguishable from a test that HOLDS the
   guard, and the harness would report it as load-bearing. */
function runJestFile(testFile) {
  const r = spawnSync(
    process.execPath,
    [JEST, '--runInBand', '--forceExit', '--silent', '--testPathPattern', testFile],
    { cwd: ROOT, encoding: 'utf8', timeout: 300000, env: { ...process.env, FORCE_COLOR: '0' } },
  );
  const out = `${r.stdout || ''}\n${r.stderr || ''}`;
  const summary = (out.match(/Tests:.*$/m) || [''])[0].trim();
  return { exit: r.status, summary };
}
const _baselineByFile = new Map();
function baselineFor(testFile) {
  if (!_baselineByFile.has(testFile)) {
    _baselineByFile.set(testFile, runJestFile(testFile));
  }
  return _baselineByFile.get(testFile);
}

/* Pre-flight: every named test must EXIST in the file it is
   claimed to live in. The -t filter is a regex, so an em dash written as
   a hyphen matches NOTHING and Jest answers "N skipped" - which looks
   exactly like a test that passed under the mutation. The harness
   already refuses to call that a pass; this check says WHY. */
function normalizeDashes(s) {
  return s.replace(/[‐-―−]/g, '-');
}
function namedTestExists(testFile, testName) {
  const abs = path.join(ROOT, testFile);
  if (!fs.existsSync(abs)) return false;
  const body = normalizeDashes(fs.readFileSync(abs, 'utf8'));
  return body.includes(normalizeDashes(testName));
}

const results = [];
let failedMutation = null;

for (const m of MUTATIONS) {
  for (const t of m.tests) {
    if (!namedTestExists(t.file, t.name)) {
      results.push({
        id: m.id, name: m.name, file: m.file,
        status: 'TEST-NOT-FOUND',
        detail: `the named test does not exist in ${t.file}: ${t.name}`,
      });
      failedMutation = failedMutation || m.id;
    }
  }
}
if (failedMutation) {
  const report = {
    generatedAt: new Date().toISOString(),
    verdict: 'FAIL',
    failedMutation,
    results,
    treeDiffStat: '',
  };
  fs.mkdirSync(path.join(ROOT, 'test-results'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'test-results', 'load-bearing-proof.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
  process.exit(1);
}

for (const m of MUTATIONS) {
  const abs = path.join(ROOT, m.file);
  const { raw, lf, crlf } = readLf(abs);
  if (!lf.includes(m.old)) {
    results.push({ id: m.id, name: m.name, status: 'MUTATION-NOT-APPLIED', detail: 'anchor text not found — the guard moved' });
    failedMutation = failedMutation || m.id;
    continue;
  }
  /* The BASELINE must be green. A named test that is already red
     before the mutation is not holding the guard - it is broken - and
     reporting it as load-bearing would turn a red test into a green
     proof. */
  const baselineProblems = [];
  for (const t of m.tests) {
    const b = baselineFor(t.file);
    if (b.exit !== 0) baselineProblems.push(`${t.file}: ${b.summary}`);
  }
  if (baselineProblems.length) {
    results.push({
      id: m.id, name: m.name, file: m.file,
      status: 'BASELINE-RED',
      detail: 'the test file is already failing BEFORE the mutation, so this proof would be meaningless: ' + baselineProblems.join(' | '),
    });
    failedMutation = failedMutation || m.id;
    continue;
  }

  writeLf(abs, lf.replace(m.old, m.new), crlf);

  const observed = [];
  try {
    for (const t of m.tests) {
      const r = runJest(t.file, t.name);
      observed.push({ ...t, ...r });
      /* The named test must have RUN and must have FAILED. A filter that
         matched nothing is a broken proof, and a test that passed under
         the mutation is a test that does not hold the guard. */
      if (r.ranNothing || !r.ranTheOne || !r.failed) failedMutation = failedMutation || m.id;
    }
  } finally {
    fs.writeFileSync(abs, raw, 'utf8');
  }

  const restored = fs.readFileSync(abs, 'utf8') === raw;
  results.push({
    id: m.id,
    name: m.name,
    file: m.file,
    status: observed.every((o) => o.failed && o.ranTheOne && !o.ranNothing) && restored
      ? 'LOAD-BEARING' : 'NOT-LOAD-BEARING',
    restored,
    observed: observed.map((o) => ({ test: o.name, file: o.file, summary: o.summary, exit: o.exit })),
  });
}

/* Prove the restore really is byte-identical to the pre-proof tree. */
const git = spawnSync('git', ['-C', ROOT, 'diff', '--stat'], { encoding: 'utf8' });

const report = {
  generatedAt: new Date().toISOString(),
  verdict: failedMutation ? 'FAIL' : 'PASS',
  failedMutation,
  results,
  treeDiffStat: git.stdout,
};
fs.mkdirSync(path.join(ROOT, 'test-results'), { recursive: true });
fs.writeFileSync(path.join(ROOT, 'test-results', 'load-bearing-proof.json'), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
process.exit(failedMutation ? 1 : 0);