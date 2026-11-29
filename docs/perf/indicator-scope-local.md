# Local API load test — indicator-scope-local

- Captured: 2026-11-29T18:42:07.977Z
- Node: v22.22.2 (win32)
- Concurrency: 10, duration: 12s per round, warmup: 2, rounds: 1
- Headline p95: median of 1 round(s)
- Database: msingi_perf (local MongoDB)

True client-side percentiles (not histogram buckets):

| Route | Requests | p50 | p90 | p95 | p99 | Max | Mean | RPS | OK% |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| GET auth-me | 3560 | 22.8 | 30.6 | 35.6 | 74.5 | 579.2 | 25.9 | 296.7 | 100 |
| POST login-credentials | 320 | 227.6 | 323 | 369.4 | 1590.2 | 1635.6 | 254.6 | 26.7 | 100 |
| GET student-dashboard | 686 | 141.3 | 233.1 | 243.5 | 278 | 395.7 | 159.3 | 57.2 | 100 |
| GET assessment-reminders | 2020 | 42.6 | 81.3 | 93.2 | 138.3 | 459.8 | 53.6 | 168.3 | 100 |
| GET indicator-definitions | 2470 | 37.7 | 75.5 | 83.4 | 105.4 | 148.9 | 45.1 | 205.8 | 100 |
| GET class-students | 3360 | 28.6 | 39.3 | 43.7 | 53.3 | 212.6 | 30.4 | 280 | 100 |
| POST class-rosters-batch | 3520 | 29.3 | 36.4 | 40.2 | 48 | 73.7 | 30.2 | 293.3 | 100 |
| GET parent-report | 5070 | 19.7 | 23.5 | 25.1 | 29.2 | 40.9 | 20.1 | 422.5 | 100 |
| GET school-asset | 3760 | 17.3 | 32.3 | 37.1 | 46.3 | 96.2 | 18.5 | 313.3 | 100 |

Status counts:

- **auth-me**: {"200":3560}
- **login-credentials**: {"200":320}
- **student-dashboard**: {"200":686}
- **assessment-reminders**: {"200":2020}
- **indicator-definitions**: {"200":2470}
- **class-students**: {"200":3360}
- **class-rosters-batch**: {"200":3520}
- **parent-report**: {"200":5070}
- **school-asset**: {"200":3760}

Raw data: `docs/perf/indicator-scope-local.json`
