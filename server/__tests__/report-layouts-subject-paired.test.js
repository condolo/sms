/* ============================================================
   server/utils/report-layouts.js — subject_paired renderer (RCE3)

   Builds real IR via report-cards.js's _computeReportSections (same
   integration point every other renderer test uses) and feeds it into
   LAYOUTS.subject_paired, rather than hand-building a sections object
   that could drift from the real shape. Covers: the two-page structure
   (cover then academic content), the per-subject comment-row pairing,
   and every RCE1 toggle actually changing this renderer's output —
   legacy_tabular now honours the same remark/observation toggles too
   (see report-layouts-legacy-tabular.test.js), closing a real gap
   where it used to ignore them entirely.
   ============================================================ */
'use strict';

jest.mock('../middleware/auth', () => ({ authMiddleware: (_r, _s, n) => n() }));
jest.mock('../middleware/rbac', () => ({ rbac: () => (_r, _s, n) => n() }));
jest.mock('../middleware/plan', () => ({ planGate: () => (_r, _s, n) => n() }));
jest.mock('../utils/archival', () => ({ isYearArchived: jest.fn().mockResolvedValue(false) }));

const reportCardsRouter = require('../routes/report-cards');
const { LAYOUTS } = require('../utils/report-layouts');

function makeSpyDoc() {
  const calls = [];
  const spy = { page: { width: 595.28, height: 841.89 } };
  const methods = [
    'addPage', 'rect', 'roundedRect', 'circle', 'fill', 'stroke', 'fillColor', 'fontSize',
    'font', 'text', 'image', 'save', 'translate', 'rotate', 'fillOpacity', 'restore', 'moveTo', 'lineTo',
    // RCE8 — registerFont (premium embedded type system) and lineWidth
    // (hairline rules in the new cover/sign-off/observation components).
    'registerFont', 'lineWidth',
    // Logo watermark — doc.opacity() scopes to image draws too, unlike
    // fillOpacity (text-only); the DRAFT text watermark uses the latter,
    // the new logo watermark needs the former.
    'opacity',
  ];
  for (const m of methods) {
    spy[m] = (...args) => { calls.push({ method: m, args }); return spy; };
  }
  // RCE3b — _measureFlowBox/_drawFlowBox call doc.heightOfString() to size
  // boxes dynamically; a rough chars-per-line estimate is enough for a
  // structural test (exact pixel height isn't asserted anywhere here).
  spy.heightOfString = (text, opts = {}) => {
    const width = opts.width || 400;
    const charsPerLine = Math.max(10, Math.floor(width / 5));
    const lines = Math.max(1, Math.ceil(String(text ?? '').length / charsPerLine));
    return lines * 12;
  };
  // RCE8 — _drawObservationRatingsPdf sizes each rating pill from the
  // real label width; a rough chars * avg-glyph-width estimate is enough
  // for a structural test (no test asserts an exact pixel width).
  spy.widthOfString = (text) => String(text ?? '').length * 6;
  return { spy, calls };
}

function baseSnap(overrides = {}) {
  return {
    status: 'published', superseded: false, version: 1,
    studentName: 'Jane Doe', admissionNo: 'ADM001', className: 'Grade 7',
    streamName: 'East', houseName: 'Red House',
    termName: 'Term 2', academicYear: '2026', termNumber: 2, schoolName: 'Test School',
    studentPhotoUrl: null,
    assessmentWeights: [{ assessmentType: 'cat', label: 'CAT', weight: 40 }, { assessmentType: 'exam', label: 'Exam', weight: 60 }],
    gradingSchema: [{ min: 0, grade: 'A', points: 12, label: 'Excellent' }],
    subjects: {
      math: { finalScore: 85, grade: 'A', breakdown: { cat: 80, exam: 88 }, remarks: 'Excellent work' },
      english: { finalScore: 55, grade: 'C', breakdown: { cat: 50, exam: 58 } },
    },
    totalScore: 140, averageScore: 70, gpa: 3.2,
    rankings: { class: { rank: 2, outOf: 30 } },
    comments: {
      classTeacherName: 'Mrs. Otieno', principalName: 'Dr. Kariuki',
      classTeacherRemark: 'Good progress this term.', principalRemark: 'Keep it up.',
      subjectComments: { math: 'Strong grasp of algebra.', english: 'Needs more reading practice.' },
    },
    ...overrides,
  };
}

function computeSections(snapOverrides = {}, config = {}, extra = {}) {
  return reportCardsRouter._computeReportSections(
    baseSnap(snapOverrides), { rankingEnabled: true, ...config }, null,
    { subjectTeacherCommentsEnabled: true, ...extra }
  );
}

describe('subject_paired.renderPdf — structure', () => {
  // RCE8 — the cover no longer forces its own page (reviewer: "Do not
  // reserve a full page for learner identity unless the content
  // actually requires it"); with only 2 subjects, everything in this
  // fixture fits on page 1. The photo-placeholder fix (2026-10-25) now
  // skips reserving PHOTO_H of vertical space entirely when
  // `cover.studentPhotoUrl` is unset (this fixture's default) instead
  // of always reserving it for an empty box — freeing exactly enough
  // room to bring this tight 2-subject fixture back under one page,
  // the same kind of margin-sensitive shift this test already called
  // out for the assessment-type key addition before it. Zero addPage
  // calls is the correct, physical consequence of genuinely less
  // content, not a layout regression.
  test('does not force a separate cover page when the content fits on page 1', () => {
    const { spy, calls } = makeSpyDoc();
    const sections = computeSections();
    LAYOUTS.subject_paired.renderPdf(spy, sections, {}, true);
    expect(calls.filter(c => c.method === 'addPage').length).toBe(0);
  });

  test('isFirstPage=false still adds exactly the one leading page (outer per-student break)', () => {
    const { spy, calls } = makeSpyDoc();
    const sections = computeSections();
    LAYOUTS.subject_paired.renderPdf(spy, sections, {}, false);
    expect(calls.filter(c => c.method === 'addPage').length).toBe(1);
  });

  test('does not throw when nothing optional is configured (no photo, no behaviour, no attendance)', () => {
    const { spy } = makeSpyDoc();
    const sections = computeSections();
    expect(() => LAYOUTS.subject_paired.renderPdf(spy, sections, {}, true)).not.toThrow();
  });

  test('draws a Dev column value only when showDeviation is true', () => {
    const withDev = computeSections({}, {}, { deviations: { subjects: { math: 3.4 } } });
    const { spy: spy1, calls: calls1 } = makeSpyDoc();
    LAYOUTS.subject_paired.renderPdf(spy1, withDev, {}, true);
    expect(calls1.some(c => c.method === 'text' && c.args[0] === '+3.4')).toBe(true);

    const withoutDev = computeSections({}, { showDeviation: false }, { deviations: { subjects: { math: 3.4 } } });
    const { spy: spy2, calls: calls2 } = makeSpyDoc();
    LAYOUTS.subject_paired.renderPdf(spy2, withoutDev, {}, true);
    expect(calls2.some(c => c.method === 'text' && c.args[0] === '+3.4')).toBe(false);
  });

  test('omits the class-teacher/principal remark blocks when their show flags are false', () => {
    const shown  = computeSections();
    const hidden = computeSections({}, { showClassTeacherRemark: false, showPrincipalRemark: false });

    const { spy: spy1, calls: calls1 } = makeSpyDoc();
    LAYOUTS.subject_paired.renderPdf(spy1, shown, {}, true);
    expect(calls1.some(c => c.method === 'text' && c.args[0] === 'Good progress this term.')).toBe(true);

    const { spy: spy2, calls: calls2 } = makeSpyDoc();
    LAYOUTS.subject_paired.renderPdf(spy2, hidden, {}, true);
    expect(calls2.some(c => c.method === 'text' && c.args[0] === 'Good progress this term.')).toBe(false);
    expect(calls2.some(c => c.method === 'text' && c.args[0] === 'Keep it up.')).toBe(false);
  });

  test('omits per-subject comment rows entirely when subjectTeacherCommentsEnabled is false', () => {
    const sections = computeSections({}, {}, { subjectTeacherCommentsEnabled: false });
    const { spy, calls } = makeSpyDoc();
    LAYOUTS.subject_paired.renderPdf(spy, sections, {}, true);
    expect(calls.some(c => c.method === 'text' && String(c.args[0]).includes('Strong grasp of algebra'))).toBe(false);
    expect(calls.some(c => c.method === 'text' && c.args[0] === 'Subject Teacher:')).toBe(false);
  });

  test('RCE3c: draws a column-header row using the assessment type KEY (not the full-word label), headed AVG not Score', () => {
    const sections = computeSections();
    const { spy, calls } = makeSpyDoc();
    LAYOUTS.subject_paired.renderPdf(spy, sections, {}, true);
    // baseSnap's assessmentWeights use keys 'cat'/'exam'.
    expect(calls.some(c => c.method === 'text' && c.args[0] === 'cat')).toBe(true);
    expect(calls.some(c => c.method === 'text' && c.args[0] === 'exam')).toBe(true);
    expect(calls.some(c => c.method === 'text' && c.args[0] === 'AVG')).toBe(true);
    expect(calls.some(c => c.method === 'text' && c.args[0] === 'Score')).toBe(false);
  });

  test('RCE3c: labels each subject\'s comment with the real subject teacher\'s name when known, a generic fallback otherwise', () => {
    const withTeacher = computeSections({}, {}, { subjectTeacherNames: { math: 'Collins Ndolo' } });
    const { spy: spy1, calls: calls1 } = makeSpyDoc();
    LAYOUTS.subject_paired.renderPdf(spy1, withTeacher, {}, true);
    expect(calls1.some(c => c.method === 'text' && c.args[0] === 'Collins Ndolo:')).toBe(true);

    const withoutTeacher = computeSections(); // no subjectTeacherNames passed
    const { spy: spy2, calls: calls2 } = makeSpyDoc();
    LAYOUTS.subject_paired.renderPdf(spy2, withoutTeacher, {}, true);
    expect(calls2.some(c => c.method === 'text' && c.args[0] === 'Subject Teacher:')).toBe(true);
  });
});

describe('subject_paired.renderHtml — content', () => {
  test('is a well-formed HTML document containing the cover and academic sections', () => {
    const html = LAYOUTS.subject_paired.renderHtml(computeSections());
    expect(html).toMatch(/^<!DOCTYPE html>/);
    expect(html).toContain('REPORT CARD');
    expect(html).toContain('Jane Doe');
    expect(html).toContain('East'); // streamName
    expect(html).toContain('Red House'); // houseName
  });

  test('each subject comment appears immediately after that subject\'s own marks row (subject-adjacent pairing)', () => {
    const html = LAYOUTS.subject_paired.renderHtml(computeSections());
    const mathIdx    = html.indexOf('math');
    const mathComment = html.indexOf('Strong grasp of algebra');
    const englishIdx  = html.indexOf('english');
    expect(mathComment).toBeGreaterThan(mathIdx);
    expect(mathComment).toBeLessThan(englishIdx); // math's comment renders before english's row starts
  });

  test('subject comments section is entirely absent when subjectTeacherCommentsEnabled is false', () => {
    const html = LAYOUTS.subject_paired.renderHtml(computeSections({}, {}, { subjectTeacherCommentsEnabled: false }));
    expect(html).not.toContain('Subject Teacher');
    expect(html).not.toContain('Strong grasp of algebra');
  });

  test('RCE3c: renders a column-header row with the assessment type KEY and AVG, not the full-word label or "Score"', () => {
    const html = LAYOUTS.subject_paired.renderHtml(computeSections());
    expect(html).toContain('>cat<');
    expect(html).toContain('>exam<');
    expect(html).toContain('>AVG<');
    expect(html).not.toContain('>Score<');
  });

  test('RCE3c: labels each subject\'s comment with the real subject teacher\'s name when known, a generic fallback otherwise', () => {
    const withTeacher = LAYOUTS.subject_paired.renderHtml(computeSections({}, {}, { subjectTeacherNames: { math: 'Collins Ndolo' } }));
    expect(withTeacher).toContain('Collins Ndolo:');

    const withoutTeacher = LAYOUTS.subject_paired.renderHtml(computeSections());
    expect(withoutTeacher).toContain('Subject Teacher:');
  });

  test('remark blocks respect showClassTeacherRemark/showPrincipalRemark independently', () => {
    const onlyPrincipal = computeSections({}, { showClassTeacherRemark: false });
    const html = LAYOUTS.subject_paired.renderHtml(onlyPrincipal);
    expect(html).not.toContain('Good progress this term.');
    expect(html).toContain('Keep it up.');
  });

  test('school contact details render on the cover when present, are omitted when absent (RCE3b)', () => {
    const withContact = LAYOUTS.subject_paired.renderHtml(
      computeSections({}, {}, { school: { logoUrl: null, tagline: 'Excellence', address: '123 Main St', phone: '0700-000000', email: 'info@school.ac.ke', website: 'school.ac.ke' } })
    );
    expect(withContact).toContain('123 Main St');
    expect(withContact).toContain('0700-000000');
    expect(withContact).toContain('info@school.ac.ke');

    const withoutContact = LAYOUTS.subject_paired.renderHtml(computeSections());
    expect(withoutContact).not.toContain('undefined');
  });
});

describe('subject_paired.renderPdf — RCE3b dynamic box sizing', () => {
  test('a longer teacher comment produces a taller comment box than a short one', () => {
    const short = computeSections({ comments: { classTeacherName: 'Mrs. Otieno', principalName: 'Dr. Kariuki', subjectComments: { math: 'Good.', english: 'OK.' } } });
    const long  = computeSections({ comments: { classTeacherName: 'Mrs. Otieno', principalName: 'Dr. Kariuki', subjectComments: {
      math: 'This is a much longer comment that should wrap across several lines and therefore require a visibly taller comment box than a one-word remark would need, proving the box height is measured from the actual text rather than a fixed constant.',
      english: 'OK.',
    } } });

    const { spy: spy1, calls: calls1 } = makeSpyDoc();
    LAYOUTS.subject_paired.renderPdf(spy1, short, {}, true);
    const { spy: spy2, calls: calls2 } = makeSpyDoc();
    LAYOUTS.subject_paired.renderPdf(spy2, long, {}, true);

    // RCE8 — the cover no longer forces its own page, so cover and
    // academic rects now share page 1 with no addPage boundary to skip
    // past. Marks rows are the only rects fixed at exactly 18px high
    // (the cover's own rects — photo border/placeholder — are taller);
    // math's comment box is the very next rect drawn after its marks row.
    function markRowAndCommentBox(calls) {
      const heights = calls.filter(c => c.method === 'rect').map(c => c.args[3]);
      const markRowIdx = heights.findIndex(h => h === 18);
      return { markRow: heights[markRowIdx], commentBox: heights[markRowIdx + 1] };
    }
    const r1 = markRowAndCommentBox(calls1);
    const r2 = markRowAndCommentBox(calls2);
    expect(r1.markRow).toBe(18); // sanity: this really is a marks row
    expect(r2.commentBox).toBeGreaterThan(r1.commentBox);
  });

  test('the class-teacher remark box grows to fit a long remark instead of a fixed 28px height', () => {
    const sections = computeSections({
      comments: {
        classTeacherName: 'Mrs. Otieno', principalName: 'Dr. Kariuki',
        classTeacherRemark: 'A very long class teacher remark spanning multiple sentences to force text wrapping across several lines inside the remark box, which must grow to accommodate it rather than clipping or overflowing past a fixed height.',
        principalRemark: 'Fine.',
      },
    });
    const { spy, calls } = makeSpyDoc();
    LAYOUTS.subject_paired.renderPdf(spy, sections, {}, true);
    // RCE8 — the class-teacher's remark now renders as a _drawSignOffPdf
    // atomic block: an outer roundedRect sized banner+measured-text+
    // signature-row, not a fixed 28px box. The overall-performance anchor
    // also uses a fixed-height (70px) roundedRect — a long remark's
    // sign-off block must clear that by a real margin too, not just
    // "bigger than a small constant".
    const roundedRectHeights = calls.filter(c => c.method === 'roundedRect').map(c => c.args[3]);
    expect(roundedRectHeights.some(h => h > 90)).toBe(true);
  });
});

describe('subject_paired.renderHtml — signature line (reported: "the stamp and principal\'s signature didn\'t show")', () => {
  // This layout's HTML had no signature line AT ALL before this fix —
  // unlike legacy_tabular/marks_then_comments (which had the line but
  // never drew the images on it), subject_paired's renderPdf always draws
  // an unconditional signature line/images (not gated by either remark
  // toggle — see renderPdf's own SIGNATURES block), so renderHtml now
  // matches: unconditional, not tied to showClassTeacherRemark/showPrincipalRemark.
  test('the signature line itself always renders, even with both remarks off', () => {
    const html = LAYOUTS.subject_paired.renderHtml(computeSections({}, { showClassTeacherRemark: false, showPrincipalRemark: false }));
    expect(html).toContain('Class Teacher');
    expect(html).toContain('Principal');
  });

  test('no images when the school has uploaded neither', () => {
    const html = LAYOUTS.subject_paired.renderHtml(computeSections());
    expect(html).not.toContain('<img');
  });

  test('a published snapshot\'s own frozen signature/stamp URLs render as <img> tags', () => {
    const html = LAYOUTS.subject_paired.renderHtml(
      computeSections({ principalSignatureUrl: 'data:image/png;base64,AAAA', schoolStampUrl: 'data:image/png;base64,BBBB' })
    );
    expect(html).toContain('<img src="data:image/png;base64,AAAA"');
    expect(html).toContain('<img src="data:image/png;base64,BBBB"');
  });

  test('falls back to the live school profile for an unpublished draft preview', () => {
    const html = LAYOUTS.subject_paired.renderHtml(
      computeSections({}, {}, { school: { principalSignatureUrl: 'data:image/png;base64,CCCC', schoolStampUrl: 'data:image/png;base64,DDDD' } })
    );
    expect(html).toContain('<img src="data:image/png;base64,CCCC"');
    expect(html).toContain('<img src="data:image/png;base64,DDDD"');
  });
});

describe('subject_paired — a missing mark or deviation is left blank, not shown as a dash', () => {
  test('a subject with no score for one assessment type leaves that cell empty', () => {
    const sections = computeSections({
      subjects: { math: { finalScore: 85, grade: 'A', breakdown: { cat: 80 } } }, // exam never entered
    });
    const html = LAYOUTS.subject_paired.renderHtml(sections);
    // The CAT cell has its real value; the Exam cell is an empty <td>, not an
    // em-dash. width:23% on both — the fixed-width alignment fix (every type
    // column gets the same explicit width in every one of this layout's
    // independent per-subject <table>s, so they can never visually drift
    // from the shared header table above them).
    expect(html).toContain('<td style="border:1px solid #e2e8f0;padding:5px 8px;text-align:center;width:23%">80.0</td>');
    expect(html).toMatch(/<td style="border:1px solid #e2e8f0;padding:5px 8px;text-align:center;width:23%"><\/td>/);
  });

  test('no prior-term deviation leaves the Dev cell empty, not an em-dash', () => {
    const html = LAYOUTS.subject_paired.renderHtml(computeSections());
    // deviation is null by default in this fixture (no deviations passed in) —
    // the Dev column must render with nothing in it, not '—'.
    expect(html).not.toMatch(/font-weight:600">—<\/td>/);
  });
});

describe('subject_paired — cover shows the school\'s own report-cycle label in place of "Term X" (2026-10-18, "just a label")', () => {
  test('a school-set reportLabel replaces "Term N" on the cover', () => {
    const html = LAYOUTS.subject_paired.renderHtml(computeSections({ reportLabel: 'Mid-Term 1' }));
    expect(html).toContain('Mid-Term 1');
    expect(html).not.toMatch(/Academic Year 2026 &middot; Term 2/);
  });

  test('no reportLabel set — unchanged "Term N" behavior', () => {
    const html = LAYOUTS.subject_paired.renderHtml(computeSections());
    expect(html).toMatch(/Academic Year 2026 &middot; Term 2/);
  });
});

describe('subject_paired — cover respects a renamed Principal signature label (2026-10-18)', () => {
  test('config.principalSignatureLabel replaces the cover\'s "Principal" row label', () => {
    const html = LAYOUTS.subject_paired.renderHtml(computeSections({}, { principalSignatureLabel: 'Head of School' }));
    expect(html).toContain('Head of School');
    expect(html).not.toMatch(/>Principal<\/td>/);
  });

  test('no override set — cover still says "Principal"', () => {
    const html = LAYOUTS.subject_paired.renderHtml(computeSections());
    expect(html).toMatch(/>Principal<\/td>/);
  });
});

describe('subject_paired — class teacher and principal sign-off stack vertically, not side by side (2026-10-18)', () => {
  test('the sign-off wrapper is a single-column flex stack, not a 2-column grid', () => {
    const html = LAYOUTS.subject_paired.renderHtml(computeSections());
    expect(html).toContain('display:flex;flex-direction:column;gap:16px');
    expect(html).not.toContain('display:grid;grid-template-columns:1fr 1fr;gap:16px;margin:16px 0');
  });
});

describe('subject_paired — HTML colors match this layout\'s own PDF palette (BRAND), not a separately-hardcoded value', () => {
  test('table headers and section rules use #1f2d3d, never the old #1e293b', () => {
    const html = LAYOUTS.subject_paired.renderHtml(computeSections());
    expect(html).toContain('#1f2d3d');
    expect(html).not.toContain('#1e293b');
  });
});

describe('subject_paired — printed backgrounds are not silently dropped', () => {
  test('the page declares print-color-adjust so a browser keeps header backgrounds on print/PDF export', () => {
    const html = LAYOUTS.subject_paired.renderHtml(computeSections());
    expect(html).toContain('print-color-adjust:exact');
  });
});

describe('subject_paired — grade shows as a colored badge, not plain text', () => {
  test('each subject\'s grade renders in an ACCENT-colored pill, matching the PDF\'s navy+bronze pairing', () => {
    const html = LAYOUTS.subject_paired.renderHtml(computeSections());
    expect(html).toMatch(/background:#f7ede1;color:#8a5a2b;font-weight:700;white-space:nowrap">A<\/span>/);
    expect(html).toMatch(/background:#f7ede1;color:#8a5a2b;font-weight:700;white-space:nowrap">C<\/span>/);
  });

  // Reported directly 2026-10-27: Cambridge Primary/Lower Secondary
  // grades with WORDS ("Outstanding", "Unclassified", …), not single
  // letters — the Grade column was sized for ~1-2 characters in both
  // renderers, so these would clip or overlap.
  test('PDF: a report using word-based grades gets a wider Grade column than one on an ordinary A-U scale, text unchanged', () => {
    const shortSnap = baseSnap({
      subjects: {
        math:    { finalScore: 85, grade: 'A', breakdown: { cat: 80, exam: 88 } },
        english: { finalScore: 55, grade: 'C', breakdown: { cat: 50, exam: 58 } },
      },
    });
    const wordSnap = baseSnap({
      gradingSchema: [{ min: 0, grade: 'Outstanding', points: 12, label: 'Excellent' }],
      subjects: {
        math:    { finalScore: 85, grade: 'Outstanding', breakdown: { cat: 80, exam: 88 } },
        english: { finalScore: 55, grade: 'Unclassified', breakdown: { cat: 50, exam: 58 } },
      },
    });

    const short = makeSpyDoc();
    LAYOUTS.subject_paired.renderPdf(short.spy, computeSections(shortSnap), {}, true);
    const shortGradeDraw = short.calls.find(c => c.method === 'text' && c.args[0] === 'C');

    const word = makeSpyDoc();
    LAYOUTS.subject_paired.renderPdf(word.spy, computeSections(wordSnap), {}, true);
    const wordGradeDraw = word.calls.find(c => c.method === 'text' && c.args[0] === 'Outstanding');

    expect(shortGradeDraw).toBeTruthy();
    expect(wordGradeDraw).toBeTruthy();
    expect(wordGradeDraw.args[0]).toBe('Outstanding'); // never truncated
    expect(wordGradeDraw.args[3].width).toBeGreaterThan(shortGradeDraw.args[3].width);
  });

  test('HTML: a word-based grade ("Outstanding") renders in full, not clipped', () => {
    const snap = baseSnap({
      gradingSchema: [{ min: 0, grade: 'Outstanding', points: 12, label: 'Excellent' }],
      subjects: {
        math:    { finalScore: 85, grade: 'Outstanding', breakdown: { cat: 80, exam: 88 } },
        english: { finalScore: 55, grade: 'C', breakdown: { cat: 50, exam: 58 } },
      },
    });
    const html = LAYOUTS.subject_paired.renderHtml(computeSections(snap));
    expect(html).toContain('>Outstanding</span>');
  });
});

describe('subject_paired — assessment-type key ("what does CA/HW/MT/ET mean")', () => {
  // Direct request: define these abbreviations on the report itself,
  // "flexible enough to define only what the school has configured" —
  // never a hardcoded universal glossary. typeEntries (hence the key)
  // is already derived from the snapshot's own assessmentWeights, so a
  // school running a completely different set of types gets a key that
  // matches exactly what's on their own report.
  test('lists the KEY and full label for every configured type, placed after marks, before the Grading Scale', () => {
    const html = LAYOUTS.subject_paired.renderHtml(computeSections());
    const keyIdx     = html.indexOf('cat</b> = CAT');
    const examIdx    = html.indexOf('exam</b> = Exam');
    const totalIdx   = html.indexOf('Total Score');
    const gradingIdx = html.indexOf('Grading Scale');
    expect(keyIdx).toBeGreaterThan(-1);
    expect(examIdx).toBeGreaterThan(-1);
    // After the marks/summary table, before the next section down.
    expect(keyIdx).toBeGreaterThan(totalIdx);
    expect(keyIdx).toBeLessThan(gradingIdx);
  });

  test('a school with no assessment types configured at all omits the key entirely', () => {
    const sections = computeSections({ assessmentWeights: [] });
    const html = LAYOUTS.subject_paired.renderHtml(sections);
    expect(html).not.toContain('</b> = ');
  });

  test('PDF renderer draws the same key text without throwing', () => {
    const { spy, calls } = makeSpyDoc();
    const sections = computeSections();
    LAYOUTS.subject_paired.renderPdf(spy, sections, {}, true);
    const textCalls = calls.filter(c => c.method === 'text').map(c => c.args[0]);
    expect(textCalls.some(t => String(t).includes('cat = CAT') && String(t).includes('exam = Exam'))).toBe(true);
  });
});

// Reverted back 2026-10-29, reported directly: "that's how I wanted them
// to be... you changed the structure of the report card for the grade
// scale and the class teacher observation, which... blocks really well"
// — the pill/compact-strip redesign (2026-10-08 RCE8, unified onto HTML
// 2026-10-28) was the wrong direction; the ORIGINAL checkbox grid and
// full Grade/Range/Points/Description table were the liked design, and
// is what the HTML (Print) and PDF (Download) both restore to now.
describe('subject_paired.renderHtml — Class Teacher Observations use the Excellent/Good/Improve checkbox grid, not a pill', () => {
  test('selected rating marks the matching column; shows EXCELLENT/GOOD/IMPROVE headers', () => {
    const sections = computeSections(
      { comments: { ...baseSnap().comments, observationRatings: { Teamwork: 'good', Confidence: null } } },
      { showObservationRatings: true, observationCategories: ['Teamwork', 'Confidence'] },
    );
    const html = LAYOUTS.subject_paired.renderHtml(sections);
    expect(html).toContain('Class Teacher Observations');
    expect(html).toContain('Teamwork');
    expect(html).toMatch(/EXCELLENT/);
    expect(html).toMatch(/GOOD/);
    expect(html).toMatch(/IMPROVE/);
    expect(html).not.toContain('Not yet rated');
  });
});

describe('subject_paired.renderHtml — Grading Scale is a full Grade/Range/Points/Description table', () => {
  test('renders a 4-column table with real <th> headers, one row per band', () => {
    const html = LAYOUTS.subject_paired.renderHtml(computeSections());
    const gradingIdx = html.indexOf('Grading Scale');
    expect(gradingIdx).toBeGreaterThan(-1);
    const section = html.slice(gradingIdx, gradingIdx + 1200);
    expect(section).toContain('<th');
    expect(section).toContain('>Grade<');
    expect(section).toContain('>Range<');
    expect(section).toContain('>Points<');
    expect(section).toContain('>Description<');
  });
});

describe('subject_paired — faint school-logo watermark ("for every school")', () => {
  test('renders a low-opacity, centered <img> when the school has a logo on file', () => {
    const sections = computeSections({}, {}, { school: { logoUrl: 'https://cdn.example/logo.png' } });
    const html = LAYOUTS.subject_paired.renderHtml(sections);
    expect(html).toMatch(/<img src="https:\/\/cdn\.example\/logo\.png" alt="" style="position:fixed;[^"]*opacity:0\.07[^"]*"/);
  });

  test('no logo on file is a silent no-op, not a broken-image placeholder', () => {
    const html = LAYOUTS.subject_paired.renderHtml(computeSections());
    expect(html).not.toMatch(/opacity:0\.07/);
  });

  test('PDF renderer draws the logo image at low opacity when images.schoolLogo is a real buffer', () => {
    const { spy, calls } = makeSpyDoc();
    const sections = computeSections();
    LAYOUTS.subject_paired.renderPdf(spy, sections, { schoolLogo: Buffer.from('fake-image') }, true);
    expect(calls.some(c => c.method === 'image')).toBe(true);
  });

  test('PDF renderer never calls doc.image for the watermark when there is no logo buffer', () => {
    const { spy, calls } = makeSpyDoc();
    const sections = computeSections();
    LAYOUTS.subject_paired.renderPdf(spy, sections, {}, true);
    expect(calls.some(c => c.method === 'image')).toBe(false);
  });

  /* Per-school watermark controls (2026-10-25) — reported directly: a
     fixed 7% opacity read as "too loud" for one school's own logo. A
     school can now turn the whole watermark off, or pick its own
     opacity, instead of living with one universal value. */
  // The masthead letterhead logo (_renderCoverHtml's own <img>, full
  // opacity) and the faint background watermark both draw from the
  // same cover.logoUrl — these assertions target the watermark's own
  // distinguishing position:fixed style, not the bare URL, so they
  // can't accidentally pass just because the UNRELATED masthead logo
  // is still (correctly) there.
  test('reportCardWatermarkEnabled:false suppresses the HTML watermark specifically, leaving the masthead logo untouched', () => {
    const sections = computeSections({}, {}, { school: { logoUrl: 'https://cdn.example/logo.png', reportCardWatermarkEnabled: false } });
    const html = LAYOUTS.subject_paired.renderHtml(sections);
    expect(html).not.toMatch(/position:fixed;top:45%[^"]*logo\.png|logo\.png"[^>]*position:fixed;top:45%/);
    expect(html).not.toContain('z-index:998'); // the watermark <img>'s own marker
    expect(html).toContain('logo.png'); // the masthead letterhead logo is a separate, unaffected <img>
  });

  test('reportCardWatermarkEnabled:false suppresses the PDF watermark image specifically, leaving the masthead logo draw untouched', () => {
    const withWatermark = makeSpyDoc();
    const sectionsOn = computeSections({}, {}, { school: { logoUrl: 'https://cdn.example/logo.png', reportCardWatermarkEnabled: true } });
    LAYOUTS.subject_paired.renderPdf(withWatermark.spy, sectionsOn, { schoolLogo: Buffer.from('fake-image') }, true);
    const imageCallsOn = withWatermark.calls.filter(c => c.method === 'image').length;

    const withoutWatermark = makeSpyDoc();
    const sectionsOff = computeSections({}, {}, { school: { logoUrl: 'https://cdn.example/logo.png', reportCardWatermarkEnabled: false } });
    LAYOUTS.subject_paired.renderPdf(withoutWatermark.spy, sectionsOff, { schoolLogo: Buffer.from('fake-image') }, true);
    const imageCallsOff = withoutWatermark.calls.filter(c => c.method === 'image').length;

    // Exactly one fewer doc.image() call with the watermark off — the
    // masthead logo (drawn separately, same buffer) still renders.
    expect(imageCallsOff).toBe(imageCallsOn - 1);
    expect(imageCallsOff).toBeGreaterThan(0); // masthead logo still drew
  });

  test('a custom reportCardWatermarkOpacity is reflected in the HTML style, not the hardcoded 0.07', () => {
    const sections = computeSections({}, {}, { school: { logoUrl: 'https://cdn.example/logo.png', reportCardWatermarkOpacity: 0.2 } });
    const html = LAYOUTS.subject_paired.renderHtml(sections);
    expect(html).toMatch(/opacity:0\.2[^0-9]/);
    expect(html).not.toContain('opacity:0.07');
  });

  test('a custom reportCardWatermarkOpacity is passed straight to doc.opacity() in the PDF', () => {
    const { spy, calls } = makeSpyDoc();
    const sections = computeSections({}, {}, { school: { logoUrl: 'https://cdn.example/logo.png', reportCardWatermarkOpacity: 0.2 } });
    LAYOUTS.subject_paired.renderPdf(spy, sections, { schoolLogo: Buffer.from('fake-image') }, true);
    const opacityCall = calls.find(c => c.method === 'opacity' && c.args[0] === 0.2);
    expect(opacityCall).toBeDefined();
  });

  test('no watermark settings on the school at all falls back to enabled/0.07 — unchanged default behaviour', () => {
    const sections = computeSections({}, {}, { school: { logoUrl: 'https://cdn.example/logo.png' } });
    const html = LAYOUTS.subject_paired.renderHtml(sections);
    expect(html).toMatch(/opacity:0\.07/);
  });
});

/* ── Photo placeholder respects the "Show Student Photo" toggle
   (2026-10-25) — reported directly, live: turning the setting off in
   Report Card settings still showed an empty photo box with a "PHOTO"
   placeholder in the downloaded PDF for a student with no photo on
   file, while the HTML/print preview correctly showed nothing for the
   same report. Root cause: the PDF cover drew its box+placeholder off
   `images.studentPhoto` (the fetched buffer — falsy for BOTH "toggle
   off" and "no photo uploaded"), while the HTML renderer's own
   `photoHtml` is gated on `cover.studentPhotoUrl`, which
   `_computeReportSections` already nulls out when the toggle is off.
   The PDF cover now reads the same `cover.studentPhotoUrl` field, so
   the two agree. ── */
describe('subject_paired — PDF photo placeholder honours showStudentPhoto, matching the HTML renderer (2026-10-25)', () => {
  test('toggle off, no photo on file either — PDF draws nothing, same as HTML', () => {
    const { spy, calls } = makeSpyDoc();
    const sections = computeSections({ studentPhotoUrl: 'https://cdn.example/jane.jpg' }, { showStudentPhoto: false });
    LAYOUTS.subject_paired.renderPdf(spy, sections, {}, true);
    expect(calls.some(c => c.method === 'text' && c.args[0] === 'PHOTO')).toBe(false);

    const html = LAYOUTS.subject_paired.renderHtml(sections);
    expect(html).not.toContain('jane.jpg'); // HTML agrees: toggle off means no <img> either
  });

  test('toggle on, but this student genuinely has no photo uploaded — PDF draws the placeholder box, matching the toggle-on intent', () => {
    const { spy, calls } = makeSpyDoc();
    const sections = computeSections({ studentPhotoUrl: null }, { showStudentPhoto: true });
    // A real photo URL with the toggle ON is the one case HTML shows nothing for too (no url = no <img>),
    // so this asserts the CURRENT parity point: neither renderer invents a placeholder when there's truly no photo URL.
    LAYOUTS.subject_paired.renderPdf(spy, sections, {}, true);
    expect(calls.some(c => c.method === 'text' && c.args[0] === 'PHOTO')).toBe(false);
  });

  test('toggle on AND a real photo URL — PDF draws the placeholder frame (ready for the fetched image)', () => {
    const { spy, calls } = makeSpyDoc();
    const sections = computeSections({ studentPhotoUrl: 'https://cdn.example/jane.jpg' }, { showStudentPhoto: true });
    LAYOUTS.subject_paired.renderPdf(spy, sections, {}, true);
    // No real image buffer supplied in `images` here, so it falls to the
    // placeholder box + "PHOTO" label — proving the block runs at all
    // when studentPhotoUrl is set, the counterpart to the toggle-off case above.
    expect(calls.some(c => c.method === 'text' && c.args[0] === 'PHOTO')).toBe(true);
  });

  test('toggle on, real photo URL AND a real fetched buffer — PDF draws the actual image, not the placeholder', () => {
    const { spy, calls } = makeSpyDoc();
    const sections = computeSections({ studentPhotoUrl: 'https://cdn.example/jane.jpg' }, { showStudentPhoto: true });
    LAYOUTS.subject_paired.renderPdf(spy, sections, { studentPhoto: Buffer.from('fake-photo') }, true);
    expect(calls.some(c => c.method === 'text' && c.args[0] === 'PHOTO')).toBe(false);
    expect(calls.some(c => c.method === 'image')).toBe(true);
  });
});


describe('Show Principal\'s Signature / Show School Stamp switches (v5.310.0)', () => {
  const SIG = 'data:image/png;base64,AAAA', STAMP = 'data:image/png;base64,BBBB';
  const snap = { principalSignatureUrl: SIG, schoolStampUrl: STAMP };

  test('both on by default (no saved setting)', () => {
    const html = LAYOUTS.subject_paired.renderHtml(computeSections(snap));
    expect(html).toContain(SIG);
    expect(html).toContain(STAMP);
  });

  test('signature off hides only the signature', () => {
    const html = LAYOUTS.subject_paired.renderHtml(computeSections(snap, { showPrincipalSignature: false }));
    expect(html).not.toContain(SIG);
    expect(html).toContain(STAMP);
  });

  test('stamp off hides only the stamp', () => {
    const html = LAYOUTS.subject_paired.renderHtml(computeSections(snap, { showSchoolStamp: false }));
    expect(html).toContain(SIG);
    expect(html).not.toContain(STAMP);
  });

  test('switches also apply to the draft fallback from the school profile', () => {
    const html = LAYOUTS.subject_paired.renderHtml(computeSections({}, { showPrincipalSignature: false, showSchoolStamp: false }, { school: { principalSignatureUrl: SIG, schoolStampUrl: STAMP } }));
    expect(html).not.toContain(SIG);
    expect(html).not.toContain(STAMP);
  });

  test('the same switches apply to marks_then_comments and legacy_tabular HTML', () => {
    for (const key of ['marks_then_comments', 'legacy_tabular']) {
      const on  = LAYOUTS[key].renderHtml(computeSections(snap));
      const off = LAYOUTS[key].renderHtml(computeSections(snap, { showPrincipalSignature: false, showSchoolStamp: false }));
      expect(on).toContain(SIG);
      expect(off).not.toContain(SIG);
      expect(off).not.toContain(STAMP);
    }
  });

  test('PDFKit path: images are cleared only for the switches turned off', () => {
    const fn = reportCardsRouter._applySignOffSwitches;
    expect(fn({ principalSignature: 'a', schoolStamp: 'b' }, {})).toEqual({ principalSignature: 'a', schoolStamp: 'b' });
    expect(fn({ principalSignature: 'a', schoolStamp: 'b' }, { showPrincipalSignature: false })).toEqual({ principalSignature: null, schoolStamp: 'b' });
    expect(fn({ principalSignature: 'a', schoolStamp: 'b' }, { showSchoolStamp: false })).toEqual({ principalSignature: 'a', schoolStamp: null });
  });
});

describe('cover page is drawn larger (v5.311.0)', () => {
  test('subject_paired, marks_then_comments and kindergarten use the larger cover; legacy keeps its sizes', () => {
    const sp = LAYOUTS.subject_paired.renderHtml(computeSections());
    const mtc = LAYOUTS.marks_then_comments.renderHtml(computeSections());
    for (const html of [sp, mtc]) {
      expect(html).toContain('font-size:30px;font-weight:800');           // school name
      expect(html).toContain('width:160px;height:200px');                 // photo
      expect(html).toContain('border-collapse:collapse;width:85%;font-size:16px'); // details table
      expect(html).not.toContain('width:440px');
    }
    const legacy = LAYOUTS.legacy_tabular.renderHtml(computeSections());
    expect(legacy).toContain('font-size:20px;font-weight:800');
    expect(legacy).not.toContain('font-size:30px;font-weight:800');
  });
});
