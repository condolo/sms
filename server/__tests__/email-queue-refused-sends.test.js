/* ============================================================
   server/utils/email-queue.js - a REFUSED send is not a sent email.

   Every email sender in this codebase reports a refused send by
   RETURNING false (it never rejects - a send failure must not crash
   the caller). The queue counted a resolved promise as "sent", so a
   batch where every send was refused by the daily platform-sender cap
   was reported as "0 of 40 failed" - and 32 imported teachers were
   left with an account and no way to log in.

   This is the central fix: every call site (teacher import, bulk
   portal accounts, password resets, school announcements) goes
   through enqueueBatch, so one change covers all of them.
   ============================================================ */
'use strict';

const { enqueueBatch } = require('../utils/email-queue');

describe('enqueueBatch - counting refused sends', () => {
  beforeEach(() => {
    process.env.EMAIL_BATCH_SIZE = '20';
    process.env.EMAIL_BATCH_DELAY_MS = '0';
  });

  test('a thunk that resolves with FALSE is counted as a failure', async () => {
    const result = await enqueueBatch([
      () => Promise.resolve(true),
      () => Promise.resolve(false),
      () => Promise.resolve(false),
    ]);

    expect(result).toEqual({ sent: 1, failed: 2, total: 3 });
  });

  test('a thunk that REJECTS is still counted as a failure', async () => {
    const result = await enqueueBatch([
      () => Promise.resolve(true),
      () => Promise.reject(new Error('smtp exploded')),
    ]);

    expect(result).toEqual({ sent: 1, failed: 1, total: 2 });
  });

  test('an empty batch is a no-op, not a crash', async () => {
    await expect(enqueueBatch([])).resolves.toEqual({ sent: 0, failed: 0, total: 0 });
    await expect(enqueueBatch(null)).resolves.toEqual({ sent: 0, failed: 0, total: 0 });
  });

  test('a refused send does not stop the rest of the batch', async () => {
    const ran = [];
    await enqueueBatch([
      () => { ran.push(1); return Promise.resolve(false); },
      () => { ran.push(2); return Promise.resolve(true); },
    ]);

    expect(ran).toEqual([1, 2]);
  });
});
