'use strict';

/* Duties a school gives to a person or a role by name, outside Roles & Permissions:
   the Behaviour Officer and the Attendance Conflict Resolver. The routes let that
   person in without a tick; GET /auth/permissions names their duties so the menu
   shows them the module too (client config/access.js, v5.339.0). */
const { getWorkflowConfig, resolveStep } = require('./workflow-config');

const DUTIES = { behaviour: 'behaviour_officer', attendance: 'attendance_conflict_officer' };

async function holdsDuty(ctx, schoolId, userId, workflowKey) {
  if (!userId) return false;
  const cfg = await getWorkflowConfig(ctx, schoolId, workflowKey);
  for (const step of cfg?.steps ?? []) {
    const candidates = await resolveStep(ctx, schoolId, step);
    if (candidates.some(u => u.id === userId)) return true;
  }
  return false;
}

/** The modules this person has a duty in, or undefined when that could not be found out. */
async function dutiesOf(ctx, schoolId, userId) {
  try {
    const held = await Promise.all(Object.values(DUTIES).map(key => holdsDuty(ctx, schoolId, userId, key)));
    return Object.keys(DUTIES).filter((_, i) => held[i]);
  } catch (err) {
    console.error('[duties] lookup failed:', err.message);
    return undefined;
  }
}

module.exports = { DUTIES, holdsDuty, dutiesOf };
