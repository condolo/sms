/* ============================================================
   GET / PUT /api/settings/notifications — push is a savable channel

   Push used to fire for every dispatched event because two places
   ignored it: the save endpoint stripped it from the payload (only
   'email' and 'inApp' were whitelisted), and the Settings UI never
   rendered a toggle for it. A school therefore had no way to turn a
   phone notification off.

   The save/read contract this file pins:
     - PUT persists push:false and reads it back through GET;
     - the merged GET response carries push only for the events that
       declare it (the 27 with a real delivery path), never for the
       five email/in-app-only events;
      - a PARTIAL save (push:false alone) leaves the untouched channels at
        their REGISTRY defaults — attendance_risk reads back
        email:false, inApp:true, push:false, not email:true;
     - a saved push:false changes ONLY push — email/inApp survive;
     - a saved garbage value (null / 'false' / 0) is normalised to the
       boolean isEnabled() would actually use, so the toggle and the
       dispatcher can never disagree;
      - a POSTed prototype key is refused. constructor/toString are sent
        as object literals; the genuine own-`__proto__` case is sent as a
        RAW JSON string, because JSON.stringify drops a literal
        `__proto__:` property and would otherwise make that test vacuous;
      - a push value for an event with no push channel is dropped;
     - unknown event keys and non-boolean values are still rejected;
     - always-on events are still never stored.
   ============================================================ */
'use strict';

let mockJwtUser;
jest.mock('../../middleware/auth', () => ({
  authMiddleware: (req, _res, next) => { req.jwtUser = mockJwtUser; next(); },
}));
jest.mock('../../middleware/plan', () => ({ planGate: () => (_req, _res, next) => next() }));
jest.mock('../../middleware/module-gate', () => ({ moduleGate: () => (_req, _res, next) => next() }));
jest.mock('../../services/audit', () => ({ log: jest.fn(), query: jest.fn(async () => ({ items: [], total: 0 })), listActions: jest.fn(() => []), stats: jest.fn(async () => ({})) }));

const { createFakeDb } = require('../fixtures/fake-tenant-db');
let mockDb;
jest.mock('../../utils/tenant-model', () => ({
  tenantContext: (req) => ({ schoolId: req.jwtUser.schoolId }),
  tenantModel: (name) => mockDb.model(name),
}));
jest.mock('../../utils/model', () => ({ _model: (name) => mockDb.model(name) }));

const express   = require('express');
const supertest = require('supertest');
const { invalidatePermCache } = require('../../middleware/rbac');

const SCHOOL = 'sch_riverside';
const SAVED_NOTIFICATIONS = ['read', 'update'];

function setup() {
  invalidatePermCache(SCHOOL);
  mockDb = createFakeDb({
    schools: [{
      id: SCHOOL,
      name: 'Riverside',
      notificationSettings: {},
      modulePermissions: { byRole: {}, byUser: {} },
    }],
    role_permissions: [{
      schoolId: SCHOOL,
      roleKey: 'admin',
      permissions: { settings__notifications: SAVED_NOTIFICATIONS, settings: SAVED_NOTIFICATIONS },
    }],
    custom_roles: [],
  });
  mockJwtUser = { userId: 'usr_admin', schoolId: SCHOOL, role: 'admin', roles: ['admin'] };
}

function app() {
  const a = express();
  a.use(express.json());
  a.use('/api/settings', require('../../routes/settings'));
  return a;
}
const api = () => supertest(app());

describe('PUT /api/settings/notifications persists a push choice', () => {
  beforeEach(setup);

  test('a saved { attendance_risk: { push: false } } is stored and read back by GET', async () => {
    const save = await api().put('/api/settings/notifications').send({
      attendance_risk: { push: false },
    });
    expect(save.status).toBe(200);

    const persisted = mockDb.data.schools[0].notificationSettings;
    expect(persisted.attendance_risk).toEqual({ push: false });

    const read = await api().get('/api/settings/notifications');
    expect(read.status).toBe(200);
    expect(read.body.data.attendance_risk.push).toBe(false);
  });

  test('a partial push:false save leaves email at its registry default, not true', async () => {
    // attendance_risk.email defaults to FALSE in the registry. Saving only
    // push:false stores no email key, and the merged read must therefore come
    // back email:false — it used to come back email:true while isEnabled()
    // read the absent key as enabled, so GET and dispatch disagreed.
    await api().put('/api/settings/notifications').send({ attendance_risk: { push: false } });

    const read = await api().get('/api/settings/notifications');
    const ev = read.body.data.attendance_risk;

    expect(ev.email).toBe(false);
    expect(ev.inApp).toBe(true);
    expect(ev.push).toBe(false);
  });

  test('turning push off leaves email and inApp at their defaults', async () => {
    await api().put('/api/settings/notifications').send({ behaviour_incident: { push: false } });

    const read = await api().get('/api/settings/notifications');
    const ev = read.body.data.behaviour_incident;

    expect(ev.push).toBe(false);
    expect(ev.email).toBe(true);     // default preserved
    expect(ev.inApp).toBe(true);     // default preserved
  });

  test('a saved push:true round-trips, not just the disabling direction', async () => {
    await api().put('/api/settings/notifications').send({ invoice_created: { push: true } });

    const read = await api().get('/api/settings/notifications');
    expect(read.body.data.invoice_created.push).toBe(true);
  });
});

describe('GET /api/settings/notifications exposes push where it exists', () => {
  beforeEach(setup);

  test('the merged response carries a boolean push on every event that declares one', async () => {
    const read = await api().get('/api/settings/notifications');
    expect(read.status).toBe(200);

    const missing = Object.entries(read.body.registry)
      .filter(([, ev]) => typeof ev.channels.push === 'boolean')
      .filter(([key]) => typeof read.body.data[key]?.push !== 'boolean')
      .map(([key]) => key);

    expect(missing).toEqual([]);
  });

  test('push defaults to true with no saved settings (the pre-change behaviour)', async () => {
    const read = await api().get('/api/settings/notifications');
    const off = Object.entries(read.body.registry)
      .filter(([, ev]) => ev.channels.push === true)
      .filter(([key]) => read.body.data[key].push !== true)
      .map(([key]) => key);

    expect(off).toEqual([]);
  });

  test('the registry itself carries push only for events with a delivery path', async () => {
    const read = await api().get('/api/settings/notifications');
    const withPush = Object.entries(read.body.registry)
      .filter(([, ev]) => typeof ev.channels.push === 'boolean')
      .map(([key]) => key)
      .sort();
    const withoutPush = Object.entries(read.body.registry)
      .filter(([, ev]) => ev.channels.push === undefined)
      .map(([key]) => key)
      .sort();

    expect(withoutPush).toEqual([
      'assessment_reminder', 'exam_results', 'password_expiry', 'role_changed', 'welcome_user',
    ]);
    expect(withPush).toHaveLength(28);
  });
});

describe('prototype pollution and undeclared channels are refused', () => {
  beforeEach(setup);

  test('constructor and toString are not stored', async () => {
    // NOTE: an object literal's `__proto__: {...}` property is NOT sent by
    // JSON.stringify — it sets the object's prototype instead of becoming an
    // own key, so it would silently make this test vacuous. The genuine
    // own-`__proto__` case is the raw-JSON test below; this one keeps the two
    // documented prototype keys that DO survive serialization.
    await api().put('/api/settings/notifications').send({
      constructor:   { push: false },
      toString:      { email: false },
      new_message:   { push: false },     // a real key alongside, to prove the guard is selective
    });

    const saved = mockDb.data.schools[0].notificationSettings;
    expect(Object.keys(saved)).toEqual(['new_message']);
    expect(saved.new_message).toEqual({ push: false });
  });

  test('a raw-JSON own __proto__ key is refused and does not pollute anything', async () => {
    // Supertest .send() serializes an object literal through JSON.stringify,
    // which drops a literal `__proto__:` property. Sending the body as a raw
    // string goes through JSON.parse on the server instead, which DOES create
    // an own '__proto__' key — the case that actually reaches the handler.
    await api()
      .put('/api/settings/notifications')
      .set('Content-Type', 'application/json')
      .send('{"__proto__":{"push":false},"new_message":{"push":false}}');

    const saved = mockDb.data.schools[0].notificationSettings;
    expect(Object.keys(saved)).toEqual(['new_message']);
    expect(saved.new_message).toEqual({ push: false });
    // No prototype pollution: the document's prototype is the plain one, and
    // so is every nested event object.
    expect(Object.getPrototypeOf(saved)).toBe(Object.prototype);
    expect(Object.getPrototypeOf(saved.new_message)).toBe(Object.prototype);
    expect(({}).admin).toBeUndefined();
  });

  test('a raw-JSON own __proto__ is refused even when nested under a real event', async () => {
    await api()
      .put('/api/settings/notifications')
      .set('Content-Type', 'application/json')
      .send('{"behaviour_incident":{"push":false,"__proto__":{"admin":true}}}');

    const saved = mockDb.data.schools[0].notificationSettings;
    expect(saved.behaviour_incident).toEqual({ push: false });
    expect(saved.behaviour_incident.admin).toBeUndefined();
    expect(Object.getPrototypeOf(saved.behaviour_incident)).toBe(Object.prototype);
  });

  test('a push value posted for a NON-push event is dropped, so no toggle is ever promised', async () => {
    await api().put('/api/settings/notifications').send({
      welcome_user:     { push: false },
      role_changed:     { push: true  },
      password_expiry:  { push: false },
      assessment_reminder: { push: false },
      exam_results:     { push: false },
    });

    expect(mockDb.data.schools[0].notificationSettings).toEqual({});
  });

  test('an email/inApp value for one of those events still saves — only push is refused', async () => {
    await api().put('/api/settings/notifications').send({ welcome_user: { push: false, email: false } });

    // alwaysOn, so refused by the alwaysOn rule before push is reached
    expect(mockDb.data.schools[0].notificationSettings).toEqual({});

    await api().put('/api/settings/notifications').send({ assessment_reminder: { push: false, email: false } });
    expect(mockDb.data.schools[0].notificationSettings.assessment_reminder).toEqual({ email: false });
  });
});

describe('GET normalises declared channels to booleans', () => {
  beforeEach(setup);

  test('a saved push:null reads back true, matching isEnabled()', async () => {
    mockDb.data.schools[0].notificationSettings = { behaviour_incident: { push: null } };
    const read = await api().get('/api/settings/notifications');
    expect(read.body.data.behaviour_incident.push).toBe(true);
  });

  test('a saved push:"false" reads back true', async () => {
    mockDb.data.schools[0].notificationSettings = { behaviour_incident: { push: 'false' } };
    const read = await api().get('/api/settings/notifications');
    expect(read.body.data.behaviour_incident.push).toBe(true);
  });

  test('a saved push:0 reads back true', async () => {
    mockDb.data.schools[0].notificationSettings = { behaviour_incident: { push: 0 } };
    const read = await api().get('/api/settings/notifications');
    expect(read.body.data.behaviour_incident.push).toBe(true);
  });

  test('a saved push:false reads back false — the only value that disables', async () => {
    mockDb.data.schools[0].notificationSettings = { behaviour_incident: { push: false } };
    const read = await api().get('/api/settings/notifications');
    expect(read.body.data.behaviour_incident.push).toBe(false);
  });

  test('only declared channels are normalised — frequency text is left alone', async () => {
    mockDb.data.schools[0].notificationSettings = { behaviour_incident: { frequency: 'daily_digest', push: null } };
    const read = await api().get('/api/settings/notifications');
    expect(read.body.data.behaviour_incident.frequency).toBe('daily_digest');
    expect(read.body.data.behaviour_incident.push).toBe(true);
  });

  test('the five non-push events never gain a push key in the merged response', async () => {
    const read = await api().get('/api/settings/notifications');
    for (const key of ['assessment_reminder', 'exam_results', 'welcome_user', 'role_changed', 'password_expiry']) {
      expect('push' in read.body.data[key]).toBe(false);
    }
  });
});

describe('the existing validation rules still hold with push in the mix', () => {
  beforeEach(setup);

  test('an unknown event key is not persisted', async () => {
    await api().put('/api/settings/notifications').send({ not_a_real_event: { push: false } });

    expect(mockDb.data.schools[0].notificationSettings).toEqual({});
  });

  test('a non-boolean push value is dropped, not coerced', async () => {
    await api().put('/api/settings/notifications').send({ new_message: { push: 'false' } });

    expect(mockDb.data.schools[0].notificationSettings).toEqual({});
  });

  test('an alwaysOn event is never stored as disabled', async () => {
    await api().put('/api/settings/notifications').send({
      council_safety_alert: { push: false, email: false },
    });

    const saved = mockDb.data.schools[0].notificationSettings;
    expect(saved.council_safety_alert).toBeUndefined();
  });

  test('frequency still round-trips alongside push', async () => {
    await api().put('/api/settings/notifications').send({
      invoice_due_soon: { push: false, frequency: 'daily_digest' },
    });

    expect(mockDb.data.schools[0].notificationSettings.invoice_due_soon)
      .toEqual({ push: false, frequency: 'daily_digest' });
  });
});
