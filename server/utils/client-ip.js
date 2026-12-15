/* ============================================================
   client-ip — ONE trustworthy client IP, every limiter, every audit
   trail (security audit 2026-12, finding 7).

   Topology (DEVELOPER_GUIDE.md §28.6): Cloudflare is DNS-only — grey
   cloud, NOT proxying HTTP. Requests reach Render's edge directly, so
   with `trust proxy: 1` req.ip is the trusted hop, while a
   cf-connecting-ip header is either absent or client-chosen
   (spoofable). The original audit fix preferred cf-connecting-ip for
   the opposite topology; the reviewer reconciliation flipped that —
   both orders are now encoded, chosen by one env flag:

     CLOUDFLARE_PROXYING=true  → cf-connecting-ip first (set by the CF
                                  edge when it proxies), else req.ip
     (default / unset)         → req.ip first, else cf-connecting-ip,
                                  else null

   One value for rate-limit keys, the audit trail and
   SecurityService.recordFail. In the default deployment the
   spoofable header never wins over req.ip.
   ============================================================ */
'use strict';

function clientIp(req) {
  const cf  = req?.headers?.['cf-connecting-ip'] || null;
  const own = req?.ip || null;
  if (process.env.CLOUDFLARE_PROXYING === 'true' && cf) return cf;
  return own || cf || null;
}

module.exports = { clientIp };
