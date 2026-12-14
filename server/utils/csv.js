/* ============================================================
   Shared CSV parsing — extracted from routes/import-export.js so other
   importers (e.g. the lesson-plan CSV import) can reuse the same
   quoted-comma-aware parser as a plain utility, without pulling in the
   whole import-export router (and its real middleware/DB wiring) just to
   get a string-parsing function.
   ============================================================ */
'use strict';

function _parseCSVLine(line) {
  const fields = [];
  let field    = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') { field += '"'; i++; }
      else inQuotes = !inQuotes;
    } else if (ch === ',' && !inQuotes) {
      fields.push(field);
      field = '';
    } else {
      field += ch;
    }
  }
  fields.push(field);
  return fields;
}

/**
 * Parse CSV text → array of objects (first row = headers).
 * Returns { headers, rows, error? }
 */
function parseCSV(text) {
  const raw = (text || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const nonEmpty = raw.filter(l => l.trim());
  if (nonEmpty.length < 2) return { headers: [], rows: [], error: 'CSV must have a header row and at least one data row' };

  const headers = _parseCSVLine(nonEmpty[0]).map(h => h.trim());
  const rows    = [];

  for (let i = 1; i < nonEmpty.length; i++) {
    const values = _parseCSVLine(nonEmpty[i]);
    const row    = {};
    headers.forEach((h, idx) => {
      let v = (values[idx] !== undefined ? values[idx] : '').trim();
      // Undo csvCell's formula-safe apostrophe (audit 2026-12, finding 7
      // round-trip): cells exported as "'+254..." must re-import as
      // "+254...". Strip only when the NEXT character is a formula
      // trigger, so a name genuinely starting with an apostrophe
      // ('Tariq) survives untouched.
      if (v.startsWith("'") && _formulaLead(v.slice(1))) v = v.slice(1);
      row[h] = v;
    });
    rows.push(row);
  }
  return { headers, rows };
}

/* ── CSV writing ─────────────────────────────────────────────
   One cell, spreadsheet-safe: a cell starting with = + - @ (or
   tab/CR) is prefixed with ' so a name or topic can never run as a
   spreadsheet formula, quotes are doubled, and every cell is quoted
   (RFC 4180). Extracted from coverage-report.js's csvCell — the one
   guarded writer in the security audit 2026-12 (finding 7) — so all
   export writers share one semantics. */
function _formulaLead(s) {
  const first = s.replace(/^ +/, '').charAt(0); // spaces only: tab/CR/LF are triggers themselves
  return first === '=' || first === '+' || first === '-' || first === '@' ||
    first === '\t' || first === '\r' || first === '\n';
}

/* One cell, spreadsheet-safe: a cell whose first non-space character is
   = + - @ (or a control char) is prefixed with ' so a name or topic can
   never run as a spreadsheet formula, quotes are doubled, and every
   cell is quoted (RFC 4180). A plain (negative) number is data, not a
   formula - -5 exports as -5 so spreadsheets sum it, not as the text
   '-5 (the previous regex prefixed it; zod-4 reviewer #6). Text such
   as -abc still gets the guard. */
function csvCell(v) {
  let s = String(v ?? '');
  const isPlainNumber = typeof v === 'number'
    ? Number.isFinite(v)
    : /^-?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(s.trim());
  if (!isPlainNumber && _formulaLead(s)) s = "'" + s;
  return '"' + s.replace(/"/g, '""') + '"';
}

module.exports = { parseCSV, _parseCSVLine, csvCell };
