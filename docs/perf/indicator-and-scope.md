# Indicator definitions and class-roster scope performance

## Indicator definitions — root cause

GET /api/indicator-marks/definitions was not slow because of the indicator
rows themselves. The list query was already bounded to 200 and indexed by
school/class/subject/term. The expensive part was the authorization gate:

1. class_subjects lookup for curriculum;
2. management/full-rights check;
3. teacherIdForms (users + teachers lookups);
4. teaching_assignments lookup;
5. a second class_subjects lookup to decide whether the denial should say
   "elective" or "subject";
6. only then the indicator_definitions list.

For an ordinary teacher this was several mostly sequential DB/cache reads on
every Markbook open.

## Changes

- Curriculum and full-rights checks now run in parallel.
- class_subjects rows are memoized per request, so curriculum + elective
  checks share one lookup.
- teacherIdForms is memoized per request for repeated indicator gates.
- Added class_subjects {schoolId,classId,subjectId} index.
- Added indicator_definitions {schoolId,classId,subjectId,termNumber,cycle,
  academicYearId,order,createdAt} index for the Markbook list + sort.
- Added the endpoint to scripts/perf-load-test.js.

## Class roster — remaining partial work finished

- Per-user RBAC overrides are now negative-cached. "No personal override"
  no longer performs a role_permissions read on every request.
- Assignment scope is memoized per request, so Attendance and Assessment
  scope resolution share one _loadAssigned() result.
- Homeroom stream resolution is request-local single-flight, eliminating the
  duplicate teacher + streams lookup between attendance scope and the class
  roster handler.
- Existing cache invalidation still clears personal overrides after a
  permissions change.

## Tests

- Existing indicator definition, copy-from-section, copy-from-cycle, class
  scope, scope-engine, RBAC and index-safety suites: 137 passed.
- New rbac-user-perms-negative-cache.test.js: missing override queried once;
  invalidation exposes a newly created override.
- New scope-request-memo.test.js: homeroom and assignment lookups run once
  per request even when multiple scope helpers need them.

## Local benchmark

Fresh DB, concurrency 10, 12 s, one round (docs/perf/indicator-scope-local.*):

| Endpoint | p95 |
|---|---:|
| indicator-definitions | 83.4 ms |
| class-students | 43.7 ms |
| class-rosters-batch | 40.2 ms |
| assessment-reminders | 93.2 ms |
| student-dashboard | 243.5 ms |

All returned 200. The indicator endpoint is now part of the repeatable
harness so future changes cannot regress it silently.
