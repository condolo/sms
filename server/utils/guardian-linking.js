/* ============================================================
   Msingi — Guardian linking at enrollment (2026-09)

   Fixes the billing-sequencing gap the self-audit found in
   v5.65.0's CHANGELOG entry: sibling discount eligibility depends on
   a guardian's `studentIds` array already listing the new student, but
   nothing ever added it there before the admission invoice was
   generated in the same request — a genuine second child was always
   billed at 0% discount on the initial invoice.

   This does ONE narrow thing: link a newly-enrolled student onto any
   guardian ACCOUNT that already exists, so discount-resolution.js's
   family grouping sees the family correctly. It deliberately does NOT
   create a new parent portal account — that's students.js's
   POST /:id/parent-account, a bigger, explicit, credential-issuing
   action (temp password, portal-tier plan gate, admin-only) that
   should stay a deliberate staff action, not a side effect of billing
   sequencing. A family with no existing guardian account yet has no
   sibling to discount anyway — nothing is lost by leaving account
   creation as its own step.

   Two ways an existing guardian is found, tried together:
     1. `siblingStudentId` — if staff recorded which sibling this is
        (the application's existing, previously-unused `sibling`/
        `siblingStudentId` fields), link every guardian of THAT
        student directly. An explicit staff-confirmed reference, so
        every guardian it resolves to is linked — a sibling
        legitimately having two guardians (mother's account AND
        father's own account) is the normal case, not ambiguity.
     2. Email match — motherEmail/fatherEmail/parentEmail against an
        existing `users` doc with role 'parent'. The automatic path
        that needs no staff action at all. Checked PER EMAIL: only an
        email that resolves to exactly one existing guardian account
        is auto-linked. An email matching more than one account is a
        data anomaly (accounts should be unique per email+school — see
        students.js's own POST /:id/parent-account), not proof of which
        family is correct, so it's skipped and logged rather than
        guessed — this must never silently connect a child's billing
        to the wrong family.
   Both signals may resolve to the same guardian; results are deduped
   by user id.
   ============================================================ */
'use strict';

const { tenantModel } = require('./tenant-model');

function _emails(student) {
  const raw = [student.motherEmail, student.fatherEmail, student.parentEmail];
  return [...new Set(raw.filter(Boolean).map(e => e.toLowerCase().trim()))];
}

/* Links `student` onto every existing guardian account it can find via
   siblingStudentId and/or a per-email unique match. Never creates a new
   guardian account. Returns the list of guardian user ids linked (for
   logging/tests) — empty when no existing guardian account matched
   anything, which is the ordinary case for a family's first child. */
async function linkExistingGuardians(schoolId, ctx, student) {
  const Users = tenantModel('users', ctx);
  const studentId = student.id ?? student._id?.toString();
  if (!studentId) return [];

  const candidateIds = new Set();

  if (student.siblingStudentId) {
    const siblingGuardians = await Users.find({
      schoolId, role: 'parent', studentIds: student.siblingStudentId, isActive: { $ne: false },
    }).select('id').lean();
    for (const g of siblingGuardians) candidateIds.add(g.id ?? String(g._id));
  }

  const emails = _emails(student);
  if (emails.length) {
    const emailGuardians = await Users.find({
      schoolId, role: 'parent', email: { $in: emails }, isActive: { $ne: false },
    }).select('id email').lean();
    for (const email of emails) {
      const matches = emailGuardians.filter(g => g.email?.toLowerCase().trim() === email);
      if (matches.length === 1) {
        candidateIds.add(matches[0].id ?? String(matches[0]._id));
      } else if (matches.length > 1) {
        console.error(`[guardian-linking] ambiguous: ${matches.length} 'parent' accounts share email "${email}" in school ${schoolId} — not auto-linking student ${studentId}. Resolve the duplicate accounts, then link manually.`);
      }
    }
  }

  if (candidateIds.size === 0) return [];

  const now = new Date().toISOString();
  const linked = [];
  for (const guardianId of candidateIds) {
    await Users.findOneAndUpdate(
      { id: guardianId, schoolId },
      { $addToSet: { studentIds: studentId, guardianOf: studentId }, $set: { updatedAt: now } },
    );
    linked.push(guardianId);
  }
  return linked;
}

/* ── A guardian email on a student changed (v5.294.0, 2026-11-30) ─────────
   Reported 2026-11-30 (Trinitas): a father saw another family's child's
   report. His account had been linked to that child by "activate all
   portals" while the child's record wrongly carried his email. When the
   school corrected the record, PUT /students/:id assumed the SAME person
   had changed address and tried to move his login to the new email; the
   new address already had an account, so the move was skipped and nothing
   else happened — he kept the other family's child. Had the new address
   been free, his whole account (his own children included) would have been
   handed to the other family.

   The system cannot tell "same parent, new address" from "wrong parent
   corrected", so this picks the privacy-safe reading:
     - 'move'   only when the old email is on NONE of the account's other
                children's records (and the new email has no account):
                the same person changed address, as v5.236's fix intended.
     - 'unlink' otherwise — the old email still belongs to the parent of
                other children (a correction), the new email already has
                its own account, or the email was cleared. This child is
                removed from the old account; the caller then links it to
                the new email's account through linkExistingGuardians.
     - 'none'   no old account is linked by that email, or the old email is
                still on another guardian slot of this same student.
   Worst case of a wrong guess is a parent temporarily losing a child they
   should see (fixable), never seeing a child they shouldn't. When a later
   'move' happens, children whose records list the new email are relinked
   (see relinkByEmail), which restores a multi-child family edited one
   child at a time. */
const GUARDIAN_EMAIL_FIELDS = ['parentEmail', 'motherEmail', 'fatherEmail'];
const _norm = e => String(e || '').toLowerCase().trim();
const _escape = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const _emailOnRecordFilter = email => ({
  $or: GUARDIAN_EMAIL_FIELDS.map(f => ({ [f]: { $regex: `^\\s*${_escape(email)}\\s*$`, $options: 'i' } })),
});

async function resolveGuardianEmailChange(schoolId, ctx, { studentId, oldEmail, newEmail, studentAfter }) {
  const oldE = _norm(oldEmail);
  const newE = _norm(newEmail);
  if (!studentId || !oldE || oldE === newE) return { action: 'none' };

  const Users = tenantModel('users', ctx);
  const account = await Users.findOne({
    schoolId, role: 'parent', email: oldE, $or: [{ studentIds: studentId }, { guardianOf: studentId }],
  }).select('_id id name studentIds guardianOf').lean();
  if (!account) return { action: 'none' };

  // Same person still named in another slot of this student (e.g. mother and
  // father slots shared one email and only one was changed).
  if (GUARDIAN_EMAIL_FIELDS.some(f => _norm(studentAfter?.[f]) === oldE)) return { action: 'none', account };

  const otherIds = [...new Set([...(account.studentIds || []), ...(account.guardianOf || [])])].filter(id => id !== studentId);
  const stillGuardianElsewhere = otherIds.length > 0 && !!(await tenantModel('students', ctx).exists({
    schoolId, id: { $in: otherIds }, ..._emailOnRecordFilter(oldE),
  }));

  if (newE && !stillGuardianElsewhere) {
    const taken = await Users.findOne({ schoolId, email: newE, _id: { $ne: account._id } }).select('_id').lean();
    if (!taken) return { action: 'move', account };
  }

  await Users.updateOne(
    { _id: account._id, schoolId },
    { $pull: { studentIds: studentId, guardianOf: studentId }, $set: { updatedAt: new Date().toISOString() } },
  );
  const reason = stillGuardianElsewhere ? 'old_email_is_parent_of_other_children'
    : newE ? 'new_email_has_its_own_account'
    : 'email_removed';
  return { action: 'unlink', account, reason };
}

/* After a login moved to `email`, link every current child whose record
   lists that email — restores siblings unlinked while the family's records
   were being updated one child at a time. */
async function relinkByEmail(schoolId, ctx, accountId, email) {
  const e = _norm(email);
  if (!e || !accountId) return [];
  const kids = await tenantModel('students', ctx).find({
    schoolId, status: { $nin: ['withdrawn', 'graduated', 'transferred'] }, ..._emailOnRecordFilter(e),
  }).select('id').lean();
  const ids = kids.map(k => k.id ?? String(k._id)).filter(Boolean);
  if (!ids.length) return [];
  await tenantModel('users', ctx).updateOne(
    { id: accountId, schoolId, role: 'parent' },
    { $addToSet: { studentIds: { $each: ids }, guardianOf: { $each: ids } }, $set: { updatedAt: new Date().toISOString() } },
  );
  return ids;
}

module.exports = { linkExistingGuardians, resolveGuardianEmailChange, relinkByEmail, GUARDIAN_EMAIL_FIELDS };
