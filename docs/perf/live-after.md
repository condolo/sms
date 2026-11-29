# Live API smoke test — live-after

- Captured: 2026-11-29T18:19:27.683Z
- Base URL: https://msingi.io
- Health: ok · version 4.28.0 · db connected
- Requests: 10/read route, 5/login, concurrency 2, warmup 1

| Endpoint | p50 | p95 | Max | Avg bytes | OK% | Statuses |
|---|---:|---:|---:|---:|---:|---|
| GET health | 386.8 | 959.3 | 959.3 | 196 | 100 | {"200":10} |
| GET auth-me | 1439 | 2124 | 2124 | 191783 | 100 | {"200":10} |
| POST login-credentials | 2302.9 | 2520.5 | 2520.5 | 8411 | 100 | {"200":5} |
| GET student-dashboard | 2759 | 2881.8 | 2881.8 | 3793 | 100 | {"200":10} |
| GET assessment-reminders | 1816.5 | 1899 | 1899 | 8705 | 100 | {"200":10} |
| GET class-students | 1036.3 | 1268 | 1268 | 6337 | 100 | {"200":10} |
| GET parent-report | 1000.7 | 1063 | 1063 | 3470 | 100 | {"200":10} |
| GET school-asset | 312.2 | 767.7 | 767.7 | 21585 | 100 | {"200":10} |
| POST class-rosters-batch | 999.7 | 3074.5 | 3074.5 | 6390 | 100 | {"200":10} |

Raw data: `docs/perf/live-after.json`
