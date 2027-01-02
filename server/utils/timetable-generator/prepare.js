/* ============================================================
   Msingi — timetable generator: from a school's data to a problem (v5.269.0)

   buildProblem(schoolId, ctx, scope) loads everything the solver needs
   and returns { problem, meta, precheck }:
     problem   the solver's input (see solver.js)
     meta      what the route needs to turn placements into lessons
               (unit → assignment details, scope classes, academic year)
     precheck  problems found before generating, each
               { level: 'error'|'warning', code, message }

   Scope: { sectionKey } (one section — the recommended first use) or
   { classIds: [...] }. Lessons outside the scope, and locked lessons in
   it, stay where they are and count as busy time. Unlocked lessons in
   the scope are what a generated timetable replaces.

   One lesson for several classes (v5.321.0): assignment rows of different
   classes linked "taught together" (same lessonGroupId) become ONE unit with
   a part per class (solver.js `parts`). Every class must be in the scope;
   otherwise the group is left out and reported. A lesson already shared by
   several classes is replaced as a whole or not at all.
   ============================================================ */
'use strict';

const { tenantModel } = require('../tenant-model');
const { resolveAcademicPeriod } = require('../academic-period');
const { getTimetableSettings, dayLabel } = require('../timetable-settings');
const { resolveBellSchedule } = require('../../routes/bell-schedule');
const { loadElectiveInfo, mergeElectiveForms, isElectiveFor, enrolledIn, canShareSlot, streamsOfElective } = require('../elective-groups');
const { lessonStreams } = require('../lesson-audience');
const { subjectTimeBlock } = require('../timetable-settings');
const { uniqueLessons } = require('../shared-lessons');
const { loadCurriculum } = require('../curriculum-guard');
const { _model } = require('../model');
const { learnerTypesEnabled, leftOutOfDay } = require('../learner-type');

/* Same inference as routes/timetable.js's _inferSection, for classes saved before sectionKey existed. */
function inferSection(className = '') {
  const n = (className || '').toLowerCase();
  if (/kinder|^kg|^pp\s?[12]|nursery|playgroup/i.test(n)) return 'kg';
  if (/grade\s*[1-6]|std\s*[1-6]|class\s*[1-6]|primary|year\s*[1-6]/i.test(n)) return 'primary';
  if (/form\s*[1-4]|grade\s*[7-9]|year\s*[7-9]|junior\s*sec/i.test(n)) return 'secondary';
  if (/form\s*[5-6]|year\s*1[0-3]|a.?level|sixth/i.test(n)) return 'alevel';
  return 'all';
}
const classKeyOf = c => c.id || String(c._id);
const sectionOf = c => c.sectionKey || inferSection(c.name);
const isLesson = s => !s.type || s.type === 'lesson';

/** Slots for one class: working days × its bell's lesson periods; doubles need no break between. */
function slotsFromBell(periods, workingDays) {
  const lessonIdx = [];
  periods.forEach((p, idx) => { if (!p.isBreak) lessonIdx.push(idx); });
  const slots = [];
  const doubleStarts = [];
  for (const day of workingDays) {
    lessonIdx.forEach((idx, pos) => {
      const p = periods[idx];
      const i = slots.length;
      slots.push({ i, day, periodKey: String(p.p), start: p.start, end: p.end, dayPos: pos, dayLen: lessonIdx.length });
      const nextIdx = lessonIdx[pos + 1];
      // Back-to-back: the very next row of the bell is a lesson (no break row between).
      if (nextIdx === idx + 1) doubleStarts.push(i);
    });
  }
  return { slots, doubleStarts };
}

/** The periods several classes all have at exactly the same time (v5.321.0). perClass: [{ classK, slots, doubleStarts }]. */
function commonSlots(perClass) {
  const at = s => `${s.day}|${s.start}|${s.end}`;
  const maps = perClass.map(p => new Map(p.slots.map(s => [at(s), s])));
  const slots = [];
  const sources = [];
  for (const s of perClass[0].slots) {
    const same = maps.map(m => m.get(at(s)));
    if (same.some(x => !x)) continue;
    sources.push(same);
    slots.push({
      ...s, i: slots.length,
      periodKeys: Object.fromEntries(perClass.map((p, n) => [p.classK, same[n].periodKey])),
      dayPosAll: [...new Set(same.map(x => x.dayPos))],
    });
  }
  // A double must be back-to-back, with no break, in every class.
  const doubleStarts = slots.map(s => s.i).filter(i => sources[i + 1]
    && perClass.every((p, n) => p.doubleStarts.includes(sources[i][n].i) && sources[i + 1][n].i === sources[i][n].i + 1));
  return { slots, doubleStarts };
}

async function buildProblem(schoolId, ctx, scope = {}) {
  const precheck = [];
  const add = (level, code, message) => precheck.push({ level, code, message });

  const period = await resolveAcademicPeriod(schoolId, ctx, {});
  const academicYearId = period.error ? null : (period.academicYearId ?? null);
  const termId = period.error ? null : (period.termId ?? null);

  const [{ workingDays, rules }, classes] = await Promise.all([
    getTimetableSettings(schoolId),
    tenantModel('classes', ctx).find({ schoolId, status: { $ne: 'inactive' } }).select('id name sectionKey status').lean(),
  ]);

  // ── Scope ───────────────────────────────────────────────────
  let scopeClasses;
  if (Array.isArray(scope.classIds) && scope.classIds.length) {
    const want = new Set(scope.classIds.map(String));
    scopeClasses = classes.filter(c => want.has(String(c.id)) || want.has(String(c._id)));
  } else if (scope.sectionKey) {
    scopeClasses = classes.filter(c => sectionOf(c) === scope.sectionKey);
  } else {
    scopeClasses = [];
  }
  const scopeKeys = new Set(scopeClasses.map(classKeyOf));
  // Any id form of a scope class → its key.
  const classKey = new Map();
  for (const c of classes) for (const f of [c.id, c._id && String(c._id)].filter(Boolean)) classKey.set(String(f), classKeyOf(c));
  const ck = id => classKey.get(String(id)) || String(id);

  if (!scopeClasses.length) {
    add('error', 'no_classes', 'No classes in this scope.');
    return { problem: null, meta: null, precheck };
  }

  const scopeIdForms = [...new Set(scopeClasses.flatMap(c => [c.id, c._id && String(c._id)].filter(Boolean)))];
  const [streams, allAssignments, subjects, rooms, teachers, availability, lessons, students] = await Promise.all([
    tenantModel('streams', ctx).find({ schoolId, classId: { $in: scopeIdForms } }).select('id classId name status').lean(),
    tenantModel('teaching_assignments', ctx).find({ schoolId, classId: { $in: scopeIdForms } })
      .select('id teacherId teacherName subjectId subjectName classId className streamId streamName preferredRoomId periodsPerWeek doubleLessons lessonGroupId').lean(),
    tenantModel('subjects', ctx).find({ schoolId }).select('id name requiredRoomType').lean(),
    tenantModel('rooms', ctx).find({ schoolId, isActive: { $ne: false } }).select('id name type capacity homeFor').lean(),
    tenantModel('teachers', ctx).find({ schoolId }).select('id userId title firstName lastName').lean(),
    tenantModel('teacher_availability', ctx).find({ schoolId }).select('teacherId blocks').lean(),
    tenantModel('timetable', ctx).find({ schoolId, isActive: true, academicYearId })
      .select('id classId streamId streamIds day period startTime endTime teacherId coTeacherIds roomId room subject subjectId type locked section sharedLessonId').lean(),
    tenantModel('students', ctx).find({ schoolId, status: 'active', classId: { $in: scopeIdForms } }).select('id classId streamId learnerType learningMode').lean(),
  ]);

  // A teacher left on a subject the class no longer takes gets no lessons (v5.326.0).
  const curriculum = await loadCurriculum(ctx, schoolId, classes.map(classKeyOf));
  const assignments = allAssignments.filter(a => curriculum.has(a.classId, a.subjectId));

  // Teacher id forms → the staff record's key.
  const teacherKey = new Map();
  const teacherName = new Map();
  for (const t of teachers) {
    const key = t.id || String(t._id);
    for (const f of [t.id, t.userId, t._id && String(t._id)].filter(Boolean)) teacherKey.set(String(f), key);
    teacherName.set(key, [t.title, t.firstName, t.lastName].filter(Boolean).join(' '));
  }
  const tk = id => (id ? teacherKey.get(String(id)) || String(id) : null);

  // ── Electives (option groups, v5.269.1) — utils/elective-groups.js ──
  // Merged per class key, since class_subjects / students may store either id form.
  const elecInfo = mergeElectiveForms(await loadElectiveInfo(ctx, schoolId, scopeIdForms), scopeClasses);
  const isElec = (k, subjectId) => isElectiveFor(elecInfo, k, subjectId);
  // One group per class + elective subject + teacher. Lessons of a group
  // have streamId null and `groupId`; see solver.js audienceClash().
  const groups = {};
  // An option taught per stream (v5.352.0) has one group per stream: `scope` is its
  // streams, null when it pools the whole class.
  const groupIdFor = (k, subjectId, teacherK, scope) => `${k}|g:${subjectId}|${teacherK || ''}${scope && scope.length ? `|s:${[...scope].sort().join('+')}` : ''}`;
  function ensureGroup(k, subjectId, teacherK, scope = null) {
    const gid = groupIdFor(k, subjectId, teacherK, scope);
    if (!groups[gid]) groups[gid] = { classK: k, subjectId, teacherKey: teacherK || null, scope: scope && scope.length ? scope : null, streams: scope && scope.length ? scope : streamsOfElective(elecInfo, k, subjectId), shareWith: [] };
    return gid;
  }

  const subjectById = new Map(subjects.map(s => [s.id, s]));
  const subjectByName = new Map(subjects.filter(s => s.name).map(s => [s.name.trim().toLowerCase(), s]));
  const roomList = rooms.map(r => ({ id: r.id || String(r._id), name: r.name, type: r.type || 'classroom', capacity: r.capacity || null }));
  // Lessons saved with only a typed room name still occupy that room.
  const roomIdByName = new Map(rooms.filter(r => r.name).map(r => [r.name.trim().toLowerCase(), r.id || String(r._id)]));
  // Home rooms (rooms.homeFor, v5.269.2): `${classKey}|${streamId||''}` → roomId.
  const homeRoom = new Map();
  for (const r of rooms) for (const h of r.homeFor || []) homeRoom.set(`${ck(h.classId)}|${h.streamId || ''}`, r.id || String(r._id));
  const coreIds = new Set(rules.coreSubjectsMorning?.on ? rules.coreSubjectsMorning.subjectIds : []);

  // ── Bell schedules: one per class (scope classes + classes of lessons that need times) ──
  const bellCache = new Map();
  async function bellFor(c) {
    const key = classKeyOf(c);
    if (!bellCache.has(key)) bellCache.set(key, await resolveBellSchedule(schoolId, sectionOf(c) || 'all', key));
    return bellCache.get(key);
  }
  const classByKey = new Map(classes.map(c => [classKeyOf(c), c]));

  // ── Audiences (class, or one stream of it) ──────────────────
  const audiences = {};
  const classSlots = new Map();
  for (const c of scopeClasses) {
    const bell = await bellFor(c);
    const { slots, doubleStarts } = slotsFromBell(bell.periods || [], workingDays);
    classSlots.set(classKeyOf(c), { slots, doubleStarts, bellScheduleId: bell.id ?? null });
    if (!slots.length) add('error', 'no_periods', `${c.name} has no lesson periods on the working days (check its bell schedule).`);
  }
  const streamNameOf = sid => streams.find(s => (s.id || String(s._id)) === sid)?.name || sid;
  // Audience: the whole class (no streams), one stream, or streams taught together (v5.270.0).
  const audienceForStreams = (classK, st) => {
    const list = st && st.length ? [...st].map(String).sort() : null;
    const key = `${classK}|${list ? list.join('+') : ''}`;
    if (!audiences[key]) {
      const cs = classSlots.get(classK);
      const c = classByKey.get(classK);
      audiences[key] = {
        classId: classK,
        streamId: list && list.length === 1 ? list[0] : null,
        streamIds: list && list.length > 1 ? list : null,
        label: `${c?.name || classK}${list ? ` ${list.map(streamNameOf).join(' + ')}` : ''}`,
        slots: cs.slots, doubleStarts: cs.doubleStarts,
      };
    }
    return key;
  };
  const groupAudience = (gid, subjectName) => {
    if (!audiences[gid]) {
      const g = groups[gid];
      const cs = classSlots.get(g.classK);
      const c = classByKey.get(g.classK);
      audiences[gid] = { classId: g.classK, streamId: null, groupId: gid, label: `${c?.name || g.classK}${g.scope ? ` ${g.scope.map(streamNameOf).join(' + ')}` : ''} ${subjectName || ''} (option)`.trim(), slots: cs.slots, doubleStarts: cs.doubleStarts };
    }
    return gid;
  };

  // ── Class sizes (for room capacity) ─────────────────────────
  const size = new Map();
  for (const s of students) {
    const k = ck(s.classId);
    size.set(`${k}|`, (size.get(`${k}|`) || 0) + 1);
    if (s.streamId) size.set(`${k}|${s.streamId}`, (size.get(`${k}|${s.streamId}`) || 0) + 1);
  }

  // ── Unit groups: what is placed as ONE set of lessons (v5.270.0) ──
  //   - rows linked "taught together" (teaching_assignments.lessonGroupId):
  //     all their teachers teach every lesson (co-teaching) and all their
  //     streams attend it (combined streams);
  //   - an elective row for a stream: that stream's own lessons (v5.352.0), unless
  //     the same teacher also has it for the whole class, which already covers it;
  //   - otherwise one row.
  // Rows of a group share periods/week; if they differ, the largest is used (warned).
  //   - rows of several classes linked together (v5.321.0): one lesson for all.
  const unitGroups = new Map();   // key → { k, ks, subjectId, elective, rows: [] } — ks: every class in it
  const missing = [];
  // Teachers who have an option for the whole class: their stream rows of it add nothing.
  const wholeOption = new Set(assignments.filter(a => !a.streamId && !a.lessonGroupId && a.periodsPerWeek && isElec(ck(a.classId), a.subjectId))
    .map(a => `${ck(a.classId)}|${a.subjectId}|${tk(a.teacherId)}`));
  // The one stream a row's lessons are for, or null for the whole class.
  const rowStream = (a, k) => (a.streamId && (a.lessonGroupId || !isElec(k, a.subjectId) || !wholeOption.has(`${k}|${a.subjectId}|${tk(a.teacherId)}`)) ? a.streamId : null);
  const rowLabel = (a, k) => {
    const who = a.teacherName || (a.teacherId ? teacherName.get(tk(a.teacherId)) : '') || (a.teacherId ? 'teacher not found' : 'no teacher');
    return isElec(k, a.subjectId)
      ? `${a.className || classByKey.get(k)?.name || k}${rowStream(a, k) ? ` ${a.streamName || streamNameOf(a.streamId)}` : ''} ${a.subjectName || ''} option (${who})`
      : `${a.className || classByKey.get(k)?.name || k}${a.streamName ? ` ${a.streamName}` : ''} ${a.subjectName || ''} (${who})`;
  };
  // Linked groups that reach other classes, and those whose other classes are not in this scope.
  const linkIds = [...new Set(assignments.map(a => a.lessonGroupId).filter(Boolean))];
  const linkRows = linkIds.length
    ? (await tenantModel('teaching_assignments', ctx).find({ schoolId, lessonGroupId: { $in: linkIds } }).select('id classId className subjectId lessonGroupId periodsPerWeek').lean()).filter(r => classByKey.has(ck(r.classId)) && curriculum.has(r.classId, r.subjectId))
    : [];
  const linkClasses = new Map();   // lessonGroupId → Set of class keys
  const linkPeriods = new Map();   // lessonGroupId → the most periods any row sets
  for (const r of linkRows) {
    if (!linkClasses.has(r.lessonGroupId)) linkClasses.set(r.lessonGroupId, new Set());
    linkClasses.get(r.lessonGroupId).add(ck(r.classId));
    linkPeriods.set(r.lessonGroupId, Math.max(linkPeriods.get(r.lessonGroupId) || 0, r.periodsPerWeek || 0));
  }
  const acrossClasses = id => (linkClasses.get(id)?.size || 0) > 1;
  const outside = new Map();       // lessonGroupId → { label, names } left out: some of its classes are not in this scope
  const outsideTargets = new Set();
  for (const raw of assignments) {
    const k = ck(raw.classId);
    if (!classSlots.has(k)) continue;
    let a = raw;
    if (a.lessonGroupId && acrossClasses(a.lessonGroupId)) {
      const away = [...linkClasses.get(a.lessonGroupId)].filter(x => !scopeKeys.has(x));
      if (away.length) {
        if (!outside.has(a.lessonGroupId)) outside.set(a.lessonGroupId, { label: rowLabel(a, k), names: away.map(x => classByKey.get(x)?.name || x) });
        outsideTargets.add(rowTargetKey(k, a));
        continue;
      }
      // One lesson can't be placed for only some of its classes: a row with no number set follows the others.
      if (!a.periodsPerWeek && linkPeriods.get(a.lessonGroupId)) a = { ...a, periodsPerWeek: linkPeriods.get(a.lessonGroupId) };
    }
    if (!a.periodsPerWeek) { missing.push(rowLabel(a, k)); continue; }
    const elective = isElec(k, a.subjectId);
    const key = a.lessonGroupId ? `L:${a.lessonGroupId}` : elective ? `E:${groupIdFor(k, a.subjectId, tk(a.teacherId), rowStream(a, k) ? [a.streamId] : null)}` : `A:${a.id || a._id}`;
    if (!unitGroups.has(key)) unitGroups.set(key, { key, k, subjectId: a.subjectId, elective, rows: [], ks: [] });
    const ug = unitGroups.get(key);
    ug.rows.push(a);
    if (!ug.ks.includes(k)) ug.ks.push(k);
  }

  // Which target key(s) each lesson belongs to, and which unit group a target key is placed by.
  // A whole-class elective's students come from any stream, so it is keyed with '*'.
  function rowTargetKey(k, a) { return isElec(k, a.subjectId) && !rowStream(a, k) ? `${k}|*|${a.subjectId}` : `${k}|${a.streamId || ''}|${a.subjectId}`; }
  const lessonTargetKeys = (k, l, subjectId) => {
    const st = lessonStreams(l);
    if (isElec(k, subjectId)) return [...(st || []).map(s => `${k}|${s}|${subjectId}`), `${k}|*|${subjectId}`];
    return st ? st.map(s => `${k}|${s}|${subjectId}`) : [`${k}||${subjectId}`];
  };
  const targetToUnit = new Map();
  for (const g of unitGroups.values()) for (const a of g.rows) targetToUnit.set(rowTargetKey(ck(a.classId), a), g.key);
  // A whole-class lesson of a subject now assigned per stream teaches every stream, as in
  // "Lessons to place" (v5.282.1): it stays, and counts towards each stream's lessons.
  // Without this the generator placed the stream's full week on top of it.
  const streamUnitsOf = new Map();   // class|subject → unit keys of its stream rows
  for (const g of unitGroups.values()) {
    for (const k of g.ks) {
      if (!g.rows.some(a => ck(a.classId) === k && rowStream(a, k))) continue;
      const key = `${k}|${g.subjectId}`;
      if (!streamUnitsOf.has(key)) streamUnitsOf.set(key, new Set());
      streamUnitsOf.get(key).add(g.key);
    }
  }
  const subjectOf = l => (l.subjectId ? subjectById.get(l.subjectId) : null) || (l.subject ? subjectByName.get(l.subject.trim().toLowerCase()) : null);

  // ── Fixed lessons: everything outside the scope, locked lessons in it, and
  //    in-scope lessons the generator is NOT placing (a subject with no
  //    periods-per-week target, an assembly…). Only unlocked lessons of a
  //    target are replaced — a half-filled set of assignments must never
  //    wipe the rest of the timetable. ──
  const fixed = [];
  const replaceable = [];
  let untimedIgnored = 0;
  let keptInScope = 0;
  let coveringStreams = 0;
  // unit group key → class key → lesson periods already covering it that stay (locked, or shared as below)
  const stays = new Map();
  const addStay = (unitKey, k) => {
    if (!stays.has(unitKey)) stays.set(unitKey, new Map());
    stays.get(unitKey).set(k, (stays.get(unitKey).get(k) || 0) + 1);
  };
  const targetsOf = l => {
    const k = ck(l.classId);
    const subj = scopeKeys.has(k) && isLesson(l) ? subjectOf(l) : null;
    return subj ? lessonTargetKeys(k, l, subj.id) : [];
  };
  const unitKeyOf = l => targetsOf(l).map(t => targetToUnit.get(t)).find(Boolean) || null;
  // A lesson several classes share is replaced only as a whole: when every class's row belongs to
  // the same set of linked assignments and none is locked. Otherwise replacing it would leave
  // the other class behind or split the lesson, so it stays and counts as placed (v5.321.0).
  const sharedRows = new Map();
  for (const l of lessons) if (l.sharedLessonId) sharedRows.set(l.sharedLessonId, [...(sharedRows.get(l.sharedLessonId) || []), l]);
  const keepWhole = new Set();
  for (const [id, set] of sharedRows) {
    if (set.length > 1 && (set.some(l => l.locked || !unitKeyOf(l)) || new Set(set.map(unitKeyOf)).size > 1)) keepWhole.add(id);
  }
  const keptShared = new Set();
  for (const l of lessons) {
    const k = ck(l.classId);
    const inScope = scopeKeys.has(k);
    const subj = isLesson(l) ? subjectOf(l) : null;
    const unitKey = unitKeyOf(l);
    const keepShared = keepWhole.has(l.sharedLessonId);
    if (inScope && !l.locked && unitKey && !keepShared) { replaceable.push(l); continue; }
    if (inScope && !l.locked && unitKey) keptShared.add(l.sharedLessonId);
    const covers = !unitKey && inScope && subj && !lessonStreams(l) ? streamUnitsOf.get(`${k}|${subj.id}`) : null;
    if (covers) {
      coveringStreams += 1;
      for (const u of covers) addStay(u, k);
    } else if (inScope && !l.locked && !unitKey && !targetsOf(l).some(t => outsideTargets.has(t))) keptInScope += 1;
    let { startTime, endTime } = l;
    if (!startTime || !endTime) {
      // Old lessons saved without times: take them from the class's bell schedule.
      const c = classByKey.get(k);
      const p = c ? ((await bellFor(c)).periods || []).find(x => String(x.p) === String(l.period) && !x.isBreak) : null;
      if (p) { startTime = p.start; endTime = p.end; } else { untimedIgnored += 1; continue; }
    }
    // An in-scope elective lesson belongs to an option group: its streams', or the whole class's.
    const gid = inScope && subj && isElec(k, subj.id) ? ensureGroup(k, subj.id, tk(l.teacherId), lessonStreams(l)) : null;
    const st = gid ? null : lessonStreams(l);
    const audKey = gid || (inScope ? audienceForStreams(k, st) : null);
    fixed.push({
      day: l.day, start: startTime, end: endTime, classId: k,
      streamId: st && st.length === 1 ? st[0] : null, streamIds: st && st.length > 1 ? st : null, groupId: gid,
      teacherKey: tk(l.teacherId), coTeacherKeys: (l.coTeacherIds || []).map(tk).filter(Boolean),
      roomId: l.roomId || roomIdByName.get(String(l.room || '').trim().toLowerCase()) || null,
      audKey, subjectId: subj?.id || null,
      ...(['break', 'lunch', 'free'].includes(l.type) ? { idle: true } : {}),   // takes the time, but is not a lesson
      ...(l.sharedLessonId ? { sharedKey: `${l.sharedLessonId}|${l.day}|${startTime}|${endTime}` } : {}),
    });
    if (inScope && unitKey) addStay(unitKey, k);
  }
  for (const o of outside.values()) {
    add('warning', 'shared_outside_scope', `${o.label} is taught together with ${o.names.join(', ')}, which ${o.names.length === 1 ? 'is' : 'are'} not in this scope, so it is left out and its lessons stay as they are. Choose all of its classes to place it.`);
  }
  if (keptShared.size) add('warning', 'shared_kept', `${keptShared.size} lesson${keptShared.size === 1 ? '' : 's'} shared by several classes stay${keptShared.size === 1 ? 's' : ''} where ${keptShared.size === 1 ? 'it is' : 'they are'} and count${keptShared.size === 1 ? 's' : ''} as placed, because the classes' assignments are not linked, or one of the classes is locked or not in this scope. To let the generator place such lessons, link the classes under Subject allocation → Together.`);
  if (keptInScope) add('warning', 'kept_lessons', `${keptInScope} unlocked lesson${keptInScope === 1 ? '' : 's'} in this scope ${keptInScope === 1 ? 'is for a subject' : 'are for subjects'} with no periods per week set, so ${keptInScope === 1 ? 'it stays' : 'they stay'} where ${keptInScope === 1 ? 'it is' : 'they are'} and the generator works around ${keptInScope === 1 ? 'it' : 'them'}.`);
  if (coveringStreams) add('warning', 'whole_class_lessons', `${coveringStreams} whole-class lesson${coveringStreams === 1 ? '' : 's'} of subjects now assigned per stream ${coveringStreams === 1 ? 'stays' : 'stay'} where ${coveringStreams === 1 ? 'it is' : 'they are'} and count${coveringStreams === 1 ? 's' : ''} for every stream. Delete ${coveringStreams === 1 ? 'it' : 'them'} first to place each stream separately.`);
  const leftover = [...unitGroups.values()].filter(g => g.ks.some(k => {
    const own = g.rows.filter(a => ck(a.classId) === k);
    return streamUnitsOf.has(`${k}|${g.subjectId}`) && !own.some(a => a.streamId);
  }));
  if (leftover.length) add('warning', 'needs_stream', `${leftover.length} assignment${leftover.length === 1 ? ' is' : 's are'} for the whole class of a subject that is also assigned per stream, so its lessons would be placed twice: ${leftover.slice(0, 5).map(g => rowLabel(g.rows[0], g.k)).join('; ')}. Use Move to stream or remove ${leftover.length === 1 ? 'it' : 'them'} in Subject allocation.`);
  if (untimedIgnored) add('warning', 'untimed', `${untimedIgnored} lesson${untimedIgnored === 1 ? '' : 's'} ha${untimedIgnored === 1 ? 's' : 've'} a period that isn't in its class's bell schedule, so ${untimedIgnored === 1 ? 'it was' : 'they were'} ignored when checking for clashes.`);

  // ── Units: one per period to place, from each unit group ────
  const units = [];
  const unitInfo = {};
  let n = 0;
  for (const g of unitGroups.values()) {
    const { k, rows, ks } = g;
    const multi = ks.length > 1;   // one lesson for several classes (v5.321.0)
    const elective = g.elective && !multi;
    const first = rows[0];
    const subj = subjectById.get(g.subjectId);
    const subjectName = first.subjectName || subj?.name || '';
    // Teachers: every row's teacher, main teacher first (by staff record, so two id forms of one person count once).
    const teacherRows = [];
    const seenT = new Set();
    for (const a of rows) { const key = tk(a.teacherId); if (key && !seenT.has(key)) { seenT.add(key); teacherRows.push(a); } }
    const teacherKeys = teacherRows.map(a => tk(a.teacherId));
    const names = teacherRows.map(a => a.teacherName || teacherName.get(tk(a.teacherId)) || '').filter(Boolean);
    // Every row's stream; a row with no stream means the whole class.
    const streamsIn = classK => {
      const own = rows.filter(a => ck(a.classId) === classK);
      return own.some(a => !a.streamId || !rowStream(a, classK)) ? null : [...new Set(own.map(a => a.streamId))].sort();
    };
    const streams = streamsIn(k);
    const className = classK => rows.find(a => ck(a.classId) === classK)?.className || classByKey.get(classK)?.name || classK;
    const classLabel = classK => { const st = streamsIn(classK); return `${className(classK)}${st && st.length ? ` ${st.map(s => streamNameOf(s)).join(' + ')}` : ''}`; };
    const together = rows.length > 1 && !!first.lessonGroupId;
    const label = multi
      ? `${ks.map(classLabel).join(' + ')} ${subjectName} (${names.join(' & ') || 'no teacher'})`
      : together
      ? `${first.className || classByKey.get(k)?.name || k}${streams && streams.length ? ` ${streams.map(s => streamNameOf(s)).join(' + ')}` : ''} ${subjectName}${elective ? ' option' : ''} (${names.join(' & ') || 'no teacher'})`
      : rowLabel(first, k);
    const periodsPerWeek = Math.max(...rows.map(r => r.periodsPerWeek || 0));
    const doubleLessons = Math.max(...rows.map(r => r.doubleLessons || 0));
    if (rows.length > 1 && new Set(rows.map(r => r.periodsPerWeek)).size > 1) {
      add('warning', elective && !first.lessonGroupId ? 'elective_rows_differ' : 'group_rows_differ', `${label}: its ${rows.length} assignment rows set different periods per week; it is placed once, at ${periodsPerWeek} a week.`);
    }
    // What the lesson occupies in each class: an option group, stream(s), or the whole class.
    const parts = ks.map(classK => {
      const st = streamsIn(classK);
      const option = isElec(classK, g.subjectId);
      const partGid = option ? ensureGroup(classK, g.subjectId, first.lessonGroupId ? `L:${first.lessonGroupId}` : tk(first.teacherId), st) : null;
      return {
        classId: classK, groupId: partGid,
        audKey: option ? groupAudience(partGid, subjectName) : audienceForStreams(classK, st),
        streamId: st && st.length === 1 ? st[0] : null, streamIds: st && st.length > 1 ? st : null,
      };
    });
    const gid = parts[0].groupId;
    let audKey = parts[0].audKey;
    if (multi) {
      audKey = `M:${g.key}`;
      const common = commonSlots(ks.map(classK => ({ classK, ...classSlots.get(classK) })));
      audiences[audKey] = { classId: k, streamId: null, label: ks.map(classLabel).join(' + '), ...common };
      if (!common.slots.length) add('error', 'no_common_time', `${label}: these classes have no lesson period at the same time, so they can't share a lesson. Check their bell schedules.`);
    }
    const already = stays.get(g.key) || new Map();
    const covered = Math.max(0, ...already.values());
    if (multi && ks.some(classK => (already.get(classK) || 0) !== covered)) {
      add('warning', 'shared_uneven', `${label}: lessons that stay give ${ks.map(classK => `${className(classK)} ${already.get(classK) || 0}`).join(', ')}. Only lessons for all of the classes are placed, so a class with fewer will be short; add its missing lessons by hand.`);
    }
    const locked = Math.min(covered, periodsPerWeek);
    const remaining = periodsPerWeek - locked;
    const doubles = Math.min(doubleLessons, Math.floor(remaining / 2));
    const singles = remaining - doubles * 2;
    // Learners in the room: every class of the lesson counts.
    const classSize = parts.reduce((sum, p) => {
      if (p.groupId) return sum + enrolledIn(elecInfo, p.classId, g.subjectId, groups[p.groupId].scope).size;
      const st = p.streamIds || (p.streamId ? [p.streamId] : null);
      return sum + (st ? st.reduce((s, sid) => s + (size.get(`${p.classId}|${sid}`) || 0), 0) : (size.get(`${p.classId}|`) || 0));
    }, 0);
    const homeOf = p => (p.streamId ? homeRoom.get(`${p.classId}|${p.streamId}`) : null) || homeRoom.get(`${p.classId}|`) || null;
    const homes = parts.map(homeOf).filter(Boolean);
    const fits = id => { const r = roomList.find(x => x.id === id); return !r?.capacity || r.capacity >= classSize; };
    const base = {
      audKey, classId: k,
      streamId: streams && streams.length === 1 ? streams[0] : null,
      streamIds: streams && streams.length > 1 ? streams : null,
      groupId: gid,
      ...(multi ? { parts } : {}),
      subjectId: g.subjectId, subjectName,
      teacherKey: teacherKeys[0] || null, coTeacherKeys: teacherKeys.slice(1),
      requiredRoomType: subj?.requiredRoomType || null,
      preferredRoomId: first.preferredRoomId || (multi && rows.find(a => a.preferredRoomId)?.preferredRoomId) || null,
      // Home room: the stream's (one stream), else the class's. An option group or
      // combined streams use the class's when it is free (rooms are never double-booked).
      // Several classes: the first of their home rooms that holds them all.
      homeRoomId: (multi ? homes.find(fits) : null) || homes[0] || null,
      classSize: classSize || null,
      isCore: coreIds.has(g.subjectId),
    };
    const info = {
      assignmentId: first.id, assignmentIds: rows.map(r => r.id), classId: k,
      streamId: base.streamId, streamIds: base.streamIds,
      subjectId: g.subjectId, subject: subjectName,
      teacherId: teacherRows[0]?.teacherId || null, teacherName: names[0] || '',
      coTeacherIds: teacherRows.slice(1).map(a => a.teacherId), coTeacherNames: names.slice(1),
      label,
      ...(multi ? { classes: parts.map(p => ({ classId: p.classId, streamId: p.streamId, streamIds: p.streamIds })) } : {}),
      ...(elective ? { elective: true } : {}),
    };
    for (let d = 0; d < doubles; d++) { const id = `g${++n}`; units.push({ id, ...base, length: 2 }); unitInfo[id] = info; }
    for (let s = 0; s < singles; s++) { const id = `g${++n}`; units.push({ id, ...base, length: 1 }); unitInfo[id] = info; }
    if (doubles < doubleLessons) add('warning', 'doubles_trimmed', `${label}: fewer double lessons than set, because locked lessons already use some of its periods.`);
  }

  // ── Option groups: which can share a period, and which we can't tell ──
  const groupList = Object.entries(groups);
  for (const [gid, g] of groupList) {
    for (const [gid2, g2] of groupList) {
      if (gid !== gid2 && g.classK === g2.classK && canShareSlot(elecInfo, g.classK, g.subjectId, g2.subjectId, g.scope, g2.scope)) g.shareWith.push(gid2);
    }
  }
  const unknownEnrolment = [...new Set(groupList
    .filter(([, g]) => !enrolledIn(elecInfo, g.classK, g.subjectId, g.scope).size)
    .map(([, g]) => `${classByKey.get(g.classK)?.name || g.classK} ${g.scope ? `${g.scope.map(streamNameOf).join(' + ')} ` : ''}${subjectById.get(g.subjectId)?.name || g.subjectId}`))];
  if (unknownEnrolment.length) {
    add('warning', 'elective_no_enrolment', `No students are recorded as taking ${unknownEnrolment.slice(0, 5).join(', ')}${unknownEnrolment.length > 5 ? '…' : ''} (Students → Subjects), so ${unknownEnrolment.length === 1 ? 'it is' : 'they are'} kept apart from every other lesson of the class instead of sharing periods with other options.`);
  }
  // An option taught per stream: say if someone enrolled is in a stream nobody teaches it to.
  const scopedBy = new Map();   // class|subject → { k, subjectId, streams } ; null when a whole-class group covers everyone
  for (const g of Object.values(groups)) {
    const key = `${g.classK}|${g.subjectId}`;
    if (!g.scope || scopedBy.get(key) === null) { scopedBy.set(key, null); continue; }
    if (!scopedBy.has(key)) scopedBy.set(key, { k: g.classK, subjectId: g.subjectId, streams: new Set() });
    g.scope.forEach(s => scopedBy.get(key).streams.add(s));
  }
  const missed = [...scopedBy.values()].filter(Boolean).map(x => ({ ...x, n: enrolledIn(elecInfo, x.k, x.subjectId).size - enrolledIn(elecInfo, x.k, x.subjectId, [...x.streams]).size })).filter(x => x.n > 0);
  if (missed.length) {
    add('warning', 'option_stream_uncovered', `Some enrolled students are in a stream with no teacher or lessons per week for the subject, so they would have no lessons in it: ${missed.slice(0, 5).map(x => `${classByKey.get(x.k)?.name || x.k} ${subjectById.get(x.subjectId)?.name || ''} (${x.n})`).join(', ')}${missed.length > 5 ? '…' : ''}. Assign their stream in Subject allocation, or check the stream on their profile.`);
  }
  const notTaken = allAssignments.filter(a => !curriculum.has(a.classId, a.subjectId));
  if (notTaken.length) add('warning', 'not_in_curriculum', `${notTaken.length} old teaching assignment${notTaken.length === 1 ? ' is' : 's are'} for a subject the class no longer takes and will be left out: ${notTaken.slice(0, 5).map(a => rowLabel(a, ck(a.classId))).join('; ')}. Remove ${notTaken.length === 1 ? 'it' : 'them'} in Subject allocation.`);
  if (missing.length) {
    add('warning', 'no_target', `${missing.length} teaching assignment${missing.length === 1 ? ' has' : 's have'} no periods per week set and will be left out: ${missing.slice(0, 5).join('; ')}${missing.length > 5 ? '…' : ''}`);
  }
  if (!units.length) add('error', 'nothing_to_place', 'Nothing to place: no teaching assignment in this scope has periods per week set (Teachers → Assignments).');

  // ── Unavailable times ───────────────────────────────────────
  const unavailable = {};
  for (const a of availability) if (a.blocks?.length) unavailable[String(a.teacherId)] = a.blocks;

  // ── Pre-check: things that can't fit ────────────────────────
  // Per class / stream: periods needed vs periods it has. A whole-class lesson
  // counts for every stream; a combined-streams lesson for each of its streams.
  // Each unit as this class sees it: a lesson for several classes takes a period in each.
  const unitsIn = classK => units.flatMap(u => (u.parts || [u]).filter(p => p.classId === classK)
    .map(p => ({ classId: p.classId, streamId: p.streamId, streamIds: p.streamIds, groupId: p.groupId, length: u.length, multi: !!u.parts })));
  const streamsOfX = x => (x.streamIds && x.streamIds.length ? x.streamIds : (x.streamId ? [x.streamId] : null));
  for (const [classK, cs] of classSlots) {
    const c = classByKey.get(classK);
    const isWhole = x => !x.groupId && !streamsOfX(x);
    const mine = unitsIn(classK);
    const whole = mine.filter(isWhole).reduce((s, u) => s + u.length, 0)
      + fixed.filter(f => f.classId === classK && isWhole(f) && f.audKey).length;
    // Option groups: a lower bound only — groups touching the stream of which no
    // two can share a period must all fit one after another (v5.352.0; before, only
    // the busiest one was counted). An error here means it surely can't fit.
    const groupNeed = Object.entries(groups).filter(([, g]) => g.classK === classK).map(([gid, g]) => ({
      gid, shareWith: g.shareWith, streams: g.streams,
      need: mine.filter(u => u.groupId === gid).reduce((s, u) => s + u.length, 0) + fixed.filter(f => f.groupId === gid).length,
    }));
    const maxGroup = sid => {
      const apart = [];
      for (const g of groupNeed.filter(x => !sid || !x.streams || x.streams.includes(sid)).sort((a, b) => b.need - a.need)) {
        if (apart.every(x => !x.shareWith.includes(g.gid))) apart.push(g);
      }
      return apart.reduce((s, g) => s + g.need, 0);
    };
    const streamIds = [...new Set(mine.flatMap(u => streamsOfX(u) || []))];
    const check = (label, need) => {
      if (need > cs.slots.length) add('error', 'class_overfull', `${label} needs ${need} lessons a week but has only ${cs.slots.length} periods.`);
    };
    if (!streamIds.length) check(c?.name || classK, whole + maxGroup(null));
    for (const sid of streamIds) {
      const has = x => !x.groupId && (streamsOfX(x) || []).includes(sid);
      const own = mine.filter(has).reduce((s, u) => s + u.length, 0)
        + fixed.filter(f => f.classId === classK && has(f) && f.audKey).length;
      check(`${c?.name || classK} ${streamNameOf(sid)}`, whole + own + maxGroup(sid));
    }
    if (mine.some(u => u.length === 2 && !u.multi) && !cs.doubleStarts.length) {
      add('error', 'no_doubles', `${c?.name || classK} has double lessons but no two back-to-back periods without a break between them.`);
    }
  }
  // One lesson for several classes: only the times all of them have will do.
  for (const [audKey, a] of Object.entries(audiences)) {
    if (!audKey.startsWith('M:') || !a.slots.length) continue;
    const mine = units.filter(u => u.audKey === audKey);
    const need = mine.reduce((s, u) => s + u.length, 0);
    if (need > a.slots.length) add('error', 'common_overfull', `${a.label} ${mine[0].subjectName}: needs ${need} shared lessons a week but these classes have only ${a.slots.length} periods at the same time.`);
    if (mine.some(u => u.length === 2) && !a.doubleStarts.length) add('error', 'no_doubles', `${a.label} ${mine[0].subjectName} has double lessons, but these classes have no two back-to-back periods at the same time.`);
  }
  // Per teacher (a co-taught lesson needs every one of its teachers): lessons
  // needed here vs periods in the week they could teach.
  const teachersOfX = x => [x.teacherKey, ...(x.coTeacherKeys || [])].filter(Boolean);
  const teacherNeed = new Map();
  for (const u of units) for (const t of teachersOfX(u)) teacherNeed.set(t, (teacherNeed.get(t) || 0) + u.length);
  for (const [t, need] of teacherNeed) {
    // Exact count (v5.269.2): the distinct periods of the classes they'd
    // teach here, minus times they marked unavailable and minus times they
    // already teach a lesson that stays (elsewhere, or locked).
    const busy = fixed.filter(f => teachersOfX(f).includes(t));
    const blocks = unavailable[t] || [];
    const times = new Map();
    for (const u of units.filter(x => teachersOfX(x).includes(t))) for (const s of audiences[u.audKey].slots) times.set(`${s.day}|${s.start}|${s.end}`, s);
    let blockedByLessons = 0;
    let free = 0;
    for (const s of times.values()) {
      if (blocks.some(b => b.day === s.day && s.start < b.end && s.end > b.start)) continue;
      if (busy.some(f => f.day === s.day && s.start < f.end && s.end > f.start)) { blockedByLessons += 1; continue; }
      free += 1;
    }
    if (need > free) {
      add('error', 'teacher_overfull', `${teacherName.get(t) || 'A teacher'} needs ${need} lessons a week here but is free for only ${free} of these classes' periods${blockedByLessons ? ` (${blockedByLessons} ${blockedByLessons === 1 ? 'is' : 'are'} taken by lessons that stay)` : ''}${blocks.length ? ', after unavailable times' : ''}.`);
    }
  }
  // Subject time rules (v5.270.0): a subject's lessons must fit in the periods its rules allow.
  if (rules.subjectTimes?.on && (rules.subjectTimes.items || []).length) {
    const seen = new Set();
    for (const u of units) {
      const key = u.audKey + '|' + u.subjectId;
      if (seen.has(key)) continue;
      seen.add(key);
      const mine = units.filter(x => x.audKey === u.audKey && x.subjectId === u.subjectId);
      const need = mine.reduce((s, x) => s + x.length, 0);
      const allowed = audiences[u.audKey].slots.filter(s => !(s.dayPosAll || [s.dayPos]).some(pos => subjectTimeBlock(rules, u.subjectId, s.day, pos + 1))).length;
      if (allowed < audiences[u.audKey].slots.length && need > allowed) {
        add('error', 'subject_time_overfull', `${audiences[u.audKey].label} ${u.subjectName}: needs ${need} lessons a week but its time rules (Days & rules) leave only ${allowed} periods.`);
      }
    }
  }

  // Classes whose ordinary lessons will have no room (no home room, no preferred room).
  const roomless = [...new Set(units
    .filter(u => !u.requiredRoomType && !u.homeRoomId && !(u.preferredRoomId && rules.usePreferredRooms?.on))
    .map(u => audiences[u.audKey]?.label || u.classId))];
  if (roomless.length) {
    add('warning', 'no_home_room', `${roomless.slice(0, 6).join(', ')}${roomless.length > 6 ? '…' : ''} ha${roomless.length === 1 ? 's' : 've'} no home room, so ${roomless.length === 1 ? 'its' : 'their'} ordinary lessons will be placed without a room. Set one under Timetable → Rooms → edit a room → Home room for.`);
  }
  // Room types nobody registered.
  const neededTypes = [...new Set(units.map(u => u.requiredRoomType).filter(Boolean))];
  for (const type of neededTypes) {
    if (!roomList.some(r => r.type === type)) {
      const subjectsNeeding = [...new Set(units.filter(u => u.requiredRoomType === type).map(u => u.subjectName))].join(', ');
      add('error', 'no_room_type', `${subjectsNeeding} need${subjectsNeeding.includes(',') ? '' : 's'} a room of type "${type}", but none is registered (Timetable → Rooms).`);
    }
  }

  const studentGroups = rules.maxStudentFreePerDay?.on ? await groupStudents() : [];
  // Students with the same lessons are one group (v5.356.0). Part-time students and those at home are not counted.
  async function groupStudents() {
    const school = await _model('schools').findOne({ id: schoolId }).select('admissionConfig.learnerTypes').lean();
    const typesOn = learnerTypesEnabled(school?.admissionConfig);
    const out = new Map();
    const inClass = new Map();
    for (const s of students) {
      if (typesOn && leftOutOfDay(s)) continue;
      const k = ck(s.classId);
      const cs = classSlots.get(k);
      if (!cs?.slots.length) continue;
      const sid = s.id || String(s._id);
      const mine = Object.entries(groups).filter(([, g]) => g.classK === k && enrolledIn(elecInfo, k, g.subjectId, g.scope).has(sid)).map(([gid]) => gid).sort();
      const key = [k, s.streamId || '', ...mine].join('~');
      if (!out.has(key)) {
        const dayLen = {};
        for (const x of cs.slots) dayLen[x.day] = (dayLen[x.day] || 0) + 1;
        out.set(key, { classId: k, streamId: s.streamId || null, groupIds: mine, n: 0, dayLen, slots: cs.slots.map(x => ({ day: x.day, start: x.start, end: x.end })) });
      }
      out.get(key).n += 1;
      inClass.set(k, (inClass.get(k) || 0) + 1);
    }
    return [...out.values()].map(g => ({ ...g, weight: g.n / inClass.get(g.classId) }));
  }
  // Too few lessons in the week, however they are arranged. Counts only: whoever generates may not see student records.
  const limit = rules.maxStudentFreePerDay?.value;
  const shortIn = new Map();
  for (const s of studentGroups) {
    const takes = x => x.classId === s.classId && (x.groupId ? s.groupIds.includes(x.groupId) : (!streamsOfX(x) || streamsOfX(x).includes(s.streamId)));
    const kept = fixed.filter(f => !f.idle && takes(f));
    const total = s.slots.filter(x => kept.some(f => f.day === x.day && f.start < x.end && f.end > x.start)).length
      + units.filter(u => (u.parts || [u]).some(takes)).reduce((n2, u) => n2 + u.length, 0);
    const need = Object.values(s.dayLen).reduce((n2, d) => n2 + Math.max(0, d - limit), 0);
    if (!shortIn.has(s.classId)) shortIn.set(s.classId, { all: 0, short: 0, min: Infinity, max: 0, need });
    const c = shortIn.get(s.classId);
    c.all += s.n;
    if (total < need) { c.short += s.n; c.min = Math.min(c.min, total); c.max = Math.max(c.max, total); }
  }
  for (const [k, c] of shortIn) {
    if (c.short) add('warning', 'students_short', `${classByKey.get(k)?.name || k}: ${c.short} of ${c.all} student${c.all === 1 ? '' : 's'} will have more than ${limit} free lesson${limit === 1 ? '' : 's'} on some days. Their subjects add up to ${c.min === c.max ? c.min : `${c.min} to ${c.max}`} lessons a week, and ${c.need} are needed. Give their subjects more lessons a week or a teacher, or add a subject. After generating, "Student days" lists each student and why.`);
  }

  const problem = {
    ...(studentGroups.length ? { students: studentGroups } : {}),
    days: workingDays, audiences, units, fixed, unavailable, rooms: roomList, rules,
    groups: Object.fromEntries(Object.entries(groups).map(([gid, g]) => [gid, { streams: g.streams, shareWith: g.shareWith }])),
  };
  const meta = {
    academicYearId, termId,
    scopeClassKeys: [...scopeKeys],
    scopeIdForms,   // every id form (id and String(_id)) — what apply matches lessons on
    scopeLabel: scope.sectionKey ? `Section: ${scope.sectionKey}` : scopeClasses.map(c => c.name).join(', '),
    unitInfo,
    classInfo: Object.fromEntries(scopeClasses.map(c => [classKeyOf(c), { name: c.name, section: sectionOf(c), bellScheduleId: classSlots.get(classKeyOf(c))?.bellScheduleId ?? null }])),
    replaceableCount: uniqueLessons(replaceable).length,
    replaceIds: replaceable.map(l => l.id || String(l._id)),   // exactly what apply may delete
    keptInScope,
    lessonsNeeded: units.reduce((s, u) => s + u.length, 0),
  };
  return { problem, meta, precheck };
}

module.exports = { buildProblem, slotsFromBell, commonSlots, inferSection, dayLabel };
