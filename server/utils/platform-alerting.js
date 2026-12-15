/* ============================================================
   Platform-team alerting for the security and backup surfaces.

   Live Analytics can show a lockout or a refused backup, but a dashboard
   only tells someone who opens it. These alerts put the same events in the
   operator inbox.

   Recipients come from utils/error-alerts.recipients(): the same chain as
   every 5xx alert - PLATFORM_ERROR_ALERT_EMAILS override, else active
   platform_operators plus PLATFORM_EMAIL / SUPPORT_EMAIL / SMTP_USER. One
   resolver, so a new operator or a changed alias is picked up everywhere.

   Volume: lockout alerts start at the 10-failure tier, are sent at most
   once per account per 30 minutes, and at most 10 per hour per process.
   A password-spray against one account cannot become an inbox flood, and
   the school's own admins still receive sendSecurityAlert directly.
   Backup alerts are one digest per nightly run.

   Every path that cannot deliver LOGS why. A silent skip is the failure
   mode this module exists to remove.
   ============================================================ */
'use strict';

const email = require('./email');
const errorAlerts = require('./error-alerts');

/* A typo here used to fail in the worst way: Number('30 minutes') is NaN,
   `now - at > NaN` is always false, so the FIRST alert for an account
   suppressed every later one for the life of the process and _perAccount
   could never be reaped. A rejected value must fall back to the default and
   say so - exactly the rule email.js:_parseDailyLimit follows. */
function _number(raw, fallback, name) {
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 1) {
    console.error(`[platform-alerting] ${name}="${raw}" is not a usable number - using ${fallback}.`);
    return fallback;
  }
  return Math.floor(n);
}
const ACCOUNT_WINDOW_MS = _number(process.env.SECURITY_ALERT_ACCOUNT_WINDOW_MS, 30 * 60 * 1000, 'SECURITY_ALERT_ACCOUNT_WINDOW_MS');
const MAX_PER_HOUR = _number(process.env.SECURITY_ALERT_MAX_PER_HOUR, 10, 'SECURITY_ALERT_MAX_PER_HOUR');
/* Tier 1 (5 failures, 1 minute) is ordinary mistyping and stays out of the
   platform inbox; the school's admins are the right audience for it. */
const MIN_TIER_FAILURES = 10;

const _sentAt = [];
const _perAccount = new Map();
let _disabledLogged = false;

/* Render logs are read by more people than the inbox. Keep the domain so a
   spray is still recognisable, drop the identifying local part. */
function _maskLogin(v) {
  const s = String(v ?? '');
  const at = s.lastIndexOf('@');
  if (at > 0) return `${s.slice(0, 1)}***${s.slice(at)}`;
  if (s.length <= 3) return `${s.charAt(0)}***`;
  return `${s.slice(0, 2)}***${s.slice(-1)}`;
}

/* error-alerts' own boot line promises ERROR_ALERTS_ENABLED=0 means "NO
   alert emails will be sent by this process". Security and backup alerts are
   alert emails, so a staging box that muted 5xx mail must not start mailing
   lockouts the next day. */
function _alertsDisabled() {
  return process.env.ERROR_ALERTS_ENABLED === '0';
}

function _prune(now) {
  while (_sentAt.length && now - _sentAt[0] > 60 * 60 * 1000) _sentAt.shift();
  for (const [key, at] of _perAccount) {
    if (now - at > ACCOUNT_WINDOW_MS) _perAccount.delete(key);
  }
}

async function _recipients() {
  try {
    return await errorAlerts.recipients();
  } catch (err) {
    console.error('[platform-alerting] recipient lookup failed:', err.message);
    return [];
  }
}

/* Resolve, send, and say so when nothing could be sent. Returns true only
   when the message actually left the building. */
async function _deliver(label, send) {
  if (_alertsDisabled()) {
    if (!_disabledLogged) {
      _disabledLogged = true;
      console.warn('[platform-alerting] ERROR_ALERTS_ENABLED=0 - security and backup alert emails are disabled by this process.');
    }
    return false;
  }
  const recipients = await _recipients();
  if (!recipients.length) {
    console.error(
      `[platform-alerting] ${label}: no platform alert recipient configured ` +
      '(set PLATFORM_ERROR_ALERT_EMAILS or PLATFORM_EMAIL) - nothing was emailed.'
    );
    return false;
  }
  try {
    const result = await send(recipients);
    return result !== false;
  } catch (err) {
    console.error(`[platform-alerting] ${label}: send failed:`, err.message);
    return false;
  }
}

async function notifyPlatformSecurity({ schoolId, schoolName, loginId, count, tier, lockLabel = null, ip = null }) {
  if (!tier || Number(tier.threshold) < MIN_TIER_FAILURES) return false;
  const now = Date.now();
  _prune(now);
  const key = `${schoolId}|${loginId}`;
  if (_perAccount.has(key)) return false;
  if (_sentAt.length >= MAX_PER_HOUR) {
    console.warn(`[platform-alerting] hourly cap (${MAX_PER_HOUR}) reached - lockout alert for ${_maskLogin(loginId)} not emailed.`);
    return false;
  }

  _perAccount.set(key, now);
  _sentAt.push(now);
  const delivered = await _deliver(`lockout alert for ${_maskLogin(loginId)}`, (to) => email.sendPlatformSecurityAlert({
    to,
    schoolId,
    schoolName: schoolName || schoolId,
    loginId,
    count,
    lockLabel: lockLabel || tier.label || null,
    ip,
  }));

  /* A failed send must not use up the window: the next threshold crossing
     for the same account is the only retry this event gets. */
  if (!delivered) {
    _perAccount.delete(key);
    const index = _sentAt.lastIndexOf(now);
    if (index >= 0) _sentAt.splice(index, 1);
  }
  return delivered;
}

async function notifyPlatformBackup(run = {}) {
  return _deliver(`backup ${run.kind || 'failed'} alert`, (to) => email.sendPlatformBackupAlert({ to, ...run }));
}

function _resetForTests() {
  _sentAt.length = 0;
  _perAccount.clear();
  _disabledLogged = false;
}

module.exports = { notifyPlatformSecurity, notifyPlatformBackup, _resetForTests };
