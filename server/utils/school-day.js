/* ============================================================
   The school day, and a stored date as YYYY-MM-DD.

   Two callers need the same answer and used to compute it twice:
   the end-of-term Wrapped cron (which decides a term has ended)
   and wrappedService (which decides which term a deck covers).
   If they disagree, a family is told about one term and shown
   another - so the rule lives here, once.

   Nairobi, not UTC: the cron tick runs on a UTC clock, but a
   school's day is Africa/Nairobi (UTC+3). Between 21:00 and
   midnight UTC the two disagree by a day.
   ============================================================ */

/** Today as YYYY-MM-DD in Africa/Nairobi. */
function nairobiToday(now = new Date()) {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Africa/Nairobi', year: 'numeric', month: '2-digit', day: '2-digit',
    }).formatToParts(now);
    const get = (type) => parts.find(p => p.type === type)?.value || '';
    return `${get('year')}-${get('month')}-${get('day')}`;
  } catch {
    return now.toISOString().slice(0, 10);
  }
}

/**
 * A stored date as YYYY-MM-DD. Terms are written as 'YYYY-MM-DD'
 * strings by the Academic Years editor, but the field is stored
 * unvalidated, so a Date object or an ISO datetime can appear.
 * Normalising first is what makes the comparisons below safe.
 */
function dayString(value) {
  if (!value) return '';
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value).slice(0, 10);
}

module.exports = { nairobiToday, dayString };
