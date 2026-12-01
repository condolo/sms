/* ============================================================
   Smart-alert cron — daily threshold checks for parents.

   Uses the shared pure rules and the existing notification dispatch
   (in-app message + push, per school settings). One alert per
   (school, kind, student, month): a repeated daily failure does not
   buzz the same parent every morning.

   Overdue invoices are intentionally NOT handled here: invoice-overdue-cron
   already owns that event with a school-configurable cadence. Sending again
   would double-notify families.

   Every external read/send is injectable so the decision path can be
   tested without Mongo, Firebase, or a scheduler.
   ============================================================ */
'use strict';

const cron = require('node-cron');
const { _model } = require('./model');
const { tenantModel } = require('./tenant-model');
const { dispatchNotification } = require('./notify-dispatch');
const { evaluateAttendance, dedupeDecision } = require('../services/smart-alert-rules');
const { alertDedupeKey, buildInsightLines } = require('../services/student-insights');

const SMART_CRON = process.env.SMART_ALERT_CRON || '0 5 * * *'; // 08:00 Nairobi, like the digest

/* The claim below is only multi-process safe with this index: without it,
   two concurrent upserts can both insert the same key. */
async function ensureStateIndex() {
  try {
    await _model('smart_alert_state').collection.createIndex({ key: 1 }, { unique: true });
  } catch (err) {
    console.error('[smart-alert-cron] could not create the dedupe index:', err.message);
  }
}

function defaultDeps() {
  const Schools = _model('schools');
  const State = _model('smart_alert_state');
  return {
    schools: async () => Schools.find({}).select('id name').lean(),
    attendance: (schoolId, since) => tenantModel('attendance', { schoolId })
      .find({ schoolId, date: { $gte: since }, subjectId: null }).select('studentId status').lean(),
    parents: (schoolId, studentId) => _model('users')
      .find({ schoolId, $or: [{ guardianOf: studentId }, { studentIds: studentId }] })
      .select('id name email').lean()
      .then((rows) => rows.map((r) => ({ userId: r.id, name: r.name, email: r.email }))),
    state: async (key) => State.findOne({ key }).lean(),
    /* Atomic claim. The filter only matches a row still on another period,
       so two concurrent runs cannot both succeed. With the unique index, the
       losing upsert raises E11000, which means "someone else claimed it". */
    claim: async (key, periodKey) => {
      try {
        const res = await State.updateOne(
          { key, periodKey: { $ne: periodKey } },
          { $set: { key, periodKey, updatedAt: new Date().toISOString() } },
          { upsert: true },
        );
        return res.upsertedCount === 1 || res.modifiedCount === 1;
      } catch (err) {
        if (err && err.code === 11000) return false;
        throw err;
      }
    },
    send: (input) => dispatchNotification(input),
  };
}

/** Evaluate one school. Returns the alerts that were newly claimed. */
async function scanSchool({ school, deps, now, periodKey }) {
  const since = new Date(now.getTime() - 30 * 86400000).toISOString().slice(0, 10);
  const sent = [];

  async function fire(kind, studentId, subject, body, recipients) {
    if (!school.id || !studentId || !kind || !periodKey || !recipients.length) return;
    const key = alertDedupeKey({ schoolId: school.id, kind, studentId, periodKey });
    if (!dedupeDecision({ state: await deps.state(key), periodKey })) return;
    if (!await deps.claim(key, periodKey)) return;
    await deps.send({
      ctx: { schoolId: school.id }, schoolId: school.id, eventKey: kind,
      actorUserId: 'system', recipients,
      inAppSubject: subject, inAppBody: body,
    });
    sent.push(kind);
  }

  const attendanceRows = await deps.attendance(school.id, since);

  const byStudent = new Map();
  for (const row of attendanceRows) {
    if (!row?.studentId) continue;
    if (!byStudent.has(row.studentId)) byStudent.set(row.studentId, []);
    byStudent.get(row.studentId).push(row);
  }
  for (const [studentId, records] of byStudent) {
    const value = evaluateAttendance({ records, periodKey });
    if (!value.atRisk) continue;
    await fire(
      'attendance_risk', studentId,
      `Attendance needs attention — ${school.name}`,
      `${buildInsightLines({ attendance: value })[0]} Window: last 30 days.`,
      await deps.parents(school.id, studentId),
    );
  }

  return sent;
}

async function runSmartAlerts({ now = new Date(), deps: injected } = {}) {
  const deps = { ...defaultDeps(), ...(injected || {}) };
  const periodKey = now.toISOString().slice(0, 7);
  const schools = await deps.schools();
  const summary = [];
  for (const school of schools) {
    try {
      summary.push({ schoolId: school.id, sent: await scanSchool({ school, deps, now, periodKey }) });
    } catch (err) {
      console.error(`[smart-alert-cron] school ${school.id}:`, err.message);
    }
  }
  return summary;
}

function startSmartAlertCron() {
  if (!cron.validate(SMART_CRON)) {
    console.error(`[smart-alert-cron] Invalid cron expression: ${SMART_CRON}`);
    return;
  }
  ensureStateIndex();
  cron.schedule(SMART_CRON, () => runSmartAlerts(), { timezone: 'UTC' });
  console.log(`[smart-alert-cron] Scheduled — ${SMART_CRON} UTC · override via SMART_ALERT_CRON`);
}

module.exports = { runSmartAlerts, startSmartAlertCron, scanSchool, ensureStateIndex };
