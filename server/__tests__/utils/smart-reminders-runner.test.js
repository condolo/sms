'use strict';

/* The engine's own guarantees: preview and send agree, and a window
   that already went out does not send twice. The rules' wording is
   covered in smart-reminders.test.js; this file is about the runner. */

jest.mock('../../utils/model', () => ({ _model: jest.fn() }));
jest.mock('../../utils/notify-dispatch', () => ({ dispatchNotification: jest.fn(async () => {}) }));
jest.mock('../../utils/email', () => ({ sendSmartReminder: jest.fn(async () => {}) }));

const { _model } = require('../../utils/model');
const { dispatchNotification } = require('../../utils/notify-dispatch');
const { previewRule, runRule } = require('../../utils/smart-reminders');

function collection(docs = []) {
  return {
    docs,
    find: () => ({ select: () => ({ lean: async () => docs }), lean: async () => docs }),
    findOne: query => ({
      lean: async () => docs.find(d => Object.entries(query).every(([k, v]) => d[k] === v)) || null,
    }),
    create: async (doc) => { docs.push(doc); return doc; },
    updateOne: async (query, update) => {
      const row = docs.find(d => Object.entries(query).every(([k, v]) => d[k] === v));
      if (row && update?.$set) Object.assign(row, update.$set);
      return { modifiedCount: row ? 1 : 0 };
    },
  };
}

const NOW = new Date('2026-11-04T08:00:00Z');
const SCHOOL = 'sch_1';

const EXAM_ROWS = {
  exams: [{ id: 'e1', classId: 'c1', className: 'Form 1A', subjectName: 'Mathematics', title: 'Paper 1', date: '2026-11-11', startTime: '08:00', endTime: '10:00' }],
  students: [{ id: 's1', firstName: 'Amara', lastName: 'Osei', classId: 'c1' }],
  users: [{ id: 'u1', name: 'Amara Osei', email: 'a@x', studentId: 's1' }],
};

function install(rows = EXAM_ROWS) {
  const runs = [];
  _model.mockImplementation((name) => {
    if (name === 'smart_reminder_runs') return collection(runs);
    return collection(rows[name] || []);
  });
  return runs;
}

beforeEach(() => {
  dispatchNotification.mockClear();
});

test('preview lists the same people a send would reach', async () => {
  install();
  const preview = await previewRule('exam_upcoming', { schoolId: SCHOOL, now: NOW, tz: 'UTC' });
  expect(preview.total).toBe(1);
  expect(preview.recipients[0].userId).toBe('u1');

  await runRule('exam_upcoming', { schoolId: SCHOOL, now: NOW, tz: 'UTC' });
  expect(dispatchNotification).toHaveBeenCalledTimes(1);
  expect(dispatchNotification.mock.calls[0][0].recipients[0].userId).toBe('u1');
});

test('a second run inside the same window is refused, not repeated', async () => {
  const runs = install();
  const first = await runRule('exam_upcoming', { schoolId: SCHOOL, now: NOW, tz: 'UTC' });
  expect(first.sent).toBe(1);

  const second = await runRule('exam_upcoming', { schoolId: SCHOOL, now: NOW, tz: 'UTC' });
  expect(second.skipped).toBe(true);
  expect(dispatchNotification).toHaveBeenCalledTimes(1);
  expect(runs).toHaveLength(1);
});

test('force is a deliberate re-send, and records it', async () => {
  const runs = install();
  await runRule('exam_upcoming', { schoolId: SCHOOL, now: NOW, tz: 'UTC' });
  await runRule('exam_upcoming', { schoolId: SCHOOL, now: NOW, tz: 'UTC', force: true });
  expect(dispatchNotification).toHaveBeenCalledTimes(2);
  expect(runs).toHaveLength(1); // one row per window; the send count is the point
});

test('a dry run sends nothing and still reports the count', async () => {
  install();
  const out = await runRule('exam_upcoming', { schoolId: SCHOOL, now: NOW, tz: 'UTC', dryRun: true });
  expect(out.total).toBe(1);
  expect(dispatchNotification).not.toHaveBeenCalled();
});

test('the next day is a new window and sends again', async () => {
  install();
  await runRule('exam_upcoming', { schoolId: SCHOOL, now: NOW, tz: 'UTC' });
  // 2026-11-05 is "tomorrow" for an exam on the 6th, so move the exam too.
  install({ ...EXAM_ROWS, exams: [{ ...EXAM_ROWS.exams[0], date: '2026-11-06' }] });
  const next = await runRule('exam_upcoming', {
    schoolId: SCHOOL, now: new Date('2026-11-05T08:00:00Z'), tz: 'UTC',
  });
  expect(next.skipped).toBe(false);
  expect(next.sent).toBe(1);
});

test('a rule with nothing to say sends nothing', async () => {
  install({ exams: [], students: [], users: [] });
  const out = await runRule('exam_upcoming', { schoolId: SCHOOL, now: NOW, tz: 'UTC' });
  expect(out.sent).toBe(0);
  expect(dispatchNotification).not.toHaveBeenCalled();
});

test('interview_upcoming previews/sends to selected staff, one window each for today and tomorrow', async () => {
  const makeApp = (id, scheduledAt, remindUserIds) => ({
    id, schoolId: SCHOOL, firstName: 'Jane', lastName: 'Wanjiku',
    vacancyTitle: 'Maths Teacher', status: 'interviewing',
    interviews: [{ id: `int_${id}`, round: 1, title: 'Round 1', scheduledAt, mode: 'video', location: 'Meet', outcome: 'pending', remindUserIds }],
  });
  const users = [
    { id: 'u1', schoolId: SCHOOL, name: 'Ada Teacher', email: 'ada@x', isActive: true },
    { id: 'u2', schoolId: SCHOOL, name: 'Zed HR', email: 'zed@x', isActive: true },
  ];
  // One shared runs table for both windows (the real dedupe store).
  const runs = install({
    job_applications: [
      makeApp('today', '2026-12-22T10:30', ['u1']),
      makeApp('tomorrow', '2026-12-23T09:00', ['u2']),
    ],
    users,
  });

  const morning = new Date('2026-12-22T07:05:00Z');
  const preview = await previewRule('interview_upcoming', { schoolId: SCHOOL, now: morning, tz: 'UTC' });
  expect(preview.total).toBe(1);
  expect(preview.recipients[0].userId).toBe('u1');

  const first = await runRule('interview_upcoming', { schoolId: SCHOOL, now: morning, tz: 'UTC' });
  expect(first.skipped).toBe(false);
  expect(first.sent).toBe(1);
  expect(dispatchNotification).toHaveBeenCalledTimes(1);
  expect(dispatchNotification.mock.calls[0][0].eventKey).toBe('interview_reminder');
  expect(dispatchNotification.mock.calls[0][0].recipients[0].userId).toBe('u1');

  const again = await runRule('interview_upcoming', { schoolId: SCHOOL, now: morning, tz: 'UTC' });
  expect(again.skipped).toBe(true);
  expect(dispatchNotification).toHaveBeenCalledTimes(1);

  // The 16:00 window looks at tomorrow and is a separate window in the SAME runs table.
  const evening = await runRule('interview_upcoming', { schoolId: SCHOOL, now: new Date('2026-12-22T16:05:00Z'), tz: 'UTC' });
  expect(evening.skipped).toBe(false);
  expect(evening.sent).toBe(1);
  expect(dispatchNotification).toHaveBeenCalledTimes(2);
  expect(dispatchNotification.mock.calls[1][0].recipients[0].userId).toBe('u2');
  expect(runs.map(r => r.windowKey).sort()).toEqual(['2026-12-22:am', '2026-12-22:pm']);
});

test('a manual Run now before 16:00 does not consume or block the scheduled 16:00 window', async () => {
  const makeApp = (id, scheduledAt, remindUserIds) => ({
    id, schoolId: SCHOOL, firstName: 'Jane', lastName: 'Wanjiku', vacancyTitle: 'Maths Teacher', status: 'interviewing',
    interviews: [{ id: `int_${id}`, round: 1, title: 'Round 1', scheduledAt, mode: 'video', location: 'Meet', outcome: 'pending', remindUserIds }],
  });
  const users = [
    { id: 'u1', schoolId: SCHOOL, name: 'Ada Teacher', email: 'ada@x', isActive: true },
    { id: 'u2', schoolId: SCHOOL, name: 'Zed HR', email: 'zed@x', isActive: true },
  ];
  const runs = install({
    job_applications: [makeApp('today', '2026-12-22T10:30', ['u1']), makeApp('tomorrow', '2026-12-23T09:00', ['u2'])],
    users,
  });

  await runRule('interview_upcoming', { schoolId: SCHOOL, now: new Date('2026-12-22T07:05:00Z'), tz: 'UTC' });
  const manual = await runRule('interview_upcoming', { schoolId: SCHOOL, now: new Date('2026-12-22T13:05:00Z'), tz: 'UTC' });
  expect(manual.skipped).toBe(false);
  expect(manual.windowKey).toBe('2026-12-22:manual-13');
  const manualAgain = await runRule('interview_upcoming', { schoolId: SCHOOL, now: new Date('2026-12-22T13:20:00Z'), tz: 'UTC' });
  expect(manualAgain.skipped).toBe(true);

  const scheduled = await runRule('interview_upcoming', { schoolId: SCHOOL, now: new Date('2026-12-22T16:05:00Z'), tz: 'UTC' });
  expect(scheduled.skipped).toBe(false);
  expect(scheduled.sent).toBe(1);
  expect(scheduled.windowKey).toBe('2026-12-22:pm');
  expect(runs.map(r => r.windowKey).sort()).toEqual(['2026-12-22:am', '2026-12-22:manual-13', '2026-12-22:pm']);
  expect(dispatchNotification).toHaveBeenCalledTimes(3);
});

test('a rule that runs elsewhere cannot be triggered from the console', async () => {
  install();
  const out = await runRule('lesson_plan_due', { schoolId: SCHOOL, now: NOW, tz: 'UTC' });
  expect(out.error).toMatch(/cannot be run/i);
  expect(dispatchNotification).not.toHaveBeenCalled();
});
