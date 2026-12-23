# DEMO-04.2.2-R5.6.2-R6 — Scheduling Extraction Remediation Design

- **Date:** 2026-12-22
- **Milestone:** `DEMO-04.2.2-R5.6.2-R6`
- **Design Mode:** Read-only investigation & design (no code, configuration, database, or runtime changes)
- **Final Decision:** **`READY FOR IMPLEMENTATION`**

---

## 1. Executive Summary

This document defines a minimal, production-conscious remediation design for the structural weaknesses identified in `DEMO-04.2.2-R5.6.2-R5` (`SchedulingIntentExtractorService`, `OllamaChatToolLLMAdapter`, `scheduling-extraction.contract.ts`, and `scheduling-extraction.prompt.ts`).

The design strengthens `qwen3:4b` extraction reliability while preserving authoritative Zod validation, trusted backend identity/authorization boundaries, the 30,000 ms `SchedulingTurnBudget`, bounded retries, and fail-closed behavior:

1. **Contract Alignment (No New Dependencies):** Keep `schedulingExtractionResultSchema` (Zod) as the authoritative validator and align `SCHEDULING_EXTRACTION_TOOL_DEFINITION.parameters` (JSON Schema) with `minLength: 1` (for non-empty nullable/required strings) and `pattern` constraints, enforced by automated schema-parity unit tests.
2. **Conservative Pre-Zod Normalization:** Deterministically normalize only unambiguous formatting quirks (empty/whitespace-only strings `""` / `"   "` -> `null` on nullable string fields) **before** running `validateSchedulingExtractionResult()`, while never inventing entities, converting ambiguity, or stripping prohibited fields.
3. **Mode-Aligned Corrective Retry:** Update `SchedulingIntentExtractorService` retry feedback to match Ollama's `format` JSON-Schema mode (omitting `tools`) and include safe, PII-free `ZodError` field paths and expected types/constraints, bounded to `MAX_EXTRACTION_ATTEMPTS = 2` within the shared 30,000 ms budget.
4. **PII-Safe Diagnostic Observability:** Log structured validation issue paths, Zod codes, attempt number, per-attempt duration, remaining budget, `done_reason`, and token counts without logging prompts, history, PII, or unredacted model output.
5. **Comprehensive Regression Matrix:** Add unit, contract-parity, and opt-in live `SchedulingIntentExtractorService` + `OllamaChatToolLLMAdapter` (`preferJsonSchemaFormat: true`) Spanish prompt tests.

---

## 2. Confirmed Defects and Unresolved Hypotheses

### Confirmed Structural Defects (from `R5.6.2-R5`)

1. **JSON Schema vs. Zod Divergence:** `SCHEDULING_EXTRACTION_TOOL_DEFINITION.parameters` uses `{ type: ['string', 'null'] }` without `minLength: 1` or date/time `pattern` constraints, whereas `schedulingExtractionResultSchema` enforces `z.string().trim().min(1).nullable()` and ISO date / 24h time regexes.
2. **Retry Prompt Mode Mismatch & Blindness:** `SchedulingIntentExtractorService` retries with a static prompt instructing the model to _"Call `record_scheduling_extraction`"_, even though `OllamaChatToolLLMAdapter` sends `payload['format']` and omits `payload['tools']`, and omits which fields failed validation.
3. **Missing Failure Diagnostics:** `SchedulingIntentExtractorService` and `OllamaChatToolLLMAdapter` do not log `ZodError.issues` paths, `done_reason`, or `eval_count` on failure.

### Unresolved Runtime Hypotheses

- The exact field(s) emitted by `qwen3:4b` that triggered `EXTRACTION_SCHEMA_VALIDATION_FAILED` on `Quiero agendar una cita para Joan Peterson el 2026-12-29` during `R5.6.2-R4` remain unknown because raw output and Zod issue paths were not logged. Empty strings (`""`) for absent nullable fields or non-ISO date/time strings are plausible hypotheses, not proven causes.

---

## 3. Current Architecture and Execution Path

- `RAGTurnPipelineAdapter.executeTurn()` creates `createSchedulingTurnBudget(30_000, command.signal)` and calls `SchedulingRoutingClassifierService.classifyTurn()`.
- `SchedulingRoutingClassifierService.classifyTurn()` passes `remainingMs` and `budget.deadlineSignal` to `SchedulingIntentExtractorService.extract()`.
- `SchedulingIntentExtractorService.extract()` computes `deadlineMonotonicMs`, loops `attempt = 1..2`, calls `OllamaChatToolLLMAdapter.generateChatWithTools(..., [SCHEDULING_EXTRACTION_TOOL_DEFINITION], { temperature: 0, maxTokens: 2048, preferJsonSchemaFormat: true, timeoutMs: remainingMs, signal })`, parses JSON (`parseStructuredCandidate`), and validates via `validateSchedulingExtractionResult()` (`assertNoProhibitedFields` -> `schedulingExtractionResultSchema.parse`).
- `OllamaChatToolLLMAdapter.generateChatWithTools()` clamps `timeoutMs = Math.min(20_000, remainingMs)`, sets `payload['format'] = schemaTargetTool.parameters` (omitting `tools`), and posts to `/api/chat`.

---

## 4. Recommended Remediation Architecture

No new layers, services, or external dependencies are introduced. All changes remain scoped inside:

- `apps/api/src/ai/agent/prompts/scheduling-extraction.prompt.ts`
- `apps/api/src/ai/agent/contracts/scheduling-extraction.contract.ts`
- `apps/api/src/ai/agent/services/scheduling-intent-extractor.service.ts`
- `apps/api/src/ai/adapters/llm/ollama-chat-tool-llm.adapter.ts` (optional `doneReason` metadata propagation)
- Associated `*.spec.ts` files.

**Why this is safer than alternatives:** Keeping Zod as the single authoritative contract and keeping extraction within `SchedulingIntentExtractorService` avoids duplicating validation in `RAGTurnPipelineAdapter` or `SchedulingClarificationGraph`, and avoids adding `zod-to-json-schema` to `package.json` (`zod: ^3.24.1` is installed without `zod-to-json-schema`).

---

## 5. Contract Alignment Strategy

### Empirical Ollama `0.40.16` Schema Support Verification

Read-only probes against local `ollama 0.40.16` (`qwen3:4b`, `think: false`, `stream: false`) established:

- **`additionalProperties: false`, `required`, `enum`, `type: ['string', 'null']`, nested `object`:** Accepted (`HTTP 200`).
- **`minLength: 1` with `type: ['string', 'null']`:** **Enforced** by Ollama's grammar (`""` was prevented when explicitly prompted to emit `""`).
- **`pattern` with `type: ['string', 'null']`:** **Not reliably enforced** (`"tomorrow"` was emitted despite `pattern: '^\\d{4}-\\d{2}-\\d{2}$'`).

### Design Decision

1. **Maintain JSON Schema in `scheduling-extraction.prompt.ts` + Automated Parity Tests** (no `zod-to-json-schema` dependency).
   - _Rationale:_ Avoids adding a new runtime dependency while guaranteeing structural parity via unit tests that validate every property, `required` array, `enum`, `minLength`, and `additionalProperties: false` against `schedulingExtractionResultSchema`.
2. **Add `minLength: 1` to `nullableStringSchema` and non-empty metadata string fields** (`unrecognizedValues[*].{field,rawValue,reason}`, `sourceEvidence[*].{field,excerpt}`) in `SCHEDULING_EXTRACTION_TOOL_DEFINITION.parameters`.
3. **Add `pattern` hints on `normalizedIsoDate` and `normalizedTime24h`** in the JSON Schema as best-effort guidance, while relying on **authoritative Zod validation** (not Ollama) to enforce regexes.
4. **Clarify prompt instruction** in `buildSchedulingExtractionMessages()` to match `format` mode (return a single JSON object matching schemaVersion 1, without requiring a tool-call envelope).

---

## 6. Normalization Policy

Define a pure, deterministic helper `normalizeSchedulingExtractionCandidate(candidate: unknown): unknown` executed **before** `validateSchedulingExtractionResult(candidate)` inside `SchedulingIntentExtractorService.validateCandidate()`:

| Input Case                                                                                                                                                                                                                           | Normalization Action                                                                               | Rationale / Safety Boundary                                                                                                                   |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Empty string `""` or whitespace-only string `"   "` on **nullable string fields** (`rawMention`, `normalizedName`, `ambiguityNote`, `ambiguityReason`, `normalizedIsoDate`, `normalizedTime24h`, `rawDescription`, `normalizedType`) | Convert to `null`                                                                                  | Models frequently emit `""` instead of `null` for absent fields; converting `"" -> null` preserves `ABSENT` semantics without inventing data. |
| Empty/whitespace string on **non-nullable required strings** (`intent`, `status`, `unrecognizedValues[*].*`, `sourceEvidence[*].*`)                                                                                                  | **Do NOT normalize** (let Zod reject)                                                              | Required structural/evidence fields must not be silently fabricated or nulled.                                                                |
| `null` values on nullable fields                                                                                                                                                                                                     | Keep `null`                                                                                        | Canonical absent representation.                                                                                                              |
| Invalid `normalizedIsoDate` (e.g. `"tomorrow"`, `"29/12/2026"`) or invalid `normalizedTime24h` (e.g. `"10 AM"`, `"25:00"`)                                                                                                           | **Do NOT normalize** (let Zod reject)                                                              | Date/time parsing guesses risk silent misbooking; downstream `SchedulingEntityNormalizerService` handles raw mentions safely.                 |
| Missing nested objects or required properties                                                                                                                                                                                        | **Do NOT fabricate defaults** (let Zod reject)                                                     | Fabricating missing `entities` or `metadata` subtrees hides model truncation (`done_reason === 'length'`).                                    |
| Inconsistent `status` vs. value (e.g., `status: 'ABSENT'` with non-null `rawMention`, or `status: 'PRESENT'` with `null`)                                                                                                            | **Do NOT auto-rewrite `status`**                                                                   | Preserves explicit contradiction signals for downstream entity normalization/clarification.                                                   |
| Prohibited fields (`actorId`, `tenantId`, `clientId`, `appointmentId`, etc.)                                                                                                                                                         | **Never strip or ignore** (`assertNoProhibitedFields` runs on raw + normalized object and rejects) | Security invariant: prompt-injection attempts must fail closed.                                                                               |

**Execution order:** `assertNoProhibitedFields(raw)` -> `normalizeSchedulingExtractionCandidate(raw)` -> `assertNoProhibitedFields(normalized)` -> `schedulingExtractionResultSchema.parse(normalized)`.

---

## 7. Retry Strategy

1. **Error Categories:**
   - **Retryable (`MAX_EXTRACTION_ATTEMPTS = 2`):** `EXTRACTION_MALFORMED_OUTPUT` (JSON parse failure / empty content) and `EXTRACTION_SCHEMA_VALIDATION_FAILED` (Zod failure, **except** prohibited-field violations).
   - **Non-Retryable (Fail Immediately):** `EXTRACTION_TIMEOUT`, `EXTRACTION_CANCELLED`, `EXTRACTION_PROVIDER_UNAVAILABLE`, `EXTRACTION_INVALID_INPUT`, and **prohibited-field security violations** (retrying prompt-injected prohibited fields wastes budget without value).
2. **Mode-Aligned Corrective Retry Prompt:**
   - Replace _"Call `record_scheduling_extraction` with valid JSON..."_ with a concise JSON-mode instruction:
     `"Your previous JSON output failed schema validation (<safe issue summary>). Return ONLY a valid JSON object matching schemaVersion 1, using null (never empty strings) for absent fields, YYYY-MM-DD for dates, HH:mm for 24h times, and no prohibited IDs."`
   - Include only safe Zod issue paths and codes (e.g. `entities.requestedDate.normalizedIsoDate: invalid_string (expected YYYY-MM-DD)`), never user PII or raw model text.
3. **Budget & Cancellation Invariants:**
   - Preserve `MAX_EXTRACTION_ATTEMPTS = 2` and the shared `30,000 ms` `SchedulingTurnBudget`.
   - Recompute `remainingMs` before Attempt 2; if `remainingMs <= 0` or `signal.aborted`, fail closed immediately without calling Ollama.

---

## 8. Diagnostic Observability Design

Emit structured, PII-free failure diagnostics in `SchedulingIntentExtractorService` (and optional `doneReason` in `ChatToolGenerationResult.metadata`):

- **Allowed Fields:** `errorCode`, `attempt`, `maxAttempts`, `durationMs` (per attempt + total), `remainingBudgetMs`, `modelIdentifier`, `provider: 'ollama'`, `doneReason` (`stop` | `length`), `promptTokens`, `completionTokens`, `validationIssues` (array of `{ path: string, code: string, expected?: string }` capped to e.g. 5 issues, **without** `received` values).
- **Strictly Prohibited in Production/Standard Logs:** Credentials, API keys, full conversation history, raw user prompts, personal names/identifiers, and unredacted model output.
- **Temporary Local-Only Raw Capture (Opt-In Diagnostic Only):** If raw output inspection is ever needed locally, gate behind an explicit non-production local flag (e.g. `AI_EXTRACTION_DIAGNOSTIC_LOG=true` only when `NODE_ENV !== 'production'`), truncated to 512 chars with no persistence in DB/telemetry.

---

## 9. Deadline and Performance Implications

- **Shared `30,000 ms` Budget & `20,000 ms` Adapter Cap:** Preserved unchanged (`DEFAULT_SCHEDULING_TURN_BUDGET_MS = 30_000`, `generationTimeoutMs = 20_000`).
- **Per-Attempt Measurement:** Track `attemptStartedAt = performance.now()` inside the retry loop to log `attemptDurationMs` and `remainingBudgetMs` before and after each attempt.
- **Cancellation Boundary:**
  - _Guaranteed by HTTP client:_ `fetch(..., { signal: controller.signal })` aborts on `deadlineSignal` or caller `AbortSignal` and closes the client socket immediately.
  - _Not guaranteed by HTTP client:_ Ollama's server-side `llamacpp` runner may continue evaluating the current batch briefly until it detects the closed socket; this is an Ollama runtime characteristic and does not affect client-side fail-closed behavior.
- **Expected Latency Impact:** Eliminating avoidable `"" -> Zod` failures on Attempt 1 is expected to reduce typical extraction turns from two attempts (`~20–30s`) back to one attempt (`~5–15s`).

---

## 10. Detailed Test Matrix

| #   | Scenario                                                                  | Test Level                                               | Key Assertions                                                                                                                                                                                                                                                                                                                                         |
| --- | ------------------------------------------------------------------------- | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | Valid structured extraction                                               | Unit (`scheduling-intent-extractor.service.spec.ts`)     | Returns `SchedulingExtractionOutcome`, `attempts: 1`                                                                                                                                                                                                                                                                                                   |
| 2   | Empty nullable strings (`""`)                                             | Unit (normalizer + extractor)                            | `""` -> `null` before Zod; passes validation without inventing values                                                                                                                                                                                                                                                                                  |
| 3   | Whitespace-only strings (`"   "`)                                         | Unit (normalizer + extractor)                            | `"   "` -> `null` on nullable fields; rejected on required evidence fields                                                                                                                                                                                                                                                                             |
| 4   | Invalid ISO dates (`"tomorrow"`, `"29/12/2026"`)                          | Unit (contract + extractor)                              | Rejected with `EXTRACTION_SCHEMA_VALIDATION_FAILED`; not auto-converted                                                                                                                                                                                                                                                                                |
| 5   | Invalid 24h times (`"25:00"`, `"10 AM"`)                                  | Unit (contract + extractor)                              | Rejected with `EXTRACTION_SCHEMA_VALIDATION_FAILED`; not auto-converted                                                                                                                                                                                                                                                                                |
| 6   | Missing required fields                                                   | Unit (contract + normalizer)                             | Rejected; normalizer does not fabricate missing sub-objects                                                                                                                                                                                                                                                                                            |
| 7   | Additional / prohibited properties (`tenantId`, `clientId`, etc.)         | Unit (extractor)                                         | Rejected immediately (`1` attempt, **no retry**), fail-closed                                                                                                                                                                                                                                                                                          |
| 8   | Invalid JSON                                                              | Unit (extractor)                                         | Triggers bounded retry (`attempts: 2`) with JSON-mode corrective prompt                                                                                                                                                                                                                                                                                |
| 9   | Truncated JSON (`done_reason === 'length'`)                               | Unit (adapter + extractor)                               | Surfaces `finishReason: 'length'` in metadata and triggers `EXTRACTION_MALFORMED_OUTPUT`                                                                                                                                                                                                                                                               |
| 10  | Unexpected response envelopes (missing `message`, non-array `tool_calls`) | Unit (adapter)                                           | Throws `GenerationFailedException` / `MalformedToolCallException`                                                                                                                                                                                                                                                                                      |
| 11  | Retry correction behavior                                                 | Unit (extractor)                                         | Retry prompt omits tool-call wording, includes safe Zod path/code, succeeds on Attempt 2                                                                                                                                                                                                                                                               |
| 12  | Retry exhaustion                                                          | Unit (extractor)                                         | Stops at `MAX_EXTRACTION_ATTEMPTS = 2` and throws `EXTRACTION_SCHEMA_VALIDATION_FAILED`                                                                                                                                                                                                                                                                |
| 13  | Mid-retry shared-budget exhaustion                                        | Unit (extractor + `SchedulingTurnBudget`)                | Attempt 1 fails validation; Attempt 2 sees `remainingMs <= 0` or `deadlineSignal` abort -> `EXTRACTION_TIMEOUT`                                                                                                                                                                                                                                        |
| 14  | Caller cancellation                                                       | Unit (extractor + adapter)                               | Aborts immediately with `EXTRACTION_CANCELLED`, no retry                                                                                                                                                                                                                                                                                               |
| 15  | Ollama JSON Schema parity                                                 | Contract Unit (`scheduling-extraction.contract.spec.ts`) | Asserts `SCHEDULING_EXTRACTION_TOOL_DEFINITION.parameters` matches Zod keys, `required`, `enum`, `minLength: 1`, `additionalProperties: false`                                                                                                                                                                                                         |
| 16  | Spanish scheduling prompts via real service + adapter                     | Opt-in Live Integration (`RUN_OLLAMA_LIVE_TESTS=true`)   | Exercises `SchedulingIntentExtractorService` + `OllamaChatToolLLMAdapter` (`preferJsonSchemaFormat: true`) on `Quiero agendar una cita para Joan Peterson el 2026-12-29` and `Para Joan Peterson con Therapist Demo el 2026-12-29`; asserts valid schema, `CREATE_APPOINTMENT` intent, and no prohibited fields (without brittle exact-wording checks) |
| 17  | Full coexistence & continuity flow                                        | Browser Regression (`R5.6.2-R4` re-run)                  | Scenario A (`NEEDS_CLARIFICATION` checkpoint) -> Scenario B (RAG with `hasActiveWorkflow=true`) -> Scenario C (resumption under 30s budget)                                                                                                                                                                                                            |

---

## 11. Security and Architectural Impact

- **Backend Identity & Authorization:** Preserved; `assertNoProhibitedFields()` continues to reject `actorId`, `tenantId`, `facilityId`, `roles`, `permissions`, `clientId`, `professionalId`, `therapistId`, `appointmentId` before and after normalization, with zero retries on prohibited-field violations.
- **Hexagonal / DDD Boundaries:** Preserved; no NestJS/Prisma/Express coupling added to domain contracts, and no direct Prisma access from graph nodes.
- **No Mutations During Extraction:** Preserved; extraction remains strictly read-only intent/entity parsing.
- **Workflow Continuity:** Preserved; `preExtractedOutcome` / `preExtractedFailure` and `ai_langgraph_checkpoints` contracts are unchanged.

---

## 12. Implementation Sequence (Granular Tasks)

1. **Task 1 — Schema Alignment:** Update `SCHEDULING_EXTRACTION_TOOL_DEFINITION.parameters` in `scheduling-extraction.prompt.ts` (`minLength: 1` on nullable/non-empty strings, `pattern` hints on ISO date/24h time, JSON-mode system prompt wording) and add contract-parity unit tests.
2. **Task 2 — Conservative Pre-Zod Normalizer:** Add `normalizeSchedulingExtractionCandidate()` in `scheduling-extraction.contract.ts` (empty/whitespace nullable strings -> `null` only, strict prohibited-field guard before & after) with unit tests.
3. **Task 3 — Mode-Aligned Retry & Safe Diagnostics:** Update `SchedulingIntentExtractorService` to log PII-free Zod issue paths/codes, attempt durations, and `remainingMs`, skip retry on prohibited-field errors, and use JSON-mode corrective retry feedback with unit tests (including mid-retry budget exhaustion).
4. **Task 4 — Adapter Metadata & Opt-in Spanish Live Test:** Expose `doneReason` in `OllamaChatToolLLMAdapter` metadata (optional field) and add the opt-in `SchedulingIntentExtractorService` + `OllamaChatToolLLMAdapter` Spanish live integration test.
5. **Task 5 — Rebuild & Re-Run `R5.6.2-R4`:** Build API, restart local demo API process, and execute the full `R5.6.2-R4` integrated browser regression.

---

## 13. Risks and Rollback Considerations

- **Risk:** Over-normalizing invalid values could mask model regressions. **Mitigation:** Normalize _only_ `""` / whitespace-only strings on nullable fields to `null`; never normalize dates, times, or missing objects.
- **Risk:** Verbose retry feedback could increase token count/latency on Attempt 2. **Mitigation:** Cap issue summaries to 3–5 concise `path: code` entries.
- **Rollback:** All changes are confined to prompt/schema/normalizer/extractor/adapter logging and are cleanly revertible via a single commit revert without database migrations.

---

## 14. Explicit Acceptance Criteria

1. `SCHEDULING_EXTRACTION_TOOL_DEFINITION.parameters` passes automated parity checks against `schedulingExtractionResultSchema`.
2. `""` and `"   "` on nullable fields normalize to `null` before Zod, while invalid dates/times, missing fields, and prohibited fields still fail Zod validation.
3. Retry prompt contains no tool-call instruction when `preferJsonSchemaFormat: true`, includes safe Zod issue paths, and never retries prohibited-field or timeout/cancellation errors.
4. Failure logs include `errorCode`, `attempt`, `durationMs`, `remainingBudgetMs`, and PII-free Zod issue paths/codes without logging user PII or unredacted model output.
5. All unit tests, contract-parity tests, and the opt-in live Spanish `SchedulingIntentExtractorService` + `OllamaChatToolLLMAdapter` integration test pass.

---

## 15. Final Decision

**`READY FOR IMPLEMENTATION`**
