# DEMO-04.2.2-R5.6.2-R6.1-T4.4.6 — Live Spanish Extraction Verification Report (After Deterministic Status Derivation)

- **Date:** 2026-12-23
- **Milestone:** `DEMO-04.2.2-R5.6.2-R6.1` — Task 4.4.6
- **Explicit Decision:** **`PASS`**

---

## 1. Preflight Evidence

- **T4.4.5 Implementation:** `deriveSchedulingExtractionMetadataStatus()` integrated into `validateSchedulingExtractionResult()` ([scheduling-extraction.contract.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/contracts/scheduling-extraction.contract.ts)), with T4.4.5 regression suites passing (`3` suites, `80` tests).
- **Ollama Connectivity & Model:** `OLLAMA_REACHABLE=True`, `QWEN3_4B_AVAILABLE=True` (`http://127.0.0.1:11434`, `qwen3:4b`).
- **Live Test Gate:** `scheduling-extraction.live.integration.spec.ts` gated by `AI_SCHEDULING_EXTRACTION_LIVE_TEST === 'true'`.

---

## 2. Exact Command & Execution Environment

```powershell
$env:AI_SCHEDULING_EXTRACTION_LIVE_TEST = "true"
pnpm nx test api --testPathPattern="scheduling-extraction.live.integration.spec.ts" --no-coverage --watchAll=false
```

- `AI_SCHEDULING_EXTRACTION_LIVE_TEST=true` was set **only** for this single test command (`RUN_OLLAMA_LIVE_TESTS` was not set).
- No source, test, prompt, `.env`, DB, or API/frontend service changes were made.

---

## 3. Test Result & Duration

- **Exit Code:** `0`
- **Test Suites:** `1 passed, 1 total`
- **Tests:** `1 passed, 1 total` (`0` skipped, `0` failed)
- **Duration:** `20.729 s` total Jest run (`10,035 ms` test execution, within the `30,000 ms` shared budget)

---

## 4. Individual Acceptance Criteria

| #     | Criterion                                                                           | Result   | Evidence                                                              |
| ----- | ----------------------------------------------------------------------------------- | -------- | --------------------------------------------------------------------- |
| **1** | Valid extraction result with `schemaVersion === 1`                                  | **PASS** | `validateSchedulingExtractionResult()` & `schemaVersion === 1` passed |
| **2** | No prohibited extraction fields                                                     | **PASS** | `PROHIBITED_EXTRACTION_FIELDS` check passed                           |
| **3** | Acceptable completion metadata                                                      | **PASS** | Accepted by `assertAcceptableCompletionState()` on Attempt 1          |
| **4** | Execution within shared 30-second budget                                            | **PASS** | Completed in `10,035 ms` (`< 30,000 ms`)                              |
| **5** | `intent === 'CREATE_APPOINTMENT'`                                                   | **PASS** | Verified at line 57 & extractor log                                   |
| **6** | Beneficiary `PRESENT` with `rawMention` matching Joan Peterson                      | **PASS** | Verified at lines 58–59                                               |
| **7** | Requested date `PRESENT` resolving to `2026-12-29`                                  | **PASS** | Verified at lines 60–64                                               |
| **8** | Assigned professional, requested time, and service type remain `ABSENT` with `null` | **PASS** | Verified at lines 45–50                                               |
| **9** | Authoritative `metadata.status === 'INCOMPLETE'`                                    | **PASS** | Verified at line 65 & extractor log (`status=INCOMPLETE`)             |

---

## 5. Sanitized Extraction & Completion Diagnostics

- **Extractor Log:**
  `[Nest] 25876 - 23/12/2026, 9:05:02 a.m. LOG [SchedulingIntentExtractorService] Extraction succeeded: intent=CREATE_APPOINTMENT status=INCOMPLETE attempts=1 model=qwen3:4b correlationId=none executionId=none`
- **Attempts & Retry:** `attempts=1` (no retry needed).
- **Completion Metadata:** Accepted on Attempt 1 (`'stop'` / `'tool_calls'`; detailed failure-path telemetry is emitted only on failed attempts).

---

## 6. Evidence of Deterministic Status Derivation

- The pre-derivation model-provided `metadata.status` is not emitted in existing success logs (and no extra logging was added).
- `validateSchedulingExtractionResult()` deterministically invoked `deriveSchedulingExtractionMetadataStatus()` after Zod and semantic validation, returning `metadata.status = 'INCOMPLETE'` (confirmed both by `status=INCOMPLETE` in `SchedulingIntentExtractorService` logs and `expect(validated.metadata.status).toBe('INCOMPLETE')` passing in Jest).

---

## 7. Runtime & Scope Safety Confirmation

- No source code, tests, prompts, fixtures, `.env`, or persistent configuration were modified.
- No API, frontend, or PostgreSQL services were started, stopped, or restarted.
- No database writes, migrations, LangGraph executions, or appointment/booking operations occurred.

---

## 8. Explicit Final Decision

**`PASS`**
