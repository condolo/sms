/* ============================================================
   scripts/ui-review-smtp-panel.js — real-browser evidence for the
   Settings → School → Email & Custom SMTP panel (v5.297.3)

   Boots the REAL server on an in-memory MongoDB (demo tenant seeded),
   drives the PRODUCTION client build in headless Chrome, and captures
   the SMTP panel in each of its states:

     A. no SMTP of its own          → platform sender + daily allowance
     B. custom SMTP enabled, failed → red "sends blocked" banner
     C. custom SMTP enabled, healthy → green "Custom SMTP active"

   each at a wide viewport (1280) and a narrow one (390, iPhone-class),
   and records measured DOM facts (overflow, clipping, badge text,
   computed colours) rather than impressions.

   Screenshots land in test-results/ui-review-smtp/.
   A machine-readable report is written to
   test-results/ui-review-smtp/report.json.

   Run:  node scripts/ui-review-smtp-panel.js
   ============================================================ */
'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
const puppeteer = require('puppeteer');
const { MongoMemoryServer } = require('mongodb-memory-server');

const ROOT = path.join(__dirname, '..');
const PORT = 3137;
const BASE = `http://127.0.0.1:${PORT}`;
const SLUG = 'demo';
const OUT_DIR = path.join(ROOT, 'test-results', 'ui-review-smtp');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* Reads the SMTP card's real state out of the live DOM. */
async function readPanel(page) {
  return await page.evaluate(() => {
    const heading = [...document.querySelectorAll('h3')]
      .find((h) => /Email & Custom SMTP/i.test(h.textContent || ''));
    if (!heading) return { found: false };
    const card = heading.closest('div.rounded-xl') || heading.parentElement;
    const rect = card.getBoundingClientRect();
    const cs = getComputedStyle(card);

    /* The status badge is the pill in the card header. */
    const badge = heading.parentElement.parentElement
      && [...heading.parentElement.parentElement.querySelectorAll('span')]
        .find((s) => /Custom SMTP active|Platform sender|sends blocked|failed/i.test(s.textContent || ''));

    /* The red banner (if any) and the description paragraph. */
    const redBanner = [...card.querySelectorAll('div')]
      .find((d) => /not delivered|sends blocked|failed on its last/i.test(d.textContent || '')
                && getComputedStyle(d).backgroundColor.includes('252') === false
                && d.className.includes('border-red'));

    const description = [...card.querySelectorAll('p')]
      .find((p) => /platform sender|falls back|SMTP server/i.test(p.textContent || ''));

    const overflowX = card.scrollWidth - card.clientWidth;
    const docOverflowX = document.documentElement.scrollWidth - document.documentElement.clientWidth;

    return {
      found: true,
      card: {
        width: Math.round(rect.width),
        height: Math.round(rect.height),
        top: Math.round(rect.top),
        overflowX,
        clientWidth: card.clientWidth,
        scrollWidth: card.scrollWidth,
        background: cs.backgroundColor,
      },
      docOverflowX,
      bodyScrollWidth: document.body.scrollWidth,
      docClientWidth: document.documentElement.clientWidth,
      badgeText: badge ? badge.textContent.trim() : null,
      badgeClass: badge ? badge.className : null,
      badgeColor: badge ? getComputedStyle(badge).color : null,
      badgeBg: badge ? getComputedStyle(badge).backgroundColor : null,
      bannerText: redBanner ? redBanner.textContent.trim().slice(0, 400) : null,
      descriptionText: description ? description.textContent.trim() : null,
      text: card.innerText.slice(0, 1400),
    };
  });
}

async function shoot(page, name) {
  const file = path.join(OUT_DIR, `${name}.png`);
  await page.screenshot({ path: file, fullPage: false });
  return path.relative(ROOT, file);
}

(async () => {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const report = { states: {}, errors: [] };

  const mongo = await MongoMemoryServer.create({ instance: { dbName: 'innolearn' } });
  const uri = mongo.getUri();

  const server = spawn(process.execPath, ['server/index.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      MONGODB_URI: uri,
      PORT: String(PORT),
      NODE_ENV: 'development',
      SMTP_HOST: '127.0.0.1',
      SMTP_PORT: '1025',
      JWT_SECRET: process.env.JWT_SECRET || 'ui_review_only_secret',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverLog = '';
  server.stdout.on('data', (d) => { serverLog += d.toString(); });
  server.stderr.on('data', (d) => { serverLog += d.toString(); });

  let browser = null;
  try {
    await mongoose.connect(uri, { dbName: 'innolearn' });
    const Schools = mongoose.connection.collection('schools');

    /* Wait for the demo seed to produce the school + an admin. */
    const deadline = Date.now() + 180_000;
    while (Date.now() < deadline) {
      const school = await Schools.findOne({ id: 'sch_demo' });
      const users = await mongoose.connection.collection('users')
        .find({ schoolId: 'sch_demo', role: { $in: ['admin', 'superadmin'] } }).limit(1).toArray();
      if (school && users.length) break;
      await sleep(500);
    }

    browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox', '--disable-dev-shm-usage'] });
    const page = await browser.newPage();
    page.on('console', (m) => { if (m.type() === 'error') report.errors.push(m.text().slice(0, 300)); });

    /* Log in as the demo administrator. */
    await page.setViewport({ width: 1280, height: 900 });
    await page.goto(`${BASE}/login?school=${SLUG}`, { waitUntil: 'networkidle2' });
    await page.waitForSelector('[data-testid="quick-administrator"]', { timeout: 30_000 });
    await page.click('[data-testid="quick-administrator"]');
    await page.waitForFunction(() => document.body.innerText.includes('Student Portal')
      || document.body.innerText.includes('Dashboard'), { timeout: 30_000 });

    const openPanel = async () => {
      await page.goto(`${BASE}/settings/school`, { waitUntil: 'networkidle2' });
      /* The SMTP card is the inner "email" sub-tab of the School tab. */
      await page.waitForSelector('[data-testid="school-tab-email"]', { timeout: 30_000 });
      await page.click('[data-testid="school-tab-email"]');
      await page.waitForFunction(
        () => /Email & Custom SMTP/i.test(document.body.innerText),
        { timeout: 30_000 },
      );
      await sleep(900);
    };

    const capture = async (stateName) => {
      const wide = await readPanel(page);
      const wideShot = await shoot(page, `${stateName}-1280`);
      await page.setViewport({ width: 390, height: 844 });
      await sleep(700);
      const narrow = await readPanel(page);
      const narrowShot = await shoot(page, `${stateName}-390`);
      await page.setViewport({ width: 1280, height: 900 });
      await sleep(500);
      report.states[stateName] = { wide, narrow, wideShot, narrowShot };
    };

    /* A — the school has no SMTP of its own. */
    await Schools.updateOne({ id: 'sch_demo' }, { $unset: {
      smtpEnabled: 1, smtpHost: 1, smtpUser: 1, smtpPassEnc: 1, smtpLastError: 1, smtpLastErrorAt: 1,
    } });
    await openPanel();
    await capture('A-no-custom-smtp');

    /* B — custom SMTP enabled and the last send failed. */
    await Schools.updateOne({ id: 'sch_demo' }, { $set: {
      smtpEnabled: true,
      smtpHost: 'smtp.example.com',
      smtpPort: 587,
      smtpSecure: false,
      smtpUser: 'office@demo-school.test',
      smtpPassEnc: 'iv:tag:ct',
      smtpFromName: 'Demo School',
      smtpFromEmail: 'office@demo-school.test',
      smtpLastError: '535 Authentication failed',
      smtpLastErrorAt: new Date().toISOString(),
    } });
    await openPanel();
    await capture('B-custom-smtp-failed');

    /* C — custom SMTP enabled and healthy. */
    await Schools.updateOne({ id: 'sch_demo' }, { $unset: {
      smtpLastError: 1, smtpLastErrorAt: 1,
    } });
    await openPanel();
    await capture('C-custom-smtp-healthy');

    report.serverLogTail = serverLog.slice(-3000);
  } catch (err) {
    report.fatal = err.stack || String(err);
    report.serverLogTail = serverLog.slice(-3000);
    try {
      if (browser) {
        const pages = await browser.pages();
        if (pages[0]) {
          report.debugBodyText = (await pages[0].evaluate(() => document.body.innerText)).slice(0, 3000);
          await pages[0].screenshot({ path: path.join(OUT_DIR, 'failure.png') });
        }
      }
    } catch { /* diagnostics are best-effort */ }
  } finally {
    if (browser) await browser.close();
    server.kill('SIGTERM');
    await mongoose.disconnect().catch(() => {});
    if (mongo) await mongo.stop();
    fs.writeFileSync(path.join(OUT_DIR, 'report.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report, null, 2));
  }
})();