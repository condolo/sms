/* ============================================================
   Msingi — timetable generator: the solver (v5.269.0)

   Pure: no database, no Express. prepare.js builds the problem from a
   school's data; this places lessons; the route stores and applies the
   result. Runs in a worker thread (worker.js) so a big school never
   blocks the server.

   Problem (all times "HH:MM", days lower-case):
     days       ['monday', …]                     the working days, in order
     audiences  { [audKey]: { classId, streamId, label,
                  slots: [{ i, day, periodKey, start, end, dayPos, dayLen }],
                  doubleStarts: [slot i …] } }   i = index into slots; a double
                                                    starts at i and uses i+1
     units      [{ id, audKey, classId, streamId, subjectId, subjectName,
                  teacherKey, length: 1|2, requiredRoomType, preferredRoomId, homeRoomId,
                  classSize, isCore }]
                A unit taught to several classes in one lesson (v5.321.0) has
                `parts`: one { classId, streamId, streamIds, groupId, audKey }
                per class. Every class must be free; its teacher and room are
                used once. Its audKey is an audience holding only the times
                all its classes have a period at (slot.periodKeys / dayPosAll
                give each class's own period key / position in the day).
     fixed      [{ day, start, end, classId, streamId, teacherKey, roomId,
                  audKey, subjectId }]           lessons that stay put: locked
                                                    ones and every lesson outside
                                                    the scope; rows of one lesson for
                                                    several classes carry the same sharedKey
     unavailable { [teacherKey]: [{ day, start, end }] }
     groups     { [groupId]: { streams: [streamId…]|null, shareWith: [groupId…] } }
                elective (option) groups, v5.269.1: a unit or fixed lesson
                with `groupId` is an elective group's lesson (streamId null);
                see audienceClash() for when it may share a period
     students   [{ classId, streamId, groupIds: [groupId…], n, weight, dayLen: { [day]: lesson periods }, slots: [{ day, start, end }] }]
                only when rules.maxStudentFreePerDay is on (v5.356.0): students
                with the same lessons, n of them; weight = n / the class's students
     rooms      [{ id, name, type, capacity }]
     rules      utils/timetable-settings.js DEFAULT_RULES shape

   Hard (never broken — the unit is left unplaced instead):
     a class/stream in one place at a time (a whole-class lesson blocks
     every stream), a teacher in one place at a time and never in a time
     they marked unavailable, a room once at a time, a subject needing a
     room type gets a free room of that type big enough for the class, a
     double uses two back-to-back periods with no break between.
   Soft (scored, lower is better): lessons a teacher teaches a day,
     times a subject comes up in a day, gaps in a teacher's day, spread
     across the week, core subjects in the morning, preferred rooms, and
     (v5.356.0) a student's free lessons in a day over the school's limit.

   Method: most-constrained-first greedy placement scored by the soft
   rules, a one-step repair (move one already-placed lesson) when a unit
   has nowhere to go, repeated with shuffled tie-breaks until the time
   budget runs out; the best run wins (fewest unplaced, then lowest score).
   ============================================================ */
'use strict';

const PENALTY = {
  teacherOverDay: 60,   // per lesson over the teacher's daily limit
  subjectOverDay: 50,   // per extra time a subject comes up in a day
  teacherGap:     3,    // a lesson not next to the teacher's other lessons that day
  adjacentDay:    4,    // same subject on the day before/after
  coreAfternoon:  4,    // a core subject in the second half of the day
  preferredRoom:  1,    // preferred room wanted but taken
  studentFree:   25,    // students left with more free lessons in a day than allowed (see freeCost); stays under subjectOverDay
  noHomeRoom:     2,    // the class's home room is taken at that time (lesson goes roomless)
};

/* Small seeded RNG (mulberry32) so a seed reproduces a run exactly. */
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const overlaps = (s1, e1, s2, e2) => s1 < e2 && e1 > s2;

/** Busy-time index: key → day → [{ start, end, ref, streamId? }]. */
class Busy {
  constructor() { this.map = new Map(); }
  _list(key, day) {
    let byDay = this.map.get(key);
    if (!byDay) { byDay = new Map(); this.map.set(key, byDay); }
    let l = byDay.get(day);
    if (!l) { l = []; byDay.set(day, l); }
    return l;
  }
  add(key, day, entry) { this._list(key, day).push(entry); }
  remove(key, day, ref) {
    const l = this._list(key, day);
    const i = l.findIndex(x => x.ref === ref);
    if (i !== -1) l.splice(i, 1);
  }
  /** Entries on that key/day overlapping start–end (optionally filtered). */
  clashes(key, day, start, end, filter) {
    const byDay = this.map.get(key);
    const l = byDay && byDay.get(day);
    if (!l) return [];
    return l.filter(x => overlaps(start, end, x.start, x.end) && (!filter || filter(x)));
  }
}

/** A class lesson clashes when both are the same audience or either is whole-class. */
const sameAudience = (streamA, streamB) => !streamA || !streamB || streamA === streamB;

/* Elective (option) groups, v5.269.1. problem.groups[groupId] =
   { streams: [streamId…] | null (unknown/any), shareWith: [groupId…] }.
   Two lessons of the same class clash unless this says they can't:
     regular vs regular   same/whole-class audience (sameAudience)
     group vs group       clash unless listed in shareWith (no shared student)
     group vs regular     clash if the regular lesson is whole-class, or its
                          stream holds any of the group's students, or the
                          group's streams are unknown
   Unknown always clashes — never risk a student in two places. */
/* The streams a lesson/unit is for: streams taught together (streamIds,
   v5.270.0), one stream, or null for the whole class. */
const streamsOf = x => (x.streamIds && x.streamIds.length ? x.streamIds : (x.streamId ? [x.streamId] : null));
const intersects = (a, b) => a.some(s => b.includes(s));

/* What a unit occupies per class: itself, or one part for each class it is taught to (v5.321.0). */
const partsOf = u => (u.parts && u.parts.length ? u.parts : [u]);

/* Every teacher of a unit/lesson: the main teacher and co-teachers (v5.270.0). */
const teachersOf = x => (x.coTeacherKeys && x.coTeacherKeys.length ? [x.teacherKey, ...x.coTeacherKeys] : [x.teacherKey]).filter(Boolean);

/* Subject time rules (v5.270.0): is this subject barred at this day / lesson position (1-based)? */
function subjectBarred(problem, subjectId, day, position) {
  const rule = problem.rules?.subjectTimes;
  if (!rule?.on || !subjectId || !(rule.items || []).length) return false;
  if (!problem.__subjectTimes) problem.__subjectTimes = new Map(rule.items.map(i => [String(i.subjectId), i]));
  const item = problem.__subjectTimes.get(String(subjectId));
  return !!item && ((item.notDays || []).includes(day) || (item.notPositions || []).includes(position));
}

function audienceClash(problem, a, b) {
  const ga = a.groupId || null;
  const gb = b.groupId || null;
  if (!ga && !gb) {
    const sa = streamsOf(a);
    const sb = streamsOf(b);
    return !sa || !sb || intersects(sa, sb);
  }
  if (ga && gb) {
    if (ga === gb) return true;
    const g = problem.groups?.[ga];
    return !g || !(g.shareWith || []).includes(gb);
  }
  const g = problem.groups?.[ga || gb];
  const regular = streamsOf(ga ? b : a);
  if (!regular) return true;
  if (!g || !g.streams) return true;
  return intersects(g.streams, regular);
}

/* Students' free lessons (v5.356.0). Which student groups attend each unit / fixed lesson. */
const studentAttends = (s, x) => {
  if (s.classId !== x.classId) return false;
  if (x.groupId) return s.groupIds.includes(x.groupId);
  const st = streamsOf(x);
  return !st || st.includes(s.streamId);
};
const studentRuleOn = problem => !!problem.rules?.maxStudentFreePerDay?.on && !!problem.students?.length;
function attendeesOf(problem, unit) {
  if (!problem.__attendees) {
    problem.__attendees = new Map(problem.units.map(u => [u.id, problem.students.map((s, i) => (partsOf(u).some(p => studentAttends(s, p)) ? i : -1)).filter(i => i >= 0)]));
  }
  return problem.__attendees.get(unit.id) || [];
}
/* How bad `free` free lessons are in a day of `len`. Squared, so a day with 4 free is filled before one with 2. */
const freeCost = (free, limit, len) => { const over = Math.max(0, free - limit); return (over * over) / (2 * (len || 1)); };

function buildState(problem) {
  const st = {
    classBusy: new Busy(), teacherBusy: new Busy(), roomBusy: new Busy(),
    teacherDay: new Map(),   // `${tk}|${day}` → count of lessons
    subjDay: new Map(),      // `${audKey}|${subjectId}|${day}` → times
    placed: new Map(),       // unitId → placement
    studentDay: new Map(),   // `${student group}|${day}` → lesson periods filled
    attendees: studentRuleOn(problem) ? unit => attendeesOf(problem, unit) : null,
  };
  // What lessons that stay already fill (the same for every run, so worked out once).
  if (st.attendees) {
    if (!problem.__studentKept) {
      problem.__studentKept = [];
      problem.students.forEach((s, i) => {
        const mine = problem.fixed.filter(f => !f.idle && studentAttends(s, f));
        for (const day of problem.days) {
          const filled = (s.slots || []).filter(x => x.day === day && mine.some(f => f.day === day && overlaps(f.start, f.end, x.start, x.end))).length;
          if (filled) problem.__studentKept.push([`${i}|${day}`, filled]);
        }
      });
    }
    st.studentDay = new Map(problem.__studentKept);
  }
  const sharedSeen = new Set();
  for (const [fi, f] of problem.fixed.entries()) {
    const ref = `fixed:${fi}`;
    if (f.classId) st.classBusy.add(f.classId, f.day, { start: f.start, end: f.end, streamId: f.streamId || null, streamIds: f.streamIds || null, groupId: f.groupId || null, ref });
    // One lesson for several classes: its teacher and room are busy (and counted) once.
    const first = !f.sharedKey || !sharedSeen.has(f.sharedKey);
    if (f.sharedKey) sharedSeen.add(f.sharedKey);
    if (first) for (const t of teachersOf(f)) {
      st.teacherBusy.add(t, f.day, { start: f.start, end: f.end, ref });
      const k = `${t}|${f.day}`;
      st.teacherDay.set(k, (st.teacherDay.get(k) || 0) + 1);
    }
    if (first && f.roomId) st.roomBusy.add(f.roomId, f.day, { start: f.start, end: f.end, ref });
    if (f.audKey && f.subjectId) {
      const k = `${f.audKey}|${f.subjectId}|${f.day}`;
      st.subjDay.set(k, (st.subjDay.get(k) || 0) + 1);
    }
  }
  return st;
}

/** Every slot (or slot pair) a unit could start at, for its audience. */
function startsFor(problem, unit) {
  const aud = problem.audiences[unit.audKey];
  if (!aud) return [];
  return unit.length === 2 ? aud.doubleStarts : aud.slots.map(s => s.i);
}

function segmentsAt(aud, startIdx, length) {
  const segs = [aud.slots[startIdx]];
  if (length === 2) segs.push(aud.slots[startIdx + 1]);
  return segs;
}

/**
 * Why a unit can't start at this slot, or null if it can (with the room it would use).
 * Returns { ok: true, room, blockers } or { ok: false, reason, blockers }.
 * `blockers` are the refs of movable placed units in the way (for repair).
 */
function check(problem, st, unit, startIdx) {
  const aud = problem.audiences[unit.audKey];
  const segs = segmentsAt(aud, startIdx, unit.length);
  const day = segs[0].day;
  const start = segs[0].start;
  const end = segs[segs.length - 1].end;
  const blockers = new Set();
  let hardFixed = null;

  const note = (list, reason) => {
    for (const x of list) {
      if (String(x.ref).startsWith('fixed:')) hardFixed = hardFixed || reason;
      else blockers.add(x.ref);
    }
  };

  // Subject time rules are hard: never placed in a barred day or lesson position (every period of a double).
  if (segs.some(s => (s.dayPosAll || [s.dayPos]).some(pos => subjectBarred(problem, unit.subjectId, s.day, pos + 1)))) return { ok: false, reason: 'subject_time', blockers: [] };
  for (const p of partsOf(unit)) note(st.classBusy.clashes(p.classId, day, start, end, x => audienceClash(problem, p, x)), 'class');
  // Every teacher of the lesson (co-teaching) must be available and free.
  const teachers = teachersOf(unit);
  for (const t of teachers) {
    if ((problem.unavailable[t] || []).some(b => b.day === day && overlaps(start, end, b.start, b.end))) return { ok: false, reason: 'unavailable', blockers: [] };
  }
  for (const t of teachers) note(st.teacherBusy.clashes(t, day, start, end), 'teacher');

  // Room: a required type must be found; otherwise the preferred room if free, else none.
  let room = null;
  let roomReason = null;
  if (unit.requiredRoomType) {
    const fits = problem.rooms.filter(r => r.type === unit.requiredRoomType && (!r.capacity || !unit.classSize || r.capacity >= unit.classSize));
    if (!fits.length) roomReason = 'no_room_type';
    else {
      const ordered = unit.preferredRoomId ? [...fits].sort((a, b) => (b.id === unit.preferredRoomId) - (a.id === unit.preferredRoomId)) : fits;
      room = ordered.find(r => !st.roomBusy.clashes(r.id, day, start, end).length) || null;
      if (!room) {
        roomReason = 'room';
        // Rooms taken only by movable lessons can be freed by repair.
        for (const r of ordered) {
          const c = st.roomBusy.clashes(r.id, day, start, end);
          if (c.every(x => !String(x.ref).startsWith('fixed:'))) { for (const x of c) blockers.add(x.ref); break; }
        }
      }
    }
  } else {
    if (unit.preferredRoomId && problem.rules.usePreferredRooms?.on) {
      const pref = problem.rooms.find(r => r.id === unit.preferredRoomId);
      if (pref && !st.roomBusy.clashes(pref.id, day, start, end).length) room = pref;
    }
    // Home room (v5.269.2): the class's/stream's own room when it's free.
    // Taken → the lesson is still placed, without a room (cost() prefers times it's free).
    if (!room && unit.homeRoomId) {
      const home = problem.rooms.find(r => r.id === unit.homeRoomId);
      if (home && !st.roomBusy.clashes(home.id, day, start, end).length) room = home;
    }
  }

  if (hardFixed) return { ok: false, reason: hardFixed, blockers: [] };
  if (roomReason === 'no_room_type') return { ok: false, reason: 'no_room_type', blockers: [] };
  if (blockers.size || roomReason) return { ok: false, reason: blockers.size ? 'movable' : roomReason, blockers: [...blockers] };
  return { ok: true, room, day, start, end, segs };
}

/** Soft-rule cost of placing the unit at a feasible spot. */
function cost(problem, st, unit, at) {
  const r = problem.rules;
  const { day, start, end, segs } = at;
  let c = 0;
  const teachers = teachersOf(unit);
  if (r.maxTeacherLessonsPerDay?.on) {
    for (const t of teachers) {
      const n = (st.teacherDay.get(`${t}|${day}`) || 0) + unit.length;
      if (n > r.maxTeacherLessonsPerDay.value) c += PENALTY.teacherOverDay * (n - r.maxTeacherLessonsPerDay.value);
    }
  }
  if (r.maxSubjectPerDay?.on) {
    const n = Math.max(...partsOf(unit).map(p => st.subjDay.get(`${p.audKey}|${unit.subjectId}|${day}`) || 0)) + 1;
    if (n > r.maxSubjectPerDay.value) c += PENALTY.subjectOverDay * (n - r.maxSubjectPerDay.value);
  }
  if (r.avoidTeacherGaps?.on) {
    for (const t of teachers) {
      const same = st.teacherBusy.clashes(t, day, '00:00', '23:59');
      if (same.length && !same.some(x => x.end === start || x.start === end)) c += PENALTY.teacherGap;
    }
  }
  if (r.spreadAcrossWeek?.on) {
    const di = problem.days.indexOf(day);
    for (const d of [problem.days[di - 1], problem.days[di + 1]]) {
      if (d && partsOf(unit).some(p => st.subjDay.get(`${p.audKey}|${unit.subjectId}|${d}`))) c += PENALTY.adjacentDay;
    }
  }
  if (r.coreSubjectsMorning?.on && unit.isCore && segs[0].dayPos >= segs[0].dayLen / 2) c += PENALTY.coreAfternoon;
  if (!unit.requiredRoomType && unit.preferredRoomId && r.usePreferredRooms?.on && (!at.room || at.room.id !== unit.preferredRoomId)) {
    c += PENALTY.preferredRoom;
  }
  if (!unit.requiredRoomType && unit.homeRoomId && !at.room) c += PENALTY.noHomeRoom;
  if (st.attendees) {
    // What this lesson saves the students who attend it, averaged over them (so never more than a subject repeated in a day).
    let saved = 0;
    let n = 0;
    for (const i of st.attendees(unit)) {
      const s = problem.students[i];
      const free = (s.dayLen[day] || 0) - (st.studentDay.get(`${i}|${day}`) || 0);
      saved += s.n * (freeCost(free, r.maxStudentFreePerDay.value, s.dayLen[day]) - freeCost(free - unit.length, r.maxStudentFreePerDay.value, s.dayLen[day]));
      n += s.n;
    }
    if (n) c -= PENALTY.studentFree * (saved / n);
  }
  return c;
}

function place(st, unit, at) {
  const ref = unit.id;
  for (const p of partsOf(unit)) {
    st.classBusy.add(p.classId, at.day, { start: at.start, end: at.end, streamId: p.streamId || null, streamIds: p.streamIds || null, groupId: p.groupId || null, ref });
  }
  for (const t of teachersOf(unit)) {
    st.teacherBusy.add(t, at.day, { start: at.start, end: at.end, ref });
    const k = `${t}|${at.day}`;
    st.teacherDay.set(k, (st.teacherDay.get(k) || 0) + unit.length);
  }
  if (at.room) st.roomBusy.add(at.room.id, at.day, { start: at.start, end: at.end, ref });
  for (const p of partsOf(unit)) {
    const sk = `${p.audKey}|${unit.subjectId}|${at.day}`;
    st.subjDay.set(sk, (st.subjDay.get(sk) || 0) + 1);
  }
  if (st.attendees) for (const i of st.attendees(unit)) st.studentDay.set(`${i}|${at.day}`, (st.studentDay.get(`${i}|${at.day}`) || 0) + unit.length);
  st.placed.set(unit.id, at);
}

function unplace(st, unit) {
  const at = st.placed.get(unit.id);
  if (!at) return null;
  for (const p of partsOf(unit)) st.classBusy.remove(p.classId, at.day, unit.id);
  for (const t of teachersOf(unit)) {
    st.teacherBusy.remove(t, at.day, unit.id);
    const k = `${t}|${at.day}`;
    st.teacherDay.set(k, (st.teacherDay.get(k) || 0) - unit.length);
  }
  if (at.room) st.roomBusy.remove(at.room.id, at.day, unit.id);
  for (const p of partsOf(unit)) {
    const sk = `${p.audKey}|${unit.subjectId}|${at.day}`;
    st.subjDay.set(sk, (st.subjDay.get(sk) || 0) - 1);
  }
  if (st.attendees) for (const i of st.attendees(unit)) st.studentDay.set(`${i}|${at.day}`, (st.studentDay.get(`${i}|${at.day}`) || 0) - unit.length);
  st.placed.delete(unit.id);
  return at;
}

/** Best feasible spot for the unit, or { reasons } tallying why none worked. */
function bestSpot(problem, st, unit, random) {
  let best = null;
  const reasons = {};
  const movable = [];
  for (const i of startsFor(problem, unit)) {
    const at = check(problem, st, unit, i);
    if (!at.ok) {
      reasons[at.reason] = (reasons[at.reason] || 0) + 1;
      if (at.reason === 'movable' && at.blockers.length === 1) movable.push({ i, blocker: at.blockers[0] });
      continue;
    }
    const c = cost(problem, st, unit, at) + random() * 0.5;
    if (!best || c < best.c) best = { at, c };
  }
  return { best, reasons, movable };
}

const REASON_TEXT = {
  class:        'the class has no free period left that fits',
  teacher:      'the teacher is already teaching whenever the class is free',
  unavailable:  'the teacher is marked unavailable whenever the class is free',
  room:         'no room of the type it needs is free at any time that fits',
  no_room_type: 'no room of the type this subject needs is registered (Timetable → Rooms)',
  movable:      'every time that fits is already taken by other lessons',
  no_common_time: 'these classes have no lesson period at the same time (check their bell schedules)',
  double:       'the class has no two back-to-back periods without a break between them',
  subject_time: 'the subject\'s time rules (Days & rules) leave no free period that fits',
  subject_time_full: 'the periods the subject\'s time rules (Days & rules) allow are all taken',
};

function reasonFor(problem, unit, reasons) {
  // No room of the type at all is the real cause, whatever else was in the way.
  if (unit.requiredRoomType && !problem.rooms.some(r => r.type === unit.requiredRoomType)) return REASON_TEXT.no_room_type;
  if (partsOf(unit).length > 1 && !(problem.audiences[unit.audKey]?.slots || []).length) return REASON_TEXT.no_common_time;
  if (unit.length === 2 && !(problem.audiences[unit.audKey]?.doubleStarts || []).length) return REASON_TEXT.double;
  const top = Object.entries(reasons).sort((a, b) => b[1] - a[1])[0];
  // The time rules shut some periods and the rest are taken: say so, rather than only "taken".
  if (top && reasons.subject_time && ['movable', 'class', 'teacher'].includes(top[0])) return REASON_TEXT.subject_time_full;
  return top ? REASON_TEXT[top[0]] : 'no period fits';
}

/** Order: doubles, room-type subjects and the busiest teachers/classes first. */
function difficultyOrder(problem, random) {
  const teacherLoad = new Map();
  const audLoad = new Map();
  for (const u of problem.units) {
    for (const t of teachersOf(u)) teacherLoad.set(t, (teacherLoad.get(t) || 0) + u.length);
    for (const p of partsOf(u)) audLoad.set(p.audKey, (audLoad.get(p.audKey) || 0) + u.length);
  }
  const score = (u) => {
    const aud = problem.audiences[u.audKey];
    const slots = aud ? aud.slots.length || 1 : 1;
    const ts = teachersOf(u);
    const unavailable = ts.reduce((s, t) => s + (problem.unavailable[t] || []).length, 0);
    const load = Math.max(0, ...ts.map(t => teacherLoad.get(t) || 0));
    return (u.length === 2 ? 1000 : 0)
      + (u.requiredRoomType ? 500 : 0)
      + (ts.length > 1 ? 300 : 0)                          // co-taught: every teacher must be free
      + (partsOf(u).length > 1 ? 400 : 0)                  // several classes must be free at once
      + (problem.rules?.subjectTimes?.on && (problem.rules.subjectTimes.items || []).some(i => String(i.subjectId) === String(u.subjectId)) ? 200 : 0)
      + 100 * (load / slots)
      + 50 * (Math.max(...partsOf(u).map(p => audLoad.get(p.audKey) || 0)) / slots)
      + 10 * unavailable
      + random() * 20;
  };
  return problem.units.map(u => ({ u, s: score(u) })).sort((a, b) => b.s - a.s).map(x => x.u);
}

/** One full greedy pass with repair. */
function runOnce(problem, seed) {
  const random = rng(seed);
  const st = buildState(problem);
  const unitById = new Map(problem.units.map(u => [u.id, u]));
  const unplaced = [];
  for (const unit of difficultyOrder(problem, random)) {
    const { best, reasons, movable } = bestSpot(problem, st, unit, random);
    if (best) { place(st, unit, best.at); continue; }
    // Repair: move one lesson that's in the way somewhere else.
    let repaired = false;
    for (const { i, blocker } of movable.slice(0, 30)) {
      const other = unitById.get(blocker);
      if (!other) continue;
      const otherAt = unplace(st, other);
      const at = check(problem, st, unit, i);
      if (at.ok) {
        place(st, unit, at);
        const again = bestSpot(problem, st, other, random);
        if (again.best) { place(st, other, again.best.at); repaired = true; break; }
        unplace(st, unit);
      }
      place(st, other, otherAt);
    }
    if (!repaired) unplaced.push({ unitId: unit.id, reason: reasonFor(problem, unit, reasons) });
  }
  // Students' days only take shape once everything is placed: move each lesson that now has a better time.
  if (st.attendees) {
    for (let pass = 0; pass < 3; pass++) {
      let moved = 0;
      for (const unit of problem.units) {
        const was = unplace(st, unit);
        if (!was) continue;
        const { best } = bestSpot(problem, st, unit, () => 0);
        // Its old time is still free, so there is always a best.
        const to = best && best.c < cost(problem, st, unit, was) - 1e-9 ? best.at : was;
        place(st, unit, to);
        if (to !== was) moved += 1;
      }
      if (!moved) break;
    }
  }
  return { st, unplaced };
}

/** Totals of soft-rule breaks in a finished state, for the result screen. */
function evaluate(problem, st) {
  const r = problem.rules;
  const v = { teacherOverDay: 0, subjectOverDay: 0, coreAfternoon: 0, teacherGaps: 0 };
  const unitById = new Map(problem.units.map(u => [u.id, u]));
  // Only days the generated lessons touch: an overload that was already on
  // the timetable (fixed lessons alone) is not this run's doing.
  const touchedTeacherDays = new Set();
  const touchedSubjectDays = new Set();
  for (const [unitId, at] of st.placed) {
    const u = unitById.get(unitId);
    for (const t of teachersOf(u)) touchedTeacherDays.add(`${t}|${at.day}`);
    for (const p of partsOf(u)) touchedSubjectDays.add(`${p.audKey}|${u.subjectId}|${at.day}`);
  }
  if (r.maxTeacherLessonsPerDay?.on) {
    for (const [k, n] of st.teacherDay) if (touchedTeacherDays.has(k) && n > r.maxTeacherLessonsPerDay.value) v.teacherOverDay += n - r.maxTeacherLessonsPerDay.value;
  }
  if (r.maxSubjectPerDay?.on) {
    for (const [k, n] of st.subjDay) if (touchedSubjectDays.has(k) && n > r.maxSubjectPerDay.value) v.subjectOverDay += n - r.maxSubjectPerDay.value;
  }
  let score = 0;
  for (const [unitId, at] of st.placed) {
    const u = unitById.get(unitId);
    if (r.coreSubjectsMorning?.on && u.isCore && at.segs[0].dayPos >= at.segs[0].dayLen / 2) v.coreAfternoon += 1;
  }
  // Students with more free lessons in a day than allowed: how many lessons too many, over all students and days.
  let studentCost = 0;
  if (st.attendees) {
    v.studentFree = 0;
    const limit = r.maxStudentFreePerDay.value;
    problem.students.forEach((s, i) => {
      for (const day of problem.days) {
        const free = (s.dayLen[day] || 0) - (st.studentDay.get(`${i}|${day}`) || 0);
        if (free > limit) v.studentFree += s.n * (free - limit);
        studentCost += s.weight * freeCost(free, limit, s.dayLen[day]);
      }
    });
  }
  // Gaps: free time between a teacher's first and last lesson of a day, in lessons-worth.
  for (const [tk, byDay] of st.teacherBusy.map) {
    for (const list of byDay.values()) {
      const own = list.filter(x => !String(x.ref).startsWith('fixed:')).sort((a, b) => a.start.localeCompare(b.start));
      for (let i = 1; i < own.length; i++) if (own[i].start > own[i - 1].end) v.teacherGaps += 1;
    }
  }
  score = v.teacherOverDay * PENALTY.teacherOverDay + v.subjectOverDay * PENALTY.subjectOverDay
    + v.coreAfternoon * PENALTY.coreAfternoon + v.teacherGaps * PENALTY.teacherGap + studentCost * PENALTY.studentFree;
  return { violations: v, score };
}

/**
 * Solve. options: { budgetMs = 8000, maxRuns = 200, seed = 1 }.
 * Returns { placements: [{ unitId, day, segments: [{periodKey,start,end}], roomId, roomName }],
 *           unplaced: [{ unitId, reason }], violations, score, runs, durationMs }.
 */
function solve(problem, options = {}) {
  const budgetMs = options.budgetMs ?? 8000;
  const maxRuns = options.maxRuns ?? 200;
  const t0 = Date.now();
  let best = null;
  let runs = 0;
  for (let k = 0; k < maxRuns; k++) {
    const { st, unplaced } = runOnce(problem, (options.seed ?? 1) + k * 7919);
    const ev = evaluate(problem, st);
    runs += 1;
    if (!best || unplaced.length < best.unplaced.length || (unplaced.length === best.unplaced.length && ev.score < best.ev.score)) {
      best = { st, unplaced, ev };
    }
    if (best.unplaced.length === 0 && best.ev.score === 0) break;
    if (Date.now() - t0 >= budgetMs) break;
  }
  const placements = [...best.st.placed].map(([unitId, at]) => ({
    unitId,
    day: at.day,
    segments: at.segs.map(s => ({ periodKey: s.periodKey, start: s.start, end: s.end, ...(s.periodKeys ? { periodKeys: s.periodKeys } : {}) })),
    roomId: at.room?.id || null,
    roomName: at.room?.name || null,
  }));
  return { placements, unplaced: best.unplaced, violations: best.ev.violations, score: best.ev.score, runs, durationMs: Date.now() - t0 };
}

module.exports = { solve, PENALTY, REASON_TEXT, _internals: { rng, Busy, check, cost, evaluate, sameAudience, audienceClash } };
