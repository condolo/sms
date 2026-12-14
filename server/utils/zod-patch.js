/* ============================================================
   zod 4 patch-schema helper (v5.297.6 dependency migration)

   zod 3's ZodObject.partial() short-circuited absent keys to
   undefined: a field's .default() never fired on a PATCH body, so
   routes could merge safeParse output straight into the stored
   document and untouched fields survived.

   zod 4 changed this: .partial() — and .optional() on a defaulted
   field — APPLIES the default. Every defaulted field arrived at its
   default value even when the client never sent it, and merged into
   an update that silently clobbered stored values (a notes-only PUT
   reset an incident's type to 'demerit', points to -0, detention to
   false, status to 'open').

   patchOf(schema) rebuilds the object schema with every field
   default-stripped and optional — exactly zod 3's .partial()
   semantics — so PATCH routes keep their merge-into-existing
   contract. ZodObject composition (.omit/.pick/.extend/.required)
   works on the result, so call sites read the same as before.

   Nested .partial() calls on default-free inline objects (e.g.
   lessons.js's differentiation/assessment blocks) are untouched:
   there is nothing to strip.
   ============================================================ */
'use strict';

const { z } = require('zod');

/** Strip ZodDefault/ZodOptional wrappers, keeping the constrained inner type. */
function _unwrapDefaulted(v) {
  let inner = v;
  while (inner instanceof z.ZodDefault || inner instanceof z.ZodOptional) {
    inner = inner.unwrap();
  }
  return inner;
}

/**
 * zod 3 `.partial()` semantics: every field optional, defaults never applied.
 * @param {import('zod').ZodObject} schema
 * @returns {import('zod').ZodObject}
 */
function patchOf(schema) {
  const shape = schema.shape || {};
  const next = {};
  for (const [key, field] of Object.entries(shape)) {
    next[key] = _unwrapDefaulted(field).optional();
  }
  return z.object(next);
}

module.exports = { patchOf };
