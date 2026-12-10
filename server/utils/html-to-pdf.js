/* ============================================================
   Msingi — server-side HTML → PDF, via a single shared headless
   Chromium instance (Puppeteer).

   Why this exists: report-cards.js used to maintain TWO renderers for
   the same report (a native PDFKit one for downloads, an HTML one for
   the browser's own Print-to-PDF) — and they kept drifting apart
   (checkbox grid vs pills, "Total" vs "Total Incidents", a full-page
   cover vs a compact one, Arial vs embedded premium type), each time
   only noticed by someone comparing two actual downloaded files side
   by side. Printing the SAME HTML server-side, the same way a browser's
   own "Save as PDF" would, makes drift structurally impossible — there
   is only one renderer now, not two.

   Launch tiers (added after production downloads kept coming out in
   the OLD PDFKit layout while Print - the user's own browser rendering
   the same HTML - was correct): (1) full puppeteer, which works
   everywhere system Chrome libraries exist; (2) puppeteer-core +
   @sparticuz/chromium, a Chromium build that BUNDLES the shared
   libraries (libnss3, libatk, ...) minimal Linux hosts such as
   Render's native Node runtime do not provide - it extracts to /tmp
   on first use and needs no system Chrome at all; (3) the caller's
   PDFKit fallback. Tier 2 is what makes "the download is the print
   format" true on the production host, not only where Chrome launches.

   Resource posture (this school's host is a Render Starter plan — 0.5
   CPU / 512MB, already flagged elsewhere as tight): the browser is
   launched LAZILY, on first use, not at server startup, and closed
   again after IDLE_CLOSE_MS of no requests so it never sits in memory
   during the long stretches nobody is downloading a report card. A
   crashed/disconnected browser is relaunched automatically on the next
   call rather than left broken until a server restart.
   ============================================================ */
'use strict';

const IDLE_CLOSE_MS = 5 * 60_000; // close the browser after 5 min of no renders
const LAUNCH_ARGS = [
  // Render's container has no setuid sandbox available — same posture
  // the project's own SSG pre-render step (client/scripts/prerender.mjs)
  // already runs its build-time Puppeteer with implicitly (Render's
  // build containers have the identical constraint).
  '--no-sandbox',
  '--disable-setuid-sandbox',
  // Keeps memory down — this process never needs GPU rendering.
  '--disable-gpu',
  // /dev/shm is tiny (or absent) on many small containers; Chromium
  // falls back to disk instead of crashing on a full /dev/shm.
  '--disable-dev-shm-usage',
];

let _browserPromise = null;
let _idleTimer       = null;

function _scheduleIdleClose() {
  if (_idleTimer) clearTimeout(_idleTimer);
  _idleTimer = setTimeout(async () => {
    const browser = await _browserPromise?.catch(() => null);
    _browserPromise = null;
    // Nothing awaits this timer, so a throw here would surface as an
    // unhandled rejection somewhere unrelated.
    try { await browser?.close(); } catch { /* already gone */ }
  }, IDLE_CLOSE_MS);
  _idleTimer.unref?.(); // never keeps the process alive just for this
}

/* Race a promise against a hard budget. chromium.executablePath()
   (a ~73MB brotli extract) has no timeout of its own; without this a
   wedged extraction could hold a request open forever. The budget is
   generous - 240s for a cold extract+launch on a 0.5-CPU host - this
   bounds pathology, it is not a latency target. */
function _withBudget(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(label + " exceeded " + ms + "ms budget")), ms);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/* Can this binary actually execute on THIS host? The only reliable
   preflight: truncated extractions, missing shared libraries and
   wrong-arch binaries all pass existsSync checks and fail here,
   with the loader's own words in the message. */
function _probeChromiumBinary(binaryPath) {
  return new Promise((resolve) => {
    try {
      // eslint-disable-next-line global-require
      require('child_process').execFile(binaryPath, ['--version'], { timeout: 15_000 }, (err, _stdout, stderr) => {
        if (!err) resolve({ ok: true });
        else resolve({ ok: false, message: String(stderr || err.message || err).trim().slice(0, 300) });
      });
    } catch (e) {
      resolve({ ok: false, message: String(e.message || e) });
    }
  });
}

/* Where @sparticuz/chromium keeps its brotli archives. Resolved from
   the installed package itself, never a hard-coded node_modules path. */
function _sparticuzBinDir() {
  try {
    // eslint-disable-next-line global-require
    const main = require.resolve('@sparticuz/chromium');
    return require('path').join(require('path').dirname(main), '..', 'bin');
  } catch {
    return require('path').join(__dirname, '..', '..', 'node_modules', '@sparticuz', 'chromium', 'bin');
  }
}

/* Extract the bundled Amazon Linux 2023 runtime libraries
   (libnss3, libatk, libgbm, ...) and point the loader + fontconfig
   at them. executablePath() only does this itself when it detects
   an AWS Lambda-ish environment (AWS_EXECUTION_ENV et al in
   @sparticuz/chromium's helper) - Render's native Node runtime
   matches none of those, so without this step tier 2 launches an
   ELF whose libraries are still in the tarball: spawn exits
   instantly, every request silently degrades to PDFKit, and the
   download is the old layout again. That is not hypothetical - it
   is exactly the production failure this tier exists to close. */
async function _ensureBundledRuntimeLibs(chromiumModule) {
  const inflate = chromiumModule.inflate;
  if (typeof inflate !== 'function') throw new Error('@sparticuz/chromium inflate export unavailable');
  const out = await inflate(require('path').join(_sparticuzBinDir(), 'al2023.tar.br'));
  try {
    chromiumModule.setupLambdaEnvironment?.(require('path').join(out, 'lib'));
  } catch { /* env setup is best-effort; the probe below is the judge */ }
  return out;
}

/* Tier 2 - puppeteer-core driving @sparticuz/chromium's bundled
   build. chromium.args already carries the container-safe flags
   (--no-sandbox et al.); LAUNCH_ARGS is merged (deduped) on top so
   both tiers render with the same posture. executablePath() extracts
   the binary to /tmp on first use - on a 0.5-CPU starter instance that
   first extraction can take a while, which is why the launch timeout
   is generous; later launches reuse the extracted binary. */
async function _launchWithBundledChromium() {
  // eslint-disable-next-line global-require
  const chromiumModule = require('@sparticuz/chromium');
  // @sparticuz/chromium is ESM-first: its CJS entry exposes the
  // Chromium class as a default export, so requirers get a namespace
  // ({ default, inflate, ... }) whose own args/executablePath are
  // undefined. Unwrap it - without this, tier 2 would throw a
  // TypeError on every host and silently land on PDFKit, which is
  // the exact failure this tier exists to prevent.
  const chromium = chromiumModule.default ?? chromiumModule;
  // eslint-disable-next-line global-require
  const puppeteerCore = require('puppeteer-core');
  /* PDF printing needs no GPU/WebGL stack; disabling graphics mode
     also skips extracting the swiftshader bundle, keeping the /tmp
     extraction (and first-launch latency) as small as possible on a
     0.5-CPU starter instance. Setter, not a method, in v158. */
  try { chromium.setGraphicsMode = false; } catch { /* older/newer API - defaults are fine */ }
  let executablePath = await _withBudget(chromium.executablePath(), 240_000, 'bundled Chromium extraction');
  /* Point fontconfig + the loader at the bundled fonts/libs location
     even before extracting the libs: FONTCONFIG_PATH=/tmp/fonts is
     what makes the bundled fonts visible, and a not-yet-extracted
     LD_LIBRARY_PATH entry is ignored by the loader. */
  try {
    chromiumModule.setupLambdaEnvironment?.(require('path').join(require('os').tmpdir(), 'al2023', 'lib'));
  } catch { /* best-effort; probe below decides */ }
  let probe = await _probeChromiumBinary(executablePath);
  if (!probe.ok) {
    console.error('[html-to-pdf] bundled Chromium cannot execute yet (' + probe.message + ') - extracting bundled runtime libraries');
    await _ensureBundledRuntimeLibs(chromiumModule);
    probe = await _probeChromiumBinary(executablePath);
  }
  if (!probe.ok) {
    /* inflate() short-circuits on existsSync(output), and the binary
       is written by a plain createWriteStream - a process that died
       mid-extract (OOM during brotli decode, instance recycle) leaves
       a truncated ELF that every later boot would happily "reuse".
       Discard and re-extract exactly once. */
    console.error('[html-to-pdf] bundled Chromium still cannot execute (' + probe.message + ') - discarding binary and re-extracting once');
    try { require('fs').rmSync(executablePath, { force: true }); } catch { /* already gone */ }
    executablePath = await _withBudget(chromium.executablePath(), 240_000, 'bundled Chromium extraction');
    probe = await _probeChromiumBinary(executablePath);
  }
  if (!probe.ok) {
    throw new Error('bundled Chromium cannot execute on this host: ' + probe.message);
  }
  const browser = await _withBudget(puppeteerCore.launch({
    args: [...new Set([...(chromium.args || []), ...LAUNCH_ARGS])],
    executablePath,
    headless: chromium.headless ?? true,
    timeout: 120_000,
  }), 240_000, 'bundled Chromium launch');
  console.info('[html-to-pdf] Chromium launched via bundled @sparticuz/chromium (system Chrome unavailable on this host)');
  _watchDisconnect(browser);
  return browser;
}

/* Drop the cached browser the moment IT disconnects, so the next
   request relaunches instead of handing a corpse to newPage().
   Ownership-checked: a stale browser disconnecting after a relaunch
   must not clobber its successor's cache entry. */
function _watchDisconnect(browser) {
  if (!browser || typeof browser.once !== 'function') return;
  browser.once('disconnected', () => {
    const owned = _browserPromise;
    if (!owned) return;
    owned.catch(() => null).then((b) => { if (b === browser) _browserPromise = null; });
  });
}

/* Try the tiers in order; throw only when every Chromium path is dead,
   so htmlToPdfBufferOrFallback's caller-supplied PDFKit renderer is
   the last resort, not the second. PDF_RENDERER=pdfkit is the ops
   kill-switch: it skips Chromium entirely (e.g. if a launch tier ever
   misbehaves on a new host) and lands straight on the fallback. */
async function _launchBrowser() {
  if (process.env.PDF_RENDERER === 'pdfkit') {
    throw new Error('PDF_RENDERER=pdfkit - Chromium PDF rendering disabled by environment');
  }
  // Puppeteer is heavy (bundles Chromium) - required lazily so every
  // other route in this server that never renders a PDF never pays for
  // loading it.
  // eslint-disable-next-line global-require
  const puppeteer = require('puppeteer');
  try {
    const browser = await puppeteer.launch({ headless: true, args: LAUNCH_ARGS });
    console.info('[html-to-pdf] Chromium launched via puppeteer');
    _watchDisconnect(browser);
    return browser;
  } catch (err) {
    console.error('[html-to-pdf] System Puppeteer launch failed, trying bundled Chromium:', err.message);
    return _launchWithBundledChromium();
  }
}

async function _getBrowser() {
  /* Serialized relaunch: when a cached launch has failed, every
     concurrent waiter used to race to clear the cache and start its
     OWN launch - N waiters meant N simultaneous Chromiums on a
     0.5-CPU/512MB host (OOM), plus cache-pointer flapping. The loop
     makes waiters share one relaunch: whoever replaces the failed
     promise becomes the owner; everyone else awaits theirs. The
     attempt counter bounds the loop - a waiter that neither created
     the failed launch nor found a peer's replacement gives up after
     one shared retry instead of hammering launch forever, and the
     CREATOR of a failed launch always throws (its own request goes
     to the PDFKit fallback; the NEXT request retries cleanly). */
  let attempts = 0;
  for (;;) {
    let createdHere = false;
    if (!_browserPromise) {
      _browserPromise = _launchBrowser();
      createdHere = true;
    }
    const cached = _browserPromise;
    let launchError = null;
    const existing = await cached.catch((e) => { launchError = e; return null; });
    if (existing && existing.connected) return existing;
    if (_browserPromise === cached) _browserPromise = null;
    if (createdHere) throw launchError ?? new Error('Chromium launch failed');
    attempts++;
    if (attempts > 1) throw launchError ?? new Error('Chromium launch failed');
  }
}

/**
 * Render an HTML document to a PDF buffer, the same way a browser's own
 * "Print → Save as PDF" would — same page, same fonts, same CSS
 * @page/page-break rules the HTML renderers already write for exactly
 * this purpose (see report-layouts.js's @media print block).
 *
 * @param {string} html - a full HTML document (doctype through </html>)
 * @param {object} [opts]
 * @param {number} [opts.timeoutMs=20000] - page-load + render timeout
 * @returns {Promise<Buffer>}
 */
async function _renderWithBrowser(browser, html, timeoutMs) {
  let page = null;
  try {
    try {
      page = await browser.newPage();
    } catch (err) {
      /* Tagged so htmlToPdfBuffer can tell "the browser is dead"
         apart from "the document failed to render" - only the former
         deserves a relaunch-and-retry. */
      if (err && typeof err === 'object') err._htmlToPdfNewPage = true;
      throw err;
    }
    // networkidle0 - this document's <img> tags (school logo, student
    // photo, watermark) are real remote URLs; print must wait for them
    // to actually load, not just for the markup to parse.
    await page.setContent(html, { waitUntil: 'networkidle0', timeout: timeoutMs });
    const pdf = await page.pdf({
      // Every HTML layout already declares its own @page{margin:1.5cm;
      // size:A4} for exactly this purpose (printing from a real
      // browser) - preferCSSPageSize makes Puppeteer defer to that
      // instead of its own default format/margin, the same thing an
      // actual browser's Print dialog does. Omitting format/margin
      // here on purpose; setting either would silently override the
      // page's own @page rule instead of deferring to it.
      preferCSSPageSize: true,
      printBackground: true, // the HTML renderers rely on colored headers/pills/tables
      timeout: timeoutMs,
    });
    return Buffer.from(pdf);
  } finally {
    if (page) await page.close().catch(() => {});
    _scheduleIdleClose();
  }
}

async function htmlToPdfBuffer(html, { timeoutMs = 20_000 } = {}) {
  const browser = await _getBrowser();
  try {
    return await _renderWithBrowser(browser, html, timeoutMs);
  } catch (err) {
    if (!err || err._htmlToPdfNewPage !== true) throw err;
    /* The browser died between the cache check and newPage() (the
       classic OOM-kill window on a small instance): drop it from the
       cache if it is still the cached one, relaunch once, render
       once. A second failure propagates to the caller's fallback. */
    const cached = _browserPromise ? await _browserPromise.catch(() => null) : null;
    if (cached === browser) _browserPromise = null;
    const fresh = await _getBrowser();
    return _renderWithBrowser(fresh, html, timeoutMs);
  }
}

/**
 * Render HTML via Puppeteer, falling back to a caller-supplied PDFKit
 * renderer only if BOTH Chromium launch tiers fail (system Puppeteer,
 * then the bundled @sparticuz/chromium build - see _launchBrowser).
 * This is a real,
 * well-documented failure mode on some minimal Linux hosts (Render's
 * standard Node environment among them) — the downloaded Chromium
 * binary needs system shared libraries (libatk-1.0.so.0, libnss3.so,
 * etc.) the host doesn't provide, which `npm install` never catches
 * (the binary downloads fine; it just can't RUN), and which no launch
 * flag like --no-sandbox can work around — that flag addresses sandbox
 * permissions, not a missing shared library. Reported directly, from a
 * parent: "the report download feature is currently not working" —
 * exactly what a silent launch failure in production would look like.
 * A report-card download is business-critical; it must not hard-fail
 * just because the newer, visually-consistent renderer can't run on
 * this particular host — degrading to the older PDFKit design for
 * that one request is far better than a 500, and costs nothing on a
 * host where Puppeteer works fine (the fallback never fires there).
 *
 * @param {string} html
 * @param {() => Promise<Buffer>} fallbackFn - builds the same report via PDFKit
 * @returns {Promise<Buffer>}
 */
async function htmlToPdfBufferOrFallback(html, fallbackFn) {
  try {
    return await htmlToPdfBuffer(html);
  } catch (err) {
    console.error('[html-to-pdf] Puppeteer render failed — falling back to PDFKit:', err.message);
    return fallbackFn();
  }
}

/** Server shutdown hook — never leave a Chromium process orphaned. */
async function closeBrowser() {
  if (_idleTimer) clearTimeout(_idleTimer);
  const browser = await _browserPromise?.catch(() => null);
  _browserPromise = null;
  if (browser?.connected) await browser.close().catch(() => {});
}

/**
 * Merge several single-document PDF buffers (e.g. one per student from
 * htmlToPdfBuffer) into one PDF, in order — used by the bulk class
 * export, which used to build one shared PDFKit document page by page;
 * a browser-printed PDF is a finished document per call, so merging
 * afterwards (via pdf-lib, pure JS, no second browser involved) is the
 * equivalent for this renderer.
 *
 * @param {Buffer[]} buffers
 * @returns {Promise<Buffer>}
 */
async function mergePdfBuffers(buffers) {
  const { PDFDocument } = require('pdf-lib');
  const merged = await PDFDocument.create();
  for (const buf of buffers) {
    const src = await PDFDocument.load(buf);
    const pages = await merged.copyPages(src, src.getPageIndices());
    pages.forEach(p => merged.addPage(p));
  }
  return Buffer.from(await merged.save());
}

module.exports = { htmlToPdfBuffer, htmlToPdfBufferOrFallback, closeBrowser, mergePdfBuffers };
