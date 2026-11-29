'use strict';

const mockFindOne = jest.fn();
jest.mock('../utils/model', () => ({
  _model: jest.fn(() => ({ findOne: (...args) => ({ lean: () => mockFindOne(...args) }) })),
}));

const { _loadUserPerms, invalidatePermCache } = require('../middleware/rbac');

describe('per-user RBAC override negative cache', () => {
  beforeEach(() => {
    mockFindOne.mockReset();
    invalidatePermCache('school_cache');
  });

  test('a missing override is queried once until the school cache is invalidated', async () => {
    mockFindOne.mockResolvedValue(null);
    await expect(_loadUserPerms('school_cache', 'user_no_override')).resolves.toBeNull();
    await expect(_loadUserPerms('school_cache', 'user_no_override')).resolves.toBeNull();
    expect(mockFindOne).toHaveBeenCalledTimes(1);

    invalidatePermCache('school_cache');
    await expect(_loadUserPerms('school_cache', 'user_no_override')).resolves.toBeNull();
    expect(mockFindOne).toHaveBeenCalledTimes(2);
  });

  test('a newly created override is visible immediately after invalidation', async () => {
    mockFindOne.mockResolvedValueOnce(null).mockResolvedValueOnce({ permissions: { grades: ['read'] } });
    await expect(_loadUserPerms('school_cache', 'user_changed')).resolves.toBeNull();
    invalidatePermCache('school_cache');
    await expect(_loadUserPerms('school_cache', 'user_changed')).resolves.toEqual({ grades: ['read'] });
  });
});
