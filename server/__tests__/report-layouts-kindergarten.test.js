/* ============================================================
   server/utils/report-layouts.js — kindergarten renderer

   Reported directly, in two rounds:
   1. Turning off Ranking or Principal's Comment in Report Card settings
      should mean the block never appears, not even blank. The non-KG
      layouts (legacy_tabular, subject_paired, marks_then_comments)
      already honoured showClassTeacherRemark/showPrincipalRemark via
      _computeReportSections — the KG path never read either flag at
      all, only ever hiding a remark block when its text happened to be
      empty. Ranking has no KG equivalent to begin with (no rank/GPA
      concept for a competency-band report) — nothing to gate there.
   2. Turning the comment off then also hid the person's NAME and
      SIGNATURE — a separate School Settings concept (who the principal
      is, their uploaded signature) that must not depend on a Report
      Card comment toggle. The toggle now gates ONLY the "General
      Comment" banner + text; the name/signature row renders whenever
      there's a name to attribute it to, regardless of the toggle.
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
    'registerFont', 'lineWidth',
    // Logo watermark — doc.opacity() scopes to image draws too, unlike
    // fillOpacity (text-only).
    'opacity',
  ];
  for (const m of methods) {
    spy[m] = (...args) => { calls.push({ method: m, args }); return spy; };
  }
  spy.heightOfString = (text, opts = {}) => {
    const width = opts.width || 400;
    const charsPerLine = Math.max(10, Math.floor(width / 5));
    const lines = Math.max(1, Math.ceil(String(text ?? '').length / charsPerLine));
    return lines * 12;
  };
  return { spy, calls };
}

function baseSnap(overrides = {}) {
  return {
    status: 'published', superseded: false, version: 1,
    studentName: 'Jane Doe', admissionNo: 'ADM001', className: 'KG 2',
    streamName: 'East', academicYear: '2026', termNumber: 2, schoolName: 'Test School',
    kgSubjects: [{ name: 'Literacy', indicators: [{ text: 'Recognises letters', bandLabel: 'Proficient', bandGrade: 'P' }] }],
    comments: {
      classTeacherName: 'Mrs. Otieno', principalName: 'Dr. Kariuki',
      classTeacherRemark: 'Settling in well.', principalRemark: 'A pleasure to have in school.',
    },
    ...overrides,
  };
}

function computeSections(snapOverrides = {}, config = {}, extra = {}) {
  return reportCardsRouter._computeKgReportSections(baseSnap(snapOverrides), config, extra);
}

describe('kindergarten.renderPdf — remark text honours its toggle; name/signature do not', () => {
  test('both boxes draw by default (showClassTeacherRemark/showPrincipalRemark default true)', () => {
    const { spy, calls } = makeSpyDoc();
    LAYOUTS.kindergarten.renderPdf(spy, computeSections(), {}, true);
    const texts = calls.filter(c => c.method === 'text').map(c => c.args[0]);
    expect(texts).toContain('Settling in well.');
    expect(texts).toContain('A pleasure to have in school.');
    expect(texts).toContain('Mrs. Otieno');
    expect(texts).toContain('Dr. Kariuki');
  });

  test('turning Principal\'s Comment off removes the text but keeps the name', () => {
    const { spy, calls } = makeSpyDoc();
    const sections = computeSections({}, { showPrincipalRemark: false });
    LAYOUTS.kindergarten.renderPdf(spy, sections, {}, true);
    const texts = calls.filter(c => c.method === 'text').map(c => c.args[0]);
    expect(texts).not.toContain('A pleasure to have in school.');
    expect(texts).toContain('Dr. Kariuki');
    // Class teacher's box is untouched by the other toggle.
    expect(texts).toContain('Settling in well.');
  });

  test('turning Class Teacher\'s Remark off removes only that text, keeping their name', () => {
    const { spy, calls } = makeSpyDoc();
    const sections = computeSections({}, { showClassTeacherRemark: false });
    LAYOUTS.kindergarten.renderPdf(spy, sections, {}, true);
    const texts = calls.filter(c => c.method === 'text').map(c => c.args[0]);
    expect(texts).not.toContain('Settling in well.');
    expect(texts).toContain('Mrs. Otieno');
    expect(texts).toContain('A pleasure to have in school.');
  });
});

describe('kindergarten.renderHtml — remark text honours its toggle; name/signature do not', () => {
  test('both render by default', () => {
    const html = LAYOUTS.kindergarten.renderHtml(computeSections());
    expect(html).toContain('Settling in well.');
    expect(html).toContain('A pleasure to have in school.');
  });

  test('each toggle independently removes its own TEXT, not the other\'s, and not either name', () => {
    const onlyPrincipalText = LAYOUTS.kindergarten.renderHtml(computeSections({}, { showClassTeacherRemark: false }));
    expect(onlyPrincipalText).not.toContain('Settling in well.');
    expect(onlyPrincipalText).toContain('A pleasure to have in school.');
    expect(onlyPrincipalText).toContain('Mrs. Otieno');

    const onlyClassTeacherText = LAYOUTS.kindergarten.renderHtml(computeSections({}, { showPrincipalRemark: false }));
    expect(onlyClassTeacherText).toContain('Settling in well.');
    expect(onlyClassTeacherText).not.toContain('A pleasure to have in school.');
    expect(onlyClassTeacherText).toContain('Dr. Kariuki');
  });

  test('both off removes both comment texts and banners, but both names still show', () => {
    const html = LAYOUTS.kindergarten.renderHtml(
      computeSections({}, { showClassTeacherRemark: false, showPrincipalRemark: false })
    );
    expect(html).not.toContain('Settling in well.');
    expect(html).not.toContain('A pleasure to have in school.');
    expect(html).not.toContain("'s General Comment");
    expect(html).toContain('Mrs. Otieno');
    expect(html).toContain('Dr. Kariuki');
  });

  test('no name and both toggles off means no block at all — nothing to attribute it to and nothing enabled', () => {
    const html = LAYOUTS.kindergarten.renderHtml(
      computeSections(
        { comments: { classTeacherName: '', principalName: '', classTeacherRemark: '', principalRemark: '' } },
        { showClassTeacherRemark: false, showPrincipalRemark: false },
      )
    );
    expect(html).not.toContain("'s General Comment");
  });
});

describe('kindergarten — faint school-logo watermark ("for every school")', () => {
  // No assessment-type key here — Kindergarten uses competency bands,
  // not CA/HW/MT/ET, so that section doesn't apply to this layout.
  test('renders a low-opacity, centered <img> when the school has a logo on file', () => {
    const html = LAYOUTS.kindergarten.renderHtml(computeSections({}, {}, { school: { logoUrl: 'https://cdn.example/logo.png' } }));
    expect(html).toMatch(/<img src="https:\/\/cdn\.example\/logo\.png" alt="" style="position:fixed;[^"]*opacity:0\.07[^"]*"/);
  });

  test('no logo on file is a silent no-op', () => {
    const html = LAYOUTS.kindergarten.renderHtml(computeSections());
    expect(html).not.toMatch(/opacity:0\.07/);
  });

  test('PDF renderer draws the logo image when images.schoolLogo is a real buffer, skips it otherwise', () => {
    const sections = computeSections();
    const withLogo = makeSpyDoc();
    LAYOUTS.kindergarten.renderPdf(withLogo.spy, sections, { schoolLogo: Buffer.from('fake-image') }, true);
    expect(withLogo.calls.some(c => c.method === 'image')).toBe(true);

    const withoutLogo = makeSpyDoc();
    LAYOUTS.kindergarten.renderPdf(withoutLogo.spy, sections, {}, true);
    expect(withoutLogo.calls.some(c => c.method === 'image')).toBe(false);
  });
});

describe('kindergarten — band-only scoring (2026-10-23): subject/overall show the band, not a percentage', () => {
  function bandOnlySnap(overrides = {}) {
    return baseSnap({
      kgSubjects: [{
        name: 'Literacy',
        indicators: [{ text: 'Recognises letters', bandLabel: 'Secure', bandGrade: 'A', score: null, maxScore: null }],
        bandOnly: true, subjectBandLabel: 'Secure', subjectGrade: 'A', subjectAvgPct: 71.4,
      }],
      overallBandOnly: true, overallBandLabel: 'Secure', overallGrade: 'A', overallAvgPct: 71.4,
      ...overrides,
    });
  }

  test('HTML: subject average shows the band label, never the percentage', () => {
    const html = LAYOUTS.kindergarten.renderHtml(computeSections(bandOnlySnap()));
    expect(html).toContain('SUBJECT AVERAGE');
    expect(html).toMatch(/Secure[^%]*— Grade A/);
    expect(html).not.toContain('71.4%');
  });

  test('HTML: overall average shows the band label, never the percentage, and no numeric grading key', () => {
    const html = LAYOUTS.kindergarten.renderHtml(computeSections(bandOnlySnap()));
    expect(html).toContain('OVERALL AVERAGE');
    expect(html).not.toContain('71.4%');
    expect(html).not.toContain('Grading Scale');
  });

  test('a non-band-only subject in the SAME report still shows its real percentage', () => {
    const snap = bandOnlySnap({
      kgSubjects: [
        { name: 'Literacy', indicators: [], bandOnly: true, subjectBandLabel: 'Secure', subjectGrade: 'A', subjectAvgPct: 71.4 },
        { name: 'Numeracy', indicators: [], bandOnly: false, subjectGrade: 'B', subjectAvgPct: 68.2 },
      ],
    });
    const html = LAYOUTS.kindergarten.renderHtml(computeSections(snap));
    expect(html).toContain('68.2%');
    expect(html).not.toContain('71.4%'); // the band-only subject's own % stays hidden
  });

  test('PDF: draws the band label text, not a percentage string, for a band-only subject/overall', () => {
    const { spy, calls } = makeSpyDoc();
    LAYOUTS.kindergarten.renderPdf(spy, computeSections(bandOnlySnap()), {}, true);
    const texts = calls.filter(c => c.method === 'text').map(c => c.args[0]);
    expect(texts.some(t => typeof t === 'string' && t.includes('Secure'))).toBe(true);
    expect(texts.some(t => typeof t === 'string' && t.includes('71.4%'))).toBe(false);
  });
});

describe('kindergarten — "Show grade column" (kgDisplay.showGrade) also hides the Subject/Overall Average Grade suffix (2026-10-26)', () => {
  // Reported directly: a school wants Indicator/Performance Band/Score
  // kept but Grade dropped entirely from a KG competency report. The
  // existing toggle only ever hid the per-indicator GRADE column —
  // the Subject Average and Overall Average rows printed "— Grade A"
  // unconditionally, independent of the toggle, in both renderers.
  function bandOnlySnap(overrides = {}) {
    return baseSnap({
      kgSubjects: [{
        name: 'Literacy',
        indicators: [{ text: 'Recognises letters', bandLabel: 'Secure', bandGrade: 'A', score: 9, maxScore: 9 }],
        bandOnly: true, subjectBandLabel: 'Secure', subjectGrade: 'A', subjectAvgPct: 71.4,
      }],
      overallBandOnly: true, overallBandLabel: 'Secure', overallGrade: 'A', overallAvgPct: 71.4,
      kgDisplay: { showGrade: false },
      ...overrides,
    });
  }

  test('HTML: showGrade=false drops "Grade" from both Subject Average and Overall Average, and the per-indicator GRADE column', () => {
    const html = LAYOUTS.kindergarten.renderHtml(computeSections(bandOnlySnap()));
    expect(html).toContain('SUBJECT AVERAGE');
    expect(html).toContain('Secure');
    expect(html).not.toContain('Grade A');
    expect(html).not.toContain('>GRADE<');
  });

  test('HTML: showGrade=true (default) still shows "Grade" on both Subject Average and Overall Average', () => {
    const html = LAYOUTS.kindergarten.renderHtml(computeSections(bandOnlySnap({ kgDisplay: { showGrade: true } })));
    expect(html).toMatch(/Secure[^%]*— Grade A/);
    expect(html).toContain('>GRADE<');
  });

  test('PDF: showGrade=false drops the Grade suffix from the Overall Average headline text', () => {
    const { spy, calls } = makeSpyDoc();
    LAYOUTS.kindergarten.renderPdf(spy, computeSections(bandOnlySnap()), {}, true);
    const texts = calls.filter(c => c.method === 'text').map(c => c.args[0]);
    expect(texts.some(t => typeof t === 'string' && t === 'Secure')).toBe(true);
    expect(texts.some(t => typeof t === 'string' && /Secure\s+A/.test(t))).toBe(false);
  });
});

describe('kindergarten HTML — principal signature and school stamp (v5.309.0)', () => {
  const SIG = 'https://cdn.example/sig.png', STAMP = 'https://cdn.example/stamp.png';

  test('a published snapshot draws its frozen signature and stamp', () => {
    const html = LAYOUTS.kindergarten.renderHtml(computeSections({ principalSignatureUrl: SIG, schoolStampUrl: STAMP }));
    expect(html).toContain(`src="${SIG}"`);
    expect(html).toContain(`src="${STAMP}"`);
  });

  test('a draft preview with no snapshot copy falls back to the school profile', () => {
    const html = LAYOUTS.kindergarten.renderHtml(computeSections({ status: 'draft' }, {}, { school: { principalSignatureUrl: SIG, schoolStampUrl: STAMP } }));
    expect(html).toContain(`src="${SIG}"`);
    expect(html).toContain(`src="${STAMP}"`);
  });

  test('the snapshot copy wins over a later change to the school profile', () => {
    const html = LAYOUTS.kindergarten.renderHtml(computeSections({ principalSignatureUrl: SIG }, {}, { school: { principalSignatureUrl: 'https://cdn.example/new.png' } }));
    expect(html).toContain(`src="${SIG}"`);
    expect(html).not.toContain('new.png');
  });

  test('signature and stamp go on the principal block only, once each', () => {
    const html = LAYOUTS.kindergarten.renderHtml(computeSections({ principalSignatureUrl: SIG, schoolStampUrl: STAMP }));
    expect(html.split(SIG).length - 1).toBe(1);
    expect(html.split(STAMP).length - 1).toBe(1);
    expect(html.indexOf(SIG)).toBeGreaterThan(html.indexOf('Mrs. Otieno'));
  });

  test('the signature still shows when the principal comment is turned off', () => {
    const html = LAYOUTS.kindergarten.renderHtml(computeSections({ principalSignatureUrl: SIG }, { showPrincipalRemark: false }));
    expect(html).toContain(`src="${SIG}"`);
    expect(html).not.toContain('A pleasure to have in school.');
  });

  test('no images when the school has none uploaded', () => {
    const html = LAYOUTS.kindergarten.renderHtml(computeSections());
    expect(html).not.toMatch(/sig\.png|stamp\.png/);
  });

  test('a renamed principal label (e.g. Team Leader) is used on the cover and the sign-off', () => {
    const html = LAYOUTS.kindergarten.renderHtml(computeSections({}, { principalSignatureLabel: 'Team Leader' }));
    expect(html).toContain('Team Leader');
    expect(html).toContain("Team Leader's General Comment");
  });
});


describe('kindergarten — Show Principal\'s Signature / Show School Stamp switches (v5.310.0)', () => {
  const SIG = 'https://cdn.example/sig.png', STAMP = 'https://cdn.example/stamp.png';
  test('turned off, neither is drawn; the name still shows', () => {
    const html = LAYOUTS.kindergarten.renderHtml(computeSections({ principalSignatureUrl: SIG, schoolStampUrl: STAMP }, { showPrincipalSignature: false, showSchoolStamp: false }));
    expect(html).not.toContain(SIG);
    expect(html).not.toContain(STAMP);
    expect(html).toContain('Dr. Kariuki');
  });
  test('each switch is independent', () => {
    const a = LAYOUTS.kindergarten.renderHtml(computeSections({ principalSignatureUrl: SIG, schoolStampUrl: STAMP }, { showSchoolStamp: false }));
    expect(a).toContain(SIG); expect(a).not.toContain(STAMP);
    const b = LAYOUTS.kindergarten.renderHtml(computeSections({ principalSignatureUrl: SIG, schoolStampUrl: STAMP }, { showPrincipalSignature: false }));
    expect(b).not.toContain(SIG); expect(b).toContain(STAMP);
  });
});


describe('kindergarten cover is drawn larger (v5.311.0)', () => {
  test('larger school name, photo and details table', () => {
    const html = LAYOUTS.kindergarten.renderHtml(computeSections());
    expect(html).toContain('font-size:30px;font-weight:800');
    expect(html).toContain('width:160px;height:200px');
    expect(html).toContain('border-collapse:collapse;width:85%;font-size:16px');
  });
});
