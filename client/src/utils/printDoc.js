/* Prints a small document in its own window. Everything typed by a person goes
   through esc() first, so a name can never run as code in the print window. */
export const esc = v => String(v ?? '').replace(/[&<>"']/g, ch => `&#${ch.charCodeAt(0)};`);

/** Typed text with its line breaks kept. */
export const escLines = v => esc(v).replace(/\r?\n/g, '<br>');

export function printDoc(html, { width = 700, height = 860 } = {}) {
  const win = window.open('', '_blank', `width=${width},height=${height}`);
  if (!win) return false;
  win.document.write(html);
  win.document.close();
  setTimeout(() => win.print(), 400);
  return true;
}
