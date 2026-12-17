/**
 * Backups Engine
 * Per-school latest nightly backup status for GET /api/ops/backups/latest,
 * from backup_logs (written by backup-cron every run, incl. failures).
 *
 * Platform-wide by design: runs only behind platformSession +
 * diagnostics.view and reports on every school at once, so direct
 * _model() here is the platform-code posture (see engines/security.js) -
 * keep these reads out of routes/ so the tenant ratchet (ADR-0001 §6)
 * keeps measuring tenant request paths only.
 *
 * Filename only in the payload - never a local storage path.
 */
'use strict';

const { _model } = require('../../../utils/model');
const { storageReady } = require('../../../utils/backupStorage');

async function latest() {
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
  return {
    generatedAt: new Date().toISOString(),
    storage: { cloud, bucket: cloud ? (process.env.BACKUP_S3_BUCKET || null) : null },
    summary: {
      schools: backups.length, ok: count('ok'), stale: count('stale'),
      failed: count('failed'), never: count('never'), shrunk: count('shrunk'),
      lastRunAt: all[0]?.createdAt || null,
    },
    backups,
  };
}

module.exports = { latest };
