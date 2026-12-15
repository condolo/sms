/* ============================================================
   Server-error incidents and platform alerts.

   Every HTTP 5xx response is folded into one incident per
   method+route+message fingerprint:

     - first occurrence       -> one immediate email
     - repeats                -> counted, no email
     - digest every 15 min    -> one update email with the new count
     - quiet for 30 min       -> one resolved email
     - recurrence after that  -> the incident reopens and alerts again
     - hard cap               -> at most 20 emails/hour per process

   Incidents live in MongoDB (platform_incidents), so multiple Render
   instances converge on ONE incident and only the instance that claims
   it sends the first email. Digest/resolve claims are atomic too.

   Privacy: route, ids, role, message and stack only. Request bodies are
   never stored, and email addresses / bearer tokens found inside an
   error message are redacted.
   ============================================================ */
'use strict';

const crypto = require('crypto');
const { _model } = require('./model');
const email = require('./email');
const buildInfo = require('./build-info');
const { clientIp } = require('./client-ip');

const ENABLED = process.env.ERROR_ALERTS_ENABLED !== '0';
/* Make an env flag that silently disables every 5xx alert visible at boot
   rather than being discovered by the absence of emails weeks later. */
if (!ENABLED) {
  console.warn('[error-alerts] ERROR_ALERTS_ENABLED=0 — NO 5xx alert emails will be sent by this process.');
}
const DIGEST_MS = Number(process.env.ERROR_ALERT_DIGEST_MS || 15 * 60 * 1000);
const RESOLVE_MS = Number(process.env.ERROR_ALERT_RESOLVE_MS || 30 * 60 * 1000);
const MAX_PER_HOUR = Number(process.env.ERROR_ALERT_MAX_PER_HOUR || 20);
const RECIPIENT_TTL_MS = 5 * 60 * 1000;
/* A resolved-but-empty recipient list is only cached briefly: a 5-minute
   negative cache meant an operator activating their invite still got no
   alert for the rest of the window. */
const NEGATIVE_RECIPIENT_TTL_MS = 30 * 1000;
const SWEEP_INTERVAL_MS = 5 * 60 * 1000;

const _sentAt = [];
let _recipientsCache = null;
let _sweepTimer = null;

function _normalizePath(req) {
  const raw = String(req.originalUrl || req.url || req.path || '')
    .split('?')[0]
    .replace(/\/[0-9a-f]{24}(?=\/|$)/gi, '/:id')
    .replace(/\/[0-9a-f]{8}-[0-9a-f-]{27,}(?=\/|$)/gi, '/:id');
  return raw.slice(0, 180) || '/';
}

function _redact(value) {
  return String(value ?? '')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[email]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '[jwt]');
}

function _messageOf(body, error) {
  const errObj = body?.error;
  const candidate = error?.message
    || errObj?.message
    || errObj?.code
    || (typeof errObj === 'string' ? errObj : null)
    || body?.message
    || 'Internal server error';
  return _redact(candidate).slice(0, 500);
}

function _validEmail(value) {
  const addr = String(value || '').trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(addr) ? addr : null;
}

/* Logs name recipients without printing full operator addresses: the first
   two characters are enough to tell two similarly-named inboxes apart, and
   the domain still shows WHICH account was resolved. */
function _maskEmail(email) {
  const addr = _validEmail(email) || String(email || '');
  const at = addr.lastIndexOf('@');
  if (at <= 0) return '***';
  const local  = addr.slice(0, at);
  const domain = addr.slice(at);
  return `${local.slice(0, 2)}***${domain}`;
}

/* Why the recipient list came back empty, in the operator's own vocabulary:
   the override, when one is set, is the only explanation; otherwise the
   placement address or the operator invite. */
function _recipientHint() {
  if (process.env.PLATFORM_ERROR_ALERT_EMAILS) {
    return 'PLATFORM_ERROR_ALERT_EMAILS contains no valid address';
  }
  return 'set PLATFORM_EMAIL or activate a platform operator';
}

function _maskList(list) {
  return (list || []).map(_maskEmail).join(', ');
}

function _fingerprint(req, status, message) {
  const raw = String(req.method || 'GET') + ' ' + _normalizePath(req) + ' ' + status + ' ' + message;
  return crypto.createHash('sha1').update(raw).digest('hex');
}

function _incidents() {
  return _model('platform_incidents');
}

/** Explicitly configured alert addresses — the same chain the operator lookup
 *  used to fall back to ONLY when it threw. Now also used when it succeeds but
 *  returns ZERO rows, because an empty operator table (nobody ever activated an
 *  invite) used to leave `_send` with an empty recipient list and no log line. */
function _fallbackRecipients() {
  return [
    process.env.PLATFORM_ERROR_ALERT_FALLBACK_EMAILS,
    process.env.PLATFORM_EMAIL,
    process.env.SUPPORT_EMAIL,
    process.env.SMTP_USER,
  ].flatMap(value => String(value || '').split(','))
    .map(_validEmail)
    .filter(Boolean);
}

async function recipients() {
  const override = process.env.PLATFORM_ERROR_ALERT_EMAILS;
  if (override) {
    return [...new Set(String(override).split(',').map(_validEmail).filter(Boolean))];
  }
  if (_recipientsCache && Date.now() < _recipientsCache.expiresAt) return _recipientsCache.emails;
  try {
    const rows = await _model('platform_operators')
      .find({ isActive: true, status: { $ne: 'suspended' }, email: { $exists: true, $ne: null } })
      .select('email')
      .lean();
    const operators = [...new Set((rows || []).map(row => _validEmail(row.email)).filter(Boolean))];
    const fallback = [...new Set(_fallbackRecipients())];
    // PLATFORM_EMAIL is documented (Diagnostics) as "email to receive admin
    // alerts", and it is the one address the test-email probe proves is
    // deliverable. It is a GUARANTEED recipient alongside the named operators,
    // not a failure-only fallback: an unmonitored or spam-filtered operator
    // inbox must not be able to swallow an incident on its own. Deduped, so a
    // shared alias that happens to be one of the operators is never mailed twice.
    const emails = [...new Set([...operators, ...fallback])];
    // Never cache a resolved-but-empty list for the full TTL: an operator
    // activating their invite minutes later would otherwise still get nothing.
    const ttl = emails.length ? RECIPIENT_TTL_MS : NEGATIVE_RECIPIENT_TTL_MS;
    _recipientsCache = { emails, expiresAt: Date.now() + ttl };
    return emails;
  } catch (err) {
    console.error('[error-alerts] recipient lookup failed:', err.message);
    // A database outage is exactly when alerts matter most. Fall back to
    // explicitly configured platform addresses instead of staying silent.
    // Same TTL rule as the success branch: an empty fallback list is cached
    // only briefly, so an operator activating their invite is not left
    // without alerts for a full window while the DB is unavailable.
    const fallback = [...new Set(_fallbackRecipients())];
    const ttl = fallback.length ? RECIPIENT_TTL_MS : NEGATIVE_RECIPIENT_TTL_MS;
    _recipientsCache = { emails: fallback, expiresAt: Date.now() + ttl };
    return _recipientsCache.emails;
  }
}

function _capExceeded(now) {
  while (_sentAt.length && now - _sentAt[0] > 60 * 60 * 1000) _sentAt.shift();
  return _sentAt.length >= MAX_PER_HOUR;
}

/** How much of the hourly send budget is left, after pruning the same window
 *  _capExceeded does. Reported by the canary so the Diagnostics panel can say
 *  "the hourly alert budget would now be exhausted" instead of leaving the
 *  operator to infer it. */
function _capRemaining(now) {
  while (_sentAt.length && now - _sentAt[0] > 60 * 60 * 1000) _sentAt.shift();
  return Math.max(0, MAX_PER_HOUR - _sentAt.length);
}

function _releaseSendSlot(now) {
  const index = _sentAt.indexOf(now);
  if (index >= 0) _sentAt.splice(index, 1);
}

function _sampleOf(req, status, message, error) {
  return {
    method: String(req.method || 'GET'),
    route: _normalizePath(req),
    statusCode: status,
    message,
    correlationId: req.correlationId || null,
    schoolId: req.jwtUser?.schoolId || req.school?.id || null,
    userId: req.jwtUser?.userId || null,
    role: req.jwtUser?.role || null,
    ip: clientIp(req),
    userAgent: String(req.headers?.['user-agent'] || '').slice(0, 180),
    stack: error?.stack ? String(error.stack).slice(0, 2000) : null,
  };
}

/** A resolved incident that fails again starts a fresh alert cycle. */
async function _reopen(req, fingerprint, status, message, error) {
  const nowIso = new Date().toISOString();
  const sample = _sampleOf(req, status, message, error);
  await _incidents().updateOne({ fingerprint }, {
    $set: {
      ...sample,
      fingerprint,
      firstSeenAt: nowIso,
      lastSeenAt: nowIso,
      status: 'open',
      resolvedAt: null,
      notifiedCount: 0,
      lastEmailAt: null,
      lastDigestAt: null,
      count: 1,
    },
  });
}

/** `toOverride` lets a caller send to a list it has already resolved and
 *  reported (the canary), so the email goes to exactly the addresses the
 *  response names. Every existing caller omits it and resolves internally. */
async function _send(kind, incident, toOverride = null, opts = {}) {
  const to = toOverride && toOverride.length ? toOverride : await recipients();
  if (!to.length) {
    // This used to be a silent `return false`: no email, no log line. Name the
    // missing configuration so a silent alert gap is diagnosable from logs.
    console.error(
      `[error-alerts] no recipients resolved for a "${kind}" alert on ${incident.method} ${incident.route} `
      + `(count=${incident.count}, fingerprint=${incident.fingerprint}) — ${_recipientHint()}.`
    );
    return false;
  }
  const payload = {
    kind,
    to: to.join(', '),
    method: incident.method,
    route: incident.route,
    status: incident.statusCode || 500,
    message: incident.message,
    count: incident.count,
    firstSeenAt: incident.firstSeenAt,
    lastSeenAt: incident.lastSeenAt,
    correlationId: incident.correlationId,
    schoolId: incident.schoolId,
    userId: incident.userId,
    role: incident.role,
    ip: incident.ip,
    userAgent: incident.userAgent,
    commit: buildInfo.commit,
    occurredAt: incident.lastSeenAt || new Date().toISOString(),
    stack: incident.stack || null,
  };
  try {
    const sent = await email.sendServerErrorAlert(payload, { onFailure: opts.onFailure });
    if (!sent) {
      // sendServerErrorAlert returns false (rather than throwing) when the mail
      // transport is unconfigured or the SMTP send itself failed — log it here
      // too, with the incident it was for, instead of leaving the only trace in
      // utils/email.js's generic line. Recipients are masked: an undelivered
      // alert is a delivery problem, not a reason to publish the operator list.
      console.error(`[error-alerts] "${kind}" alert to ${_maskList(to)} was NOT delivered for ${incident.method} ${incident.route} (count=${incident.count}).`);
    }
    return sent;
  } catch (err) {
    console.error(`[error-alerts] "${kind}" alert threw for ${incident.method} ${incident.route}: ${err.message}`);
    /* Guarded: this runs inside a catch block, so a callback that throws
       would escape as a rejection and replace the real diagnosis with
       the callback's own error - the operator would be told the wrong
       cause. A broken diagnostic hook must never corrupt it. */
    if (typeof opts.onFailure === 'function') {
      try { opts.onFailure(err); }
      catch (hookErr) { console.error('[error-alerts] the onFailure callback threw (ignored):', hookErr?.message || hookErr); }
    }
    return false;
  }
}

async function _firstAlert(incident) {
  const now = Date.now();
  if (_capExceeded(now)) return false;
  const nowIso = new Date(now).toISOString();
  const claimed = await _incidents().findOneAndUpdate(
    { fingerprint: incident.fingerprint, lastEmailAt: null },
    { $set: { lastEmailAt: nowIso, lastDigestAt: nowIso, notifiedCount: incident.count } },
    { new: true },
  ).lean();
  if (!claimed) return false;
  _sentAt.push(now);
  const sent = await _send('first', claimed);
  if (!sent) {
    _releaseSendSlot(now);
    // Delivery failed: release the claim so the next occurrence retries.
    await _incidents().updateOne(
      { fingerprint: incident.fingerprint, lastEmailAt: nowIso },
      { $set: { lastEmailAt: null, lastDigestAt: null } },
    ).catch(() => {});
  }
  return sent;
}

async function _digest(incident) {
  const now = Date.now();
  if (_capExceeded(now)) return false;
  const nowIso = new Date(now).toISOString();
  const cutoff = new Date(now - DIGEST_MS).toISOString();
  const claimed = await _incidents().findOneAndUpdate(
    {
      fingerprint: incident.fingerprint,
      status: 'open',
      count: { $gt: incident.notifiedCount || 0 },
      $or: [{ lastDigestAt: null }, { lastDigestAt: { $lt: cutoff } }],
    },
    { $set: { lastDigestAt: nowIso, lastEmailAt: nowIso, notifiedCount: incident.count } },
    { new: true },
  ).lean();
  if (!claimed) return false;
  _sentAt.push(now);
  const sent = await _send('digest', claimed);
  if (!sent) {
    _releaseSendSlot(now);
    await _incidents().updateOne(
      { fingerprint: incident.fingerprint, lastDigestAt: nowIso },
      { $set: { lastDigestAt: null } },
    ).catch(() => {});
  }
  return sent;
}

/**
 * Fold one 5xx response into its incident and send the appropriate email.
 * Fire-and-forget: never await on the request path.
 */
async function notify(req, { status = 500, error = null, body = null } = {}) {
  if (!ENABLED || status < 500 || !req) return false;
  if (String(req.method || 'GET') === 'OPTIONS') return false;

  const message = _messageOf(body, error);
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const fingerprint = _fingerprint(req, status, message);
  const sample = _sampleOf(req, status, message, error);
  const { stack, ...sampleFields } = sample;

  // One atomic write per occurrence. On insert, Mongo stores the first
  // sample (including the stack) and opens the incident; on repeat it bumps
  // the counter. The returned pre-image tells us whether this incident was
  // already resolved and whether its first email went out.
  const increment = {
    $setOnInsert: {
      fingerprint,
      firstSeenAt: nowIso,
      status: 'open',
      notifiedCount: 0,
      lastEmailAt: null,
      lastDigestAt: null,
      stack,
    },
    $set: { ...sampleFields, lastSeenAt: nowIso },
    $inc: { count: 1 },
  };

  try {
    let previous = null;
    try {
      const result = await _incidents().findOneAndUpdate({ fingerprint }, increment, {
        upsert: true,
        new: false,
        includeResultMetadata: true,
      });
      previous = result?.value || null;
    } catch (err) {
      if (err?.code !== 11000) throw err;
      // Concurrent first occurrence: the other instance won the insert.
      const retry = await _incidents().findOneAndUpdate({ fingerprint }, increment, {
        new: false,
        includeResultMetadata: true,
      });
      previous = retry?.value || null;
    }

    if (!previous) {
      return _firstAlert({
        ...sample, fingerprint, count: 1, firstSeenAt: nowIso,
        lastEmailAt: null, lastDigestAt: null, notifiedCount: 0,
      });
    }

    if (previous.status === 'resolved') {
      await _reopen(req, fingerprint, status, message, error);
      return _firstAlert({
        ...sample, fingerprint, count: 1, firstSeenAt: nowIso,
        lastEmailAt: null, lastDigestAt: null, notifiedCount: 0,
      });
    }

    const current = {
      ...previous,
      ...sample,
      count: (previous.count || 0) + 1,
      firstSeenAt: previous.firstSeenAt,
      lastEmailAt: previous.lastEmailAt,
      lastDigestAt: previous.lastDigestAt,
      notifiedCount: previous.notifiedCount,
    };
    if (!current.lastEmailAt) return _firstAlert(current);
    // Cheap local skip: the digest cannot be due inside the window. The
    // atomic claim in _digest still protects concurrent instances.
    if (current.lastDigestAt && now - Date.parse(current.lastDigestAt) < DIGEST_MS) return false;
    return _digest(current);
  } catch (err) {
    console.error('[error-alerts] incident handling failed:', err.message);
    return false;
  }
}

/** Production canary: send one alert-format email through the REAL recipient
 *  resolution and the REAL template/SMTP path, and report the recipients used.
 *  Deliberately writes nothing to `platform_incidents` — a canary must never
 *  create a fake incident that would suppress a genuine first alert, nor one
 *  the resolver would later email about. Also outside the storm cap, so a
 *  probe is never refused because real errors already used the hourly budget.
 *  What it proves is therefore DELIVERY only: recipient resolution plus the
 *  template and SMTP path. It says nothing about incident accounting or the
 *  hourly cap — both are untested by design, and the caller's message must say
 *  so rather than letting a green probe read as "5xx alerting works".
 *
 *  A short cooldown keeps the endpoint from being used as an email relay:
 *  one probe per TEST_ALERT_COOLDOWN_MS. The timestamp is claimed BEFORE the
 *  send, so a failed delivery still has to wait out the cooldown instead of
 *  enabling a tight retry loop.
 *
 *  `enabled` reports whether the ALERT PATH itself is switched on
 *  (ERROR_ALERTS_ENABLED), which is independent of whether this canary can
 *  still send: a deployment with alerts disabled would still deliver this
 *  probe while every real 5xx stayed silent. */
const TEST_ALERT_COOLDOWN_MS = Number(process.env.ERROR_ALERT_TEST_COOLDOWN_MS || 60_000);
let _lastTestAlertAt = 0;

async function sendTestAlert() {
  const now = Date.now();
  if (now - _lastTestAlertAt < TEST_ALERT_COOLDOWN_MS) {
    return {
      sent: false,
      recipients: [],
      enabled: ENABLED,
      throttled: true,
      retryAfterMs: TEST_ALERT_COOLDOWN_MS - (now - _lastTestAlertAt),
      capRemaining: _capRemaining(now),
      /* The SAME shape on every exit. The key used to be present on some
         branches and absent on others, so a consumer that read
         `error` after a throttle saw `undefined` where a success saw
         `null` - the same value meant two different things. */
      error: null,
    };
  }

  let to = [];
  try {
    to = await recipients();
    if (!to.length) {
      console.error(`[error-alerts] sendTestAlert: no recipients resolved — ${_recipientHint()}.`);
      return { sent: false, recipients: [], enabled: ENABLED, capRemaining: _capRemaining(now), error: null };
    }
    // Claimed before the send: a failed probe must not be retryable at once.
    _lastTestAlertAt = now;
    const nowIso = new Date(now).toISOString();
    const incident = {
      fingerprint: 'synthetic-alert-test',
      method: 'GET',
      route: '/api/platform/test-email',
      statusCode: 500,
      message: 'Synthetic alert delivery test',
      count: 1,
      firstSeenAt: nowIso,
      lastSeenAt: nowIso,
      correlationId: null,
      schoolId: null,
      userId: null,
      role: null,
      ip: null,
      userAgent: null,
      stack: null,
    };
    /* The transport error is captured so the Diagnostics canary can name
       the cause ("the provider blocked this mailbox") instead of reporting
       the same generic "no email" for every possible failure. */
    let sendError = null;
    const sent = await _send('test', incident, to, { onFailure: (err) => { sendError = err; } });
    return {
      sent: !!sent,
      recipients: to,
      enabled: ENABLED,
      capRemaining: _capRemaining(Date.now()),
      error: sendError ? String(sendError.message || sendError) : null,
    };
  } catch (err) {
    console.error(`[error-alerts] sendTestAlert failed: ${err.message}`);
    return {
      sent: false, recipients: to || [], enabled: ENABLED,
      capRemaining: _capRemaining(Date.now()),
      error: String(err?.message || err),
    };
  }
}

/** Resolve incidents quiet for RESOLVE_MS and email one closure notice. */
async function sweepResolved() {
  if (!ENABLED) return 0;
  const cutoff = new Date(Date.now() - RESOLVE_MS).toISOString();
  let resolved = 0;
  try {
    const docs = await _incidents()
      .find({ status: 'open', lastSeenAt: { $lt: cutoff } })
      .limit(50)
      .lean();
    for (const doc of docs) {
      const now = Date.now();
      if (_capExceeded(now)) break;
      const nowIso = new Date(now).toISOString();
      const claimed = await _incidents().findOneAndUpdate(
        { fingerprint: doc.fingerprint, status: 'open', lastSeenAt: { $lt: cutoff } },
        { $set: { status: 'resolved', resolvedAt: nowIso } },
        { new: true },
      ).lean();
      if (!claimed) continue;
      resolved += 1;
      // Only close the loop for incidents the team was actually told about;
      // an incident created while alerts were unavailable closes silently.
      if (!claimed.lastEmailAt) continue;
      _sentAt.push(now);
      const sent = await _send('resolved', claimed);
      if (!sent) {
        _releaseSendSlot(now);
        // Status already changed; reopen so the next sweep can retry the notice.
        await _incidents().updateOne(
          { fingerprint: doc.fingerprint, status: 'resolved', resolvedAt: nowIso },
          { $set: { status: 'open', resolvedAt: null } },
        ).catch(() => {});
      }
    }
  } catch (err) {
    console.error('[error-alerts] resolve sweep failed:', err.message);
  }
  return resolved;
}

/** Start the periodic quiet-period resolver. Unref'd for tests/CLI. */
function startSweeper() {
  if (!ENABLED || _sweepTimer) return _sweepTimer;
  _sweepTimer = setInterval(() => { sweepResolved().catch(() => {}); }, SWEEP_INTERVAL_MS);
  if (typeof _sweepTimer.unref === 'function') _sweepTimer.unref();
  return _sweepTimer;
}

function stopSweeper() {
  if (_sweepTimer) clearInterval(_sweepTimer);
  _sweepTimer = null;
}

/** Express middleware: captures every response with status >= 500. */
function middleware() {
  return (req, res, next) => {
    const originalJson = res.json.bind(res);
    res.json = (payload) => {
      if (res.statusCode >= 500) res.locals.serverErrorPayload = payload;
      return originalJson(payload);
    };
    res.on('finish', () => {
      if (res.statusCode < 500 || res.locals.errorAlerted) return;
      res.locals.errorAlerted = true;
      notify(req, { status: res.statusCode, body: res.locals.serverErrorPayload }).catch(() => {});
    });
    next();
  };
}

function _resetForTests() {
  _sentAt.length = 0;
  _recipientsCache = null;
  _lastTestAlertAt = 0;
  stopSweeper();
}

module.exports = {
  middleware,
  notify,
  recipients,
  sendTestAlert,
  sweepResolved,
  startSweeper,
  stopSweeper,
  _resetForTests,
  /* Test-only access, same pattern as routes/auth.js's
     router._buildTokenPayload export: the alert FAILURE CHAIN
     (transport error -> onFailure -> sendTestAlert -> the Diagnostics
     canary) is a contract between four modules, and it can only be
     pinned hop by hop if each hop is reachable from a test. */
  _send,
  _messageOf,
  _normalizePath,
  _fingerprint,
};
