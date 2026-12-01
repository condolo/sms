/* ============================================================
   Student insights — interpretation primitives for alerts/cards.

   Counting rules (owned here, not by callers):
   - denominator: present, late, absent, authorised_absence
   - excluded from denominator: holiday, excluded, partial
   - any other status or count key => "unknown", never a higher rate
   - threshold: unrounded ratio < 80
   ============================================================ */
'use strict';

const ATTENDANCE_AT_RISK = 80;
// Exported for Mongo pipelines too — frozen so no caller can mutate the
// shared rule after the Set below has been built from it.
const COUNTING_STATUSES = Object.freeze(['present', 'late', 'absent', 'authorised_absence']);
const COUNTING = new Set(COUNTING_STATUSES);
const NON_COUNTING = new Set(['holiday', 'excluded', 'partial']);
const FIELD_TO_STATUS = {
  present: 'present', late: 'late', absent: 'absent',
  authorisedAbsence: 'authorised_absence', authorised_absence: 'authorised_absence',
};
const UNKNOWN = { present: 0, denominator: 0, rate: null, atRisk: false };

function _count(value) {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  }
  if (typeof value === 'string' && /^(0|[1-9]\d*)$/.test(value)) {
    const n = Number(value);
    return Number.isSafeInteger(n) ? n : null;
  }
  return null;
}

/* Counts are whole statuses; money is not. Invoice balances are rounded to
   2dp by the finance routes, so reusing _count for an amount silently dropped
   the total. */
function _amount(value) {
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    return Number.isFinite(n) && n >= 0 ? n : null;
  }
  return null;
}

function attendanceRate(input = {}) {
  const value = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  let present = 0;
  let denominator = 0;

  if (Array.isArray(value.records)) {
    for (const row of value.records) {
      const status = String(row?.status ?? '').trim().toLowerCase();
      if (NON_COUNTING.has(status)) continue;
      if (!COUNTING.has(status)) return { ...UNKNOWN };
      if (status === 'present') present += 1;
      denominator += 1;
    }
    if (!denominator) return { ...UNKNOWN };
  } else {
    const keys = Object.keys(value).filter((k) => value[k] !== undefined && value[k] !== null && value[k] !== '');
    if (!keys.length) return { ...UNKNOWN };
    const seen = new Set();
    for (const key of keys) {
      // holiday/excluded/partial are recorded but not counted; the records
      // branch already skips them, so the flat shape must too.
      if (NON_COUNTING.has(key)) continue;
      const status = FIELD_TO_STATUS[key];
      if (!status) return { ...UNKNOWN };
      // authorisedAbsence and authorised_absence are the same status: counting
      // both would put more statuses in the denominator than were recorded.
      if (seen.has(status)) return { ...UNKNOWN };
      seen.add(status);
      const count = _count(value[key]);
      if (count === null) return { ...UNKNOWN };
      if (status === 'present') present += count;
      denominator += count;
    }
    if (!denominator) return { ...UNKNOWN };
  }

  const raw = (present / denominator) * 100;
  return {
    present,
    denominator,
    rate: Math.round(raw * 10) / 10,
    atRisk: raw < ATTENDANCE_AT_RISK,
  };
}

function alertDedupeKey(parts) {
  if (!parts || typeof parts !== 'object' || Array.isArray(parts)) {
    throw new TypeError('alertDedupeKey expects { schoolId, kind, studentId, periodKey }');
  }
  const values = ['schoolId', 'kind', 'studentId', 'periodKey'].map((key) => {
    const v = parts[key];
    if (typeof v === 'string' || typeof v === 'number') return v;
    if (v === null || v === undefined) return null;
    throw new TypeError(`alertDedupeKey: ${key} must be a string, number, or null`);
  });
  return JSON.stringify(values);
}

function buildInsightLines(input = {}) {
  const value = input && typeof input === 'object' ? input : {};
  const lines = [];
  const attendance = value.attendance && typeof value.attendance === 'object' ? value.attendance : null;
  const rate = Number(attendance?.rate);
  const present = Number(attendance?.present);
  const denominator = Number(attendance?.denominator);

  if (Number.isFinite(rate) && Number.isFinite(present) && Number.isFinite(denominator) && denominator > 0) {
    const breach = attendance.atRisk && rate < ATTENDANCE_AT_RISK
      ? `, below ${ATTENDANCE_AT_RISK}%`
      : attendance.atRisk ? ', just below the threshold on unrounded figures' : '';
    lines.push(`Attendance is ${rate}% — ${present} of ${denominator} recorded statuses present${breach}.`);
  } else {
    lines.push('Attendance has not been recorded.');
  }

  const count = _count(value.overdue?.count);
  if (count > 0) {
    const amount = _amount(value.overdue?.amount);
    const money = amount === null ? '' : ` totalling ${amount}`;
    const period = typeof value.overdue?.period === 'string' ? ` in ${value.overdue.period}` : '';
    lines.push(`${count} overdue invoice${count === 1 ? '' : 's'}${money}${period}.`);
  }

  const averageRaw = value.marks?.average;
  const deltaRaw = value.marks?.delta;
  const average = Number(averageRaw);
  const delta = Number(deltaRaw);
  if (deltaRaw !== null && deltaRaw !== undefined && deltaRaw !== '' && Number.isFinite(delta) && delta !== 0) {
    lines.push(`Average changed by ${Math.round(Math.abs(delta) * 100) / 100} points.`);
  } else if (averageRaw !== null && averageRaw !== undefined && averageRaw !== '' && Number.isFinite(average)) {
    lines.push(`Average is ${average}; no comparable figure supplied.`);
  }

  return lines;
}

module.exports = {
  COUNTING_STATUSES, ATTENDANCE_AT_RISK, attendanceRate, alertDedupeKey, buildInsightLines };
