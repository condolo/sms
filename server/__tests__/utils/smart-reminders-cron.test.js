'use strict';

/* The Smart Reminders cron evaluates a multi-hour rule (interviews) in
   each of its school-local hours, and ordinary single-hour rules only in
   theirs. */

const mockRunRule = jest.fn(async () => ({ sent: 1 }));
const mockModel = jest.fn();

jest.mock('../../utils/model', () => ({ _model: (...a) => mockModel(...a) }));
jest.mock('../../utils/smart-reminders', () => {
  const actual = jest.requireActual('../../utils/smart-reminders');
  return {
    ...actual,
    RULES: [
      { key: 'exam_only', previewable: true, hour: 7 },
      { key: 'interview_upcoming', previewable: true, hour: 7, hours: [7, 16] },
      { key: 'afternoon_only', previewable: true, hour: 15 },
      { key: 'hidden', previewable: false, hour: 7 },
    ],
    runRule: (...a) => mockRunRule(...a),
  };
});

const { runSmartReminders } = require('../../utils/smart-reminders-cron');

const SCHOOL = { id: 'sch_1', name: 'School One', timezone: 'UTC', systemEmail: 'office@school.example' };

beforeEach(() => {
  mockRunRule.mockClear();
  mockModel.mockImplementation(() => ({
    find: () => ({ select: () => ({ lean: async () => [SCHOOL] }) }),
  }));
});

const keysRun = () => mockRunRule.mock.calls.map(c => c[0]).sort();

describe('runSmartReminders with a multi-hour rule', () => {
  test('07:00 local runs both the day rule and interview_upcoming, never the 15:00 rule or non-previewable rules', async () => {
    const out = await runSmartReminders({ now: new Date('2026-12-25T07:05:00Z') });
    expect(keysRun()).toEqual(['exam_only', 'interview_upcoming']);
    expect(out.sent).toBe(2);
    expect(mockRunRule).toHaveBeenCalledWith('interview_upcoming', expect.objectContaining({
      schoolId: 'sch_1', schoolName: 'School One', schoolEmail: 'office@school.example', tz: 'UTC',
    }));
  });

  test('16:00 local runs only interview_upcoming', async () => {
    await runSmartReminders({ now: new Date('2026-12-25T16:05:00Z') });
    expect(keysRun()).toEqual(['interview_upcoming']);
  });

  test('15:00 local runs only the 15:00 rule', async () => {
    await runSmartReminders({ now: new Date('2026-12-25T15:05:00Z') });
    expect(keysRun()).toEqual(['afternoon_only']);
  });

  test('an hour no rule is scheduled for does not evaluate anything', async () => {
    await runSmartReminders({ now: new Date('2026-12-25T11:05:00Z') });
    expect(mockRunRule).not.toHaveBeenCalled();
  });
});
