/* ============================================================
   Msingi — Report Card Layout Registry (RCE2)

   A pluggable set of renderers over the one shared IR that
   report-cards.js's _computeReportSections produces. Every layout gets
   the exact same data (marks, comments, attendance, behaviour, ranking,
   grading key, cover fields) — a layout only decides how that data is
   arranged on the page, never what data exists (Report Card Template
   Engine plan, Architecture section).

   `legacy_tabular` below is today's exact PDF/HTML output, moved here
   verbatim (byte-for-byte, zero behavior change) — kept forever as the
   renderer for snapshots published before this engine existed, or for
   any school that never configures a `report_card_templates` default.
   It is never offered as a choice for a NEW default assignment (see
   report-card-templates.js's LEGACY_TABULAR sentinel / LAYOUT_KEYS).

   New layouts (subject_paired — RCE3, marks_then_comments — RCE4) are
   added as additional entries in LAYOUTS, each exporting the same
   { label, renderPdf(doc, sections, images, isFirstPage), renderHtml(sections) }
   shape — report-cards.js dispatches through LAYOUTS[key], never
   branches on the key itself.
   ============================================================ */
'use strict';

const path = require('path');

/* ── RCE8 — premium institutional redesign: shared type system ──────
   Real embedded fonts (Lora/Work Sans/IBM Plex Mono, OFL-licensed TTFs
   under server/assets/fonts — see OFL.txt there), registered once per
   PDFDocument. subject_paired and marks_then_comments both draw through
   these names/colors so the two layouts share one visual system and
   can't drift apart on it, per the approved design spec. legacy_tabular
   is explicitly excluded (frozen, byte-for-byte, per this file's header
   comment) and keeps drawing with the plain Helvetica/blue palette it
   always has. */
const FONT_DIR = path.join(__dirname, '..', 'assets', 'fonts');
const FONTS = {
  serifRegular: 'RC-Serif-Regular', serifSemibold: 'RC-Serif-SemiBold', serifBold: 'RC-Serif-Bold',
  sansRegular: 'RC-Sans-Regular', sansItalic: 'RC-Sans-Italic', sansMedium: 'RC-Sans-Medium',
  sansSemibold: 'RC-Sans-SemiBold', sansBold: 'RC-Sans-Bold',
  monoRegular: 'RC-Mono-Regular', monoMedium: 'RC-Mono-Medium',
};
const FONT_FILES = {
  [FONTS.serifRegular]: 'Lora-Regular.ttf', [FONTS.serifSemibold]: 'Lora-SemiBold.ttf', [FONTS.serifBold]: 'Lora-Bold.ttf',
  [FONTS.sansRegular]: 'WorkSans-Regular.ttf', [FONTS.sansItalic]: 'WorkSans-Italic.ttf', [FONTS.sansMedium]: 'WorkSans-Medium.ttf',
  [FONTS.sansSemibold]: 'WorkSans-SemiBold.ttf', [FONTS.sansBold]: 'WorkSans-Bold.ttf',
  [FONTS.monoRegular]: 'IBMPlexMono-Regular.ttf', [FONTS.monoMedium]: 'IBMPlexMono-Medium.ttf',
};

/* Flexible Grade column width (2026-10-27, direct request) — Cambridge
   Primary/Lower Secondary grades student performance with WORDS
   ("Outstanding", "Unclassified", …), not single letters, so a column
   hardcoded to fit "A"/"B+" clips or overlaps real grade text for those
   schools. Measures every grade string that will actually be drawn in
   THIS report (plus the column header) in the exact font/size it's
   rendered with, and sizes the column to the widest one — a school on
   an ordinary A–U scale still gets the old ~42px column (nothing here
   grows unless the content actually needs it); `max` keeps one freak
   value from blowing out the whole table. The type-score columns
   (W_TYPE) absorb the difference automatically since they're already
   computed as "whatever's left of PAGE_WIDTH" in every active layout —
   nothing else needs to shrink by hand. */
function _gradeColWidth(doc, texts, { font, size, min = 42, max = 120, padding = 14 } = {}) {
  // Guarded for test doubles the same way _registerReportFonts above is —
  // a spy doc only stubs the drawing methods its own tests assert on, not
  // real text metrics, so this degrades to the old fixed `min` width
  // rather than throwing.
  if (typeof doc.widthOfString !== 'function') return min;
  doc.font(font).fontSize(size);
  const widest = texts.reduce((w, t) => Math.max(w, doc.widthOfString(String(t ?? ''))), 0);
  return Math.min(max, Math.max(min, Math.ceil(widest) + padding));
}

// Idempotent per doc — registerFont is cheap, but a flag avoids redoing
// it on every helper call. Guarded for test doubles that don't stub
// registerFont (a spy doc only needs the drawing methods it asserts on).
function _registerReportFonts(doc) {
  if (typeof doc.registerFont !== 'function' || doc._rcFontsRegistered) return;
  Object.entries(FONT_FILES).forEach(([name, file]) => doc.registerFont(name, path.join(FONT_DIR, file)));
  doc._rcFontsRegistered = true;
}

/* Draw a report's bottom-of-page footer without PDFKit silently starting a
   new page for it. Every layout positions the footer near the physical
   bottom edge (page.height - 55/56); PDFKit's page.maxY() is height minus
   the 40pt bottom margin, so each footer `.text()` call below the content
   box was treated as overflow and appended a fresh page. A 3-student bulk
   download came out as 12 pages (one real report + 3 near-blank footer
   pages per student) even though the individual report itself fit on one
   page. Temporarily zeroing the bottom margin lets the footer draw in
   place; restoring it afterwards keeps every other layout/page calculation
   unchanged. */
function _drawFooterInPlace(doc, draw) {
  const previousBottom = doc.page?.margins?.bottom;
  if (doc.page?.margins) doc.page.margins.bottom = 0;
  try {
    draw();
  } finally {
    if (doc.page?.margins && previousBottom != null) doc.page.margins.bottom = previousBottom;
  }
}

const INK = '#15171c', INK_SOFT = '#5b5f68', INK_FAINT = '#9195a0';
const SURFACE = '#f4f3f0', RULE = '#d8d6d0', RULE_SOFT = '#e8e6e1';
const BRAND = '#1f2d3d', BRAND_WASH = '#eef1f4', ACCENT = '#8a5a2b';
// Reported directly: "the report card is very dull... dark blue colour or
// reddish". The PDF renderers already pair BRAND (navy) with ACCENT (a
// warm bronze/terracotta) for exactly this kind of highlight; this HTML-
// only wash is ACCENT's own light tint, for a grade badge's background.
const ACCENT_WASH = '#f7ede1';
const FAIL_RED = '#b3261e', PASS_GREEN = '#2e7d32';

function _esc(str) {
  return String(str ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/* Grading Scale table, restored 2026-10-29 — reported directly: "that's
   how I wanted them to be... you changed the structure of the report
   card for the grade scale." subject_paired/marks_then_comments had this
   exact Grade/Range/Points/Description table until v5.170.0 (2026-10-08)
   compressed it to a one-line grade+range strip to match that day's PDF
   redesign; legacy_tabular's own copy (further below, untouched the
   whole time) still has it, which is how its exact original markup was
   recovered rather than rebuilt from memory. Shared here instead of
   pasted into each layout, same posture as _observationRatingsHtml. */
function _gradingScaleTableHtml(s) {
  if (!s.gradingKey.length) return '';
  const thS = `border:1px solid #cbd5e1;padding:5px 8px;background:${BRAND};color:#fff;font-size:9px;text-transform:uppercase;letter-spacing:.5px;text-align:center`;
  const tdS = 'border:1px solid #e2e8f0;padding:5px 8px';
  const tdC = `${tdS};text-align:center`;
  const rows = s.gradingKey.map(b => `
    <tr><td style="${tdC};font-weight:700">${_esc(b.grade)}</td><td style="${tdC}">${_esc(b.range)}</td>
        <td style="${tdC}">${_esc(b.points)}</td><td style="${tdS}">${_esc(b.label)}</td></tr>`).join('');
  return `
  <div style="margin:0 0 12px;page-break-inside:avoid;break-inside:avoid">
    <p style="font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:.6px;color:#475569;margin:0 0 4px">Grading Scale</p>
    <table style="width:100%;border-collapse:collapse;font-size:10px;max-width:480px">
      <thead><tr><th style="${thS}">Grade</th><th style="${thS}">Range</th><th style="${thS}">Points</th><th style="${thS};text-align:left">Description</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
  </div>`;
}

/* Class-teacher observation ratings grid (2026-09) — shared between the
   two "new" layouts (subject_paired, marks_then_comments); legacy_tabular
   is frozen and never renders it, same posture as every other RCE1
   toggle. Empty string when the school hasn't turned this on, or has
   turned it on but defined zero categories — same "zero trace when
   disabled" rule subjectTeacherCommentsEnabled already follows. */
// Redesigned per a shared reference layout: a grid of per-category cards
// (dark header bar + an Excellent/Good/Improve checkbox row each) instead
// of one long Category-vs-rating table — reported directly ("Class
// teacher observation, see the design"). 3 cards per row, wrapping to
// as many rows as the school has categories (2 rows of 3 for the
// 6-category default). Uses the report's own existing dark navy accent
// (already used for every other section header in this file) rather than
// introducing a new, inconsistent colour just for this one grid.
function _observationRatingsHtml(s) {
  if (!s.comments.showObservationRatings || !s.comments.observationRatings.length) return '';
  const LEVELS = [['excellent', 'Excellent'], ['good', 'Good'], ['improve', 'Improve']];
  const cards = s.comments.observationRatings.map(({ category, rating }) => `
    <div style="border:1px solid #cbd5e1;border-radius:6px;overflow:hidden">
      <div style="background:${BRAND};color:#fff;text-align:center;font-weight:700;font-size:10px;letter-spacing:.6px;padding:6px 4px;text-transform:uppercase">${_esc(category)}</div>
      <table style="width:100%;border-collapse:collapse;table-layout:fixed">
        <tr>${LEVELS.map(([, label], i) => `
          <td style="text-align:center;font-size:8px;font-weight:700;letter-spacing:.3px;color:#475569;padding:5px 2px;${i < 2 ? 'border-right:1px solid #e2e8f0;' : ''}">${label.toUpperCase()}</td>`).join('')}
        </tr>
        <tr>${LEVELS.map(([v], i) => `
          <td style="text-align:center;padding:7px 2px;border-top:1px solid #e2e8f0;${i < 2 ? 'border-right:1px solid #e2e8f0;' : ''}">
            <span style="display:inline-block;width:12px;height:12px;border:1.5px solid #475569;border-radius:2px;${rating === v ? `background:${BRAND}` : ''}"></span>
          </td>`).join('')}
        </tr>
      </table>
    </div>`).join('');
  // Reported directly, with a screenshot: the heading printed on one
  // page while the category grid (6 cards, wraps to 2 rows of 3) split
  // across the page boundary, leaving the second row with no heading at
  // all above it on its own page. page-break-inside:avoid (+ the
  // unprefixed break-inside for modern engines) keeps heading and grid
  // as one atomic unit — a browser that can't fit it on the current
  // page moves the WHOLE block to the next one instead of splitting it.
  return `
  <div style="margin:16px 0;page-break-inside:avoid;break-inside:avoid">
    <p style="font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:.6px;color:#475569;margin:0 0 8px">Class Teacher Observations</p>
    <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:10px">${cards}</div>
  </div>`;
}


// Reported directly: "I need... the footer see" (a reference design's
// prominent term-dates bar). closingDate/nextTermBegin already existed
// in the IR and in the Comments tab a school fills in, but were only
// ever rendered by legacy_tabular — subject_paired and marks_then_comments
// silently dropped them. One shared helper now, used by all three, so
// they can't drift apart again (same convention as _observationRatingsHtml).
function _termDatesFooterHtml(s) {
  if (!s.comments.closingDate && !s.comments.nextTermBegin) return '';
  const term = s.cover?.termNumber != null ? `Term ${_esc(s.cover.termNumber)}` : 'Term';
  return `
  <div style="display:grid;grid-template-columns:1fr 1fr;background:#e2e8f0;border-radius:4px;overflow:hidden;margin:16px 0 0;font-size:10px;font-weight:600;color:#334155">
    <div style="padding:8px 14px;border-right:1px solid #cbd5e1">${term} Ended on: ${s.comments.closingDate ? _esc(s.comments.closingDate) : '—'}</div>
    <div style="padding:8px 14px;text-align:right">Next Term begins on: ${s.comments.nextTermBegin ? _esc(s.comments.nextTermBegin) : '—'}</div>
  </div>`;
}

// Sports & Talent — same "previously legacy_tabular-only" gap as the
// dates above, split out as its own small field now that the dates have
// their own prominent bar instead of sharing a 3-column grid with it.
function _sportsAndTalentHtml(s) {
  if (!s.comments.sportsAndTalent) return '';
  return `
  <div style="margin:16px 0 0">
    <p style="font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:.6px;color:#475569;margin:0 0 4px">Sports &amp; Talent</p>
    <p style="margin:0;padding:6px 10px;border:1px solid #e2e8f0;border-radius:4px;font-size:11px;white-space:pre-line">${_esc(s.comments.sportsAndTalent)}</p>
  </div>`;
}

// One signer's full block — banner header, remark text, then a proper
// sign-off row (signature image above the line, name below it, role/
// title below the name, a "Date:" alongside) — redesigned per a shared
// reference layout (reported directly: the old layout put the name
// ABOVE the comment box and just a bare label under the line, with no
// date at all). Used for both Class Teacher and Principal — stampUrl is
// only ever passed for the Principal's block (there's no "class teacher
// stamp" concept), matching every prior fix's "only Principal/stamp" posture.
// Reported directly: turning off "Show Principal's Comment" also hid the
// principal's own NAME and SIGNATURE — the two were never independent
// concepts here, even though the comment text and the fact of who signed
// the report are different things a school may want to control separately
// (the name/signature are configured in main School Settings, under a
// completely different save button, and should not depend on a Report
// Card toggle). `showRemark` (default true, so every existing caller is
// unaffected) now gates ONLY the "General Comment" banner + text; the
// signature row (image, name, role label, stamp, date) always renders
// when this function is called at all.
function _remarkSignOffHtml({ roleLabel, personName, remarkText, signatureUrl, stampUrl, signDate, showRemark = true }) {
  return `
    <div style="position:relative">
      ${stampUrl ? `<img src="${_esc(stampUrl)}" alt="" style="position:absolute;top:28px;right:0;height:50px;width:50px;object-fit:contain;opacity:0.85" />` : ''}
      ${showRemark ? `
      <div style="background:${BRAND};color:#fff;font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:.6px;text-align:center;padding:7px;border-radius:4px 4px 0 0">${_esc(roleLabel)}'s General Comment</div>
      <div style="border:1px solid #e2e8f0;border-top:none;border-radius:0 0 4px 4px;padding:10px 12px;min-height:66px;font-size:11px;color:#475569;white-space:pre-line">${_esc(remarkText)}</div>` : ''}
      <div style="margin-top:${showRemark ? '18px' : '4px'};display:flex;align-items:flex-end;justify-content:space-between;gap:16px">
        <div>
          ${signatureUrl ? `<img src="${_esc(signatureUrl)}" alt="" style="height:32px;max-width:160px;object-fit:contain;display:block;margin-bottom:4px" />` : '<div style="height:32px"></div>'}
          <div style="border-top:1px solid ${BRAND};width:170px;padding-top:4px">
            <p style="margin:0;font-size:11px;color:${BRAND}">${_esc(personName) || '—'}</p>
            <p style="margin:0;font-size:10px;font-weight:700;color:#475569">${_esc(roleLabel)}</p>
          </div>
        </div>
        ${signDate ? `<p style="margin:0 0 4px;font-size:10px;color:#475569;white-space:nowrap">Date: ${_esc(signDate)}</p>` : ''}
      </div>
    </div>`;
}

/* Leadership comment slots (v5.315.0) — one sign-off block per written
   slot comment (e.g. "Academic Coordinator"), printed after the Class
   Teacher's and Principal's. Before v5.315.0 the old approval chain's
   remarks were printed INSTEAD of those two; now they are added. */
function _leadershipSignOffsHtml(s) {
  return (s.comments.reportRemarks || []).map(r => _remarkSignOffHtml({
    roleLabel: r.label, personName: r.personName, remarkText: r.text,
    signDate: s.footer.signDate, showRemark: true,
  })).join('');
}

/* Assessment-type key — "what do CA/HW/MT/ET mean" — placed right after
   the marks table and before Attendance/Behaviour per direct request.
   Deliberately sourced from s.resultsTable.typeEntries, never a
   hardcoded CA/HW/MT/ET glossary: that list is already exactly the
   types THIS school configured (assessment_config.customTypes, or the
   migrated default), in weight order, so a school running a completely
   different set of types gets a key that matches what's actually on
   their own report, not a generic one that happens to share two-letter
   codes with the common default. Omitted entirely when there are no
   type columns at all (nothing to define). */
function _assessmentKeyHtml(s) {
  if (!s.resultsTable.typeEntries.length) return '';
  const items = s.resultsTable.typeEntries
    .map(t => `<span style="margin-right:14px"><b style="color:${BRAND}">${_esc(t.key)}</b> = ${_esc(t.fullLabel)}</span>`)
    .join('');
  return `
  <p style="font-size:9px;color:#64748b;margin:0 0 12px;line-height:1.6">${items}</p>`;
}

/* Faint school-logo watermark — same positioning convention as the
   DRAFT text watermark above (centered, rotated, low-opacity, behind
   content), shown on every report regardless of draft/published status
   — a school's own mark on its own report, not a status indicator. No
   logo on file is a silent no-op, never a broken-image placeholder.

   `enabled`/`opacity` (2026-10-25) — per-school controls (defaults
   true / 0.07, matching the value this was hardcoded to before one
   school reported its own logo reading "too loud" at that fixed
   number): `enabled` lets a school turn the whole thing off; `opacity`
   lets it pick its own faintness rather than live with one universal
   value. Both arguments are optional so every existing call site
   (and every test fixture) that doesn't pass them keeps the exact
   prior behaviour. */
function _logoWatermarkHtml(logoUrl, enabled = true, opacity = 0.07) {
  if (!logoUrl || enabled === false) return '';
  return `<img src="${_esc(logoUrl)}" alt="" style="position:fixed;top:45%;left:50%;width:320px;height:320px;object-fit:contain;transform:translate(-50%,-50%);opacity:${opacity};pointer-events:none;z-index:998" />`;
}

/** Plain-text line version of the assessment key, for PDFKit layouts. */
function _assessmentKeyText(s) {
  if (!s.resultsTable.typeEntries.length) return '';
  return s.resultsTable.typeEntries.map(t => `${t.key} = ${t.fullLabel}`).join('   ·   ');
}

/* PDFKit counterpart of _logoWatermarkHtml — doc.opacity() scopes to
   fill AND image draws (unlike fillOpacity, which is text-only), so it
   has to be explicitly reset after, same save/restore discipline the
   DRAFT text watermark above already uses for its rotation.

   `enabled`/`opacity` (2026-10-25) — same per-school controls
   _logoWatermarkHtml takes; see that function's own comment. */
function _drawLogoWatermarkPdf(doc, images, enabled = true, opacity = 0.07) {
  if (!images?.schoolLogo || enabled === false) return;
  const SIZE = 260;
  doc.save();
  doc.opacity(opacity);
  try {
    doc.image(images.schoolLogo, doc.page.width / 2 - SIZE / 2, doc.page.height / 2 - SIZE / 2, { fit: [SIZE, SIZE] });
  } catch { /* corrupt/unsupported buffer — same silent-skip posture as the cover logo's own fetch */ }
  doc.restore();
}

/* PDF renderer — walks the IR and makes the pdfkit calls. Every
   coordinate/color/size constant here is unchanged from the original
   monolithic _buildPDFPage; only the source of each value moved from
   `snap`/`config` directly to the pre-computed `s` (sections) object. */
function _renderLegacyTabularPdf(doc, s, images, isFirstPage) {
  if (!isFirstPage) doc.addPage();

  const PAGE_WIDTH = doc.page.width - 80;
  const GRAY = '#555555', DARK = '#1a1a2e', ACCENT = '#2563eb', LIGHT_GRAY = '#f3f4f6', BORDER = '#d1d5db';
  const COL_GAP = 5;

  /* DRAFT WATERMARK */
  if (s.watermarkText) {
    doc.save()
       .translate(doc.page.width / 2, doc.page.height / 2)
       .rotate(-45)
       .fontSize(90).fillOpacity(0.06).fillColor('#cc0000')
       .text(s.watermarkText, -200, -45, { width: 400, align: 'center' })
       .restore();
  }

  /* HEADER */
  doc.rect(40, 40, PAGE_WIDTH, 60).fill(DARK);
  doc.fillColor('white').fontSize(17).font('Helvetica-Bold')
     .text(s.header.schoolName, 50, 52, { width: PAGE_WIDTH - 20 });
  doc.fontSize(9).font('Helvetica')
     .text(s.header.subtitle, 50, 75, { width: PAGE_WIDTH - 20 });
  doc.fillColor(DARK);

  /* STUDENT INFO — passport photo on right, text on left */
  const infoTop    = 115;
  const infoHeight = 90;
  const PHOTO_W = 52, PHOTO_H = 68;
  const photoX  = 40 + PAGE_WIDTH - PHOTO_W - 6;
  const photoY  = infoTop + 11;
  doc.rect(40, infoTop, PAGE_WIDTH, infoHeight).fill(LIGHT_GRAY).stroke(BORDER);

  const textWidth = PAGE_WIDTH - PHOTO_W - 20;
  const c1 = 50, c2 = 280;
  doc.fillColor(GRAY).fontSize(8).font('Helvetica').text('STUDENT NAME', c1, infoTop + 8);
  doc.fillColor(DARK).fontSize(11).font('Helvetica-Bold').text(s.studentInfo.studentName, c1, infoTop + 19, { width: Math.min(200, textWidth - c1 + 40) });
  doc.fillColor(GRAY).fontSize(8).font('Helvetica').text('ADMISSION NO.', c2, infoTop + 8);
  doc.fillColor(DARK).fontSize(11).font('Helvetica-Bold').text(s.studentInfo.admissionNo, c2, infoTop + 19, { width: 130 });
  doc.fillColor(GRAY).fontSize(8).font('Helvetica').text('CLASS', c1, infoTop + 50);
  doc.fillColor(DARK).fontSize(10).font('Helvetica').text(s.studentInfo.className, c1, infoTop + 61);
  doc.fillColor(GRAY).fontSize(8).font('Helvetica').text('TERM / ACADEMIC YEAR', c2, infoTop + 50);
  doc.fillColor(DARK).fontSize(10).font('Helvetica')
     .text(s.studentInfo.termLine, c2, infoTop + 61, { width: 160 });

  /* Passport photo — rendered if available, else a placeholder box */
  doc.rect(photoX - 1, photoY - 1, PHOTO_W + 2, PHOTO_H + 2).stroke(BORDER);
  if (images.studentPhoto) {
    try {
      doc.image(images.studentPhoto, photoX, photoY, { width: PHOTO_W, height: PHOTO_H, cover: [PHOTO_W, PHOTO_H] });
    } catch (_) {
      doc.rect(photoX, photoY, PHOTO_W, PHOTO_H).fill('#e2e8f0');
    }
  } else {
    doc.rect(photoX, photoY, PHOTO_W, PHOTO_H).fill('#e2e8f0');
    doc.fillColor('#94a3b8').fontSize(6.5).font('Helvetica')
       .text('PHOTO', photoX, photoY + PHOTO_H / 2 - 4, { width: PHOTO_W, align: 'center' });
  }

  /* VERSION BADGE */
  if (s.studentInfo.versionBadge) {
    doc.fillColor(s.studentInfo.versionBadge.superseded ? '#dc2626' : '#059669').fontSize(8).font('Helvetica-Bold')
       .text(s.studentInfo.versionBadge.text, c2, infoTop + 37, { width: 130, align: 'left' });
  }

  /* MODERATION BYPASS WARNING */
  if (s.studentInfo.moderationBypassed) {
    const warnY = infoTop + infoHeight + 2;
    doc.rect(40, warnY, PAGE_WIDTH, 14).fill('#fef3c7');
    doc.fillColor('#92400e').fontSize(7.5).font('Helvetica-Bold')
       .text('⚠ Published with moderation check bypassed', 44, warnY + 3, { width: PAGE_WIDTH - 8 });
  }

  /* RESULTS TABLE — dynamic columns from the IR's typeEntries */
  const tableTop = infoTop + infoHeight + (s.studentInfo.moderationBypassed ? 20 : 6);

  const typeEntries = s.resultsTable.typeEntries;
  const W_SUBJECT  = 155, W_SCORE = 42, W_GRADE = 42, W_REMARKS = 80;
  const fixedTotal = W_SUBJECT + W_SCORE + W_GRADE + W_REMARKS;
  const totalGaps  = (typeEntries.length + 3) * COL_GAP;
  const W_TYPE     = typeEntries.length > 0
    ? Math.max(36, Math.floor((PAGE_WIDTH - fixedTotal - totalGaps) / typeEntries.length))
    : 0;

  const colDefs = [
    { label: 'Subject',  width: W_SUBJECT },
    ...typeEntries.map(t => ({ label: t.label + '\n(%)', width: W_TYPE })),
    { label: 'Score',   width: W_SCORE   },
    { label: 'Grade',   width: W_GRADE   },
    { label: 'Remarks', width: W_REMARKS },
  ];
  const colWidths = colDefs.map(c => c.width);
  const colX = []; let cx = 40;
  for (const w of colWidths) { colX.push(cx); cx += w + COL_GAP; }

  doc.rect(40, tableTop, PAGE_WIDTH, 22).fill(ACCENT);
  doc.fillColor('white').fontSize(8).font('Helvetica-Bold');
  colDefs.forEach((col, i) => {
    doc.text(col.label, colX[i] + 3, tableTop + 4, { width: colWidths[i] - 3, align: 'center' });
  });

  let rowY = tableTop + 22;
  const typeStart = 1;
  const scoreIdx  = typeStart + typeEntries.length;
  const gradeIdx  = scoreIdx + 1;
  const rmrkIdx   = gradeIdx + 1;

  s.resultsTable.rows.forEach((row, idx) => {
    const rowH = 18;
    doc.rect(40, rowY, PAGE_WIDTH, rowH).fill(idx % 2 === 0 ? 'white' : LIGHT_GRAY);

    doc.fillColor(row.failed ? '#dc2626' : DARK).fontSize(8.5).font('Helvetica');
    doc.text(row.nameLine, colX[0] + 3, rowY + 5, { width: colWidths[0] - 3 });

    row.typeValues.forEach((val, ti) => {
      const ci = typeStart + ti;
      doc.fillColor(DARK).fontSize(8.5).font('Helvetica')
         .text(val, colX[ci] + 3, rowY + 5, { width: colWidths[ci] - 3, align: 'center' });
    });

    doc.fillColor(DARK).fontSize(8.5).font('Helvetica')
       .text(row.scoreText, colX[scoreIdx] + 3, rowY + 5, { width: colWidths[scoreIdx] - 3, align: 'center' });

    doc.font('Helvetica-Bold').fillColor(row.hasGrade ? (row.failed ? '#dc2626' : ACCENT) : GRAY)
       .text(row.gradeText, colX[gradeIdx] + 3, rowY + 5, { width: colWidths[gradeIdx] - 3, align: 'center' });

    doc.font('Helvetica').fillColor(GRAY).fontSize(7.5)
       .text(row.remarksText, colX[rmrkIdx] + 3, rowY + 5, { width: colWidths[rmrkIdx] - 3 });
    rowY += rowH;
  });

  doc.rect(40, tableTop, PAGE_WIDTH, rowY - tableTop).stroke(BORDER);

  if (s.resultsTable.rankingNote) {
    doc.fillColor(GRAY).fontSize(7).font('Helvetica')
       .text(s.resultsTable.rankingNote, 40, rowY + 3, { width: PAGE_WIDTH });
    rowY += 12;
  }

  /* SUMMARY */
  rowY += 6;
  doc.rect(40, rowY, PAGE_WIDTH, 28).fill('#eff6ff').stroke(BORDER);
  doc.fillColor(DARK).fontSize(9).font('Helvetica-Bold');
  doc.text(s.summary.totalText, 50, rowY + 5);
  doc.text(s.summary.averageText, 160, rowY + 5);
  if (s.summary.showGPA) doc.text(s.summary.gpaText, 265, rowY + 5);
  if (s.summary.showRanking) {
    doc.fillColor(ACCENT).text(s.summary.rankText, 355, rowY + 5);
  }
  rowY += 28;

  /* ATTENDANCE */
  if (s.attendance) {
    rowY += 8;
    doc.rect(40, rowY, PAGE_WIDTH, 26).fill(LIGHT_GRAY).stroke(BORDER);
    doc.fillColor(GRAY).fontSize(8).font('Helvetica').text('ATTENDANCE', 50, rowY + 4);
    doc.fillColor(DARK).fontSize(9).font('Helvetica')
       .text(s.attendance.text, 50, rowY + 14, { width: PAGE_WIDTH - 20 });
    rowY += 26;
  }

  /* COMMENTS — each box independently gated by RCE1's showClassTeacherRemark/
     showPrincipalRemark, same as every other layout. This renderer used to
     draw both unconditionally regardless of either toggle — reported
     directly: turning Principal's Comment off still left its label and an
     empty box on the page instead of removing it and reclaiming the space. */
  rowY += 12;
  // A remark of up to two lines keeps the original 30pt box, so those reports
  // print exactly as before. A longer one used to run past its box and over
  // what follows; the box now fits the text (v5.306.0).
  const REMARKS_BOTTOM = doc.page.height - 55;
  let grew = false;
  const remarkBoxHeight = (text) => {
    // Up to 90 characters always fits in two lines; only longer text is measured.
    const t = String(text || '');
    let textH = 0;
    if (t.length > 90 || t.includes('\n')) {
      doc.fontSize(9).font('Helvetica');
      textH = doc.heightOfString(t, { width: PAGE_WIDTH - 12 });
    }
    const fits = 9 + textH <= 30;
    if (!fits) grew = true;
    const h = fits ? 30 : textH + 18;
    if (grew && rowY + 12 + h > REMARKS_BOTTOM) { doc.addPage(); rowY = 40; }
    return h;
  };
  if (s.comments.showClassTeacherRemark) {
    const boxH = remarkBoxHeight(s.comments.classTeacherRemark);
    doc.fillColor(DARK).fontSize(9).font('Helvetica-Bold').text("CLASS TEACHER'S REMARK:", 40, rowY);
    rowY += 12;
    doc.rect(40, rowY, PAGE_WIDTH, boxH).fill('white').stroke(BORDER);
    doc.fillColor(DARK).fontSize(9).font('Helvetica')
       .text(s.comments.classTeacherRemark, 46, rowY + 9, { width: PAGE_WIDTH - 12 });
    rowY += boxH + 8;
  }

  if (s.comments.showPrincipalRemark) {
    const boxH = remarkBoxHeight(s.comments.principalRemark);
    doc.fillColor(DARK).fontSize(9).font('Helvetica-Bold').text("PRINCIPAL'S COMMENT:", 40, rowY);
    rowY += 12;
    doc.rect(40, rowY, PAGE_WIDTH, boxH).fill('white').stroke(BORDER);
    doc.fillColor(DARK).fontSize(9).font('Helvetica')
       .text(s.comments.principalRemark, 46, rowY + 9, { width: PAGE_WIDTH - 12 });
    rowY += boxH + 12;
  }

  // Leadership comment slots (v5.315.0) — same box style, after the
  // Principal's. Each goes to a new page when it would reach the footer.
  for (const r of (s.comments.reportRemarks || [])) {
    const boxH = remarkBoxHeight(r.text);
    if (rowY + 12 + boxH > REMARKS_BOTTOM) { doc.addPage(); rowY = 40; }
    doc.fillColor(DARK).fontSize(9).font('Helvetica-Bold')
       .text(`${r.label.toUpperCase()}'S COMMENT${r.personName ? ` — ${r.personName}` : ''}:`, 40, rowY, { width: PAGE_WIDTH });
    rowY += 12;
    doc.rect(40, rowY, PAGE_WIDTH, boxH).fill('white').stroke(BORDER);
    doc.fillColor(DARK).fontSize(9).font('Helvetica')
       .text(r.text, 46, rowY + 9, { width: PAGE_WIDTH - 12 });
    rowY += boxH + 12;
    grew = true;
  }
  // Grown boxes can reach the footer: the signatures then go on a new page.
  if (grew && rowY + 8 + 40 > REMARKS_BOTTOM) { doc.addPage(); rowY = 72; }

  /* SIGNATURES */
  const sigY = rowY + 8;
  const sigW = (PAGE_WIDTH - 20) / 2;

  if (images.principalSignature) {
    try {
      doc.image(images.principalSignature, 40 + sigW + 10, sigY - 28, { height: 28, fit: [sigW - 10, 28] });
    } catch (_) { /* non-fatal — skip image if corrupt */ }
  }
  if (images.schoolStamp) {
    try {
      doc.image(images.schoolStamp, 40 + PAGE_WIDTH - 56, sigY - 36, { height: 36, fit: [50, 36] });
    } catch (_) { /* non-fatal */ }
  }

  doc.moveTo(40, sigY + 20).lineTo(40 + sigW - 10, sigY + 20).stroke(DARK);
  doc.moveTo(40 + sigW + 10, sigY + 20).lineTo(40 + PAGE_WIDTH, sigY + 20).stroke(DARK);
  doc.fillColor(GRAY).fontSize(8).font('Helvetica')
     .text(s.signatures.classTeacherLabel, 40, sigY + 24, { width: sigW })
     .text(s.signatures.principalLabel,    40 + sigW + 10, sigY + 24, { width: sigW });

  /* FOOTER — drawn with the bottom margin temporarily removed so PDFKit
     does not treat each near-bottom line as overflow and append a fresh
     page (see _drawFooterInPlace's comment). */
  const footerY = doc.page.height - 55;
  _drawFooterInPlace(doc, () => {
    doc.rect(40, footerY, PAGE_WIDTH, 0.5).fill(BORDER);
    doc.fillColor(GRAY).fontSize(7.5).font('Helvetica')
       .text(s.footer.footerNote, 40, footerY + 6, { width: PAGE_WIDTH, align: 'center' });
    if (s.footer.reportId) {
      const verifyRow = footerY + 18;
      doc.fillColor(DARK).fontSize(7).font('Helvetica-Bold')
         .text(`Report ID: ${s.footer.reportId}`, 40, verifyRow, { width: PAGE_WIDTH / 2 });
      doc.fillColor(GRAY).fontSize(7).font('Helvetica')
         .text(`Verify at: /verify/${s.footer.reportId}`, 40 + PAGE_WIDTH / 2, verifyRow, { width: PAGE_WIDTH / 2, align: 'right' });
      doc.fillColor(GRAY).fontSize(6.5).font('Helvetica')
         .text(s.footer.genLine, 40, footerY + 28, { width: PAGE_WIDTH, align: 'center' });
    } else {
      doc.fillColor(GRAY).fontSize(7.5).font('Helvetica')
         .text(s.footer.genLine, 40, footerY + 18, { width: PAGE_WIDTH, align: 'center' });
    }
  });
}

/* HTML renderer — the second adapter over the same IR the PDF renderer
   consumes. Four pages: cover / marks (+ grading key) / comments /
   behaviour — deliberately without per-instance mark columns (RC3
   scoping decision: tracked separately as its own follow-up). */
function _renderLegacyTabularHtml(s) {
  const pb = 'page-break-before:always';
  const watermarkHtml = s.watermarkText
    ? `<div style="position:fixed;top:45%;left:50%;transform:translate(-50%,-50%) rotate(-30deg);font-size:90px;font-weight:900;color:#cc0000;opacity:0.08;pointer-events:none;white-space:nowrap;z-index:999">${_esc(s.watermarkText)}</div>`
    : '';

  const logoHtml = s.cover.logoUrl
    ? `<img src="${_esc(s.cover.logoUrl)}" style="height:96px;width:96px;object-fit:contain;border-radius:6px" />`
    : `<div style="width:96px;height:96px;background:#e2e8f0;border-radius:50%;display:flex;align-items:center;justify-content:center;font-size:36px;font-weight:bold;color:#94a3b8">${_esc((s.header.schoolName?.[0] ?? 'S').toUpperCase())}</div>`;
  const logoSmallHtml = s.cover.logoUrl
    ? `<img src="${_esc(s.cover.logoUrl)}" style="height:56px;width:56px;object-fit:contain;border-radius:4px" />`
    : `<div style="width:56px;height:56px;background:#e2e8f0;border-radius:50%;display:flex;align-items:center;justify-content:center;font-size:22px;font-weight:bold;color:#94a3b8">${_esc((s.header.schoolName?.[0] ?? 'S').toUpperCase())}</div>`;

  const coverRows = s.cover.rows.map(r => `
    <tr><td style="padding:8px 14px;border:1px solid #e2e8f0;font-weight:600;background:#f8fafc;width:40%">${_esc(r.label)}</td>
        <td style="padding:8px 14px;border:1px solid #e2e8f0;font-weight:700">${_esc(r.value)}</td></tr>`).join('');

  // No "Generated by Msingi..." line here — a school's own, customisable
  // disclaimer (academic_config.footerNote, default "This report card is
  // computer-generated...") plus the generation date already appear in
  // the real footer at the bottom of the report; this was a second,
  // hardcoded, non-customisable copy on the cover page, and removing it
  // helped but didn't fully fix the reported blank second page.
  // The real, remaining cause: this div's own min-height. @page{margin:
  // 1.5cm;size:A4} (this file's print stylesheet, below) leaves 297mm −
  // 2×15mm = 267mm of actual printable height per page — min-height:277mm
  // is 10mm TALLER than that, so this section alone guarantees overflow
  // onto a second, near-empty page on every print/PDF, regardless of how
  // little content it holds. 260mm leaves real headroom under the 267mm
  // ceiling for borders/line-height rounding, still comfortably fills a
  // single page.
  // Header redesigned per a shared reference layout (logo left, school
  // name/address/phone+email stacked right) — previously this cover
  // didn't show the school's contact details at all, only name+tagline;
  // _schoolHeaderHtml is the same helper _renderCoverHtml uses, so this
  // layout and the other two can't drift apart on it again.
  const coverHtml = `
<div style="min-height:260mm;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:32px;text-align:center">
  ${_schoolHeaderHtml(s.cover, logoHtml)}
  <div>
    <div style="display:inline-block;background:#1e293b;color:#fff;padding:10px 32px;border-radius:6px;font-size:15px;font-weight:700;letter-spacing:1.5px">
      ${_esc(s.cover.subtitle)}
    </div>
  </div>
  <table style="border-collapse:collapse;width:480px;font-size:13px">${coverRows}</table>
</div>`;

  const thS = 'border:1px solid #cbd5e1;padding:5px 8px;background:#1e293b;color:#fff;font-size:10px;text-transform:uppercase;letter-spacing:.5px;text-align:center';
  const tdS = 'border:1px solid #e2e8f0;padding:5px 8px';
  const tdC = `${tdS};text-align:center`;

  const colHeaders = s.resultsTable.typeEntries.map(t => `<th style="${thS}">${_esc(t.label)}</th>`).join('');
  const subjectRows = s.resultsTable.rows.map(row => {
    const markCells = row.typeValues.map(v => `<td style="${tdC}">${_esc(v)}</td>`).join('');
    const devColor = row.deviationText == null ? '#94a3b8' : row.deviationText.startsWith('-') ? '#dc2626' : '#16a34a';
    return `
      <tr${row.failed ? ' style="color:#dc2626"' : ''}>
        <td style="${tdS};font-weight:600;min-width:120px">${_esc(row.nameLine)}</td>
        ${markCells}
        <td style="${tdC};font-weight:700">${_esc(row.scoreText)}</td>
        <td style="${tdC};font-weight:700">${_esc(row.gradeText)}</td>
        <td style="${tdC};color:${devColor};font-weight:600">${row.deviationText == null ? '' : _esc(row.deviationText)}</td>
        <td style="${tdS};font-size:9px;color:#64748b">${_esc(row.remarksText)}</td>
      </tr>`;
  }).join('');

  const gradingRows = s.gradingKey.map(b => `
    <tr><td style="${tdC};font-weight:700">${_esc(b.grade)}</td><td style="${tdC}">${_esc(b.range)}</td>
        <td style="${tdC}">${_esc(b.points)}</td><td style="${tdS}">${_esc(b.label)}</td></tr>`).join('');

  const marksHtml = `
<div style="${pb}">
  <div style="display:flex;align-items:center;justify-content:center;gap:16px;margin-bottom:14px;border-bottom:2px solid #1e293b;padding-bottom:10px">
    ${logoSmallHtml}
    <div style="text-align:center">
      <h2 style="margin:0 0 2px;font-size:16px;font-weight:800">${_esc(s.header.schoolName)}</h2>
      <p style="margin:0;font-size:12px;font-weight:700;letter-spacing:1px">${_esc(s.header.subtitle)}</p>
    </div>
  </div>
  <table style="width:100%;border-collapse:collapse;margin-bottom:10px;font-size:11px">
    <tr>
      <td style="${tdS}"><b>Name:</b> ${_esc(s.studentInfo.studentName)}</td>
      <td style="${tdS}"><b>ADM:</b> ${_esc(s.studentInfo.admissionNo)}</td>
      <td style="${tdS}"><b>Class:</b> ${_esc(s.studentInfo.className)}</td>
      <td style="${tdS}"><b>${_esc(s.summary.totalText)}</b></td>
      <td style="${tdS}"><b>${_esc(s.summary.averageText)}</b></td>
      ${s.summary.showRanking ? `<td style="${tdS}">${_esc(s.summary.rankText)}</td>` : ''}
    </tr>
  </table>
  <table style="width:100%;border-collapse:collapse;margin-bottom:14px;font-size:11px">
    <thead><tr>
      <th style="${thS};text-align:left">Subject</th>${colHeaders}
      <th style="${thS}">Score</th><th style="${thS}">Grade</th><th style="${thS}">Dev</th><th style="${thS};text-align:left">Remarks</th>
    </tr></thead>
    <tbody>${subjectRows}</tbody>
  </table>
  ${s.resultsTable.rankingNote ? `<p style="font-size:9px;color:#64748b;margin:0 0 14px">${_esc(s.resultsTable.rankingNote)}</p>` : ''}
  ${s.attendance ? `<p style="font-size:11px;color:#475569;margin:0 0 14px"><b>Attendance:</b> ${_esc(s.attendance.text)}</p>` : ''}
  <div style="page-break-inside:avoid;break-inside:avoid">
    <p style="font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:.6px;color:#475569;margin:0 0 4px">Grading Key</p>
    <table style="width:100%;border-collapse:collapse;font-size:10px;max-width:480px">
      <thead><tr><th style="${thS}">Grade</th><th style="${thS}">Range</th><th style="${thS}">Points</th><th style="${thS};text-align:left">Description</th></tr></thead>
      <tbody>${gradingRows}</tbody>
    </table>
  </div>
</div>`;

  // Reported directly: "no subject teachers name" — this table never
  // showed c.teacherName at all (only subject + text), unlike both newer
  // layouts' own subject-comment tables. Brought to parity: Subject |
  // Teacher | Comment, same column shape marks_then_comments already uses.
  const subjectCommentRows = s.comments.subjectComments.map(c => `
    <tr><td style="${tdS};font-weight:600;width:150px;vertical-align:top">${_esc(c.subjectName)}</td>
        <td style="${tdS};font-weight:600;width:130px;vertical-align:top;color:#475569">${c.teacherName ? _esc(c.teacherName) : '<span style="color:#cbd5e1;font-style:italic">Unassigned</span>'}</td>
        <td style="${tdS};font-size:11px;color:#475569">${c.text ? _esc(c.text) : '<span style="color:#cbd5e1;font-style:italic">No comment entered</span>'}</td></tr>`).join('');

  // RC7 — a disabled capability leaves zero trace: no section header, no
  // table, no placeholder. Genuinely-empty-but-enabled (a report with no
  // subjects) keeps the existing "No subjects on this report" placeholder.
  const subjectCommentsSectionHtml = s.comments.subjectTeacherCommentsEnabled ? `
  <p style="font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:.6px;color:#475569;margin:0 0 6px">Subject Teacher Comments</p>
  <table style="width:100%;border-collapse:collapse;margin-bottom:16px;font-size:11px">
    <thead><tr><th style="${thS};text-align:left">Subject</th><th style="${thS};text-align:left">Teacher</th><th style="${thS};text-align:left">Comment</th></tr></thead>
    <tbody>${subjectCommentRows || `<tr><td colspan="3" style="${tdS};color:#94a3b8;font-style:italic">No subjects on this report.</td></tr>`}</tbody>
  </table>` : '';

  // Class Teacher / Principal, then the leadership comment slots
  // (v5.315.0). A school with no slots keeps the two-column layout as it was.
  const reportRemarksSectionHtml = `
  <div style="display:grid;grid-template-columns:1fr 1fr;gap:16px;margin-bottom:16px">
    ${(s.comments.showClassTeacherRemark || s.comments.classTeacherName) ? _remarkSignOffHtml({
      roleLabel: s.signatures.classTeacherLabel, personName: s.comments.classTeacherName,
      remarkText: s.comments.classTeacherRemark, signDate: s.footer.signDate,
      showRemark: s.comments.showClassTeacherRemark,
    }) : ''}
    ${(s.comments.showPrincipalRemark || s.comments.principalName || s.signatures.principalSignatureUrl) ? _remarkSignOffHtml({
      roleLabel: s.signatures.principalLabel, personName: s.comments.principalName,
      remarkText: s.comments.principalRemark, signatureUrl: s.signatures.principalSignatureUrl,
      stampUrl: s.signatures.schoolStampUrl, signDate: s.footer.signDate,
      showRemark: s.comments.showPrincipalRemark,
    }) : ''}
    ${_leadershipSignOffsHtml(s)}
  </div>`;

  const commentsHtml = `
<div style="${pb}">
  <div style="display:flex;align-items:center;justify-content:center;gap:16px;margin-bottom:14px;border-bottom:2px solid #1e293b;padding-bottom:10px">
    ${logoSmallHtml}
    <div style="text-align:center">
      <h2 style="margin:0 0 2px;font-size:16px;font-weight:800">${_esc(s.header.schoolName)}</h2>
      <p style="margin:0;font-size:12px;font-weight:700;letter-spacing:1px">TEACHER COMMENTS — ${_esc(s.studentInfo.studentName)}</p>
    </div>
  </div>
  ${_observationRatingsHtml(s)}
  ${subjectCommentsSectionHtml}
  ${reportRemarksSectionHtml}
  ${_sportsAndTalentHtml(s)}
  ${_termDatesFooterHtml(s)}
</div>`;

  // beh is already null when showBehaviourSection is off OR there's
  // genuinely no data for the term (_computeReportSections's own
  // showBehaviourSection gate) — this used to force its own page
  // ("page-break-before:always") regardless, showing only a "No
  // behaviour records found" placeholder on an otherwise-blank page.
  // Skipped entirely now, same "zero trace when disabled" rule every
  // other optional section here follows, and the same pattern
  // marks_then_comments' own behHtml already uses.
  const beh = s.behaviour;
  const behHtml = beh ? `
<div style="${pb}">
  <div style="display:flex;align-items:center;justify-content:center;gap:16px;margin-bottom:14px;border-bottom:2px solid #1e293b;padding-bottom:10px">
    ${logoSmallHtml}
    <div style="text-align:center">
      <h2 style="margin:0 0 2px;font-size:16px;font-weight:800">${_esc(s.header.schoolName)}</h2>
      <p style="margin:0;font-size:12px;font-weight:700;letter-spacing:1px">BEHAVIOUR REPORT — ${_esc(s.studentInfo.studentName)}</p>
    </div>
  </div>
  <div style="display:grid;grid-template-columns:repeat(4,1fr);gap:16px;margin-bottom:20px">
    ${[
      { label: 'Merits', value: beh.merits, color: '#16a34a' },
      { label: 'Demerits', value: beh.demerits, color: '#dc2626' },
      { label: 'Net Points', value: beh.points, color: beh.points >= 0 ? '#16a34a' : '#dc2626' },
      { label: 'Total Incidents', value: beh.total, color: '#475569' },
    ].map(m => `
      <div style="border:1px solid #e2e8f0;border-radius:8px;padding:16px;text-align:center">
        <p style="font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:.6px;color:#94a3b8;margin:0 0 4px">${_esc(m.label)}</p>
        <p style="font-size:28px;font-weight:900;color:${m.color};margin:0">${_esc(m.value)}</p>
      </div>`).join('')}
  </div>
</div>` : '';

  const footerHtml = `<p style="text-align:center;font-size:9px;color:#94a3b8;margin-top:16px">${_esc(s.footer.footerNote)} — ${_esc(s.footer.genLine)}${s.footer.reportId ? ` — Report ID: ${_esc(s.footer.reportId)}` : ''}</p>`;

  return `<!DOCTYPE html>
<html><head><meta charset="UTF-8">
<title>Report Card — ${_esc(s.studentInfo.studentName)}</title>
<style>
  /* Reported directly, with a screenshot: table header text was
     white-on-navy in source but printed as near-invisible pale text —
     browsers drop background-color by default when printing/exporting
     to PDF unless told otherwise, leaving the white text with nothing
     behind it. */
  *{box-sizing:border-box;-webkit-print-color-adjust:exact;print-color-adjust:exact;color-adjust:exact}
  body{font-family:Arial,Helvetica,sans-serif;max-width:1050px;margin:20px auto;color:#0f172a;padding:0 16px}
  @media print{@page{margin:1.5cm;size:A4}button{display:none!important}}
</style>
</head><body>
${watermarkHtml}
${coverHtml}
${marksHtml}
${commentsHtml}
${behHtml}
${footerHtml}
</body></html>`;
}

/* ── Shared cover page (RCE3/4) ──────────────────────────────────
   Consumed by both new layouts, never by legacy_tabular (which keeps
   its own inline header exactly as before). Built from the named
   `cover` fields RCE1 added, not the generic `rows` list — a real
   cover page controls its own visual arrangement of stream/house/
   class teacher/principal rather than a fixed label/value table. */
function _schoolContactLine(cover) {
  const address = [cover.schoolAddress, cover.schoolCountry].filter(Boolean).join(', ');
  return [address, cover.schoolPhone, cover.schoolEmail, cover.schoolWebsite].filter(Boolean).join('  •  ');
}

// Cover-page identity header — redesigned per a shared reference layout:
// logo on the left, school name/address/phone+email stacked on the right
// (left-aligned), instead of everything centered in one column. The data
// itself already existed (schoolAddress/schoolPhone/schoolEmail —
// school profile fields, set in Settings — reported directly: "the
// header info of cover page are found in schools settings"); this is a
// layout change, not a new data source. Shared between legacy_tabular's
// own inline cover and the subject_paired/marks_then_comments cover so
// the two can't drift apart.
// `large` (v5.311.0): the subject_paired / marks_then_comments /
// kindergarten cover is drawn about 1.5x bigger so it fills the page
// (reported: "the first page has info that is so squeezed"). The legacy
// layout is frozen and keeps the original sizes (large = false).
function _schoolHeaderHtml(cover, logoHtml, large = false) {
  const addressLine = [cover.schoolAddress, cover.schoolCountry].filter(Boolean).join(', ');
  const contactSubLine = [cover.schoolPhone, cover.schoolEmail].filter(Boolean).join('   ');
  const z = large
    ? { gap: 24, name: 30, nameGap: 6, tag: 14, line: 14, lineGap: 3 }
    : { gap: 18, name: 20, nameGap: 4, tag: 11, line: 10, lineGap: 2 };
  return `
  <div style="display:flex;align-items:center;gap:${z.gap}px;text-align:left">
    ${logoHtml}
    <div>
      <h1 style="font-size:${z.name}px;font-weight:800;margin:0 0 ${z.nameGap}px;color:#0f172a${large ? ';line-height:1.15' : ''}">${_esc(cover.schoolName)}</h1>
      ${cover.tagline ? `<p style="font-size:${z.tag}px;font-style:italic;color:#64748b;margin:0 0 ${z.nameGap}px">${_esc(cover.tagline)}</p>` : ''}
      ${addressLine ? `<p style="font-size:${z.line}px;color:#475569;margin:0 0 ${z.lineGap}px">${_esc(addressLine)}</p>` : ''}
      ${contactSubLine ? `<p style="font-size:${z.line}px;color:#475569;margin:0${large ? ` 0 ${z.lineGap}px` : ''}">${_esc(contactSubLine)}</p>` : ''}
      ${cover.schoolWebsite ? `<p style="font-size:${z.line}px;color:#475569;margin:0">${_esc(cover.schoolWebsite)}</p>` : ''}
    </div>
  </div>`;
}

function _renderCoverHtml(s) {
  const cover = s.cover;
  const logoHtml = cover.logoUrl
    ? `<img src="${_esc(cover.logoUrl)}" style="height:150px;width:150px;flex:none;object-fit:contain;border-radius:8px" />`
    : `<div style="width:150px;height:150px;flex:none;background:#e2e8f0;border-radius:50%;display:flex;align-items:center;justify-content:center;font-size:58px;font-weight:bold;color:#94a3b8">${_esc((cover.schoolName?.[0] ?? 'S').toUpperCase())}</div>`;
  const photoHtml = cover.studentPhotoUrl
    ? `<img src="${_esc(cover.studentPhotoUrl)}" style="width:160px;height:200px;object-fit:cover;border:1px solid #cbd5e1;border-radius:6px" />`
    : `<div style="width:160px;height:200px;background:#e2e8f0;border:1px solid #cbd5e1;border-radius:6px;display:flex;align-items:center;justify-content:center;font-size:14px;color:#94a3b8">PHOTO</div>`;

  const infoRows = [
    ['Student Name', cover.studentName], ['Admission No.', cover.admissionNo],
    ['Class', cover.className], ['Stream', cover.streamName || '—'], ['House', cover.houseName || '—'],
    ['Class Teacher', cover.classTeacherName || '—'], [cover.principalLabel || 'Principal', cover.principalName || '—'],
  ].map(([label, value]) => `
    <tr><td style="padding:12px 18px;border:1px solid #e2e8f0;font-weight:600;background:#f8fafc;width:40%">${_esc(label)}</td>
        <td style="padding:12px 18px;border:1px solid #e2e8f0;font-weight:700">${_esc(value)}</td></tr>`).join('');

  // v5.311.0 — everything on this cover ~1.5x larger (logo 150px, name
  // 30px, title 20px, photo 160x200, table 85% wide at 16px) so it fills
  // about 75-80% of the page instead of under half. Still one page:
  // checked by printing with a long school name, a long tagline and all
  // contact lines. page-break-inside:avoid keeps it together regardless.
  // No "Generated by Msingi..." line, and min-height:260mm not 277mm —
  // see _renderLegacyTabularHtml's identical cover for the full
  // reasoning on both (redundant text line; 277mm exceeds the 267mm
  // actually printable on an A4 page under this file's own @page{margin:
  // 1.5cm} rule, guaranteeing a near-blank second page on every print).
  // Header redesigned per a shared reference layout — see
  // _schoolHeaderHtml's own comment.
  return `
<div style="min-height:260mm;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:30px;text-align:center;page-break-inside:avoid;break-inside:avoid">
  ${_schoolHeaderHtml(cover, logoHtml, true)}
  <div>
    <div style="display:inline-block;background:${BRAND};color:#fff;padding:12px 40px;border-radius:8px;font-size:20px;font-weight:700;letter-spacing:2px">
      ${_esc(cover.title)}
    </div>
    <p style="font-size:15px;color:#64748b;margin:12px 0 0">Academic Year ${_esc(cover.academicYear)} &middot; ${cover.reportLabel ? _esc(cover.reportLabel) : `Term ${_esc(cover.termNumber ?? '—')}`}</p>
  </div>
  ${photoHtml}
  <table style="border-collapse:collapse;width:85%;font-size:16px">${infoRows}</table>
</div>`;
}

// RCE8 — compact header + learner identity, no longer a full centered
// page of its own (reviewer: "Do not reserve a full page for learner
// identity unless the content actually requires it... allowed to begin
// on page 1 after the learner identity section"). Draws at the top of
// whatever page is current and returns the Y it finished at, so the
// caller can continue the results table immediately below it on the
// same page instead of forcing addPage(). A real school logo renders
// as an <img> when images.schoolLogo was fetched (school.logoUrl set);
// otherwise the same letter-avatar fallback the HTML renderer already
// used, now drawn in the brand palette instead of a generic grey circle.
function _drawCoverPdf(doc, s, images) {
  _registerReportFonts(doc);
  const cover = s.cover;
  const PAGE_WIDTH = doc.page.width - 80;
  const X = 40;
  let y = 40;

  if (s.watermarkText) {
    doc.save().translate(doc.page.width / 2, doc.page.height / 2).rotate(-45)
       .fontSize(90).fillOpacity(0.06).fillColor('#cc0000')
       .text(s.watermarkText, -200, -45, { width: 400, align: 'center' })
       .restore();
  }
  _drawLogoWatermarkPdf(doc, images, cover.watermarkEnabled, cover.watermarkOpacity);

  // Masthead — logo left, name/tagline/contact stacked right, left-
  // aligned (reviewer: "the header info of cover page are found in
  // schools settings"; premium institutional, not centered ceremony).
  const LOGO = 54;
  if (images.schoolLogo) {
    try { doc.image(images.schoolLogo, X, y, { width: LOGO, height: LOGO, fit: [LOGO, LOGO] }); }
    catch (_) { _drawLogoFallbackPdf(doc, cover, X, y, LOGO); }
  } else {
    _drawLogoFallbackPdf(doc, cover, X, y, LOGO);
  }
  const textX = X + LOGO + 14, textW = PAGE_WIDTH - LOGO - 14;
  doc.fillColor(INK).font(FONTS.serifSemibold).fontSize(16).text(cover.schoolName, textX, y, { width: textW });
  let ty = y + 20;
  if (cover.tagline) {
    doc.fillColor(INK_SOFT).font(FONTS.sansItalic).fontSize(9).text(cover.tagline, textX, ty, { width: textW });
    ty += 13;
  }
  // Address line also carries Country, when set — same convention the
  // HTML cover's _schoolContactLine already uses for combining fields.
  const addressLine = [cover.schoolAddress, cover.schoolCountry].filter(Boolean).join(', ');
  const contactSubLine = [cover.schoolPhone, cover.schoolEmail].filter(Boolean).join('   ');
  if (addressLine)     { doc.fillColor(INK_SOFT).font(FONTS.sansRegular).fontSize(8).text(addressLine, textX, ty, { width: textW }); ty += 11; }
  if (contactSubLine)  { doc.fillColor(INK_SOFT).font(FONTS.sansRegular).fontSize(8).text(contactSubLine, textX, ty, { width: textW }); ty += 11; }
  // Website — reported directly as missing from the PDF cover despite
  // already being fetched/fed into `cover` and drawn in the HTML preview.
  if (cover.schoolWebsite) { doc.fillColor(INK_SOFT).font(FONTS.sansRegular).fontSize(8).text(cover.schoolWebsite, textX, ty, { width: textW }); ty += 11; }
  y = Math.max(y + LOGO, ty) + 10;

  doc.moveTo(X, y).lineTo(X + PAGE_WIDTH, y).lineWidth(1.2).stroke(BRAND);
  y += 11;

  // Period bar — kicker left, year/term right.
  doc.fillColor(ACCENT).font(FONTS.sansSemibold).fontSize(8.5).text((cover.title || 'ACADEMIC REPORT').toUpperCase(), X, y);
  doc.fillColor(INK_SOFT).font(FONTS.monoRegular).fontSize(9.5)
     .text(`${cover.academicYear || '—'}  ·  ${cover.reportLabel || `Term ${cover.termNumber ?? '—'}`}`, X, y, { width: PAGE_WIDTH, align: 'right' });
  y += 21;

  // Learner identity — name (serif, dominant) + class/admission subline
  // + a 2-column meta grid, photo fixed at the right.
  const PHOTO_W = 62, PHOTO_H = 76;
  const identityW = PAGE_WIDTH - PHOTO_W - 16;
  doc.fillColor(INK).font(FONTS.serifSemibold).fontSize(20).text(cover.studentName, X, y, { width: identityW });
  y += 25;
  const subline = [cover.className, cover.admissionNo ? `Admission ${cover.admissionNo}` : null].filter(Boolean).join('   ·   ');
  doc.fillColor(INK_SOFT).font(FONTS.sansRegular).fontSize(9).text(subline.toUpperCase(), X, y, { width: identityW });
  y += 17;

  const metaRows = [
    ['Class Teacher', cover.classTeacherName || '—'], ['Stream', cover.streamName || '—'],
    ['House', cover.houseName || '—'], [cover.principalLabel || 'Principal', cover.principalName || '—'],
  ];
  const metaColW = identityW / 2, metaStartY = y;
  metaRows.forEach(([label, value], i) => {
    const col = i % 2, row = Math.floor(i / 2);
    const mx = X + col * metaColW, my = metaStartY + row * 25;
    doc.fillColor(INK_FAINT).font(FONTS.sansRegular).fontSize(6.5).text(label.toUpperCase(), mx, my, { width: metaColW - 10 });
    doc.fillColor(INK).font(FONTS.sansMedium).fontSize(9).text(value, mx, my + 9, { width: metaColW - 10 });
  });
  const identityBottom = metaStartY + Math.ceil(metaRows.length / 2) * 25;

  // Reported directly, live: turning "Show Student Photo" off in Report
  // Card settings still showed an empty photo box with a "PHOTO"
  // placeholder in the downloaded PDF, even though the HTML/print
  // preview correctly showed nothing — `_renderCoverHtml`'s own
  // `photoHtml` is gated on `cover.studentPhotoUrl` (already `null`
  // when the toggle is off — see `_computeReportSections`), but this
  // block drew its box+placeholder off `images.studentPhoto` instead —
  // the FETCHED buffer, which is falsy both when the toggle is off AND
  // when a student genuinely has no photo on file, so it drew the same
  // "reserve the space" placeholder either way. Now gated on the same
  // field the HTML renderer already uses, so the two agree: no toggle,
  // no photo on file → nothing drawn, not just no image.
  const photoX = X + PAGE_WIDTH - PHOTO_W;
  if (cover.studentPhotoUrl) {
    doc.rect(photoX - 1, y - 1, PHOTO_W + 2, PHOTO_H + 2).stroke(RULE);
    if (images.studentPhoto) {
      try { doc.image(images.studentPhoto, photoX, y, { width: PHOTO_W, height: PHOTO_H, cover: [PHOTO_W, PHOTO_H] }); }
      catch (_) { doc.rect(photoX, y, PHOTO_W, PHOTO_H).fill(SURFACE); }
    } else {
      doc.rect(photoX, y, PHOTO_W, PHOTO_H).fill(SURFACE);
      doc.fillColor(INK_FAINT).font(FONTS.sansRegular).fontSize(7).text('PHOTO', photoX, y + PHOTO_H / 2 - 4, { width: PHOTO_W, align: 'center' });
    }
  }

  y = Math.max(identityBottom, cover.studentPhotoUrl ? y + PHOTO_H : 0) + 16;
  doc.moveTo(X, y).lineTo(X + PAGE_WIDTH, y).lineWidth(0.75).stroke(RULE_SOFT);
  return y + 10;
}

function _drawLogoFallbackPdf(doc, cover, x, y, size) {
  doc.circle(x + size / 2, y + size / 2, size / 2).fill(BRAND_WASH);
  doc.fillColor(BRAND).font(FONTS.serifSemibold).fontSize(Math.round(size * 0.37))
     .text((cover.schoolName?.[0] || 'S').toUpperCase(), x, y + size / 2 - size * 0.19, { width: size, align: 'center' });
}

/* ── Dynamic PDF text boxes (RCE3b) ──────────────────────────────
   Fixed-height rects drawn independently of `.text()` calls will let
   long text visually overflow past the box (pdfkit's `.text()` wraps
   at `width` but never clips or truncates, and a rect drawn beforehand
   at a hardcoded height has no relationship to how much text actually
   follows). `_measureFlowBox`/`_drawFlowBox` size the box from the
   real content via `doc.heightOfString()` first — call the measure
   function before `ensureSpace()` so pagination decisions also use the
   real height, not a guess. */
function _measureFlowBox(doc, width, blocks) {
  const PAD_TOP = 6, PAD_BOTTOM = 6, PAD_X = 6;
  let h = PAD_TOP;
  blocks.forEach((b, i) => {
    doc.font(b.font || 'Helvetica').fontSize(b.fontSize || 8);
    const bh = doc.heightOfString(b.text, { width: width - PAD_X * 2 });
    h += bh + (i < blocks.length - 1 ? (b.gapAfter ?? 3) : 0);
  });
  h += PAD_BOTTOM;
  return Math.max(h, 24);
}

function _drawFlowBox(doc, x, y, width, blocks) {
  const PAD_TOP = 6, PAD_X = 6;
  const h = _measureFlowBox(doc, width, blocks);
  doc.rect(x, y, width, h).fill('white').stroke('#d1d5db');
  let ty = y + PAD_TOP;
  blocks.forEach((b, i) => {
    doc.fillColor(b.color || '#1a1a2e').font(b.font || 'Helvetica').fontSize(b.fontSize || 8)
       .text(b.text, x + PAD_X, ty, { width: width - PAD_X * 2 });
    const bh = doc.heightOfString(b.text, { width: width - PAD_X * 2 });
    ty += bh + (i < blocks.length - 1 ? (b.gapAfter ?? 3) : 0);
  });
  return h;
}

/* ── RCE8 shared components — overall-performance anchor, observation
   ratings, and one signer's sign-off block. Each has a _measure.../
   _draw... pair so callers can ensureSpace() the real height first,
   keeping the whole block atomic (never split across a page boundary)
   exactly like _measureFlowBox/_drawFlowBox already do for comment
   boxes. Used by both subject_paired and marks_then_comments — legacy_
   tabular is untouched (frozen).

   The grading-scale portion and _drawObservationRatingsPdf below were
   reverted 2026-10-29 back to the full Grade/Range/Points/Description
   table and the Excellent/Good/Improve checkbox grid — reported
   directly: "that's how I wanted them to be... you changed the
   structure... which blocks really well [for the class teacher
   marking]." The 2026-10-08 RCE8 compact-strip/pill redesign (and the
   2026-10-28 change that unified HTML onto it) is superseded by this. ── */
function _measureOverallPerformancePdf(doc, s, width) {
  _registerReportFonts(doc);
  const BOX_H = 70;
  let h = BOX_H + 14;
  if (s.gradingKey.length) {
    // Heading + header row + one row per band, matching _drawOverall-
    // PerformancePdf's table below.
    h += 12 + 16 + s.gradingKey.length * 15 + 6;
  }
  return h;
}

function _drawOverallPerformancePdf(doc, s, x, width, y) {
  _registerReportFonts(doc);
  const BOX_H = 70, PAD = 18;
  doc.roundedRect(x, y, width, BOX_H, 4).fill(BRAND_WASH);
  doc.fillColor(ACCENT).font(FONTS.sansSemibold).fontSize(9).text('OVERALL PERFORMANCE', x + PAD, y + 13);

  // Headline — the average (when shown) is the dominant figure, else
  // total score; meanGrade is the same resolveGrade() lookup the cover's
  // "Mean Mark" row already used, just exposed to renderers directly
  // (RCE8 — not a new/invented data point).
  const headline = s.summary.showAverage && s.summary.averageScore != null
    ? `${s.summary.averageScore.toFixed(1)}%` : (s.summary.totalScore != null ? s.summary.totalScore.toFixed(1) : '—');
  doc.fillColor(INK).font(FONTS.serifBold).fontSize(28)
     .text(headline + (s.summary.meanGrade ? `  ${s.summary.meanGrade}` : ''), x + PAD, y + 25);

  const subParts = [];
  if (s.summary.totalScore != null) subParts.push(`Total ${s.summary.totalScore.toFixed(1)}`);
  if (s.summary.subjectCount) subParts.push(`${s.summary.subjectCount} subject${s.summary.subjectCount === 1 ? '' : 's'}`);
  if (s.summary.showGPA) subParts.push(s.summary.gpaText);
  if (s.summary.showRanking && s.summary.rankText) subParts.push(s.summary.rankText);
  doc.fillColor(INK_SOFT).font(FONTS.monoRegular).fontSize(9).text(subParts.join('   ·   '), x + PAD, y + 56, { width: width - PAD * 2 });

  let ny = y + BOX_H + 14;
  if (s.gradingKey.length) {
    doc.fillColor(INK_SOFT).font(FONTS.sansSemibold).fontSize(8).text('GRADING SCALE', x, ny);
    ny += 12;
    // Full Grade/Range/Points/Description table, matching the HTML's
    // own <table> (_gradingScaleTableHtml) exactly — see this block's
    // own header comment above for why.
    const colW = [width * 0.14, width * 0.26, width * 0.16, width * 0.44];
    const headers = ['GRADE', 'RANGE', 'POINTS', 'DESCRIPTION'];
    let hx = x;
    doc.font(FONTS.sansSemibold).fontSize(7.5);
    headers.forEach((label, i) => {
      doc.rect(hx, ny, colW[i], 16).fill(BRAND);
      doc.fillColor('#fff').text(label, hx, ny + 4, { width: colW[i], align: 'center' });
      hx += colW[i];
    });
    ny += 16;
    s.gradingKey.forEach(b => {
      let cx = x;
      const cells = [b.grade, b.range, String(b.points ?? ''), b.label];
      cells.forEach((val, i) => {
        doc.rect(cx, ny, colW[i], 15).stroke(RULE_SOFT);
        doc.fillColor(INK).font(i === 0 ? FONTS.sansBold : FONTS.sansRegular).fontSize(8.5)
           .text(String(val ?? ''), cx + 4, ny + 3, { width: colW[i] - 8, align: i < 3 ? 'center' : 'left' });
        cx += colW[i];
      });
      ny += 15;
    });
    ny += 6;
  }
  return ny;
}

function _measureObservationRatingsPdf(s) {
  if (!s.comments.showObservationRatings || !s.comments.observationRatings.length) return 0;
  return 16 + 12 + s.comments.observationRatings.length * 18 + 6;
}

// Bordered 3-column Excellent/Good/Improve checkbox grid, matching the
// HTML's own _observationRatingsHtml — see this block's own header
// comment above for why this replaced the pill design on 2026-10-29.
function _drawObservationRatingsPdf(doc, s, x, width, y) {
  if (!s.comments.showObservationRatings || !s.comments.observationRatings.length) return y;
  _registerReportFonts(doc);
  doc.fillColor(INK_SOFT).font(FONTS.sansSemibold).fontSize(9).text('CLASS TEACHER OBSERVATIONS', x, y);
  y += 16;
  const catW = width * 0.4;
  const colW = (width - catW) / 3;
  const LEVELS = ['excellent', 'good', 'improve'];
  LEVELS.forEach((level, i) => {
    doc.fillColor(INK_SOFT).font(FONTS.sansSemibold).fontSize(7).text(level.toUpperCase(), x + catW + i * colW, y, { width: colW, align: 'center' });
  });
  y += 12;
  const ROW_H = 18;
  s.comments.observationRatings.forEach(({ category, rating }) => {
    doc.rect(x, y, width, ROW_H).stroke(RULE_SOFT);
    doc.fillColor(INK).font(FONTS.sansRegular).fontSize(9).text(category, x + 4, y + 5, { width: catW - 8 });
    LEVELS.forEach((level, i) => {
      if (rating === level) {
        doc.fillColor(BRAND).font(FONTS.sansBold).fontSize(10).text('X', x + catW + i * colW, y + 4, { width: colW, align: 'center' });
      }
    });
    y += ROW_H;
  });
  return y + 6;
}

function _measureSignOffPdf(doc, width, remarkText, showRemark = true) {
  _registerReportFonts(doc);
  const PAD_X = 16, BANNER_H = 24, BODY_GAP = 10, SIGROW_H = 46;
  doc.font(FONTS.sansRegular).fontSize(9.5);
  if (!showRemark) return SIGROW_H + 14;
  const textH = doc.heightOfString(remarkText || '', { width: width - PAD_X * 2 });
  return BANNER_H + BODY_GAP + textH + SIGROW_H + 10;
}

// One signer's full block — banner, remark text, then signature image
// (above the line) / name+role (below it) / date alongside. Used for
// both the Class Teacher's General Comment and the Principal's Comment
// — stampImg is only ever passed for the Principal (no "class teacher
// stamp" concept), same posture the HTML renderer's _remarkSignOffHtml
// already follows. Always one atomic block (ensureSpace the full
// _measureSignOffPdf height before calling this).
//
// `showRemark` (default true — every existing caller unaffected) gates
// ONLY the banner + comment text, same split as _remarkSignOffHtml's own
// — reported directly: turning the comment off also hid the principal's
// name and signature, which are a separate School Settings concept and
// should keep showing regardless.
function _drawSignOffPdf(doc, x, y, width, { roleLabel, personName, remarkText, signatureImg, stampImg, signDate, showRemark = true }) {
  _registerReportFonts(doc);
  const PAD_X = 16, BANNER_H = 24, SIGROW_H = 46;
  doc.font(FONTS.sansRegular).fontSize(9.5);
  const textH = showRemark ? doc.heightOfString(remarkText || '', { width: width - PAD_X * 2 }) : 0;
  const totalH = showRemark ? (BANNER_H + 10 + textH + SIGROW_H + 10) : (SIGROW_H + 14);

  doc.lineWidth(1).roundedRect(x, y, width, totalH, 5).stroke(RULE);
  let ty = y + 10;
  if (showRemark) {
    doc.rect(x, y, width, BANNER_H).fill(BRAND);
    doc.fillColor('white').font(FONTS.sansSemibold).fontSize(9)
       .text(`${roleLabel}'s General Comment`.toUpperCase(), x, y + 8, { width, align: 'center' });
    ty = y + BANNER_H + 10;
    doc.fillColor(INK_SOFT).font(FONTS.sansRegular).fontSize(9.5).text(remarkText || '', x + PAD_X, ty, { width: width - PAD_X * 2 });
    ty += textH + 12;
  }

  const sigW = 150;
  if (signatureImg) {
    try { doc.image(signatureImg, x + PAD_X, ty - 20, { height: 22, fit: [sigW, 22] }); } catch (_) { /* non-fatal */ }
  }
  const lineY = ty + 4;
  doc.lineWidth(0.75).moveTo(x + PAD_X, lineY).lineTo(x + PAD_X + sigW, lineY).stroke(INK);
  doc.fillColor(INK).font(FONTS.sansRegular).fontSize(9).text(personName || '—', x + PAD_X, lineY + 4, { width: sigW });
  doc.fillColor(INK_SOFT).font(FONTS.sansSemibold).fontSize(8).text(roleLabel, x + PAD_X, lineY + 15, { width: sigW });
  if (stampImg) {
    try { doc.image(stampImg, x + width - PAD_X - 44, ty - 16, { height: 38, fit: [44, 38] }); } catch (_) { /* non-fatal */ }
  }
  if (signDate) {
    doc.fillColor(INK_FAINT).font(FONTS.sansRegular).fontSize(8.5)
       .text(`Date: ${signDate}`, x, lineY + 4, { width: width - PAD_X, align: 'right' });
  }
  return y + totalH;
}

/* ── subject_paired (RCE3): every subject's marks row is immediately
   followed by that subject's own teacher comment row, so a parent
   reads feedback right next to the score it's about, instead of
   scanning a separate comments page. ── */
function _renderSubjectPairedPdf(doc, s, images, isFirstPage) {
  _registerReportFonts(doc);
  if (!isFirstPage) doc.addPage();

  const X = 40;
  const PAGE_WIDTH = doc.page.width - 80;
  const BOTTOM     = doc.page.height - 55;

  // RCE8 — cover no longer owns a whole page; the results table starts
  // directly beneath it on page 1 whenever there's room (reviewer: "Do
  // not reserve a full page for learner identity unless the content
  // actually requires it").
  let rowY = _drawCoverPdf(doc, s, images);

  const typeEntries = s.resultsTable.typeEntries;
  const showDev = s.resultsTable.showDeviation;
  const W_GRADE = _gradeColWidth(doc, ['Grade', ...s.resultsTable.rows.map(r => r.gradeText)], { font: FONTS.serifBold, size: 9.5 });
  const W_SUBJECT = 150, W_SCORE = 42, W_DEV = showDev ? 40 : 0;
  const fixedTotal = W_SUBJECT + W_SCORE + W_GRADE + W_DEV;
  const totalGaps  = (typeEntries.length + (showDev ? 3 : 2)) * 5;
  const W_TYPE = typeEntries.length > 0
    ? Math.max(34, Math.floor((PAGE_WIDTH - fixedTotal - totalGaps) / typeEntries.length))
    : 0;
  // RCE3c — column headers use the assessment type's short KEY (CA/HW/
  // MT/ET, exactly what the school configured, e.g. server/routes/
  // assessment.js's DEFAULT_CUSTOM_TYPES) rather than typeEntries[i].label
  // (derived from the full-word label via whitespace/slash splitting —
  // "Continuous Assessment" -> "Continuous", never "CA"). The final
  // per-subject computed score is headed "AVG", not "Score" — it is a
  // weighted average across the type columns, not a single mark.
  const colDefs = [
    { label: 'Subject', width: W_SUBJECT },
    ...typeEntries.map(t => ({ label: t.key, width: W_TYPE })),
    { label: 'AVG', width: W_SCORE },
    { label: 'Grade', width: W_GRADE },
    ...(showDev ? [{ label: 'Dev', width: W_DEV }] : []),
  ];
  const colWidths = colDefs.map(c => c.width);
  const colX = []; let cx = X;
  for (const w of colWidths) { colX.push(cx); cx += w + 5; }

  function drawColumnHeader(y) {
    doc.rect(X, y, PAGE_WIDTH, 16).fill(BRAND);
    doc.fillColor('white').font(FONTS.sansSemibold).fontSize(7.5);
    colDefs.forEach((col, i) => doc.text(col.label, colX[i] + 3, y + 4, { width: colWidths[i] - 3, align: 'center' }));
    return y + 16;
  }
  // Page 1's column-header strip sits right under the cover (which
  // already carries school/student identity, so no repeating dark band
  // is needed there). A page added mid-list gets a slim one-line
  // context repeat first, so a parent who flips straight to a later
  // page isn't lost.
  rowY = drawColumnHeader(rowY) + 4;
  function drawContinuationHeader() {
    doc.fillColor(INK_FAINT).font(FONTS.sansRegular).fontSize(8)
       .text(`${s.studentInfo.studentName}  ·  ${s.studentInfo.className}  ·  ${s.studentInfo.termLine}`, X, 40, { width: PAGE_WIDTH });
    return drawColumnHeader(56) + 4;
  }
  function ensureSpace(h) {
    if (rowY + h > BOTTOM) { doc.addPage(); rowY = drawContinuationHeader(); }
  }

  /* SUBJECT ROWS — marks row + comment row directly beneath each,
     measured together so the pair can never be split across a page
     boundary (reviewer: "If it cannot fit in the remaining page
     space, move the complete block to the next page"). */
  s.resultsTable.rows.forEach(row => {
    const commentEnabled = s.comments.subjectTeacherCommentsEnabled;
    const commentEntry   = s.comments.subjectComments.find(c => c.subjectId === row.subjectId);
    const commentText    = commentEntry?.text || '';
    // RCE3c — labels the comment with the actual subject teacher's name
    // (resolved from teaching_assignments by the caller) when known,
    // falling back to a generic label when no assignment exists (e.g.
    // subjectAssignmentEnforced is off, or no teaching_assignments doc
    // was ever created for this class+subject).
    const commentLabel   = commentEntry?.teacherName ? `${commentEntry.teacherName}:` : 'Subject Teacher:';
    const commentBlocks  = commentEnabled ? [
      ...(row.remarksText ? [{ text: `Grade remark: ${row.remarksText}`, font: FONTS.sansItalic, fontSize: 7.5, color: INK_SOFT }] : []),
      { text: commentLabel, font: FONTS.sansBold, fontSize: 7.5, color: INK_SOFT, gapAfter: 2 },
      { text: commentText || '— No comment entered —', font: FONTS.sansRegular, fontSize: 8.5, color: commentText ? INK : INK_FAINT },
    ] : [];
    const commentH = commentEnabled ? _measureFlowBox(doc, PAGE_WIDTH, commentBlocks) : 0;
    ensureSpace(18 + commentH + 4);

    doc.rect(X, rowY, PAGE_WIDTH, 18).fill(row.failed ? '#fdecea' : SURFACE);
    doc.fillColor(row.failed ? FAIL_RED : INK).font(FONTS.serifSemibold).fontSize(9)
       .text(row.nameLine, colX[0] + 3, rowY + 4.5, { width: colWidths[0] - 3 });
    row.typeValues.forEach((val, ti) => {
      const ci = 1 + ti;
      doc.fillColor(INK_SOFT).font(FONTS.monoRegular).fontSize(8.5)
         .text(val, colX[ci] + 3, rowY + 5, { width: colWidths[ci] - 3, align: 'center' });
    });
    const scoreIdx = 1 + typeEntries.length, gradeIdx = scoreIdx + 1, devIdx = gradeIdx + 1;
    doc.fillColor(INK).font(FONTS.monoMedium).fontSize(8.5)
       .text(row.scoreText, colX[scoreIdx] + 3, rowY + 5, { width: colWidths[scoreIdx] - 3, align: 'center' });
    doc.font(FONTS.serifBold).fontSize(9.5).fillColor(row.hasGrade ? (row.failed ? FAIL_RED : INK) : INK_FAINT)
       .text(row.gradeText, colX[gradeIdx] + 3, rowY + 4, { width: colWidths[gradeIdx] - 3, align: 'center' });
    if (showDev) {
      const devColor = row.deviationText == null ? INK_FAINT : (row.deviationText.startsWith('-') ? FAIL_RED : PASS_GREEN);
      doc.font(FONTS.monoRegular).fontSize(8).fillColor(devColor)
         .text(row.deviationText ?? '', colX[devIdx] + 3, rowY + 5, { width: colWidths[devIdx] - 3, align: 'center' });
    }
    rowY += 18;

    if (commentEnabled) {
      _drawFlowBox(doc, X, rowY, PAGE_WIDTH, commentBlocks);
      rowY += commentH;
    }
    rowY += 5;
  });

  if (s.resultsTable.rankingNote) {
    ensureSpace(14);
    doc.fillColor(INK_FAINT).font(FONTS.sansRegular).fontSize(7.5).text(s.resultsTable.rankingNote, X, rowY, { width: PAGE_WIDTH });
    rowY += 14;
  }

  // RCE8 — from here on, nothing is a marks row, so a page added mid-
  // closing-section must not repeat the CA/HW/MT/ET column-header strip
  // (confusing — there's no table to label). Just the slim one-line
  // context repeat.
  function drawBareContinuationHeader() {
    doc.fillColor(INK_FAINT).font(FONTS.sansRegular).fontSize(8)
       .text(`${s.studentInfo.studentName}  ·  ${s.studentInfo.className}  ·  ${s.studentInfo.termLine}`, X, 40, { width: PAGE_WIDTH });
    doc.lineWidth(0.75).moveTo(X, 54).lineTo(X + PAGE_WIDTH, 54).stroke(RULE_SOFT);
    return 64;
  }
  function ensureSpaceAfterResults(h) {
    if (rowY + h > BOTTOM) { doc.addPage(); rowY = drawBareContinuationHeader(); }
  }

  /* OVERALL PERFORMANCE + GRADING KEY — one atomic block (reviewer:
     "Overall result + grading key must be treated as an atomic block.
     No text, value, label or border may be clipped at a page boundary"). */
  rowY += 6;
  ensureSpaceAfterResults(_measureOverallPerformancePdf(doc, s, PAGE_WIDTH));
  rowY = _drawOverallPerformancePdf(doc, s, X, PAGE_WIDTH, rowY);

  /* ASSESSMENT KEY — "what does CA/HW/MT/ET mean", just after marks,
     before Attendance/Behaviour, sourced only from the types THIS
     school configured (see _assessmentKeyText's own comment). */
  const keyText = _assessmentKeyText(s);
  if (keyText) {
    doc.font(FONTS.sansRegular).fontSize(7.5);
    const keyH = doc.heightOfString(keyText, { width: PAGE_WIDTH });
    ensureSpaceAfterResults(keyH + 6);
    doc.fillColor(INK_FAINT).text(keyText, X, rowY, { width: PAGE_WIDTH });
    rowY += keyH + 6;
  }

  /* ATTENDANCE */
  if (s.attendance) {
    ensureSpaceAfterResults(30);
    doc.rect(X, rowY, PAGE_WIDTH, 26).fill(SURFACE).stroke(RULE);
    doc.fillColor(INK_SOFT).font(FONTS.sansSemibold).fontSize(8).text('ATTENDANCE', X + 10, rowY + 4);
    doc.fillColor(INK).font(FONTS.sansRegular).fontSize(9).text(s.attendance.text, X + 10, rowY + 14, { width: PAGE_WIDTH - 20 });
    rowY += 30 + 10;
  }

  /* BEHAVIOUR */
  if (s.behaviour) {
    ensureSpaceAfterResults(60);
    doc.fillColor(INK_SOFT).font(FONTS.sansSemibold).fontSize(9).text('BEHAVIOUR', X, rowY);
    rowY += 14;
    const tiles = [
      { label: 'Merits', value: s.behaviour.merits, color: PASS_GREEN },
      { label: 'Demerits', value: s.behaviour.demerits, color: FAIL_RED },
      { label: 'Net Points', value: s.behaviour.points, color: s.behaviour.points >= 0 ? PASS_GREEN : FAIL_RED },
      { label: 'Total', value: s.behaviour.total, color: INK_SOFT },
    ];
    const tileW = (PAGE_WIDTH - 30) / 4;
    tiles.forEach((t, i) => {
      const tx = X + i * (tileW + 10);
      doc.rect(tx, rowY, tileW, 34).stroke(RULE);
      doc.fillColor(INK_FAINT).font(FONTS.sansRegular).fontSize(6.5).text(t.label.toUpperCase(), tx + 6, rowY + 5, { width: tileW - 12, align: 'center' });
      doc.fillColor(t.color).font(FONTS.serifBold).fontSize(14).text(String(t.value), tx, rowY + 15, { width: tileW, align: 'center' });
    });
    rowY += 44 + 10;
  }

  /* CLASS TEACHER OBSERVATIONS — checkbox grid (reverted 2026-10-29,
     see _drawObservationRatingsPdf's own header comment for why the
     pill design this comment used to defend was itself reverted). Off
     unless the school has turned it on and defined at least one
     category, same "zero trace when disabled" rule every other
     optional section here follows. */
  const obsH = _measureObservationRatingsPdf(s);
  if (obsH) {
    ensureSpaceAfterResults(obsH);
    rowY = _drawObservationRatingsPdf(doc, s, X, PAGE_WIDTH, rowY) + 10;
  }

  /* SIGN-OFFS — the Class Teacher's General Comment and the Principal's
     Comment each render as their own atomic sign-off block — distinct
     comment types, per the approved design (never silently merged) —
     then one block per leadership comment slot (v5.315.0). */
  // show* gates ONLY the comment banner + text (showRemark) — the name/
  // signature row shows whenever there's a name to attribute it to.
  if (s.comments.showClassTeacherRemark || s.cover.classTeacherName) {
    ensureSpaceAfterResults(_measureSignOffPdf(doc, PAGE_WIDTH, s.comments.classTeacherRemark, s.comments.showClassTeacherRemark));
    rowY = _drawSignOffPdf(doc, X, rowY, PAGE_WIDTH, {
      roleLabel: s.signatures.classTeacherLabel, personName: s.cover.classTeacherName,
      remarkText: s.comments.classTeacherRemark, signatureImg: null, stampImg: null,
      signDate: s.footer.signDate, showRemark: s.comments.showClassTeacherRemark,
    }) + 10;
  }
  if (s.comments.showPrincipalRemark || s.cover.principalName || images.principalSignature) {
    ensureSpaceAfterResults(_measureSignOffPdf(doc, PAGE_WIDTH, s.comments.principalRemark, s.comments.showPrincipalRemark));
    rowY = _drawSignOffPdf(doc, X, rowY, PAGE_WIDTH, {
      roleLabel: s.signatures.principalLabel, personName: s.cover.principalName,
      remarkText: s.comments.principalRemark, signatureImg: images.principalSignature || null,
      stampImg: images.schoolStamp || null, signDate: s.footer.signDate, showRemark: s.comments.showPrincipalRemark,
    }) + 10;
  }
  // Leadership comment slots (v5.315.0), after the two above.
  for (const r of (s.comments.reportRemarks || [])) {
    ensureSpaceAfterResults(_measureSignOffPdf(doc, PAGE_WIDTH, r.text, true));
    rowY = _drawSignOffPdf(doc, X, rowY, PAGE_WIDTH, {
      roleLabel: r.label, personName: r.personName, remarkText: r.text,
      signatureImg: null, stampImg: null, signDate: s.footer.signDate, showRemark: true,
    }) + 10;
  }

  /* FOOTER — see _drawFooterInPlace: keeping PDFKit's normal bottom margin
     made each footer line below the content box spawn a near-blank page. */
  const footerY = doc.page.height - 56;
  _drawFooterInPlace(doc, () => {
    doc.fillColor(INK_FAINT).font(FONTS.sansRegular).fontSize(7.5)
       .text(s.footer.footerNote, X, footerY, { width: PAGE_WIDTH, align: 'center' });
    if (s.footer.reportId) {
      doc.fillColor(INK_FAINT).font(FONTS.monoRegular).fontSize(6.5)
         .text(`Report ID: ${s.footer.reportId}  |  ${s.footer.genLine}`, X, footerY + 12, { width: PAGE_WIDTH, align: 'center' });
    }
  });
}

function _renderSubjectPairedHtml(s) {
  const watermarkHtml = s.watermarkText
    ? `<div style="position:fixed;top:45%;left:50%;transform:translate(-50%,-50%) rotate(-30deg);font-size:90px;font-weight:900;color:#cc0000;opacity:0.08;pointer-events:none;white-space:nowrap;z-index:999">${_esc(s.watermarkText)}</div>`
    : '';
  const logoWatermarkHtml = _logoWatermarkHtml(s.cover.logoUrl, s.cover.watermarkEnabled, s.cover.watermarkOpacity);
  const coverHtml = _renderCoverHtml(s);

  // Reported directly: the report card "is very dull... colored table
  // avoid this dark grey colour" — this HTML renderer hardcoded its own
  // #1e293b instead of using BRAND, the same navy this exact layout's
  // PDF renderer already uses, so the two diverged in a way nobody
  // intended. Now the one color, everywhere.
  const thS = `border:1px solid #cbd5e1;padding:5px 8px;background:${BRAND};color:#fff;font-size:9px;text-transform:uppercase;letter-spacing:.5px;text-align:center`;
  const tdS = 'border:1px solid #e2e8f0;padding:5px 8px';
  const tdC = `${tdS};text-align:center`;

  // RCE3c — short assessment-type KEY (CA/HW/MT/ET), not the split-derived
  // full-word label; see the identical note in the PDF renderer above.
  //
  // Reported directly, with a side-by-side comparison: columns did not
  // line up with their own header at all, worse for some subjects than
  // others. Root cause: the header row lives in its own <table>, and
  // EVERY subject gets its own SEPARATE <table> too (needed so its
  // comment row can sit directly under it, inside one page-break-avoid
  // block) — browsers size each <table>'s columns independently, from
  // that table's own content alone, with nothing forcing two separate
  // tables to agree. A subject with a blank CA cell and one with a real
  // score settle on different column widths in their own tables, and
  // neither matches the header table above them. Fixing this needs
  // `table-layout:fixed` plus the SAME explicit width on the matching
  // column in every one of these independent tables — percentages of
  // an equal container width always resolve to the same pixel width,
  // whichever table they're in.
  const devW = s.resultsTable.showDeviation ? 8 : 0;
  // Flexible Grade column (2026-10-27, direct request) — Cambridge
  // Primary/Lower Secondary grades with WORDS ("Outstanding",
  // "Unclassified", …), not single letters; a column fixed at 10%
  // (table-layout:fixed, so content can't just push it wider itself)
  // clips or wraps those mid-word. Grows past the old 10% only when
  // the longest grade actually used in this report needs it — same
  // self-balancing idea as the PDF renderers' _gradeColWidth, just in
  // percentage terms since these are HTML tables: the type-score
  // columns absorb the difference automatically.
  const maxGradeLen = Math.max('Grade'.length, ...s.resultsTable.rows.map(r => (r.gradeText || '').length));
  const gradeW = Math.min(26, Math.max(10, 10 + (maxGradeLen - 5) * 1.6));
  const typeW = s.resultsTable.typeEntries.length > 0
    ? (100 - 26 - 10 - gradeW - devW) / s.resultsTable.typeEntries.length
    : 0;
  const colWidthStyle = [26, ...s.resultsTable.typeEntries.map(() => typeW), 10, gradeW, ...(s.resultsTable.showDeviation ? [devW] : [])];
  const tableFixed = 'width:100%;table-layout:fixed;border-collapse:collapse';

  const colHeaders = s.resultsTable.typeEntries.map((t, i) => `<th style="${thS};width:${colWidthStyle[1 + i]}%">${_esc(t.key)}</th>`).join('');
  const devHeader   = s.resultsTable.showDeviation ? `<th style="${thS};width:${colWidthStyle[colWidthStyle.length - 1]}%">Dev</th>` : '';
  // A single header row shown once above the whole subject list — each
  // subject still gets its own small table below (so its comment row can
  // sit directly under it), but a reader needs the column headings
  // visible somewhere, not repeated N times.
  const headerRowHtml = `
    <table style="${tableFixed};margin-bottom:4px;font-size:11px">
      <tr><th style="${thS};width:${colWidthStyle[0]}%;text-align:left">Subject</th>${colHeaders}<th style="${thS};width:${colWidthStyle[colWidthStyle.length - 2 - (s.resultsTable.showDeviation ? 1 : 0)]}%">AVG</th><th style="${thS};width:${colWidthStyle[colWidthStyle.length - 1 - (s.resultsTable.showDeviation ? 1 : 0)]}%">Grade</th>${devHeader}</tr>
    </table>`;

  const subjectBlocks = s.resultsTable.rows.map(row => {
    const markCells = row.typeValues.map((v, i) => `<td style="${tdC};width:${colWidthStyle[1 + i]}%">${_esc(v)}</td>`).join('');
    const avgW = colWidthStyle[colWidthStyle.length - 2 - (s.resultsTable.showDeviation ? 1 : 0)];
    const gradeW = colWidthStyle[colWidthStyle.length - 1 - (s.resultsTable.showDeviation ? 1 : 0)];
    const devCell = s.resultsTable.showDeviation
      ? (() => {
          const devColor = row.deviationText == null ? '#94a3b8' : row.deviationText.startsWith('-') ? '#dc2626' : '#16a34a';
          return `<td style="${tdC};width:${devW}%;color:${devColor};font-weight:600">${row.deviationText == null ? '' : _esc(row.deviationText)}</td>`;
        })()
      : '';
    const commentEnabled = s.comments.subjectTeacherCommentsEnabled;
    const commentEntry   = s.comments.subjectComments.find(c => c.subjectId === row.subjectId);
    const commentText    = commentEntry?.text || '';
    // RCE3c — actual subject teacher's name when known (resolved from
    // teaching_assignments by the caller), else a generic fallback.
    const commentLabel   = commentEntry?.teacherName ? _esc(commentEntry.teacherName) + ':' : 'Subject Teacher:';
    return `
    <table style="${tableFixed};margin-bottom:8px;font-size:11px;page-break-inside:avoid;break-inside:avoid">
      <tr${row.failed ? ' style="color:#dc2626"' : ''}>
        <td style="${tdS};width:${colWidthStyle[0]}%;font-weight:700">${_esc(row.nameLine)}</td>
        ${markCells}
        <td style="${tdC};width:${avgW}%;font-weight:700">${_esc(row.scoreText)}</td>
        <td style="${tdC};width:${gradeW}%">${row.gradeText ? `<span style="display:inline-block;min-width:20px;padding:1px 8px;border-radius:10px;background:${ACCENT_WASH};color:${ACCENT};font-weight:700;white-space:nowrap">${_esc(row.gradeText)}</span>` : ''}</td>
        ${devCell}
      </tr>
      ${commentEnabled ? `
      <tr>
        <td colspan="99" style="border:1px solid #e2e8f0;border-top:none;padding:6px 10px;font-size:10px;color:#475569;background:#fafafa">
          ${row.remarksText ? `<div style="font-style:italic;color:#94a3b8;margin-bottom:2px">Grade remark: ${_esc(row.remarksText)}</div>` : ''}
          <b style="text-transform:uppercase;letter-spacing:.4px;font-size:9px;color:#94a3b8">${commentLabel}</b>
          ${commentText ? _esc(commentText) : '<span style="font-style:italic;color:#cbd5e1"> No comment entered</span>'}
        </td>
      </tr>` : ''}
    </table>`;
  }).join('');

  const behHtml = s.behaviour ? `
  <div style="display:grid;grid-template-columns:repeat(4,1fr);gap:12px;margin:16px 0;page-break-inside:avoid;break-inside:avoid">
    ${[
      { label: 'Merits', value: s.behaviour.merits, color: '#16a34a' },
      { label: 'Demerits', value: s.behaviour.demerits, color: '#dc2626' },
      { label: 'Net Points', value: s.behaviour.points, color: s.behaviour.points >= 0 ? '#16a34a' : '#dc2626' },
      { label: 'Total', value: s.behaviour.total, color: '#475569' },
    ].map(m => `
    <div style="border:1px solid #e2e8f0;border-radius:6px;padding:10px;text-align:center">
      <p style="font-size:9px;font-weight:700;text-transform:uppercase;letter-spacing:.5px;color:#94a3b8;margin:0 0 2px">${_esc(m.label)}</p>
      <p style="font-size:20px;font-weight:900;color:${m.color};margin:0">${_esc(m.value)}</p>
    </div>`).join('')}
  </div>` : '';

  // SIGN-OFF — reported directly, twice: (1) this layout's HTML had no
  // equivalent of its own PDF's signature line at all (the stamp and
  // principal's signature had nowhere to sit); (2) the comment box and
  // the bare signature line used to be two separate blocks in two
  // different places in the page, with Behaviour printed between the
  // comment and the actual signature — "the class teacher and
  // principal's comment and their signature should be the last thing on
  // the report card... I have seen Behaviour Summary coming last." One
  // unified block per signer (comment + name + signature + stamp + date
  // together, same shared component every other layout uses), placed
  // after Behaviour so it's genuinely the last content on the page.
  // Reported directly (2026-10-18): "signature to be after the comment,
  // just below." A side-by-side 2-column grid put each signer's own
  // comment+signature in its own column, but a short column (e.g. the
  // Principal's with no comment shown) sits flush at the top next to the
  // OTHER signer's comment banner — reading as if that signature belongs
  // to the wrong person's comment. Stacking both signers full-width, one
  // below the other, keeps each one's own signature unambiguously
  // directly under its own comment.
  const signOffHtml = `
  <div style="display:flex;flex-direction:column;gap:16px;margin:16px 0;page-break-inside:avoid;break-inside:avoid">
    ${(s.comments.showClassTeacherRemark || s.comments.classTeacherName) ? _remarkSignOffHtml({
      roleLabel: s.signatures.classTeacherLabel, personName: s.comments.classTeacherName,
      remarkText: s.comments.classTeacherRemark, signDate: s.footer.signDate,
      showRemark: s.comments.showClassTeacherRemark,
    }) : ''}
    ${(s.comments.showPrincipalRemark || s.comments.principalName || s.signatures.principalSignatureUrl) ? _remarkSignOffHtml({
      roleLabel: s.signatures.principalLabel, personName: s.comments.principalName,
      remarkText: s.comments.principalRemark, signatureUrl: s.signatures.principalSignatureUrl,
      stampUrl: s.signatures.schoolStampUrl, signDate: s.footer.signDate,
      showRemark: s.comments.showPrincipalRemark,
    }) : ''}
    ${_leadershipSignOffsHtml(s)}
  </div>`;

  const academicHtml = `
<div style="page-break-before:always">
  <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:12px;border-bottom:2px solid ${BRAND};padding-bottom:8px">
    <h2 style="margin:0;font-size:15px;font-weight:800">${_esc(s.header.schoolName)}</h2>
    <p style="margin:0;font-size:10px;color:#64748b">${_esc(s.studentInfo.studentName)} — ${_esc(s.studentInfo.className)} — ${_esc(s.studentInfo.termLine)}</p>
  </div>
  ${headerRowHtml}
  ${subjectBlocks}
  ${s.resultsTable.rankingNote ? `<p style="font-size:9px;color:#64748b;margin:0 0 10px">${_esc(s.resultsTable.rankingNote)}</p>` : ''}
  <table style="width:100%;border-collapse:collapse;margin-bottom:12px;font-size:11px">
    <tr>
      <td style="${tdS}"><b>${_esc(s.summary.totalText)}</b></td>
      ${s.summary.showAverage ? `<td style="${tdS}"><b>${_esc(s.summary.averageText)}</b></td>` : ''}
      ${s.summary.showGPA ? `<td style="${tdS}">${_esc(s.summary.gpaText)}</td>` : ''}
      ${s.summary.showRanking ? `<td style="${tdS}">${_esc(s.summary.rankText)}</td>` : ''}
    </tr>
  </table>
  ${_assessmentKeyHtml(s)}
  ${s.attendance ? `<p style="font-size:11px;color:#475569;margin:0 0 12px"><b>Attendance:</b> ${_esc(s.attendance.text)}</p>` : ''}
  ${_gradingScaleTableHtml(s)}
  ${_observationRatingsHtml(s)}
  ${behHtml}
  ${_sportsAndTalentHtml(s)}
  ${_termDatesFooterHtml(s)}
  ${signOffHtml}
  <p style="text-align:center;font-size:9px;color:#94a3b8;margin-top:16px">${_esc(s.footer.footerNote)} — ${_esc(s.footer.genLine)}${s.footer.reportId ? ` — Report ID: ${_esc(s.footer.reportId)}` : ''}</p>
</div>`;

  return `<!DOCTYPE html>
<html><head><meta charset="UTF-8">
<title>Report Card — ${_esc(s.studentInfo.studentName)}</title>
<style>
  /* Reported directly, with a screenshot: table header text was
     white-on-navy in source but printed as near-invisible pale text —
     browsers drop background-color by default when printing/exporting
     to PDF unless told otherwise, leaving the white text with nothing
     behind it. */
  *{box-sizing:border-box;-webkit-print-color-adjust:exact;print-color-adjust:exact;color-adjust:exact}
  body{font-family:Arial,Helvetica,sans-serif;max-width:1050px;margin:20px auto;color:#0f172a;padding:0 16px}
  @media print{@page{margin:1.5cm;size:A4}button{display:none!important}}
</style>
</head><body>
${watermarkHtml}
${logoWatermarkHtml}
${coverHtml}
${academicHtml}
</body></html>`;
}

/* ── marks_then_comments (RCE4) — "Subjects First, Comments After":
   shared cover -> one dense marks table for every subject at once (plus
   grading key) -> then every subject's teacher comment together on its
   own page, followed by remarks/behaviour. Distinct from subject_paired,
   which interleaves a comment directly beneath each subject's row —
   this layout is for schools that want a clean, scan-friendly marks
   grid uninterrupted by prose, with feedback read separately after. ── */
function _renderMarksThenCommentsPdf(doc, s, images, isFirstPage) {
  _registerReportFonts(doc);
  if (!isFirstPage) doc.addPage();

  const X = 40;
  const PAGE_WIDTH = doc.page.width - 80;
  const BOTTOM     = doc.page.height - 55;

  // RCE8 — cover no longer owns a whole page; the results table starts
  // directly beneath it on page 1 whenever there's room, same fix as
  // subject_paired's (this layout's own cover/results/commentary/
  // observations/general-comment structure is otherwise unchanged —
  // reviewer: "Template B is much stronger... retain the current
  // overall structure").
  let rowY = _drawCoverPdf(doc, s, images);

  function drawTitleHeader(title) {
    doc.rect(X, 40, PAGE_WIDTH, 40).fill(BRAND);
    doc.fillColor('white').font(FONTS.serifSemibold).fontSize(12)
       .text(s.header.schoolName, X + 10, 49, { width: PAGE_WIDTH - 20 });
    doc.font(FONTS.sansRegular).fontSize(8)
       .text(`${s.studentInfo.studentName} — ${s.studentInfo.className} — ${s.studentInfo.termLine}`, X + 10, 66, { width: PAGE_WIDTH - 20 });
    doc.fillColor(INK_SOFT).font(FONTS.sansSemibold).fontSize(9).text(title, X, 88);
    return 104;
  }

  /* ── MARKS TABLE — same column convention as subject_paired (RCE3c:
     type KEYs not labels, 'AVG' not 'Score'), every subject drawn
     back-to-back with no comment box between rows. ── */
  const typeEntries = s.resultsTable.typeEntries;
  const showDev = s.resultsTable.showDeviation;
  const W_GRADE = _gradeColWidth(doc, ['Grade', ...s.resultsTable.rows.map(r => r.gradeText)], { font: FONTS.serifBold, size: 9.5 });
  const W_SUBJECT = 150, W_SCORE = 42, W_DEV = showDev ? 40 : 0;
  const fixedTotal = W_SUBJECT + W_SCORE + W_GRADE + W_DEV;
  const totalGaps  = (typeEntries.length + (showDev ? 3 : 2)) * 5;
  const W_TYPE = typeEntries.length > 0
    ? Math.max(34, Math.floor((PAGE_WIDTH - fixedTotal - totalGaps) / typeEntries.length))
    : 0;
  const colDefs = [
    { label: 'Subject', width: W_SUBJECT },
    ...typeEntries.map(t => ({ label: t.key, width: W_TYPE })),
    { label: 'AVG', width: W_SCORE },
    { label: 'Grade', width: W_GRADE },
    ...(showDev ? [{ label: 'Dev', width: W_DEV }] : []),
  ];
  const colWidths = colDefs.map(c => c.width);
  const colX = []; let cx = X;
  for (const w of colWidths) { colX.push(cx); cx += w + 5; }

  function drawColumnHeader(y) {
    doc.rect(X, y, PAGE_WIDTH, 16).fill(BRAND);
    doc.fillColor('white').font(FONTS.sansSemibold).fontSize(7.5);
    colDefs.forEach((col, i) => doc.text(col.label, colX[i] + 3, y + 4, { width: colWidths[i] - 3, align: 'center' }));
    return y + 16;
  }
  doc.fillColor(INK_SOFT).font(FONTS.sansSemibold).fontSize(9).text('ACADEMIC RESULTS', X, rowY);
  rowY = drawColumnHeader(rowY + 14) + 4;
  function drawMarksContinuationHeader() {
    doc.fillColor(INK_FAINT).font(FONTS.sansRegular).fontSize(8)
       .text(`${s.studentInfo.studentName}  ·  ${s.studentInfo.className}  ·  ${s.studentInfo.termLine}`, X, 40, { width: PAGE_WIDTH });
    return drawColumnHeader(56) + 4;
  }
  function ensureMarksSpace(h) {
    if (rowY + h > BOTTOM) { doc.addPage(); rowY = drawMarksContinuationHeader(); }
  }

  s.resultsTable.rows.forEach(row => {
    ensureMarksSpace(18);
    doc.rect(X, rowY, PAGE_WIDTH, 18).fill(row.failed ? '#fdecea' : SURFACE);
    doc.fillColor(row.failed ? FAIL_RED : INK).font(FONTS.serifSemibold).fontSize(9)
       .text(row.nameLine, colX[0] + 3, rowY + 4.5, { width: colWidths[0] - 3 });
    row.typeValues.forEach((val, ti) => {
      const ci = 1 + ti;
      doc.fillColor(INK_SOFT).font(FONTS.monoRegular).fontSize(8.5)
         .text(val, colX[ci] + 3, rowY + 5, { width: colWidths[ci] - 3, align: 'center' });
    });
    const scoreIdx = 1 + typeEntries.length, gradeIdx = scoreIdx + 1, devIdx = gradeIdx + 1;
    doc.fillColor(INK).font(FONTS.monoMedium).fontSize(8.5)
       .text(row.scoreText, colX[scoreIdx] + 3, rowY + 5, { width: colWidths[scoreIdx] - 3, align: 'center' });
    doc.font(FONTS.serifBold).fontSize(9.5).fillColor(row.hasGrade ? (row.failed ? FAIL_RED : INK) : INK_FAINT)
       .text(row.gradeText, colX[gradeIdx] + 3, rowY + 4, { width: colWidths[gradeIdx] - 3, align: 'center' });
    if (showDev) {
      const devColor = row.deviationText == null ? INK_FAINT : (row.deviationText.startsWith('-') ? FAIL_RED : PASS_GREEN);
      doc.font(FONTS.monoRegular).fontSize(8).fillColor(devColor)
         .text(row.deviationText ?? '', colX[devIdx] + 3, rowY + 5, { width: colWidths[devIdx] - 3, align: 'center' });
    }
    rowY += 18;
  });

  if (s.resultsTable.rankingNote) {
    ensureMarksSpace(14);
    doc.fillColor(INK_FAINT).font(FONTS.sansRegular).fontSize(7.5).text(s.resultsTable.rankingNote, X, rowY, { width: PAGE_WIDTH });
    rowY += 14;
  }

  // RCE8 — from here on, nothing is a marks row, so a page added
  // mid-closing-section must not repeat the CA/HW/MT/ET column-header
  // strip (same fix as subject_paired — there's no table to label).
  function drawBareContinuationHeader() {
    doc.fillColor(INK_FAINT).font(FONTS.sansRegular).fontSize(8)
       .text(`${s.studentInfo.studentName}  ·  ${s.studentInfo.className}  ·  ${s.studentInfo.termLine}`, X, 40, { width: PAGE_WIDTH });
    doc.lineWidth(0.75).moveTo(X, 54).lineTo(X + PAGE_WIDTH, 54).stroke(RULE_SOFT);
    return 64;
  }
  function ensureSpaceAfterResults(h) {
    if (rowY + h > BOTTOM) { doc.addPage(); rowY = drawBareContinuationHeader(); }
  }

  /* OVERALL PERFORMANCE + GRADING KEY — one atomic block, same as
     subject_paired (reviewer: never split across a page boundary). */
  rowY += 6;
  ensureSpaceAfterResults(_measureOverallPerformancePdf(doc, s, PAGE_WIDTH));
  rowY = _drawOverallPerformancePdf(doc, s, X, PAGE_WIDTH, rowY);

  /* ASSESSMENT KEY — same placement/reasoning as subject_paired above. */
  const keyText = _assessmentKeyText(s);
  if (keyText) {
    doc.font(FONTS.sansRegular).fontSize(7.5);
    const keyH = doc.heightOfString(keyText, { width: PAGE_WIDTH });
    ensureSpaceAfterResults(keyH + 6);
    doc.fillColor(INK_FAINT).text(keyText, X, rowY, { width: PAGE_WIDTH });
    rowY += keyH + 6;
  }

  if (s.attendance) {
    ensureSpaceAfterResults(30);
    doc.rect(X, rowY, PAGE_WIDTH, 26).fill(SURFACE).stroke(RULE);
    doc.fillColor(INK_SOFT).font(FONTS.sansSemibold).fontSize(8).text('ATTENDANCE', X + 10, rowY + 4);
    doc.fillColor(INK).font(FONTS.sansRegular).fontSize(9).text(s.attendance.text, X + 10, rowY + 14, { width: PAGE_WIDTH - 20 });
    rowY += 30;
  }

  /* ── COMMENTS PAGE — every subject's teacher comment together
     (flows naturally; never one subject per page), then observations
     and the two sign-offs. Comments are prefixed "{Subject} —
     {Teacher}:" since they're no longer sitting directly under that
     subject's own marks row (subject_paired's row context is gone
     here, so the subject name has to be restated). ── */
  doc.addPage();
  rowY = drawTitleHeader('SUBJECT TEACHER COMMENTS');
  function ensureCommentsSpace(h) {
    if (rowY + h > BOTTOM) { doc.addPage(); rowY = drawTitleHeader('SUBJECT TEACHER COMMENTS (cont.)'); }
  }

  if (s.comments.subjectTeacherCommentsEnabled) {
    if (s.comments.subjectComments.length === 0) {
      doc.fillColor(INK_FAINT).font(FONTS.sansItalic).fontSize(9).text('No subjects on this report.', X, rowY);
      rowY += 16;
    }
    s.comments.subjectComments.forEach(c => {
      const label = c.teacherName ? `${c.subjectName} — ${c.teacherName}:` : `${c.subjectName} — Subject Teacher:`;
      const commentText = c.text || '';
      const blocks = [
        { text: label, font: FONTS.sansBold, fontSize: 8.5, color: INK, gapAfter: 2 },
        { text: commentText || '— No comment entered —', font: FONTS.sansRegular, fontSize: 8.5, color: commentText ? INK_SOFT : INK_FAINT },
      ];
      const h = _measureFlowBox(doc, PAGE_WIDTH, blocks);
      ensureCommentsSpace(h + 6);
      _drawFlowBox(doc, X, rowY, PAGE_WIDTH, blocks);
      rowY += h + 6;
    });
  }

  /* CLASS TEACHER OBSERVATIONS — checkbox grid, atomic (see this
     block's other call site above for why "pills" is now stale). */
  const obsH = _measureObservationRatingsPdf(s);
  if (obsH) {
    ensureCommentsSpace(obsH);
    rowY = _drawObservationRatingsPdf(doc, s, X, PAGE_WIDTH, rowY) + 10;
  }

  if (s.behaviour) {
    ensureCommentsSpace(60);
    doc.fillColor(INK_SOFT).font(FONTS.sansSemibold).fontSize(9).text('BEHAVIOUR', X, rowY);
    rowY += 14;
    const tiles = [
      { label: 'Merits', value: s.behaviour.merits, color: PASS_GREEN },
      { label: 'Demerits', value: s.behaviour.demerits, color: FAIL_RED },
      { label: 'Net Points', value: s.behaviour.points, color: s.behaviour.points >= 0 ? PASS_GREEN : FAIL_RED },
      { label: 'Total', value: s.behaviour.total, color: INK_SOFT },
    ];
    const tileW = (PAGE_WIDTH - 30) / 4;
    tiles.forEach((t, i) => {
      const tx = X + i * (tileW + 10);
      doc.rect(tx, rowY, tileW, 34).stroke(RULE);
      doc.fillColor(INK_FAINT).font(FONTS.sansRegular).fontSize(6.5).text(t.label.toUpperCase(), tx + 6, rowY + 5, { width: tileW - 12, align: 'center' });
      doc.fillColor(t.color).font(FONTS.serifBold).fontSize(14).text(String(t.value), tx, rowY + 15, { width: tileW, align: 'center' });
    });
    rowY += 44 + 10;
  }

  /* SIGN-OFFS — the Class Teacher's General Comment and the Principal's
     Comment as their own atomic sign-off blocks, then the leadership
     comment slots (v5.315.0), same as subject_paired. */
  // show* gates ONLY the comment banner + text (showRemark) — the name/
  // signature row shows whenever there's a name to attribute it to.
  if (s.comments.showClassTeacherRemark || s.cover.classTeacherName) {
    ensureCommentsSpace(_measureSignOffPdf(doc, PAGE_WIDTH, s.comments.classTeacherRemark, s.comments.showClassTeacherRemark));
    rowY = _drawSignOffPdf(doc, X, rowY, PAGE_WIDTH, {
      roleLabel: s.signatures.classTeacherLabel, personName: s.cover.classTeacherName,
      remarkText: s.comments.classTeacherRemark, signatureImg: null, stampImg: null,
      signDate: s.footer.signDate, showRemark: s.comments.showClassTeacherRemark,
    }) + 10;
  }
  if (s.comments.showPrincipalRemark || s.cover.principalName || images.principalSignature) {
    ensureCommentsSpace(_measureSignOffPdf(doc, PAGE_WIDTH, s.comments.principalRemark, s.comments.showPrincipalRemark));
    rowY = _drawSignOffPdf(doc, X, rowY, PAGE_WIDTH, {
      roleLabel: s.signatures.principalLabel, personName: s.cover.principalName,
      remarkText: s.comments.principalRemark, signatureImg: images.principalSignature || null,
      stampImg: images.schoolStamp || null, signDate: s.footer.signDate, showRemark: s.comments.showPrincipalRemark,
    }) + 10;
  }
  // Leadership comment slots (v5.315.0), after the two above.
  for (const r of (s.comments.reportRemarks || [])) {
    ensureCommentsSpace(_measureSignOffPdf(doc, PAGE_WIDTH, r.text, true));
    rowY = _drawSignOffPdf(doc, X, rowY, PAGE_WIDTH, {
      roleLabel: r.label, personName: r.personName, remarkText: r.text,
      signatureImg: null, stampImg: null, signDate: s.footer.signDate, showRemark: true,
    }) + 10;
  }

  /* FOOTER — same _drawFooterInPlace fix as the other PDF layouts. */
  const footerY = doc.page.height - 56;
  _drawFooterInPlace(doc, () => {
    doc.fillColor(INK_FAINT).font(FONTS.sansRegular).fontSize(7.5)
       .text(s.footer.footerNote, X, footerY, { width: PAGE_WIDTH, align: 'center' });
    if (s.footer.reportId) {
      doc.fillColor(INK_FAINT).font(FONTS.monoRegular).fontSize(6.5)
         .text(`Report ID: ${s.footer.reportId}  |  ${s.footer.genLine}`, X, footerY + 12, { width: PAGE_WIDTH, align: 'center' });
    }
  });
}

function _renderMarksThenCommentsHtml(s) {
  const watermarkHtml = s.watermarkText
    ? `<div style="position:fixed;top:45%;left:50%;transform:translate(-50%,-50%) rotate(-30deg);font-size:90px;font-weight:900;color:#cc0000;opacity:0.08;pointer-events:none;white-space:nowrap;z-index:999">${_esc(s.watermarkText)}</div>`
    : '';
  const logoWatermarkHtml = _logoWatermarkHtml(s.cover.logoUrl, s.cover.watermarkEnabled, s.cover.watermarkOpacity);
  const coverHtml = _renderCoverHtml(s);

  // Same BRAND-consistency fix as subject_paired's identical HTML gap above.
  const thS = `border:1px solid #cbd5e1;padding:5px 8px;background:${BRAND};color:#fff;font-size:10px;text-transform:uppercase;letter-spacing:.5px;text-align:center`;
  const tdS = 'border:1px solid #e2e8f0;padding:5px 8px';
  const tdC = `${tdS};text-align:center`;

  const pageHeaderHtml = (title) => `
  <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:12px;border-bottom:2px solid ${BRAND};padding-bottom:8px">
    <h2 style="margin:0;font-size:15px;font-weight:800">${_esc(s.header.schoolName)}</h2>
    <p style="margin:0;font-size:10px;color:#64748b">${_esc(s.studentInfo.studentName)} — ${_esc(s.studentInfo.className)} — ${_esc(s.studentInfo.termLine)}</p>
  </div>
  <p style="font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.6px;color:${BRAND};margin:0 0 10px">${_esc(title)}</p>`;

  const colHeaders = s.resultsTable.typeEntries.map(t => `<th style="${thS}">${_esc(t.key)}</th>`).join('');
  const devHeader = s.resultsTable.showDeviation ? `<th style="${thS}">Dev</th>` : '';
  const subjectRows = s.resultsTable.rows.map(row => {
    const markCells = row.typeValues.map(v => `<td style="${tdC}">${_esc(v)}</td>`).join('');
    const devCell = s.resultsTable.showDeviation
      ? (() => {
          const devColor = row.deviationText == null ? '#94a3b8' : row.deviationText.startsWith('-') ? '#dc2626' : '#16a34a';
          return `<td style="${tdC};color:${devColor};font-weight:600">${row.deviationText == null ? '' : _esc(row.deviationText)}</td>`;
        })()
      : '';
    return `
      <tr${row.failed ? ' style="color:#dc2626"' : ''}>
        <td style="${tdS};font-weight:600;min-width:120px">${_esc(row.nameLine)}</td>
        ${markCells}
        <td style="${tdC};font-weight:700">${_esc(row.scoreText)}</td>
        <td style="${tdC}">${row.gradeText ? `<span style="display:inline-block;min-width:20px;padding:1px 8px;border-radius:10px;background:${ACCENT_WASH};color:${ACCENT};font-weight:700">${_esc(row.gradeText)}</span>` : ''}</td>
        ${devCell}
      </tr>`;
  }).join('');

  const marksHtml = `
<div style="page-break-before:always">
  ${pageHeaderHtml('Academic Results')}
  <table style="width:100%;border-collapse:collapse;margin-bottom:10px;font-size:11px">
    <tr>
      <td style="${tdS}"><b>${_esc(s.summary.totalText)}</b></td>
      ${s.summary.showAverage ? `<td style="${tdS}"><b>${_esc(s.summary.averageText)}</b></td>` : ''}
      ${s.summary.showGPA ? `<td style="${tdS}">${_esc(s.summary.gpaText)}</td>` : ''}
      ${s.summary.showRanking ? `<td style="${tdS}">${_esc(s.summary.rankText)}</td>` : ''}
    </tr>
  </table>
  <table style="width:100%;border-collapse:collapse;margin-bottom:14px;font-size:11px">
    <thead><tr>
      <th style="${thS};text-align:left">Subject</th>${colHeaders}
      <th style="${thS}">AVG</th><th style="${thS}">Grade</th>${devHeader}
    </tr></thead>
    <tbody>${subjectRows}</tbody>
  </table>
  ${s.resultsTable.rankingNote ? `<p style="font-size:9px;color:#64748b;margin:0 0 14px">${_esc(s.resultsTable.rankingNote)}</p>` : ''}
  ${_assessmentKeyHtml(s)}
  ${s.attendance ? `<p style="font-size:11px;color:#475569;margin:0 0 14px"><b>Attendance:</b> ${_esc(s.attendance.text)}</p>` : ''}
  ${_gradingScaleTableHtml(s)}
</div>`;

  // RCE4 — comments shown as a Subject | Teacher | Comment table (not
  // subject_paired's inline pairing) since these sit on their own page,
  // detached from each subject's marks row — the subject name and
  // teacher both need restating here rather than being implied by context.
  const subjectCommentRows = s.comments.subjectComments.map(c => `
    <tr><td style="${tdS};font-weight:600;width:150px;vertical-align:top">${_esc(c.subjectName)}</td>
        <td style="${tdS};font-weight:600;width:130px;vertical-align:top;color:#475569">${c.teacherName ? _esc(c.teacherName) : '<span style="color:#cbd5e1;font-style:italic">Unassigned</span>'}</td>
        <td style="${tdS};font-size:11px;color:#475569">${c.text ? _esc(c.text) : '<span style="color:#cbd5e1;font-style:italic">No comment entered</span>'}</td></tr>`).join('');

  const subjectCommentsSectionHtml = s.comments.subjectTeacherCommentsEnabled ? `
  <p style="font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:.6px;color:#475569;margin:0 0 6px">Subject Teacher Comments</p>
  <table style="width:100%;border-collapse:collapse;margin-bottom:16px;font-size:11px">
    <thead><tr><th style="${thS};text-align:left">Subject</th><th style="${thS};text-align:left">Teacher</th><th style="${thS};text-align:left">Comment</th></tr></thead>
    <tbody>${subjectCommentRows || `<tr><td colspan="3" style="${tdS};color:#94a3b8;font-style:italic">No subjects on this report.</td></tr>`}</tbody>
  </table>` : '';

  // Reported directly (2026-10-18): "signature to be after the comment,
  // just below" — same fix as subject_paired's identical signOffHtml
  // above. A side-by-side 2-column grid let a short column (e.g. no
  // comment shown) sit next to the OTHER signer's comment banner,
  // reading as if it belonged there. Stacked full-width instead.
  const remarksSectionHtml = `
  <div style="display:flex;flex-direction:column;gap:16px;margin-bottom:16px;page-break-inside:avoid;break-inside:avoid">
    ${(s.comments.showClassTeacherRemark || s.comments.classTeacherName) ? _remarkSignOffHtml({
      roleLabel: s.signatures.classTeacherLabel, personName: s.comments.classTeacherName,
      remarkText: s.comments.classTeacherRemark, signDate: s.footer.signDate,
      showRemark: s.comments.showClassTeacherRemark,
    }) : ''}
    ${(s.comments.showPrincipalRemark || s.comments.principalName || s.signatures.principalSignatureUrl) ? _remarkSignOffHtml({
      roleLabel: s.signatures.principalLabel, personName: s.comments.principalName,
      remarkText: s.comments.principalRemark, signatureUrl: s.signatures.principalSignatureUrl,
      stampUrl: s.signatures.schoolStampUrl, signDate: s.footer.signDate,
      showRemark: s.comments.showPrincipalRemark,
    }) : ''}
    ${_leadershipSignOffsHtml(s)}
  </div>`;

  const beh = s.behaviour;
  const behHtml = beh ? `
  <div style="display:grid;grid-template-columns:repeat(4,1fr);gap:16px;margin-bottom:16px;page-break-inside:avoid;break-inside:avoid">
    ${[
      { label: 'Merits', value: beh.merits, color: '#16a34a' },
      { label: 'Demerits', value: beh.demerits, color: '#dc2626' },
      { label: 'Net Points', value: beh.points, color: beh.points >= 0 ? '#16a34a' : '#dc2626' },
      // 'Total', matching this layout's own PDF (_renderMarksThenCommentsPdf) —
      // was 'Total Incidents' here only, same number, different wording.
      { label: 'Total', value: beh.total, color: '#475569' },
    ].map(m => `
    <div style="border:1px solid #e2e8f0;border-radius:8px;padding:16px;text-align:center">
      <p style="font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:.6px;color:#94a3b8;margin:0 0 4px">${_esc(m.label)}</p>
      <p style="font-size:28px;font-weight:900;color:${m.color};margin:0">${_esc(m.value)}</p>
    </div>`).join('')}
  </div>` : '';

  // Order matches this layout's own PDF exactly (reported directly: the
  // observation-ratings heading printed detached from its own grid, and
  // separately, the sign-off printed BEFORE Behaviour instead of after
  // it — "the class teacher and principal's comment and their signature
  // should be the last thing... I have seen Behaviour Summary coming
  // last"): subject comments, then observations, then Behaviour, then
  // the sign-off genuinely last.
  const commentsHtml = `
<div style="page-break-before:always">
  ${pageHeaderHtml('Teacher Comments')}
  ${subjectCommentsSectionHtml}
  ${_observationRatingsHtml(s)}
  ${behHtml}
  ${_sportsAndTalentHtml(s)}
  ${_termDatesFooterHtml(s)}
  ${remarksSectionHtml}
  <p style="text-align:center;font-size:9px;color:#94a3b8;margin-top:16px">${_esc(s.footer.footerNote)} — ${_esc(s.footer.genLine)}${s.footer.reportId ? ` — Report ID: ${_esc(s.footer.reportId)}` : ''}</p>
</div>`;

  return `<!DOCTYPE html>
<html><head><meta charset="UTF-8">
<title>Report Card — ${_esc(s.studentInfo.studentName)}</title>
<style>
  /* Reported directly, with a screenshot: table header text was
     white-on-navy in source but printed as near-invisible pale text —
     browsers drop background-color by default when printing/exporting
     to PDF unless told otherwise, leaving the white text with nothing
     behind it. */
  *{box-sizing:border-box;-webkit-print-color-adjust:exact;print-color-adjust:exact;color-adjust:exact}
  body{font-family:Arial,Helvetica,sans-serif;max-width:1050px;margin:20px auto;color:#0f172a;padding:0 16px}
  @media print{@page{margin:1.5cm;size:A4}button{display:none!important}}
</style>
</head><body>
${watermarkHtml}
${logoWatermarkHtml}
${coverHtml}
${marksHtml}
${commentsHtml}
</body></html>`;
}

/* ── kindergarten (2026-10): competency-band report — Indicator / Band /
   Score / Grade per subject, confirmed against two real samples rather
   than assumed (see rc-templates.js's own header comments for what
   those samples proved: maxScore is NOT universally 10, and the same
   band label can be worth a different score in a different subject —
   both already handled upstream, in kg-report.js's computation, not
   here; this renderer just draws whatever it's given). Shares the cover
   (_drawCoverPdf/_renderCoverHtml) and sign-off (_measureSignOffPdf/
   _drawSignOffPdf) components with subject_paired/marks_then_comments —
   same premium institutional palette/fonts, not a third visual system.
   No ranking, no deviation, no attendance/behaviour sections — not
   applicable to indicator-based marks (confirmed with the user before
   building this layout), not omitted by oversight. ── */
function _renderKindergartenPdf(doc, s, images, isFirstPage) {
  _registerReportFonts(doc);
  if (!isFirstPage) doc.addPage();

  const X = 40;
  const PAGE_WIDTH = doc.page.width - 80;
  const BOTTOM = doc.page.height - 55;

  let rowY = _drawCoverPdf(doc, s, images);

  const showScore = s.display.showScore;
  const showGrade = s.display.showGrade;
  const W_BAND  = 110;
  const W_SCORE = showScore ? 55 : 0;
  const allBandGrades = s.kgSubjects.flatMap(subj => subj.indicators.map(ind => ind.bandGrade));
  const W_GRADE = showGrade ? _gradeColWidth(doc, ['GRADE', ...allBandGrades], { font: FONTS.serifBold, size: 9.5, min: 48 }) : 0;
  const W_INDICATOR = PAGE_WIDTH - W_BAND - W_SCORE - W_GRADE - 12;
  const colDefs = [
    { key: 'indicator', label: 'INDICATOR', width: W_INDICATOR },
    { key: 'band',      label: 'PERFORMANCE BAND', width: W_BAND },
    ...(showScore ? [{ key: 'score', label: 'SCORE', width: W_SCORE }] : []),
    ...(showGrade ? [{ key: 'grade', label: 'GRADE', width: W_GRADE }] : []),
  ];
  const colX = []; let cx = X;
  for (const c of colDefs) { colX.push(cx); cx += c.width + 3; }

  function drawColumnHeader(y) {
    doc.rect(X, y, PAGE_WIDTH, 16).fill(BRAND);
    doc.fillColor('white').font(FONTS.sansSemibold).fontSize(7);
    colDefs.forEach((c, i) => {
      const align = c.key === 'indicator' ? 'left' : 'center';
      doc.text(c.label, colX[i] + (align === 'left' ? 4 : 0), y + 4.5, { width: c.width - (align === 'left' ? 4 : 0), align });
    });
    return y + 16;
  }
  function drawContinuationHeader() {
    doc.fillColor(INK_FAINT).font(FONTS.sansRegular).fontSize(8)
       .text(`${s.cover.studentName}  ·  ${s.cover.className}`, X, 40, { width: PAGE_WIDTH });
    doc.lineWidth(0.75).moveTo(X, 54).lineTo(X + PAGE_WIDTH, 54).stroke(RULE_SOFT);
    return drawColumnHeader(64) + 2;
  }
  function ensureSpace(h) {
    if (rowY + h > BOTTOM) { doc.addPage(); rowY = drawContinuationHeader(); }
  }

  const indicatorColWidth = colDefs[0].width - 8;

  s.kgSubjects.forEach(subj => {
    // Subject banner + its own column-header repeat — measured together
    // (atomic: a subject's header never lands alone at the bottom of a
    // page with its first indicator row on the next).
    ensureSpace(18 + 2 + 16 + 2 + 18);
    doc.rect(X, rowY, PAGE_WIDTH, 18).fill(BRAND_WASH);
    doc.fillColor(BRAND).font(FONTS.serifSemibold).fontSize(10).text(subj.name, X + 6, rowY + 4, { width: PAGE_WIDTH - 12 });
    rowY += 18 + 2;
    rowY = drawColumnHeader(rowY) + 2;

    if (subj.indicators.length === 0) {
      doc.fillColor(INK_FAINT).font(FONTS.sansItalic).fontSize(8.5).text('No indicators defined for this subject.', X + 4, rowY + 4, { width: PAGE_WIDTH - 8 });
      rowY += 18;
    }

    subj.indicators.forEach(ind => {
      doc.font(FONTS.sansRegular).fontSize(8.5);
      const textH = doc.heightOfString(ind.text, { width: indicatorColWidth });
      const rowH = Math.max(18, textH + 8);
      ensureSpace(rowH);

      doc.rect(X, rowY, PAGE_WIDTH, rowH).fill(SURFACE);
      doc.fillColor(INK).font(FONTS.sansRegular).fontSize(8.5)
         .text(ind.text, colX[0] + 4, rowY + 4, { width: indicatorColWidth });

      let ci = 1;
      doc.fillColor(ind.bandLabel ? INK : INK_FAINT).font(FONTS.sansMedium).fontSize(8.5)
         .text(ind.bandLabel || '—', colX[ci] + 2, rowY + Math.max(4, rowH / 2 - 5), { width: colDefs[ci].width - 4, align: 'center' });
      ci++;
      if (showScore) {
        doc.fillColor(INK_SOFT).font(FONTS.monoRegular).fontSize(8.5)
           .text(ind.score != null ? `${ind.score}/${ind.maxScore}` : '—', colX[ci] + 2, rowY + Math.max(4, rowH / 2 - 5), { width: colDefs[ci].width - 4, align: 'center' });
        ci++;
      }
      if (showGrade) {
        doc.fillColor(ind.bandGrade ? INK : INK_FAINT).font(FONTS.serifBold).fontSize(9.5)
           .text(ind.bandGrade || '—', colX[ci] + 2, rowY + Math.max(4, rowH / 2 - 5.5), { width: colDefs[ci].width - 4, align: 'center' });
      }
      rowY += rowH;
    });

    if (s.display.showSubjectAvg) {
      ensureSpace(20);
      doc.rect(X, rowY, PAGE_WIDTH, 20).fill(BRAND_WASH);
      // Band-only: no percentage was ever typed for this subject — the
      // band itself (e.g. "Secure") is the whole story, not a number.
      const avgText = subj.bandOnly
        ? (subj.subjectBandLabel || '—')
        : (subj.subjectAvgPct != null ? `${subj.subjectAvgPct.toFixed(1)}%` : '—');
      const gradeText = (showGrade && subj.subjectGrade) ? `   —   Grade ${subj.subjectGrade}` : '';
      doc.fillColor(BRAND).font(FONTS.sansBold).fontSize(8.5).text('SUBJECT AVERAGE', X + 8, rowY + 6, { width: PAGE_WIDTH / 2 });
      doc.fillColor(ACCENT).font(FONTS.serifBold).fontSize(10).text(avgText + gradeText, X, rowY + 5, { width: PAGE_WIDTH - 8, align: 'right' });
      rowY += 20;
    }
    rowY += 8;
  });

  function drawBareContinuationHeader() {
    doc.fillColor(INK_FAINT).font(FONTS.sansRegular).fontSize(8)
       .text(`${s.cover.studentName}  ·  ${s.cover.className}`, X, 40, { width: PAGE_WIDTH });
    doc.lineWidth(0.75).moveTo(X, 54).lineTo(X + PAGE_WIDTH, 54).stroke(RULE_SOFT);
    return 64;
  }
  function ensureSpaceAfterResults(h) {
    if (rowY + h > BOTTOM) { doc.addPage(); rowY = drawBareContinuationHeader(); }
  }

  /* OVERALL AVERAGE + grading key — one atomic block, same convention
     as subject_paired's _measureOverallPerformancePdf/_drawOverallPerformancePdf,
     just a simpler box (no rank/GPA — not applicable here). */
  if (s.display.showOverallAvg) {
    // Band-only overall: the numeric grading-scale key is a lookup table
    // for percentages, meaningless once the overall figure is a band —
    // skip printing it rather than show a key that explains nothing on
    // this report.
    const showGradingKey = s.gradingKey.length && !s.overall.bandOnly;
    const BOX_H = 56;
    let keyH = 0;
    if (showGradingKey) {
      const strip = s.gradingKey.map(b => `${b.grade} ${b.range}`).join('     ');
      doc.font(FONTS.monoRegular).fontSize(9);
      keyH = 12 + doc.heightOfString(strip, { width: PAGE_WIDTH }) + 4;
    }
    ensureSpaceAfterResults(BOX_H + 14 + keyH);
    doc.roundedRect(X, rowY, PAGE_WIDTH, BOX_H, 4).fill(BRAND_WASH);
    doc.fillColor(ACCENT).font(FONTS.sansSemibold).fontSize(9).text('OVERALL AVERAGE', X + 18, rowY + 12);
    const headline = s.overall.bandOnly
      ? (s.overall.bandLabel || '—')
      : (s.overall.avgPct != null ? `${s.overall.avgPct.toFixed(1)}%` : '—');
    doc.fillColor(INK).font(FONTS.serifBold).fontSize(26)
       .text(headline + ((showGrade && s.overall.grade) ? `  ${s.overall.grade}` : ''), X + 18, rowY + 24);
    rowY += BOX_H + 14;
    if (showGradingKey) {
      doc.fillColor(INK_SOFT).font(FONTS.sansSemibold).fontSize(8).text('GRADING SCALE', X, rowY);
      rowY += 12;
      const strip = s.gradingKey.map(b => `${b.grade} ${b.range}`).join('     ');
      doc.fillColor(INK_FAINT).font(FONTS.monoRegular).fontSize(9).text(strip, X, rowY, { width: PAGE_WIDTH });
      rowY += doc.heightOfString(strip, { width: PAGE_WIDTH }) + 4;
    }
  }

  /* SIGN-OFFS — same shared component subject_paired uses. The show*
     toggles gate ONLY the comment banner + text (showRemark, passed
     through) — the name/signature row shows whenever there's a name to
     attribute it to, independent of whether a comment is shown. */
  if (s.comments.showClassTeacherRemark || s.cover.classTeacherName) {
    ensureSpaceAfterResults(_measureSignOffPdf(doc, PAGE_WIDTH, s.comments.classTeacherRemark, s.comments.showClassTeacherRemark));
    rowY = _drawSignOffPdf(doc, X, rowY, PAGE_WIDTH, {
      roleLabel: s.signatures.classTeacherLabel, personName: s.cover.classTeacherName,
      remarkText: s.comments.classTeacherRemark, signatureImg: null, stampImg: null,
      signDate: s.footer.signDate, showRemark: s.comments.showClassTeacherRemark,
    }) + 10;
  }
  if (s.comments.showPrincipalRemark || s.cover.principalName || images.principalSignature) {
    ensureSpaceAfterResults(_measureSignOffPdf(doc, PAGE_WIDTH, s.comments.principalRemark, s.comments.showPrincipalRemark));
    rowY = _drawSignOffPdf(doc, X, rowY, PAGE_WIDTH, {
      roleLabel: s.signatures.principalLabel, personName: s.cover.principalName,
      remarkText: s.comments.principalRemark, signatureImg: images.principalSignature || null,
      stampImg: images.schoolStamp || null, signDate: s.footer.signDate, showRemark: s.comments.showPrincipalRemark,
    }) + 10;
  }
  // Leadership comment slots (v5.315.0), after the two above.
  for (const r of (s.comments.reportRemarks || [])) {
    ensureSpaceAfterResults(_measureSignOffPdf(doc, PAGE_WIDTH, r.text, true));
    rowY = _drawSignOffPdf(doc, X, rowY, PAGE_WIDTH, {
      roleLabel: r.label, personName: r.personName, remarkText: r.text,
      signatureImg: null, stampImg: null, signDate: s.footer.signDate, showRemark: true,
    }) + 10;
  }

  const footerY = doc.page.height - 56;
  _drawFooterInPlace(doc, () => {
    doc.fillColor(INK_FAINT).font(FONTS.sansRegular).fontSize(7.5)
       .text(s.footer.footerNote, X, footerY, { width: PAGE_WIDTH, align: 'center' });
    if (s.footer.reportId) {
      doc.fillColor(INK_FAINT).font(FONTS.monoRegular).fontSize(6.5)
         .text(`Report ID: ${s.footer.reportId}  |  ${s.footer.genLine}`, X, footerY + 12, { width: PAGE_WIDTH, align: 'center' });
    }
  });
}

function _renderKindergartenHtml(s) {
  const watermarkHtml = s.watermarkText
    ? `<div style="position:fixed;top:45%;left:50%;transform:translate(-50%,-50%) rotate(-30deg);font-size:90px;font-weight:900;color:#cc0000;opacity:0.08;pointer-events:none;white-space:nowrap;z-index:999">${_esc(s.watermarkText)}</div>`
    : '';
  const logoWatermarkHtml = _logoWatermarkHtml(s.cover.logoUrl, s.cover.watermarkEnabled, s.cover.watermarkOpacity);
  const coverHtml = _renderCoverHtml(s);
  const showScore = s.display.showScore, showGrade = s.display.showGrade;

  const subjectsHtml = s.kgSubjects.map(subj => `
    <div style="margin-bottom:14px">
      <div style="background:#eef1f4;color:#1f2d3d;font-weight:700;font-size:13px;padding:8px 10px;border-radius:4px 4px 0 0">${_esc(subj.name)}</div>
      <table style="width:100%;border-collapse:collapse;font-size:11px">
        <thead><tr style="background:#1f2d3d;color:#fff">
          <th style="text-align:left;padding:6px 8px;font-size:9px">INDICATOR</th>
          <th style="text-align:center;padding:6px 8px;font-size:9px">PERFORMANCE BAND</th>
          ${showScore ? '<th style="text-align:center;padding:6px 8px;font-size:9px">SCORE</th>' : ''}
          ${showGrade ? '<th style="text-align:center;padding:6px 8px;font-size:9px">GRADE</th>' : ''}
        </tr></thead>
        <tbody>
          ${(subj.indicators.length ? subj.indicators : [null]).map(ind => ind ? `
            <tr style="background:#f4f3f0;border-bottom:1px solid #e8e6e1">
              <td style="padding:6px 8px">${_esc(ind.text)}</td>
              <td style="text-align:center;padding:6px 8px;${ind.bandLabel ? '' : 'color:#9195a0'}">${_esc(ind.bandLabel || '—')}</td>
              ${showScore ? `<td style="text-align:center;padding:6px 8px;font-family:monospace">${ind.score != null ? _esc(`${ind.score}/${ind.maxScore}`) : '—'}</td>` : ''}
              ${showGrade ? `<td style="text-align:center;padding:6px 8px;font-weight:700;${ind.bandGrade ? '' : 'color:#9195a0'}">${_esc(ind.bandGrade || '—')}</td>` : ''}
            </tr>` : `
            <tr><td colspan="4" style="padding:10px;text-align:center;color:#9195a0;font-style:italic">No indicators defined for this subject.</td></tr>`
          ).join('')}
        </tbody>
      </table>
      ${s.display.showSubjectAvg ? `
        <div style="background:#eef1f4;display:flex;justify-content:space-between;padding:7px 10px;font-size:11px">
          <span style="font-weight:700;color:#1f2d3d">SUBJECT AVERAGE</span>
          <span style="font-weight:700;color:#8a5a2b">${subj.bandOnly ? _esc(subj.subjectBandLabel || '—') : (subj.subjectAvgPct != null ? _esc(subj.subjectAvgPct.toFixed(1)) + '%' : '—')}${(showGrade && subj.subjectGrade) ? ` — Grade ${_esc(subj.subjectGrade)}` : ''}</span>
        </div>` : ''}
    </div>`).join('');

  // Band-only overall: the numeric grading-scale key is a lookup table
  // for percentages, meaningless once the overall figure is a band.
  const showOverallGradingKey = s.gradingKey.length && !s.overall.bandOnly;
  const overallHtml = s.display.showOverallAvg ? `
    <div style="background:#eef1f4;border-radius:6px;padding:16px 18px;margin-bottom:14px">
      <div style="color:#8a5a2b;font-weight:700;font-size:10px;letter-spacing:0.05em">OVERALL AVERAGE</div>
      <div style="font-size:26px;font-weight:700;color:#15171c;margin-top:4px">
        ${s.overall.bandOnly ? _esc(s.overall.bandLabel || '—') : (s.overall.avgPct != null ? _esc(s.overall.avgPct.toFixed(1)) + '%' : '—')}${(showGrade && s.overall.grade) ? `  ${_esc(s.overall.grade)}` : ''}
      </div>
      ${showOverallGradingKey ? `
        <div style="margin-top:10px;font-size:9px;color:#5b5f68;text-transform:uppercase;letter-spacing:0.05em">Grading Scale</div>
        <div style="font-family:monospace;font-size:10px;color:#9195a0;margin-top:3px">${s.gradingKey.map(b => `${_esc(b.grade)} ${_esc(b.range)}`).join('&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;')}</div>
      ` : ''}
    </div>` : '';

  // `show` (Show Class Teacher's Remark / Show Principal's Comment) gates
  // ONLY the banner + comment text — reported directly: turning the
  // comment off also hid the person's name, which is a separate School
  // Settings concept (who the principal is, their signature) and should
  // keep showing regardless. The block itself shows whenever there's a
  // name to attribute it to.
  // signatureUrl / stampUrl (v5.309.0): the principal's signature and the
  // school stamp, from School Settings — drawn only on the principal's
  // block, same as every other layout. Before this the KG HTML never
  // showed them (only the PDFKit fallback did).
  const remarkBlock = (roleLabel, personName, remarkText, signDate, show, signatureUrl = null, stampUrl = null) => (!show && !personName && !signatureUrl) ? '' : `
    <div style="position:relative;border:1px solid #d8d6d0;border-radius:5px;margin-bottom:12px;overflow:hidden;page-break-inside:avoid;break-inside:avoid">
      ${stampUrl ? `<img src="${_esc(stampUrl)}" alt="" style="position:absolute;bottom:8px;right:110px;height:54px;width:54px;object-fit:contain;opacity:0.85" />` : ''}
      ${show ? `
      <div style="background:#1f2d3d;color:#fff;font-weight:600;font-size:10px;text-align:center;padding:7px;text-transform:uppercase">${_esc(roleLabel)}'s General Comment</div>
      <div style="padding:12px 16px;font-size:11px;color:#5b5f68;white-space:pre-line">${_esc(remarkText)}</div>` : ''}
      <div style="display:flex;justify-content:space-between;padding:${show ? '0' : '10px'} 16px 12px;font-size:10px;color:#5b5f68">
        <span>${signatureUrl ? `<img src="${_esc(signatureUrl)}" alt="" style="height:32px;max-width:160px;object-fit:contain;display:block;margin-bottom:2px" />` : ''}${_esc(personName || '—')}<br/><span style="font-size:8.5px;color:#9195a0">${_esc(roleLabel)}</span></span>
        <span style="color:#9195a0">Date: ${_esc(signDate)}</span>
      </div>
    </div>`;
  const remarksHtml =
    remarkBlock(s.signatures.classTeacherLabel, s.cover.classTeacherName, s.comments.classTeacherRemark, s.footer.signDate, s.comments.showClassTeacherRemark) +
    remarkBlock(s.signatures.principalLabel, s.cover.principalName, s.comments.principalRemark, s.footer.signDate, s.comments.showPrincipalRemark,
      s.signatures.principalSignatureUrl || null, s.signatures.schoolStampUrl || null) +
    // Leadership comment slots (v5.315.0), after the two above.
    (s.comments.reportRemarks || []).map(r => remarkBlock(r.label, r.personName, r.text, s.footer.signDate, true)).join('');

  const footerHtml = `
    <div style="text-align:center;font-size:9px;color:#9195a0;margin-top:14px">
      <div>${_esc(s.footer.footerNote)}</div>
      ${s.footer.reportId ? `<div style="font-family:monospace;margin-top:2px">Report ID: ${_esc(s.footer.reportId)} | ${_esc(s.footer.genLine)}</div>` : ''}
    </div>`;

  return `<!DOCTYPE html><html><head><meta charset="utf-8" />
<style>
  *{-webkit-print-color-adjust:exact;print-color-adjust:exact;color-adjust:exact}
  body{font-family:'Helvetica Neue',Arial,sans-serif;color:#15171c;max-width:800px;margin:0 auto;padding:24px}
  @page{margin:1.5cm;size:A4}
  @media print{button{display:none!important}}
</style>
</head><body>
${watermarkHtml}
${logoWatermarkHtml}
${coverHtml}
${subjectsHtml}
${overallHtml}
${remarksHtml}
${footerHtml}
</body></html>`;
}

const LAYOUTS = {
  legacy_tabular: {
    label: 'Legacy Tabular',
    renderPdf:  _renderLegacyTabularPdf,
    renderHtml: _renderLegacyTabularHtml,
  },
  subject_paired: {
    label: 'Subject + Comment Together',
    renderPdf:  _renderSubjectPairedPdf,
    renderHtml: _renderSubjectPairedHtml,
  },
  marks_then_comments: {
    label: 'Subjects First, Comments After',
    renderPdf:  _renderMarksThenCommentsPdf,
    renderHtml: _renderMarksThenCommentsHtml,
  },
  kindergarten: {
    label: 'Kindergarten (Competency Bands)',
    renderPdf:  _renderKindergartenPdf,
    renderHtml: _renderKindergartenHtml,
  },
};

/**
 * Resolve a layout entry by key, falling back to legacy_tabular for any
 * unknown/missing key — the same "never fail to render, degrade to the
 * always-correct baseline" posture as resolveTemplate()'s own fallback.
 */
function getLayout(layoutKey) {
  return LAYOUTS[layoutKey] || LAYOUTS.legacy_tabular;
}

module.exports = { LAYOUTS, getLayout, _esc, _gradeColWidth };
