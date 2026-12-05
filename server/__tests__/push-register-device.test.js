/* ============================================================
   Tests — push.registerDevice()

   A device token belongs to a device, not an account. Three rules:
   1. A new token inserts exactly one row.
   2. A known token MOVES ownership to the caller instead of inserting.
   3. A duplicate-key race on insert (two concurrent registrations of the
      same fresh token) reuses the winning row instead of surfacing a 500.

   Regression guard: registering a second device for the same user must
   never rewrite the first device's row — that would silently deregister
   the user's other phone.

   Mongo and Firebase are mocked; no credentials or DB required.
   ============================================================ */
'use strict';

const mockUpdateOne = jest.fn();
const mockCreate = jest.fn();
const mockFindOneResults = [];

jest.mock('../utils/model', () => ({
  _model: jest.fn(() => ({
    findOne: jest.fn(() => ({
      lean: () => Promise.resolve(mockFindOneResults.length ? mockFindOneResults.shift() : null),
    })),
    create: (...args) => mockCreate(...args),
    updateOne: (...args) => mockUpdateOne(...args),
  })),
}));

jest.mock('../utils/firebase', () => ({
  getFirebaseAdmin: jest.fn(() => ({ messaging: () => ({ sendEachForMulticast: jest.fn() }) })),
  isFirebaseConfigured: jest.fn(() => true),
}));

jest.mock('../utils/demo', () => ({
  DEMO_SANDBOX: { ALLOW: 'allow', SUPPRESS: 'suppress', UNKNOWN: 'unknown' },
  demoSandboxVerdict: jest.fn().mockResolvedValue('allow'),
  demoSandboxAllows: jest.fn().mockResolvedValue(true),
  isDemoSchool: jest.fn().mockResolvedValue(false),
}));

const push = require('../utils/push');

beforeEach(() => {
  jest.clearAllMocks();
  mockFindOneResults.length = 0;
  mockCreate.mockResolvedValue({});
  mockUpdateOne.mockResolvedValue({ modifiedCount: 1 });
});

describe('registerDevice', () => {
  test('inserts one row for a token nobody has seen', async () => {
    mockFindOneResults.push(null);

    const id = await push.registerDevice({ userId: 'u1', schoolId: 's1', token: 'T1' });

    expect(id).toMatch(/^dev_/);
    expect(mockCreate).toHaveBeenCalledTimes(1);
    expect(mockCreate.mock.calls[0][0]).toMatchObject({ userId: 'u1', schoolId: 's1', token: 'T1' });
    expect(mockUpdateOne).not.toHaveBeenCalled();
  });

  test('a known token moves ownership instead of inserting a second row', async () => {
    mockFindOneResults.push({ id: 'dev_old', userId: 'u_old', schoolId: 's_old' });

    const id = await push.registerDevice({ userId: 'u_new', schoolId: 's_new', token: 'T1' });

    expect(id).toBe('dev_old');
    expect(mockCreate).not.toHaveBeenCalled();
    expect(mockUpdateOne).toHaveBeenCalledTimes(1);
    expect(mockUpdateOne.mock.calls[0][0]).toEqual({ id: 'dev_old' });
    expect(mockUpdateOne.mock.calls[0][1].$set).toMatchObject({ userId: 'u_new', schoolId: 's_new' });
  });

  test('a duplicate-key race on insert reuses the winning row', async () => {
    mockFindOneResults.push(null); // first lookup misses
    mockFindOneResults.push({ id: 'dev_winner', userId: 'u1', schoolId: 's1', token: 'T1' }); // retry finds the winner
    mockCreate.mockRejectedValueOnce(Object.assign(new Error('E11000 duplicate key'), { code: 11000 }));

    const id = await push.registerDevice({ userId: 'u1', schoolId: 's1', token: 'T1' });

    expect(id).toBe('dev_winner');
    expect(mockUpdateOne).toHaveBeenCalledTimes(1);
    expect(mockUpdateOne.mock.calls[0][0]).toEqual({ id: 'dev_winner' });
  });

  test('a second device for the same user never rewrites the first device row', async () => {
    mockFindOneResults.push(null); // new token, not a rotation of a known one

    const id = await push.registerDevice({ userId: 'u1', schoolId: 's1', token: 'T2' });

    expect(id).toMatch(/^dev_/);
    expect(mockCreate).toHaveBeenCalledTimes(1);
    expect(mockUpdateOne).not.toHaveBeenCalled();
  });

  test('a non-duplicate insert failure still throws', async () => {
    mockFindOneResults.push(null);
    mockCreate.mockRejectedValueOnce(new Error('connection lost'));

    await expect(
      push.registerDevice({ userId: 'u1', schoolId: 's1', token: 'T1' })
    ).rejects.toThrow('connection lost');
  });
});
