/* RED tests: threshold decisions for the daily smart-alert scan. */
'use strict';

const { evaluateAttendance, dedupeDecision } = require('../services/smart-alert-rules');

describe('evaluateAttendance', () => {
  it('flags a student below 80 percent and records the denominator', () => {
    const result = evaluateAttendance({
      records: [
        { status: 'present' }, { status: 'late' }, { status: 'absent' },
        { status: 'absent' }, { status: 'present' },
      ],
      periodKey: '2026-11',
    });
    expect(result.atRisk).toBe(true);
    expect(result.rate).toBe(40);
    expect(result.denominator).toBe(5);
    expect(result.periodKey).toBe('2026-11');
  });

  it('does not flag an empty term or exactly 80 percent', () => {
    expect(evaluateAttendance({ records: [], periodKey: '2026-11' }).atRisk).toBe(false);
    const records = Array.from({ length: 8 }, () => ({ status: 'present' }))
      .concat(Array.from({ length: 2 }, () => ({ status: 'absent' })));
    expect(evaluateAttendance({ records, periodKey: '2026-11' }).atRisk).toBe(false);
  });
});

describe('dedupeDecision', () => {
  it('sends once per period and again in the next period', () => {
    expect(dedupeDecision({ state: null, periodKey: '2026-11' })).toBe(true);
    expect(dedupeDecision({ state: { periodKey: '2026-11' }, periodKey: '2026-11' })).toBe(false);
    expect(dedupeDecision({ state: { periodKey: '2026-11' }, periodKey: '2026-12' })).toBe(true);
  });
});
