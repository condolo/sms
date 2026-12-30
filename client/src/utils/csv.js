/* A spreadsheet runs a cell that starts with = + - or @ as a formula, so typed
   text gets a ' in front. Numbers stay numbers. */
export function csvCell(v) {
  if (typeof v === 'number') return String(v);
  const s = String(v ?? '');
  return `"${(/^[=+\-@\t\r]/.test(s) ? `'${s}` : s).replace(/"/g, '""')}"`;
}

export function downloadCsv(fileName, rows) {
  // The mark in front tells Excel the file is UTF-8, so names keep their accents.
  const url = URL.createObjectURL(new Blob([`\uFEFF${rows.map(r => r.map(csvCell).join(',')).join('\r\n')}`], { type: 'text/csv;charset=utf-8' }));
  Object.assign(document.createElement('a'), { href: url, download: fileName }).click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
