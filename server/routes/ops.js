/* ============================================================
   Msingi — /api/ops
   Platform Operations API — superadmin only.

   Routes:
     GET  /health      — full ops report (health + integrity + compliance)
     GET  /security/stats - live platform-wide security counters
     GET  /backups/latest - per-school latest nightly backup status
     GET  /certs       — release certificate history (last 30)
     GET  /certs/:id   — single certificate by certId
     POST /certs       — persist a release certificate (called by CI)
   ============================================================ */
'use strict';

const express = require('express');
const { platformSession, requirePlatformCapability } = require('../middleware/auth');

/* Some older route tests replace middleware/auth with a platformSession-only
   stub; keep the router importable there, exactly like routes/platform.js.
   Production always has the real gate, and the POLICY table requires
   diagnostics.view for every read below. */
const capabilityGate = typeof requirePlatformCapability === 'function'
  ? requirePlatformCapability
  : ((_req, _res, next) => next());
const { _model } = require('../utils/model');
const { storageReady } = require('../utils/backupStorage');
const ops = require('../services/ops');

const router = express.Router();

/* Gated on platformSession (the real platform-admin token, issued by
   POST /api/platform/auth/login — see platform.js), NOT a school-session
   'superadmin' role check. `fullReport()` below runs unscoped, platform-
   wide health/integrity/compliance checks across every school's data —
   'superadmin' is a per-school RBAC role every school's own admin holds,
   not a platform credential. Gating this route on it meant every single
   school's admin could see every OTHER school's platform-wide health,
   integrity, and compliance data, a real cross-tenant leak found via a
   direct report, not a scan. Real login as any school never sets the
   platform_token cookie platformSession checks, so this route is simply
   unreachable from a normal school session now — reachable only via a
   genuine platform-admin login (platform.html), same as every route in
   platform.js. */

const pkg = require('../../package.json');

/* ════════════════════════════════════════════════════════════════
   GET /api/ops/health
   Full platform health snapshot: health + integrity + compliance.
   ════════════════════════════════════════════════════════════════ */
router.get('/health', platformSession, capabilityGate, async (req, res) => {
  try {
    const report = await ops.fullReport({ version: pkg.version });
    return res.json({ success: true, data: report });
  } catch (err) {
    console.error('[ops/health]', err);
    return res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: err.message } });
  }
});

/* ════════════════════════════════════════════════════════════════
   GET /api/ops/certs
   Release certificate history (last 30 releases, newest first).
   Shows trend: RBAC over time, integrity warnings over time, etc.
   ════════════════════════════════════════════════════════════════ */

/* GET /api/ops/security/stats - live platform-wide security counters
   (PR #59 follow-up). Sources: login_failures (lock state),
   security_events (failures/lockouts, 24h + 7d), sessions (active /
   revoked 24h), audit_logs (events + severity split), platform_incidents
   (open). Aggregations are best-effort: a failing source degrades that
   block to empty and sets degraded:true instead of failing the panel. */
router.get('/security/stats', platformSession, capabilityGate, async (req, res) => {
  try {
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

    /* Every counter participates (PR59 pre-merge review F1): a single
       failing query must not read as a healthy green 0. */
    const degraded = [
      lockedNow, trackedAccounts, failed24h, lockouts24h, failed7d,
      activeSessions, revoked24h, audit24h, auditCritical24h, auditWarn24h,
      openIncidents, topAccounts, topSchools,
    ].some(v => v === null || v === undefined);

    return res.json({
      success: true,
      data: {
        generatedAt: now.toISOString(),
        window: { hours: 24 },
        degraded,
        lockouts: { lockedNow, trackedAccounts, failed24h, lockouts24h, failed7d },
        sessions: { active: activeSessions, revoked24h },
        audit: { events24h: audit24h, critical24h: auditCritical24h, warn24h: auditWarn24h },
        incidents: { open: openIncidents },
        topTargetedAccounts: (topAccounts || []).map(r => ({ loginId: r._id, count: r.count })),
        topTargetedSchools:  (topSchools  || []).map(r => ({ schoolId: r._id, count: r.count })),
      },
    });
  } catch (err) {
    console.error('[ops/security/stats]', err);
    return res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: err.message } });
  }
});
/* GET /api/ops/backups/latest - per-school latest nightly backup status
   from backup_logs (written by backup-cron every run, incl. failures).
   Status per school: ok | stale (last success >36h ago) | failed (latest
   run failed) | shrunk | never. Filename only - never a local path. */
router.get('/backups/latest', platformSession, capabilityGate, async (req, res) => {
  try {
    const Logs    = _model('backup_logs');
    const Schools = _model('schools');
    const schoolList = Schools.find({}, { name: 1, slug: 1 }).lean()
      .then((rows) => ({ rows, ok: true }))
      .catch(() => ({ rows: [], ok: false }));
    const [all, okRows, schoolRes] = await Promise.all([
      Logs.find({ source: 'cron' }).sort({ createdAt: -1 }).limit(5000).lean(),
      Logs.find({ source: 'cron', failed: { $ne: true } }).sort({ createdAt: -1 }).limit(5000).lean(),
      schoolList,
    ]);
    const schools = schoolRes.rows;

    const latestBySchool = new Map();
    for (const l of all) if (!latestBySchool.has(l.schoolId)) latestBySchool.set(l.schoolId, l);
    const okBySchool = new Map();
    for (const l of okRows) if (!okBySchool.has(l.schoolId)) okBySchool.set(l.schoolId, l);

    const STALE_MS = 36 * 3600 * 1000;
    const now = Date.now();
    const seen = new Set();
    const backups = [];
    const pushRow = (schoolId, schoolName, slug) => {
      seen.add(schoolId);
      const last = latestBySchool.get(schoolId) || null;
      const good = okBySchool.get(schoolId) || null;
      const lastSuccessAt = good?.createdAt || null;
      const ageMs = lastSuccessAt ? now - new Date(lastSuccessAt).getTime() : null;
      let status = 'ok';
      if (!last) status = 'never';
      else if (last.failed) status = 'failed';
      else if (last.shrunk) status = 'shrunk';
      else if (ageMs !== null && ageMs > STALE_MS) status = 'stale';
      else if (ageMs === null) status = 'never';   // ran, but no success ever recorded
      backups.push({
        schoolId, schoolName: schoolName || schoolId, slug: slug || null,
        lastRunAt: last?.createdAt || null, lastSuccessAt, status,
        totalRecords: good?.totalRecords ?? null, bytes: good?.bytes ?? null,
        filename: good?.filename || last?.filename || null,
        encrypted: !!good?.encrypted, cloudStorage: !!good?.cloudStorage,
        verified: !!good?.verified, shrunk: !!last?.shrunk,
        error: last?.failed ? (last.error || null) : null,
      });
    };
    for (const s of schools) pushRow(s.id ?? String(s._id), s.name, s.slug);
    /* backup_logs outlives a deleted school (it is not a TENANT_COLS wipe).
       When the school list loaded, those leftover rows are history: listing
       them as nameless schools inflated "N of M current" and hid real gaps.
       If the list itself failed, keep them - a degraded list beats an empty
       drawer. */
    if (!schoolRes.ok) {
      for (const schoolId of latestBySchool.keys()) if (!seen.has(schoolId)) pushRow(schoolId, null, null);
    }
    backups.sort((a, b) => new Date(b.lastRunAt || 0) - new Date(a.lastRunAt || 0));

    const count = (st) => backups.filter(b => b.status === st).length;
    const cloud = storageReady();
    return res.json({
      success: true,
      data: {
        generatedAt: new Date().toISOString(),
        storage: { cloud, bucket: cloud ? (process.env.BACKUP_S3_BUCKET || null) : null },
        summary: {
          schools: backups.length, ok: count('ok'), stale: count('stale'),
          failed: count('failed'), never: count('never'), shrunk: count('shrunk'),
          lastRunAt: all[0]?.createdAt || null,
        },
        backups,
      },
    });
  } catch (err) {
    console.error('[ops/backups/latest]', err);
    return res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: err.message } });
  }
});
router.get('/certs', platformSession, capabilityGate, async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit) || 30, 100);
    const certs = await ops.release.history({ limit });
    return res.json({ success: true, data: certs });
  } catch (err) {
    console.error('[ops/certs GET]', err);
    return res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: err.message } });
  }
});

/* ════════════════════════════════════════════════════════════════
   GET /api/ops/certs/:certId
   Single certificate detail.
   ════════════════════════════════════════════════════════════════ */
router.get('/certs/:certId', platformSession, capabilityGate, async (req, res) => {
  try {
    const cert = await ops.release.get({ certId: req.params.certId });
    if (!cert) return res.status(404).json({ success: false, error: { code: 'NOT_FOUND' } });

    const isAuthentic = ops.release.verify(cert);
    return res.json({ success: true, data: { ...cert, isAuthentic } });
  } catch (err) {
    console.error('[ops/certs/:certId]', err);
    return res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: err.message } });
  }
});

/* ════════════════════════════════════════════════════════════════
   POST /api/ops/certs
   Persist a release certificate (called by CI scripts or manually).
   Body: the full certificate JSON including the seal field.
   ════════════════════════════════════════════════════════════════ */
router.post('/certs', platformSession, async (req, res) => {
  try {
    const cert = req.body;
    if (!cert?.certId || !cert?.seal) {
      return res.status(400).json({ success: false, error: { code: 'BAD_REQUEST', message: 'certId and seal required' } });
    }
    const saved = await ops.release.persist(cert);
    return res.status(201).json({ success: true, data: saved });
  } catch (err) {
    console.error('[ops/certs POST]', err);
    return res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: err.message } });
  }
});

module.exports = router;
