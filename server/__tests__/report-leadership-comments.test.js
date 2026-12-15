/* ============================================================
   Leadership comment slots on the printed report (v5.315.0)

   A slot comment (e.g. "Academic Coordinator") must print on every
   layout — screen (HTML) and PDF, Kindergarten included — AFTER the
   Class Teacher's and Principal's comments, not instead of them (the
   old approval chain replaced them). And _resolveSnapComments must
   freeze the slot comments, in slot order and with today's labels, into
   the published snapshot.
   ============================================================ */
'use strict';

const PDFDocument = require('pdfkit');
const reportCardsRouter = require('../routes/report-cards');
const { LAYOUTS } = require('../utils/report-layouts');

const SLOT_TEXT = 'Reviewed with the department; a steady term.';
const remarks = [{ slotId: 'slot_a', label: 'Academic Coordinator', remark: SLOT_TEXT, writtenByName: 'Ms Coordinator' }];

function numericSnap() {
  return {
    status: 'published', superseded: false, version: 1,
    studentName: 'Jane Doe', admissionNo: 'ADM001', className: 'Grade 7',
    termName: 'Term 2', academicYear: '2026', termNumber: 2, schoolName: 'Test School',
    assessmentWeights: [], gradingSchema: [{ min: 0, grade: 'E' }, { min: 80, grade: 'A' }],
    subjects: { math: { finalScore: 85, grade: 'A', breakdown: {} } },
    totalScore: 85, averageScore: 85, gpa: 4, rankings: {},
    comments: { classTeacherRemark: 'CT remark here', principalRemark: 'Principal remark here', reportRemarks: remarks },
  };
}
function kgSnap() {
  return {
    status: 'published', superseded: false, version: 1,
    studentName: 'Kid Doe', className: 'KG2', termNumber: 1, schoolName: 'Test School',
    gradingSchema: [], kgSubjects: [], kgDisplay: {},
    comments: { classTeacherRemark: 'CT remark here', principalRemark: 'Principal remark here', reportRemarks: remarks },
  };
}

function pdfText(renderPdf, s) {
  const doc = new PDFDocument({ size: 'A4', margin: 40 });
  doc.on('data', () => {});
  const seen = [];
  const text0 = doc.text.bind(doc);
  doc.text = function (t, ...rest) { seen.push(String(t)); return text0(t, ...rest); };
  renderPdf(doc, s, {}, true);
  doc.end();
  return seen.join('\n');
}

describe('every layout prints the slot comment after the class teacher and principal', () => {
  for (const key of ['legacy_tabular', 'subject_paired', 'marks_then_comments', 'kindergarten']) {
    const sections = () => key === 'kindergarten'
      ? reportCardsRouter._computeKgReportSections(kgSnap(), {}, {})
      : reportCardsRouter._computeReportSections(numericSnap(), {}, null);

    test(`${key} — HTML`, () => {
      const html = LAYOUTS[key].renderHtml(sections());
      expect(html).toContain('CT remark here');
      expect(html).toContain('Principal remark here');
      expect(html).toContain(SLOT_TEXT);
      expect(html).toContain('Academic Coordinator');
      expect(html).toContain('Ms Coordinator');
      expect(html.indexOf('Principal remark here')).toBeLessThan(html.indexOf(SLOT_TEXT));
    });

    test(`${key} — PDF`, () => {
      const text = pdfText(LAYOUTS[key].renderPdf, sections());
      expect(text).toContain('CT remark here');
      expect(text).toContain('Principal remark here');
      expect(text).toContain(SLOT_TEXT);
      expect(text.toUpperCase()).toContain('ACADEMIC COORDINATOR');
      expect(text.indexOf('Principal remark here')).toBeLessThan(text.indexOf(SLOT_TEXT));
    });
  }

  test('no slots: nothing extra is printed', () => {
    const snap = numericSnap();
    snap.comments.reportRemarks = [];
    const html = LAYOUTS.subject_paired.renderHtml(reportCardsRouter._computeReportSections(snap, {}, null));
    expect(html).not.toContain('Academic Coordinator');
    expect(html).toContain('CT remark here');
  });
});

describe('_resolveSnapComments with slots', () => {
  const resolve = reportCardsRouter._resolveSnapComments;
  const slots = [
    { id: 'slot_b', label: 'Head of Section' },
    { id: 'slot_a', label: 'Academic Coordinator (renamed)' },
  ];

  test('freezes written slots in slot order, with today\'s labels; empty slots left off', () => {
    const draft = { leadershipComments: {
      slot_a: { text: ' A ', writtenByName: 'Ms A', writtenAt: '2026-12-01' },
      slot_b: { text: '   ' },
    } };
    expect(resolve(undefined, draft, slots).reportRemarks).toEqual([
      { slotId: 'slot_a', label: 'Academic Coordinator (renamed)', remark: 'A', writtenByName: 'Ms A', writtenAt: '2026-12-01' },
    ]);
  });

  test('a slot removed from settings is not printed', () => {
    const draft = { leadershipComments: { slot_gone: { text: 'Old' } } };
    expect(resolve(undefined, draft, slots).reportRemarks).toEqual([]);
  });

  test('a cleared slot (null) is not printed', () => {
    expect(resolve(undefined, { leadershipComments: { slot_a: null } }, slots).reportRemarks).toEqual([]);
  });

  test('re-publish with no draft keeps what the previous version printed', () => {
    const prev = { comments: { reportRemarks: remarks } };
    expect(resolve(prev, undefined, slots).reportRemarks).toEqual(remarks);
  });
});
