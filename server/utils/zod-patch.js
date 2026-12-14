/* ============================================================
   zod 4 patch-schema helper (v5.297.6 dependency migration)

   zod 3's ZodObject.partial() short-circuited absent keys to
   undefined: a field's .default() never fired on a PATCH body, so
   routes could merge safeParse output straight into the stored
   document and untouched fields survived.

   zod 4 changed this: .partial() - and .optional() on a defaulted
   field - APPLIES the default. Every defaulted field arrived at its
   default value even when the client never sent it, and merged into
   an update that silently clobbered stored values (a notes-only PUT
   reset an incident's type to 'demerit', points to -0, detention to
   false, status to 'open').

   patchOf(schema) rebuilds the object schema with every field
   default-stripped and optional - exactly zod 3's .partial()
   semantics - so PATCH routes keep their merge-into-existing
   contract. ZodObject composition (.omit/.pick/.extend/.required)
   works on the result, so call sites read the same as before.

   Nested .partial() calls on default-free inline objects (e.g.
   lessons.js's differentiation/assessment blocks) are untouched:
   there is nothing to strip.

   LIMITATIONS (zod-4 reviewer reconciliation #1/#2, v5.297.9) - the
   rebuild is a fresh plain z.object(), so:
   - OBJECT-LEVEL modifiers on the source (.strict(), .loose(),
     .passthrough(), .catchall(), .refine(), .transform(),
     .superRefine()) would be silently dropped. patchOf now THROWS
     for those (detected via the schema def) instead of compiling a
     schema that lost its guarantee - the same loud failure zod 4's
     own .partial() gives. All converted call sites are modifier-free
     (verified); inner-element modifiers (an array element's
     .strict()) survive because only the top-level shape is rebuilt.
   - FIELD wrappers unwrapped here: ZodDefault, ZodOptional and
     ZodPrefault (.prefault defaults also fire on absent keys in
     zod 4, so they must be stripped too). NOT unwrapped: ZodPipe /
     ZodEffects (.transform()/.preprocess()), ZodCatch, ZodReadonly,
     and ZodNullable (null-vs-absent tri-state is preserved on
     purpose). A pipe field is wrapped whole in .optional(): absent
     stays absent, present still runs the pipe (preprocess included)
     - pinned by zod-patch.test.js. A default inside a pipe branch
     therefore still applies when the key is present.
   ============================================================ */
'use strict';

const { z } = require('zod');

/** Strip ZodDefault/ZodOptional/ZodPrefault wrappers, keeping the constrained inner type. */
function _unwrapDefaulted(v) {
  let inner = v;
  while (
    inner instanceof z.ZodDefault ||
    inner instanceof z.ZodOptional ||
    (typeof z.ZodPrefault === 'function' && inner instanceof z.ZodPrefault)
  ) {
    inner = inner.unwrap();
  }
  return inner;
}

/**
 * zod 3 `.partial()` semantics: every field optional, defaults never applied.
 * Throws on non-object schemas and on object-level modifiers a rebuild
 * would silently drop (see header). @param {import('zod').ZodObject} schema
 * @returns {import('zod').ZodObject}
 */
function patchOf(schema) {
  const def = schema && schema._zod && schema._zod.def;
  if (def) {
    const hasModifiers = def.catchall !== undefined ||
      (Array.isArray(def.checks) && def.checks.length > 0);
    if (def.type !== 'object' || hasModifiers) {
      throw new Error('patchOf() expects a plain z.object() schema: object-level modifiers (.strict()/.loose()/.passthrough()/.catchall()/.refine()/.transform()) would be silently dropped by the rebuild. Build the patch schema by hand instead.');
    }
  }
  const shape = schema && schema.shape;
  if (!shape || typeof shape !== 'object') {
    throw new Error('patchOf() expects a ZodObject schema with a shape.');
  }
  const next = {};
  for (const [key, field] of Object.entries(shape)) {
    next[key] = _unwrapDefaulted(field).optional();
  }
  return z.object(next);
}

module.exports = { patchOf };
