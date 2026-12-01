/* ============================================================
   Smart-alert thresholds — pure decisions for the daily scan.

   Kept separate from database access so the same rule can be tested
   without a Mongo instance and reused by the cron and any manual
   "why did this alert fire?" diagnostic.
   ============================================================ */
'use strict';

const { attendanceRate } = require('./student-insights');

function evaluateAttendance({ records = [], periodKey } = {}) {
  // The shared helper owns the status mapping; callers must not invent one.
  const value = attendanceRate({ records });
  return { ...value, periodKey };
}

function dedupeDecision({ state, periodKey } = {}) {
  return !state || state.periodKey !== periodKey;
}

module.exports = { evaluateAttendance, dedupeDecision };
