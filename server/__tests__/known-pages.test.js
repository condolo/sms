/* A mistyped address answers 404; every real page still answers 200 (v5.349.0). */
'use strict';
const fs = require('fs');
const path = require('path');
const { isKnownPage, isFile } = require('../utils/known-pages');

const app = fs.readFileSync(path.join(__dirname, '../../client/src/App.jsx'), 'utf8');
const routes = [...app.matchAll(/path:\s*'([^'*]+)'/g)].map(m => (m[1].startsWith('/') ? m[1] : `/${m[1]}`));

test('every page in the app is known', () => {
  expect(routes.length).toBeGreaterThan(80);
  expect(routes.filter(r => !isKnownPage(r))).toEqual([]);
});

test('every page in the sitemap and the pre-rendered list is known', () => {
  const map = fs.readFileSync(path.join(__dirname, '../../client/public/sitemap.xml'), 'utf8');
  const urls = [...map.matchAll(/<loc>https:\/\/msingi\.io([^<]*)<\/loc>/g)].map(m => m[1] || '/');
  const pre = fs.readFileSync(path.join(__dirname, '../../client/scripts/prerender.mjs'), 'utf8').match(/const ROUTES = \[([\s\S]*?)\];/)[1];
  const list = [...pre.matchAll(/'([^']+)'/g)].map(m => m[1]);
  expect([...urls, ...list].filter(u => !isKnownPage(u))).toEqual([]);
});

test('unknown addresses and missing files are not pages', () => {
  expect(['/pricng', '/wp-login.php', '/images/missing.png', '/mla'].some(isKnownPage)).toBe(false);
  expect(isFile('/images/missing.png')).toBe(true);
  expect(isFile('/careers/trinitas/abc.def')).toBe(false);
});

test('pictures used when a link is shared are really in the build', () => {
  const html = fs.readFileSync(path.join(__dirname, '../../client/index.html'), 'utf8');
  const pics = [...html.matchAll(/https:\/\/msingi\.io(\/images\/[^"]+)/g)].map(m => m[1]);
  expect(pics.length).toBeGreaterThan(0);
  for (const p of pics) expect(fs.existsSync(path.join(__dirname, '../../client/public', p))).toBe(true);
});
