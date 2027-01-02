/* ============================================================
   Msingi — "Does this class take this subject?" (v5.326.0)

   A class's curriculum (class_subjects) decides what can be taught and
   timetabled in it. Every way of putting a teacher or a lesson on a class
   asks here, and a subject can't leave the curriculum while either still
   uses it. Before, removing a subject left its teachers behind, and they
   kept being offered in Subject allocation, Lessons to place and the
   generator.

   A lesson may carry only a typed name (an imported timetable, or an
   activity such as "Assembly"). A name that matches no subject in the
   Catalog is an activity and is allowed.
   ============================================================ */
'use strict';

const { tenantModel } = require('./tenant-model');

const _name = (s) => String(s || '').trim().toLowerCase();
const _current = { $ne: false };

/** Every id form of the given classes: { keyOf(id), forms: [...], nameOf(id) }. */
async function _classForms(ctx, schoolId, classIds) {
  const want = [...new Set(classIds.filter(Boolean).map(String))];
  const oids = want.filter(id => /^[a-f\d]{24}$/i.test(id));
  const docs = want.length ? await tenantModel('classes', ctx)
    .find({ schoolId, $or: [{ id: { $in: want } }, ...(oids.length ? [{ _id: { $in: oids } }] : [])] }).select('id name').lean() : [];
  const key = new Map(), name = new Map(), forms = new Set(want);
  for (const c of docs) {
    const k = c.id || String(c._id);
    for (const f of [c.id, c._id && String(c._id)].filter(Boolean).map(String)) { key.set(f, k); forms.add(f); }
    name.set(k, c.name);
  }
  const keyOf = (id) => key.get(String(id)) || String(id);
  return { keyOf, forms: [...forms], nameOf: (id) => name.get(keyOf(id)) || 'this class' };
}

/**
 * The curriculum of these classes.
 *   has(classId, subjectId)  — the class takes it
 *   allows(lesson)           — the lesson's subject may be on this class's timetable
 *   refusal(lesson)          — why not
 *   sameClass(a, b), classKey(id), className(id) — whichever id form is given
 */
async function loadCurriculum(ctx, schoolId, classIds) {
  const cls = await _classForms(ctx, schoolId, classIds);
  const links = cls.forms.length ? await tenantModel('class_subjects', ctx)
    .find({ schoolId, classId: { $in: cls.forms }, isActive: _current }).select('classId subjectId').lean() : [];
  const taken = new Map();
  for (const l of links) {
    const k = cls.keyOf(l.classId);
    if (!taken.has(k)) taken.set(k, new Set());
    taken.get(k).add(String(l.subjectId));
  }
  const has = (classId, subjectId) => !!taken.get(cls.keyOf(classId))?.has(String(subjectId));

  let byName = null;
  const _subjectsByName = async () => {
    if (byName) return byName;
    byName = new Map();
    for (const s of await tenantModel('subjects', ctx).find({ schoolId }).select('id name').lean()) {
      const n = _name(s.name);
      if (!byName.has(n)) byName.set(n, []);
      byName.get(n).push(String(s.id || s._id));
    }
    return byName;
  };
  const allows = async (lesson) => {
    if (!lesson.classId) return true;
    if (lesson.subjectId) return has(lesson.classId, lesson.subjectId);
    if (!_name(lesson.subject)) return true;
    const mine = taken.get(cls.keyOf(lesson.classId));
    if (!mine) return true;                       // no curriculum entered for this class yet
    const ids = (await _subjectsByName()).get(_name(lesson.subject));
    return !ids || ids.some(id => mine.has(id));  // not a Catalog subject: an activity
  };
  const refusal = (lesson) => `${lesson.subject || 'This subject'} is not in ${cls.nameOf(lesson.classId)}'s curriculum. Add it under Subjects → Curriculum first.`;
  const sameClass = (a, b) => cls.keyOf(a) === cls.keyOf(b);
  return { has, allows, refusal, sameClass, classKey: cls.keyOf, className: cls.nameOf };
}

/**
 * What still uses a subject in a class: assigned teachers, lessons on this
 * year's draft timetable, and this year's marks. Earlier years never count.
 */
async function subjectInUse(ctx, schoolId, { classId, subjectId, yearId }) {
  const cls = await _classForms(ctx, schoolId, [classId]);
  const classFilter = { schoolId, classId: { $in: cls.forms } };
  const [assignments, subject, links] = await Promise.all([
    tenantModel('teaching_assignments', ctx).find({ ...classFilter, subjectId }).select('teacherName').lean(),
    tenantModel('subjects', ctx).findOne({ schoolId, id: subjectId }).select('name').lean(),
    tenantModel('class_subjects', ctx).find({ ...classFilter, isActive: _current, subjectId: { $ne: subjectId } }).select('subjectId').lean(),
  ]);
  const drafts = await tenantModel('timetable', ctx)
    .find({ ...classFilter, isActive: _current, ...(yearId ? { academicYearId: { $in: [yearId, null] } } : {}) }).select('subjectId subject').lean();
  const marksFilter = { ...classFilter, subjectId, ...(yearId ? { academicYearId: { $in: [yearId, null] } } : {}) };
  const marks = (await Promise.all(['assessment_marks', 'indicator_marks'].map(c => tenantModel(c, ctx).countDocuments(marksFilter)))).reduce((a, b) => a + b, 0);
  // A lesson with only a typed name belongs to this subject, unless the class takes another of the same name.
  const twins = links.length ? await tenantModel('subjects', ctx).find({ schoolId, id: { $in: links.map(l => l.subjectId) } }).select('name').lean() : [];
  const byName = subject?.name && !twins.some(t => _name(t.name) === _name(subject.name)) ? _name(subject.name) : null;
  const lessons = drafts.filter(l => (l.subjectId ? String(l.subjectId) === String(subjectId) : byName && _name(l.subject) === byName)).length;
  return {
    teachers: [...new Set(assignments.map(a => a.teacherName || 'a teacher'))], assignments: assignments.length, lessons, marks,
    subjectName: subject?.name || 'this subject', className: cls.nameOf(classId),
  };
}

module.exports = { loadCurriculum, subjectInUse };
