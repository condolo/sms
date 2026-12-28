/* ============================================================
   Move a stream to its own class: the plan (v5.307.0)

   Reads everything, decides everything, writes nothing. The preview shows
   this plan; utils/stream-class-move.js carries it out, and refuses if the
   plan is no longer the one that was shown.

   What cannot be split between the two classes without guessing is a
   blocker, never a best effort. Rows of earlier academic years stay with
   the class they were recorded in, like student_class_history.
   ============================================================ */
'use strict';

const crypto = require('crypto');
const mongoose = require('mongoose');
const { v4: uuidv4 } = require('uuid');
const { tenantModel } = require('./tenant-model');
const { keyMapFromTeachers } = require('./teacher-keys');
const { hashSnapshot } = require('./report-hash');
const R = require('./stream-move-registry');

const idOf = (d) => (d ? (d.id || (d._id != null ? String(d._id) : null)) : null);
const formsOf = (d) => [...new Set([d?.id, d?._id && String(d._id)].filter(Boolean).map(String))];
const str = (v) => (v == null ? '' : String(v));
const day = (v) => (v instanceof Date ? v.toISOString() : str(v)).slice(0, 10);
const norm = (v) => str(v).trim().toLowerCase().replace(/\s+/g, ' ');
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const getPath = (o, p) => p.split('.').reduce((x, k) => (x == null ? undefined : x[k]), o);
const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const isOid = (v) => /^[a-f\d]{24}$/i.test(str(v));
const byId = (id) => (isOid(id) ? { $or: [{ id }, { _id: new mongoose.Types.ObjectId(id) }] } : { id });
const fullName = (t) => [t?.title, t?.firstName, t?.lastName].filter(Boolean).join(' ');

/* Two rows with one of these keys in one class would be the same record. */
const SAME_RECORD = {
  attendance: (r) => [r.studentId, r.date, r.period, r.subjectId],
  assessment_marks: (r) => [r.studentId, r.subjectId, r.termNumber, r.assessmentType, r.instance, r.academicYearId],
};

/** Does this row belong to an academic year before the current one? */
function earlierTest({ earlierIds, earlierNames, yearStart }) {
  return (row, rule = {}) => {
    if (rule.current) return false;
    if (row.academicYearId) return earlierIds.includes(str(row.academicYearId));
    if (row.academicYear && earlierNames.includes(norm(row.academicYear))) return true;
    const d = day((rule.date && row[rule.date]) || row.createdAt);
    return !!d && d < yearStart;
  };
}

/**
 * @param ctx  tenantContext(req)
 * @param p    { streamId, targetClassId | newClassName, choices, currentPeriod }
 *             choices: { assignments: { [id]: 'move'|'copy'|'leave' }, formTeacher, assistant: 'stream'|'class' }
 *             currentPeriod: academic-config.js resolveCurrentPeriod
 * @returns { status, message } when refused outright, else { plan }
 */
async function planMove(ctx, p, session = null) {
  const choices = p.choices || {};
  const q = (col, filter, fields) => {
    let x = tenantModel(col, ctx).find(filter);
    if (fields) x = x.select(fields);
    return (session ? x.session(session) : x).lean();
  };
  const blockers = [], notices = [], questions = [], sections = [];
  const block = (code, message, items) => blockers.push({ code, message, ...(items?.length ? { items: items.slice(0, 20) } : {}) });
  const refuse = (status, message) => ({ status, message });

  /* 1. Which stream, from which class, to which class, in which year */
  const [stream] = await q('streams', byId(p.streamId));
  if (!stream || stream.status === 'inactive') return refuse(404, 'Stream not found.');
  const [from] = await q('classes', byId(stream.classId));
  if (!from) return refuse(404, 'The class of this stream was not found.');
  const sId = idOf(stream), sForms = formsOf(stream);
  const oldId = idOf(from), oldForms = formsOf(from);
  const isOld = (v) => oldForms.includes(str(v)), isStream = (v) => sForms.includes(str(v));

  const allClasses = await q('classes', {}, 'id name sectionKey status order');
  let target = null, isNew = false;
  if (p.targetClassId) {
    target = allClasses.find(c => formsOf(c).includes(str(p.targetClassId))) || null;
    if (!target) return refuse(404, 'The class to move to was not found.');
    if (formsOf(target).some(isOld)) return refuse(400, 'Choose a different class: the stream is already in this one.');
    if (target.status === 'inactive') return refuse(400, `${target.name} is closed. Choose an active class.`);
    if (str(target.sectionKey) !== str(from.sectionKey)) block('section', `${target.name} is not in the same section as ${from.name}. Change its section first, or choose another class.`);
  } else {
    const name = str(p.newClassName).trim();
    if (!name) return refuse(400, 'Give the new class a name, or choose an existing class.');
    if (name.length > 100) return refuse(400, 'The class name is too long (100 characters at most).');
    const taken = allClasses.find(c => norm(c.name) === norm(name));
    if (taken) return refuse(409, taken.status === 'inactive'
      ? `A closed class named ${taken.name} already exists. Choose another name.`
      : `A class named ${taken.name} already exists. Choose it from the list instead.`);
    isNew = true;
    target = { id: p.newClassId || uuidv4(), name, sectionKey: from.sectionKey ?? null, description: '', status: 'active', ...(from.order != null ? { order: from.order } : {}) };
  }
  const tId = idOf(target), tForms = formsOf(target), tName = target.name;
  const isTarget = (v) => tForms.includes(str(v));

  const years = await q('academic_years', {});
  const year = p.currentPeriod(years).year;
  if (!year || !day(year.startDate)) return refuse(409, 'Set the current academic year and its start date first (Settings → Academic Year). Records are moved for this year only.');
  const yearStart = day(year.startDate);
  const before = years.filter(y => day(y.startDate) && day(y.startDate) < yearStart);
  const yearRule = { yearStart, earlierIds: before.flatMap(formsOf), earlierNames: before.flatMap(y => [y.name, y.label]).filter(Boolean).map(norm) };
  const isEarlier = earlierTest(yearRule);

  /* 2. The class it goes to: at most one stream there, a copy of this one */
  const allStreams = await q('streams', { classId: { $in: [...oldForms, ...tForms] } });
  const others = allStreams.filter(s => isOld(s.classId) && !isStream(idOf(s)));
  const liveOthers = others.filter(s => s.status !== 'inactive');
  const dups = isNew ? [] : allStreams.filter(s => isTarget(s.classId));
  const liveDups = dups.filter(s => s.status !== 'inactive');
  if (liveDups.length > 1) block('target_streams', `${tName} already has ${liveDups.length} streams (${liveDups.map(s => s.name).join(', ')}). It can have one at most.`);
  const dupForms = dups.flatMap(formsOf);
  const isDup = (v) => dupForms.includes(str(v));

  /* 3. The children: those in the stream, and those already put in the new class */
  const students = await q('students', { $or: [{ classId: { $in: [...oldForms, ...tForms] } }, { streamId: { $in: [...sForms, ...dupForms] } }] },
    'id firstName lastName classId className streamId streamName status _v');
  const name = (s) => [s.firstName, s.lastName].filter(Boolean).join(' ') || idOf(s);
  const studentOf = new Map(students.flatMap(s => formsOf(s).map(f => [f, s])));
  const inTarget = students.filter(s => isTarget(s.classId));
  const inStream = students.filter(s => isOld(s.classId) && isStream(s.streamId));
  const staying = students.filter(s => isOld(s.classId) && !isStream(s.streamId) && !isDup(s.streamId));
  const astray = students.filter(s => !inTarget.includes(s) && !inStream.includes(s) && !staying.includes(s));
  if (astray.length) block('astray', `${plural(astray.length, 'child is', 'children are')} in this stream but in another class. Correct their class first.`, astray.map(name));
  const unstreamed = staying.filter(s => !s.streamId && s.status === 'active');
  if (unstreamed.length) notices.push(`${plural(unstreamed.length, 'child', 'children')} in ${from.name} ${unstreamed.length === 1 ? 'has' : 'have'} no stream and will stay there: ${unstreamed.slice(0, 10).map(name).join(', ')}${unstreamed.length > 10 ? '…' : ''}.`);
  const kids = [...inStream, ...inTarget];
  if (!kids.length) notices.push('There are no children in this stream.');
  const kidIds = new Set(kids.flatMap(formsOf));
  const stayIds = new Set(staying.flatMap(formsOf));

  /* 4. What changes. One entry per record; its before-values make the restore copy. */
  const updates = new Map(), inserts = [], deletes = [], lists = [];
  const set = (col, doc, values) => {
    const key = `${col}|${doc._id}`;
    const e = updates.get(key) || { col, _id: doc._id, before: {}, after: {} };
    let changed = false;
    for (const [k, v] of Object.entries(values)) {
      if (same(k in e.after ? e.after[k] : doc[k], v)) continue;
      if (!(k in e.before)) e.before[k] = doc[k] === undefined ? { $missing: true } : doc[k];
      e.after[k] = v;
      changed = true;
    }
    if (changed) updates.set(key, e);
    return changed;
  };
  const copyOf = (doc, values) => { const { _id, __v, updatedAt, ...rest } = doc; return { ...rest, id: uuidv4(), ...values, copiedFromId: idOf(doc) }; };
  const insert = (col, doc) => { inserts.push({ col, doc }); return doc; };
  const toClass = (row) => ({ classId: tId, ...('className' in row ? { className: tName } : {}) });
  const toStream = (row) => ({ streamId: sId, ...('streamName' in row ? { streamName: stream.name } : {}) });
  const add = (key, label, count, detail) => { if (count || detail) sections.push({ key, label, count, ...(detail ? { detail } : {}) }); };
  const load = (col, rule) => q(col, { $or: [{ classId: { $in: [...oldForms, ...tForms] } }, { streamId: { $in: [...sForms, ...dupForms] } }] }, rule.fields);

  /* 5. Rows about one child: they go where the child goes */
  let earlierCount = 0;
  const moved = {}, stay = {};        // per collection: rows that end up in the new class / remain in the old one
  for (const [col, rule] of Object.entries(R.STUDENT_ROWS)) {
    moved[col] = []; stay[col] = [];
    const there = [], coming = [];
    let count = 0, elsewhere = 0;
    for (const row of await load(col, rule)) {
      const sid = str(row.studentId), inOld = isOld(row.classId), inNew = isTarget(row.classId);
      if (isEarlier(row, rule)) { if (inOld && kidIds.has(sid)) earlierCount++; continue; }
      if (!inOld && !inNew) { elsewhere++; continue; }
      // A child who has since left keeps the records with the stream they were made in.
      const goes = inNew || kidIds.has(sid) || (isStream(row.streamId) && !stayIds.has(sid));
      if (!goes) {
        stay[col].push(row);
        // The child changed stream inside the class: the record stays with the child, under their stream of today.
        if (isStream(row.streamId)) {
          const now = others.find(o => formsOf(o).includes(str(studentOf.get(sid)?.streamId)));
          if (set(col, row, { streamId: now ? idOf(now) : null, ...('streamName' in row ? { streamName: now?.name ?? null } : {}) })) count++;
        }
        continue;
      }
      const electiveRegister = col === 'attendance' && !row.streamId && !!row.subjectId;   // has no stream by design
      const values = { ...toClass(row), ...('streamId' in row && !electiveRegister ? toStream(row) : {}) };
      if (col === 'report_card_snapshots') {
        delete values.className;                                       // what was printed stays as printed
        if (inOld && row.sha256Hash) {
          if (hashSnapshot(row) === row.sha256Hash) values.sha256Hash = hashSnapshot({ ...row, classId: tId });
          else block('report_hash', 'A published report card in this stream fails its own authenticity check, so it cannot be re-filed. Contact support.', [row.studentName || row.reportId]);
        }
      }
      if (set(col, row, values)) count++;
      moved[col].push(row);
      (inNew ? there : coming).push(row);
    }
    if (elsewhere) block('row_class', `${rule.label}: ${plural(elsewhere, 'record of this stream is', 'records of this stream are')} filed under another class. Contact support.`);
    if (SAME_RECORD[col]) {
      const key = (r) => JSON.stringify(SAME_RECORD[col](r).map(v => v ?? null));
      const have = new Set(there.map(key));
      const clash = coming.filter(r => have.has(key(r)));
      if (clash.length) {
        block('clash', `${rule.label}: ${plural(clash.length, 'record is', 'records are')} in both ${from.name} and ${tName} for the same child. Delete one of each pair first.`,
          clash.map(r => `${name(studentOf.get(str(r.studentId)) || { id: r.studentId })}${r.date ? `, ${r.date}` : ''}`));
      }
    }
    add(col, rule.label, count);
  }

  /* 6. Teachers */
  const staff = await q('teachers', {}, 'id userId title firstName lastName formClassId classes');
  const keyOf = keyMapFromTeachers(staff);
  const person = (id) => staff.find(t => t.userId === id || formsOf(t).includes(str(id)));
  const links = await q('class_subjects', { classId: { $in: [...oldForms, ...tForms] } });
  const tLinks = links.filter(l => isTarget(l.classId));
  const compulsory = (subjectId) => !!(tLinks.find(l => l.subjectId === subjectId) || links.find(l => l.subjectId === subjectId))?.isCompulsoryForClass;

  const tas = await load('teaching_assignments', R.STREAM_ROWS.teaching_assignments);
  const teaches = new Map();          // teacher → the streams of the old class they teach
  const note = (t, s) => { const k = keyOf(t); if (k) teaches.set(k, (teaches.get(k) || new Set()).add(s)); };
  for (const a of tas) {
    if (isTarget(a.classId) || isStream(a.streamId)) note(a.teacherId, sId);
    else if (a.streamId) note(a.teacherId, str(a.streamId));
  }
  const leads = [stream, ...liveOthers].flatMap(s => [s.formTeacherId, s.assistantFormTeacherId].filter(Boolean).map(t => [t, idOf(s)]));
  for (const [t, s] of leads.filter(([t]) => !teaches.has(keyOf(t)))) note(t, s);
  /* 'this': teaches only this stream of the class. 'other': only other streams. 'both': both, or neither (an admin). */
  const owner = (personId) => {
    const s = teaches.get(keyOf(personId));
    if (!liveOthers.length) return 'this';
    if (!s || !s.size) return 'both';
    return s.has(sId) ? (s.size === 1 ? 'this' : 'both') : 'other';
  };
  const byOwner = { this: 'move', other: 'leave', both: 'copy' };

  const taken = new Set();
  const taKey = (a, sid) => `${keyOf(a.teacherId)}|${a.subjectId}|${sid || ''}`;
  let taCount = 0, taOdd = 0;
  for (const a of tas) {
    if (!isOld(a.classId) && !isTarget(a.classId)) { taOdd++; continue; }
    if (!isStream(a.streamId) && !isDup(a.streamId) && !isTarget(a.classId)) continue;
    const sid = a.streamId || compulsory(a.subjectId) ? sId : null;
    if (taken.has(taKey(a, sid))) { deletes.push({ col: 'teaching_assignments', doc: a }); taCount++; continue; }
    taken.add(taKey(a, sid));
    if (set('teaching_assignments', a, { classId: tId, className: tName, ...(sid ? { streamId: sId, streamName: stream.name } : {}) })) taCount++;
  }
  if (taOdd) block('row_class', `Teacher assignments: ${plural(taOdd, 'record of this stream is', 'records of this stream are')} filed under another class. Contact support.`);
  for (const a of tas.filter(x => isOld(x.classId) && !x.streamId)) {
    const id = idOf(a), who = owner(a.teacherId), picked = choices.assignments?.[id];
    const suggested = who === 'this' ? 'move' : who === 'other' ? 'leave' : null;
    const answer = ['move', 'copy', 'leave'].includes(picked) ? picked : suggested;
    const teacher = a.teacherName || fullName(person(a.teacherId)) || 'A teacher';
    const theirs = [...(teaches.get(keyOf(a.teacherId)) || [])].map(x => [stream, ...others].find(s => idOf(s) === x)?.name).filter(Boolean);
    questions.push({ type: 'assignment', id, answer, suggested, teacher, subject: a.subjectName || a.subjectId,
      why: theirs.length ? `Teaches ${theirs.join(' and ')} in ${from.name}.` : `Has no stream of their own in ${from.name}.` });
    if (!answer || answer === 'leave') continue;
    const sid = compulsory(a.subjectId) ? sId : null;
    if (taken.has(taKey(a, sid))) {                                    // they already have this one in the new class
      if (answer === 'move') { deletes.push({ col: 'teaching_assignments', doc: a }); taCount++; }
      continue;
    }
    taken.add(taKey(a, sid));
    const values = { classId: tId, className: tName, streamId: sid, streamName: sid ? stream.name : null };
    if (answer === 'move') set('teaching_assignments', a, values); else insert('teaching_assignments', copyOf(a, values));
    taCount++;
  }
  add('teaching_assignments', R.STREAM_ROWS.teaching_assignments.label, taCount);
  const open = questions.filter(x => x.type === 'assignment' && !x.answer);
  if (open.length) block('choose', `Choose what happens to ${plural(open.length, 'teacher assignment')} for the whole of ${from.name}.`);

  /* 7. Timetable */
  for (const col of ['timetable', 'timetable_published']) {
    const rows = await q(col, { $or: [{ classId: { $in: [...oldForms, ...tForms] } }, { streamId: { $in: [...sForms, ...dupForms] } }, { streamIds: { $in: [...sForms, ...dupForms] } }] });
    const shared = [], whole = [];
    let count = 0;
    for (const l of rows) {
      const list = (l.streamIds || []).map(str);
      const what = `${l.subject || l.subjectName || 'Lesson'}, ${l.day || ''} period ${l.period ?? ''}`;
      if (isTarget(l.classId)) {
        const values = { ...(isDup(l.streamId) ? toStream(l) : {}), ...(list.some(isDup) ? { streamIds: [...new Set(list.map(x => (isDup(x) ? sId : x)))] } : {}) };
        if (set(col, l, values)) count++;
      } else if (isStream(l.streamId) || list.some(isStream)) {
        if (list.some(x => !isStream(x))) { shared.push(what); continue; }
        if (set(col, l, toClass(l))) count++;
      } else if (!l.streamId && !list.length && l.isActive !== false) {
        if (l.subjectId || l.teacherId || (l.type || 'lesson') === 'lesson') { whole.push(what); continue; }
        insert(col, copyOf(l, toClass(l)));                            // a break or assembly: both classes have it
        count++;
      }
    }
    const which = col === 'timetable' ? 'timetable' : 'published timetable';
    if (shared.length) block(`${col}_shared`, `${plural(shared.length, 'lesson')} in the ${which} ${shared.length === 1 ? 'is' : 'are'} taught to this stream together with another stream. Split ${shared.length === 1 ? 'it' : 'them'} by stream first.`, shared);
    if (whole.length) block(`${col}_whole`, `${plural(whole.length, 'lesson')} in the ${which} ${whole.length === 1 ? 'is' : 'are'} for the whole of ${from.name}. Set ${whole.length === 1 ? 'it' : 'them'} per stream first.`, whole);
    add(col, R.STREAM_ROWS[col].label, count);
  }
  for (const r of await q('timetable_generation_runs', {})) {
    const holds = [...(r.lessons || []), ...(r.backup || [])].some(l => isOld(l.classId) && (isStream(l.streamId) || (l.streamIds || []).some(isStream)));
    if (!holds || r.undoneAt) continue;
    if (r.status === 'applying') block('generator', 'A generated timetable is being applied. Wait for it to finish.');
    else set('timetable_generation_runs', r, { staleReason: `${from.name} ${stream.name} became the class ${tName} after this timetable was generated.` });
  }
  const cover = (await q('substitutions', { $or: [{ classId: { $in: oldForms } }, { classIds: { $in: oldForms } }], date: { $gte: day(new Date()) } })).filter(s => s.status !== 'cancelled');
  if (cover.length) block('cover', `${plural(cover.length, 'cover lesson')} in ${from.name} ${cover.length === 1 ? 'is' : 'are'} still to come. Move the stream after ${cover.length === 1 ? 'it' : 'them'}.`);

  /* 8. Plans, coverage, homework */
  const plans = {};
  for (const col of ['lesson_plans', 'lesson_coverage', 'assignments']) {
    const rule = R.STREAM_ROWS[col], whole = [];
    const here = plans[col] = { mine: [], rest: [] };
    let count = 0, odd = 0;
    for (const row of await load(col, rule)) {
      if (isTarget(row.classId)) { if (isDup(row.streamId) && set(col, row, toStream(row))) count++; continue; }
      if (isEarlier(row, rule)) { if (isStream(row.streamId)) earlierCount++; continue; }
      if (!isOld(row.classId)) { odd++; continue; }
      const sid = str(row.studentId);
      const own = sid ? kidIds.has(sid) || (isStream(row.streamId) && !stayIds.has(sid)) : isStream(row.streamId);
      if (own) { if (set(col, row, { ...toClass(row), ...(row.streamId ? toStream(row) : {}) })) count++; here.mine.push({ row }); continue; }
      if (sid || row.streamId) {
        here.rest.push(row);
        if (isStream(row.streamId)) {                                  // one child's row; the child is in another stream now
          const now = others.find(o => formsOf(o).includes(str(studentOf.get(sid)?.streamId)));
          if (set(col, row, { streamId: now ? idOf(now) : null })) count++;
        }
        continue;
      }
      if (rule.whole === 'block') { whole.push(row.title || 'Homework'); continue; }
      const act = byOwner[owner(row.teacherId || row.createdBy)];
      if (act === 'leave') { here.rest.push(row); continue; }
      count++;
      if (act === 'move') { set(col, row, toClass(row)); here.mine.push({ row }); continue; }
      here.rest.push(row);
      here.mine.push({ row, copy: insert(col, copyOf(row, { ...toClass(row), ...toStream(row) })) });
    }
    if (odd) block('row_class', `${rule.label}: ${plural(odd, 'record of this stream is', 'records of this stream are')} filed under another class. Contact support.`);
    if (whole.length) block('homework', `${plural(whole.length, 'homework task')} this year ${whole.length === 1 ? 'was' : 'were'} set for the whole of ${from.name}, and ${whole.length === 1 ? 'its' : 'their'} submissions cannot be split. Contact support before moving.`, whole);
    add(col, rule.label, count);
  }
  const exams = (await q('exams', { classId: { $in: oldForms } })).filter(e => !isEarlier(e, { date: 'date' }) && !['cancelled', 'archived'].includes(e.status));
  if (exams.length) block('exams', `${plural(exams.length, 'exam')} this year ${exams.length === 1 ? 'is' : 'are'} set for the whole of ${from.name}. Cancel ${exams.length === 1 ? 'it' : 'them'}, then set ${exams.length === 1 ? 'it' : 'them'} again in each class after the move.`, exams.map(e => e.title || 'Exam'));

  /* 9. Indicators and topics: each class gets its own */
  const split = (refsHere, refsStay, creator) => {
    if (refsHere) return refsStay ? 'copy' : 'move';
    const who = owner(creator);
    return refsStay ? (who === 'this' ? 'copy' : 'leave') : byOwner[who];
  };
  const tally = (rows, key) => rows.reduce((m, r) => m.set(str(r[key]), (m.get(str(r[key])) || 0) + 1), new Map());

  const defs = await q('indicator_definitions', { classId: { $in: [...oldForms, ...tForms] } });
  // Kindergarten marks set aside with an enrolment (v5.319.0) can come back, so they keep their indicator too.
  const onIndicator = (rows) => [...rows.indicator_marks, ...rows.marks_set_aside.filter(r => r.indicatorId)];
  const marksHere = tally(onIndicator(moved), 'indicatorId'), marksStay = tally(onIndicator(stay), 'indicatorId');
  const defKey = (d) => JSON.stringify([d.subjectId, d.termNumber, d.cycle ?? null, d.academicYearId ?? null, norm(d.text)]);
  const targetDefs = new Set(defs.filter(d => isTarget(d.classId)).map(defKey));
  const ind = { move: 0, copy: 0, leave: 0, shared: 0 };
  for (const d of defs) {
    if (!isOld(d.classId) || isEarlier(d)) continue;
    const id = idOf(d), n = marksHere.get(id) || 0;
    let act = split(n, marksStay.get(id) || 0, d.createdBy);
    if (!n && targetDefs.has(defKey(d))) act = 'leave';                // the new class already has the same one
    ind[act]++;
    if (act === 'move') set('indicator_definitions', d, { classId: tId });
    if (act === 'copy') {
      const c = insert('indicator_definitions', copyOf(d, { classId: tId }));
      if (n) ind.shared++;
      for (const col of ['indicator_marks', 'marks_set_aside']) {
        for (const row of moved[col]) if (str(row.indicatorId) === id) set(col, row, { indicatorId: c.id });
      }
    }
  }
  if (ind.move + ind.copy + ind.leave) {
    add('indicator_definitions', 'Indicators', ind.move + ind.copy,
      `${ind.move} move to ${tName}, ${ind.copy} ${ind.copy === 1 ? 'is' : 'are'} copied so each class has its own${ind.shared ? ` (${ind.shared} with marks in both; every mark is kept)` : ''}, ${ind.leave} stay in ${from.name}.`);
  }

  const planCols = ['lesson_plans', 'lesson_coverage'];
  const usedHere = tally(planCols.flatMap(c => plans[c].mine.map(m => m.row)), 'topicId'), usedStay = tally(planCols.flatMap(c => plans[c].rest), 'topicId');
  let topicCount = 0;
  for (const t of await q('syllabus_topics', { classId: { $in: oldForms } })) {
    if (isEarlier(t)) continue;
    const id = idOf(t), act = split(usedHere.get(id) || 0, usedStay.get(id) || 0, t.createdBy);
    if (act === 'leave') continue;
    topicCount++;
    if (act === 'move') { set('syllabus_topics', t, toClass(t)); continue; }
    const c = insert('syllabus_topics', copyOf(t, toClass(t)));
    for (const col of planCols) for (const m of plans[col].mine) if (str(m.row.topicId) === id) { if (m.copy) m.copy.topicId = c.id; else set(col, m.row, { topicId: c.id }); }
  }
  add('syllabus_topics', 'Syllabus topics', topicCount);

  /* 10. Mark submissions: one per class and subject, whatever stream it names (index mksub_composite) */
  const subs = await q('mark_submissions', { classId: { $in: [...oldForms, ...tForms] } });
  const isKg = (s) => /^kg_indicators(:|$)/.test(str(s.assessmentType));
  const subKey = (s) => JSON.stringify([s.subjectId, s.termNumber, s.assessmentType, s.instance ?? null]);
  const tSubs = new Set(subs.filter(s => isTarget(s.classId)).map(subKey));
  const covers = (s) => (r) => r.subjectId === s.subjectId && r.termNumber === s.termNumber && (isKg(s)
    ? str(r.cycle) === str(s.assessmentType).slice('kg_indicators:'.length)
    : r.assessmentType === s.assessmentType && (r.instance ?? null) === (s.instance ?? null));
  let subCount = 0;
  for (const s of subs) {
    if (isTarget(s.classId)) { if (isDup(s.streamId) && set('mark_submissions', s, { streamId: sId })) subCount++; continue; }
    if (isEarlier(s)) continue;
    const col = isKg(s) ? 'indicator_marks' : 'assessment_marks', mine = isStream(s.streamId);
    const inHere = moved[col].some(covers(s)), inStay = stay[col].some(covers(s));
    const byMarks = inHere ? (inStay ? 'copy' : 'move') : 'leave';
    // A lock is the whole class's, whatever stream it names (report-cards.js _lockSubmissionCombos).
    const act = s.status === 'locked' ? (byMarks === 'leave' && mine && !inStay ? 'move' : byMarks) : s.streamId ? (mine ? 'move' : 'leave') : byMarks;
    if (act === 'leave') { if (mine) set('mark_submissions', s, { streamId: null }); continue; }
    const label = `${s.subjectName || s.subjectId}, ${s.assessmentType}`;
    if (tSubs.has(subKey(s))) { block('submission_clash', `${tName} already has a mark submission for the same subject and assessment. Contact support.`, [label]); continue; }
    if (act === 'copy' && s.status === 'approved' && s.unlockedAt && Date.now() - Date.parse(s.unlockedAt) < 24 * 3600 * 1000) {
      block('unlocked', 'Marks unlocked for a correction are still open. Wait until they lock again (24 hours), or lock them now in Exams & Assessment → Review.', [label]);
      continue;
    }
    subCount++;
    if (act === 'move') { set('mark_submissions', s, { classId: tId, ...(s.streamId ? { streamId: sId } : {}) }); continue; }
    insert('mark_submissions', copyOf(s, { classId: tId, streamId: s.streamId ? sId : null,
      ...(Array.isArray(s.marksSnapshot) ? { marksSnapshot: s.marksSnapshot.filter(x => !x?.studentId || kidIds.has(str(x.studentId))) } : {}) }));
    if (mine) set('mark_submissions', s, { streamId: null });
  }
  add('mark_submissions', 'Mark submissions', subCount);
  const running = await q('publish_batches', { classId: { $in: [...oldForms, ...tForms] }, status: 'running', startedAt: { $gte: new Date(Date.now() - 3600 * 1000).toISOString() } });
  if (running.length) block('publishing', 'Report cards of this class are being published right now. Try again when it has finished.');

  /* 11. Settings of the class */
  const haveSubject = new Set(tLinks.map(l => l.subjectId));
  const newLinks = links.filter(l => isOld(l.classId) && !haveSubject.has(l.subjectId));
  for (const l of newLinks) insert('class_subjects', copyOf(l, toClass(l)));
  add('class_subjects', 'Curriculum subjects', newLinks.length, newLinks.length ? `Copied. ${from.name} keeps its own.` : undefined);

  const labels = await q('report_card_cycle_labels', { classId: { $in: [...oldForms, ...tForms] } });
  const labelKey = (l) => JSON.stringify(['termNumber', 'academicYearId', 'cycle', 'termId'].map(k => l[k] ?? null));
  const haveLabel = new Set(labels.filter(l => isTarget(l.classId)).map(labelKey));
  const newLabels = labels.filter(l => isOld(l.classId) && !isEarlier(l) && !haveLabel.has(labelKey(l)));
  for (const l of newLabels) insert('report_card_cycle_labels', copyOf(l, toClass(l)));
  add('report_card_cycle_labels', 'Report card labels', newLabels.length);

  for (const [col, rule] of Object.entries(R.CLASS_LISTS)) {
    const docs = await q(col, { [rule.field]: { $in: [...oldForms, ...tForms] } });
    const has = (d, test) => (getPath(d, rule.field) || []).some(test);
    if (rule.exclusive && docs.some(d => has(d, isTarget) && d.status !== 'inactive')) continue;       // the new class has its own already
    const list = docs.filter(d => has(d, isOld) && !has(d, isTarget));
    for (const d of list) lists.push({ col, _id: d._id, field: rule.field, value: tId });
    add(col, rule.label, list.length, list.length ? `${tName} is added beside ${from.name}.` : undefined);
  }
  for (const r of await q('subject_rules', {})) {
    if (!r.classPattern) continue;
    let rx;
    try { rx = new RegExp(r.classPattern, 'i'); } catch { continue; }
    if (oldForms.some(f => rx.test(f)) && !rx.test(tId)) block('subject_rule', `A subject rule applies to ${from.name} by its id and would not apply to ${tName}. Set that rule by section instead.`);
  }

  /* 12. Rooms, applications, staff records, name labels */
  let roomCount = 0;
  for (const r of await q('rooms', { 'homeFor.0': { $exists: true } })) {
    const next = r.homeFor.map(h => (isDup(h.streamId) || (isOld(h.classId) && isStream(h.streamId)) ? { ...h, classId: tId, streamId: sId } : h));
    if (set('rooms', r, { homeFor: next })) roomCount++;
  }
  add('rooms', 'Home rooms', roomCount);
  let appCount = 0;
  for (const a of await q('admissions', { applyingForStream: { $in: [...sForms, ...dupForms] } })) {
    if (a.stage === 'enrolled' || a.studentId) continue;               // finished: history
    if (set('admissions', a, { applyingForClass: tId, applyingForClassName: tName, applyingForStream: sId, applyingForStreamName: stream.name })) appCount++;
  }
  add('admissions', 'Applications in progress', appCount);
  for (const t of staff) {
    const mine = teaches.get(keyOf(idOf(t)));
    if (!mine?.has(sId)) continue;
    const only = owner(idOf(t)) === 'this';
    if (t.formClassId && isOld(t.formClassId) && only) set('teachers', t, { formClassId: tId });
    if (Array.isArray(t.classes) && t.classes.some(isOld) && !t.classes.some(isTarget)) set('teachers', t, { classes: only ? t.classes.map(c => (isOld(c) ? tId : c)) : [...t.classes, tId] });
  }
  for (const [col, rule] of Object.entries(R.STUDENT_LABELS)) {
    let n = 0;
    for (const d of await q(col, { studentId: { $in: [...kidIds] }, [rule.field]: from.name })) if (set(col, d, { [rule.field]: tName })) n++;
    add(col, rule.label, n);
  }

  /* 13. The children, the stream, and the copy of it that it replaces */
  for (const s of kids) set('students', s, { classId: tId, className: tName, streamId: sId, streamName: stream.name, _v: (s._v || 0) + 1 });
  const streamSet = { classId: tId, className: tName, sectionKey: target.sectionKey ?? null, _v: (stream._v || 0) + 1 };
  const dup = liveDups[0];
  if (dup) {
    for (const [field, ask, title] of [['formTeacherId', 'formTeacher', 'class teacher'], ['assistantFormTeacherId', 'assistant', 'assistant class teacher']]) {
      const a = stream[field], b = dup[field];
      if (!b || keyOf(a) === keyOf(b)) continue;
      if (!a) { streamSet[field] = b; continue; }
      const answer = ['stream', 'class'].includes(choices[ask]) ? choices[ask] : null;
      questions.push({ type: ask, id: ask, title, answer, options: [{ key: 'stream', label: fullName(person(a)) || 'Unknown' }, { key: 'class', label: fullName(person(b)) || 'Unknown' }] });
      if (!answer) block('choose_teacher', `Choose the ${title} of ${tName}.`);
      if (answer === 'class') streamSet[field] = b;
    }
    for (const field of ['room', 'capacity']) if (!stream[field] && dup[field]) streamSet[field] = dup[field];
    notices.push(`${tName} already has a stream named ${dup.name}. The stream from ${from.name} replaces it and everything in it is kept.`);
  }
  set('streams', stream, streamSet);
  for (const d of dups) deletes.push({ col: 'streams', doc: d });
  if (isNew) inserts.unshift({ col: 'classes', doc: { ...target } });
  if (earlierCount) notices.push(`${plural(earlierCount, 'record')} from earlier academic years stay with ${from.name}, the class they were made in.`);

  const plan = {
    stream: { id: sId, name: stream.name },
    from: { id: oldId, forms: oldForms, name: from.name },
    target: { id: tId, forms: tForms, name: tName, isNew },
    year: { name: year.name || year.label || '', ...yearRule },
    students: { total: kids.length, active: kids.filter(s => s.status === 'active').length, alreadyThere: inTarget.length, names: kids.map(name).sort() },
    sections: sections.filter(s => s.count || s.detail), blockers, questions, notices,
    after: { streamsLeft: liveOthers.map(s => s.name), childrenLeft: staying.filter(s => s.status === 'active').length },
    kidIds: [...kidIds], sForms, dupForms,
    ops: { updates: [...updates.values()], inserts, deletes, lists },
    teacherIds: [...new Set([...tas.map(a => a.teacherId), ...leads.map(([t]) => t), streamSet.formTeacherId, streamSet.assistantFormTeacherId].filter(Boolean))],
  };
  plan.token = tokenOf(plan);
  return { plan };
}

/* A fingerprint of what the plan would do. New ids are random, so each
   counts by the record it copies; the hash that depends on them is left out. */
function tokenOf({ ops, target, stream }) {
  const made = new Map(ops.inserts.map(i => [i.doc.id, `new:${i.doc.copiedFromId || 'class'}`]));
  const clean = (o) => JSON.stringify(o, (k, v) => (k === 'sha256Hash' ? undefined : typeof v === 'string' && made.has(v) ? made.get(v) : v));
  const lines = [
    ...ops.updates.map(u => `u|${u.col}|${u._id}|${clean(u.after)}`),
    ...ops.inserts.map(i => `i|${i.col}|${i.doc.copiedFromId || 'class'}`),
    ...ops.deletes.map(d => `d|${d.col}|${d.doc._id}`),
    ...ops.lists.map(l => `l|${l.col}|${l._id}`),
  ].sort();
  return crypto.createHash('sha256').update(`${stream.id}|${target.isNew ? target.name : target.id}|${lines.join('\n')}`).digest('hex');
}

module.exports = { planMove, earlierTest, idOf, str, day, same, plural };
