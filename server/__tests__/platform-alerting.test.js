/* ============================================================
   platform-alerting - the security/backup events that must reach the
   operator inbox.

   Security audit 2026-12: a lockout was emailed to the SCHOOL's admins
   only, and a refused or failed nightly backup was emailed to nobody -
   a console line was the entire record. These tests pin the delivery,
   the volume caps and the loud failure when nothing can be sent.
   ============================================================ */
'use strict';

jest.mock('../utils/email', () => ({
  sendPlatformSecurityAlert: jest.fn(),
  sendPlatformBackupAlert: jest.fn(),
}));
jest.mock('../utils/error-alerts', () => ({ recipients: jest.fn() }));

const email = require('../utils/email');
const errorAlerts = require('../utils/error-alerts');
const alerting = require('../utils/platform-alerting');

const tier = (threshold, label) => ({ threshold, label: label || String(threshold) });
const lockout = (over = {}) => ({
  schoolId: 'sch_a',
  schoolName: 'School A',
  loginId: 'user@example.com',
  count: 30,
  tier: tier(30, '24 hours'),
  ip: '203.0.113.9',
  ...over,
});

beforeEach(() => {
  jest.clearAllMocks();
  alerting._resetForTests();
  errorAlerts.recipients.mockResolvedValue(['ops@example.test']);
  email.sendPlatformSecurityAlert.mockResolvedValue(true);
  email.sendPlatformBackupAlert.mockResolvedValue(true);
});

describe('notifyPlatformSecurity', () => {
  test('a 5-failure lockout stays out of the platform inbox', async () => {
    const sent = await alerting.notifyPlatformSecurity(lockout({ count: 5, tier: tier(5, '1 minute') }));

    expect(sent).toBe(false);
    expect(email.sendPlatformSecurityAlert).not.toHaveBeenCalled();
  });

  test('a 30-failure lockout emails the resolved platform recipients', async () => {
    const sent = await alerting.notifyPlatformSecurity(lockout());

    expect(sent).toBe(true);
    expect(email.sendPlatformSecurityAlert).toHaveBeenCalledTimes(1);
    expect(email.sendPlatformSecurityAlert.mock.calls[0][0]).toMatchObject({
      to: ['ops@example.test'],
      schoolId: 'sch_a',
      schoolName: 'School A',
      loginId: 'user@example.com',
      count: 30,
      lockLabel: '24 hours',
    });
  });

  test('the same account is not emailed twice inside the window', async () => {
    await alerting.notifyPlatformSecurity(lockout());
    const second = await alerting.notifyPlatformSecurity(lockout({ count: 40, tier: tier(30, '24 hours') }));

    expect(second).toBe(false);
    expect(email.sendPlatformSecurityAlert).toHaveBeenCalledTimes(1);
  });

  test('a different account still alerts', async () => {
    await alerting.notifyPlatformSecurity(lockout());
    await alerting.notifyPlatformSecurity(lockout({ loginId: 'other@example.com' }));

    expect(email.sendPlatformSecurityAlert).toHaveBeenCalledTimes(2);
  });

  test('a failed send does not consume the account window', async () => {
    email.sendPlatformSecurityAlert
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);

    expect(await alerting.notifyPlatformSecurity(lockout())).toBe(false);
    expect(await alerting.notifyPlatformSecurity(lockout())).toBe(true);
    expect(email.sendPlatformSecurityAlert).toHaveBeenCalledTimes(2);
  });

  test('no configured recipient is logged loudly and reported unsent', async () => {
    errorAlerts.recipients.mockResolvedValue([]);
    const errors = [];
    const spy = jest.spyOn(console, 'error').mockImplementation((...a) => errors.push(a.join(' ')));

    const sent = await alerting.notifyPlatformSecurity(lockout());
    spy.mockRestore();

    expect(sent).toBe(false);
    expect(email.sendPlatformSecurityAlert).not.toHaveBeenCalled();
    expect(errors.join('\n')).toContain('no platform alert recipient');
  });

  test('the hourly cap stops the eleventh distinct account and says so', async () => {
    const warns = [];
    const spy = jest.spyOn(console, 'warn').mockImplementation((...a) => warns.push(a.join(' ')));

    for (let i = 0; i < 11; i++) {
      await alerting.notifyPlatformSecurity(lockout({ loginId: `user${i}@example.com` }));
    }
    spy.mockRestore();

    expect(email.sendPlatformSecurityAlert).toHaveBeenCalledTimes(10);
    expect(warns.join('\n')).toContain('hourly cap (10)');
    // Render logs are not an inbox: the account is masked there.
    expect(warns.join('\n')).toContain('u***@example.com');
    expect(warns.join('\n')).not.toContain('user10@example.com');
  });

  test('a non-numeric window falls back to the default instead of silencing the account forever', async () => {
    const savedEnv = process.env.SECURITY_ALERT_ACCOUNT_WINDOW_MS;
    const savedNow = Date.now;
    let now = savedNow();
    process.env.SECURITY_ALERT_ACCOUNT_WINDOW_MS = '30 minutes';

    const errors = [];
    const errSpy = jest.spyOn(console, 'error').mockImplementation((...a) => errors.push(a.join(' ')));
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);

    let fresh;
    jest.isolateModules(() => { fresh = require('../utils/platform-alerting'); });
    fresh._resetForTests();

    expect(await fresh.notifyPlatformSecurity(lockout())).toBe(true);
    now += 31 * 60 * 1000;
    expect(await fresh.notifyPlatformSecurity(lockout())).toBe(true);

    nowSpy.mockRestore();
    errSpy.mockRestore();
    if (savedEnv === undefined) delete process.env.SECURITY_ALERT_ACCOUNT_WINDOW_MS;
    else process.env.SECURITY_ALERT_ACCOUNT_WINDOW_MS = savedEnv;

    expect(errors.join('\n')).toContain('not a usable number');
  });

  test('ERROR_ALERTS_ENABLED=0 mutes platform alerts too', async () => {
    process.env.ERROR_ALERTS_ENABLED = '0';
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    alerting._resetForTests();

    const sent = await alerting.notifyPlatformSecurity(lockout());

    warnSpy.mockRestore();
    delete process.env.ERROR_ALERTS_ENABLED;

    expect(sent).toBe(false);
    expect(email.sendPlatformSecurityAlert).not.toHaveBeenCalled();
  });

  test('a recipient lookup failure is caught, not thrown', async () => {
    errorAlerts.recipients.mockRejectedValue(new Error('mongo down'));
    const spy = jest.spyOn(console, 'error').mockImplementation(() => {});

    const sent = await alerting.notifyPlatformSecurity(lockout());
    spy.mockRestore();

    expect(sent).toBe(false);
    expect(email.sendPlatformSecurityAlert).not.toHaveBeenCalled();
  });
});

describe('notifyPlatformBackup', () => {
  test('sends one digest with the failing schools and the run totals', async () => {
    const sent = await alerting.notifyPlatformBackup({
      kind: 'failed',
      succeeded: 3,
      total: 4,
      storage: 'cloud',
      failures: [{ schoolId: 'sch_b', schoolName: 'School B', error: 'upload refused' }],
    });

    expect(sent).toBe(true);
    expect(email.sendPlatformBackupAlert).toHaveBeenCalledTimes(1);
    expect(email.sendPlatformBackupAlert.mock.calls[0][0]).toMatchObject({
      to: ['ops@example.test'],
      kind: 'failed',
      succeeded: 3,
      total: 4,
      failures: [{ schoolName: 'School B', error: 'upload refused' }],
    });
  });

  test('a refused run is emailed too', async () => {
    await alerting.notifyPlatformBackup({
      kind: 'refused',
      reason: 'BACKUP_ENCRYPTION_KEY is not set',
      storage: 'local',
    });

    expect(email.sendPlatformBackupAlert).toHaveBeenCalledTimes(1);
    expect(email.sendPlatformBackupAlert.mock.calls[0][0]).toMatchObject({ kind: 'refused' });
  });
});
