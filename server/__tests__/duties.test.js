/* server/utils/duties.js: whom the menu lets into a module without a tick (v5.345.0). */
'use strict';

const mockSteps = {};
jest.mock('../utils/workflow-config', () => ({
  getWorkflowConfig: jest.fn(async (_ctx, schoolId, key) => { if (mockSteps.fail) throw new Error('down'); return { steps: mockSteps[`${schoolId}:${key}`] ?? [] }; }),
  resolveStep: jest.fn(async (_ctx, _schoolId, step) => step.people.map(id => ({ id }))),
}));
const { dutiesOf } = require('../utils/duties');

beforeEach(() => { for (const k of Object.keys(mockSteps)) delete mockSteps[k]; });

test('only the named person, only for that module, only at that school', async () => {
  mockSteps['s1:behaviour_officer'] = [{ people: ['u1'] }];
  expect(await dutiesOf({}, 's1', 'u1')).toEqual(['behaviour']);
  expect(await dutiesOf({}, 's1', 'u2')).toEqual([]);
  expect(await dutiesOf({}, 's2', 'u1')).toEqual([]);
  expect(await dutiesOf({}, 's1', undefined)).toEqual([]);
});

test('when it cannot be found out, that is said, not taken for "no duty"', async () => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
  mockSteps.fail = true;
  expect(await dutiesOf({}, 's1', 'u1')).toBeUndefined();
});
