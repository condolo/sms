/* The PDF browser closes itself after five idle minutes, from a timer. Nothing
   awaits that timer, so anything it throws surfaces somewhere unrelated: in CI
   it failed an attendance test that happened to be running at the time. */
'use strict';

const mockLaunch = jest.fn();
jest.mock('puppeteer', () => ({ launch: (...args) => mockLaunch(...args) }));

async function idleCallbackFor(close) {
  const page = { setContent: async () => {}, pdf: async () => Buffer.from('%PDF'), close: async () => {} };
  mockLaunch.mockResolvedValue({ connected: true, once: () => {}, newPage: async () => page, close });
  jest.resetModules();
  const timers = jest.spyOn(global, 'setTimeout');
  await require('../utils/html-to-pdf').htmlToPdfBuffer('<html></html>');
  const idle = timers.mock.calls.find(([, ms]) => ms === 5 * 60_000);
  timers.mock.results.forEach(r => clearTimeout(r.value));
  expect(idle).toBeDefined();
  return idle[0];
}

beforeEach(() => jest.spyOn(console, 'info').mockImplementation(() => {}));
afterEach(() => jest.restoreAllMocks());

test.each([
  ['closes normally', async () => {}],
  ['rejects', async () => { throw new Error('Connection closed'); }],
  ['throws at once', () => { throw new Error('Target closed'); }],
  ['returns nothing', () => undefined],
])('the idle close never throws when the browser %s', async (_name, impl) => {
  const close = jest.fn(impl);
  const idle = await idleCallbackFor(close);
  await expect(idle()).resolves.toBeUndefined();
  expect(close).toHaveBeenCalledTimes(1);
});
