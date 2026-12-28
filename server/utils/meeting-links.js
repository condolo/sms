'use strict';
/* ============================================================
   Msingi — a person's own online meeting links (v5.322.0)

   One place that answers "which Zoom / Google Meet link has this
   person saved?", used by Profile, the Online Sessions screen and the
   route that schedules a session. Each of them used to look in a
   different place, so a saved link could be reported as missing.

   The links live on the login (every role has one). They are also
   copied to the staff record, which the timetable's Join buttons read.
   ============================================================ */
const { tenantModel } = require('./tenant-model');

const LINK_FIELDS = ['zoomPMILink', 'zoomPasscode', 'meetLink'];
const _escape = s => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Every id form the login may be stored under on a staff record. */
const _userIds = user => [user.id, user._id && String(user._id)].filter(Boolean);

/** The staff record that belongs to this login, or null. */
async function staffRecordFor(ctx, schoolId, user) {
  if (!user) return null;
  const Teachers = tenantModel('teachers', ctx);
  const linked = await Teachers.findOne({ schoolId, userId: { $in: _userIds(user) } }).lean();
  if (linked) return linked;
  const email = String(user.email || '').trim();
  if (!email) return null;
  const exact = await Teachers.findOne({ schoolId, email }).lean();
  if (exact) return exact;
  // Same address typed with different capitals. Never a guess between two records.
  const near = await Teachers.find({ schoolId, email: { $regex: `^\\s*${_escape(email)}\\s*$`, $options: 'i' } }).limit(2).lean();
  return near.length === 1 ? near[0] : null;
}

/** Links saved on the login first, then the staff record. The passcode always
    comes from the same place as the Zoom link it belongs to. */
function mergeLinks(user, staff) {
  const zoomFrom = user?.zoomPMILink ? user : staff?.zoomPMILink ? staff : null;
  return {
    zoomPMILink:  zoomFrom?.zoomPMILink  || '',
    zoomPasscode: zoomFrom?.zoomPasscode || '',
    meetLink:     user?.meetLink || staff?.meetLink || '',
  };
}

async function readMeetingLinks(ctx, schoolId, user) {
  return mergeLinks(user, await staffRecordFor(ctx, schoolId, user));
}

module.exports = { LINK_FIELDS, staffRecordFor, mergeLinks, readMeetingLinks };
