/* ============================================================
   Jest global setup — runs once per test file, before that file's
   own imports resolve.

   Security Baseline Register, EXP-05: server/utils/jwt.js used to
   fall back to a hardcoded literal secret ('dev_secret_change_in_
   production') whenever JWT_SECRET was unset outside NODE_ENV=
   'production' — that fallback is now removed and jwt.js fails
   closed (process.exit) whenever JWT_SECRET is missing, in every
   environment, including test. 11 test files require jwt.js
   directly (not mocked) and previously relied on that fallback
   working silently. This sets an explicit, clearly-labelled
   test-only secret before any test file's code runs, so those
   files keep working without each one setting it individually —
   same pattern already used for PLATFORM_JWT_SECRET in ops.test.js.
   ============================================================ */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test_only_jwt_secret_never_use_in_production';

/* ============================================================
   mongodb driver 7.9+ (mongoose 9) resolves its os runtime adapter
   with a dynamic import(); jest's vm context has no dynamic-import
   callback without --experimental-vm-modules, so that promise
   rejects, every MongoClient ends up with EMPTY client metadata,
   and mongod 8.2 rejects the handshake ("Missing required
   sub-document 'driver' in the client metadata document"). The
   four real-mongo suites died on this after the mongoose 8→9
   upgrade — deterministically, not a cold-start flake.

   The driver's own escape hatch is options.runtimeAdapters.os;
   this overrides its resolver with the synchronous builtin. Safe
   because connection_string.js calls
   runtime_adapters_1.resolveRuntimeAdapters(options) at
   client-construction time — the patched export is what runs.
   ============================================================ */
try {
  const runtimeAdapters = require('mongodb/lib/runtime_adapters');
  const nodeOs = require('os');
  runtimeAdapters.resolveRuntimeAdapters = (options) =>
    Promise.resolve({ os: (options && options.runtimeAdapters && options.runtimeAdapters.os) || nodeOs });
} catch (e) {
  // Driver internals moved — the real-mongo suites will fail loudly with
  // the familiar metadata error; revisit this file when they do.
}
