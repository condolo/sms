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
function _parseCSVRows(text, delimiter = ',') {
  const s = String(text || '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const rows = [];
  let row = [], field = '', inQuotes = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inQuotes) {
      if (ch === '"') { if (s[i + 1] === '"') { field += '"'; i++; } else inQuotes = false; }
      else field += ch;
    } else if (ch === '"' && field === '') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(field); field = '';
    } else if (ch === '\n') {
      row.push(field); field = ''; rows.push(row); row = [];
    } else field += ch;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows.filter(r => r.some(f => String(f).trim() !== ''));
}

/* Quote-aware whole-text parse (PR59 review F5): csvCell emits RFC 4180
   quoted multi-line cells, so rows must split on newlines OUTSIDE quotes
   only - the old line-first split truncated multi-line cells and
   misaligned every following row on re-import. */
function parseCSV(text) {
  const parsed = _parseCSVRows(text);
  if (parsed.length < 2) return { headers: [], rows: [], error: 'CSV must have a header row and at least one data row' };

  const headers = parsed[0].map(h => String(h).trim());
  const rows    = [];

  for (let i = 1; i < parsed.length; i++) {
    const values = parsed[i];
    const row    = {};
    headers.forEach((h, idx) => {
      let v = (values[idx] !== undefined ? values[idx] : '').trim();
      // Undo csvCell's formula-safe apostrophe (audit 2026-12, finding 7 round-trip).
      if (v.startsWith("'") && (_formulaLead(v.slice(1)) || (v.charAt(1) === "'" && _formulaLead(v.slice(2))))) v = v.slice(1);
      row[h] = v;
    });
    rows.push(row);
  }
  return { headers, rows };
}

function _formulaLead(s) {
  const first = s.replace(/^[ \v\f\u00a0]+/, '').charAt(0); // space/VT/FF/NBSP only: tab/CR/LF are triggers themselves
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
  const guardNeeded = _formulaLead(s) || (s.charAt(0) === "'" && _formulaLead(s.slice(1)));
  if (!isPlainNumber && guardNeeded) s = "'" + s;
  return '"' + s.replace(/"/g, '""') + '"';
}

module.exports = { parseCSV, _parseCSVLine, _parseCSVRows, csvCell };
