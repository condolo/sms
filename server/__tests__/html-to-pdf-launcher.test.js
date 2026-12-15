/* ============================================================
   server/utils/html-to-pdf.js - Chromium launch tiers

   WHY THIS EXISTS
   ---------------
   Report downloads must be the PRINT format: the same HTML the
   browser renders for Print, printed server-side. The only way that
   broke in production was infrastructure, not layout code - on
   Render's native Node runtime the downloaded Chrome either was not
   findable ("Could not find Chrome", confirmed in the server log) or
   could not launch for want of system shared libraries - so every
   download silently used the caller-supplied PDFKit fallback, a
   visibly different document from Print. Parents/schools compared
   the two and (correctly) reported they did not match.

   The launcher now tries, in order:
     1. full puppeteer (dev machines, hosts with system Chrome libs)
     2. puppeteer-core + @sparticuz/chromium (bundled Chromium;
        probe-executes the binary, extracts the bundled al2023
        runtime libraries + loader/fontconfig env only if the probe
        fails, discards-and-re-extracts a binary that still cannot
        execute - works where tier 1 cannot launch at all)
     3. throw -> htmlToPdfBufferOrFallback's PDFKit renderer

   Cross-model adversarial review (cycle 1) additionally pinned:
     - @sparticuz/chromium only extracts its bundled al2023 libraries
       when it detects an AWS Lambda-ish environment; Render matches
       none of those signals, so tier 2 must extract them itself and
       PROVE the binary runs (--version probe) before launching
     - concurrent waiters on a failed launch must share ONE relaunch,
       never race N launches (OOM on a 0.5-CPU/512MB host)
     - a browser that disconnects must drop out of the cache, and a
       newPage() failure must relaunch-and-retry exactly once instead
       of degrading that request to PDFKit
     - executablePath() extraction is budget-bounded (it has no
       timeout of its own), and a truncated extraction (inflate
       short-circuits on existsSync) is discarded and re-extracted

   These tests mock every launcher (no real Chromium - the suite must
   stay fast and must pass on machines, like this Windows dev box,
   where the @sparticuz/chromium Linux binary cannot run for real).
   What is pinned is the SELECTION and failure behaviour: a tier
   error falls through to the next tier, a failed launch is never
   cached as a live browser, concurrent failures relaunch once, and
   the PDFKit fallback fires only when Chromium is truly unavailable
   (or PDF_RENDERER=pdfkit forces it).
   ============================================================ */
'use strict';

const mockPuppeteerLaunch = jest.fn();
const mockCoreLaunch = jest.fn();
const mockExecutablePath = jest.fn();
const mockInflate = jest.fn();
const mockSetupLambdaEnv = jest.fn();
const mockExecFile = jest.fn();

jest.mock('puppeteer', () => ({ launch: (...args) => mockPuppeteerLaunch(...args) }));
jest.mock('puppeteer-core', () => ({ launch: (...args) => mockCoreLaunch(...args) }));
jest.mock('child_process', () => ({
  ...jest.requireActual('child_process'),
  execFile: (...args) => mockExecFile(...args),
}));
/* Real shape (verified against the installed @sparticuz/chromium
   v158): an ESM-first package whose CJS entry is a namespace with
   the Chromium class under `default`, plus named inflate /
   setupLambdaEnvironment exports. The mock mirrors that so the
   unwrap in _launchWithBundledChromium is what tests exercise. */
jest.mock('@sparticuz/chromium', () => ({
  __esModule: true,
  default: {
    args: ['--sparticuz-arg', '--disable-dev-shm-usage'],
    executablePath: (...args) => mockExecutablePath(...args),
  },
  inflate: (...args) => mockInflate(...args),
  setupLambdaEnvironment: (...args) => mockSetupLambdaEnv(...args),
}));

function fakePage() {
  return {
    setContent: jest.fn().mockResolvedValue(undefined),
    pdf: jest.fn().mockResolvedValue(Buffer.from('%PDF-1.4 fake-print-render')),
    close: jest.fn().mockResolvedValue(undefined),
  };
}

function fakeBrowser(opts) {
  const o = opts || {};
  const page = fakePage();
  return {
    connected: true,
    once: jest.fn(),
    newPage: o.newPage || jest.fn().mockResolvedValue(page),
    close: jest.fn().mockResolvedValue(undefined),
    _page: page,
  };
}

function loadModule() {
  jest.resetModules();
  /* eslint-disable-next-line global-require */
  return require('../utils/html-to-pdf');
}

const HTML = '<!doctype html><html><body><h1>Report Card</h1></body></html>';
const LOAD_ERR = new Error('error while loading shared libraries: libnss3.so: cannot open shared object file');

beforeEach(() => {
  jest.resetAllMocks();
  delete process.env.PDF_RENDERER;
  jest.spyOn(console, 'info').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  mockExecutablePath.mockResolvedValue('/tmp/sparticuz-chromium/chrome');
  mockInflate.mockResolvedValue('/tmp/al2023');
  mockExecFile.mockImplementation((_file, _args, _opts, cb) => cb(null, 'Google Chrome 149.0.7827.22', ''));
});

afterEach(() => {
  jest.restoreAllMocks();
  delete process.env.PDF_RENDERER;
});

describe('html-to-pdf Chromium launch tiers', () => {
  test('tier 1: system Puppeteer launches - bundled Chromium is never touched', async () => {
    const browser = fakeBrowser();
    mockPuppeteerLaunch.mockResolvedValueOnce(browser);
    const mod = loadModule();

    const pdf = await mod.htmlToPdfBuffer(HTML);

    expect(pdf.toString()).toContain('%PDF-1.4 fake-print-render');
    expect(mockPuppeteerLaunch).toHaveBeenCalledTimes(1);
    expect(mockPuppeteerLaunch.mock.calls[0][0]).toMatchObject({ headless: true });
    expect(mockPuppeteerLaunch.mock.calls[0][0].args).toContain('--no-sandbox');
    expect(mockCoreLaunch).not.toHaveBeenCalled();
    expect(mockExecutablePath).not.toHaveBeenCalled();
    /* The disconnect watch is armed on the cached browser. */
    expect(browser.once).toHaveBeenCalledWith('disconnected', expect.any(Function));
  });

  test('tier 2: system Puppeteer cannot launch (the Render failure) - bundled Chromium renders the same HTML', async () => {
    mockPuppeteerLaunch.mockRejectedValueOnce(new Error('Could not find Chrome (ver. 149.0.7827.22)'));
    mockCoreLaunch.mockResolvedValueOnce(fakeBrowser());
    const mod = loadModule();

    const pdf = await mod.htmlToPdfBuffer(HTML);

    expect(pdf.toString()).toContain('%PDF-1.4 fake-print-render');
    expect(mockExecutablePath).toHaveBeenCalledTimes(1);
    /* Probe passed first try (system libs present): no al2023
       extraction needed, but the font/loader env is still pointed
       at the bundled locations. */
    expect(mockInflate).not.toHaveBeenCalled();
    expect(mockSetupLambdaEnv).toHaveBeenCalledTimes(1);
    expect(mockCoreLaunch).toHaveBeenCalledTimes(1);
    const launchOpts = mockCoreLaunch.mock.calls[0][0];
    expect(launchOpts.executablePath).toBe('/tmp/sparticuz-chromium/chrome');
    /* Bundled args AND our container args, deduped - never one
       without the other. */
    expect(launchOpts.args).toContain('--sparticuz-arg');
    expect(launchOpts.args).toContain('--no-sandbox');
    expect(new Set(launchOpts.args).size).toBe(launchOpts.args.length);
  });

  test('tier 2 probe fails (missing shared libs): bundled runtime libraries are extracted, then it launches', async () => {
    mockPuppeteerLaunch.mockRejectedValueOnce(new Error('Could not find Chrome'));
    mockCoreLaunch.mockResolvedValueOnce(fakeBrowser());
    /* First --version probe: the loader cannot find libnss3. After
       the al2023 extraction the same probe passes - exactly the
       Render native-runtime situation, where executablePath() alone
       extracts NO libraries (its AL2023 detection is AWS-only). */
    let probes = 0;
    mockExecFile.mockImplementation((_f, _a, _o, cb) => {
      probes++;
      if (probes === 1) cb(LOAD_ERR, '', LOAD_ERR.message);
      else cb(null, 'Google Chrome 149.0.7827.22', '');
    });
    const mod = loadModule();

    const pdf = await mod.htmlToPdfBuffer(HTML);

    expect(pdf.toString()).toContain('%PDF-1.4 fake-print-render');
    expect(mockInflate).toHaveBeenCalledTimes(1);
    expect(String(mockInflate.mock.calls[0][0])).toMatch(/al2023\.tar\.br$/);
    /* setupLambdaEnvironment runs twice: once after extraction of
       the binary (font/loader pointing), once after the libs. */
    expect(mockSetupLambdaEnv).toHaveBeenCalledTimes(2);
    expect(String(mockSetupLambdaEnv.mock.calls[1][0])).toMatch(/al2023[\\/]lib$/);
    expect(mockCoreLaunch).toHaveBeenCalledTimes(1);
  });

  test('tier 2 binary can never execute (truncated extraction): re-extracts once, then the PDFKit fallback serves', async () => {
    mockPuppeteerLaunch.mockRejectedValueOnce(new Error('Could not find Chrome'));
    mockExecFile.mockImplementation((_f, _a, _o, cb) => cb(LOAD_ERR, '', LOAD_ERR.message));
    const mod = loadModule();
    const fallbackFn = jest.fn().mockResolvedValue(Buffer.from('%PDF-1.4 pdfkit-fallback'));

    const pdf = await mod.htmlToPdfBufferOrFallback(HTML, fallbackFn);

    expect(pdf.toString()).toContain('pdfkit-fallback');
    expect(fallbackFn).toHaveBeenCalledTimes(1);
    /* executablePath ran twice: initial extract + the discard-and-
       re-extract after the second failed probe. inflate's existsSync
       short-circuit must not pin a truncated binary forever. */
    expect(mockExecutablePath).toHaveBeenCalledTimes(2);
    expect(mockInflate).toHaveBeenCalledTimes(1);
    expect(mockCoreLaunch).not.toHaveBeenCalled();
  });

  test('tier 2 unavailable too: htmlToPdfBuffer rejects, OrFallback serves the PDFKit document', async () => {
    mockPuppeteerLaunch.mockRejectedValueOnce(new Error('Could not find Chrome'));
    /* @sparticuz/chromium on an unsupported platform (e.g. this Windows
       dev box) throws from executablePath() - the realistic tier-2
       failure. */
    mockExecutablePath.mockRejectedValueOnce(new Error('Unsupported platform'));
    const mod = loadModule();
    const fallbackFn = jest.fn().mockResolvedValue(Buffer.from('%PDF-1.4 pdfkit-fallback'));

    const pdf = await mod.htmlToPdfBufferOrFallback(HTML, fallbackFn);

    expect(pdf.toString()).toContain('pdfkit-fallback');
    expect(fallbackFn).toHaveBeenCalledTimes(1);
    expect(mockCoreLaunch).not.toHaveBeenCalled();
  });

  test('PDF_RENDERER=pdfkit: Chromium is skipped entirely and the fallback serves the request', async () => {
    process.env.PDF_RENDERER = 'pdfkit';
    const mod = loadModule();
    const fallbackFn = jest.fn().mockResolvedValue(Buffer.from('%PDF-1.4 pdfkit-fallback'));

    const pdf = await mod.htmlToPdfBufferOrFallback(HTML, fallbackFn);

    expect(pdf.toString()).toContain('pdfkit-fallback');
    expect(mockPuppeteerLaunch).not.toHaveBeenCalled();
    expect(mockCoreLaunch).not.toHaveBeenCalled();
    expect(mockExecutablePath).not.toHaveBeenCalled();
  });

  test('a failed launch is not cached as a dead browser: the next call retries tier 1', async () => {
    mockPuppeteerLaunch
      .mockRejectedValueOnce(new Error('Could not find Chrome'))
      .mockResolvedValueOnce(fakeBrowser());
    mockExecutablePath.mockRejectedValueOnce(new Error('Unsupported platform'));
    const mod = loadModule();

    await expect(mod.htmlToPdfBuffer(HTML)).rejects.toThrow(/Unsupported platform/);
    const pdf = await mod.htmlToPdfBuffer(HTML);

    expect(pdf.toString()).toContain('%PDF-1.4 fake-print-render');
    expect(mockPuppeteerLaunch).toHaveBeenCalledTimes(2);
  });

  test('concurrent waiters on a failed launch share ONE relaunch - no launch storm', async () => {
    /* The adversarial-review simulation: two requests suspended on a
       rejecting launch must not each spawn their own Chromium (OOM
       on a 512MB host). The creator throws; the waiter shares the
       single relaunch and succeeds. Total tier-1 launches: 2. */
    mockPuppeteerLaunch
      .mockRejectedValueOnce(new Error('Could not find Chrome'))
      .mockResolvedValueOnce(fakeBrowser());
    mockExecutablePath.mockRejectedValueOnce(new Error('Unsupported platform'));
    const mod = loadModule();

    const results = await Promise.allSettled([mod.htmlToPdfBuffer(HTML), mod.htmlToPdfBuffer(HTML)]);

    expect(mockPuppeteerLaunch).toHaveBeenCalledTimes(2);
    const fulfilled = results.filter(r => r.status === 'fulfilled');
    const rejected = results.filter(r => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(fulfilled[0].value.toString()).toContain('%PDF-1.4 fake-print-render');
  });

  test('a browser that dies before newPage() is dropped, relaunched once, and the render still succeeds', async () => {
    const dead = fakeBrowser({ newPage: jest.fn().mockRejectedValue(new Error('Protocol error: Connection closed')) });
    const good = fakeBrowser();
    mockPuppeteerLaunch.mockResolvedValueOnce(dead).mockResolvedValueOnce(good);
    const mod = loadModule();

    const pdf = await mod.htmlToPdfBuffer(HTML);

    expect(pdf.toString()).toContain('%PDF-1.4 fake-print-render');
    expect(mockPuppeteerLaunch).toHaveBeenCalledTimes(2);
    expect(good._page.pdf).toHaveBeenCalledTimes(1);
  });

  test('a disconnect event drops the cached browser so the next request relaunches', async () => {
    const first = fakeBrowser();
    const second = fakeBrowser();
    mockPuppeteerLaunch.mockResolvedValueOnce(first).mockResolvedValueOnce(second);
    const mod = loadModule();

    await mod.htmlToPdfBuffer(HTML);
    const handler = first.once.mock.calls.find(c => c[0] === 'disconnected')[1];
    handler();
    /* The ownership check resolves on a microtask. */
    await new Promise(r => setImmediate(r));
    await mod.htmlToPdfBuffer(HTML);

    expect(mockPuppeteerLaunch).toHaveBeenCalledTimes(2);
  });
});