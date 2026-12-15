/* ============================================================
   backup-cron — refuses to write plaintext when the key is unset

   Security audit 2026-12 (P0-3): BACKUP_ENCRYPTION_KEY unset used to
   degrade silently — a console.warn and then plaintext .ndjson.gz of
   every tenant's full PII (names, DOBs, guardian contacts, medical
   notes, invoices) to S3 or Render's ephemeral disk. .env.example
   calls the key "REQUIRED for KDPA §41" and the S3 vars "REQUIRED for
   production" — the cron now REFUSES to run plaintext unless
   BACKUP_ALLOW_PLAINTEXT=true is set deliberately (local dev).

   Modules mocked; fs/os real (temp BACKUP_DIR).
   ============================================================ */
'use strict';

const os   = require('os');
const path = require('path');
const fs   = require('fs');

const TMP_BACKUP_DIR = path.join(os.tmpdir(), 'msingi-backup-cron-test-' + Date.now());
process.env.BACKUP_DIR = TMP_BACKUP_DIR;

let mockSchools = [];
let mockLogs = { create: jest.fn(async () => ({})) };

jest.mock('../utils/model', () => ({
  _model: jest.fn((c) => {
    if (c === 'schools') {
      return { find: () => ({ lean: () => Promise.resolve(mockSchools) }) };
    }
    if (c === 'backup_logs') {
      return {
        create:  (...a) => mockLogs.create(...a),
        findOne: () => ({ sort: () => ({ lean: () => Promise.resolve(null) }) }),
      };
    }
    return {};
  }),
}));

jest.mock('../utils/backupEncrypt', () => ({ encryptReady: jest.fn() }));
jest.mock('../utils/platform-alerting', () => ({
  notifyPlatformBackup: jest.fn(() => Promise.resolve(true)),
}));
jest.mock('../utils/backupStorage', () => ({
  storageReady: jest.fn(() => false),
  uploadBackup: jest.fn(),
  listBackups:  jest.fn(() => Promise.resolve([])),
  deleteBackup: jest.fn(() => Promise.resolve()),
}));
jest.mock('../utils/school-backup', () => ({
  FORMAT: 'ndjson-1',
  /* Writes the tmp file for real so the cron's copyFileSync succeeds and
     the success-path log row (encrypted/filename/storageRef) is what
     gets asserted — not the failure row. */
  writeBackupFile: jest.fn(async (_db, _school, tmp) => {
    require('fs').writeFileSync(tmp, 'backup-payload');
    return { total: 5, stats: { users: 2 }, bytes: 14 };
  }),
  verifyBackupFile: jest.fn(async () => {}),
}));

const { runNightlyBackup } = require('../utils/backup-cron');
const { encryptReady }     = require('../utils/backupEncrypt');
const { writeBackupFile }  = require('../utils/school-backup');
const { notifyPlatformBackup } = require('../utils/platform-alerting');

beforeEach(() => {
  jest.clearAllMocks();
  mockSchools = [{ id: 'sch_1', _id: 'oid_1', name: 'Demo School' }];
  mockLogs = { create: jest.fn(async () => ({})) };
  delete process.env.BACKUP_ALLOW_PLAINTEXT;
});

afterAll(() => {
  try { fs.rmSync(TMP_BACKUP_DIR, { recursive: true, force: true }); } catch (_) { /* best effort */ }
});

describe('runNightlyBackup — plaintext refusal (P0-3)', () => {
  test('with no encryption key the cron REFUSES to run — no file, no log row', async () => {
    encryptReady.mockReturnValue(false);
    await runNightlyBackup();
    expect(writeBackupFile).not.toHaveBeenCalled();
    expect(mockLogs.create).not.toHaveBeenCalled();
    /* A refusal is a red night for the operator, not a hidden console line. */
    expect(notifyPlatformBackup).toHaveBeenCalledTimes(1);
    expect(notifyPlatformBackup.mock.calls[0][0]).toMatchObject({ kind: 'refused' });
  });

  test('BACKUP_ALLOW_PLAINTEXT=true is the deliberate escape hatch — the run proceeds in plaintext', async () => {
    encryptReady.mockReturnValue(false);
    process.env.BACKUP_ALLOW_PLAINTEXT = 'true';
    await runNightlyBackup();
    expect(writeBackupFile).toHaveBeenCalledTimes(1);
    expect(mockLogs.create).toHaveBeenCalledTimes(1);
    expect(mockLogs.create.mock.calls[0][0]).toMatchObject({ encrypted: false, source: 'cron' });
    expect(notifyPlatformBackup).not.toHaveBeenCalled();
  });

  test('with a valid key the run encrypts (.enc filename, encrypted:true)', async () => {
    encryptReady.mockReturnValue(true);
    await runNightlyBackup();
    expect(writeBackupFile).toHaveBeenCalledTimes(1);
    const log = mockLogs.create.mock.calls[0][0];
    expect(log.encrypted).toBe(true);
    expect(log.filename).toMatch(/\.enc$/);
    expect(notifyPlatformBackup).not.toHaveBeenCalled();
  });

  test('one failing school produces one digest email with its error', async () => {
    encryptReady.mockReturnValue(true);
    mockSchools = [
      { id: 'sch_1', _id: 'oid_1', name: 'Demo School' },
      { id: 'sch_2', _id: 'oid_2', name: 'Second School' },
    ];
    writeBackupFile.mockRejectedValueOnce(new Error('disk full'));

    await runNightlyBackup();

    expect(notifyPlatformBackup).toHaveBeenCalledTimes(1);
    expect(notifyPlatformBackup.mock.calls[0][0]).toMatchObject({
      kind: 'failed',
      succeeded: 1,
      total: 2,
      failures: [{ schoolId: 'sch_1', schoolName: 'Demo School', error: 'disk full' }],
    });
  });
});
