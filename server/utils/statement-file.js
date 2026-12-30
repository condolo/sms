'use strict';
/* ============================================================
   Msingi — reading a bank or M-Pesa statement saved as CSV (v5.333.0)

   Takes the text of a file and says what each line is: a day, words, a
   reference, an amount (plus is money in, minus is money out) and the balance.
   Saves nothing. What it cannot read it lists, and never guesses at: a day that
   could be 5 January or 1 May is asked about, an amount it does not understand
   is a problem, and the running balance is used to check that no line is missing.
   ============================================================ */
const crypto = require('crypto');
const { _parseCSVRows } = require('./csv');
const { round } = require('./invoice-math');
const { isPaidAt } = require('./payment-rules');

const MAX_LINES = 2000, MAX_BYTES = 3_000_000;
const COLUMNS = ['date', 'text', 'reference', 'in', 'out', 'amount', 'balance', 'number', 'category', 'status'];
const TEMPLATE = ['Date', 'Details', 'Reference', 'Money in', 'Money out', 'Balance', 'Admission or invoice number', 'Category'];

/* How banks and M-Pesa name their columns. The person sees the choice and can change it. */
const NAMES = {
  date: ['date', 'transaction date', 'trans date', 'txn date', 'completion time', 'posting date', 'value date', 'date time', 'initiation time'],
  text: ['details', 'description', 'transaction details', 'narration', 'narrative', 'particulars', 'transaction description', 'remarks', 'other party info'],
  reference: ['reference', 'receipt no', 'receipt number', 'receipt', 'transaction id', 'transaction reference', 'ref', 'ref no', 'reference no', 'reference number', 'transaction ref', 'cheque no', 'cheque number'],
  in: ['money in', 'paid in', 'credit', 'credits', 'credit amount', 'deposit', 'deposits', 'cr'],
  out: ['money out', 'withdrawn', 'withdrawal', 'withdrawals', 'paid out', 'debit', 'debits', 'debit amount', 'dr'],
  amount: ['amount', 'transaction amount'],
  balance: ['balance', 'running balance', 'account balance', 'book balance', 'closing balance'],
  number: ['admission or invoice number', 'admission number', 'invoice number'],
  category: ['category'],
  status: ['transaction status', 'status'],
};
const plain = s => String(s ?? '').toLowerCase().replace(/\([^)]*\)/g, ' ').replace(/[^a-z0-9]+/g, ' ').trim();

function readRows(csv) {
  const text = String(csv || '');
  if (text.startsWith('PK')) return { problem: 'This is an Excel file. Open it and save it as CSV, then upload that' };
  if (text.startsWith('%PDF')) return { problem: 'This is a PDF. Download the statement as CSV, or copy the lines into the template' };
  if (Buffer.byteLength(text) > MAX_BYTES) return { problem: 'This file is too large. Upload one month at a time' };
  const best = [',', ';', '\t'].map(d => _parseCSVRows(text, d)).sort((a, b) => width(b) - width(a))[0];
  if (width(best) < 2) return { problem: 'No columns were found. Save the statement as CSV, or use the template' };
  // csvCell puts a ' in front of text a spreadsheet would run. Take it off again.
  return { rows: best.map(r => r.map(c => String(c).trim().replace(/^'(?=[=+\-@])/, ''))) };
}
const width = rows => { const n = rows.slice(0, 40).map(r => r.filter(c => String(c).trim() !== '').length); return n.length ? Math.max(...n) : 0; };

/** The row with the column names, and which column is which. Banks put the school's name and more above it. */
function guessColumns(rows) {
  let best = { headerRow: 0, columns: {}, found: 0 };
  rows.slice(0, 40).forEach((row, headerRow) => {
    const names = row.map(plain), columns = {};
    for (const key of COLUMNS) for (const name of NAMES[key]) {
      const at = names.findIndex((n, i) => n === name && !Object.values(columns).includes(i));
      if (at >= 0) { columns[key] = at; break; }
    }
    const found = Object.keys(columns).length;
    if (found > best.found) best = { headerRow, columns, found };
  });
  if (best.found >= 2) return { headerRow: best.headerRow, columns: best.columns };
  // Names this does not know: the row just above the first one with a date. No such row: the bank left the names out.
  const dated = rows.slice(0, 40).findIndex(r => r.some(readDate));
  return { headerRow: dated > 0 && rows[dated - 1].filter(Boolean).length >= 2 ? dated - 1 : -1, columns: {} };
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
/** { y, m, d } or { a, b, y } when only the order of day and month is in doubt. */
function readDate(value) {
  const v = String(value || '').trim();
  let m = v.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?!\d)/);
  if (m) return { y: +m[1], m: +m[2], d: +m[3] };
  m = v.match(/^(\d{1,2})[-/. ]([A-Za-z]{3})[A-Za-z]*[-/., ]+(\d{4}|\d{2})(?!\d)/);
  if (m && MONTHS.includes(m[2].toLowerCase())) return { y: year(m[3]), m: MONTHS.indexOf(m[2].toLowerCase()) + 1, d: +m[1] };
  m = v.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4}|\d{2})(?!\d)/);
  return m ? { a: +m[1], b: +m[2], y: year(m[3]) } : null;
}
const year = s => (s.length === 2 ? 2000 + Number(s) : Number(s));
const two = n => String(n).padStart(2, '0');
function dayOf(p, order) {
  if (!p) return null;
  const [m, d] = p.a === undefined ? [p.m, p.d] : order === 'mdy' ? [p.a, p.b] : [p.b, p.a];
  const day = `${p.y}-${two(m)}-${two(d)}`, at = new Date(`${day}T00:00:00Z`);
  return !isNaN(at) && at.toISOString().slice(0, 10) === day ? day : null;
}
/** 'dmy' or 'mdy' when the dates themselves settle it, 'any' when there is no doubt to settle, null when a person must say. */
function dateOrder(parts) {
  const doubt = parts.filter(p => p && p.a !== undefined);
  if (!doubt.length || doubt.every(p => p.a === p.b)) return 'any';
  const dmy = doubt.some(p => p.a > 12), mdy = doubt.some(p => p.b > 12);
  return dmy && !mdy ? 'dmy' : mdy && !dmy ? 'mdy' : null;
}

/** A number, null for an empty cell, or NaN for something that is not an amount. */
function readAmount(value) {
  let v = String(value ?? '').replace(/[\s\u00a0]/g, '').replace(/^(KES|KSHS?|UGX|TZS|USD|SSP|RWF)\.?/i, '');
  if (v === '' || v === '-' || v === '--') return null;
  let sign = 1;
  if (/^\(.*\)$/.test(v)) { sign = -1; v = v.slice(1, -1); }
  const tail = v.match(/(CR|DR|-)$/i);
  if (tail) { if (tail[1].toUpperCase() !== 'CR') sign = -1; v = v.slice(0, -tail[1].length); }
  if (/^[+-]/.test(v)) { if (v[0] === '-') sign *= -1; v = v.slice(1); }
  if (!/^(\d{1,3}(,\d{3})+|\d+)(\.\d+)?$/.test(v)) return NaN;
  const n = Number(v.replace(/,/g, ''));
  return round(n) === n && n <= 1e12 ? sign * n || 0 : NaN;
}

const reference = v => String(v || '').trim().toUpperCase().slice(0, 100);
/** The same line in two files has the same mark. `n` tells apart lines that are truly alike in one file. */
const markOf = (l, n) => crypto.createHash('sha256').update([l.date, l.amount, l.reference || plain(l.text), n].join('|')).digest('hex').slice(0, 32);

/**
 * Every line of the file, read with the chosen columns.
 * Returns { lines, unread: [{ row, why, cells }], early, noAmount, failed, order, gaps, dateFrom, dateTo } or { problem }.
 */
function readStatement(csv, { headerRow, columns, order: chosen, openingDate }) {
  const { rows, problem } = readRows(csv);
  if (problem) return { problem };
  const has = k => Number.isInteger(columns[k]);
  if (!has('date')) return { problem: 'Choose the column with the date' };
  if (!has('amount') && !has('in') && !has('out')) return { problem: 'Choose the columns with money in and money out' };
  const body = rows.slice(headerRow + 1).map((cells, i) => ({ row: headerRow + i + 2, cells, get: k => (has(k) ? cells[columns[k]] ?? '' : '') }));
  if (body.length > MAX_LINES + 50) return { problem: `This file has more than ${MAX_LINES.toLocaleString('en-US')} lines. Upload one month at a time` };

  const parts = body.map(r => readDate(r.get('date')));
  const settled = dateOrder(parts), order = settled === 'any' ? 'dmy' : settled || chosen || null;
  const out = { lines: [], unread: [], early: 0, noAmount: 0, failed: 0, order: settled === 'any' ? 'any' : order, orderAsked: settled === null, gaps: [] };
  if (!order) return { ...out, askOrder: true, sample: body.find((r, i) => parts[i]?.a !== undefined && parts[i].a !== parts[i].b)?.get('date') };

  const checked = [], seen = new Map();
  body.forEach((r, i) => {
    const bad = why => out.unread.push({ row: r.row, why, cells: r.cells.filter(Boolean).slice(0, 6).map(c => c.slice(0, 60)) });
    const [paidIn, paidOut, one, balance] = ['in', 'out', 'amount', 'balance'].map(k => readAmount(r.get(k)));
    const empty = [paidIn, paidOut, one].every(n => n === null || n === 0);
    if (!String(r.get('date')).trim() && empty) return; // a heading or a blank row
    if (/^EXAMPLE\b/i.test(r.get('text'))) return; // the rows that show how the template is filled in
    if (/fail|cancel|declin|expired/i.test(r.get('status'))) { out.failed++; return; }
    if ([paidIn, paidOut, one].some(Number.isNaN)) return bad('The amount could not be read');
    if (empty) { out.noAmount++; if (balance !== null && !Number.isNaN(balance)) checked.push({ row: r.row, amount: 0, balance }); return; }
    if (paidIn && paidOut) return bad('It has both money in and money out');
    const date = dayOf(parts[i], order);
    if (!date) return bad('The date could not be read');
    if (!isPaidAt(date)) return bad('The date is in the future');
    // Some banks write money out with a minus, others without.
    const amount = round(has('amount') && one ? one : paidIn ? paidIn : -Math.abs(paidOut));
    if (Number.isNaN(balance)) return bad('The balance could not be read');
    checked.push({ row: r.row, amount, balance });
    if (openingDate && date < openingDate) { out.early++; return; }
    const line = { row: r.row, date, text: String(r.get('text')).replace(/\s+/g, ' ').trim().slice(0, 300), reference: reference(r.get('reference')), amount, balance, typedNumber: reference(r.get('number')), typedCategory: String(r.get('category')).trim().slice(0, 150) };
    const key = markOf(line, 0), n = seen.get(key) || 0;
    seen.set(key, n + 1);
    out.lines.push({ ...line, mark: markOf(line, n) });
  });
  if (out.lines.length > MAX_LINES) return { problem: `This file has more than ${MAX_LINES.toLocaleString('en-US')} lines. Upload one month at a time` };
  out.gaps = balanceGaps(checked);
  const days = out.lines.map(l => l.date).sort();
  return { ...out, dateFrom: days[0] || null, dateTo: days.at(-1) || null };
}

/** File rows where the running balance does not follow from the line before. Statements run oldest or newest first. */
function balanceGaps(list) {
  if (list.length < 2 || list.some(l => l.balance === null)) return [];
  const down = [], up = [];
  for (let i = 1; i < list.length; i++) {
    const a = list[i - 1], b = list[i];
    if (round(a.balance + b.amount) !== round(b.balance)) down.push(b.row);
    if (round(b.balance + a.amount) !== round(a.balance)) up.push(b.row);
  }
  return (down.length <= up.length ? down : up).slice(0, 20);
}

const namesOf = (row, width) => Array.from({ length: width }, (_, i) => row?.[i] || `Column ${i + 1}`);
/** The row of this file that has the same column names as an earlier one, or -1. */
const findHeader = (rows, names) => rows.slice(0, 40).findIndex(r => r.length <= names.length && namesOf(r, names.length).every((n, i) => plain(n) === plain(names[i])));

module.exports = { namesOf, findHeader, readRows, guessColumns, readStatement, readAmount, readDate, COLUMNS, TEMPLATE, MAX_LINES };
