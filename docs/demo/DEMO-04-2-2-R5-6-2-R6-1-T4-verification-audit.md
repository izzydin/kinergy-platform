# DEMO-04.2.2-R5.6.2-R6.1-T4 — Verification Audit Report

- **Date:** 2026-12-22
- **Target Reviewed:** [DEMO-04-2-2-R5-6-2-R6-1-T4-implementation-report.md](file:///c:/Projects/kinergy-platform/docs/demo/DEMO-04-2-2-R5-6-2-R6-1-T4-implementation-report.md)
- **Audit Mode:** Strictly read-only (no source, test, config, DB, or runtime changes; live Ollama test not executed)

---

## 6.1 Executive Decision

**`BLOCKED`**

`OllamaChatToolLLMAdapter.normalizeResponse()` correctly maps `done_reason: 'length'` -> `finishReason: 'length'` and unknown/`done: false` -> `finishReason: 'unknown'`. However, `SchedulingIntentExtractorService.extract()` **never inspects `rawResult.metadata.finishReason` or `doneReason` on the success path**. Consequently, a truncated (`finishReason: 'length'`) or incomplete/unknown (`finishReason: 'unknown'`, `done: false`) response whose partial JSON happens to pass Zod and semantic validation is accepted and returned as a successful extraction.

---

## 6.2 Findings

| ID          | Severity          | Source File & Method                                                                                                                                                                                                                                                                                                              | Evidence from Implementation                                                                                                                                                                                                                                                                          | Test Coverage                                                                                                                                                                                                | Impact                                                                                                                                                                                        | Required Action                                                                                                                                                            |
| ----------- | ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **F-T4-01** | **High**          | [scheduling-intent-extractor.service.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/services/scheduling-intent-extractor.service.ts#L137-L159) (`SchedulingIntentExtractorService.extract()`)                                                                                                                     | `extract()` calls `invokeProvider()`, `parseStructuredCandidate()`, and `validateCandidate()`, and returns success without checking `rawResult.metadata.finishReason` or `doneReason`. `finishReason`/`doneReason` are only read in `logAttemptFailure()` on exceptions.                              | Adapter unit tests cover mapping `'length'` and `'unknown'`, but **zero** extractor unit tests pass valid JSON with `finishReason: 'length'` or `'unknown'` to `SchedulingIntentExtractorService.extract()`. | Truncated (`length`) or abnormal (`unknown`, `done: false`) Ollama responses with valid partial JSON are silently accepted as complete extractions.                                           | Enforce completion-metadata guard in `SchedulingIntentExtractorService.extract()` before parsing/accepting, and add unit tests for valid JSON with `length` and `unknown`. |
| **F-T4-02** | **Informational** | [scheduling-routing-classifier.service.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/services/scheduling-routing-classifier.service.ts#L129-L143), [scheduling-intent-extractor.service.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/services/scheduling-intent-extractor.service.ts#L90-L130) | Classifier passes `remainingMs = Math.ceil(budget.deadlineMonotonicMs - performance.now())` and `signal: budget.deadlineSignal`. Extractor creates a local `deadlineMonotonicMs` from `request.timeoutMs`, while forwarding `request.signal` (`budget.deadlineSignal`) to `OllamaChatToolLLMAdapter`. | Covered by `scheduling-intent-extractor.service.spec.ts` (budget exhaustion & remaining-budget clamping) and `ollama-chat-tool-llm.adapter.spec.ts` (timeout clamping).                                      | Snapshot handoff introduces `< 1 ms` local drift (+ `<= 1 ms` `Math.ceil`), which cannot extend the turn beyond 30,000 ms because `budget.deadlineSignal` remains authoritative on `fetch()`. | None required.                                                                                                                                                             |
| **F-T4-03** | **Informational** | [scheduling-extraction.live.integration.spec.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/__tests__/scheduling-extraction.live.integration.spec.ts#L1-L66)                                                                                                                                                      | Gated by `AI_SCHEDULING_EXTRACTION_LIVE_TEST === 'true'` (`describe.skip` by default). Imports only `OllamaChatToolLLMAdapter`, `DEFAULT_AI_CONFIG`, and extraction contract/service. Uses `AI_OLLAMA_BASE_URL` / `AI_CHAT_MODEL` (defaults `127.0.0.1:11434`, `qwen3:4b`).                           | Verified skipped by default in `task-2027` / Audit D (`1 skipped` suite).                                                                                                                                    | Properly isolated from LangGraph, Prisma, and booking services; however, once F-T4-01 is fixed, live runs will also enforce acceptable completion metadata.                                   | Optionally assert `outcome` completion metadata indirectly via extractor enforcement once F-T4-01 is resolved.                                                             |

---

## 6.3 Required Matrices

### 1. Completion Metadata Mapping and Extraction Acceptance Matrix

| Ollama Raw Response                                     | Adapter `finishReason`       | Adapter `doneReason` | Extractor Behavior (Current Source)      | Expected Invariant                                    |
| ------------------------------------------------------- | ---------------------------- | -------------------- | ---------------------------------------- | ----------------------------------------------------- |
| `done: true, done_reason: 'stop'`                       | `'stop'` (or `'tool_calls'`) | `'stop'`             | Accepted if valid JSON + Zod + semantics | Accept                                                |
| `done: true, done_reason: 'length'` (valid JSON)        | `'length'`                   | `'length'`           | **Accepted (DEFECT F-T4-01)**            | **Reject**                                            |
| `done: true, done_reason: 'unload'` (valid JSON)        | `'unknown'`                  | `'unload'`           | **Accepted (DEFECT F-T4-01)**            | **Reject**                                            |
| `done: false` (missing `done_reason`, valid JSON)       | `'unknown'`                  | `undefined`          | **Accepted (DEFECT F-T4-01)**            | **Reject**                                            |
| Missing `done_reason` (`done` omitted/true, valid JSON) | `'stop'` (or `'tool_calls'`) | `undefined`          | Accepted                                 | Accept (missing optional metadata handled gracefully) |

### 2. Test Coverage Matrix for Truncation and Unknown Completion States

| Scenario                  | Adapter mapping tested?                          | Extractor rejection tested?                             | Valid JSON tested?                                                                                          |
| ------------------------- | ------------------------------------------------ | ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `finishReason: length`    | **Yes** (`ollama-chat-tool-llm.adapter.spec.ts`) | **No**                                                  | **No** (adapter tests `{"partial":true}` only at adapter layer, not via `SchedulingIntentExtractorService`) |
| `finishReason: unknown`   | **Yes** (`ollama-chat-tool-llm.adapter.spec.ts`) | **No**                                                  | **No**                                                                                                      |
| `done: false`             | **Yes** (`ollama-chat-tool-llm.adapter.spec.ts`) | **No**                                                  | **No**                                                                                                      |
| Valid JSON with `length`  | **Yes** (adapter only)                           | **No**                                                  | **No** (not tested end-to-end through extractor)                                                            |
| Valid JSON with `unknown` | **No** (adapter test used non-JSON `'partial'`)  | **No**                                                  | **No**                                                                                                      |
| Normal `stop`             | **Yes**                                          | **Yes** (`scheduling-intent-extractor.service.spec.ts`) | **Yes**                                                                                                     |

### 3. Live Test Configuration and Isolation Matrix

| Check                             | Verified Result                                                                                                                                                    |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Default skip mechanism            | `process.env['AI_SCHEDULING_EXTRACTION_LIVE_TEST'] === 'true' ? describe : describe.skip` (`scheduling-extraction.live.integration.spec.ts:8-9`)                   |
| Env-driven endpoint & model       | `AI_OLLAMA_BASE_URL` (fallback `http://127.0.0.1:11434`), `AI_CHAT_MODEL` (fallback `qwen3:4b`)                                                                    |
| Provider & adapter                | `OllamaChatToolLLMAdapter` + `SchedulingIntentExtractorService` (`preferJsonSchemaFormat: true`)                                                                   |
| Spanish prompt & reference date   | `'Quiero agendar una cita para Joan Peterson el 2026-12-29'`, `referenceDateIso: '2026-12-22'`, `timeoutMs: 30_000`                                                |
| Deterministic vs. semantic checks | Separated: schema/version/prohibited-fields/absent professional, time, service vs. `CREATE_APPOINTMENT`, `INCOMPLETE`/`AMBIGUOUS`, `Joan`/`Peterson`, `2026-12-29` |
| Mutation / DB / Graph isolation   | **Verified:** zero imports of LangGraph, `SchedulingTurnRouterService`, Prisma, or appointment/booking repositories                                                |
| Live execution status             | **Not executed** (skipped by default; read-only audit constraint)                                                                                                  |

### 4. Deadline Propagation and Timeout-Boundary Matrix

| Stage                                               | Mechanism                                                                            | Monotonic?                                                 | Clamped?                                               | Authoritative Abort                                            |
| --------------------------------------------------- | ------------------------------------------------------------------------------------ | ---------------------------------------------------------- | ------------------------------------------------------ | -------------------------------------------------------------- |
| `RAGTurnPipelineAdapter.executeTurn()`              | `createSchedulingTurnBudget(30_000, command.signal)`                                 | Yes (`performance.now()`)                                  | N/A (root 30,000 ms)                                   | `budget.deadlineSignal`                                        |
| `SchedulingRoutingClassifierService.classifyTurn()` | `getRemainingSchedulingBudgetMs(budget)`                                             | Yes (`Math.ceil(deadlineMonotonicMs - performance.now())`) | Rejects if `<= 0`                                      | `budget.deadlineSignal` forwarded                              |
| `SchedulingIntentExtractorService.extract()`        | Local `deadlineMonotonicMs` from `request.timeoutMs`; re-checks before Attempt 1 & 2 | Yes (`performance.now()`)                                  | Rejects if `<= 0`; Attempt 2 gets `remainingMs`        | `request.signal` (`budget.deadlineSignal`) checked & forwarded |
| `OllamaChatToolLLMAdapter.generateChatWithTools()`  | `Math.min(configuredTimeoutMs [20,000], Math.max(1, options.timeoutMs))`             | `setTimeout`                                               | Yes (never exceeds `options.timeoutMs` or `20,000 ms`) | `options.signal` (`budget.deadlineSignal`) aborts `controller` |

**Snapshot Drift Calculation:**

- Original deadline: $T_0 + 30{,}000\text{ ms}$.
- Snapshot handoff (`getRemainingSchedulingBudgetMs` -> extractor `performance.now()`): `< 1 ms` synchronous call + `<= 1 ms` `Math.ceil` rounding.
- Because `budget.deadlineSignal` is forwarded as `request.signal` to `fetch(..., { signal: controller.signal })`, the root `30,000 ms` timer aborts any in-flight HTTP call at $T_0 + 30{,}000\text{ ms}$ regardless of snapshot rounding.

---

## 6.4 Audit D — Verification of Previously Reported Results

- **Independently Verified (Read-Only Non-Live Run):**
  `pnpm nx test api --testPathPattern="ollama-chat-tool-llm.adapter.spec|scheduling-extraction.contract.spec|scheduling-intent-extractor.service.spec|scheduling-extraction.live.integration.spec" --no-coverage`
  - Exit `0`: `Test Suites: 1 skipped, 3 passed, 3 of 4 total`; `Tests: 2 skipped, 41 passed, 43 total`.
  - Opt-in live tests remained skipped.
- **Previously Reported in T4 (Not Re-Run in This Audit):**
  - `pnpm typecheck` (exit `0`), `pnpm nx lint api` (exit `0`, `12` unrelated warnings), `pnpm nx build api` (exit `0`).

---

## 6.5 Remediation Recommendation (Do Not Implement Here)

1. **In `SchedulingIntentExtractorService.extract()`** (immediately after `rawResult = await this.invokeProvider(...)`):
   - If `rawResult.metadata.finishReason === 'cancelled'`, throw `SchedulingExtractionException('EXTRACTION_CANCELLED', 'Scheduling extraction was cancelled.')`.
   - If `rawResult.metadata.finishReason === 'length'`, throw `SchedulingExtractionException('EXTRACTION_MALFORMED_OUTPUT', 'LLM response was truncated before completion.')` (or non-retryable `EXTRACTION_PROVIDER_FAILED`; note `EXTRACTION_MALFORMED_OUTPUT` allows 1 bounded retry if budget remains, whereas `EXTRACTION_PROVIDER_FAILED` fails immediately — either guarantees a truncated response is **never** accepted as a successful extraction).
   - If `rawResult.metadata.finishReason === 'unknown'`, throw `SchedulingExtractionException('EXTRACTION_PROVIDER_FAILED', 'LLM provider returned an unknown completion state.')` (non-retryable, fail closed).
2. **In `scheduling-intent-extractor.service.spec.ts`:**
   - Add deterministic tests where `rawResult` contains **valid** scheduling extraction JSON alongside `finishReason: 'length'` (`doneReason: 'length'`) and `finishReason: 'unknown'` (`doneReason: 'unload'`), asserting that `extract()` rejects both and never returns a successful extraction.

---

## 6.6 Authorization Decision

- **Is Task 4 fully accepted?** **No (`BLOCKED`).**
- **Is a separate remediation task required?** **Yes** — a narrowly scoped remediation task (**Task 4.1**) is required to enforce `finishReason: 'length'` and `finishReason: 'unknown'` rejection in `SchedulingIntentExtractorService.extract()` with unit tests.
- **Exact next action to authorize:** Authorize **Task 4.1 — Extractor Completion-Reason Rejection & Regression Tests** before authorizing live Ollama test execution (`AI_SCHEDULING_EXTRACTION_LIVE_TEST=true`), API restart, or `R5.6.2-R4` browser regression.
