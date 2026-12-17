/* patchOf (utils/zod-patch.js) - zod 3 .partial() semantics pins
   (zod-4 reviewer reconciliation #1/#2/#13).

   Omitted defaulted/prefaulted keys must parse to undefined (never the
   default) so PUT merges cannot clobber stored values; nullish
   tri-state (absent vs explicit null) is preserved; pipe fields still
   run their preprocess when present; object-level modifiers throw
   instead of being silently dropped by the rebuild. */
'use strict';

const { z } = require('zod');
const { patchOf } = require('../../utils/zod-patch');

describe('patchOf: omitted keys never apply defaults', () => {
  const S = z.object({
    name:   z.string().trim(),
    title:  z.string().default('School Fee Invoice'),
    points: z.number().default(0),
    active: z.boolean().default(false),
    tags:   z.array(z.string()).default(['all']),
    capped: z.string().prefault('GEN'),
  });

  test('every defaulted kind omitted -> undefined, not the default', () => {
    const r = patchOf(S).safeParse({ name: ' x ' });
    expect(r.success).toBe(true);
    expect(r.data.name).toBe('x');
    expect(r.data.title).toBeUndefined();
    expect(r.data.points).toBeUndefined();
    expect(r.data.active).toBeUndefined();
    expect(r.data.tags).toBeUndefined();
    expect(r.data.capped).toBeUndefined();
  });

  test('provided values still parse', () => {
    const r = patchOf(S).safeParse({ title: 'T', points: 3, active: true, tags: [], capped: 'X' });
    expect(r.success).toBe(true);
    expect(r.data).toMatchObject({ title: 'T', points: 3, active: true, tags: [], capped: 'X' });
  });

  test('required() composition still works', () => {
    const schema = patchOf(S).required({ name: true });
    expect(schema.safeParse({}).success).toBe(false);
    expect(schema.safeParse({ name: 'x' }).success).toBe(true);
  });

  test('omit/extend composition: a re-added optional field carries no default', () => {
    const S2 = z.object({ status: z.string().default('active'), name: z.string() });
    const U = patchOf(S2).omit({ status: true }).extend({ status: z.enum(['active', 'inactive']).optional() });
    const r = U.safeParse({ name: 'x' });
    expect(r.success).toBe(true);
    expect(r.data.status).toBeUndefined();
  });
});

describe('patchOf: tri-state (absent vs explicit null) preserved', () => {
  const S = z.object({ a: z.string().nullish(), b: z.string().nullable().optional() });

  test('absent -> undefined', () => {
    const r = patchOf(S).parse({});
    expect(r.a).toBeUndefined();
    expect(r.b).toBeUndefined();
  });

  test('explicit null -> null', () => {
    const r = patchOf(S).parse({ a: null, b: null });
    expect(r.a).toBeNull();
    expect(r.b).toBeNull();
  });
});

describe('patchOf: pipe (preprocess) fields still run when present', () => {
  const S = z.object({
    rt: z.preprocess(v => (v === '' ? null : v), z.enum(['lab', 'hall']).nullable().optional()),
  });

  test('absent stays absent; empty string still preprocesses to null', () => {
    const p = patchOf(S);
    expect(p.parse({}).rt).toBeUndefined();
    expect(p.parse({ rt: '' }).rt).toBeNull();
    expect(p.parse({ rt: null }).rt).toBeNull();
    expect(p.parse({ rt: 'lab' }).rt).toBe('lab');
  });
});

describe('patchOf: object-level modifiers throw instead of silently dropping', () => {
  test('.strict() throws', () => {
    expect(() => patchOf(z.object({ a: z.string() }).strict())).toThrow(/patchOf/);
  });
  test('.passthrough() throws', () => {
    expect(() => patchOf(z.object({ a: z.string() }).passthrough())).toThrow(/patchOf/);
  });
  test('.refine() throws', () => {
    expect(() => patchOf(z.object({ a: z.string() }).refine(() => true))).toThrow(/patchOf/);
  });
  test('.transform() (pipe) throws', () => {
    expect(() => patchOf(z.object({ a: z.string() }).transform(v => v))).toThrow(/patchOf/);
  });
  test('a plain object schema does not throw', () => {
    expect(() => patchOf(z.object({ a: z.string() }))).not.toThrow();
  });
});

describe('patchOf: remaining object-level modifiers also throw', () => {
  test('.loose() throws', () => {
    expect(() => patchOf(z.object({ a: z.string() }).loose())).toThrow(/patchOf/);
  });
  test('.catchall() throws', () => {
    expect(() => patchOf(z.object({ a: z.string() }).catchall(z.string()))).toThrow(/patchOf/);
  });
  test('.superRefine() throws', () => {
    expect(() => patchOf(z.object({ a: z.string() }).superRefine(() => {}))).toThrow(/patchOf/);
  });
  test('schema-level .catch() throws', () => {
    expect(() => patchOf(z.object({ a: z.string() }).catch({ a: 'x' }))).toThrow(/patchOf/);
  });
  test('.readonly() throws', () => {
    expect(() => patchOf(z.object({ a: z.string() }).readonly())).toThrow(/patchOf/);
  });
});
