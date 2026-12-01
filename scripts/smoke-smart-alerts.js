/* Real-database smoke test for the smart-alert cron.
   Sets up a throwaway school, runs the cron with real DB reads and the real
   dedupe state, asserts the alert, then removes every fixture. */
'use strict';

process.env.MONGODB_URI = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017';
process.env.MONGODB_DB_NAME = 'msingi_smart_alert_smoke';

const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { connect } = require('../server/config/db');
const { _model } = require('../server/utils/model');
const { runSmartAlerts, ensureStateIndex } = require('../server/utils/smart-alert-cron');

const SCHOOL = 'sch_smoke_alerts';
const STUDENT = 'stu_smoke_alerts';

(async () => {
  await connect();
  const Schools = _model('schools');
  const Users = _model('users');
  const Attendance = _model('attendance');
  const State = _model('smart_alert_state');

  const cleanup = () => Promise.all([
    Schools.deleteMany({ id: SCHOOL }),
    Users.deleteMany({ schoolId: SCHOOL }),
    Attendance.deleteMany({ schoolId: SCHOOL }),
    State.deleteMany({ key: { $regex: SCHOOL } }),
  ]);

  await cleanup();
  try {
    await ensureStateIndex();
    await Schools.create({ id: SCHOOL, name: 'Smoke School' });
    await Users.create({
      id: 'par_smoke', schoolId: SCHOOL, name: 'Parent', email: 'p@smoke.test',
      guardianOf: [STUDENT], studentIds: [STUDENT],
    });

    const rows = [];
    for (let i = 0; i < 10; i += 1) {
      rows.push({
        schoolId: SCHOOL, studentId: STUDENT, subjectId: null,
        date: `2026-11-${String(i + 1).padStart(2, '0')}`,
        status: i === 0 ? 'present' : 'absent',
      });
    }
    // These must NOT change the rate: a holiday, and a per-subject register row.
    rows.push({ schoolId: SCHOOL, studentId: STUDENT, date: '2026-11-28', status: 'holiday', subjectId: null });
    rows.push({ schoolId: SCHOOL, studentId: STUDENT, date: '2026-11-29', status: 'absent', subjectId: 'sub_smoke' });
    await Attendance.create(rows);

    const sent = [];
    const now = new Date('2026-12-01T10:00:00.000Z');
    const deps = { send: async (input) => { sent.push(input); } };

    const first = await runSmartAlerts({ now, deps });
    assert.deepEqual(first[0].sent, ['attendance_risk']);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].recipients[0].userId, 'par_smoke');
    assert.match(sent[0].inAppBody, /1 of 10/);
    assert.match(sent[0].inAppBody, /below 80%/);
    const body = sent[0].inAppBody;

    // Real state + claim: the second run must claim nothing.
    sent.length = 0;
    const second = await runSmartAlerts({ now, deps });
    assert.deepEqual(second[0].sent, []);
    assert.equal(sent.length, 0);

    console.log('SMOKE PASS: real DB reads produced attendance_risk; second run deduped');
    console.log('body:', body);
  } finally {
    await cleanup();
    await mongoose.disconnect();
  }
})().catch((err) => { console.error('SMOKE FAIL:', err); process.exit(1); });
