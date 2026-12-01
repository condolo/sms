/* Reconciled with cross-model adversarial review: canonical present/total
   convention, unrounded threshold, injective dedupe key, explicit periods. */
'use strict';

const {
  attendanceRate,
  alertDedupeKey,
  buildInsightLines,
} = require('../services/student-insights');

describe('attendanceRate', () => {
  it('uses present over all recorded statuses, with late in the denominator', () => {
    expect(attendanceRate({ present: 25, late: 2, absent: 13, authorisedAbsence: 5 })).toEqual({
      present: 25,
      denominator: 45,
      rate: 55.6,
      atRisk: true,
    });
  });

  it('does not flag exactly 80 percent', () => {
    const result = attendanceRate({ present: 32, late: 0, absent: 8 });
    expect(result.rate).toBe(80);
    expect(result.atRisk).toBe(false);
  });

  it('flags 79.95 percent even though it displays as 80.0', () => {
    const result = attendanceRate({ present: 1599, absent: 401 });
    expect(result.rate).toBe(80);
    expect(result.atRisk).toBe(true);
  });

  it('returns null rate and no alert when there are no records', () => {
    expect(attendanceRate({})).toEqual({ present: 0, denominator: 0, rate: null, atRisk: false });
  });

  it('tolerates null and coerces numeric strings without concatenating', () => {
    expect(() => attendanceRate(null)).not.toThrow();
    expect(attendanceRate({ present: '25', absent: '25' }).rate).toBe(50);
  });

  it('ignores non-counting flat fields instead of treating them as unknown', () => {
    expect(attendanceRate({ present: 8, holiday: 2, excluded: 1, partial: 3 })).toEqual({
      present: 8, denominator: 8, rate: 100, atRisk: false,
    });
  });

  it('rejects two aliases for the same status instead of double-counting', () => {
    expect(attendanceRate({
      present: 5, absent: 1, authorisedAbsence: 1, authorised_absence: 1,
    }).rate).toBe(null);
  });

  it('accepts raw status records so callers cannot choose their own denominator', () => {
    const records = [
      { status: 'present' }, { status: 'late' }, { status: 'absent' }, { status: 'holiday' },
    ];
    expect(attendanceRate({ records })).toEqual({
      present: 1, denominator: 3, rate: 33.3, atRisk: true,
    });
  });
});

describe('alertDedupeKey', () => {
  it('keeps colon, null and numeric inputs distinct', () => {
    const a = alertDedupeKey({ schoolId: 'a:b', kind: 'c', studentId: '1', periodKey: '2026-11' });
    const b = alertDedupeKey({ schoolId: 'a', kind: 'b:c', studentId: '1', periodKey: '2026-11' });
    expect(a).not.toBe(b);
    expect(alertDedupeKey({ schoolId: null, kind: 'x', studentId: '1', periodKey: 'p' }))
      .not.toBe(alertDedupeKey({ schoolId: 1, kind: 'x', studentId: '1', periodKey: 'p' }));
  });
});

describe('buildInsightLines', () => {
  it('states the denominator and threshold without inventing a term', () => {
    const lines = buildInsightLines({
      attendance: attendanceRate({ present: 25, absent: 13 }),
      term: null,
      overdue: { count: 0, amount: 0 },
      marks: { average: null, delta: null },
    });
    expect(lines.join(' ')).toMatch(/25 of 38/);
    expect(lines.join(' ')).toMatch(/below 80%/);
    expect(lines.join(' ')).not.toMatch(/Term/);
  });

  it('uses the invoice period, never the attendance term, for fees', () => {
    const lines = buildInsightLines({
      attendance: attendanceRate({}),
      term: { label: 'Term 2', termNumber: 2 },
      overdue: { count: 2, amount: 4500, period: 'November 2026' },
      marks: { average: null, delta: null },
    });
    expect(lines.join(' ')).toMatch(/2 overdue invoices totalling 4500 in November 2026/);
  });

  it('keeps decimal invoice totals', () => {
    const lines = buildInsightLines({
      attendance: attendanceRate({ present: 10, absent: 0 }),
      overdue: { count: 1, amount: 1250.5 },
    });
    expect(lines.join(' ')).toMatch(/totalling 1250\.5/);
  });

  it('does not render an empty average as zero', () => {
    const lines = buildInsightLines({
      attendance: attendanceRate({}),
      marks: { average: '', delta: '' },
    });
    expect(lines.join(' ')).not.toMatch(/Average is 0/);
  });

  it('does not describe a zero delta as a decline', () => {
    const lines = buildInsightLines({
      attendance: attendanceRate({}),
      marks: { average: 70, delta: 0 },
    });
    expect(lines.join(' ')).not.toMatch(/down 0/);
    expect(lines.join(' ')).toMatch(/no comparable figure supplied/);
  });

  it('never treats corrupt or unrecognised statuses as a higher rate', () => {
    expect(attendanceRate({ present: 25, absent: 'twenty' }).rate).toBe(null);
    expect(attendanceRate({ present: 25, absent: -5 }).rate).toBe(null);
    expect(attendanceRate({ records: [null, { status: ' Present ' }] }).rate).toBe(null);
    expect(attendanceRate({ records: [{ status: 'Present' }, { status: 'absent' }] }).rate).toBe(50);
    expect(() => buildInsightLines(null)).not.toThrow();
    expect(attendanceRate({ present: 8, authorized_absence: 2 }).rate).toBe(null);
    expect(attendanceRate({ records: [{ status: 'partial' }] }).rate).toBe(null);
    expect(() => alertDedupeKey('oops')).toThrow();
    expect(() => alertDedupeKey({ schoolId: 1n, kind: 'x', studentId: '1', periodKey: 'p' })).toThrow();
  });
});
