# DEMO-04.2.2-R5.6.2-R6.1-T4.4.3 — Isolated Live Spanish Extraction Report

- **Date:** 2026-12-23
- **Milestone:** `DEMO-04.2.2-R5.6.2-R6.1` — Task 4.4.3
- **Explicit Decision:** **`FAIL`**

---

## 1. Preflight Evidence

- **Source State:** Accepted T4.4.2 changes present in [scheduling-extraction.prompt.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/prompts/scheduling-extraction.prompt.ts) and [scheduling-extraction.live.integration.spec.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/__tests__/scheduling-extraction.live.integration.spec.ts).
- **Ollama Readiness (from T4.4.3-R1):** `OLLAMA_PID=26476`, `ollama version is 0.40.16`, listening on `127.0.0.1:11434`, `qwen3:4b` available (`QWEN3_4B_READY=True`).
- **Local Services:** API and frontend remained stopped (not restarted).

---

## 2. Exact Execution Command & Environment Scope

```powershell
$env:AI_SCHEDULING_EXTRACTION_LIVE_TEST = "true"
pnpm nx test api --testPathPattern="scheduling-extraction.live.integration.spec.ts" --no-coverage --watchAll=false
```

- `AI_SCHEDULING_EXTRACTION_LIVE_TEST=true` was scoped strictly to this single test command; `RUN_OLLAMA_LIVE_TESTS` was not set.

---

## 3. Test Execution Result & Diagnostics

- **Exit Code:** `1`
- **Test Suites:** `1 failed, 1 total`
- **Tests:** `1 failed, 1 total` (`0` skipped)
- **Duration:** `27.325 s` total Jest run (`11,124 ms` test execution; well within the `30,000 ms` budget)
- **Extractor Log:**
  `[Nest] 3424 - 23/12/2026, 8:56:49 a.m. LOG [SchedulingIntentExtractorService] Extraction succeeded: intent=CREATE_APPOINTMENT status=COMPLETE attempts=1 model=qwen3:4b correlationId=none executionId=none`
- **Attempts & Retry:** `attempts=1` (no retry triggered; `extract()` succeeded on Attempt 1). Because Attempt 1 succeeded, failure-path telemetry (`doneReason`, token counts, `remainingBudgetMs`) was not emitted.
- **Exact Assertion Failure (`scheduling-extraction.live.integration.spec.ts:65`):**
  ```text
  expect(validated.metadata.status).toBe('INCOMPLETE')
  Expected: "INCOMPLETE"
  Received: "COMPLETE"
  ```

---

## 4. Acceptance Criteria Results

| #     | Criterion                                                                           | Result   | Evidence                                                                               |
| ----- | ----------------------------------------------------------------------------------- | -------- | -------------------------------------------------------------------------------------- |
| **1** | Valid extraction result with `schemaVersion === 1`                                  | **PASS** | `validateSchedulingExtractionResult()` and `schemaVersion === 1` passed (`attempts=1`) |
| **2** | No prohibited extraction fields                                                     | **PASS** | `PROHIBITED_EXTRACTION_FIELDS` check passed                                            |
| **3** | Acceptable completion metadata                                                      | **PASS** | Accepted by `assertAcceptableCompletionState()` on Attempt 1                           |
| **4** | Execution within shared 30-second budget                                            | **PASS** | Completed in `11,124 ms` (`< 30,000 ms`)                                               |
| **5** | `intentClassification.intent === 'CREATE_APPOINTMENT'`                              | **PASS** | Passed at line 57                                                                      |
| **6** | Beneficiary `PRESENT` with `rawMention` matching Joan Peterson                      | **PASS** | Passed at lines 58–59                                                                  |
| **7** | Requested date `PRESENT` with `2026-12-29`                                          | **PASS** | Passed at lines 60–64                                                                  |
| **8** | Assigned professional, requested time, and service type remain `ABSENT` with `null` | **PASS** | Passed at lines 45–50                                                                  |
| **9** | `metadata.status === 'INCOMPLETE'`                                                  | **FAIL** | Line 65 threw: `Expected: "INCOMPLETE"`, `Received: "COMPLETE"`                        |

---

## 5. Failure Boundary & Recommendation

- **Failure Boundary:** **Test assertion (`scheduling-extraction.live.integration.spec.ts:65`) due to model-emitted `metadata.status = "COMPLETE"`**, despite explicit T4.4.2 prompt instructions.
- **Recommendation:** Conduct a focused root-cause audit on whether `metadata.status` should be deterministically enforced/validated (or computed) against `SCHEDULING_INTENT_DEFINITIONS[intent].requiredSignals` rather than relying solely on `qwen3:4b` prompt compliance for `metadata.status`.

---

## 6. Runtime & Scope Safety Confirmation

- No source code, tests, prompts, `.env`, or configuration files were modified.
- No API, frontend, or PostgreSQL services were started, stopped, or modified.
- No LangGraph workflows, database writes, migrations, or appointment/booking operations occurred.

---

## 7. Final Decision

**`FAIL`**
