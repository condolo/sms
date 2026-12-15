/* ============================================================
   Move a stream to its own class (v5.307.0)

   KG with streams Emerald, Ruby and Pearl becomes three classes, each with
   its one stream, and everything the children and the stream have follows:
   registers, marks, comments, indicators, enrolments, assignments.

   How it stays safe
     - The stream keeps its id. Only the class on each record changes, so
       nothing that points at the stream has to be found and rewritten.
     - stream-class-plan.js decides and writes nothing. The preview is that
       plan; the move is refused if the plan has changed since.
     - Any collection this tool does not handle that holds the class's or
       stream's id stops the move (stream-move-registry.js).
     - The restore copy is saved first (stream_moves, stream_move_items).
       All changes are ONE transaction, read back and checked inside it; a
       check that fails undoes everything. No transactions, no move.
   ============================================================ */
'use strict';

const mongoose = require('mongoose');
const { v4: uuidv4 } = require('uuid');
const { tenantModel } = require('./tenant-model');
const R = require('./stream-move-registry');
const { planMove, earlierTest, idOf, str, day, same, plural } = require('./stream-class-plan');

/* ── Anything not handled that holds one of these ids ──────────
   Reads the records as raw bytes, so an id is found however deep it is. */
async function findUnknownLinks({ schoolId }, ids) {
  const db = mongoose.connection.db;
  const needles = [...new Set(ids)].map(i => Buffer.from(String(i)));
  const cols = (await db.listCollections({}, { nameOnly: true }).toArray()).map(c => c.name).filter(R.isSearched).sort();
  const found = [];
  for (const col of cols) {
    let n = 0;
    for await (const raw of db.collection(col).find({ schoolId }, { raw: true, batchSize: 500 })) {
      const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
      if (needles.some(x => buf.includes(x))) n++;
    }
    if (n) found.push({ collection: col, label: R.FOUND_LABELS[col] || col.replace(/_/g, ' '), count: n });
  }
  return found;
}

/** The plan, plus the search of everything else. This is what the preview shows. */
async function previewMove(ctx, p) {
  const r = await planMove(ctx, p);
  if (!r.plan) return r;
  const { from, sForms, dupForms, blockers } = r.plan;
  for (const u of await findUnknownLinks(ctx, [...from.forms, ...sForms, ...dupForms])) {
    blockers.push({ code: 'unknown_link', collection: u.collection, message: `${u.label}: ${plural(u.count, 'record uses', 'records use')} ${from.name} or this stream, and this tool cannot move ${u.count === 1 ? 'it' : 'them'}. Contact support before moving.` });
  }
  return r;
}

const changesOf = (ops) => ops.updates.length + ops.inserts.length + ops.deletes.length + ops.lists.length;

/** What is sent to the browser: no record contents. */
function publicPlan(plan) {
  const { stream, from, target, year, students, sections, blockers, questions, notices, after, token, ops } = plan;
  return {
    stream, from: { id: from.id, name: from.name }, target: { id: target.isNew ? null : target.id, name: target.name, isNew: target.isNew },
    year: year.name, students, sections, blockers, questions, notices, after, token, changes: changesOf(ops), canMove: !blockers.length,
  };
}

/* ── Doing it ───────────────────────────────────────────────── */

const chunk = (a, n) => { const out = []; for (let i = 0; i < a.length; i += n) out.push(a.slice(i, i + n)); return out; };
const group = (a, f) => { const m = new Map(); for (const x of a) { const k = f(x); if (!m.has(k)) m.set(k, []); m.get(k).push(x); } return m; };
class MoveError extends Error { constructor(status, message) { super(message); this.status = status; } }
const TX = { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' } };
const noTransactions = (err) => err?.code === 20 || err?.codeName === 'IllegalOperation' || /Transaction numbers are only allowed/.test(err?.message || '');
const NO_TX = { status: 503, message: 'This database cannot make the change in one step, so nothing was changed.' };

async function saveRestoreCopy(ctx, moveId, ops) {
  const Items = tenantModel('stream_move_items', ctx);
  const pairs = (o) => Object.entries(o).map(([k, v]) => (v && v.$missing ? { k, missing: true } : { k, v }));
  const rows = [
    ...ops.updates.map(u => ({ kind: 'update', col: u.col, ref: u._id, before: pairs(u.before), after: pairs(u.after) })),
    ...ops.inserts.map(i => ({ kind: 'insert', col: i.col, ref: i.doc.id })),
    ...ops.deletes.map(d => ({ kind: 'delete', col: d.col, ref: d.doc._id, doc: d.doc })),
    ...ops.lists.map(l => ({ kind: 'list', col: l.col, ref: l._id, field: l.field, value: l.value })),
  ];
  for (const c of chunk(rows, 500)) await Items.insertMany(c.map(r => ({ id: uuidv4(), moveId, ...r })));
  if (await Items.countDocuments({ moveId }) !== rows.length) throw new MoveError(500, 'The restore copy could not be saved, so nothing was moved. Try again.');
}

async function applyOps(ctx, ops, session, userId) {
  const differs = () => new MoveError(409, 'A record changed while the move was running, so nothing was moved. Check the preview again.');
  const plain = (v) => v === null || ['string', 'number', 'boolean'].includes(typeof v);
  for (const [col, list] of group(ops.inserts, i => i.col)) {
    await tenantModel(col, ctx).insertMany(list.map(i => ({ ...i.doc, ...(col === 'classes' ? { createdBy: userId, updatedBy: userId } : {}) })), { session });
  }
  for (const [col, list] of group(ops.updates, u => u.col)) {
    for (const c of chunk(list, 1000)) {
      const r = await tenantModel(col, ctx).bulkWrite(c.map(u => ({ updateOne: {
        // The before-values are in the filter, so a record edited since it was read is never overwritten.
        filter: { _id: u._id, ...Object.fromEntries(Object.entries(u.before).filter(([, v]) => plain(v))) },
        update: { $set: u.after },
        timestamps: false,
      } })), { session });
      if (r.matchedCount !== c.length) throw differs();
    }
  }
  for (const [col, list] of group(ops.deletes, d => d.col)) {
    const r = await tenantModel(col, ctx).deleteMany({ _id: { $in: list.map(d => d.doc._id) } }, { session });
    if (r.deletedCount !== list.length) throw differs();
  }
  for (const l of ops.lists) {
    const r = await tenantModel(l.col, ctx).updateOne({ _id: l._id }, { $addToSet: { [l.field]: l.value } }, { session, timestamps: false });
    if (r.matchedCount !== 1) throw differs();
  }
}

/* Read back inside the transaction. Any problem found here undoes the move. */
async function checkMoved(ctx, plan, totals, session) {
  const { ops, from, target, stream, sForms, dupForms, kidIds, year } = plan;
  const problems = [];
  const count = (col, f) => tenantModel(col, ctx).countDocuments(f).session(session);
  const kids = await count('students', { classId: target.id, streamId: stream.id });
  if (kids !== plan.students.total) problems.push(`children: ${kids} of ${plan.students.total}`);
  const streams = await tenantModel('streams', ctx).find({ classId: target.id }).session(session).lean();
  if (streams.length !== 1 || idOf(streams[0]) !== stream.id) problems.push('the new class does not have exactly its one stream');

  const inOld = { $in: from.forms }, isEarlier = earlierTest(year);
  for (const [col, rule] of [...Object.entries(R.STUDENT_ROWS), ...Object.entries(R.STREAM_ROWS)]) {
    const $or = [{ classId: inOld, streamId: { $in: sForms } }];
    if (dupForms.length) $or.push({ streamId: { $in: dupForms } });
    if (R.STUDENT_ROWS[col]) $or.push({ classId: inOld, studentId: { $in: kidIds } });
    const left = (await tenantModel(col, ctx).find({ $or }).session(session).select(`academicYearId academicYear createdAt ${rule.date || ''}`).lean()).filter(r => !isEarlier(r, rule));
    if (left.length) problems.push(`${rule.label}: ${left.length} left behind`);
  }
  // Every indicator with a mark in the new class is in the new class.
  const used = await tenantModel('indicator_marks', ctx).distinct('indicatorId', { classId: target.id }).session(session);
  const behind = await count('indicator_definitions', { id: { $in: used }, classId: inOld });
  if (behind) problems.push(`indicators with marks: ${behind} left behind`);
  // Nothing was lost: each collection changed by exactly the copies added and the duplicates removed.
  for (const [col, was] of Object.entries(totals)) {
    const want = was + ops.inserts.filter(i => i.col === col).length - ops.deletes.filter(d => d.col === col).length;
    const got = await count(col, {});
    if (got !== want) problems.push(`${col}: ${got} records, expected ${want}`);
  }
  return problems;
}

/**
 * Run the move that was previewed.
 * @param p      as planMove
 * @param token  the preview's
 * @returns { status, message } when refused, { move, plan } when done
 */
async function runMove(ctx, p, { token, userId, userName }) {
  const first = await previewMove(ctx, p);
  if (!first.plan) return first;
  const plan = first.plan;
  if (plan.blockers.length) return { status: 409, message: plan.blockers[0].message };
  if (plan.token !== token) return { status: 409, message: 'Something in this class changed after the preview, so nothing was moved. Check the preview again.' };
  const again = plan.target.isNew ? { ...p, newClassId: plan.target.id } : p;

  const Moves = tenantModel('stream_moves', ctx);
  const busy = await Moves.findOne({ status: 'running', startedAt: { $gte: new Date(Date.now() - 10 * 60 * 1000).toISOString() } }).lean();
  if (busy) return { status: 409, message: `${busy.fromClassName} ${busy.streamName} is being moved right now. Try again in a few minutes.` };

  const id = uuidv4();
  await Moves.create({
    id, status: 'running', startedAt: new Date().toISOString(), startedBy: userId, startedByName: userName || '',
    streamId: plan.stream.id, streamName: plan.stream.name, fromClassId: plan.from.id, fromClassForms: plan.from.forms, fromClassName: plan.from.name,
    toClassId: plan.target.id, toClassForms: plan.target.forms, toClassName: plan.target.name, toClassIsNew: plan.target.isNew,
    yearStart: plan.year.yearStart, earlierYearIds: plan.year.earlierIds, studentIds: plan.kidIds, studentCount: plan.students.total,
    sections: plan.sections, changes: changesOf(plan.ops),
  });

  let session = null;
  try {
    await saveRestoreCopy(ctx, id, plan.ops);
    session = await mongoose.startSession();
    await session.withTransaction(async () => {
      // The same plan, read inside the transaction: what is checked is what is changed.
      const now = await planMove(ctx, again, session);
      if (!now.plan || now.plan.blockers.length || now.plan.token !== plan.token) {
        throw new MoveError(409, 'Something in this class changed while the move was starting, so nothing was moved. Check the preview again.');
      }
      const totals = {};
      for (const col of new Set([...plan.ops.updates, ...plan.ops.inserts, ...plan.ops.deletes].map(o => o.col))) totals[col] = await tenantModel(col, ctx).countDocuments({}).session(session);
      await applyOps(ctx, plan.ops, session, userId);
      const problems = await checkMoved(ctx, plan, totals, session);
      if (problems.length) throw new MoveError(500, `The totals did not match after the move, so everything was put back and nothing was moved (${problems.join('; ')}).`);
      await Moves.updateOne({ id }, { $set: { status: 'done', doneAt: new Date().toISOString() } }, { session });
    }, TX);
  } catch (err) {
    // Only a move still running: if the commit did reach the database, it is done.
    await Moves.updateOne({ id, status: 'running' }, { $set: { status: 'failed', failedAt: new Date().toISOString(), error: str(err.message).slice(0, 500) } }).catch(() => {});
    if (err instanceof MoveError) return { status: err.status, message: err.message };
    if (noTransactions(err)) return NO_TX;
    console.error('[stream-class-move]', err);
  } finally {
    if (session) await session.endSession().catch(() => {});
  }
  const move = await Moves.findOne({ id }).lean();
  return move?.status === 'done' ? { move, plan } : { status: 500, message: 'The move failed and everything was put back. Nothing was moved. Try again, and contact support if it happens again.' };
}

/* ── Undo ───────────────────────────────────────────────────── */

/** Why this move cannot be undone, or null. */
async function undoProblem(ctx, move, items) {
  if (move.status !== 'done') return 'This move is not in place, so there is nothing to undo.';
  const classIds = [move.fromClassId, move.toClassId];
  const later = await tenantModel('stream_moves', ctx).findOne({ status: 'done', doneAt: { $gt: move.doneAt }, $or: [{ fromClassId: { $in: classIds } }, { toClassId: { $in: classIds } }] }).lean();
  if (later) return `${later.streamName} was moved after this one. Undo that move first.`;

  const doneMs = Date.parse(move.doneAt), ms = (v) => new Date(v || 0).getTime() || 0;
  const changed = new Set(items.filter(i => i.kind === 'update').map(i => `${i.col}|${i.ref}`)), copies = new Set(items.filter(i => i.kind === 'insert').map(i => `${i.col}|${i.ref}`));
  const since = [];
  const cols = { ...R.STUDENT_ROWS, ...R.STREAM_ROWS, ...R.CLASS_ROWS, students: { label: 'Children' }, streams: { label: 'Streams' }, exams: { label: 'Exams' } };
  for (const [col, rule] of Object.entries(cols)) {
    const rows = await tenantModel(col, ctx).find({ classId: { $in: move.toClassForms } }).select('id createdAt updatedAt').lean();
    const n = rows.filter(r => !changed.has(`${col}|${r._id}`)
      && (copies.has(`${col}|${r.id}`) ? ms(r.updatedAt) > doneMs : !r.createdAt || ms(r.createdAt) > doneMs)).length;
    if (n) since.push(`${rule.label}: ${n}`);
  }
  return since.length ? `New records were saved in ${move.toClassName} after the move, and undoing would lose them (${since.join('; ')}). Contact support.` : null;
}

async function undoMove(ctx, moveId, { userId, userName }) {
  const Moves = tenantModel('stream_moves', ctx);
  const move = await Moves.findOne({ id: moveId }).lean();
  if (!move) return { status: 404, message: 'Move not found.' };
  const items = await tenantModel('stream_move_items', ctx).find({ moveId }).lean();
  const problem = await undoProblem(ctx, move, items);
  if (problem) return { status: 409, message: problem };
  if (items.length !== move.changes) return { status: 409, message: 'The restore copy of this move is not complete, so it cannot be undone here. Contact support.' };

  const of = (kind) => group(items.filter(i => i.kind === kind), i => i.col);
  const changed = () => new MoveError(409, 'Some records were changed after the move, so it cannot be undone here. Nothing was changed. Contact support.');
  let session = null;
  try {
    session = await mongoose.startSession();
    await session.withTransaction(async () => {
      for (const [col, list] of of('update')) {
        const docs = new Map((await tenantModel(col, ctx).find({ _id: { $in: list.map(i => i.ref) } }).session(session).lean()).map(d => [String(d._id), d]));
        const ops = [];
        for (const i of list) {
          const d = docs.get(String(i.ref));
          if (!d) continue;                                             // deleted since: nothing to put back
          if (i.after.some(({ k, v }) => k !== '_v' && !same(d[k], v))) throw changed();
          const $set = Object.fromEntries(i.before.filter(b => !b.missing && b.k !== '_v').map(b => [b.k, b.v]));
          const $unset = Object.fromEntries(i.before.filter(b => b.missing && b.k !== '_v').map(b => [b.k, 1]));
          if (i.after.some(a => a.k === '_v')) $set._v = (d._v || 0) + 1;   // a form open since before must reload
          ops.push({ updateOne: { filter: { _id: i.ref }, timestamps: false, update: { ...(Object.keys($set).length ? { $set } : {}), ...(Object.keys($unset).length ? { $unset } : {}) } } });
        }
        for (const c of chunk(ops, 1000)) await tenantModel(col, ctx).bulkWrite(c, { session });
      }
      for (const [col, list] of of('insert')) await tenantModel(col, ctx).deleteMany({ id: { $in: list.map(i => i.ref) } }, { session });
      for (const [col, list] of of('delete')) await tenantModel(col, ctx).insertMany(list.map(i => i.doc), { session, timestamps: false });
      for (const [col, list] of of('list')) for (const l of list) await tenantModel(col, ctx).updateOne({ _id: l.ref }, { $pull: { [l.field]: l.value } }, { session, timestamps: false });
      if (await tenantModel('students', ctx).countDocuments({ streamId: move.streamId, classId: { $in: move.toClassForms } }).session(session)) throw changed();
      await Moves.updateOne({ id: moveId }, { $set: { status: 'undone', undoneAt: new Date().toISOString(), undoneBy: userId, undoneByName: userName || '' } }, { session });
    }, TX);
  } catch (err) {
    if (err instanceof MoveError) return { status: err.status, message: err.message };
    if (noTransactions(err)) return NO_TX;
    throw err;
  } finally {
    if (session) await session.endSession().catch(() => {});
  }
  return { move: await Moves.findOne({ id: moveId }).lean() };
}

/* ── After a move ───────────────────────────────────────────────
   A register or mark sheet opened before the move still
   names the old class. Saving it would file a child's record in a class
   they have left, so it is refused. Schools with no moves: one lookup. */

/**
 * @param rows [{ studentId, classId, date?, academicYearId? }]. Earlier
 *        years stay with the old class, so corrections there still save.
 * @returns null, or the message to refuse with
 */
async function movedAway(ctx, rows) {
  const classIds = [...new Set((rows || []).map(r => r.classId).filter(Boolean).map(String))];
  if (!classIds.length) return null;
  const moves = await tenantModel('stream_moves', ctx).find({ status: 'done', fromClassForms: { $in: classIds } }).select('fromClassForms studentIds yearStart earlierYearIds').lean();
  if (!moves?.length) return null;
  const hits = new Map();
  for (const r of rows) {
    const m = moves.find(x => x.fromClassForms.includes(String(r.classId)) && x.studentIds.includes(String(r.studentId))
      && !(r.academicYearId && x.earlierYearIds.includes(String(r.academicYearId))) && !(r.date && day(r.date) < x.yearStart));
    if (m) hits.set(String(r.studentId), m);
  }
  if (!hits.size) return null;
  const kids = await tenantModel('students', ctx).find({ id: { $in: [...hits.keys()] } }).select('id classId className').lean();
  const gone = kids.filter(k => !hits.get(k.id).fromClassForms.includes(String(k.classId)));
  if (!gone.length) return null;
  const to = [...new Set(gone.map(k => k.className).filter(Boolean))].join(' and ') || 'another class';
  return `${gone.length === 1 ? 'A child on this page is' : `${gone.length} children on this page are`} now in ${to}. Nothing was saved. Refresh the page and choose ${to}.`;
}

/** A child's edit form opened before the move still holds the old class with the stream that left it. */
async function staleStreamChoice(ctx, { classId, streamId }) {
  if (!classId || !streamId) return null;
  const m = await tenantModel('stream_moves', ctx).findOne({ status: 'done', streamId: String(streamId), fromClassForms: String(classId) }).select('streamName toClassName').lean();
  return m ? `${m.streamName} is now in the class ${m.toClassName}. Nothing was saved. Refresh the page and try again.` : null;
}

module.exports = { planMove, previewMove, publicPlan, runMove, undoMove, undoProblem, findUnknownLinks, movedAway, staleStreamChoice };
