/* ============================================================
   client-ip — ONE trustworthy client IP, every limiter, every audit
   trail (security audit 2026-12, finding 7).

   The codebase had two competing strategies: limiters keying req.ip
   (mis-keyed whenever the edge passes the client's own X-Forwarded-For
   through) and limiters keying cf-connecting-ip (spoofable when
   Cloudflare isn't proxying at all). index.js already sets
   trust-proxy to 1, so req.ip is the edge hop; cf-connecting-ip is
   the Cloudflare-asserted client when CF is in front.

   Decision, applied everywhere: prefer cf-connecting-ip when present,
   else req.ip, else null. One value for rate-limit keys, the audit
   trail and SecurityService.recordFail.
   ============================================================ */
'use strict';

function clientIp(req) {
  return req?.headers?.['cf-connecting-ip'] || req?.ip || null;
}

module.exports = { clientIp };
