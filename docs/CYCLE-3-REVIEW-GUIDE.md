# Human review guide — cycle 3 findings vs applied fixes

> **Superseded for `missing_marks`.** Cycle 4 (CYCLE-4-HUMAN-REVIEW.md) found
> that the live verification below validated a fabricated shape: real marks
> live in `assessment_marks` with no `assessmentId`, and
> `assessment_schedule` has no `published` field. The `missing_marks` alert
> is removed from this change. The attendance findings still stand.

Reviewer: `nvidia/stepfun-ai/step-5-preview`, read-only subagent, artifact + contract only.
Cycle 3 verdict: **BLOCK**. Fixes were applied after the loop; no fourth cycle ran
(skill stop condition). This document is what a human needs to review.

Artifacts: `server/services/student-insights.js`, `server/services/smart-alert-rules.js`,
`server/utils/smart-alert-cron.js`, tests in `server/__tests__/`.

## A — Rate integrity

| Finding | Fix | Where | Residual |
|---|---|---|---|
| A1 flat-field keys silently dropped → inflated rate | Unknown count keys now return `UNKNOWN` | `student-insights.js:32-56` | none |
| A2 two input shapes had different vocabularies | One `COUNTING`/`NON_COUNTING`/`FIELD_TO_STATUS` vocabulary for both shapes | `:13-15` | input shape still matters; documented in header |
| A3 one unrecognised row nulled the whole window | Now: `holiday/excluded/partial` skipped; truly unknown status → `UNKNOWN` | `:39-43` | a single unknown status still suppresses the alert (conservative by design) |
| A4 unknown and no-data indistinguishable | Still one `UNKNOWN` value | `:19` | **accepted trade-off** — no admin-alert distinction yet |

## B — Status vocabulary

| Finding | Fix | Where | Residual |
|---|---|---|---|
| B1 invalid statuses `excused`, `authorized_absence` admitted | Removed from accepted set | `:13-15` | none |
| B2 live `partial` status from e-learning webhook caused null rate | Explicitly skipped as non-counting | `:14`, `:40` | partial-only window → no rate, no alert |
| B3 holiday/excluded in denominator → false mass alerts | Skipped from denominator | `:14`, `:40` | aligns with "school days attended" prose |
| B4 hand-maintained enum copy | Still a local copy | `:13-15` | **accepted trade-off** — shared enum extraction is separate work |

## C — Coupling to the only caller

| Finding | Fix | Where | Residual |
|---|---|---|---|
| C1 cron mixed per-subject / virtual-class rows into the denominator | Query now filters `subjectId: null` | `smart-alert-cron.js:31` | denominator is register rows, not calendar days; prose says "recorded statuses" |
| C2 `"(period unknown)"` + appended `"Window: last 30 days."` | Copy now says "recorded statuses" + explicit window | `:91` | no period object passed to the line builder — deliberately worded without one |
| C3 trusted `atRisk` flag; `NaN`/`250%`/`undefined` rendered | Strict finite guards; threshold phrase only when consistent | `student-insights.js:82-114` | a caller can still pass a stale `atRisk`; the line only claims breach when rate < 80 |

## D — Wording bugs

| Finding | Fix | Where | Residual |
|---|---|---|---|
| D1 `"80% … below 80%"` | `"just below the threshold on unrounded figures"` | `:93` | clearer but still a rounded display number |
| D2 `Number(null)===0` → "Average is 0", "totalling 0" | Strict null guards for amount/average/delta | `:101-112` | none |
| D3 invented "previous term" comparison | Removed; "no comparable figure supplied" when absent | `:108-112` | none |

## E — Dedupe key

| Finding | Fix | Where | Residual |
|---|---|---|---|
| E1 BigInt throws | Throws `TypeError` explicitly | `student-insights.js:69-79` | loud failure instead of silent corruption |
| E2 `NaN`/`Infinity`/`-0` collisions | Only string/number/null accepted; JSON array | `:74-79` | `-0` and `0` still stringify identically |
| E3 all object ids collide | Objects rejected | `:78` | none |
| E4 string input → one shared key | Object shape required | `:70-71` | none |
| E5 no shape discriminator | Fixed 4-element order | `:74` | **accepted trade-off** — no version tag |

## F — Other

| Finding | Fix | Where | Residual |
|---|---|---|---|
| F1 dead `denominator <= 0` branch | Still present | `:57` | harmless |
| F2 inconsistent input tolerance | Records branch normalises case/spelling; fields branch strict | `:39-56` | documented |
| F3 `_count` gaps (`'007'`, huge numbers) | Safe-integer + canonical digit regex | `:21-30` | none |
| F4 unescaped school-controlled labels | Not changed | — | **accepted trade-off** — same posture as existing notification copy |
| F5 empty-data divergence vs growth profile (0% vs null) | Not changed | — | **accepted trade-off** — changing it touches report cards |
| F6 third rounding style | Not changed | — | **accepted trade-off** |
| F7 undocumented precedence | Header now states shape rules | `:1-9` | none |

## G — Tests

Tests updated for the production path: raw status records, holiday/excluded/partial,
corrupt counts, null input, boundary 79.95%, dedupe shape/BigInt, zero delta,
and the rendered wording. 18/18 server tests pass.

Live system verification (server on 3015, local MongoDB, real Firebase):
- mocked triggers produced `attendance_risk` + `missing_marks`
- in-app messages written to the correct parent/teacher recipients
- FCM delivered `sent: 1` to a live Chrome token, with the correct `eventKey`

## What a reviewer must decide

1. Are the accepted trade-offs acceptable? (E5, F4, F5, F6, A4, B4, C1)
2. Should a fourth review cycle run despite the 3-cycle stop condition?
3. Only then: commit scoped to these files — both repos contain unrelated uncommitted work.
