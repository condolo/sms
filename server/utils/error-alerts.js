/* ============================================================
   Server-error email alerts.

   Every HTTP 5xx response triggers one alert email to the active
   platform operators. The alert service is deliberately:
     - non-blocking: it never delays or changes the response;
     - deduplicated: the same method+route+message within 10 minutes
       sends one email, not one per request;
     - capped: at most 20 emails/hour, so an outage cannot turn into
       an email storm or an SMTP quota incident;
     - PII-minimal: route, ids and role only — never bodies, emails,
       names or tokens.

   Recipients come from platform_operators (active, not suspended),
   cached for 5 minutes. PLATFORM_ERROR_ALERT_EMAILS overrides the
   list for testing or a dedicated on-call address.
   ============================================================ */
'use strict';

const { _model } = require('./model');
const email = require('./email');
const buildInfo = require('./build-info');

const ENABLED = process.env.ERROR_ALERTS_ENABLED !== '0';
const DEDUPE_MS = Number(process.env.ERROR_ALERT_DEDUPE_MS || 10 * 60 * 1000);
const MAX_PER_HOUR = Number(process.env.ERROR_ALERT_MAX_PER_HOUR || 20);
const RECIPIENT_TTL_MS = 5 * 60 * 1000;

const _seen = new Map();       // fingerprint -> { last, count }
const _sentAt = [];            // timestamps of actual sends
let _recipientsCache = null;
let _suppressed = 0;

function _escape(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function _normalizePath(req) {
  const raw = String(req.originalUrl || req.url || req.path || '')
    .split('?')[0]
    .replace(/\/[0-9a-f]{24}(?=\/|$)/gi, '/:id')
    .replace(/\/[0-9a-f]{8}-[0-9a-f-]{27,}(?=\/|$)/gi, '/:id');
  return raw.slice(0, 180) || '/';
}

function _messageOf(body, error) {
  return String(
    error?.message
    || body?.error?.message
    || body?.error
    || body?.message
    || 'Internal server error'
  ).slice(0, 500);
}

function _validEmail(value) {
  const email_ = String(value || '').trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email_) ? email_ : null;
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
    const emails = [...new Set((rows || []).map(row => _validEmail(row.email)).filter(Boolean))];
    _recipientsCache = { emails, expiresAt: Date.now() + RECIPIENT_TTL_MS };
    return emails;
  } catch (err) {
    console.error('[error-alerts] recipient lookup failed:', err.message);
    _recipientsCache = { emails: [], expiresAt: Date.now() + RECIPIENT_TTL_MS };
    return [];
  }
}

/**
 * Record one 5xx response and email the platform team when it is a new
 * incident. Fire-and-forget: callers must not await this on the request path.
 */
async function notify(req, { status = 500, error = null, body = null, source = 'response' } = {}) {
  if (!ENABLED || status < 500 || !req) return false;

  const now = Date.now();
  while (_sentAt.length && now - _sentAt[0] > 60 * 60 * 1000) _sentAt.shift();
  while (_seen.size > 500) _seen.delete(_seen.keys().next().value);

  const method = String(req.method || 'GET');
  if (method === 'OPTIONS') return false;
  const route = _normalizePath(req);
  const message = _messageOf(body, error);
  const fingerprint = `${method} ${route} ${status} ${message.slice(0, 160)}`;

  const prior = _seen.get(fingerprint);
  if (prior && now - prior.last < DEDUPE_MS) {
    prior.last = now;
    prior.count += 1;
    return false;
  }
  if (_sentAt.length >= MAX_PER_HOUR) {
    _suppressed += 1;
    return false;
  }

  const occurrences = (prior?.count || 0) + 1;
  _seen.set(fingerprint, { last: now, count: 0 });
  _sentAt.push(now);

  const to = await recipients();
  if (!to.length) return false;

  const payload = {
    to: to.join(', '),
    method,
    route,
    status,
    source,
    message,
    occurrences,
    correlationId: req.correlationId || null,
    schoolId: req.jwtUser?.schoolId || req.school?.id || null,
    userId: req.jwtUser?.userId || null,
    role: req.jwtUser?.role || null,
    ip: req.headers?.['cf-connecting-ip'] || req.ip || null,
    userAgent: String(req.headers?.['user-agent'] || '').slice(0, 180),
    commit: buildInfo.commit,
    occurredAt: new Date(now).toISOString(),
    stack: error?.stack ? String(error.stack).slice(0, 4000) : null,
  };

  try {
    const sent = await email.sendServerErrorAlert(payload);
    if (!sent) console.warn('[error-alerts] alert email was not delivered');
    return sent;
  } catch (err) {
    console.error('[error-alerts] send failed:', err.message);
    return false;
  }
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
  _seen.clear();
  _sentAt.length = 0;
  _recipientsCache = null;
  _suppressed = 0;
}

module.exports = {
  middleware,
  notify,
  recipients,
  _resetForTests,
  _messageOf,
  _normalizePath,
};
