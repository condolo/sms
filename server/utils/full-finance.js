'use strict';
/* ============================================================
   Msingi — full school finance beside Fees (v5.329.0)

   OFF for every school until an Admin turns it on (schools.fullFinance.enabled).
   While off, the Income, Expenses and Accounts routes answer 403 and Finance is just Fees,
   as before. Turning it off later hides the sections and keeps what was recorded.
   ============================================================ */
const { _model } = require('./model');
const { fail } = require('./response');

const fullFinanceEnabled = school => school?.fullFinance?.enabled === true;

async function isFullFinance(schoolId) {
  return fullFinanceEnabled(await _model('schools').findOne({ id: schoolId }).select('fullFinance').lean());
}

/** Middleware, after authMiddleware. */
async function requireFullFinance(req, res, next) {
  try {
    if (await isFullFinance(req.jwtUser.schoolId)) return next();
    return fail(res, 'FULL_FINANCE_OFF', 'Income, Expenses and Accounts are not switched on for this school. An Admin can switch them on under Finance.', 403);
  } catch (err) {
    console.error('[full-finance]', err);
    return fail(res, 'SERVER_ERROR', 'Could not check the Finance settings', 500);
  }
}

module.exports = { fullFinanceEnabled, isFullFinance, requireFullFinance };
