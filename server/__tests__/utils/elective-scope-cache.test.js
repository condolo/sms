'use strict';

// Regression: cache a Promise, not the Mongoose Query. A Query can only be
// awaited once; POST /indicator-marks/definitions calls isInCurriculum() then
// _indicatorManageDenial(), and /assessment/marks/bulk calls isElective()
// twice for the same pair. Awaiting a cached Query a second time threw
// "Query was already executed" and surfaced as HTTP 500.

let used = false;
const mockTenantModel = {
  findOne: () => ({
    select: () => ({
      lean: () => ({
        then(onFulfilled, onRejected) {
          if (used) return Promise.reject(new Error('Query was already executed')).then(onFulfilled, onRejected);
          used = true;
          return Promise.resolve({ id: 'cs_1', isCompulsoryForClass: false }).then(onFulfilled, onRejected);
        },
      }),
    }),
  }),
};

jest.mock('../../utils/tenant-model', () => ({
  tenantModel: () => mockTenantModel,
  tenantContext: () => ({ schoolId: 'school_A' }),
}));

const { isElective } = require('../../utils/elective-scope');

test('the same request can evaluate the same class/subject twice', async () => {
  used = false;
  const req = { jwtUser: { userId: 'u1', schoolId: 'school_A' } };
  await expect(isElective(req, 'c9', 'french')).resolves.toBe(true);
  await expect(isElective(req, 'c9', 'french')).resolves.toBe(true);
});
