/**
 * Security Engine
 * Live platform-wide security counters for GET /api/ops/security/stats:
 * lockouts, failed logins, sessions, audit severity split, open incidents
 * and the top targeted accounts/schools.
 *
 * Platform-wide by design: this runs only behind platformSession +
 * diagnostics.view and aggregates ACROSS every school, so tenantModel()
 * (which force-injects one school's id) would return single-tenant
 * numbers, not platform ones. Direct _model() is correct here - this is
 * platform code in the services layer, the same posture as the release
 * engine, and the reason the tenant ratchet (ADR-0001 §6) scans routes/
 * only. Keep it that way: do not inline these aggregations back into a
 * route file.
 *
 * Aggregations are best-effort: a failing source degrades that block to
 * null and sets degraded:true instead of failing the whole readout - a
 * broken counter must never read as a healthy 0.
 */
'use strict';

const { _model } = require('../../../utils/model');

async function stats() {
  const now      = new Date();
  const since24h = new Date(now.getTime() - 24 * 3600 * 1000);
  const since7d  = new Date(now.getTime() - 7 * 24 * 3600 * 1000);
  const iso24h   = since24h.toISOString();
  const iso7d    = since7d.toISOString();

  const LoginFailures  = _model('login_failures');
  const SecurityEvents = _model('security_events');
  const Sessions       = _model('sessions');
  const AuditLogs      = _model('audit_logs');
  const Incidents      = _model('platform_incidents');

  const safe = (p, fallback) => Promise.resolve(p).catch(() => fallback);
  const [
    lockedNow, trackedAccounts, failed24h, lockouts24h, failed7d,
    activeSessions, revoked24h, audit24h, auditCritical24h, auditWarn24h,
    openIncidents, topAccounts, topSchools,
  ] = await Promise.all([
    safe(LoginFailures.countDocuments({ lockedUntil: { $gt: now } }), null),
    safe(LoginFailures.countDocuments({}), null),
    safe(SecurityEvents.countDocuments({ type: 'LOGIN_FAILURE', timestamp: { $gte: iso24h } }), null),
    safe(SecurityEvents.countDocuments({ type: 'LOGIN_LOCKOUT', timestamp: { $gte: iso24h } }), null),
    safe(SecurityEvents.countDocuments({ type: 'LOGIN_FAILURE', timestamp: { $gte: iso7d } }), null),
    safe(Sessions.countDocuments({ status: 'active', absoluteExpiry: { $gt: now } }), null),
    safe(Sessions.countDocuments({ status: 'revoked', revokedAt: { $gte: since24h } }), null),
    safe(AuditLogs.countDocuments({ createdAt: { $gte: since24h } }), null),
    safe(AuditLogs.countDocuments({ severity: 'critical', createdAt: { $gte: since24h } }), null),
    safe(AuditLogs.countDocuments({ severity: 'warn', createdAt: { $gte: since24h } }), null),
    safe(Incidents.countDocuments({ status: 'open' }), null),
    safe(SecurityEvents.aggregate([
      { $match: { type: { $in: ['LOGIN_FAILURE', 'LOGIN_LOCKOUT'] }, timestamp: { $gte: iso24h } } },
      { $group: { _id: '$loginId', count: { $sum: 1 } } },
      { $sort: { count: -1 } },
      { $limit: 5 },
    ]), null),
    safe(SecurityEvents.aggregate([
      { $match: { type: { $in: ['LOGIN_FAILURE', 'LOGIN_LOCKOUT'] }, timestamp: { $gte: iso24h } } },
      { $group: { _id: '$schoolId', count: { $sum: 1 } } },
      { $sort: { count: -1 } },
      { $limit: 5 },
    ]), null),
  ]);

  /* Every counter participates: a single failing query must not read as a
     healthy green 0. */
  const degraded = [
    lockedNow, trackedAccounts, failed24h, lockouts24h, failed7d,
    activeSessions, revoked24h, audit24h, auditCritical24h, auditWarn24h,
    openIncidents, topAccounts, topSchools,
  ].some(v => v === null || v === undefined);

  return {
    generatedAt: now.toISOString(),
    window: { hours: 24 },
    degraded,
    lockouts: { lockedNow, trackedAccounts, failed24h, lockouts24h, failed7d },
    sessions: { active: activeSessions, revoked24h },
    audit: { events24h: audit24h, critical24h: auditCritical24h, warn24h: auditWarn24h },
    incidents: { open: openIncidents },
    topTargetedAccounts: (topAccounts || []).map(r => ({ loginId: r._id, count: r.count })),
    topTargetedSchools:  (topSchools  || []).map(r => ({ schoolId: r._id, count: r.count })),
  };
}

module.exports = { stats };
