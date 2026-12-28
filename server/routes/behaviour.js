/* ============================================================
   Msingi — /api/behaviour  (Behaviour & Pastoral)
   Sub-routes:
     /api/behaviour/incidents      — incident log
     /api/behaviour/appeals        — appeal log
     /api/behaviour/categories     — school behaviour categories (CRUD)
     /api/behaviour/officer-config — assignable "Behaviour Officer" role
   Plan: standard | RBAC: behaviour:{read,create,update,delete}, OR the
   assigned Behaviour Officer (see behaviourAccess() below) — being
   assigned grants full access regardless of the assignee's base role.
   ============================================================ */
const express = require('express');
const { z }   = require('zod');
const { patchOf } = require('../utils/zod-patch');
const { v4: uuidv4 } = require('uuid');

const { authMiddleware } = require('../middleware/auth');
const { moduleGate }     = require('../middleware/module-gate');
const { rbac, hasExplicitSubGrant } = require('../middleware/rbac');
const { planGate }       = require('../middleware/plan');
const { tenantModel, tenantContext } = require('../utils/tenant-model');
const { hideLeavers } = require('../utils/student-status');
const { teacherIdForms } = require('../utils/teacher-id-forms');
const { ok, created, paginate, parsePagination, E, strParam } = require('../utils/response');
const AuditService = require('../services/audit');
const { notifyGuardiansForStudents } = require('../utils/notify-students');
const email = require('../utils/email');
const { _model } = require('../utils/model');
const { resolveAcademicPeriod } = require('../utils/academic-period');
const { isYearArchived } = require('../utils/archival');
const { getWorkflowConfig, saveWorkflowConfig, resolveStep } = require('../utils/workflow-config');
const { isManagement } = require('../utils/subject-scope');
const { htmlToPdfBufferOrFallback } = require('../utils/html-to-pdf');
const { renderIncidentsReportHtml, renderIncidentsReportPdf } = require('../utils/behaviour-report');
const behaviourReplies = require('../utils/behaviour-replies');
const bp = require('../utils/behaviour-points');
const { createDirectMessage } = require('./messages');

const router = express.Router();
const PLAN   = planGate('behaviour');
const MODGATE = moduleGate('behaviour');

const OFFICER_WORKFLOW_KEY = 'behaviour_officer';

/* Is this user the currently-assigned Behaviour Officer? Reuses the
   same {assigneeType:'role'|'user', assigneeValue} + resolveStep()
   primitive HR/payroll/report-card approval chains already use
   (server/utils/workflow-config.js), rather than the hardcoded
   exams_officer pattern — that one is baked into RBAC checks/arrays
   throughout the codebase and isn't actually school-configurable. */
async function _isBehaviourOfficer(schoolId, ctx, userId) {
  if (!userId) return false;
  const cfg = await getWorkflowConfig(ctx, schoolId, OFFICER_WORKFLOW_KEY);
  const steps = cfg?.steps ?? [];
  for (const step of steps) {
    const candidates = await resolveStep(ctx, schoolId, step);
    if (candidates.some(u => u.id === userId)) return true;
  }
  return false;
}

/* Drop-in replacement for rbac('behaviour', action): the assigned
   Behaviour Officer passes through unconditionally (confirmed with
   the requester — assignment itself grants full access, not just a
   label); everyone else falls through to the normal role_permissions
   check exactly as before. A failure resolving the officer config
   never blocks access — it just skips the bypass and defers to the
   existing rbac check, same fail-safe posture as every other
   best-effort lookup in this codebase. */
function behaviourAccess(action) {
  const fallback = rbac('behaviour', action);
  return async (req, res, next) => {
    try {
      const { schoolId, userId } = req.jwtUser || {};
      if (schoolId && userId && await _isBehaviourOfficer(schoolId, tenantContext(req), userId)) {
        return next();
      }
    } catch (err) {
      console.error('[behaviour] officer-access check failed, falling back to role_permissions:', err.message);
    }
    return fallback(req, res, next);
  };
}

/* ── Validation schemas ─────────────────────────────────────── */
const IncidentSchema = z.object({
  studentId:    z.string().min(1),
  studentName:  z.string().max(200).optional(), // denormalized display name, same convention as category/itemLabel below
  classId:      z.string().optional(),
  reportedBy:   z.string().optional(),          // userId of reporter; overridden by JWT
  categoryId:   z.string().optional(),
  category:     z.string().max(100).optional(), // denormalized category name for display, same convention as library loans' bookTitle
  itemId:       z.string().optional(),           // the specific item within the category that was awarded
  itemLabel:    z.string().max(200).optional(),   // denormalized item label, same convention as category above
  // Where it happened (2026-11-12): parents asked "which homework?". Optional;
  // subjectName is re-resolved server-side from subjectId on create/update.
  subjectId:    z.string().max(100).optional(),
  subjectName:  z.string().max(150).optional(),
  academicYearId: z.string().optional(),
  termId:       z.string().optional(),
  type:         z.enum(['merit', 'demerit', 'neutral']).default('demerit'),
  severity:     z.enum(['low', 'medium', 'high', 'critical']).optional(),
  title:        z.string().min(1).max(200),
  description:  z.string().max(3000).optional(),
  points:       z.number().int().min(-100).max(100).default(0),
  date:         z.string().optional(),          // ISO date; defaults to today
  location:     z.string().max(100).optional(),
  witnesses:    z.array(z.string()).optional(),  // userIds
  action:       z.string().max(1000).optional(), // action taken
  note:         z.string().max(1000).optional(), // teacher note on incident
  detention:    z.boolean().default(false),
  detentionDate: z.string().optional(),
  parentNotified: z.boolean().default(false),
  status:       z.enum(['open', 'resolved', 'escalated', 'appealed']).default('open'),
});

const AppealSchema = z.object({
  incidentId:   z.string().min(1),
  studentId:    z.string().min(1),
  studentName:  z.string().max(200).optional(), // denormalized display name — backfilled from the incident if the caller doesn't send one
  reason:       z.string().min(1).max(3000),
  submittedBy:  z.string().optional(),
  outcome:      z.enum(['pending', 'upheld', 'overturned', 'partial']).default('pending'),
  reviewedBy:   z.string().optional(),
  reviewNotes:  z.string().max(3000).optional(),
  reviewedAt:   z.string().optional(),
});

/* A category is a named grouping (e.g. "Classroom & Academic") that
   holds its own list of items — each item is a specific, individually
   named behaviour with its own points value and its own merit/demerit
   direction (a category is not itself "merit" or "demerit"; its items
   are, one at a time). Fully school-editable at both levels: schools
   add/edit/delete items within a category, and add/edit/delete whole
   categories. Points are stored as positive magnitudes on the item —
   the sign is applied by the item's own direction. */
const CategoryItemSchema = z.object({
  id:          z.string().optional(), // assigned server-side for new items
  label:       z.string().min(1).max(200).trim(),
  direction:   z.enum(['merit', 'demerit']),
  points:      z.number().int().min(0).max(100),
  description: z.string().max(500).optional(),
});

const CategorySchema = z.object({
  name:        z.string().min(1).max(150).trim(),
  description: z.string().max(500).optional(),
  colour:      z.string().optional(),
  isActive:    z.boolean().default(true),
  items:       z.array(CategoryItemSchema).max(80).default([]),
});

/* Seed data — the full St. Austin's Academy Behaviour Point System v2
   item set (Sections 5–12), restored verbatim with its original point
   values as the default a new school starts from. Every item remains
   fully editable/deletable per school, and schools may add further
   items or entire categories on top of this default set. */
const _mi = (label, points) => ({ label, direction: 'merit', points });
const _di = (label, points) => ({ label, direction: 'demerit', points });

const DEFAULT_CATEGORIES = [
  {
    name: 'Classroom & Academic',
    description: 'Academic engagement, homework, and classroom conduct.',
    items: [
      _mi('Outstanding contribution to class discussion', 2),
      _mi('Full and focused engagement throughout the lesson', 1),
      _mi('Exceptional quality of written or practical work', 3),
      _mi('Consistent homework completion over a full week', 2),
      _mi('Helping a peer understand a concept without being asked', 2),
      _mi('Creative or innovative approach to a task or project', 3),
      _mi('Taking intellectual risk — answering a challenge question', 2),
      _mi('Outstanding Global Perspectives research or presentation', 4),
      _mi('Achieving a personal best in a class assessment', 3),
      _mi('Demonstrating Cambridge learner attributes in project work', 2),
      _mi('Submitting work ahead of deadline, well-presented', 1),
      _mi('Asking a deep, enquiry-based question in class', 1),
      _di('Arriving late to class without a valid reason', 1),
      _di('Unprepared for lesson (no books, equipment)', 1),
      _di('Off-task, disengaged, or disrupting others', 2),
      _di('Eating or drinking in class without permission', 1),
      _di('Leaving class without permission', 2),
      _di('Incomplete homework (first instance)', 1),
      _di('Persistent refusal to engage in learning', 3),
      _di('Writing on or defacing school materials', 2),
      _di('Academic dishonesty (copying, plagiarism)', 5),
      _di('Cheating in a formal test or exam', 8),
    ],
  },
  {
    name: 'Corridors, Common Areas & Transitions',
    description: 'Movement between lessons and behaviour in shared building spaces.',
    items: [
      _mi('Holding door open or assisting a staff member without being asked', 2),
      _mi('Picking up litter without being asked', 2),
      _mi('Representing SAA with pride and courtesy to a visitor', 3),
      _mi('Maintaining calm, purposeful movement between lessons', 1),
      _mi('Supporting a peer who appears upset or lost', 3),
      _mi('Reporting a safety hazard or concern to a staff member', 2),
      _di('Running in corridors or stairwells', 1),
      _di('Shouting, excessive noise in corridors', 1),
      _di('Pushing, jostling, or rough play in corridors', 2),
      _di('Loitering in restricted areas without permission', 1),
      _di('Littering in corridors, stairwells or open areas', 2),
      _di('Defacing walls, doors or noticeboards', 4),
      _di('Vandalism of school property', 8),
      _di('Entering out-of-bounds or restricted areas', 2),
    ],
  },
  {
    name: 'Sports, PE & Extracurricular',
    description: 'Sports field, PE lessons, and extracurricular club activity.',
    items: [
      _mi('Demonstrating sportsmanship, fair play and encouragement to teammates', 3),
      _mi('Outstanding effort in PE — showing determination beyond ability level', 2),
      _mi('Representing the school in a sports competition', 5),
      _mi('Scoring a notable achievement in inter-school competition', 4),
      _mi('Leading a warm-up, team activity, or drill when invited', 2),
      _mi('Consistently attending and contributing to an extracurricular club', 2),
      _mi('Organising or helping to run a school event or club activity', 4),
      _mi('Supporting a teammate who is struggling during activity', 2),
      _mi('Mentoring a junior student in a sport or activity (KS5)', 4),
      _di('Repeated failure to bring PE kit without valid reason', 2),
      _di('Unsportsmanlike conduct — taunting, mocking peers', 3),
      _di('Dangerous play — deliberately fouling or rough play', 4),
      _di('Refusing to follow coach or teacher instructions during activity', 3),
      _di('Causing deliberate injury to another student during activity', 8),
      _di('Leaving the school premises during an extracurricular activity without permission', 5),
      _di('Using a sports field or equipment dangerously without supervision', 2),
      _di('Abusing or damaging sports equipment', 4),
    ],
  },
  {
    name: 'Interpersonal Relationships',
    description: 'Conduct and character in relationships with peers and staff.',
    items: [
      _mi('Resolving a disagreement calmly and respectfully without staff intervention', 3),
      _mi('Standing up for a peer who is being excluded or treated unfairly', 4),
      _mi('Welcoming and supporting a new student', 3),
      _mi('Showing consistent kindness and consideration across the week', 2),
      _mi('Proactively reporting a safeguarding or welfare concern for a peer', 3),
      _mi('Acting as peer mentor or tutor for a younger or struggling student', 4),
      _mi('Treating all members of staff and visitors with consistent courtesy', 2),
      _mi('Contributing positively to a group project, supporting all team members', 2),
      _mi('Demonstrating empathy during a personal or community difficulty', 3),
      _di('Rude, dismissive or disrespectful language to a peer', 2),
      _di('Rude, dismissive or disrespectful language to a staff member', 4),
      _di('Deliberate exclusion or social isolation of a peer', 3),
      _di('Low-level verbal bullying (name-calling, mockery)', 4),
      _di('Sustained or repeated bullying (verbal, social, relational)', 10),
      _di('Physical aggression (pushing, shoving — not causing injury)', 5),
      _di('Physical assault causing injury', 15),
      _di('Threatening behaviour or intimidation', 10),
      _di('Cyberbullying or online harassment of a peer', 10),
      _di('Public display of romantic affection', 2),
      _di('Discrimination based on race, gender, religion, or background', 15),
      _di('Theft from a peer or the school', 10),
    ],
  },
  {
    name: 'School Rules, Safety & Property',
    description: 'Attendance, punctuality, uniform, and school property.',
    items: [
      _mi('Full term of 100% punctuality (no late arrivals)', 5),
      _mi('Consistent, exemplary uniform standard over a full term', 3),
      _mi('Reporting a safety hazard or damaged property immediately', 2),
      _mi('Looking after and returning borrowed school equipment in excellent condition', 2),
      _mi('Perfect attendance for a full term', 5),
      _mi('Representing SAA with outstanding conduct on an off-site trip', 4),
      _mi('Showing care for shared spaces — clearing tables, returning chairs', 1),
      _mi('Helping to set up or clear away for a school event', 3),
      _di('Arriving late to school without valid reason or communication', 1),
      _di('Unauthorised absence from school', 3),
      _di('Uniform non-compliance (minor — untucked shirt, wrong shoes)', 1),
      _di('Persistent uniform non-compliance after prior warnings', 3),
      _di('Chewing gum on school premises', 1),
      _di('Littering on school grounds', 2),
      _di('Using a mobile phone during class time (KS3/4)', 2),
      _di('Using a mobile phone during class (KS5 — after warning)', 1),
      _di('Bringing a prohibited item to school', 4),
      _di('Misuse of school digital platforms or school internet', 4),
      _di('Leaving school premises without an authorised exit slip', 3),
      _di('Running in or around the school building', 1),
      _di('Playing in wet or hazardous conditions on the field', 2),
      _di('Substance use (alcohol, cigarettes, vaping) on premises', 15),
      _di('Possession of dangerous items or weapons', 15),
    ],
  },
  {
    name: 'Dining Hall & Shared Spaces',
    description: 'Dining hall, tuck shop, and other shared spaces.',
    items: [
      _mi('Queuing patiently and allowing younger students to go first', 2),
      _mi('Clearing table, returning tray and leaving area tidy without being asked', 2),
      _mi('Polite and patient when speaking to dining staff', 1),
      _mi('Assisting a student who has difficulty carrying food or accessing the queue', 2),
      _di('Queue jumping or aggressive queuing behaviour', 2),
      _di('Eating or drinking in class or corridors', 1),
      _di('Leaving dining area untidy deliberately', 2),
      _di('Wasting food deliberately', 1),
      _di('Ordering food from outside school without SLT permission', 2),
      _di('Talking to or soliciting from strangers or visitors at the gate', 3),
    ],
  },
  {
    name: 'Digital Citizenship & Technology',
    description: 'Responsible and irresponsible use of school and personal technology.',
    items: [
      _mi('Using school platforms responsibly and helping a peer navigate them', 2),
      _mi('Citing AI tools or online sources correctly and transparently in work', 2),
      _mi('Reporting inappropriate digital content or cyberbullying to a staff member', 3),
      _mi('Producing a creative digital project beyond minimum requirements', 3),
      _mi('Demonstrating responsible use of technology during a class project', 2),
      _di('Using personal device for non-academic purposes during lessons', 2),
      _di('Accessing inappropriate websites on school network', 4),
      _di('Recording staff or students without consent on personal device', 5),
      _di("Sharing another student's image or video without consent (online)", 8),
      _di('Cyberbullying (also listed under Interpersonal Relationships)', 10),
      _di("Intentionally bypassing the school's internet filter or firewall", 5),
      _di('Using AI tools dishonestly to submit unacknowledged AI-generated work', 5),
    ],
  },
  {
    name: 'Leadership & Community Service',
    description: 'Merit-only — the highest expressions of school and community contribution. There is no demerit side; a voluntary role simply goes unearned if not fulfilled.',
    items: [
      _mi('Elected or appointed to a school leadership role (Head Boy/Girl, House Captain, Council)', 10),
      _mi('Organising or leading a successful school event or charity initiative', 6),
      _mi('Completing a structured community service project', 8),
      _mi('Leading a presentation at assembly or school event', 4),
      _mi('Serving as a Student Ambassador or school tour guide for visitors', 4),
      _mi('Contributing to the school newsletter, magazine or social media responsibly', 3),
      _mi('Achieving a notable result in a national or international competition', 8),
      _mi('Completing the term as a Sixth Form Peer Mentor (KS5)', 6),
      _mi('Initiating an environmental or sustainability project', 6),
    ],
  },
];

/* Auto-provisions the default category+item set the first time a
   school has none — idempotent (only inserts when the count is
   genuinely zero), same "seed once, then fully hands-off" posture as
   demo data $setOnInsert patterns elsewhere. A school that deletes
   down to zero categories on purpose will get them reseeded on next
   read; that's an acceptable edge case for a picker catalogue, not a
   data-loss risk since categories/items carry no incident history
   themselves (incidents copy the label/points they used at the time). */
async function _ensureDefaultCategories(schoolId, ctx, userId) {
  const Categories = tenantModel('behaviour_categories', ctx);
  const existing = await Categories.find({ schoolId }).select('id name items').lean();

  if (existing.length === 0) {
    await Categories.insertMany(DEFAULT_CATEGORIES.map(c => ({
      ...c,
      items: c.items.map(it => ({ ...it, id: uuidv4() })),
      id: uuidv4(), schoolId, isActive: true, createdBy: userId || 'system', updatedBy: userId || 'system',
    })));
    return;
  }

  // A school with SOME categories already (even just one custom one) has
  // opted out of the bulk auto-seed above by definition — deliberate,
  // don't inject the other 7 defaults on top of a customized catalogue.
  // But a category that matches a default's NAME and has zero items is a
  // different case: a school seeded before the BPS v2 item-set restore
  // (commit e0e4964, when the default set was a flattened placeholder
  // with no items) is stuck with an empty picker under that name
  // forever, since this function never looked past "does the collection
  // have any docs at all." Repaired one level deeper, same "an empty
  // picker catalogue gets reseeded on next read" reasoning as above —
  // items carry no incident history (incidents copy the label/points
  // they used at the time), so backfilling is safe.
  const defaultsByName = new Map(DEFAULT_CATEGORIES.map(c => [c.name, c]));
  const repairs = existing
    .filter(cat => defaultsByName.has(cat.name) && (!Array.isArray(cat.items) || cat.items.length === 0))
    .map(cat => Categories.updateOne(
      { id: cat.id, schoolId },
      { $set: {
        items:     defaultsByName.get(cat.name).items.map(it => ({ ...it, id: uuidv4() })),
        updatedAt: new Date().toISOString(),
        updatedBy: userId || 'system',
      } }
    ));
  if (repairs.length) await Promise.all(repairs);
}

function _validate(schema, data) {
  const r = schema.safeParse(data);
  if (!r.success) return { error: r.error.issues.map(i => ({ field: i.path.join('.'), message: i.message })) };
  return { data: r.data };
}

/* ══════════════════════════════════════════════════════════════
   INCIDENTS
   ══════════════════════════════════════════════════════════════ */

router.get('/incidents', authMiddleware, PLAN, MODGATE, behaviourAccess('read'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const { page, limit, skip } = parsePagination(req.query);

    // Deleted incidents (soft delete) are not part of the record (v5.276.0).
    const filter = { schoolId, $and: [bp.NOT_DELETED] };
    const _sid   = strParam(req.query.studentId);
    const _cid   = strParam(req.query.classId);
    const _strmId = strParam(req.query.streamId);
    const _typ = strParam(req.query.type);
    const _st  = strParam(req.query.status);
    const _sev = strParam(req.query.severity);
    const _cat = strParam(req.query.categoryId);
    if (_sid) filter.studentId  = _sid;
    if (_cid) filter.classId    = _cid;
    if (_typ) filter.type       = _typ;
    if (_st)  filter.status     = _st;
    if (_sev) filter.severity   = _sev;
    if (_cat) filter.categoryId = _cat;
    if (req.query.detention === 'true') filter.detention = true;

    const _df = strParam(req.query.dateFrom);
    const _dt = strParam(req.query.dateTo);
    if (_df || _dt) {
      filter.date = {};
      if (_df) filter.date.$gte = _df;
      if (_dt) filter.date.$lte = _dt;
    }

    if (req.query.search) {
      const rx = new RegExp(req.query.search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      filter.$or = [{ title: rx }, { description: rx }];
    }

    // behaviour_incidents has no streamId of its own — resolve the
    // stream's current roster instead, same join the PDF export below uses.
    if (_strmId) {
      const streamStudentIds = await tenantModel('students', tenantContext(req)).distinct('id', { schoolId, streamId: _strmId });
      filter.studentId = filter.studentId ? filter.studentId : { $in: streamStudentIds };
    }
    await _applyHouseFilter(filter, tenantContext(req), schoolId, strParam(req.query.houseId));
    await hideLeavers(tenantContext(req), schoolId, filter, { dateTo: _dt });

    const Incidents = tenantModel('behaviour_incidents', tenantContext(req));
    const [docs, total] = await Promise.all([
      Incidents.find(filter).sort({ date: -1, createdAt: -1 }).skip(skip).limit(limit).select('-__v').lean(),
      Incidents.countDocuments(filter)
    ]);

    // Reported directly: show who recorded each incident, not just what
    // happened — one lookup for the whole page, not one per row.
    // reportedBy, else createdBy (older/seeded rows carry only createdBy —
    // parents already saw a name for those while staff saw "—"); matched by
    // `id` or `_id`, same as utils/behaviour-replies.js.
    const reporterIds = [...new Set(docs.map(behaviourReplies.loggerOf).filter(Boolean))];
    const reporterDocs = reporterIds.length
      ? await tenantModel('users', tenantContext(req)).find({ schoolId, ...behaviourReplies.byUserIds(reporterIds) }).select('id name role').lean()
      : [];
    const reporterMap = Object.fromEntries(reporterDocs.map(u => [behaviourReplies.userKey(u), { name: u.name, role: u.role }]));
    // Parent replies on each row (count, and unread for this user) — one
    // query for the page; see utils/behaviour-replies.js.
    const replies = await behaviourReplies.replyCounts(tenantContext(req), schoolId, docs.map(d => d.id), { viewerId: req.jwtUser.userId })
      .catch(() => ({}));
    // Older and seeded incidents were saved without studentName (only new
    // ones are backfilled on create), so lists showed the raw id, e.g.
    // "std_demo_6". Fill it at read time from the student record — one
    // query per page, stored incidents untouched.
    const unnamed = [...new Set(docs.filter(d => !d.studentName && d.studentId).map(d => d.studentId))];
    const nameDocs = unnamed.length
      ? await tenantModel('students', tenantContext(req)).find({ schoolId, id: { $in: unnamed } }).select('id firstName lastName').lean()
      : [];
    const nameMap = Object.fromEntries(nameDocs.map(s => [s.id, `${s.firstName ?? ''} ${s.lastName ?? ''}`.trim()]));
    const docsWithReporter = docs.map(d => ({
      ...d,
      studentName: d.studentName || nameMap[d.studentId] || d.studentName,
      reportedByName: reporterMap[behaviourReplies.loggerOf(d)]?.name || null,
      reportedByRole: reporterMap[behaviourReplies.loggerOf(d)]?.role || null,
      replyCount: replies[d.id]?.count || 0,
      unreadReplies: replies[d.id]?.unread || 0,
    }));

    return ok(res, docsWithReporter, paginate(page, limit, total));
  } catch (err) { console.error('[behaviour/incidents GET]', err); return E.serverError(res); }
});

/* Governance Spec §2 — a points reset never touches incident history;
   it just moves the floor the running total is computed from. Shared
   by /incidents/summary and /points-reset/latest so both surfaces
   (student totals, house totals) agree on the same floor. */
/* House filter (v5.276.0): incidents have no house of their own — it is the
   student's (students.houseId, or the legacy `house` field). Narrows
   `filter.studentId` to that house's students, combining with any student or
   stream narrowing already applied. houseId 'none' = students with no house.
   Returns the house's display name for report labels. */
async function _applyHouseFilter(filter, ctx, schoolId, houseId) {
  if (!houseId) return null;
  const houseFilter = houseId === 'none'
    ? { $and: [{ $or: [{ houseId: null }, { houseId: { $exists: false } }, { houseId: '' }] }, { $or: [{ house: null }, { house: { $exists: false } }, { house: '' }] }] }
    : { $or: [{ houseId }, { house: houseId }] };
  const ids = await tenantModel('students', ctx).distinct('id', { schoolId, ...houseFilter });
  const current = filter.studentId;
  if (typeof current === 'string') filter.studentId = ids.includes(current) ? current : { $in: [] };
  else if (current && Array.isArray(current.$in)) filter.studentId = { $in: current.$in.filter(id => ids.includes(id)) };
  else filter.studentId = { $in: ids };
  if (houseId === 'none') return 'No house';
  const school = await _model('schools').findOne({ id: schoolId }, { houses: 1 }).lean().catch(() => null);
  const h = (school?.houses || []).find(x => (x.id ?? x.name) === houseId);
  return h?.name || houseId;
}

async function _lastResetDate(schoolId, ctx) {
  const lastReset = await tenantModel('behaviour_points_resets', ctx)
    .find({ schoolId }).sort({ resetAt: -1 }).limit(1).lean();
  return lastReset[0]?.resetAt ?? null;
}

/* GET /api/behaviour/points-reset/latest — the date HousesTab and any
   other all-time client-side aggregation should filter from, so house
   points follow the same yearly cycle as individual student totals
   instead of accumulating forever. */
router.get('/points-reset/latest', authMiddleware, PLAN, MODGATE, behaviourAccess('read'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const resetAt = await _lastResetDate(schoolId, tenantContext(req));
    return ok(res, { resetAt });
  } catch (err) { console.error('[behaviour/points-reset/latest GET]', err); return E.serverError(res); }
});

/* GET /api/behaviour/totals (v5.276.0) — the numbers the Overview and Houses tabs show,
   computed here over EVERY incident (they used to add up only the newest 200 the list
   endpoint returns). allTime: every incident; sinceReset: since the latest points
   reset (house standings use this, like student totals). Deleted incidents excluded;
   merit +, demerit − whatever sign was stored. */
router.get('/totals', authMiddleware, PLAN, MODGATE, behaviourAccess('read'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const ctx = tenantContext(req);
    const [incidents, resetDay, school] = await Promise.all([
      tenantModel('behaviour_incidents', ctx).find({ schoolId, $and: [bp.NOT_DELETED] }).select('studentId type points date').lean(),
      bp.lastResetDay(ctx, schoolId),
      _model('schools').findOne({ id: schoolId }, { houses: 1 }).lean().catch(() => null),
    ]);
    const sinceReset = resetDay ? incidents.filter(i => i.date && String(i.date).slice(0, 10) >= resetDay) : incidents;
    return ok(res, {
      allTime: bp.totalsOf(incidents),
      sinceReset: bp.totalsOf(sinceReset),
      resetAt: resetDay,
      houses: await bp.houseStandings(ctx, schoolId, sinceReset, school?.houses || []),
    });
  } catch (err) { console.error('[behaviour/totals]', err); return E.serverError(res); }
});

router.get('/incidents/summary', authMiddleware, PLAN, MODGATE, behaviourAccess('read'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const filter = { schoolId, $and: [bp.NOT_DELETED] };   // deleted incidents don't count (v5.276.0)
    if (req.query.studentId) filter.studentId = req.query.studentId;
    if (req.query.classId)   filter.classId   = req.query.classId;
    if (req.query.dateFrom || req.query.dateTo) {
      filter.date = {};
      if (req.query.dateFrom) filter.date.$gte = req.query.dateFrom;
      if (req.query.dateTo)   filter.date.$lte = req.query.dateTo;
    } else {
      const resetAt = await _lastResetDate(schoolId, tenantContext(req));
      if (resetAt) filter.date = { $gte: resetAt.slice(0, 10) };
    }
    await hideLeavers(tenantContext(req), schoolId, filter, { dateTo: strParam(req.query.dateTo) });

    const Incidents = tenantModel('behaviour_incidents', tenantContext(req));
    const summary = await Incidents.aggregate([
      { $match: filter },
      { $group: {
        _id:         '$studentId',
        /* Denormalised display name — the log already stores it, and without
           it every roll-up row on the phone reads "Student". The web console
           joins against the full student list instead; the phone should not
           have to download the school roll just to print a name. */
        studentName: { $first: '$studentName' },
        merits:   { $sum: { $cond: [{ $eq: ['$type', 'merit'] }, 1, 0] } },
        demerits: { $sum: { $cond: [{ $eq: ['$type', 'demerit'] }, 1, 0] } },
        // Signed by type (merit +, demerit −), the same rule as every other total (v5.276.0).
        points:   { $sum: { $switch: {
          branches: [
            { case: { $eq: ['$type', 'merit'] },   then: { $abs: { $ifNull: ['$points', 0] } } },
            { case: { $eq: ['$type', 'demerit'] }, then: { $multiply: [-1, { $abs: { $ifNull: ['$points', 0] } }] } },
          ],
          default: { $ifNull: ['$points', 0] },
        } } },
        total:    { $sum: 1 },
      }},
      { $sort: { points: -1 } }
    ]);
    return ok(res, summary);
  } catch (err) { console.error('[behaviour/incidents/summary]', err); return E.serverError(res); }
});

/* GET /api/behaviour/incidents/export-pdf — filterable incident-log PDF
   for school leadership, with a per-staff "who logged what" tally —
   the whole point of the request: not just a copy of the on-screen
   list, but a way to see how each staff member is actually using the
   module. Registered here, BEFORE GET /incidents/:id, on purpose — the
   same Express registration-order reasoning report-cards.js's own
   /bulk-pdf comment documents (id='export-pdf' would otherwise be
   swallowed as a snapshot id, 404, before this handler is ever
   reached).

   Management-only (not the Behaviour Officer bypass behaviourAccess()
   grants everywhere else in this file) — auditing how OTHER staff use
   the module is a leadership/oversight action, a different scope than
   the Officer's day-to-day job of operating it. Same posture as
   report-cards.js's bulk-pdf gate ("Bulk report downloads are for
   school management"). */
router.get('/incidents/export-pdf', authMiddleware, PLAN, MODGATE, rbac('behaviour', 'read'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    // discipline_committee gets full behaviour:RCUD by default
    // (server/utils/repairPermissions.js) specifically because it's the
    // school's designated behaviour-oversight role — same leadership
    // posture as isManagement() here, just scoped to this one module
    // rather than the whole school.
    // v5.279.0: leadership by role, or "Export Incident Log" ticked under Behaviour (strict).
    if (!isManagement(req) && req.jwtUser.role !== 'discipline_committee'
        && !(await hasExplicitSubGrant(req, 'behaviour', 'export', 'read'))) {
      return E.forbidden(res, 'Needs a leadership role, or View on Behaviour → Export Incident Log.');
    }

    const ctx = tenantContext(req);
    const filter = { schoolId, $and: [bp.NOT_DELETED] };   // deleted incidents excluded (v5.276.0)
    const _cid = strParam(req.query.classId);
    const _sid = strParam(req.query.streamId);
    const _typ = strParam(req.query.type);
    const _st  = strParam(req.query.status);
    const _sev = strParam(req.query.severity);
    const _cat = strParam(req.query.categoryId);
    if (_cid) filter.classId    = _cid;
    if (_typ) filter.type       = _typ;
    if (_st)  filter.status     = _st;
    if (_sev) filter.severity   = _sev;
    if (_cat) filter.categoryId = _cat;

    const _df = strParam(req.query.dateFrom);
    const _dt = strParam(req.query.dateTo);
    if (_df || _dt) {
      filter.date = {};
      if (_df) filter.date.$gte = _df;
      if (_dt) filter.date.$lte = _dt;
    }

    // behaviour_incidents has no streamId of its own (see IncidentSchema)
    // — resolve the stream's CURRENT roster instead, same "join through
    // students, don't trust a denormalized/stale field" posture used
    // elsewhere in this codebase for stream-scoped exports.
    let streamName = null;
    if (_sid) {
      const streamStudentIds = await tenantModel('students', ctx).distinct('id', { schoolId, streamId: _sid });
      filter.studentId = { $in: streamStudentIds };
      const streamDoc = await tenantModel('streams', ctx).findOne({ schoolId, id: _sid }).select('name').lean();
      streamName = streamDoc?.name || null;
    }

    let className = null;
    if (_cid) {
      const classDoc = await tenantModel('classes', ctx).findOne({ schoolId, id: _cid }).select('name').lean();
      className = classDoc?.name || null;
    }
    const houseName = await _applyHouseFilter(filter, ctx, schoolId, strParam(req.query.houseId));
    await hideLeavers(ctx, schoolId, filter, { dateTo: _dt });

    // Capped, not paginated — this is a single downloadable document, not
    // an infinite-scroll list. 3000 rows comfortably covers a full term
    // for any real school; a request that would exceed it should narrow
    // by class/stream/date instead of silently truncating without notice.
    const EXPORT_LIMIT = 3000;
    // Totals, staff activity and house standings cover EVERY matching incident
    // (v5.276.0); only the row listing is capped. Before, all of them were worked
    // out from the capped rows, so an export over 3000 silently lost points.
    const Incidents = tenantModel('behaviour_incidents', ctx);
    const everything = await Incidents.find(filter).sort({ date: -1, createdAt: -1 })
      .select('id studentId type points reportedBy createdBy').lean();
    const incidents = await Incidents.find(filter).sort({ date: -1, createdAt: -1 }).limit(EXPORT_LIMIT).select('-__v').lean();

    const [reporterDocs, classDocs, school, requester] = await Promise.all([
      (() => {
        const reporterIds = [...new Set(everything.map(behaviourReplies.loggerOf).filter(Boolean))];
        return reporterIds.length
          ? tenantModel('users', ctx).find({ schoolId, ...behaviourReplies.byUserIds(reporterIds) }).select('id name role').lean()
          : [];
      })(),
      (() => {
        const classIds = [...new Set(incidents.map(i => i.classId).filter(Boolean))];
        return classIds.length
          ? tenantModel('classes', ctx).find({ schoolId, id: { $in: classIds } }).select('id name').lean()
          : [];
      })(),
      _model('schools').findOne({ id: schoolId }, { name: 1, logoUrl: 1, houses: 1 }).lean().catch(() => null),
      tenantModel('users', ctx).findOne({ schoolId, id: userId }).select('name').lean().catch(() => null),
    ]);
    const reporterMap  = Object.fromEntries(reporterDocs.map(u => [behaviourReplies.userKey(u), { name: u.name, role: u.role }]));
    const classNameMap = Object.fromEntries(classDocs.map(c => [c.id, c.name]));

    const staffActivity = {};
    for (const inc of everything) {
      const key = behaviourReplies.loggerOf(inc) || '__unattributed__';
      if (!staffActivity[key]) {
        staffActivity[key] = {
          name: reporterMap[key]?.name || (key === '__unattributed__' ? 'Unattributed' : key),
          role: reporterMap[key]?.role || '',
          total: 0, merits: 0, demerits: 0, points: 0,
        };
      }
      const row = staffActivity[key];
      row.total += 1;
      if (inc.type === 'merit')   row.merits   += 1;
      if (inc.type === 'demerit') row.demerits += 1;
      row.points += bp.signedPoints(inc);
    }
    const staffRows = Object.values(staffActivity).sort((a, b) => b.total - a.total);
    const totals = bp.totalsOf(everything);
    const allHouseRows = await bp.houseStandings(ctx, schoolId, everything, school?.houses || []);
    // With a house filter, the house table shows that house only (not zero rows for the rest).
    const _hid = strParam(req.query.houseId);
    const houseRows = _hid
      ? allHouseRows.filter(r => (_hid === 'none' ? !r.houseId : r.houseId === _hid))
      : allHouseRows;

    const baseScope = _sid ? `${className || 'Class'} · ${streamName || 'Stream'}`
      : _cid ? (className || 'Class')
      : 'Whole School';
    const scopeLabel = houseName ? `${baseScope} · House: ${houseName}` : baseScope;

    const reportData = {
      school, scopeLabel, dateFrom: _df, dateTo: _dt,
      incidents, classNameMap, reporterMap, staffRows,
      totals, houseRows,
      totalIncidents: everything.length,   // > incidents.length when the row list was capped
      generatedByName: requester?.name || null,
    };
    const html = renderIncidentsReportHtml(reportData);
    const pdf = await htmlToPdfBufferOrFallback(html, () => renderIncidentsReportPdf(reportData));

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="behaviour-incidents-${new Date().toISOString().slice(0, 10)}.pdf"`);
    res.setHeader('Content-Length', pdf.length);
    res.send(pdf);
  } catch (err) { console.error('[behaviour/incidents/export-pdf]', err); return E.serverError(res); }
});

router.get('/incidents/:id', authMiddleware, PLAN, MODGATE, behaviourAccess('read'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const doc = await tenantModel('behaviour_incidents', tenantContext(req)).findOne({ id: req.params.id, schoolId }).select('-__v').lean();
    if (!doc) return E.notFound(res, 'Incident not found');
    return ok(res, doc);
  } catch (err) { console.error('[behaviour/incidents GET/:id]', err); return E.serverError(res); }
});

router.post('/incidents', authMiddleware, PLAN, MODGATE, behaviourAccess('create'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const { data, error } = _validate(IncidentSchema, req.body);
    if (error) return E.validation(res, error);
    // A merit always adds and a demerit always subtracts, whatever sign was typed (v5.276.0).
    data.points = bp.normalisedPoints(data.type, data.points);

    const period = await resolveAcademicPeriod(schoolId, tenantContext(req), { academicYearId: data.academicYearId, termId: data.termId });
    if (period.error) return E.badRequest(res, period.error);
    data.academicYearId = period.academicYearId;
    data.termId          = period.termId;

    // Server-side resolve, never trust the client for these — the caller
    // (AwardTab.jsx) never sends classId at all today, and studentName is
    // only sometimes supplied. A missing studentName is exactly what makes
    // the Serious Incidents panel fall back to showing raw studentIds; a
    // missing classId is exactly what makes the Dashboard's behaviour
    // heatmap group everything under "Unknown Class". Resolving both here,
    // from the student's own current record, closes the gap for every
    // future incident regardless of what the client sends.
    const student = await tenantModel('students', tenantContext(req))
      .findOne({ id: data.studentId, schoolId }).select('firstName lastName classId').lean();
    if (student) {
      if (!data.studentName) data.studentName = `${student.firstName} ${student.lastName}`.trim();
      data.classId = student.classId || data.classId;
    }
    await _resolveSubjectName(req, data);

    const doc = await tenantModel('behaviour_incidents', tenantContext(req)).create({
      ...data,
      id:          uuidv4(),
      schoolId,
      reportedBy:  userId,
      date:        data.date || new Date().toISOString().slice(0, 10),
      createdBy:   userId,
      updatedBy:   userId,
    });
    const plain = doc.toObject ? doc.toObject() : doc;

    _notifyGuardians(req, plain).catch(err => console.error('[behaviour/incidents notify]', err));

    return created(res, plain);
  } catch (err) { console.error('[behaviour/incidents POST]', err); return E.serverError(res); }
});

/* Notify the incident's student's parent(s)/guardian(s) — school-configured
   channel + frequency (Governance-style: reuses the same real dispatch
   mechanism every future event wires into, not a bespoke one-off). */
async function _notifyGuardians(req, incident) {
  const { schoolId } = req.jwtUser;
  const ctx = tenantContext(req);

  const [student, school] = await Promise.all([
    tenantModel('students', ctx).findOne({ id: incident.studentId, schoolId }).select('firstName lastName').lean(),
    _model('schools').findOne({ id: schoolId }).select('name systemEmail').lean(),
  ]);
  if (!student) return;
  const studentName = `${student.firstName} ${student.lastName}`;
  const schoolName  = school?.name || '';
  const schoolEmail = school?.systemEmail || '';

  await notifyGuardiansForStudents({
    ctx, schoolId, eventKey: 'behaviour_incident',
    items: [{
      studentId: incident.studentId,
      inAppSubject: `Student Wellbeing & Behaviour Record — ${studentName}`,
      inAppBody:    `${incident.type} — ${incident.title}${incident.description ? `: ${incident.description}` : ''}`,
      emailDigestSubject: `Student Wellbeing & Behaviour Record — ${studentName}`,
      emailDigestBody:    `${incident.type}: ${incident.title}`,
      sendEmail: (recipient) => email.sendBehaviourIncidentAlert({
        recipientName: recipient.name, recipientEmail: recipient.email,
        studentName, type: incident.type, title: incident.title,
        description: incident.description, points: incident.points,
        schoolName, schoolEmail, schoolId,
      }),
    }],
  });
}

router.put('/incidents/:id', authMiddleware, PLAN, MODGATE, behaviourAccess('update'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const { data, error } = _validate(patchOf(IncidentSchema), req.body);
    if (error) return E.validation(res, error);
    delete data.schoolId; delete data.id;

    const Incidents = tenantModel('behaviour_incidents', tenantContext(req));

    // Loaded unconditionally (not just when the period fields are being
    // touched) so archival can be checked against the EXISTING incident too
    // — Academic Year & Term Dependency Map, finding #5 (this file was
    // previously mis-recorded there as fully "Enforced"; it validates the
    // period exists but never checked whether it's locked). Without this,
    // editing e.g. an incident's notes while leaving its year untouched
    // would bypass the archival check entirely, same gap as finance.js.
    const existing = await Incidents.findOne({ id: req.params.id, schoolId }).lean();
    if (!existing) return E.notFound(res, 'Incident not found');
    if (await isYearArchived(schoolId, existing.academicYearId)) {
      return E.badRequest(res, `Academic year is locked — this incident cannot be edited.`);
    }
    if (data.points !== undefined || data.type !== undefined) {
      data.points = bp.normalisedPoints(data.type ?? existing.type, data.points ?? existing.points);
    }

    if (data.academicYearId !== undefined || data.termId !== undefined) {
      const period = await resolveAcademicPeriod(schoolId, tenantContext(req), {
        academicYearId: data.academicYearId !== undefined ? data.academicYearId : existing.academicYearId,
        termId:         data.termId         !== undefined ? data.termId         : existing.termId,
      });
      if (period.error) return E.badRequest(res, period.error);
      data.academicYearId = period.academicYearId;
      data.termId          = period.termId;
    }
    if (data.subjectId !== undefined || data.subjectName !== undefined) await _resolveSubjectName(req, data);

    const doc = await Incidents.findOneAndUpdate(
      { id: req.params.id, schoolId },
      { ...data, updatedBy: userId },
      { new: true, runValidators: false }
    ).lean();
    if (!doc) return E.notFound(res, 'Incident not found');
    return ok(res, doc);
  } catch (err) { console.error('[behaviour/incidents PUT/:id]', err); return E.serverError(res); }
});

router.delete('/incidents/:id', authMiddleware, PLAN, MODGATE, behaviourAccess('delete'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const Incidents = tenantModel('behaviour_incidents', tenantContext(req));

    // Academic Year & Term Dependency Map, finding #5 — this is a soft
    // delete (status -> 'resolved'), a real mutation, so it needs the same
    // guard as the edit path above.
    const existing = await Incidents.findOne({ id: req.params.id, schoolId }).lean();
    if (!existing) return E.notFound(res, 'Incident not found');
    if (await isYearArchived(schoolId, existing.academicYearId)) {
      return E.badRequest(res, `Academic year is locked — this incident cannot be deleted.`);
    }

    const doc = await Incidents.findOneAndUpdate(
      { id: req.params.id, schoolId },
      { status: 'resolved', deletedAt: new Date().toISOString(), deletedBy: userId },
      { new: true }
    ).lean();
    if (!doc) return E.notFound(res, 'Incident not found');
    return ok(res, { id: req.params.id, deleted: true });
  } catch (err) { console.error('[behaviour/incidents DELETE/:id]', err); return E.serverError(res); }
});

/* The subject an incident is recorded against comes only from a real
   subjects row — a free-typed name is dropped, so what a parent reads is
   always a subject the school actually has. Empty subjectId clears it. */
async function _resolveSubjectName(req, data) {
  const { schoolId } = req.jwtUser;
  if (!data.subjectId) {
    if (data.subjectId === '' ) { data.subjectId = null; data.subjectName = null; }
    else { delete data.subjectId; delete data.subjectName; }
    return;
  }
  const subject = await tenantModel('subjects', tenantContext(req))
    .findOne({ schoolId, id: data.subjectId }).select('id name').lean();
  if (subject) data.subjectName = subject.name;
  else { delete data.subjectId; delete data.subjectName; }
}

/* GET /api/behaviour/subject-options?studentId= — subjects in the student's
   class curriculum for the Award Points form's "Subject / lesson" picker,
   the caller's own teaching subjects first (mine: true). */
router.get('/subject-options', authMiddleware, PLAN, MODGATE, behaviourAccess('create'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const studentId = strParam(req.query.studentId);
    if (!studentId) return ok(res, []);
    const ctx = tenantContext(req);
    const student = await tenantModel('students', ctx).findOne({ schoolId, id: studentId }).select('classId').lean();
    if (!student?.classId) return ok(res, []);
    const [links, mine] = await Promise.all([
      tenantModel('class_subjects', ctx).find({ schoolId, classId: student.classId }).select('subjectId').lean(),
      tenantModel('teaching_assignments', ctx).find({ schoolId, classId: student.classId, teacherId: { $in: await teacherIdForms(userId, schoolId) } }).select('subjectId').lean(),
    ]);
    const mineIds = new Set(mine.map(m => m.subjectId).filter(Boolean));
    const ids = [...new Set([...links.map(l => l.subjectId), ...mineIds].filter(Boolean))];
    if (!ids.length) return ok(res, []);
    const subjects = await tenantModel('subjects', ctx).find({ schoolId, id: { $in: ids } }).select('id name').lean();
    const out = subjects
      .map(s => ({ id: s.id, name: s.name, mine: mineIds.has(s.id) }))
      .sort((a, b) => (b.mine - a.mine) || String(a.name).localeCompare(String(b.name)));
    return ok(res, out);
  } catch (err) { console.error('[behaviour/subject-options GET]', err); return E.serverError(res); }
});

/* ══════════════════════════════════════════════════════════════
   PARENT REPLIES (2026-11-12) — see utils/behaviour-replies.js.
   Staff see a conversation when they are on it (sent or received a
   message in it), or are the logger / the child's form teacher, or are
   school management / discipline committee. Portal accounts never reach
   these routes.
   ══════════════════════════════════════════════════════════════ */
function _staffOnly(req, res) {
  if (behaviourReplies.PORTAL_ROLES.has(req.jwtUser?.role)) {
    E.forbidden(res, 'Staff only.');
    return false;
  }
  return true;
}

function _isParticipant(msgs, userId) {
  return msgs.some(m => m.senderId === userId || (m.recipients || []).includes(userId));
}

async function _incidentForReplies(req, res) {
  const { schoolId } = req.jwtUser;
  const incident = await tenantModel('behaviour_incidents', tenantContext(req))
    .findOne({ schoolId, id: req.params.id })
    .select('id studentId studentName title date points category reportedBy createdBy classId subjectName').lean();
  if (!incident) { E.notFound(res, 'Incident not found'); return null; }
  return incident;
}

/* GET /api/behaviour/replies — this staff member's parent-reply conversations, newest first. */
router.get('/replies', authMiddleware, PLAN, MODGATE, async (req, res) => { // rbac: participant-scoped — only conversations this user sent to or received, enforced in the query
  if (!_staffOnly(req, res)) return;
  try {
    const { schoolId, userId } = req.jwtUser;
    const ctx = tenantContext(req);
    const msgs = await tenantModel('messages', ctx).find({
      schoolId,
      behaviourThread: { $exists: true },
      $or: [{ senderId: userId }, { recipients: userId }],
    }).sort({ createdAt: -1 }).limit(500)
      .select('id senderId senderName senderRole recipients body createdAt isRead behaviourThread behaviourIncidentId behaviourParentId').lean();

    const threads = new Map();
    for (const m of msgs) {
      let t = threads.get(m.behaviourThread);
      if (!t) {
        t = { threadKey: m.behaviourThread, incidentId: m.behaviourIncidentId, parentUserId: m.behaviourParentId, parentName: null, last: m, count: 0, unread: 0 };
        threads.set(m.behaviourThread, t);
      }
      t.count += 1;
      if (behaviourReplies.PORTAL_ROLES.has(m.senderRole) && m.senderName) t.parentName = t.parentName || m.senderName;
      if ((m.recipients || []).includes(userId) && !(m.isRead && m.isRead[userId])) t.unread += 1;
    }
    const incidentIds = [...new Set([...threads.values()].map(t => t.incidentId))];
    const incidents = incidentIds.length
      ? await tenantModel('behaviour_incidents', ctx).find({ schoolId, id: { $in: incidentIds } })
        .select('id studentName title date points category subjectName').lean()
      : [];
    const byId = Object.fromEntries(incidents.map(i => [i.id, i]));
    const out = [...threads.values()].map(t => ({
      threadKey: t.threadKey,
      incidentId: t.incidentId,
      parentUserId: t.parentUserId,
      parentName: t.parentName || 'Parent',
      incident: byId[t.incidentId] || null,
      lastMessage: behaviourReplies.publicMessage(t.last, userId),
      count: t.count,
      unread: t.unread,
    }));
    return ok(res, { threads: out, unreadTotal: out.reduce((n, t) => n + t.unread, 0) });
  } catch (err) { console.error('[behaviour/replies GET]', err); return E.serverError(res); }
});

/* GET /api/behaviour/incidents/:id/replies — the parent conversations on one entry. */
router.get('/incidents/:id/replies', authMiddleware, PLAN, MODGATE, async (req, res) => { // rbac: participant-scoped — logger, form teacher, management/discipline, or a member of the conversation, enforced inline below
  if (!_staffOnly(req, res)) return;
  try {
    const incident = await _incidentForReplies(req, res);
    if (!incident) return;
    const { schoolId, userId, role } = req.jwtUser;
    const ctx = tenantContext(req);
    const staff = await behaviourReplies.incidentStaff(ctx, schoolId, incident);
    const seesAll = isManagement(req) || role === 'discipline_committee' || staff.some(s => s.userId === userId);

    const all = await tenantModel('messages', ctx).find({ schoolId, behaviourIncidentId: incident.id })
      .sort({ createdAt: 1 })
      .select('id senderId senderName senderRole recipients body createdAt isRead behaviourThread behaviourParentId').lean();
    const grouped = new Map();
    for (const m of all) {
      if (!grouped.has(m.behaviourThread)) grouped.set(m.behaviourThread, []);
      grouped.get(m.behaviourThread).push(m);
    }
    const visible = [...grouped.entries()].filter(([, msgs]) => seesAll || _isParticipant(msgs, userId));
    if (!seesAll && !visible.length) return E.forbidden(res, 'You are not on a conversation about this entry.');

    const threads = visible.map(([key, msgs]) => ({
      threadKey: key,
      parentUserId: msgs[0].behaviourParentId,
      parentName: msgs.find(m => behaviourReplies.PORTAL_ROLES.has(m.senderRole))?.senderName || 'Parent',
      canReply: seesAll || _isParticipant(msgs, userId),
      messages: msgs.map(m => behaviourReplies.publicMessage(m, userId)),
    }));
    await Promise.all(visible.map(([key]) => behaviourReplies.markThreadRead(ctx, schoolId, key, userId)));

    const { reportedBy, createdBy, classId, ...incidentOut } = incident;
    return ok(res, { incident: incidentOut, threads, staff: staff.map(s => ({ name: s.name, reason: s.reason })) });
  } catch (err) { console.error('[behaviour/incidents/:id/replies GET]', err); return E.serverError(res); }
});

/* POST /api/behaviour/incidents/:id/replies — { parentUserId, body }.
   Answers an existing parent conversation; goes to that parent and the
   other staff on it. A teacher cannot open a new one here (use Messages). */
router.post('/incidents/:id/replies', authMiddleware, PLAN, MODGATE, async (req, res) => { // rbac: participant-scoped — same access as the GET above, enforced inline below
  if (!_staffOnly(req, res)) return;
  try {
    const { body, error } = behaviourReplies.cleanBody(req.body?.body);
    if (error) return E.badRequest(res, error);
    const parentUserId = strParam(req.body?.parentUserId);
    if (!parentUserId) return E.badRequest(res, 'Which parent are you replying to?');
    const incident = await _incidentForReplies(req, res);
    if (!incident) return;
    const { schoolId, userId, role } = req.jwtUser;
    const ctx = tenantContext(req);

    const key = behaviourReplies.threadKey(incident.id, parentUserId);
    const msgs = await behaviourReplies.threadMessages(ctx, schoolId, key);
    if (!msgs.length) return E.notFound(res, 'No conversation with that parent on this entry.');

    const staff = await behaviourReplies.incidentStaff(ctx, schoolId, incident);
    const allowed = isManagement(req) || role === 'discipline_committee'
      || staff.some(s => s.userId === userId) || _isParticipant(msgs, userId);
    if (!allowed) return E.forbidden(res, 'You are not on this conversation.');

    // The parent must still be a parent of this child, in this school.
    const parent = await behaviourReplies.findUser(ctx, schoolId, parentUserId, 'id role studentIds guardianOf isActive');
    const linked = parent && ['parent', 'guardian'].includes(parent.role) && parent.isActive !== false
      && [...(parent.studentIds || []), ...(parent.guardianOf || [])].includes(incident.studentId);
    if (!linked) return E.conflict(res, 'That parent is no longer linked to this student.');

    const priorStaff = msgs.filter(m => !behaviourReplies.PORTAL_ROLES.has(m.senderRole)).map(m => m.senderId);
    const recipientUserIds = [...new Set([parentUserId, ...staff.map(s => s.userId), ...priorStaff])].filter(id => id && id !== userId);

    const me = await behaviourReplies.findUser(ctx, schoolId, userId, 'name');
    const senderName = behaviourReplies.displayName(me?.name);
    const msg = await createDirectMessage(req, {
      recipientUserIds,
      subject: `Reply from ${senderName} on behaviour entry: ${incident.title}`,
      body,
      senderName,
      senderRole: role,
      extra: {
        kind: 'text',
        context: behaviourReplies.contextFor(incident),
        behaviourIncidentId: incident.id,
        behaviourParentId: parentUserId,
        behaviourThread: key,
        studentId: incident.studentId,
      },
    });
    return created(res, { message: behaviourReplies.publicMessage(msg, userId) });
  } catch (err) { console.error('[behaviour/incidents/:id/replies POST]', err); return E.serverError(res); }
});

/* ══════════════════════════════════════════════════════════════
   APPEALS
   ══════════════════════════════════════════════════════════════ */

router.get('/appeals', authMiddleware, PLAN, MODGATE, behaviourAccess('read'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const { page, limit, skip } = parsePagination(req.query);
    const filter = { schoolId };
    if (req.query.studentId)  filter.studentId  = req.query.studentId;
    if (req.query.incidentId) filter.incidentId = req.query.incidentId;
    if (req.query.outcome)    filter.outcome    = req.query.outcome;
    if (!filter.incidentId) await hideLeavers(tenantContext(req), schoolId, filter);

    const Appeals = tenantModel('behaviour_appeals', tenantContext(req));
    const [docs, total] = await Promise.all([
      Appeals.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).select('-__v').lean(),
      Appeals.countDocuments(filter)
    ]);
    return ok(res, docs, paginate(page, limit, total));
  } catch (err) { console.error('[behaviour/appeals GET]', err); return E.serverError(res); }
});

router.post('/appeals', authMiddleware, PLAN, MODGATE, behaviourAccess('create'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const { data, error } = _validate(AppealSchema, req.body);
    if (error) return E.validation(res, error);

    // Verify incident exists and belongs to this school
    const incident = await tenantModel('behaviour_incidents', tenantContext(req)).findOne({ id: data.incidentId, schoolId }).lean();
    if (!incident) return E.notFound(res, 'Incident not found');

    // No appeal-creation UI sends studentName today — reuse the incident's
    // own denormalized name (see IncidentSchema) rather than requiring
    // every future caller to know it.
    if (!data.studentName && incident.studentName) data.studentName = incident.studentName;

    const doc = await tenantModel('behaviour_appeals', tenantContext(req)).create({
      ...data,
      id:          uuidv4(),
      schoolId,
      submittedBy: userId,
      createdBy:   userId,
      updatedBy:   userId,
    });

    // Mark incident as appealed
    await tenantModel('behaviour_incidents', tenantContext(req)).updateOne({ id: data.incidentId }, { status: 'appealed' });

    return created(res, doc.toObject ? doc.toObject() : doc);
  } catch (err) { console.error('[behaviour/appeals POST]', err); return E.serverError(res); }
});

router.put('/appeals/:id', authMiddleware, PLAN, MODGATE, behaviourAccess('update'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const { data, error } = _validate(patchOf(AppealSchema), req.body);
    if (error) return E.validation(res, error);
    delete data.schoolId; delete data.id;

    const doc = await tenantModel('behaviour_appeals', tenantContext(req)).findOneAndUpdate(
      { id: req.params.id, schoolId },
      { ...data, reviewedBy: userId, reviewedAt: new Date().toISOString(), updatedBy: userId },
      { new: true, runValidators: false }
    ).lean();
    if (!doc) return E.notFound(res, 'Appeal not found');

    // If outcome resolved, update incident status based on appeal decision
    if (data.outcome && data.outcome !== 'pending') {
      // 'overturned' → incident cleared/dismissed; 'upheld' → incident remains closed
      const newStatus = data.outcome === 'overturned' ? 'overturned' : 'closed';
      await tenantModel('behaviour_incidents', tenantContext(req)).updateOne(
        { id: doc.incidentId },
        { status: newStatus, appealOutcome: data.outcome }
      );
    }

    return ok(res, doc);
  } catch (err) { console.error('[behaviour/appeals PUT/:id]', err); return E.serverError(res); }
});

/* ══════════════════════════════════════════════════════════════
   CATEGORIES  (school-defined behaviour categories)
   ══════════════════════════════════════════════════════════════ */

router.get('/categories', authMiddleware, PLAN, MODGATE, behaviourAccess('read'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    await _ensureDefaultCategories(schoolId, tenantContext(req), userId);

    const filter = { schoolId };
    if (req.query.isActive) filter.isActive = req.query.isActive === 'true';
    // ?direction=merit|demerit — only categories that contain at least
    // one item of that direction (used by the Award Points picker once
    // a direction is chosen); the client still filters each category's
    // own items down to that direction before showing the item list.
    if (req.query.direction === 'merit' || req.query.direction === 'demerit') {
      filter['items.direction'] = req.query.direction;
    }

    const docs = await tenantModel('behaviour_categories', tenantContext(req)).find(filter).sort({ name: 1 }).limit(200).select('-__v').lean();
    return ok(res, docs);
  } catch (err) { console.error('[behaviour/categories GET]', err); return E.serverError(res); }
});

router.post('/categories', authMiddleware, PLAN, MODGATE, behaviourAccess('create'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const { data, error } = _validate(CategorySchema, req.body);
    if (error) return E.validation(res, error);

    const dup = await tenantModel('behaviour_categories', tenantContext(req)).findOne({ schoolId, name: data.name }).lean();
    if (dup) return E.conflict(res, `Category '${data.name}' already exists`);

    data.items = (data.items || []).map(it => ({ ...it, id: it.id || uuidv4() }));
    const doc = await tenantModel('behaviour_categories', tenantContext(req)).create({ ...data, id: uuidv4(), schoolId, createdBy: userId, updatedBy: userId });
    return created(res, doc.toObject ? doc.toObject() : doc);
  } catch (err) { console.error('[behaviour/categories POST]', err); return E.serverError(res); }
});

router.put('/categories/:id', authMiddleware, PLAN, MODGATE, behaviourAccess('update'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const { data, error } = _validate(patchOf(CategorySchema), req.body);
    if (error) return E.validation(res, error);
    delete data.schoolId; delete data.id;
    // PUT replaces the whole items array when provided (client sends the
    // full edited list back) — assign ids to any newly-added items that
    // don't have one yet; existing items keep the id the client sent.
    if (data.items) data.items = data.items.map(it => ({ ...it, id: it.id || uuidv4() }));

    const doc = await tenantModel('behaviour_categories', tenantContext(req)).findOneAndUpdate(
      { id: req.params.id, schoolId },
      { ...data, updatedBy: userId },
      { new: true, runValidators: false }
    ).lean();
    if (!doc) return E.notFound(res, 'Category not found');
    return ok(res, doc);
  } catch (err) { console.error('[behaviour/categories PUT/:id]', err); return E.serverError(res); }
});

router.delete('/categories/:id', authMiddleware, PLAN, MODGATE, behaviourAccess('delete'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const doc = await tenantModel('behaviour_categories', tenantContext(req)).findOneAndDelete({ id: req.params.id, schoolId });
    if (!doc) return E.notFound(res, 'Category not found');
    return ok(res, { id: req.params.id, deleted: true });
  } catch (err) { console.error('[behaviour/categories DELETE/:id]', err); return E.serverError(res); }
});

/* ══════════════════════════════════════════════════════════════
   OFFICER CONFIG — who the "Behaviour Officer" role is assigned to
   ══════════════════════════════════════════════════════════════ */

/* GET /api/behaviour/officer-config — any behaviour:read caller may
   see who's currently assigned (needed just to display it). */
router.get('/officer-config', authMiddleware, PLAN, MODGATE, behaviourAccess('read'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const cfg = await getWorkflowConfig(tenantContext(req), schoolId, OFFICER_WORKFLOW_KEY);
    return ok(res, { steps: cfg?.steps ?? [] });
  } catch (err) { console.error('[behaviour/officer-config GET]', err); return E.serverError(res); }
});

/* PUT /api/behaviour/officer-config — admin/superadmin only. Deliberately
   NOT gated by behaviourAccess(): reassigning who controls the module
   is a governance action, not a behaviour:update action, and an
   already-assigned officer reassigning themselves (or someone else)
   without admin oversight would be a privilege-escalation path this
   guards against. Empty steps ([]) is valid — it clears the
   assignment, falling back to plain role_permissions for everyone. */
router.put('/officer-config', authMiddleware, PLAN, MODGATE, async (req, res) => { // rbac: manual superadmin/admin check below, not behaviourAccess() — see comment above
  try {
    const { schoolId, userId, role } = req.jwtUser;
    if (!['superadmin', 'admin'].includes(role)) {
      return E.forbidden(res, 'Admin access required to assign the Behaviour Officer');
    }
    const steps = Array.isArray(req.body?.steps) ? req.body.steps : [];
    const doc = await saveWorkflowConfig(tenantContext(req), schoolId, OFFICER_WORKFLOW_KEY, { steps }, userId, 0);
    return ok(res, { steps: doc.steps });
  } catch (err) {
    if (err.statusCode === 400) return E.badRequest(res, err.message);
    console.error('[behaviour/officer-config PUT]', err);
    return E.serverError(res);
  }
});

/* Governance Spec §2 — zeroes the CURRENT running-total balance shown
   by /incidents/summary without touching behaviour_incidents history,
   which is never deleted, modified, or filtered out by this action.
   Exported so academic-config.js's /transition-year route can fire
   this automatically at year-end, alongside the manual admin button
   below — same mechanism, two triggers. */
async function resetBehaviourPoints(schoolId, ctx, { resetBy, note } = {}) {
  const now = new Date().toISOString();
  const doc = await tenantModel('behaviour_points_resets', ctx).create({
    id: uuidv4(), schoolId, resetAt: now, resetBy: resetBy || 'system', note: (note || '').trim(),
  });
  return doc.toObject ? doc.toObject() : doc;
}

/* ── POST /api/behaviour/points-reset — manual, admin-triggered ── */
router.post('/points-reset', authMiddleware, PLAN, MODGATE, behaviourAccess('delete'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const doc = await resetBehaviourPoints(schoolId, tenantContext(req), { resetBy: userId, note: req.body?.note });
    await AuditService.log({
      action: 'behaviour.points_reset', actor: { userId, role: req.jwtUser.role, email: req.jwtUser.email }, schoolId,
      target: { type: 'behaviour_points_reset', id: doc.id }, details: { resetAt: doc.resetAt }, req,
    });
    return created(res, doc);
  } catch (err) { console.error('[behaviour/points-reset POST]', err); return E.serverError(res); }
});

module.exports = router;
module.exports.resetBehaviourPoints = resetBehaviourPoints;
