/* ============================================================
   v5.306.0 — class teacher, principal and sports remarks up to 2000
   characters: the whole text prints, paragraphs are kept, and the old
   layout's box grows only when the text needs it.
   ============================================================ */
'use strict';

jest.mock('../middleware/auth', () => ({ authMiddleware: (_r, _s, n) => n() }));
jest.mock('../middleware/rbac', () => ({ rbac: () => (_r, _s, n) => n() }));
jest.mock('../middleware/plan', () => ({ planGate: () => (_r, _s, n) => n() }));
jest.mock('../utils/archival', () => ({ isYearArchived: jest.fn().mockResolvedValue(false) }));

const fs = require('fs');
const path = require('path');
const PDFDocument = require('pdfkit');
const router = require('../routes/report-cards');
const { LAYOUTS } = require('../utils/report-layouts');

const sentence = 'She greets her friends warmly and enjoys telling stories in her own words. ';
const remark = (n, end) => sentence.repeat(Math.ceil(n / sentence.length)).slice(0, n - end.length) + end;

function sections(layout, comments) {
  const snap = {
    status: 'published', version: 1, studentName: 'Jane Doe', admissionNo: 'A1', className: 'KG 3',
    academicYear: '2026', termNumber: 1, termName: 'Term 1', schoolName: 'Test School',
    assessmentWeights: [{ assessmentType: 'cat', label: 'CAT', weight: 100 }],
    gradingSchema: [{ min: 0, grade: 'A' }],
    subjects: { math: { finalScore: 80, grade: 'A', breakdown: { cat: 80 } } },
    kgSubjects: [{ name: 'Literacy', indicators: [{ text: 'Letters', bandLabel: 'Secure' }] }],
    comments: { classTeacherName: 'T', principalName: 'P', ...comments },
  };
  return layout === 'kindergarten' ? router._computeKgReportSections(snap, {}, {}) : router._computeReportSections(snap, {}, {});
}

/** Render with real pdfkit, recording each text draw and box with its page. */
function render(layout, comments) {
  const doc = new PDFDocument({ size: 'A4', margin: 40 });
  doc.on('data', () => {});
  let page = 0;
  const texts = []; const rects = [];
  const wrap = (name, fn) => { const orig = doc[name].bind(doc); doc[name] = (...a) => { fn(...a); return orig(...a); }; };
  doc.on('pageAdded', () => { page += 1; });
  wrap('text', (t, x, y) => texts.push({ t: String(t), x, y, page }));
  wrap('rect', (x, y, w, h) => rects.push({ x, y, w, h, page }));
  LAYOUTS[layout].renderPdf(doc, sections(layout, comments), {}, true);
  doc.end();
  return { texts, rects, pages: page + 1 };
}

const ALL = Object.keys(LAYOUTS);

describe.each(ALL)('%s — a 2000-character remark', (layout) => {
  const classTeacherRemark = remark(2000, 'END-OF-TEACHER.');
  const principalRemark = remark(2000, 'END-OF-PRINCIPAL.');

  test('reaches the PDF whole', () => {
    const { texts } = render(layout, { classTeacherRemark, principalRemark });
    expect(texts.some(c => c.t === classTeacherRemark)).toBe(true);
    expect(texts.some(c => c.t === principalRemark)).toBe(true);
  });

  test('paragraphs are kept in the printed page', () => {
    const html = LAYOUTS[layout].renderHtml(sections(layout, { classTeacherRemark: 'First part.\n\nSecond part.' }));
    expect(html).toMatch(/white-space:pre-line">First part\.\n\nSecond part\.</);
  });
});

describe('legacy_tabular — the remark box fits the text', () => {
  test('a short remark keeps the original 30pt box', () => {
    const { rects, texts } = render('legacy_tabular', { classTeacherRemark: 'Good.', principalRemark: 'Well done.' });
    const t = texts.find(c => c.t === 'Good.');
    expect(rects.find(r => r.x === 40 && r.y === t.y - 9 && r.page === t.page).h).toBe(30);
    expect(texts.find(c => c.t === "PRINCIPAL'S COMMENT:").y).toBe(t.y - 9 + 38);
  });

  test('long remarks stay inside their boxes and above the footer', () => {
    const teacher = remark(2000, 'A.'); const principal = remark(2000, 'B.');
    const { rects, texts } = render('legacy_tabular', { classTeacherRemark: teacher, principalRemark: principal });
    const measure = new PDFDocument({ size: 'A4', margin: 40 });
    const width = measure.page.width - 80 - 12;
    for (const text of [teacher, principal]) {
      const t = texts.find(c => c.t === text);
      const box = rects.find(r => r.x === 40 && r.y === t.y - 9 && r.page === t.page);
      const bottom = t.y + measure.fontSize(9).font('Helvetica').heightOfString(text, { width });
      expect(bottom).toBeLessThanOrEqual(box.y + box.h);
      expect(box.y + box.h).toBeLessThanOrEqual(measure.page.height - 55);
    }
  });
});

test('the screen and the server use the same limit', () => {
  const read = (p) => Number(fs.readFileSync(path.join(__dirname, p), 'utf8').match(/const REMARK_MAX = (\d+);/)[1]);
  expect(read('../../client/src/pages/grades/components/remarkForm.js')).toBe(2000);
  expect(read('../routes/report-cards.js')).toBe(2000);
});
