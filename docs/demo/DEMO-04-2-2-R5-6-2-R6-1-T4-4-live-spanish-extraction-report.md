# DEMO-04.2.2-R5.6.2-R6.1-T4.4 — Live Spanish Extraction Verification Report

- **Date:** 2026-12-22
- **Milestone:** `DEMO-04.2.2-R5.6.2-R6.1` — Task 4.4
- **Explicit Decision:** **`FAIL`**

---

## 1. Preflight Results

- **Source State:** Accepted T4.3 and T4.3.1 changes (`scheduling-extraction.prompt.ts`, `scheduling-extraction.contract.ts`, `scheduling-intent-extractor.service.ts`) present; `scheduling-extraction.live.integration.spec.ts` gated by `AI_SCHEDULING_EXTRACTION_LIVE_TEST === 'true'`.
- **Ollama Connectivity & Model:** `OLLAMA_REACHABLE=True`, `QWEN3_4B_AVAILABLE=True` (`http://127.0.0.1:11434`, `qwen3:4b`).
- **Running Services:** `API_PID_23208_RUNNING=True` (untouched).

---

## 2. Execution Command & Result

```powershell
$env:AI_SCHEDULING_EXTRACTION_LIVE_TEST = "true"
pnpm nx test api --testPathPattern="scheduling-extraction.live.integration.spec.ts" --no-coverage --watchAll=false
```

- **Exit Code:** `1`
- **Test Suites:** `1 failed, 1 total`
- **Tests:** `1 failed, 1 total` (`0` skipped)
- **Duration:** `23.146 s` total Jest run (`10,929 ms` test case; well within the `30,000 ms` shared deadline)
- **Extractor Log:**
  `[Nest] 7252 - 22/12/2026, 7:46:39 p.m. LOG [SchedulingIntentExtractorService] Extraction succeeded: intent=CREATE_APPOINTMENT status=COMPLETE attempts=1 model=qwen3:4b correlationId=none executionId=none`
- **Note on Telemetry:** Because `extract()` succeeded on Attempt 1, `logAttemptFailure()` was not invoked; `doneReason`, `promptTokens`, `completionTokens`, and `remainingBudgetMs` are not emitted on the `Extraction succeeded` log line.

---

## 3. Deterministic Contract & Semantic Assertion Breakdown

| Criterion                                             | Status          | Observed Evidence                                                                                                                              |
| ----------------------------------------------------- | --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Extraction returns valid result                       | **Passed**      | `attempts=1` (`10,929 ms`), passed `validateSchedulingExtractionResult()`                                                                      |
| `schemaVersion === 1`                                 | **Passed**      | Line 40 passed                                                                                                                                 |
| No prohibited fields                                  | **Passed**      | Lines 41–44 passed                                                                                                                             |
| Assigned professional not invented (`ABSENT`, `null`) | **Passed**      | Lines 45–46 passed                                                                                                                             |
| Requested time not invented (`ABSENT`, `null`)        | **Passed**      | Lines 47–48 passed                                                                                                                             |
| Service type not invented (`ABSENT`, `null`)          | **Passed**      | Lines 49–50 passed                                                                                                                             |
| Semantic validator accepted result                    | **Passed**      | `validateSchedulingExtractionSemantics()` accepted all 7 entities on Attempt 1 (original `ABSENT_WITH_NON_NULL_RAW_VALUE` failure is resolved) |
| `intent === 'CREATE_APPOINTMENT'`                     | **Passed**      | Line 57 passed                                                                                                                                 |
| `metadata.status` in `['INCOMPLETE', 'AMBIGUOUS']`    | **FAILED**      | Line 58 threw: `Expected value: "COMPLETE"`, `Received array: ["INCOMPLETE", "AMBIGUOUS"]`                                                     |
| Beneficiary & requested date assertions (lines 59–64) | **Not reached** | Jest aborted test execution at line 58                                                                                                         |

---

## 4. Failure Boundary & Root-Cause Classification

- **Failure Boundary:** **Test-case semantic assertion (`scheduling-extraction.live.integration.spec.ts:58`) — model-output `metadata.status` quality issue**, NOT a provider, completion-metadata, JSON/schema, prohibited-field, normalization, semantic-validator, retry, or budget defect.
- **Analysis:** `qwen3:4b` followed the new T4.3 `Entity Status Rules` (`attempts=1`, zero semantic contradictions, zero invented professional/time/service), but labeled `metadata.status` as `"COMPLETE"` (indicating extraction itself finished) rather than `"INCOMPLETE"` (indicating missing booking slots). Note that downstream `SchedulingClarificationGraph` determines clarification deterministically from resolved/missing booking fields rather than `metadata.status`.

---

## 5. Runtime Safety Confirmation

- API `PID 23208` and frontend `task-716` were **not** restarted or stopped.
- PostgreSQL, `.env`, runtime feature flags, and source/test files were **not** modified.
- Zero LangGraph workflows, appointments, or booking mutations were executed.

---

## 6. Final Decision

**`FAIL`**

**Next Step:** Requires a separate review/audit of `metadata.status` semantics (`COMPLETE` vs `INCOMPLETE` in `scheduling-extraction.prompt.ts` and/or `validateSchedulingExtractionSemantics()` vs. `scheduling-extraction.live.integration.spec.ts:58`) before authorizing any change or re-running the live test.
