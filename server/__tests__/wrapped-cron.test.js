/* ============================================================
   Tests — wrapped end-of-term cron (utils/wrapped-cron.js).

   The contract under test:
     • a term is ENDED the day AFTER its endDate (endDate is the
       last teaching day), judged in Africa/Nairobi — not the
       server's UTC day — and only the LATEST ended term per
       school is ever targeted, so a server that was down over
       the break catches up on that one term, never an ancient
       sweep;
     • a deck is built ONLY for a student with at least one
       published, non-superseded report snapshot for that term
       (late publishers must not announce an empty recap), and a
       guardian is built only when a linked child passes the same
       gate — one family deck however many children;
     • wrapped_ready is once-per-term-EVER on this path: the
       pre-existence check runs before getOrBuild, so a rebuild
       of an existing snapshot (stale or not) never re-notifies;
     • one school failing never blocks another.

   Decision-path only: every read/send is injected, so no Mongo,
   no scheduler, deterministic `now`.
   ============================================================ */
'use strict';

jest.mock('node-cron', () => ({ schedule: jest.fn(), validate: jest.fn(() => true) }));
const cron = require('node-cron');

const {
  findEndedTerm,
  buildPeriodForTerm,
  nairobiToday,
  runWrappedEndOfTerm,
  startWrappedCron,
} = require('../utils/wrapped-cron');

/* ── Fixtures ──────────────────────────────────────────────── */
const TERMS_26 = [
  { id: 't1', name: 'Term 1', startDate: '2026-01-05', endDate: '2026-04-10' },
  { id: 't2', name: 'Term 2', startDate: '2026-05-04', endDate: '2026-08-07' },
  { id: 't3', name: 'Term 3', startDate: '2026-09-01', endDate: '2026-11-27' },
];
const YEARS_26 = [{ id: 'y26', name: '2026', startDate: '2026-01-05', endDate: '2026-11-27', isCurrent: true, terms: TERMS_26 }];
const YEARS_TWO = [
  { id: 'y25', name: '2025', startDate: '2025-01-06', endDate: '2025-11-28', isCurrent: false,
    terms: [{ id: 't25_3', name: 'Term 3', startDate: '2025-09-01', endDate: '2025-11-28' }] },
  ...YEARS_26,
];

/* Nairobi is UTC+3, so the UTC day and the school day disagree
   between 21:00 and midnight UTC. */
const AFTER_TERM_3    = new Date('2026-11-28T09:00:00.000Z'); // 12:00 Nairobi, 2026-11-28
const AFTER_THE_BREAK = new Date('2026-12-20T10:00:00.000Z'); // weeks later — catch-up
const ON_TERM_3_END   = new Date('2026-11-27T19:00:00.000Z'); // 22:00 Nairobi — still the term's last day
const JAN_1_LATE_UTC  = new Date('2026-01-01T21:30:00.000Z'); // 00:30 Nairobi, 2026-01-02 — next Nairobi day
const JAN_1_EARLY_UTC = new Date('2026-01-01T19:00:00.000Z'); // 22:00 Nairobi, 2026-01-01 — still that day

/* A school whose only term ends `endDate` — used for the
   endDate-boundary cases (with three terms, the earlier ended
   term would be the legitimate catch-up target instead). */
const singleTermSchool = (yearName, endDate, startDate = '2026-09-01') => [{
  id: 'sch_1', name: 'Trinitas', students: ['stu_1', 'stu_2', 'stu_3'],
  years: [{
    id: 'y26', name: yearName, startDate, endDate, isCurrent: true,
    terms: [{ id: 't3', name: 'Term 3', startDate, endDate }],
  }],
}];

/* ── In-memory world ───────────────────────────────────────── */
function makeWorld({
  published = ['stu_1', 'stu_2'],
  schools = [
    { id: 'sch_1', name: 'Trinitas', students: ['stu_1', 'stu_2', 'stu_3'], years: YEARS_26 },
    { id: 'sch_ot', name: 'Off Term', students: ['stu_ot'], years: [
      { id: 'y27', name: '2027', startDate: '2027-01-04', endDate: '2027-04-16', isCurrent: false,
        terms: [{ id: 't27', name: 'Term 1', startDate: '2027-01-04', endDate: '2027-04-16' }] },
    ] },
  ],
  guardians = [
    { id: 'par_fam', name: 'Mrs Family', studentIds: ['stu_1', 'stu_2'], guardianOf: [] },
    { id: 'par_new', name: 'Mr New',     studentIds: [],              guardianOf: ['stu_1'] },
    { id: 'par_mid', name: 'Mrs Mid',     studentIds: ['stu_3'],       guardianOf: [] },
  ],
  preexisting = [],        // snapshot rows that exist BEFORE this run (built on-open earlier)
  staleRebuild = false,    // getOrBuild reports built=true even for an existing row
  yearsThrow = null,
} = {}) {
  const snapshots = new Map();     // `${audience}:${subjectId}` → snapshot row (the cache)
  const built = [];                // decks this run actually (re)built
  const notified = [];             // wrapped_ready dispatches
  const notifyCalls = [];          // every notifyWrappedReady invocation, sent or not
  const getOrBuildCalls = [];
  const snapshotChecks = [];       // the reports-ready gate
  const snapshotExistsCalls = [];  // the once-per-term-ever pre-existence check

  for (const key of preexisting) snapshots.set(key, { id: `snap_${key}`, status: 'ready', notifiedAt: 'old' });

  const getOrBuild = async ({ audience, subjectId }) => {
    getOrBuildCalls.push({ audience, subjectId });
    const key = `${audience}:${subjectId}`;
    if (snapshots.has(key)) {
      /* A row exists. Fresh rows are cache hits; under staleRebuild
         the row is old enough that getOrBuild rebuilds it (and the
         real service would reset notifiedAt) — the cron must still
         not re-notify. */
      if (staleRebuild) {
        built.push({ audience, subjectId });
        return { snapshot: snapshots.get(key), built: true };
      }
      return { snapshot: snapshots.get(key), built: false };
    }
    const snapshot = { id: `snap_${key}`, status: 'ready', notifiedAt: null };
    snapshots.set(key, snapshot);
    built.push({ audience, subjectId });
    return { snapshot, built: true };
  };
  const notifyWrappedReady = async ({ audience, subjectId, snapshot }) => {
    notifyCalls.push({ audience, subjectId });
    // mirrors wrappedService: one notice per snapshot, never twice
    if (snapshot.status !== 'ready' || snapshot.notifiedAt) return { sent: 0 };
    snapshot.notifiedAt = 'claimed';
    notified.push({ audience, subjectId });
    return { sent: 1 };
  };
  const hasPublishedSnapshot = async (schoolId, studentId, periodRef) => {
    snapshotChecks.push({ schoolId, studentId, periodRef });
    return published.includes(studentId);
  };
  const snapshotExists = async (schoolId, audience, subjectId, periodRef) => {
    snapshotExistsCalls.push({ schoolId, audience, subjectId, periodRef });
    return snapshots.has(`${audience}:${subjectId}`);
  };
  const deps = {
    schools: async () => schools.map(({ id, name }) => ({ id, name })),
    yearsForSchool: async (schoolId) => {
      if (schoolId === yearsThrow) throw new Error('boom');
      const school = schools.find(s => s.id === schoolId);
      return school ? school.years : [];
    },
    studentsForSchool: async (schoolId) => {
      const school = schools.find(s => s.id === schoolId);
      return (school ? school.students : []).map(id => ({ id }));
    },
    guardiansForSchool: async (schoolId) => (schoolId === 'sch_1' ? guardians : []),
    hasPublishedSnapshot,
    snapshotExists,
    getOrBuild,
    notifyWrappedReady,
  };
  return { deps, built, notified, notifyCalls, getOrBuildCalls, snapshotChecks, snapshotExistsCalls, snapshots };
}

const who = (rows) => rows.map(r => `${r.audience}:${r.subjectId}`);

describe('findEndedTerm — "has this term ended?" (pure)', () => {
  it('returns null before any term has ended', () => {
    expect(findEndedTerm(YEARS_26, '2026-02-01')).toBeNull();
  });

  it('treats the endDate itself as still in term — ended the day AFTER', () => {
    expect(findEndedTerm(YEARS_26, '2026-04-10')).toBeNull();
    expect(findEndedTerm(YEARS_26, '2026-04-11')?.termId).toBe('t1');
  });

  it('picks the latest ended term within one year', () => {
    expect(findEndedTerm(YEARS_26, '2026-09-01')?.termId).toBe('t2');
  });

  it('picks the latest ended term across academic years', () => {
    expect(findEndedTerm(YEARS_TWO, '2026-09-01')?.termId).toBe('t2');
  });

  it('has no window limit — a term ended months ago is still found', () => {
    expect(findEndedTerm(YEARS_26, '2027-03-01')?.termId).toBe('t3');
  });

  it('returns null with no years, no terms, or a term with no endDate', () => {
    expect(findEndedTerm([], '2026-09-01')).toBeNull();
    expect(findEndedTerm(undefined, '2026-09-01')).toBeNull();
    expect(findEndedTerm([{ id: 'y26', name: '2026', terms: [] }], '2026-09-01')).toBeNull();
    expect(findEndedTerm([{ id: 'y26', name: '2026', terms: [{ id: 't', name: 'Term X' }] }], '2026-09-01')).toBeNull();
  });

  it('builds the same label wrappedService._resolvePeriod builds', () => {
    expect(findEndedTerm(YEARS_26, '2026-04-11')?.label).toBe('2026 · Term 1');
  });
});

describe('buildPeriodForTerm — the period object getOrBuild expects', () => {
  it('carries the term/year identity and dates, periodType "term"', () => {
    const ended = findEndedTerm(YEARS_26, '2026-11-28');
    expect(buildPeriodForTerm(ended)).toEqual({
      periodType: 'term',
      academicYearId: 'y26',
      termId: 't3',
      label: '2026 · Term 3',
      yearName: '2026',
      termName: 'Term 3',
      startDate: '2026-09-01',
      endDate: '2026-11-27',
    });
  });

  it('returns null for no ended term', () => {
    expect(buildPeriodForTerm(null)).toBeNull();
  });
});

describe('nairobiToday — the school day, not the server clock', () => {
  it('reads the Africa/Nairobi date across the UTC midnight boundary', () => {
    expect(nairobiToday(new Date('2026-11-27T19:00:00.000Z'))).toBe('2026-11-27');
    expect(nairobiToday(new Date('2026-11-27T21:30:00.000Z'))).toBe('2026-11-28');
    expect(nairobiToday(new Date('2026-01-01T23:00:00.000Z'))).toBe('2026-01-02');
  });
});

describe('runWrappedEndOfTerm — end-of-term detection', () => {
  it('does nothing on the term end date itself (the last teaching day)', async () => {
    const world = makeWorld({ schools: singleTermSchool('2026', '2026-11-27') });
    const summary = await runWrappedEndOfTerm({ now: ON_TERM_3_END, deps: world.deps });
    expect(summary).toEqual([]);
    expect(world.snapshotChecks).toEqual([]);
    expect(world.getOrBuildCalls).toEqual([]);
  });

  it('fires the day after the end date', async () => {
    const world = makeWorld({ schools: singleTermSchool('2026', '2026-11-27') });
    const summary = await runWrappedEndOfTerm({ now: AFTER_TERM_3, deps: world.deps });
    expect(summary).toEqual([{
      schoolId: 'sch_1', termLabel: '2026 · Term 3',
      studentsBuilt: 2, parentsBuilt: 2, studentsNotified: 2, parentsNotified: 2,
      studentsSkippedNoReport: 1,
    }]);
  });

  it('uses the Nairobi day across a UTC year boundary (21:30 UTC = next day there)', async () => {
    const late = makeWorld({ schools: singleTermSchool('2025', '2026-01-01', '2025-09-01') });
    await runWrappedEndOfTerm({ now: JAN_1_LATE_UTC, deps: late.deps });
    // Nairobi is already 2026-01-02, so the term ending 2026-01-01 has ended —
    // a UTC-day reading would still say 2026-01-01 and miss it.
    expect(who(late.notified).sort()).toEqual([
      'parent:par_fam', 'parent:par_new', 'student:stu_1', 'student:stu_2',
    ]);
    expect(late.built[0] && late.snapshotChecks[0].periodRef).toEqual({ academicYearId: 'y26', termId: 't3' });
  });

  it('does not fire before the Nairobi day rolls over (19:00 UTC is still that day)', async () => {
    const early = makeWorld({ schools: singleTermSchool('2025', '2026-01-01', '2025-09-01') });
    const summary = await runWrappedEndOfTerm({ now: JAN_1_EARLY_UTC, deps: early.deps });
    expect(summary).toEqual([]);
    expect(early.notified).toEqual([]);
  });
});

describe('runWrappedEndOfTerm — reports-ready gate', () => {
  it('builds and notifies only students and guardians with a published report', async () => {
    const world = makeWorld();
    const summary = await runWrappedEndOfTerm({ now: AFTER_TERM_3, deps: world.deps });

    expect(summary).toEqual([{
      schoolId: 'sch_1', termLabel: '2026 · Term 3',
      studentsBuilt: 2, parentsBuilt: 2, studentsNotified: 2, parentsNotified: 2,
      studentsSkippedNoReport: 1,
    }]);
    expect(who(world.built).sort()).toEqual([
      'parent:par_fam', 'parent:par_new', 'student:stu_1', 'student:stu_2',
    ]);
    expect(who(world.notified).sort()).toEqual(who(world.built).sort());
    // The gate looked at every student, against the ENDED term's ids.
    expect(world.snapshotChecks.map(c => `${c.schoolId}:${c.studentId}`).sort())
      .toEqual(['sch_1:stu_1', 'sch_1:stu_2', 'sch_1:stu_3']);
    expect(world.snapshotChecks[0].periodRef).toEqual({ academicYearId: 'y26', termId: 't3' });
  });

  it('skips students whose reports are not published for the ended term', async () => {
    const world = makeWorld({ published: ['stu_2'] });
    const summary = await runWrappedEndOfTerm({ now: AFTER_TERM_3, deps: world.deps });

    expect(who(world.built).sort()).toEqual(['parent:par_fam', 'student:stu_2']);
    expect(who(world.notified).sort()).toEqual(['parent:par_fam', 'student:stu_2']);
    // par_new (only links stu_1) and par_mid (only stu_3) never get a deck.
    expect(summary).toEqual([{
      schoolId: 'sch_1', termLabel: '2026 · Term 3',
      studentsBuilt: 1, parentsBuilt: 1, studentsNotified: 1, parentsNotified: 1,
      studentsSkippedNoReport: 2,
    }]);
  });

  it('builds nothing at all when no report for the term is published', async () => {
    const world = makeWorld({ published: [] });
    const summary = await runWrappedEndOfTerm({ now: AFTER_TERM_3, deps: world.deps });

    expect(world.built).toEqual([]);
    expect(world.notified).toEqual([]);
    expect(summary).toEqual([{
      schoolId: 'sch_1', termLabel: '2026 · Term 3',
      studentsBuilt: 0, parentsBuilt: 0, studentsNotified: 0, parentsNotified: 0,
      studentsSkippedNoReport: 3,
    }]);
  });

  it('still builds a family deck when one of two linked children is published', async () => {
    const world = makeWorld({ published: ['stu_1'] });
    await runWrappedEndOfTerm({ now: AFTER_TERM_3, deps: world.deps });
    expect(who(world.built).sort()).toEqual(['parent:par_fam', 'parent:par_new', 'student:stu_1']);
  });

  it('gives ONE parent deck to a parent with two children', async () => {
    const world = makeWorld();
    await runWrappedEndOfTerm({ now: AFTER_TERM_3, deps: world.deps });
    expect(world.getOrBuildCalls.filter(c => c.audience === 'parent' && c.subjectId === 'par_fam')).toHaveLength(1);
  });
});

describe('runWrappedEndOfTerm — once-per-term-ever notification', () => {
  it('checks for an existing snapshot row before building, for every subject', async () => {
    const world = makeWorld();
    await runWrappedEndOfTerm({ now: AFTER_TERM_3, deps: world.deps });
    expect(who(world.snapshotExistsCalls).sort()).toEqual([
      'parent:par_fam', 'parent:par_new', 'student:stu_1', 'student:stu_2',
    ]);
    expect(world.snapshotExistsCalls[0].periodRef).toEqual({ academicYearId: 'y26', termId: 't3' });
  });

  it('notifies only on first-ever creation for the term', async () => {
    const world = makeWorld({ preexisting: ['student:stu_1', 'parent:par_fam'] });
    const summary = await runWrappedEndOfTerm({ now: AFTER_TERM_3, deps: world.deps });

    // stu_1/par_fam rows already existed (built on-open earlier) — never re-notified.
    expect(who(world.notified).sort()).toEqual(['parent:par_new', 'student:stu_2']);
    // notifyWrappedReady was never even called for the pre-existing subjects.
    expect(who(world.notifyCalls).sort()).toEqual(['parent:par_new', 'student:stu_2']);
    expect(summary).toEqual([{
      schoolId: 'sch_1', termLabel: '2026 · Term 3',
      studentsBuilt: 1, parentsBuilt: 1, studentsNotified: 1, parentsNotified: 1,
      studentsSkippedNoReport: 1,
    }]);
  });

  it('never re-notifies when a later run rebuilds a stale snapshot', async () => {
    const world = makeWorld({ staleRebuild: true });
    await runWrappedEndOfTerm({ now: AFTER_TERM_3, deps: world.deps });
    const afterFirst = world.notified.length;

    const summary = await runWrappedEndOfTerm({ now: AFTER_TERM_3, deps: world.deps });

    expect(afterFirst).toBe(4);
    expect(world.notified).toHaveLength(afterFirst);       // the daily tick re-notified nobody
    expect(world.built).toHaveLength(8);                   // 4 created, then 4 stale rebuilds
    expect(summary).toEqual([{
      schoolId: 'sch_1', termLabel: '2026 · Term 3',
      studentsBuilt: 2, parentsBuilt: 2, studentsNotified: 0, parentsNotified: 0,
      studentsSkippedNoReport: 1,
    }]);
  });

  it('a second run in the same term builds nothing new and notifies nothing', async () => {
    const world = makeWorld();
    await runWrappedEndOfTerm({ now: AFTER_TERM_3, deps: world.deps });
    const afterFirst = world.notified.length;
    const summary = await runWrappedEndOfTerm({ now: AFTER_TERM_3, deps: world.deps });

    expect(world.notified).toHaveLength(afterFirst);
    expect(summary).toEqual([{
      schoolId: 'sch_1', termLabel: '2026 · Term 3',
      studentsBuilt: 0, parentsBuilt: 0, studentsNotified: 0, parentsNotified: 0,
      studentsSkippedNoReport: 1,
    }]);
    expect(world.getOrBuildCalls.length).toBe(8);          // 2 students + 2 parents, once per run — cache hits
  });
});

describe('runWrappedEndOfTerm — resilience', () => {
  it('skips a school with no ended term, and still runs the others', async () => {
    const world = makeWorld();
    const summary = await runWrappedEndOfTerm({ now: AFTER_TERM_3, deps: world.deps });
    expect(summary.map(r => r.schoolId)).toEqual(['sch_1']);
    expect(world.snapshotChecks.every(c => c.schoolId === 'sch_1')).toBe(true);
  });

  it('one school failing never blocks another', async () => {
    const world = makeWorld({ yearsThrow: 'sch_ot' });
    const summary = await runWrappedEndOfTerm({ now: AFTER_TERM_3, deps: world.deps });
    expect(summary).toEqual([{
      schoolId: 'sch_1', termLabel: '2026 · Term 3',
      studentsBuilt: 2, parentsBuilt: 2, studentsNotified: 2, parentsNotified: 2,
      studentsSkippedNoReport: 1,
    }]);
  });

  it('catches up on the latest ended term after a long downtime', async () => {
    const world = makeWorld();
    const summary = await runWrappedEndOfTerm({ now: AFTER_THE_BREAK, deps: world.deps });
    expect(summary).toEqual([{
      schoolId: 'sch_1', termLabel: '2026 · Term 3',
      studentsBuilt: 2, parentsBuilt: 2, studentsNotified: 2, parentsNotified: 2,
      studentsSkippedNoReport: 1,
    }]);
  });
});

describe('startWrappedCron — schedule + kill switch', () => {
  afterEach(() => {
    cron.schedule.mockClear();
    delete process.env.WRAPPED_CRON_ENABLED;
  });

  it('schedules the daily job (19:00 UTC = 22:00 Nairobi) by default', () => {
    startWrappedCron();
    expect(cron.schedule).toHaveBeenCalledWith('0 19 * * *', expect.any(Function), { timezone: 'UTC' });
  });

  it('schedules nothing when WRAPPED_CRON_ENABLED=0', () => {
    process.env.WRAPPED_CRON_ENABLED = '0';
    startWrappedCron();
    expect(cron.schedule).not.toHaveBeenCalled();
  });
});
