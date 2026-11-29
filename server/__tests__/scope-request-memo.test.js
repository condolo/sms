'use strict';

const mockResolveTeacher = jest.fn();
const mockTenantModel = jest.fn();
const mockLoadAssigned = jest.fn();
const mockHasExplicitSubGrant = jest.fn();

jest.mock('../utils/resolveTeacher', () => ({ resolveTeacher: (...args) => mockResolveTeacher(...args) }));
jest.mock('../utils/tenant-model', () => ({
  tenantContext: req => ({ schoolId: req.jwtUser.schoolId }),
  tenantModel: (...args) => mockTenantModel(...args),
}));
jest.mock('../middleware/scopeMiddleware', () => ({ _loadAssigned: (...args) => mockLoadAssigned(...args) }));
jest.mock('../middleware/rbac', () => ({ hasExplicitSubGrant: (...args) => mockHasExplicitSubGrant(...args) }));

const ScopeEngine = require('../utils/scopeEngine');

const req = () => ({
  jwtUser: { userId: 'usr_teacher', schoolId: 'school_A', role: 'teacher', roles: ['teacher'] },
});

describe('request-local scope memoisation', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockHasExplicitSubGrant.mockResolvedValue(false);
    mockResolveTeacher.mockResolvedValue(null);
    mockLoadAssigned.mockResolvedValue({ classIds: ['cls_a'], subjectIds: ['sub_a'], streamIds: [] });
  });

  test('homeroom streams are resolved once even when attendance and roster both ask', async () => {
    mockResolveTeacher.mockResolvedValue({ id: 'tch_1' });
    mockTenantModel.mockReturnValue({
      find: () => ({ select: () => ({ lean: async () => [{ id: 'strm_a' }] }) }),
    });
    const request = req();
    const [a, b] = await Promise.all([
      ScopeEngine.resolveHomeroomStreamIds(request),
      ScopeEngine.resolveHomeroomStreamIds(request),
    ]);
    expect(a).toEqual(['strm_a']);
    expect(b).toEqual(['strm_a']);
    expect(mockResolveTeacher).toHaveBeenCalledTimes(1);
    expect(mockTenantModel).toHaveBeenCalledTimes(1);
  });

  test('attendance and assessment scope share one assignment load per request', async () => {
    const request = req();
    await ScopeEngine.resolveAttendanceScope(request);
    await ScopeEngine.resolveAssessmentScope(request);
    expect(mockLoadAssigned).toHaveBeenCalledTimes(1);
  });
});
