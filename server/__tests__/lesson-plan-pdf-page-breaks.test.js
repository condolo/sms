/* ============================================================
   server/utils/lesson-plan-pdf.js — page breaks (v5.312.0)

   The lesson plan PDF used to draw every section at a running y with no
   page check. A fully filled plan kept drawing below the bottom of the
   page: 25 pages, with headings and labels drawn off the page. Learning
   Activities now holds 5000 characters, so this pins that every heading,
   label and box lands inside the page, and that a short plan is still
   one page.
   ============================================================ */
'use strict';

const PDFDocument = require('pdfkit');
const { _buildLessonPlanPDF } = require('../utils/lesson-plan-pdf');

const text = (n) => 'Pupils work in pairs to predict how characters behave, citing evidence. '.repeat(Math.ceil(n / 70)).slice(0, n);

function render(plan) {
  const doc = new PDFDocument({ margin: 40, size: 'A4' });
  const H = doc.page.height;
  let pages = 1;
  const offPage = [];
  doc.on('pageAdded', () => { pages += 1; });
  const text0 = doc.text.bind(doc);
  doc.text = function (t, x, y, o) {
    if (typeof y === 'number' && (y < 0 || y > H - 30)) offPage.push({ page: pages, y, t: String(t).slice(0, 30) });
    return text0(t, x, y, o);
  };
  const rect0 = doc.rect.bind(doc);
  doc.rect = function (x, y, w, h) {
    if (y + h > H - 20) offPage.push({ page: pages, rectY: y });
    return rect0(x, y, w, h);
  };
  doc.on('data', () => {});
  _buildLessonPlanPDF(doc, plan, { name: 'Test School' }, {});
  doc.end();
  return { pages, offPage };
}

const base = { id: 'p1', teacherName: 'T', subjectName: 'English', date: '2027-01-05', className: 'Year 5' };

test('a plan with every box at its limit breaks pages cleanly — nothing drawn off the page', () => {
  const { pages, offPage } = render({
    ...base,
    objectives: text(2000), activities: text(5000), resources: text(1000), remarks: text(1000),
    differentiation: { low: text(1000), middle: text(1000), high: text(1000) },
    assessment: text(2000), homework: text(1000),
    reflection: { wentWell: text(1000), betterIf: text(1000), improvement: text(1000) },
    customFields: [{ key: 'k', label: 'Extra', value: text(2000) }],
  });
  expect(offPage).toEqual([]);
  expect(pages).toBeLessThanOrEqual(5);
});

test('a typical short plan is still one page', () => {
  const { pages, offPage } = render({
    ...base, objectives: text(200), activities: text(400), resources: text(80),
    differentiation: { low: text(100), middle: text(100), high: text(100) }, assessment: text(150), homework: text(80),
  });
  expect(offPage).toEqual([]);
  expect(pages).toBe(1);
});

test('5000 characters of activities alone flows onto a second page', () => {
  const { pages, offPage } = render({ ...base, objectives: text(300), activities: text(5000) });
  expect(offPage).toEqual([]);
  expect(pages).toBe(2);
});
