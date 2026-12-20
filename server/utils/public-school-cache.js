/* ============================================================
   Msingi — Public school directory/profile TTL cache

   The public directory and school pages are anonymous, read-only
   payloads that change rarely (a school edits its profile in Settings).
   A tiny in-process Map cache absorbs repeated visits and the directory's
   per-school class lookups without touching Mongo again.

   CONTRACT:
     · PUBLIC, ALREADY-SANITISED payloads only. Nothing here may hold
       admissionConfig, admin emails, addresses, internal ids or any
       per-user state — the route caches exactly what it is about to
       send, and that payload is explicitly mapped.
     · Bounded: at most MAX_ENTRIES live keys; expired entries are
       pruned on write, then the oldest key is evicted.
     · clear() drops everything (settings changes invalidate immediately);
       clearPrefix() drops one school/query family.

   This is per-process: several Node workers would each hold their own
   copy, so an edit may take up to the TTL (60s) to show on another
   worker. Acceptable for public marketing data; clear() covers the
   process that handled the settings write.
   ============================================================ */
'use strict';

const DEFAULT_TTL_MS = 60 * 1000; // 60s: "rarely changes" without ever serving a stale page for long
const MAX_ENTRIES = 200;

/** @type {Map<string, { value: unknown, expiresAt: number }>} */
const store = new Map();

function _prune(now) {
  for (const [key, entry] of store) {
    if (entry.expiresAt <= now) store.delete(key);
  }
  while (store.size >= MAX_ENTRIES) {
    const oldest = store.keys().next().value;
    if (oldest === undefined) break;
    store.delete(oldest);
  }
}

function get(key) {
  const entry = store.get(key);
  if (!entry) return undefined;
  if (entry.expiresAt <= Date.now()) {
    store.delete(key);
    return undefined;
  }
  return entry.value;
}

function set(key, value, ttlMs = DEFAULT_TTL_MS) {
  if (typeof key !== 'string' || !key) return;
  const ttl = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : DEFAULT_TTL_MS;
  const now = Date.now();
  _prune(now);
  // Re-insert so the Map's insertion order stays "least recently written".
  store.delete(key);
  store.set(key, { value, expiresAt: now + ttl });
}

function clear() {
  store.clear();
}

function clearPrefix(prefix) {
  if (!prefix) return;
  for (const key of [...store.keys()]) {
    if (key.startsWith(prefix)) store.delete(key);
  }
}

module.exports = {
  DEFAULT_TTL_MS,
  MAX_ENTRIES,
  get,
  set,
  clear,
  clearPrefix,
};
