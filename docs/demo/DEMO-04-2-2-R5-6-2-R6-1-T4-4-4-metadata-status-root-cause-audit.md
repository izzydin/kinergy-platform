# DEMO-04.2.2-R5.6.2-R6.1-T4.4.4 — Deterministic Metadata Status Root-Cause Audit

- **Date:** 2026-12-23
- **Milestone:** `DEMO-04.2.2-R5.6.2-R6.1` — Task 4.4.4
- **Audit Mode:** Strictly read-only (no source, test, prompt, fixture, DB, or runtime changes)
- **Explicit Decision:** **`READY FOR IMPLEMENTATION`**

---

## 1. Exact Files & Methods Inspected

- [scheduling-extraction.contract.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/contracts/scheduling-extraction.contract.ts): `EXTRACTION_OVERALL_STATUSES`, `schedulingExtractionResultSchema`, `createEmptySchedulingExtractionResult()`, `validateSchedulingExtractionSemantics()`, `validateSchedulingExtractionResult()`
- [scheduling-intent.taxonomy.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/contracts/scheduling-intent.taxonomy.ts): `SCHEDULING_INTENTS`, `SCHEDULING_INTENT_DEFINITIONS`
- [scheduling-extraction.prompt.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/prompts/scheduling-extraction.prompt.ts): `SCHEDULING_EXTRACTION_TOOL_DEFINITION`, `buildSchedulingExtractionMessages()`
- [scheduling-intent-extractor.service.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/services/scheduling-intent-extractor.service.ts): `extract()`, `validateCandidate()`
- [scheduling-routing-classifier.service.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/services/scheduling-routing-classifier.service.ts): `mapExtractionToRouting()` (`lines 233, 334, 389`)
- [scheduling-clarification.graph.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/graphs/scheduling-clarification.graph.ts): `normalizeAndValidateNode()`, `resolveEntitiesNode()`
- [scheduling-extraction.live.integration.spec.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/__tests__/scheduling-extraction.live.integration.spec.ts)
- [scheduling-extraction.contract.spec.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/__tests__/scheduling-extraction.contract.spec.ts) & [scheduling-intent-extractor.service.spec.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/__tests__/scheduling-intent-extractor.service.spec.ts)

---

## 2. Actual Extraction Execution Path

1. `OllamaChatToolLLMAdapter.generateChatWithTools()` returns JSON constrained by `SCHEDULING_EXTRACTION_TOOL_DEFINITION.parameters` (`metadata.status` is a required enum in `EXTRACTION_OVERALL_STATUSES`).
2. `SchedulingIntentExtractorService.extract()` checks `assertAcceptableCompletionState()` -> `parseStructuredCandidate()` -> `validateCandidate()`.
3. `validateSchedulingExtractionResult()` runs:
   `assertNoProhibitedFields(raw)` -> `normalizeSchedulingExtractionCandidate(raw)` -> `assertNoProhibitedFields(normalized)` -> `schedulingExtractionResultSchema.parse()` -> `validateSchedulingExtractionSemantics()`.
4. Currently, `metadata.status` is **trusted directly from the model**: no semantic check or post-parse derivation reconciles `metadata.status` against `intentClassification` or entity statuses.

---

## 3. Taxonomy Completeness Analysis for Every Intent

From `SCHEDULING_INTENT_DEFINITIONS` ([scheduling-intent.taxonomy.ts:27-69](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/contracts/scheduling-intent.taxonomy.ts#L27-L69)):

| Intent                   | `requiredSignals`                                                           | `optionalSignals`                                                         | Sufficient for Deterministic Status? |
| ------------------------ | --------------------------------------------------------------------------- | ------------------------------------------------------------------------- | ------------------------------------ |
| `CHECK_AVAILABILITY`     | `['requestedDate']`                                                         | `['assignedProfessional', 'requestedTime', 'serviceType', 'beneficiary']` | **Yes**                              |
| `CREATE_APPOINTMENT`     | `['beneficiary', 'assignedProfessional', 'requestedDate', 'requestedTime']` | `['serviceType', 'reason']`                                               | **Yes**                              |
| `RESCHEDULE_APPOINTMENT` | `['appointmentReference', 'requestedDate', 'requestedTime']`                | `['beneficiary', 'assignedProfessional', 'reason']`                       | **Yes**                              |
| `CANCEL_APPOINTMENT`     | `['appointmentReference']`                                                  | `['beneficiary', 'requestedDate', 'requestedTime', 'reason']`             | **Yes**                              |
| `UNKNOWN`                | `[]`                                                                        | `[]`                                                                      | **Yes** (`UNSUPPORTED`)              |

Every key in `requiredSignals` and `optionalSignals` maps 1:1 to a property on `ExtractedSchedulingEntities`. No new signals are needed.

---

## 4. Complete Consumer Inventory (Repo-Wide Search)

Searched all `*.ts` / `*.tsx` files under `apps/`, `packages/`, and `modules/` for `metadata.status` / `EXTRACTION_OVERALL_STATUSES`:

| File & Method                                                                         | Reads Model Value? | Behavior Depending on `metadata.status`                                                                | Impact of Application-Derived Status                                                                                                              |
| ------------------------------------------------------------------------------------- | ------------------ | ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `scheduling-intent-extractor.service.ts:158` (`extract()`)                            | Yes                | Logs `status=${extraction.metadata.status}` on success                                                 | Accurate operational logs (`INCOMPLETE` instead of `COMPLETE` when slots are missing)                                                             |
| `scheduling-routing-classifier.service.ts:233, 334, 389` (`mapExtractionToRouting()`) | Yes                | Checks `if (!isClear && extraction.metadata.status === 'AMBIGUOUS')` to return `category: 'AMBIGUOUS'` | **Safe & improved:** when `isClear === false` (or a required entity is `AMBIGUOUS`), derived status is `'AMBIGUOUS'`, ensuring consistent routing |
| `scheduling-clarification.graph.ts`                                                   | **No**             | Does not read `metadata.status`; uses `SchedulingEntityNormalizerService` + entity resolution          | Zero impact                                                                                                                                       |
| `rag-turn-pipeline.adapter.ts` / `scheduling-conversation-continuity.service.ts`      | **No**             | Do not read `extraction.metadata.status`                                                               | Zero impact                                                                                                                                       |

---

## 5. Remediation Strategy Comparison

| Strategy                                         | Description                                                                                                                    | Assessment                                                                                                                   |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| **A. Prompt-only**                               | Rely on LLM instructions/retries                                                                                               | **Insufficient.** Already failed in `T4.4.3` with `qwen3:4b` despite explicit T4.4.2 rules.                                  |
| **B. Semantic validation rejection**             | Reject when model `metadata.status` disagrees with derived status                                                              | **Overly strict.** Would discard/retry otherwise 100% accurate entity extractions (like `T4.4.3`) and increase timeout risk. |
| **C. Deterministic application-derived status**  | Derive `metadata.status` from validated intent, `isClear`, taxonomy `requiredSignals`, and entity statuses                     | **Recommended.** Guarantees contract accuracy without unnecessary model failures or retries.                                 |
| **D. Hybrid (derive + optional diagnostic log)** | Expose deterministic derived `metadata.status` as authoritative; optionally log mismatch (no raw PII) at debug/warn if desired | **Cleanest variant of C** without altering the `SchedulingExtractionMetadata` schema.                                        |

---

## 6. Edge-Case Decision Matrix

| #      | Case                                                                | Expected `metadata.status` | Passes Semantic Validation? | Returned to Routing? | Extraction Failure?                             |
| ------ | ------------------------------------------------------------------- | -------------------------- | --------------------------- | -------------------- | ----------------------------------------------- |
| **1**  | All `requiredSignals` `PRESENT`, `isClear: true`, no `AMBIGUOUS`    | `COMPLETE`                 | Yes                         | Yes                  | No                                              |
| **2**  | One `requiredSignal` `ABSENT`                                       | `INCOMPLETE`               | Yes                         | Yes                  | No                                              |
| **3**  | `optionalSignal` `ABSENT` (all required `PRESENT`, `isClear: true`) | `COMPLETE`                 | Yes                         | Yes                  | No                                              |
| **4**  | A `requiredSignal` `AMBIGUOUS`                                      | `AMBIGUOUS`                | Yes                         | Yes                  | No                                              |
| **5**  | `isClear === false` (supported intent)                              | `AMBIGUOUS`                | Yes                         | Yes                  | No                                              |
| **6**  | `intent === 'UNKNOWN'`                                              | `UNSUPPORTED`              | Yes                         | Yes                  | No                                              |
| **7**  | Unsupported operation (mapped to `UNKNOWN`)                         | `UNSUPPORTED`              | Yes                         | Yes                  | No                                              |
| **8**  | `requiredSignal` `UNRECOGNIZED` (`isClear: true`, no `AMBIGUOUS`)   | `INCOMPLETE`               | Yes                         | Yes                  | No                                              |
| **9**  | `PRESENT` with invalid normalized value / `null` raw mention        | N/A                        | **No**                      | No                   | **Yes** (`EXTRACTION_SCHEMA_VALIDATION_FAILED`) |
| **10** | Prohibited extraction field present (`tenantId`, etc.)              | N/A                        | **No**                      | No                   | **Yes** (`ProhibitedExtractionFieldException`)  |
| **11** | Timeout, cancellation, malformed JSON, truncation (`length`)        | N/A                        | **No**                      | No                   | **Yes** (`SchedulingExtractionException`)       |

---

## 7. Backward-Compatibility Findings

- `createEmptySchedulingExtractionResult('UNKNOWN')` in `scheduling-extraction.contract.ts:285` sets `metadata.status: 'INCOMPLETE'` by default; once `validateSchedulingExtractionResult()` derives `'UNSUPPORTED'` for `intent === 'UNKNOWN'`, `scheduling-extraction.contract.spec.ts` (`createEmptySchedulingExtractionResult('UNKNOWN')` + `validateSchedulingExtractionResult(empty)`) will reflect `'UNSUPPORTED'` (an improvement, though any test asserting `expect(outcome.extraction).toEqual(mockPayload)` on an `UNKNOWN` mock with `status: 'INCOMPLETE'` must be checked).
- `scheduling-intent-extractor.service.spec.ts` `buildExtraction()` uses `CREATE_APPOINTMENT` with `ABSENT` entities and `metadata.status: 'INCOMPLETE'` (matches derived `'INCOMPLETE'`), and its `COMPLETE` test has all 4 required signals `PRESENT` (matches derived `'COMPLETE'`).

---

## 8. Recommended Implementation Boundary

- **Authoritative Computation Boundary:** Pure function `deriveSchedulingExtractionMetadataStatus(result: SchedulingExtractionResult): ExtractionOverallStatus` in `scheduling-extraction.contract.ts`, applied at the end of `validateSchedulingExtractionResult()` **after** `schedulingExtractionResultSchema.parse()` and `validateSchedulingExtractionSemantics(result)`.
- **Precedence:**
  1. `intent === 'UNKNOWN'` -> `'UNSUPPORTED'`
  2. `!isClear` or any entity in `requiredSignals` (or `optionalSignals` if mentioned as `AMBIGUOUS`) has `status === 'AMBIGUOUS'` -> `'AMBIGUOUS'`
  3. Any entity in `requiredSignals` has `status !== 'PRESENT'` (`'ABSENT'` or `'UNRECOGNIZED'`) -> `'INCOMPLETE'`
  4. Otherwise -> `'COMPLETE'`
- **Preserves:** DDD/hexagonal boundaries, `SchedulingIntentExtractorService` retry/deadline/cancellation logic, Zod + semantic validation, and zero new dependencies/modules/DB changes.

---

## 9. Proposed Granular Implementation Tasks & Tests

1. **Task A:** Add `deriveSchedulingExtractionMetadataStatus()` in `scheduling-extraction.contract.ts` and return `{ ...result, metadata: { ...result.metadata, status: derivedStatus } }` from `validateSchedulingExtractionResult()` (and `createEmptySchedulingExtractionResult(intent)`).
2. **Task B:** Add unit tests in `scheduling-extraction.contract.spec.ts` covering all 11 edge cases and all 5 intents, and verify `scheduling-intent-extractor.service.spec.ts` & `r2-2-nl-intent-routing.spec.ts` remain green.
3. **Task C (Separate Authorization):** Re-run `T4.4.3` (`AI_SCHEDULING_EXTRACTION_LIVE_TEST=true`) against `qwen3:4b`.

---

## 10. Explicit Decision

**`READY FOR IMPLEMENTATION`**
