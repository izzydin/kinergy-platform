# DEMO-04.2.2-R5.6.2-R6.1-T4.2 — Semantic Contradiction Root-Cause Audit

- **Date:** 2026-12-22
- **Milestone:** `DEMO-04.2.2-R5.6.2-R6.1-T4.2`
- **Audit Mode:** Strictly read-only (no source, test, config, DB, or runtime changes; no Ollama requests)
- **Explicit Decision:** **`ROOT CAUSE CONFIRMED — READY FOR IMPLEMENTATION`**

---

## 1. Exact Root-Cause Evidence

In the `R5.6.2-R6.1-T4` live Spanish extraction run (`Quiero agendar una cita para Joan Peterson el 2026-12-29`), `qwen3:4b` completed normally (`finishReason: "tool_calls"`, `doneReason: "stop"`, `12,426 ms`, `remainingBudgetMs: 17,575 ms`) and failed at:

`SchedulingExtractionException: Semantic validation failed at entities.beneficiary: status ABSENT requires raw value to be null.` ([scheduling-extraction.contract.ts:505](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/contracts/scheduling-extraction.contract.ts#L505))

### Confirmed Source-Level Root Causes

1. **Prompt omits `PRESENT` and `UNRECOGNIZED` status rules ([scheduling-extraction.prompt.ts:207-235](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/prompts/scheduling-extraction.prompt.ts#L207-L235)):**
   - `buildSchedulingExtractionMessages()` mentions `status "ABSENT"` twice and `status "AMBIGUOUS"` once, **but never mentions `status "PRESENT"` or `status "UNRECOGNIZED"`**, and never states that `status: "ABSENT"` requires `rawMention` (and all other entity fields) to be `null`.
2. **Semantic contradictions are non-retryable ([scheduling-intent-extractor.service.ts:154-166](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/services/scheduling-intent-extractor.service.ts#L154-L166), [L328-L343](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/services/scheduling-intent-extractor.service.ts#L328-L343)):**
   - `validateSchedulingExtractionSemantics()` throws `SchedulingExtractionException('EXTRACTION_SCHEMA_VALIDATION_FAILED', ...)`, which `validateCandidate()` rethrows directly, so `isZodValidationFailure` is `false` and `extract()` terminates in `1` attempt even with `17,575 ms` of shared budget remaining.

---

## 2. Seven-Entity Status Semantics Matrix

All 7 entities share `EXTRACTION_FIELD_STATUSES = ['PRESENT', 'ABSENT', 'AMBIGUOUS', 'UNRECOGNIZED']` ([scheduling-extraction.contract.ts:7-12](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/contracts/scheduling-extraction.contract.ts#L7-L12)):

| Entity                 | Raw Field        | Normalized Field                         | `PRESENT`                                               | `ABSENT`              | `AMBIGUOUS`                                                                         | `UNRECOGNIZED`                                     |
| ---------------------- | ---------------- | ---------------------------------------- | ------------------------------------------------------- | --------------------- | ----------------------------------------------------------------------------------- | -------------------------------------------------- |
| `beneficiary`          | `rawMention`     | `normalizedName`                         | `rawMention != null`; `normalizedName` string or `null` | All fields `null`     | `rawMention != null`; `normalizedName` string/`null`; `ambiguityNote` string/`null` | `rawMention != null`; `normalizedName === null`    |
| `assignedProfessional` | `rawMention`     | `normalizedName`                         | Same as `beneficiary`                                   | All fields `null`     | Same as `beneficiary`                                                               | Same as `beneficiary`                              |
| `requestedDate`        | `rawMention`     | `normalizedIsoDate` (`YYYY-MM-DD`)       | `rawMention != null`; `normalizedIsoDate` ISO or `null` | All fields `null`     | `rawMention != null`; `normalizedIsoDate` ISO/`null`                                | `rawMention != null`; `normalizedIsoDate === null` |
| `requestedTime`        | `rawMention`     | `normalizedTime24h` (`HH:mm`)            | `rawMention != null`; `normalizedTime24h` 24h or `null` | All fields `null`     | `rawMention != null`; `normalizedTime24h` 24h/`null`                                | `rawMention != null`; `normalizedTime24h === null` |
| `appointmentReference` | `rawDescription` | _(none)_                                 | `rawDescription != null`                                | All fields `null`     | `rawDescription != null`; `ambiguityNote` string/`null`                             | `rawDescription != null`                           |
| `serviceType`          | `rawMention`     | `normalizedType` (`AppointmentTypeEnum`) | `rawMention != null`; `normalizedType` enum or `null`   | All fields `null`     | `rawMention != null`; `normalizedType` enum/`null`                                  | `rawMention != null`; `normalizedType === null`    |
| `reason`               | `rawMention`     | _(none)_                                 | `rawMention != null`                                    | `rawMention === null` | `rawMention != null`                                                                | `rawMention != null`                               |

The contract **does** distinguish all four states: explicitly mentioned & clear (`PRESENT`), not mentioned (`ABSENT`), mentioned & ambiguous (`AMBIGUOUS`), and mentioned & unrecognized (`UNRECOGNIZED`).

---

## 3. Relevant Prompt Instructions and Gaps

- **Present in `buildSchedulingExtractionMessages()`:**
  - `For CHECK_AVAILABILITY, leave beneficiary as null with status "ABSENT" unless the user explicitly names a specific client/beneficiary.`
  - `NEVER invent, guess, or fabricate missing values. Use null with status "ABSENT" (never empty strings "").`
  - `Preserve ambiguity using status "AMBIGUOUS" and record ambiguityNote + ambiguousFields.`
- **Missing from `buildSchedulingExtractionMessages()` (Confirmed Gap):**
  - Zero instructions explaining `status: "PRESENT"` when a user explicitly mentions an entity (even if normalized value is unresolved).
  - Zero instructions explaining `status: "UNRECOGNIZED"`.
  - Zero explicit pairing rule stating: _"Use `status: \"ABSENT\"` ONLY when the entity is not mentioned, and set `rawMention`/`rawDescription` and all other fields of that entity to `null`."_

---

## 4. Contract and Validator Behavior

- **Confirmed Source Behavior:**
  1. `assertNoProhibitedFields(raw)` passes.
  2. `normalizeSchedulingExtractionCandidate(raw)` converts `""` / `"   "` -> `null` on `rawMention` only when `status === 'ABSENT'`.
  3. `assertNoProhibitedFields(normalized)` passes.
  4. `schedulingExtractionResultSchema.parse(normalized)` passes (confirming `entities.beneficiary` had all required keys, valid `status`, and non-empty `rawMention` if non-null).
  5. `validateSchedulingExtractionSemantics()` throws `SchedulingExtractionException('EXTRACTION_SCHEMA_VALIDATION_FAILED', ...)` at `line 505` because `entities.beneficiary.status === 'ABSENT'` and `rawValue !== null`.
- **Unverified Model Output:** The exact string inside `entities.beneficiary.rawMention` is unrecoverable because raw model output is intentionally not logged.

---

## 5. Retry Classification and Feasibility

- **Why currently non-retryable:** `validateCandidate()` rethrows `SchedulingExtractionException` (from `validateSchedulingExtractionSemantics()`), whereas `isRetryable` in `extract()` only triggers for `EXTRACTION_MALFORMED_OUTPUT` or `ZodSchemaValidationInternalError`.
- **Feasibility of Targeted Retry:**
  - Introduce a dedicated `SemanticExtractionValidationException extends SchedulingExtractionException` (preserving `code = 'EXTRACTION_SCHEMA_VALIDATION_FAILED'`, plus sanitized `path` and `semanticCode`, **no** candidate values).
  - Allow **only** `SemanticExtractionValidationException` (never `ProhibitedExtractionFieldException`, `EXTRACTION_TIMEOUT`, `EXTRACTION_CANCELLED`, `EXTRACTION_PROVIDER_UNAVAILABLE`, or `EXTRACTION_PROVIDER_FAILED`) to trigger the existing 2nd attempt if `remainingMs > 0` and `!signal?.aborted`, passing a safe corrective hint (`entities.beneficiary:status_contradiction — use PRESENT when mentioned or null when ABSENT`).
  - Stays strictly inside `MAX_EXTRACTION_ATTEMPTS = 2` and the shared `30,000 ms` `SchedulingTurnBudget`.

---

## 6. Security and Diagnostic Implications

- `ProhibitedExtractionFieldException` remains non-retryable (`1` attempt).
- Existing structured diagnostics safely record `errorCode`, `finishReason`, `doneReason`, `attempt`, `remainingBudgetMs`, and sanitized `validationIssues` (`path` + `code` only) without exposing user prompts, names, or raw JSON.

---

## 7. Minimal Recommended Remediation

1. **Prompt (`scheduling-extraction.prompt.ts`):** Add concise, explicit entity-status rules to `buildSchedulingExtractionMessages()` defining `PRESENT` (entity mentioned -> `rawMention`/`rawDescription` non-null), `ABSENT` (not mentioned -> all entity fields `null`), `AMBIGUOUS`, and `UNRECOGNIZED`.
2. **Targeted Semantic Retry (`scheduling-extraction.exceptions.ts`, `scheduling-extraction.contract.ts`, `scheduling-intent-extractor.service.ts`):** Throw `SemanticExtractionValidationException` (with safe `path` + `semanticCode`, no candidate values) from `validateEntitySemantics()`, and permit 1 bounded corrective retry in `SchedulingIntentExtractorService` when budget remains.

---

## 8. Tests Required to Prove Remediation

1. **Prompt unit test (`scheduling-extraction.contract.spec.ts`):** Verify `buildSchedulingExtractionMessages()` includes explicit `PRESENT`, `ABSENT` (all fields `null`), `AMBIGUOUS`, and `UNRECOGNIZED` rules.
2. **Semantic exception & retry unit tests (`scheduling-intent-extractor.service.spec.ts`):**
   - `SemanticExtractionValidationException` (`ABSENT` with non-null `rawMention`) triggers 1 bounded corrective retry with PII-free path/code feedback and succeeds if Attempt 2 returns `PRESENT`.
   - Persistent semantic contradiction fails closed after `2` attempts with `EXTRACTION_SCHEMA_VALIDATION_FAILED`.
   - Budget exhaustion / caller cancellation before Attempt 2 still blocks retry.
   - `ProhibitedExtractionFieldException` remains `1` attempt (never retried).
3. **Opt-in Live Spanish Test (`scheduling-extraction.live.integration.spec.ts`):** Re-run with `AI_SCHEDULING_EXTRACTION_LIVE_TEST=true` under separate explicit authorization.

---

## 9. Risks and Compatibility Considerations

- **Compatibility:** `SemanticExtractionValidationException extends SchedulingExtractionException` preserves `code: 'EXTRACTION_SCHEMA_VALIDATION_FAILED'` and `instanceof SchedulingExtractionException` for all downstream callers.
- **Risk:** Adding 4 lines to `systemPrompt` slightly increases prompt tokens (`~50–70` tokens), negligible against `num_ctx: 4096`.

---

## 10. Decision

**`ROOT CAUSE CONFIRMED — READY FOR IMPLEMENTATION`**
