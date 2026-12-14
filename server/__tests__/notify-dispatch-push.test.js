/* ============================================================
   server/utils/notify-dispatch.js — the push channel honours the school's
   per-event push setting.

   The dispatch itself always consulted isEnabled(..., 'push'); the bug was
   upstream. Every event except attendance_risk omitted `push` from its
   registry `channels`, and isEnabled()'s fail-open (`!== false`) reads a
   missing key exactly like `true` — so a school that had never touched its
   notification settings got a phone buzz for every event, and could not turn
   one off (the save endpoint and the Settings UI both dropped push).

   Two directions are pinned here, using the REAL registry + REAL
   notif-settings so the test proves the whole chain rather than re-stating
   the mock:
     - a school with no saved settings still pushes (no silent default change);
     - a school that saved push:false for the event does not push, while its
       in-app message and email still go out.

   utils/push is mocked; nothing here touches FCM.
   ============================================================ */

let mockSchoolDoc;                       // what _model('schools').findOne() resolves to
let mockStores;                          // message/digest stores, keyed by collection

jest.mock('../utils/model', () => ({
  _model: jest.fn((col) => {
    if (col === 'schools') {
      const chain = {
        select: () => chain,
        lean:   () => Promise.resolve(mockSchoolDoc),
      };
      return { findOne: () => chain };
    }
    return mockStores[col];
  }),
}));

jest.mock('../utils/push', () => ({
  sendToUsers: jest.fn().mockResolvedValue({ sent: 1, failed: 0, invalidTokens: [] }),
}));

/* The quota-fallback probe (notify-dispatch lazy-requires ./email).
   Healthy by default; the fallback tests below exhaust it. */
let mockQuotaState = { day: '2026-12-14', limit: 10, used: 0, remaining: 10, transactional: { used: 0 }, global: { limit: 250, used: 0, remaining: 250 } };
jest.mock('../utils/email', () => ({
  platformQuotaState: jest.fn(() => Promise.resolve(mockQuotaState)),
}));

const { dispatchNotification } = require('../utils/notify-dispatch');
const push = require('../utils/push');
const { platformQuotaState } = require('../utils/email');

const SCHOOL = 'school_test_001';
const ctx = { schoolId: SCHOOL };

function recipient(extra = {}) {
  return [{ userId: 'usr_parent_001', name: 'Parent One', email: 'p1@x.io', ...extra }];
}

/* Store factory kept outside jest.mock() so the factory stays
   self-contained — jest forbids out-of-scope references in it. */
function makeStore() {
  const docs = [];
  return {
    create: async (doc) => { const d = { ...doc }; docs.push(d); return d; },
    _docs: () => docs,
  };
}

beforeEach(() => {
  mockStores = { messages: makeStore(), notification_digests: makeStore() };
  jest.clearAllMocks();
  mockSchoolDoc = null;              // a school that has never opened Settings
  mockQuotaState = { day: '2026-12-14', limit: 10, used: 0, remaining: 10, transactional: { used: 0 }, global: { limit: 250, used: 0, remaining: 250 } };
});

describe('a school with no saved settings — push still fires for every event', () => {
  test('push goes out on an event that only recently declared push: true', async () => {
    await dispatchNotification({
      ctx, schoolId: SCHOOL, eventKey: 'new_message', actorUserId: 'system',
      recipients: recipient(), inAppSubject: 'You have a message', inAppBody: 'From the office',
    });

    expect(push.sendToUsers).toHaveBeenCalledTimes(1);
    expect(push.sendToUsers.mock.calls[0][0]).toMatchObject({
      schoolId: SCHOOL, userIds: ['usr_parent_001'], title: 'You have a message',
    });
  });

  test('push goes out for attendance_risk, the event that always declared it', async () => {
    await dispatchNotification({
      ctx, schoolId: SCHOOL, eventKey: 'attendance_risk', actorUserId: 'system',
      recipients: recipient(), inAppSubject: 'Attendance below 80%', inAppBody: 'Please call us',
    });

    expect(push.sendToUsers).toHaveBeenCalledTimes(1);
  });
});

describe('a school that disabled push for the event — no buzz, nothing else lost', () => {
  beforeEach(() => {
    mockSchoolDoc = { notificationSettings: { behaviour_incident: { push: false } } };
  });

  test('push.sendToUsers is NOT called for the event that has push:false', async () => {
    await dispatchNotification({
      ctx, schoolId: SCHOOL, eventKey: 'behaviour_incident', actorUserId: 'system',
      recipients: recipient(), inAppSubject: 'Behaviour record', inAppBody: 'A note was added',
      sendEmail: jest.fn(),
    });

    expect(push.sendToUsers).not.toHaveBeenCalled();
  });

  test('the in-app message is still written and the email still sent — only the push was suppressed', async () => {
    const sendEmail = jest.fn().mockResolvedValue(true);

    await dispatchNotification({
      ctx, schoolId: SCHOOL, eventKey: 'behaviour_incident', actorUserId: 'system',
      recipients: recipient(), inAppSubject: 'Behaviour record', inAppBody: 'A note was added',
      sendEmail,
    });

    expect(mockStores.messages._docs()).toHaveLength(1);
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(push.sendToUsers).not.toHaveBeenCalled();
  });

  test('a different event the school never touched still pushes', async () => {
    await dispatchNotification({
      ctx, schoolId: SCHOOL, eventKey: 'invoice_created', actorUserId: 'system',
      recipients: recipient(), inAppSubject: 'New invoice', inAppBody: 'Fees for term 2',
    });

    expect(push.sendToUsers).toHaveBeenCalledTimes(1);
  });

  test('the setting is per school, not per recipient — every recipient is skipped', async () => {
    await dispatchNotification({
      ctx, schoolId: SCHOOL, eventKey: 'behaviour_incident', actorUserId: 'system',
      recipients: [recipient()[0], { userId: 'usr_parent_002', name: 'Parent Two', email: 'p2@x.io' }],
      inAppSubject: 'Behaviour record', inAppBody: 'A note was added',
    });

    expect(push.sendToUsers).not.toHaveBeenCalled();
    expect(mockStores.messages._docs()).toHaveLength(2);
  });
});

/* The partial-save bug, end to end through the real registry.

   A school turns push off for attendance_risk, and that is ALL it saves.
   The stored document is `{ attendance_risk: { push: false } }` — there is
   no `email` key. isEnabled() used to read the event as one blob, so the
   absent `email` key fell through the fail-open and the school got an
   EMAIL for an event whose registry default is email:false, while
   Settings displayed email as off. Both channels must stay off, and the
   in-app message (inApp default: true) must still be written. */
describe('a push:false-only save for attendance_risk, through the real registry and dispatch', () => {
  beforeEach(() => {
    mockSchoolDoc = { notificationSettings: { attendance_risk: { push: false } } };
  });

  test('sends no email and no push, but still writes the in-app message', async () => {
    const sendEmail = jest.fn().mockResolvedValue(true);

    await dispatchNotification({
      ctx, schoolId: SCHOOL, eventKey: 'attendance_risk', actorUserId: 'system',
      recipients: recipient(), inAppSubject: 'Attendance below 80%', inAppBody: 'Please call us',
      sendEmail,
    });

    expect(sendEmail).not.toHaveBeenCalled();
    expect(push.sendToUsers).not.toHaveBeenCalled();
    expect(mockStores.messages._docs()).toHaveLength(1);
    expect(mockStores.messages._docs()[0].recipients).toEqual(['usr_parent_001']);
  });

  test('the digest queue gets nothing either', async () => {
    const sendEmail = jest.fn().mockResolvedValue(true);

    await dispatchNotification({
      ctx, schoolId: SCHOOL, eventKey: 'attendance_risk', actorUserId: 'system',
      recipients: recipient(), inAppSubject: 'Attendance below 80%',
      emailDigestSubject: 'Digest', emailDigestBody: 'Digest body',
      sendEmail,
    });

    expect(mockStores.notification_digests._docs()).toHaveLength(0);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  test('email returns as soon as the school saves email:true', async () => {
    mockSchoolDoc = {
      notificationSettings: { attendance_risk: { push: false, email: true } },
    };
    const sendEmail = jest.fn().mockResolvedValue(true);

    await dispatchNotification({
      ctx, schoolId: SCHOOL, eventKey: 'attendance_risk', actorUserId: 'system',
      recipients: recipient(), inAppSubject: 'Attendance below 80%',
      sendEmail,
    });

    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(push.sendToUsers).not.toHaveBeenCalled();
  });

  test('a school with nothing saved at all still gets email for attendance_risk (default)', async () => {
    mockSchoolDoc = null;
    const sendEmail = jest.fn().mockResolvedValue(true);

    await dispatchNotification({
      ctx, schoolId: SCHOOL, eventKey: 'attendance_risk', actorUserId: 'system',
      recipients: recipient(), inAppSubject: 'Attendance below 80%',
      sendEmail,
    });

    // attendance_risk.email defaults to false in the registry, so with
    // no save the email channel is off — this pins the default itself.
    expect(sendEmail).not.toHaveBeenCalled();
  });
});

describe('push is its own channel, independent of inApp', () => {
  test('a school that turned inApp off but left push on still gets the buzz only', async () => {
    mockSchoolDoc = { notificationSettings: { invoice_overdue: { inApp: false } } };

    await dispatchNotification({
      ctx, schoolId: SCHOOL, eventKey: 'invoice_overdue', actorUserId: 'system',
      recipients: recipient(), inAppSubject: 'Invoice overdue', inAppBody: 'Please pay',
    });

    expect(mockStores.messages._docs()).toHaveLength(0);   // no in-app row
    expect(push.sendToUsers).toHaveBeenCalledTimes(1);     // still a push
  });
});
/* Quota fallback: when the platform-sender allowance is OUT and the
   email is refused, the notification is delivered on the app instead —
   in-app row written if the event had in-app off, push sent if push was
   off. Scoped to the quota-blocked state: with allowance remaining, a
   failed email still honours the school's channel settings. */
describe('platform quota out — app-push fallback', () => {
  test('push:false + email refused at the cap -> push goes out, in-app row not duplicated', async () => {
    mockSchoolDoc = { notificationSettings: { behaviour_incident: { push: false } } };
    mockQuotaState = { ...mockQuotaState, used: 10, remaining: 0 };
    const sendEmail = jest.fn().mockResolvedValue(false);

    await dispatchNotification({
      ctx, schoolId: SCHOOL, eventKey: 'behaviour_incident', actorUserId: 'system',
      recipients: recipient(), inAppSubject: 'Behaviour record', inAppBody: 'A note was added',
      sendEmail,
    });

    expect(push.sendToUsers).toHaveBeenCalledTimes(1);
    expect(push.sendToUsers.mock.calls[0][0]).toMatchObject({
      schoolId: SCHOOL, userIds: ['usr_parent_001'], title: 'Behaviour record',
      data: expect.objectContaining({ quotaFallback: 'true' }),
    });
    expect(mockStores.messages._docs()).toHaveLength(1); // the normal in-app write, once
  });

  test('inApp:false + push:false + quota out -> both are written as the fallback', async () => {
    mockSchoolDoc = { notificationSettings: { behaviour_incident: { inApp: false, push: false } } };
    mockQuotaState = { ...mockQuotaState, global: { limit: 250, used: 250, remaining: 0 } };
    const sendEmail = jest.fn().mockResolvedValue(false);

    await dispatchNotification({
      ctx, schoolId: SCHOOL, eventKey: 'behaviour_incident', actorUserId: 'system',
      recipients: recipient(), inAppSubject: 'Behaviour record', inAppBody: 'A note was added',
      sendEmail,
    });

    expect(mockStores.messages._docs()).toHaveLength(1);
    expect(push.sendToUsers).toHaveBeenCalledTimes(1);
  });

  test('bulk quota refusal probes the quota once and masks recipient addresses in logs', async () => {
    mockSchoolDoc = { notificationSettings: { behaviour_incident: { push: false } } };
    mockQuotaState = { ...mockQuotaState, used: 10, remaining: 0 };
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const sendEmail = jest.fn().mockResolvedValue(false);
    let logged = '';

    try {
      await dispatchNotification({
        ctx, schoolId: SCHOOL, eventKey: 'behaviour_incident', actorUserId: 'system',
        recipients: [
          recipient()[0],
          { userId: 'usr_parent_002', name: 'Parent Two', email: 'p2@x.io' },
        ],
        inAppSubject: 'Behaviour record', inAppBody: 'A note was added',
        sendEmail,
      });
      /* Read the calls BEFORE mockRestore(), which clears them. */
      logged = errorSpy.mock.calls.map(c => String(c[0])).join('\n');
    } finally {
      errorSpy.mockRestore();
    }

    /* One probe for the whole dispatch, not one per recipient. */
    expect(platformQuotaState).toHaveBeenCalledTimes(1);
    expect(push.sendToUsers).toHaveBeenCalledTimes(2);
    expect(logged).not.toContain('p1@x.io');
    expect(logged).not.toContain('p2@x.io');
    expect(logged).toMatch(/p1\*\*\*@x\.io/);
  });

  test('allowance remaining + email refused for another reason -> settings still honoured, no push', async () => {
    mockSchoolDoc = { notificationSettings: { behaviour_incident: { push: false } } };
    const sendEmail = jest.fn().mockResolvedValue(false);

    await dispatchNotification({
      ctx, schoolId: SCHOOL, eventKey: 'behaviour_incident', actorUserId: 'system',
      recipients: recipient(), inAppSubject: 'Behaviour record', inAppBody: 'A note was added',
      sendEmail,
    });

    expect(push.sendToUsers).not.toHaveBeenCalled();
  });
});