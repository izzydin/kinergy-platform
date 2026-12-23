# DEMO-04.2.2-R5.6.2-R5 — Scheduling Intent Extraction Diagnostic Audit

- **Date:** 2026-12-22
- **Milestone:** `DEMO-04.2.2-R5.6.2-R5`
- **Audit Mode:** Read-only (no code, configuration, database, or runtime changes)
- **Explicit Decision:** **`READY FOR REMEDIATION DESIGN`**

---

## 1. Executive Summary

During `DEMO-04.2.2-R5.6.2-R4`, `SchedulingIntentExtractorService` failed repeatedly on `Quiero agendar una cita para Joan Peterson el 2026-12-29` (`EXTRACTION_SCHEMA_VALIDATION_FAILED` followed by `EXTRACTION_TIMEOUT` in Run 1 at `30,128.15 ms`; `EXTRACTION_SCHEMA_VALIDATION_FAILED` on both attempts in Run 2 at `19,698.55 ms`) and on `Para Joan Peterson con Therapist Demo el 2026-12-29` (`EXTRACTION_TIMEOUT` at `20,164.33 ms`).

A source-level audit of the real execution path identifies three confirmed structural weaknesses:

1. **JSON Schema (`payload['format']`) vs. Zod (`schedulingExtractionResultSchema`) Contract Mismatch:** `OllamaChatToolLLMAdapter` constrains `qwen3:4b` using `SCHEDULING_EXTRACTION_TOOL_DEFINITION.parameters` via Ollama's `format` parameter, which permits empty strings (`""`) and arbitrary date/time strings (`{ type: ['string', 'null'] }`), whereas Zod's `nonEmptyNullableString` (`z.string().trim().min(1).nullable()`) and regex validators (`/^\d{4}-\d{2}-\d{2}$/`, `/^([01]\d|2[0-3]):[0-5]\d$/`) reject them.
2. **Blind Retry Prompt & Mode Mismatch:** On `EXTRACTION_SCHEMA_VALIDATION_FAILED`, `SchedulingIntentExtractorService` retries with a static message that omits the specific Zod validation error and instructs the model to _"Call `record_scheduling_extraction`"_, even though `OllamaChatToolLLMAdapter` sends `format` (JSON-schema output) rather than `tools`.
3. **Diagnostic Blindness:** Neither `SchedulingIntentExtractorService` nor `OllamaChatToolLLMAdapter` logs the Zod validation failure details or raw model output (even behind a debug/diagnostic flag), making the exact failing field from `R5.6.2-R4` unrecoverable from existing logs.

---

## 2. Actual Source Execution Path

1. **`RAGTurnPipelineAdapter.executeTurn()`** ([rag-turn-pipeline.adapter.ts:88-168](file:///c:/Projects/kinergy-platform/apps/api/src/ai/adapters/rag/rag-turn-pipeline.adapter.ts#L88-L168))
   - Creates `budget` via `createSchedulingTurnBudget(DEFAULT_SCHEDULING_TURN_BUDGET_MS, command.signal)` (`30_000 ms`, [scheduling-turn-budget.ts:1-15](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/contracts/scheduling-turn-budget.ts#L1-L15)).
   - Inspects active workflow via `schedulingTurnRouter.inspectActiveWorkflow(command)` (`line 96`).
   - Calls `schedulingRoutingClassifier.classifyTurn({ ..., turnBudget: budget })` (`lines 126-135`).
   - If `classification.errorCode` is set, returns `{ outcome: 'FAILED', errorCode: 'ROUTING_CLASSIFICATION_FAILED' }` (`lines 137-159`).
2. **`SchedulingRoutingClassifierService.classifyTurn()`** ([scheduling-routing-classifier.service.ts:68-186](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/services/scheduling-routing-classifier.service.ts#L68-L186))
   - Computes `remainingMs = getRemainingSchedulingBudgetMs(budget)` (`line 129`) and invokes `this.extractor.extract({ ..., timeoutMs: remainingMs, signal: budget.deadlineSignal })` (`lines 136-144`).
   - On exception, checks `isDeterministicInformationalFallback(normalizedInput)` (`line 146`). If false and there is no active follow-up workflow, returns `{ category: 'UNKNOWN', errorCode: code, errorMessage: message }` (`lines 171-181`).
3. **`SchedulingIntentExtractorService.extract()`** ([scheduling-intent-extractor.service.ts:52-204](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/services/scheduling-intent-extractor.service.ts#L52-L204))
   - Computes `deadlineMonotonicMs = performance.now() + Math.max(1, request.timeoutMs)` (`lines 89-90`).
   - Loops `attempt = 1..MAX_EXTRACTION_ATTEMPTS` (`MAX_EXTRACTION_ATTEMPTS = 2`, `line 30`).
   - Checks `request.signal?.aborted` and `remainingMs <= 0` (`lines 93-112`).
   - Calls `invokeProvider(messages, request.signal, remainingMs)` (`line 114`, `lines 207-218`) with `temperature: 0`, `maxTokens: 2048`, `preferJsonSchemaFormat: true`.
   - Parses via `parseStructuredCandidate(rawResult)` (`lines 221-251`) and validates via `validateCandidate(candidate)` (`lines 254-263`).
   - Retries once only on `EXTRACTION_MALFORMED_OUTPUT` or `EXTRACTION_SCHEMA_VALIDATION_FAILED` (`lines 147-166`).
4. **`OllamaChatToolLLMAdapter.generateChatWithTools()`** ([ollama-chat-tool-llm.adapter.ts:103-222](file:///c:/Projects/kinergy-platform/apps/api/src/ai/adapters/llm/ollama-chat-tool-llm.adapter.ts#L103-L222))
   - Clamps `timeoutMs = Math.min(configuredTimeoutMs, Math.max(1, options.timeoutMs))`, where `configuredTimeoutMs = DEFAULT_AI_CONFIG.generationTimeoutMs = 20_000 ms` ([ai.config.ts:144](file:///c:/Projects/kinergy-platform/apps/api/src/ai/config/ai.config.ts#L144), [ollama-chat-tool-llm.adapter.ts:109-113](file:///c:/Projects/kinergy-platform/apps/api/src/ai/adapters/llm/ollama-chat-tool-llm.adapter.ts#L109-L113)).
   - Sets `stream: false`, `think: false`, `options: { temperature: 0, num_predict: 2048, num_ctx: 4096 }` (`lines 130-141`).
   - Because `options?.preferJsonSchemaFormat` is `true` and `tools.length === 1`, sets `payload['format'] = schemaTargetTool.parameters` and omits `payload['tools']` (`lines 144-157`).
   - Normalizes response in `normalizeResponse()` (`lines 251-306`).

---

## 3. Exact Extraction Contract

Defined in [scheduling-extraction.contract.ts:1-350](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/contracts/scheduling-extraction.contract.ts#L1-L350) and [scheduling-extraction.prompt.ts:19-163](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/prompts/scheduling-extraction.prompt.ts#L19-L163):

- **Top-level required keys (`.strict()` / `additionalProperties: false`):** `intentClassification`, `entities`, `metadata`.
- **`intentClassification`:**
  - `intent`: `enum` (`CHECK_AVAILABILITY`, `CREATE_APPOINTMENT`, `RESCHEDULE_APPOINTMENT`, `CANCEL_APPOINTMENT`, `UNKNOWN`).
  - `isClear`: `boolean`.
  - `ambiguityReason`: `nonEmptyNullableString` (`z.string().trim().min(1).nullable()`).
- **`entities` (all 7 sub-objects required, `.strict()`):**
  - `beneficiary` & `assignedProfessional`: `{ rawMention, normalizedName, status, ambiguityNote }` (`nonEmptyNullableString` + `status` enum `PRESENT | ABSENT | AMBIGUOUS | UNRECOGNIZED`).
  - `requestedDate`: `{ rawMention, normalizedIsoDate, status, ambiguityNote }` (`normalizedIsoDate` requires `/^\d{4}-\d{2}-\d{2}$/` or `null`).
  - `requestedTime`: `{ rawMention, normalizedTime24h, status, ambiguityNote }` (`normalizedTime24h` requires `/^([01]\d|2[0-3]):[0-5]\d$/` or `null`).
  - `appointmentReference`: `{ rawDescription, status, ambiguityNote }`.
  - `serviceType`: `{ rawMention, normalizedType, status, ambiguityNote }` (`normalizedType` is `AppointmentTypeEnum | null`).
  - `reason`: `{ rawMention, status }`.
- **`metadata` (required, `.strict()`):**
  - `schemaVersion`: literal `1`.
  - `status`: `enum` (`COMPLETE`, `INCOMPLETE`, `AMBIGUOUS`, `UNSUPPORTED`, `FAILED`).
  - `missingFields` & `ambiguousFields`: arrays of `SCHEDULING_MISSING_INFO_CODES` (11 enum values).
  - `unrecognizedValues`: array of `{ field, rawValue, reason }` (each non-empty trimmed string).
  - `sourceEvidence`: array of `{ field, excerpt }` (each non-empty trimmed string).
- **Prohibited fields (`assertNoProhibitedFields`, lines 318-338):** Rejects `actorId`, `tenantId`, `facilityId`, `roles`, `permissions`, `clientId`, `professionalId`, `therapistId`, `appointmentId` anywhere in the object tree.

### Contract Consistency Assessment

- **Consistent:** Required keys, `additionalProperties: false`/`.strict()`, enum lists, `schemaVersion: 1`, and `AppointmentTypeEnum` match between prompt schema and Zod.
- **Inconsistent (Confirmed Source Gap):**
  - Zod enforces `.trim().min(1)` on all nullable strings and `unrecognizedValues`/`sourceEvidence` strings, whereas the JSON Schema sent in `payload['format']` uses `{ type: ['string', 'null'] }` or `{ type: 'string' }` without `minLength: 1` or `pattern: "\\S"`.
  - Zod enforces regexes on `normalizedIsoDate` (`YYYY-MM-DD`) and `normalizedTime24h` (`HH:mm`), whereas the JSON Schema sent in `payload['format']` has no `pattern`.

---

## 4. Raw Model Output Evidence

**Unavailable from existing artifacts.** Neither `SchedulingIntentExtractorService`, `OllamaChatToolLLMAdapter`, nor `RAGTurnPipelineAdapter` logs raw Ollama payloads, `eval_count`, `done_reason`, or Zod field-level validation messages on failure. No raw model output is reconstructed or guessed.

### Adapter Envelope Handling (`OllamaChatToolLLMAdapter.normalizeResponse`, lines 251-306)

1. **Structured `tool_calls` array:** Normalized into `toolCalls[]` (`lines 263-273`). Invalid JSON arguments throw `MalformedToolCallException` -> `EXTRACTION_MALFORMED_OUTPUT` (not retried by `SchedulingIntentExtractorService`? Actually `EXTRACTION_MALFORMED_OUTPUT` **is** retried at `scheduling-intent-extractor.service.ts:150`).
2. **JSON embedded in `message.content` (when `preferJsonSchemaFormat` is `true`):** If `toolCalls.length === 0` and `content.trim()` parses as a JSON object, it is wrapped into a synthetic `ChatToolCall` named `record_scheduling_extraction` (`lines 275-288`).
3. **JSON fenced in markdown (` ```json ... ``` `) or invalid JSON:** `JSON.parse(content.trim())` fails silently in `normalizeResponse()`, falling back to `content`; `parseStructuredCandidate()` (`scheduling-intent-extractor.service.ts:238-250`) strips markdown fences and calls `JSON.parse(unfenced)`, throwing `EXTRACTION_MALFORMED_OUTPUT` if invalid.
4. **Empty content & no tool calls:** `parseStructuredCandidate()` throws `EXTRACTION_MALFORMED_OUTPUT` (`lines 231-236`).
5. **Truncated JSON (`done_reason === 'length'`):** Not checked before `JSON.parse`; surfaces as `EXTRACTION_MALFORMED_OUTPUT`.
6. **Missing `message` object:** Throws `GenerationFailedException` -> `EXTRACTION_PROVIDER_FAILED` (`lines 256-258`).

### Safest Way to Capture Raw Output in Future Controlled Local Diagnostic

Add temporary, non-persistent structured debug logging (or run a standalone local `fetch('http://127.0.0.1:11434/api/chat', ...)` script) in the isolated local environment using the exact `buildSchedulingExtractionMessages()` + `SCHEDULING_EXTRACTION_TOOL_DEFINITION.parameters` payload, logging `raw.done_reason`, `raw.eval_count`, `raw.message.content`, and `validateSchedulingExtractionResult()`'s `ZodError.issues` without exposing user/tenant secrets.

---

## 5. Validation Failure Analysis

- **Parsing:** `SchedulingIntentExtractorService.parseStructuredCandidate()` (`lines 221-251`).
- **Validation:** `validateCandidate()` (`lines 254-263`) calls `validateSchedulingExtractionResult(candidate)` (`scheduling-extraction.contract.ts:344-347`), which runs `assertNoProhibitedFields(candidate)` then `schedulingExtractionResultSchema.parse(candidate)`.
- **Error Detail Preservation:** `validateCandidate()` catches `ZodError`, interpolates `error.message` into `SchedulingExtractionException('EXTRACTION_SCHEMA_VALIDATION_FAILED', ...)`, **and discards it at runtime**:
  - `SchedulingIntentExtractorService` (`lines 157-159`, `193-195`) logs only `classified.code`, not `classified.message`.
  - Retry prompt (`lines 160-166`) is static and does **not** include the failing field paths or Zod error details.
  - Retry uses the exact same schema (`payload['format']`) and model settings (`temperature: 0`, `maxTokens: 2048`).
- **Confirmed Source-Level Defects vs. Runtime Hypotheses:**
  - **Confirmed Defect:** JSON Schema in `payload['format']` allows `""` and non-ISO date/time strings that Zod rejects.
  - **Confirmed Defect:** Retry prompt asks the model to _"Call `record_scheduling_extraction`"_ even though `tools` are omitted in `preferJsonSchemaFormat` mode, and gives zero feedback on which field failed.
  - **Runtime Hypothesis (requires raw-output capture):** `qwen3:4b` is likely emitting `""` (empty string) for one or more absent fields (`ambiguityReason`, `ambiguityNote`, `rawMention`, `normalizedName`, or `sourceEvidence[*].excerpt`) or a non-matching date/time format, causing Zod `.min(1)` / regex validation to fail on both attempts.

---

## 6. Timeout and Shared-Budget Analysis

- **Initial Budget:** `RAGTurnPipelineAdapter` creates `DEFAULT_SCHEDULING_TURN_BUDGET_MS = 30_000 ms` ([scheduling-turn-budget.ts:1](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/contracts/scheduling-turn-budget.ts#L1)).
- **Shared Across Attempts:** `SchedulingIntentExtractorService.extract()` computes `deadlineMonotonicMs` once from `request.timeoutMs` (`lines 89-90`) and passes `remainingMs` to each attempt (`lines 103-114`). Retry consumes the **same** budget.
- **Provider-Level Clamping:** `OllamaChatToolLLMAdapter` clamps every HTTP request to `Math.min(configuredTimeoutMs, remainingMs)` where `configuredTimeoutMs = 20_000 ms` (`ai.config.ts:144`, `ollama-chat-tool-llm.adapter.ts:109-113`).
- **Why Observed Durations Differed:**
  - **Run 1 Scenario A (`30,128.15 ms`):** Attempt 1 failed `EXTRACTION_SCHEMA_VALIDATION_FAILED` after `~16.3s`; Attempt 2 received the remaining `~13.7s` (less than `20,000 ms`), hitting the `30,000 ms` `deadlineSignal` (`EXTRACTION_TIMEOUT`). The `~128 ms` overrun is pre-budget turn dispatch/inspection (`inspectActiveWorkflow`) plus post-timeout error classification, metrics, and DB turn persistence.
  - **Run 1 Scenario C (`20,164.33 ms`):** Attempt 1 hit `OllamaChatToolLLMAdapter`'s `20,000 ms` per-call cap (`ProviderTimeoutException` -> `EXTRACTION_TIMEOUT`), which is **not** retried (`~164 ms` dispatch/DB overhead).
  - **Run 2 Scenario A (`19,698.55 ms`):** Attempt 1 failed `EXTRACTION_SCHEMA_VALIDATION_FAILED` in `~6.1s`; Attempt 2 also failed `EXTRACTION_SCHEMA_VALIDATION_FAILED` in `~13.6s` (no timeout reached).
- **Ollama Resource Continuation:** `fetch(..., { signal: controller.signal })` aborts the client HTTP request on timeout, closing the socket; however, Ollama's `llamacpp` runner is not explicitly cancelled via an Ollama API and may continue until the current eval batch completes or socket disconnect is processed.

---

## 7. Retry Behavior Analysis

- **Bounded:** Yes (`MAX_EXTRACTION_ATTEMPTS = 2`, `scheduling-intent-extractor.service.ts:30`).
- **Trigger:** Retries only `EXTRACTION_MALFORMED_OUTPUT` and `EXTRACTION_SCHEMA_VALIDATION_FAILED`; never retries `EXTRACTION_TIMEOUT`, `EXTRACTION_CANCELLED`, or `EXTRACTION_PROVIDER_UNAVAILABLE` (`lines 149-155`).
- **Corrective Prompt:** Static, non-specific, and misaligned with `format` JSON-schema mode (`lines 160-166`).
- **Budget Consumption:** Retry shares the single `30,000 ms` turn budget (`remainingMs`), so a slow Attempt 1 + Attempt 2 can exhaust the entire `30,000 ms` budget.
- **Duplicate Extraction:** Eliminated on the `ACTIVE_WORKFLOW` failure path via `preExtractedFailure` / `preExtractedOutcome` propagation in `R5.6.2-R2`; did not occur in `R5.6.2-R4` because `hasActiveWorkflow=false`.

---

## 8. Existing Test Coverage and Gaps

### Existing Coverage

- **Unit (`scheduling-extraction.contract.spec.ts`):** Covers valid structured extraction, empty result creation, invalid ISO date/time, empty strings, invalid `AppointmentTypeEnum`, unsupported `schemaVersion`, and prohibited fields.
- **Unit (`scheduling-intent-extractor.service.spec.ts`):** Covers tool-call extraction, fenced JSON fallback, bounded context turns (`6`), single retry on malformed JSON (`attempts: 2`), retry exhaustion on prohibited fields (`2` calls), no retry on `ProviderTimeoutException` / `LLMProviderUnavailableException`, and empty input / missing provider.
- **Unit (`ollama-chat-tool-llm.adapter.spec.ts`):** Covers tool serialization, `tool_calls` normalization, `MalformedToolCallException`, `UnsupportedToolCallingException`, HTTP 404/500, network failure, `AbortError` timeout, and caller `AbortSignal`.
- **Unit (`scheduling-turn-budget.spec.ts`):** Covers budget creation, clamping, caller cancellation, and deadline expiration.
- **Opt-in Live (`ollama-chat-tool-llm.adapter.spec.ts`):** Skipped by default (`RUN_OLLAMA_LIVE_TESTS=true`); only tests `find_available_slots`, **not** `SchedulingIntentExtractorService` with `preferJsonSchemaFormat: true`.

### Concrete Test Gaps

1. **No live-provider or contract-integration test for `SchedulingIntentExtractorService` + `OllamaChatToolLLMAdapter` (`preferJsonSchemaFormat: true`) against `qwen3:4b`** with Spanish booking prompts (`Quiero agendar una cita para Joan Peterson el 2026-12-29`).
2. **No unit test verifying `OllamaChatToolLLMAdapter` `format` JSON Schema parity with `schedulingExtractionResultSchema`** (e.g. empty string `""` or invalid date strings emitted under `format` mode).
3. **No unit test verifying `SchedulingIntentExtractorService` handling of `done_reason === 'length'` (truncated JSON) or diagnostic error logging.**
4. **No unit test for `SchedulingIntentExtractorService` mid-retry budget exhaustion** (Attempt 1 fails validation after `t1`, Attempt 2 clamped to `remainingMs` and hits `deadlineSignal`).

---

## 9. Root-Cause Classification

| Finding                                                                                            | Classification                 | Evidence                                                                                               |
| -------------------------------------------------------------------------------------------------- | ------------------------------ | ------------------------------------------------------------------------------------------------------ |
| `payload['format']` JSON Schema omits `minLength: 1` / regex patterns enforced by Zod              | **Confirmed defect**           | `scheduling-extraction.prompt.ts:16,56-107` vs `scheduling-extraction.contract.ts:154-190`             |
| Static retry prompt omits Zod error details and references tool-calling in `format` mode           | **Confirmed defect**           | `scheduling-intent-extractor.service.ts:160-166` vs `ollama-chat-tool-llm.adapter.ts:144-148`          |
| Zod validation errors and raw model output are not logged on `EXTRACTION_SCHEMA_VALIDATION_FAILED` | **Confirmed defect**           | `scheduling-intent-extractor.service.ts:157-159,193-195`                                               |
| `qwen3:4b` emits `""` or invalid date/time strings in `format` mode for Spanish booking prompt     | **Runtime hypothesis**         | Consistent with `EXTRACTION_SCHEMA_VALIDATION_FAILED` in Run 1 & Run 2; unconfirmed without raw output |
| `qwen3:4b` latency (`16–20s+` per call) approaches `20s` adapter cap and `30s` turn budget         | **Confirmed runtime behavior** | `R5.6.2-R4` logs (`30,128 ms`, `20,164 ms`, `19,699 ms`) + `ai.config.ts:144`                          |
| Exact field(s) failing Zod validation in `R5.6.2-R4`                                               | **Unresolved**                 | Raw model output and Zod issue paths were not logged                                                   |

---

## 10. Recommended Remediation Options (Ranked by Safety & Architectural Fit)

1. **Rank 1 (Safest, Diagnostic First): Add safe Zod-issue / raw-response diagnostic logging + run 1-turn local `qwen3:4b` probe**
   - Log `ZodError.issues` (field paths + codes, no PII) in `SchedulingIntentExtractorService.validateCandidate()` and optionally log truncated raw output in debug mode, then inspect the exact failing field for `Quiero agendar una cita para Joan Peterson el 2026-12-29`.
2. **Rank 2 (High Impact, Low Risk): Align `SCHEDULING_EXTRACTION_TOOL_DEFINITION.parameters` with Zod OR normalize benign model quirks before Zod**
   - Add `minLength: 1` (or `pattern`) and ISO date/time `pattern` constraints to `SCHEDULING_EXTRACTION_TOOL_DEFINITION.parameters` so Ollama's `format` grammar cannot emit `""` or malformed dates/times, **and/or** deterministically normalize empty strings `""` -> `null` for `ABSENT`/nullable fields before `schedulingExtractionResultSchema.parse()`.
3. **Rank 3 (Targeted Improvement): Pass concise Zod validation feedback in the retry prompt**
   - Include the specific failing field paths and expected format in the retry message, aligned with JSON output (`format` mode) rather than tool-calling syntax.

---

## 11. Explicit Decision

**`READY FOR REMEDIATION DESIGN`**
