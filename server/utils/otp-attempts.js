/* ============================================================
   Per-account wrong-code counter for /verify-otp (audit finding 14).

   A wrong MFA code used to increment nothing and clear nothing: the
   2FA door's only bound was otpLimiter (10/5min PER IP), which the
   keying topology could bypass. The sibling otpChallengeService caps
   at 5 attempts per challenge — this gives the login OTP the same
   budget, keyed by user + the stored hash so a freshly issued code
   starts a fresh count, and self-expiring with the challenge.

   Single-instance in-memory state (same class of state as the
   rate-limiters); a process restart simply grants a fresh budget.
   ============================================================ */
'use strict';

const MAX_ATTEMPTS = 5;
const _attempts = new Map(); // key -> { count, expiresAt }

/**
 * Record one wrong code for a challenge key.
 * @returns {{ count: number, exhausted: boolean, max: number }}
 */
function registerFail(key, expiresAt) {
  const now = Date.now();
  for (const [k, v] of _attempts) if (v.expiresAt <= now) _attempts.delete(k); // lazy prune
  const rec   = _attempts.get(key);
  const count = rec ? rec.count + 1 : 1;
  _attempts.set(key, { count, expiresAt: new Date(expiresAt).getTime() });
  return { count, exhausted: count >= MAX_ATTEMPTS, max: MAX_ATTEMPTS };
}

/** Forget the counter (success, exhaustion, or expiry). */
function clear(key) { _attempts.delete(key); }

module.exports = { registerFail, clear, MAX_ATTEMPTS };
