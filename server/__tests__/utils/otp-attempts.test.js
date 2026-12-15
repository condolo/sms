/* otp-attempts — the /verify-otp per-account wrong-code counter
   (security audit 2026-12, finding 14). */
'use strict';

const { registerFail, clear, MAX_ATTEMPTS } = require('../../utils/otp-attempts');

const EXP = new Date(Date.now() + 10 * 60 * 1000);

test('counts wrong codes and reports exhaustion at the cap', () => {
  for (let i = 1; i < MAX_ATTEMPTS; i++) {
    const r = registerFail('k1', EXP);
    expect(r.count).toBe(i);
    expect(r.exhausted).toBe(false);
  }
  const last = registerFail('k1', EXP);
  expect(last.count).toBe(MAX_ATTEMPTS);
  expect(last.exhausted).toBe(true);
});

test('clear() gives a fresh budget (success, exhaustion, expiry)', () => {
  registerFail('k2', EXP);
  clear('k2');
  expect(registerFail('k2', EXP).count).toBe(1);
});

test('keys are independent', () => {
  registerFail('a', EXP);
  registerFail('a', EXP);
  expect(registerFail('b', EXP).count).toBe(1);
});

test('an expired entry is pruned, not carried over', () => {
  const past = new Date(Date.now() - 1000);
  registerFail('k3', past);              // stale entry
  const fresh = registerFail('k3', EXP); // live challenge, same key
  expect(fresh.count).toBe(1);           // stale count pruned, not incremented
});
