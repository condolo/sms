/* Public school page config helpers (2026-12).

   The public page and directory listing are ON by default: a school is
   published unless it explicitly opts out. These mirror
   server/utils/admission-requirements.js resolvePublicProfileConfig() and
   the directory's `{ $ne: false }` query exactly, including the
   array-shaped edge case Mongo's `$ne` produces: an array containing an
   object with enabled:false counts as opted out. Keeping one client
   implementation means the Settings switch cannot show "on" for a school
   the server reads as off. */

/** True unless the config explicitly disables the public page. */
export function isPublicProfileEnabled(config) {
  const entries = Array.isArray(config) ? config : [config];
  return !entries.some((entry) => entry && typeof entry === 'object' && entry.enabled === false);
}

/* A plain object to spread when writing the toggle/about back. Arrays and
   scalars are normalised to {}: spreading an array into an object would
   write numeric keys the server never reads. */
export function publicProfileObject(config) {
  return config && typeof config === 'object' && !Array.isArray(config) ? config : {};
}
