/* ============================================================
   Msingi — Wrapped term/year recaps (Phase 2)

   Story-style decks computed from data the school ALREADY holds —
   no new collections, no new surveillance fields (D3). Student and
   parent decks only in this slice; teacher/class recaps are a later
   phase.

   Counting rules are inherited, never re-invented:
     • attendance divides by MARKED statuses only
       (present/late/absent/authorised_absence — student-insights'
       attendanceRate). A register that was never taken is "not
       recorded", never "absent": unmarked days are reported
       separately and are never folded into the denominator.
     • marks come only from PUBLISHED report-card snapshots, never
       provisional assessment_marks (the same rule the portals hold).
     • merits are behaviour_incidents of type 'merit'; demerits are
       never rendered as a card.

   No-shame contract (QA D5 + plan §2):
     • low attendance gets "Every day is a fresh start" with a
       days-left footer and NEVER prints late/absent counts;
     • a student with too little data simply gets fewer cards —
       a card with nothing to say is skipped, never rendered empty;
     • the parent deck shows one deck per child and NEVER compares
       siblings; fees appear only as "cleared before due" counts,
       with no amounts and no balances, or not at all.
   ============================================================ */
'use strict';

const { tenantModel } = require('../utils/tenant-model');
const { resolveCurrentPeriod } = require('../routes/academic-config');
const { attendanceRate, COUNTING_STATUSES } = require('./student-insights');
const { dispatchNotification } = require('../utils/notify-dispatch');
const { nairobiToday, dayString } = require('../utils/school-day');

/* ── Rules ─────────────────────────────────────────────────── */
// Bronze 25 / Silver 50 / Gold 100 (plan §7) — period-cumulative.
const MERIT_MILESTONES = [
  { key: 'gold',   label: 'Gold',   min: 100 },
  { key: 'silver', label: 'Silver', min: 50 },
  { key: 'bronze', label: 'Bronze', min: 25 },
];
// A "best subject" card needs a real spread of marks to mean anything.
const MIN_SUBJECTS_FOR_BEST = 3;
// A cached deck older than this is recomputed on the next fetch.
const SNAPSHOT_STALE_MS = 24 * 60 * 60 * 1000;
const COUNTING = new Set(COUNTING_STATUSES);
const DAY_MS = 24 * 60 * 60 * 1000;

const AUDIENCES = new Set(['student', 'parent']);

/* ── Helpers ───────────────────────────────────────────────── */

function _nowIso() { return new Date().toISOString(); }

function _uid(prefix) { return `${prefix}_${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}`; }

function _round1(n) { return Math.round(n * 10) / 10; }

function _surnameInitial(lastName) {
  const s = String(lastName || '').trim();
  return s ? `${s[0].toUpperCase()}.` : '';
}

function _daysLeft(fromStr, toStr) {
  if (!toStr) return null;
  const end = new Date(`${dayString(toStr)}T00:00:00.000Z`);
  /* The school's day, not the server's: between 21:00 and midnight UTC
     the footer would otherwise be a day out. */
  const today = new Date(`${nairobiToday()}T00:00:00.000Z`);
  const left = Math.ceil((end.getTime() - today.getTime()) / DAY_MS);
  return left > 0 ? left : null;
}

/* Which term a deck covers when the caller named none.

   Inside a term: that term. Between terms: the term that just ENDED -
   across EVERY academic year, because a school that has already
   transitioned to next year still has the just-ended term in the previous
   one. That is the same term the end-of-term cron announces
   (utils/wrapped-cron.js findEndedTerm), so opening Wrapped lands on the
   term the family was told about instead of one that has not started and
   has no marks. Before the year's first term: the earliest upcoming term.

   Dates are normalised first (utils/school-day.js): terms are stored
   unvalidated, so a Date object or an ISO datetime can appear, and a raw
   comparison against a 'YYYY-MM-DD' string would silently be false. */
function _pickDefaultTerm(terms, today) {
  if (!Array.isArray(terms) || !terms.length) return null;
  const rows = terms.map(t => ({ term: t, start: dayString(t?.startDate), end: dayString(t?.endDate) }));
  const containing = rows
    .filter(r => r.start && r.end && r.start <= today && r.end >= today)
    .sort((a, b) => b.start.localeCompare(a.start))[0];
  if (containing) return containing.term;
  const ended = rows
    .filter(r => r.end && r.end < today)
    .sort((a, b) => b.end.localeCompare(a.end))[0];
  if (ended) return ended.term;
  const upcoming = rows
    .filter(r => r.start && r.start > today)
    .sort((a, b) => a.start.localeCompare(b.start))[0];
  return upcoming ? upcoming.term : (terms[terms.length - 1] || null);
}

/* The same choice across every academic year, for the no-explicit-year
   case. Returns the year too, because the ended term may belong to the
   previous academic year. */
function _pickDefaultPeriod(years, today) {
  const all = [];
  for (const y of Array.isArray(years) ? years : []) {
    if (!y) continue;
    for (const t of (Array.isArray(y.terms) ? y.terms : [])) {
      all.push({ year: y, term: t, start: dayString(t?.startDate), end: dayString(t?.endDate) });
    }
  }
  if (!all.length) return { year: null, term: null };
  const containing = all
    .filter(r => r.start && r.end && r.start <= today && r.end >= today)
    .sort((a, b) => b.start.localeCompare(a.start))[0];
  if (containing) return { year: containing.year, term: containing.term };
  const ended = all
    .filter(r => r.end && r.end < today)
    .sort((a, b) => b.end.localeCompare(a.end))[0];
  if (ended) return { year: ended.year, term: ended.term };
  const upcoming = all
    .filter(r => r.start && r.start > today)
    .sort((a, b) => a.start.localeCompare(b.start))[0];
  if (upcoming) return { year: upcoming.year, term: upcoming.term };
  const last = all[all.length - 1];
  return { year: last.year, term: last.term };
}

/* Live-resolve the academic year + term a deck covers. Explicit ids win;
   otherwise the default is the term the family was told about
   (_pickDefaultPeriod above). resolveCurrentPeriod is only the last-resort
   year fallback when no year carries any term. */
async function _resolvePeriod(ctx, { periodType = 'term', academicYearId = null, termId = null } = {}) {
  const years = await tenantModel('academic_years', ctx).find({}).select('id name startDate endDate terms isCurrent').lean();
  const today = nairobiToday();
  let year = null;
  let term = null;

  if (academicYearId) {
    year = years.find(y => y.id === academicYearId) || null;
    /* An explicit year that does not exist is a client error — never
       silently substitute the current year. */
    if (!year) {
      return {
        error: 'Academic year not found.', periodType: periodType || 'term',
        academicYearId: null, termId: null, label: 'This term',
        yearName: '', termName: '', startDate: null, endDate: null,
      };
    }
  } else if (periodType === 'term' && !termId) {
    /* Nothing named: cover the term the family was told about. This is
       deliberately NOT resolveCurrentPeriod, which prefers the next term
       during a between-terms gap - the term with no marks. */
    const picked = _pickDefaultPeriod(years, today);
    year = picked.year;
    term = picked.term;
  }

  if (!year) {
    const current = resolveCurrentPeriod(years);
    year = current.year || null;
  }
  if (!year) {
    return { periodType, academicYearId: null, termId: null, label: 'This period', startDate: null, endDate: null };
  }
  const terms = Array.isArray(year.terms) ? year.terms : [];
  if (termId) term = terms.find(t => t.id === termId) || null;
  /* An explicit term that is not in this year is a client error, not a
     reason to compute the whole year under a term label. */
  if (termId && !term) {
    return {
      error: 'Term not found for this academic year.',
      periodType: 'term', academicYearId: year.id || null, termId: null,
      label: 'This term', yearName: year.name || '', termName: '',
      startDate: null, endDate: null,
    };
  }
  /* Only fall back to the year's last term when nothing resolved one.
     This used to be an `else if` chained to the error branch above, so a
     term that HAD resolved (the current term, or an explicit termId) was
     silently replaced by the last term of the year - a Term 2 deck was
     built from Term 3's (empty) data. */
  if (!term && periodType === 'term') {
    term = _pickDefaultTerm(terms, today);
  }

  const start = periodType === 'term' ? (term?.startDate || year.startDate) : year.startDate;
  const end   = periodType === 'term' ? (term?.endDate || year.endDate) : year.endDate;
  const yearName = year.name || '';
  const termName = term?.name || '';
  const label = periodType === 'term'
    ? [yearName, termName].filter(Boolean).join(' · ') || 'This term'
    : yearName || 'This year';
  return {
    periodType,
    academicYearId: year.id || null,
    termId: periodType === 'term' ? (term?.id || null) : null,
    label,
    yearName,
    termName,
    startDate: start ? dayString(start) : null,
    endDate:   end ? dayString(end) : null,
  };
}

/* ── Attendance ──────────────────────────────────────────────
   Marked-ratio only; unmarked (no record at all) reported
   separately. Skip entirely when nothing was recorded. */
async function _attendanceCard({ ctx, studentId, period, classId }) {
  if (!period.startDate || !period.endDate) return null;
  const range = { $gte: period.startDate, $lte: period.endDate };

  const records = await tenantModel('attendance', ctx)
    .find({ studentId, date: range })
    .select('date status classId')
    .lean();

  const marked = records.filter(r => COUNTING.has(r.status));
  if (!marked.length) return null;    // nothing recorded → no card, never a 0%

  const rate = attendanceRate({ records: marked.map(r => ({ status: r.status })) });
  if (!rate.denominator || rate.rate == null) return null;

  /* Unmarked = dates the student's class filed a register but this
     student has no record. Reported separately, never as absence. */
  let unmarked = null;
  const cls = classId || records.find(r => r.classId)?.classId || null;
  if (cls) {
    try {
      const classDates = await tenantModel('attendance', ctx).distinct('date', { classId: cls, date: range });
      const mine = new Set(marked.map(r => r.date));
      unmarked = Math.max(0, (classDates || []).filter(d => !mine.has(d)).length);
    } catch { unmarked = null; }
  }

  const pct = rate.rate;
  const base = {
    key: 'attendance',
    type: 'attendance',
    value: `${pct}%`,
    visual: 'attendance',
    meta: { present: rate.present, marked: rate.denominator, unmarked, rate: pct },
  };

  if (pct >= 95) {
    return {
      ...base,
      tone: 'celebrate',
      title: 'You showed up',
      subtitle: `Present for ${rate.present} of ${rate.denominator} recorded days${unmarked ? ` · ${unmarked} not recorded yet` : ''}`,
    };
  }
  if (pct >= 80) {
    return {
      ...base,
      tone: 'steady',
      title: 'Almost every day counted',
      subtitle: `Present for ${rate.present} of ${rate.denominator} recorded days${unmarked ? ` · ${unmarked} not recorded yet` : ''}`,
    };
  }
  const daysLeft = _daysLeft(period.startDate, period.endDate);
  return {
    ...base,
    tone: 'support',
    title: 'Every day is a fresh start',
    // No late/absent counts here, by contract — present share + a forward
    // look is the whole card.
    subtitle: `${rate.present} of ${rate.denominator} recorded days present`,
    footer: daysLeft ? `${daysLeft} days left in the term` : null,
  };
}

/* ── Published snapshots for the period ────────────────────── */
async function _periodSnapshots({ ctx, studentId, period }) {
  const filter = { studentId, status: 'published', superseded: { $ne: true } };
  if (period.academicYearId) filter.academicYearId = period.academicYearId;
  if (period.periodType === 'term' && period.termId) filter.termId = period.termId;
  let snaps = await tenantModel('report_card_snapshots', ctx)
    .find(filter)
    .select('id academicYear academicYearId termName termNumber termId publishedAt averageScore subjects comments')
    .lean();
  // Older snapshots may carry no termId — fall back to the publish-date
  // window so a school's first-ever wrapped deck still finds its reports.
  if (!snaps.length && period.startDate) {
    snaps = await tenantModel('report_card_snapshots', ctx)
      .find({ studentId, status: 'published', superseded: { $ne: true }, publishedAt: { $gte: `${period.startDate}T00:00:00.000Z`, $lte: `${period.endDate || '9999-12-31'}T23:59:59.999Z` } })
      .select('id academicYear academicYearId termName termNumber termId publishedAt averageScore subjects comments')
      .lean();
  }
  // A term can publish more than one cycle (Mid-Term + End-Term). For
  // comparison purposes that is still ONE term: keep the latest snapshot
  // per term identity, so most-improved never compares a term to itself.
  const sorted = snaps.sort((a, b) => String(b.publishedAt || '').localeCompare(String(a.publishedAt || '')));
  const seen = new Set();
  const distinct = [];
  for (const s of sorted) {
    const key = s.termId || `${s.academicYearId || ''}|${s.termNumber || ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    distinct.push(s);
  }
  return distinct;
}

async function _subjectNames(ctx, ids) {
  if (!ids.length) return {};
  const docs = await tenantModel('subjects', ctx).find({ id: { $in: ids } }).select('id name code').lean();
  return Object.fromEntries(docs.map(s => [s.id, s.name || s.code || s.id]));
}

function _subjectScores(snap) {
  if (!snap?.subjects) return [];
  const out = [];
  for (const [sid, sub] of Object.entries(snap.subjects)) {
    const score = sub?.finalScore ?? sub?.score;
    if (typeof score === 'number' && Number.isFinite(score)) out.push({ sid, score });
  }
  return out;
}

async function _bestSubjectCard({ ctx, snapshots, period }) {
  if (!snapshots.length) return null;
  const latest = snapshots[0];
  const scores = _subjectScores(latest);
  if (scores.length < MIN_SUBJECTS_FOR_BEST) return null;   // too thin to call a "best"
  const best = scores.reduce((a, b) => (b.score > a.score ? b : a));
  const names = await _subjectNames(ctx, [best.sid]);
  return {
    key: 'best_subject',
    type: 'subject',
    tone: 'celebrate',
    title: 'Best subject',
    value: names[best.sid] || '—',
    subtitle: `Scored ${_round1(best.score)}% · strongest of ${scores.length} subjects`,
    visual: 'trophy',
    meta: { subjectId: best.sid, score: _round1(best.score), subjectCount: scores.length },
  };
}

async function _mostImprovedCard({ ctx, snapshots, studentId, period }) {
  if (!snapshots.length) return null;
  const latest = snapshots[0];
  let prior = snapshots[1] || null;
  /* A term deck only holds the current term, so fetch the previous one
     explicitly — same student, published before this term began. */
  if (!prior && period?.periodType === 'term' && period.startDate) {
    const earlier = await tenantModel('report_card_snapshots', ctx)
      .find({
        studentId, status: 'published', superseded: { $ne: true },
        publishedAt: { $lt: `${period.startDate}T00:00:00.000Z` },
      })
      .sort({ publishedAt: -1 }).limit(5)
      .select('id termId termNumber averageScore publishedAt')
      .lean();
    /* Exclude the current term itself: a Mid-Term + End-Term pair in one
       term must never be compared against each other. */
    const latestKey = latest.termId || `${latest.academicYearId || ''}|${latest.termNumber ?? ''}`;
    const seenTerms = new Set();
    prior = earlier.find(s => {
      if (typeof s.averageScore !== 'number') return false;
      const key = s.termId || `${s.academicYearId || ''}|${s.termNumber ?? ''}`;
      if (key === latestKey || seenTerms.has(key)) return false;
      seenTerms.add(key);
      return true;
    }) || null;
  }
  if (!prior) return null;                  // needs a prior term, no exceptions
  const now = typeof latest.averageScore === 'number' ? latest.averageScore : null;
  const before = typeof prior.averageScore === 'number' ? prior.averageScore : null;
  if (now == null || before == null) return null;
  const delta = _round1(now - before);
  if (delta <= 0) return null;              // "most improved" must be an improvement
  return {
    key: 'most_improved',
    type: 'improvement',
    tone: 'celebrate',
    title: 'Most improved',
    value: `+${delta}`,
    subtitle: `Term average up from ${_round1(before)} to ${_round1(now)}`,
    visual: 'trend',
    meta: { delta, previous: _round1(before), current: _round1(now) },
  };
}

async function _meritsCard({ ctx, studentId, period }) {
  if (!period.startDate) return null;
  const merits = await tenantModel('behaviour_incidents', ctx)
    .find({ studentId, type: 'merit', date: { $gte: period.startDate, $lte: period.endDate || '9999-12-31' } })
    .select('points date')
    .lean();
  const points = merits.reduce((s, m) => s + (typeof m.points === 'number' ? m.points : 0), 0);
  if (points <= 0) return null;
  const milestone = MERIT_MILESTONES.find(m => points >= m.min) || null;
  return {
    key: 'merits',
    type: 'merits',
    tone: 'celebrate',
    title: milestone ? `${milestone.label} merit milestone` : 'Merits earned',
    value: milestone ? milestone.label : String(points),
    subtitle: `${points} merit point${points === 1 ? '' : 's'} this ${period.periodType === 'term' ? 'term' : 'year'}`,
    visual: 'medal',
    meta: { points, milestone: milestone?.key || null },
  };
}

function _coverCard({ period, childFirstName, childSurnameInitial, periodType }) {
  const who = [childFirstName, childSurnameInitial].filter(Boolean).join(' ');
  return {
    key: 'cover',
    type: 'cover',
    tone: 'celebrate',
    title: periodType === 'year' ? 'Year Wrapped' : 'Term Wrapped',
    value: period.label,
    subtitle: who ? `${who}'s ${period.periodType === 'term' ? 'term' : 'year'} in review` : `Your ${period.periodType === 'term' ? 'term' : 'year'} in review`,
    visual: 'cover',
    shareable: false,
  };
}

function _closingCard({ periodType }) {
  return {
    key: 'closing',
    type: 'closing',
    tone: 'support',
    title: periodType === 'year' ? 'Here\u2019s to what\u2019s next' : 'On to the next term',
    // Every card in a deck carries the same shape (key/type/title/value/
    // subtitle/shareable) so one client renderer serves them all; the
    // closing beat has no number to headline, hence the empty string.
    value: '',
    subtitle: 'Some of the best pages are still unwritten.',
    visual: 'closing',
    shareable: false,
  };
}

/* ── The human moment — a class-teacher/form-tutor remark ────
   The PUBLISHED snapshot's own `comments.classTeacherRemark`,
   frozen onto report_card_snapshots at publish time (the same
   document the marks come from). The draft-comments collection is
   deliberately NEVER read here: it holds unapproved text, and the
   wrapped contract is published data only. ONE card, placed right
   after the merits beat. */
function _teacherNoteCard(snapshots) {
  const remark = String(snapshots?.[0]?.comments?.classTeacherRemark || '').trim();
  if (!remark) return null;    // no remark published → no card, never an empty one
  return {
    key: 'teacher_note',
    type: 'moment',
    tone: 'support',
    title: 'A note from your teacher',
    value: '',
    subtitle: remark,
    visual: 'note',
    // Free text may name other pupils — it stays in-app only, never a public link.
    shareable: false,
    meta: { source: 'report_card_snapshot_comments_classTeacherRemark' },
  };
}

/* ── Hero selection ─────────────────────────────────────────
   ONE highlight card per deck — the beat the recap opens on.
   Precedence, first present wins, over cards that are actually
   shareable (a match that is not shareable:true is skipped, never
   promoted):

     1. merits WITH a milestone (Bronze/Silver/Gold). Without a
        milestone on the card, merits qualify only at 25+ points
        (the Bronze threshold) — a bare merit count alone never
        outranks a real story;
     2. most_improved;
     3. attendance at 95%+;
     4. best_subject;
     5. merits (any);
     6. attendance (any).

   Cover, closing, fees, messages and the teacher_note moment are
   NEVER the hero. Pure function of the card list: the deck (or a
   cached snapshot) hands its own cards in, out comes the hero's
   key — or null when nothing qualifies. */
const HERO_MIN_MERIT_POINTS = MERIT_MILESTONES[MERIT_MILESTONES.length - 1].min;   // Bronze = 25

function pickHero(cards) {
  const list = Array.isArray(cards) ? cards.filter(Boolean) : [];
  const shareable = key => list.filter(c => c && c.key === key && c.shareable === true);
  const first = key => shareable(key)[0] || null;

  const merits = shareable('merits')[0] || null;
  if (merits) {
    const milestone = merits.meta?.milestone;
    const known = MERIT_MILESTONES.some(m => m.key === milestone);
    const points = typeof merits.meta?.points === 'number' ? merits.meta.points : 0;
    if (known || points >= HERO_MIN_MERIT_POINTS) return merits.key;
  }
  if (first('most_improved')) return 'most_improved';
  if (shareable('attendance').some(c => typeof c.meta?.rate === 'number' && c.meta.rate >= 95)) return 'attendance';
  if (first('best_subject')) return 'best_subject';
  if (merits) return 'merits';
  if (first('attendance')) return 'attendance';
  return null;
}

/* Serve heroKey even from a snapshot cached before this field
   existed — pickHero is pure, so the stored cards are enough. */
function _withHeroKey(snapshot) {
  if (!snapshot || snapshot.heroKey !== undefined) return snapshot;
  if (Array.isArray(snapshot.children)) {
    return {
      ...snapshot,
      heroKey: null,
      children: snapshot.children.map(c => ({ ...c, heroKey: pickHero(c.cards) })),
    };
  }
  return { ...snapshot, heroKey: pickHero(snapshot.cards) };
}

/* ══════════════════════════════════════════════════════════════
   computeStudent — the term mini-deck (6 cards) / year deck
   (up to 10). Cards with insufficient data are skipped; the deck
   is never padded with empty cards.
   ══════════════════════════════════════════════════════════════ */
async function computeStudent({ ctx, studentId, period }) {
  const student = await tenantModel('students', ctx)
    .findOne({ id: studentId })
    .select('firstName lastName className classId')
    .lean();
  const childFirstName = student?.firstName || '';
  const childSurnameInitial = _surnameInitial(student?.lastName);

  const cards = [];
  cards.push(_coverCard({ period, childFirstName, childSurnameInitial, periodType: period.periodType }));

  const attendance = await _attendanceCard({ ctx, studentId, period, classId: student?.classId });
  if (attendance) cards.push({ ...attendance, studentId, childFirstName, childSurnameInitial, shareable: true });

  const snapshots = await _periodSnapshots({ ctx, studentId, period });
  const best = await _bestSubjectCard({ ctx, snapshots, period });
  if (best) cards.push({ ...best, studentId, childFirstName, childSurnameInitial, shareable: true });

  const improved = await _mostImprovedCard({ ctx, snapshots, studentId, period });
  if (improved) cards.push({ ...improved, studentId, childFirstName, childSurnameInitial, shareable: true });

  const merits = await _meritsCard({ ctx, studentId, period });
  if (merits) cards.push({ ...merits, studentId, childFirstName, childSurnameInitial, shareable: true });

  // The human moment — one class-teacher remark, straight after merits.
  const note = _teacherNoteCard(snapshots);
  if (note) cards.push({ ...note, studentId, childFirstName, childSurnameInitial });

  if (period.periodType === 'year') {
    // Year-only extras — each skips itself when the data isn't there.
    if (snapshots.length) {
      cards.push({
        key: 'reports_count',
        type: 'milestone',
        tone: 'celebrate',
        title: 'Report cards published',
        value: String(snapshots.length),
        subtitle: `Across ${snapshots.length === 1 ? 'one term' : `${snapshots.length} terms`} this year`,
        visual: 'report',
        studentId, childFirstName, childSurnameInitial,
        shareable: true,
      });
    }
    const withAvg = snapshots.filter(s => typeof s.averageScore === 'number');
    if (withAvg.length >= 2) {
      const trend = withAvg.slice(0, 4).reverse().map(s => ({
        term: s.termName || (s.termNumber ? `Term ${s.termNumber}` : ''),
        average: _round1(s.averageScore),
      }));
      cards.push({
        key: 'term_trend',
        type: 'trend',
        tone: 'steady',
        title: 'Your term averages',
        // headline = the latest term's average; every card in a deck
        // carries a `value` so clients render one shape (mobile deck).
        value: String(trend[trend.length - 1].average),
        subtitle: trend.map(t => `${t.term || '—'}: ${t.average}`).join('  ·  '),
        visual: 'chart',
        studentId, childFirstName, childSurnameInitial,
        shareable: true,
        meta: { trend },
      });
    }
    const subjectsTaken = new Set();
    snapshots.forEach(s => Object.keys(s.subjects || {}).forEach(sid => subjectsTaken.add(sid)));
    if (subjectsTaken.size >= MIN_SUBJECTS_FOR_BEST) {
      cards.push({
        key: 'subjects_taken',
        type: 'milestone',
        tone: 'celebrate',
        title: 'Subjects taken',
        value: String(subjectsTaken.size),
        subtitle: 'Each one a different world',
        visual: 'books',
        studentId, childFirstName, childSurnameInitial,
        shareable: true,
      });
    }
  }

  cards.push(_closingCard({ periodType: period.periodType }));
  return { cards, snapshotsUsed: snapshots.length, heroKey: pickHero(cards) };
}

/* ── Parent: positive-only fees ──────────────────────────────
   Counts invoices cleared on or before their due date. No amounts,
   no balances, no overdue counts — anything not positive is simply
   omitted. */
async function _feesClearedCard({ ctx, childIds, period }) {
  if (!childIds.length) return null;
  const filter = { studentId: { $in: childIds }, status: 'paid' };
  if (period.academicYearId) filter.academicYearId = period.academicYearId;
  if (period.periodType === 'term' && period.termId) filter.termId = period.termId;
  const invoices = await tenantModel('invoices', ctx)
    .find(filter)
    .select('id dueDate status')
    .lean();
  if (!invoices.length) return null;
  const payments = await tenantModel('payments', ctx)
    .find({ invoiceId: { $in: invoices.map(i => i.id) }, reversesPaymentId: null, reversalKind: { $ne: 'mistake' } })
    .select('invoiceId paidAt amount')
    .lean();
  const lastPaidAt = new Map();
  for (const p of payments) {
    const at = String(p.paidAt || '');
    if (!lastPaidAt.has(p.invoiceId) || at > lastPaidAt.get(p.invoiceId)) lastPaidAt.set(p.invoiceId, at);
  }
  let cleared = 0;
  for (const inv of invoices) {
    if (!inv.dueDate) continue;
    const paidAt = lastPaidAt.get(inv.id);
    if (paidAt && String(paidAt).slice(0, 10) <= String(inv.dueDate).slice(0, 10)) cleared += 1;
  }
  if (cleared <= 0) return null;    // nothing positive to say → no card at all
  return {
    key: 'fees_cleared',
    type: 'finance_positive',
    tone: 'celebrate',
    title: 'Fees cleared on time',
    value: String(cleared),
    subtitle: `${cleared} invoice${cleared === 1 ? '' : 's'} settled on or before the due date`,
    visual: 'check',
    group: 'family',
    shareable: false,     // never leaves the tenant, by contract
    meta: { cleared },
  };
}

/* ── Parent: school messages (cheap count) ─────────────────── */
async function _messagesCard({ ctx, userId, period }) {
  if (!period.startDate) return null;
  try {
    const count = await tenantModel('messages', ctx).countDocuments({
      recipients: userId,
      senderRole: { $in: ['teacher', 'admin', 'system', 'superadmin'] },
      createdAt: { $gte: `${period.startDate}T00:00:00.000Z`, $lte: `${period.endDate || '9999-12-31'}T23:59:59.999Z` },
    });
    if (!count) return null;
    return {
      key: 'messages_school',
      type: 'communication',
      tone: 'steady',
      title: 'Messages from school',
      value: String(count),
      subtitle: `${count} update${count === 1 ? '' : 's'} this ${period.periodType === 'term' ? 'term' : 'year'}`,
      visual: 'inbox',
      group: 'family',
      shareable: false,
      meta: { count },
    };
  } catch {
    return null;    // "if cheap" — a failure here is a missing card, not a 500
  }
}

/* ══════════════════════════════════════════════════════════════
   computeParent — ONE deck per linked child, never a sibling
   comparison. Family-level cards (positive fees, school messages)
   sit in their own group.
   ══════════════════════════════════════════════════════════════ */
async function computeParent({ ctx, guardianUserId, period }) {
  const guardian = await tenantModel('users', ctx)
    .findOne({ id: guardianUserId })
    .select('studentIds guardianOf name')
    .lean();
  const childIds = [...new Set([
    ...(Array.isArray(guardian?.studentIds) ? guardian.studentIds : []),
    ...(Array.isArray(guardian?.guardianOf)  ? guardian.guardianOf  : []),
  ])].filter(Boolean);

  const children = [];
  const cards = [];
  for (const childId of childIds) {
    const deck = await computeStudent({ ctx, studentId: childId, period });
    // The cover beat is deliberately nameless, so take the child's label from
    // the first card that carries one — a family deck must be able to name
    // each child it lists, or the UI has nothing to put on the child switch.
    const childFirstName = deck.cards.find(c => c.childFirstName)?.childFirstName || '';
    const childSurnameInitial = deck.cards.find(c => c.childSurnameInitial)?.childSurnameInitial || '';
    children.push({
      studentId: childId,
      childFirstName,
      childSurnameInitial,
      cards: deck.cards,
      // The child's own deck computed its hero — carry it through so
      // each child's entry names the beat that child's recap opens on.
      heroKey: deck.heroKey ?? null,
    });
    for (const card of deck.cards) {
      cards.push({ ...card, key: `${card.key}_${childId}`, group: childId });
    }
  }

  const fees = await _feesClearedCard({ ctx, childIds, period });
  if (fees) cards.push(fees);
  const messages = await _messagesCard({ ctx, userId: guardianUserId, period });
  if (messages) cards.push(messages);

  // Deck-level heroKey stays null on purpose: a family deck's highlight
  // lives per child (children[].heroKey), and the family-level cards
  // (fees, messages) are never heroes. One hero per child's own deck.
  return { children, cards, heroKey: null };
}

/* ══════════════════════════════════════════════════════════════
   getOrBuild — cached snapshot per {school, period type, year,
   term, audience, subject}. The unique index wrap_lookup makes
   concurrent first-fetches collide safely; the loser simply reads
   the winner's row.
   ══════════════════════════════════════════════════════════════ */
async function getOrBuild({ ctx, audience, subjectId, period }) {
  if (!AUDIENCES.has(audience)) throw new Error('wrappedService: unsupported audience');
  const filter = {
    schoolId: ctx.schoolId,
    periodType: period.periodType,
    academicYearId: period.academicYearId ?? null,
    termId: period.periodType === 'term' ? (period.termId ?? null) : null,
    audience,
    subjectId,
  };

  const existing = await tenantModel('wrapped_snapshots', ctx).findOne(filter).lean();
  /* Any existing snapshot is fresh — including 'partial' (a deck with
     nothing to show). Recomputing a partial deck on every fetch made
     wrapped_ready fire repeatedly for the same period. */
  const fresh = existing
    && existing.generatedAt
    && (Date.now() - new Date(existing.generatedAt).getTime()) < SNAPSHOT_STALE_MS;
  if (fresh) {
    return { snapshot: _withHeroKey(existing), built: false };
  }

  const data = audience === 'student'
    ? await computeStudent({ ctx, studentId: subjectId, period })
    : await computeParent({ ctx, guardianUserId: subjectId, period });

  const doc = {
    id: _uid('wrap'),
    schoolId: ctx.schoolId,
    periodType: filter.periodType,
    academicYearId: filter.academicYearId,
    termId: filter.termId,
    audience,
    subjectId,
    periodLabel: period.label,
    cards: data.cards,
    children: data.children || null,
    // The highlight card this deck opens on (a card key, or null when
    // nothing qualifies). Parent decks carry it per child instead — see
    // computeParent.
    heroKey: data.heroKey ?? null,
    data: { cards: data.cards, children: data.children || null },
    generatedAt: _nowIso(),
    notifiedAt: null,
    version: 1,
    // A deck is 'ready' whenever it has anything to show; an empty one is
    // 'partial' so the UI can render its graceful empty state.
    status: data.cards.length ? 'ready' : 'partial',
  };

  let saved;
  try {
    saved = await tenantModel('wrapped_snapshots', ctx).findOneAndUpdate(
      filter,
      { $set: { ...doc, id: existing?.id || doc.id } },
      { upsert: true, new: true },
    ).lean();
  } catch (err) {
    // Concurrent first-fetch race lost on the unique lookup index: serve the winner.
    if (err && err.code === 11000) {
      const winner = await tenantModel('wrapped_snapshots', ctx).findOne(filter).lean();
      if (winner) return { snapshot: _withHeroKey(winner), built: false };
    }
    throw err;
  }

  const built = !fresh;
  return { snapshot: _withHeroKey(saved), built };
}

/* ── wrapped_ready — once per snapshot ───────────────────────
   Only fired when a snapshot was actually (re)built, never on a
   cache hit, so a parent opening the tab daily gets one notice per
   period, not one per visit. */
async function notifyWrappedReady({ ctx, audience, subjectId, period, snapshot }) {
  /* One notice per snapshot: a private/empty deck is never announced,
     and a snapshot already notified is never announced again. */
  if (!snapshot || snapshot.status !== 'ready' || snapshot.notifiedAt) return { sent: 0 };
  try {
    const label = period?.label || 'this term';
    let recipients = [];
    if (audience === 'student') {
      const user = await tenantModel('users', ctx).findOne({ studentId: subjectId }).select('id name').lean();
      if (user) recipients = [{ userId: user.id, name: user.name }];
    } else if (audience === 'parent') {
      const user = await tenantModel('users', ctx).findOne({ id: subjectId }).select('id name').lean();
      if (user) recipients = [{ userId: user.id, name: user.name }];
    }
    if (!recipients.length) return { sent: 0 };
    /* Atomic claim: only the caller that flips notifiedAt null -> ts
       may dispatch. Concurrent first-fetches and stale rebuilds
       (which reset notifiedAt to null) can never double-notify. */
    const claimed = await tenantModel('wrapped_snapshots', ctx)
      .findOneAndUpdate({ id: snapshot.id, schoolId: ctx.schoolId, notifiedAt: null }, { $set: { notifiedAt: _nowIso() } }, { new: true })
      .lean().catch(() => null);
    if (!claimed) return { sent: 0 };
    await dispatchNotification({
      ctx,
      schoolId: ctx.schoolId,
      eventKey: 'wrapped_ready',
      recipients,
      inAppSubject: audience === 'student' ? `Your ${label} Wrapped is ready` : `Your family\u2019s ${label} Wrapped is ready`,
      inAppBody: audience === 'student'
        ? `See how your ${label.toLowerCase()} went — attendance, subjects, merits and more. Open Msingi to view your recap.`
        : `See how your children\u2019s ${label.toLowerCase()} went — one card at a time. Open Msingi to view the recap.`,
      meta: { audience, subjectId, snapshotId: snapshot?.id || null },
    });
    return { sent: recipients.length };
  } catch (err) {
    // Dispatch failed after the atomic claim — release it so the next
    // fetch retries instead of losing the notice for the whole period.
    if (snapshot?.id) {
      await tenantModel('wrapped_snapshots', ctx)
        .updateOne({ id: snapshot.id, schoolId: ctx.schoolId }, { $set: { notifiedAt: null } })
        .catch(() => {});
    }
    console.error('[wrappedService] wrapped_ready dispatch failed:', err.message);
    return { sent: 0 };
  }
}

module.exports = {
  computeStudent,
  computeParent,
  getOrBuild,
  notifyWrappedReady,
  pickHero,
  _resolvePeriod,
  _pickDefaultTerm,
  _pickDefaultPeriod,
  MERIT_MILESTONES,
  MIN_SUBJECTS_FOR_BEST,
  SNAPSHOT_STALE_MS,
};
