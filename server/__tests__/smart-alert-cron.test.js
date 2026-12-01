/* Decision-path test: threshold, recipients, monthly dedupe, claim race. */
'use strict';

const { runSmartAlerts } = require('../utils/smart-alert-cron');

function makeDeps({ claimResult = true } = {}) {
  const sent = [];
  const claims = [];
  const state = {};
  return {
    sent, claims,
    deps: {
      schools: async () => [{ id: 'sch_1', name: 'Test School' }],
      attendance: async () => [
        { studentId: 'stu_1', status: 'present' },
        { studentId: 'stu_1', status: 'absent' },
        { studentId: 'stu_1', status: 'absent' },
        { studentId: 'stu_1', status: 'absent' },
      ],
      parents: async () => [{ userId: 'par_1', name: 'Parent', email: 'p@example.com' }],
      state: async (key) => state[key] || null,
      claim: async (key, periodKey) => {
        claims.push(key);
        if (!claimResult) return false;
        state[key] = { periodKey };
        return true;
      },
      send: async (input) => { sent.push(input); },
    },
  };
}

describe('runSmartAlerts', () => {
  it('sends the attendance alert once with a period and recipient', async () => {
    const { deps, sent, claims } = makeDeps();
    await runSmartAlerts({ now: new Date('2026-12-01T10:00:00.000Z'), deps });
    expect(sent.map((s) => s.eventKey)).toEqual(['attendance_risk']);
    expect(sent[0].recipients[0].userId).toBe('par_1');
    expect(sent[0].inAppBody).toMatch(/25%/);
    expect(claims.every((k) => k.startsWith('["sch_1"'))).toBe(true);
  });

  it('does not re-send in the same month', async () => {
    const { deps, sent } = makeDeps();
    const now = new Date('2026-12-01T10:00:00.000Z');
    await runSmartAlerts({ now, deps });
    sent.length = 0;
    await runSmartAlerts({ now, deps });
    expect(sent).toEqual([]);
  });

  it('does not send when another process already claimed the slot', async () => {
    const { deps, sent } = makeDeps({ claimResult: false });
    await runSmartAlerts({ now: new Date('2026-12-01T10:00:00.000Z'), deps });
    expect(sent).toEqual([]);
  });
});
