# DEMO-04.2.2-R5.6.2-R6.1 — Scheduling Extraction Remediation Design Corrections

- **Date:** 2026-12-22
- **Milestone:** `DEMO-04.2.2-R5.6.2-R6.1`
- **Design Mode:** Read-only design correction (no code, configuration, database, or runtime changes)
- **Explicit Decision:** **`READY FOR IMPLEMENTATION`**

---

## 1. Review Finding Resolution Matrix

| Finding          | Summary of Gap in R5.6.2-R6                                                                                                                                 | Resolution in R5.6.2-R6.1                                                                                                                                                                                                                |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Correction 1** | Blanket `"" -> null` normalization on all nullable fields could mask contradictory `status` / value pairs (e.g. `status: PRESENT` with `rawMention: null`). | Replaced with a field-specific normalization matrix (`status`-gated `"" -> null`) plus a deterministic post-normalization `validateSchedulingExtractionSemantics()` check.                                                               |
| **Correction 2** | Prohibited-field retry bypass lacked an explicit typed exception boundary.                                                                                  | Introduced `ProhibitedExtractionFieldException extends SchedulingExtractionException` thrown by `assertNoProhibitedFields()` on raw & normalized candidates; retry checks `!(classified instanceof ProhibitedExtractionFieldException)`. |
| **Correction 3** | Schema parity tests needed explicit coverage of all object levels, arrays, literals, patterns, and exact Ollama `0.40.16` probe evidence.                   | Expanded parity test specification to all 9 structural dimensions and preserved exact `ollama 0.40.16` probe payloads/outputs without overclaiming compliance.                                                                           |
| **Correction 4** | Live Spanish integration test criteria needed clear separation between deterministic contract checks and non-inventing semantic checks.                     | Split assertions into deterministic contract invariants and non-brittle semantic invariants that forbid inventing missing professional, service, or time.                                                                                |
| **Correction 5** | Implementation milestone needed an explicit authorization boundary separating it from API restart and `R5.6.2-R4` browser regression.                       | Defined strict boundary: implementation covers code, unit/parity/opt-in live tests, typecheck, lint, and build; API restart and `R5.6.2-R4` require separate authorization.                                                              |

---

## 2. Revised Field-Specific Normalization Matrix

Normalization runs inside `normalizeSchedulingExtractionCandidate(candidate)` **only** after `assertNoProhibitedFields(raw)` passes, and **before** `assertNoProhibitedFields(normalized)` + Zod + semantic validation.

| Field                                                                                                                                                | Nullable Properties                                | Allowed `""` / `"   "` -> `null` Normalization                                                                                                                                                 | Legitimate `rawMention !== null` with `normalized* === null`?                                                                                                                                           |
| ---------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`beneficiary`** (`MentionedEntityField`)                                                                                                           | `rawMention`, `normalizedName`, `ambiguityNote`    | `rawMention`, `normalizedName` **ONLY when `status === 'ABSENT'`**; `ambiguityNote` whenever empty/whitespace.                                                                                 | **Yes (only if `status === 'AMBIGUOUS'` or `'UNRECOGNIZED'`)**. If `status === 'PRESENT'` and `rawMention` is non-null, `normalizedName` may be non-null (or `null` only if un-normalized raw mention). |
| **`assignedProfessional`** (`MentionedEntityField`)                                                                                                  | `rawMention`, `normalizedName`, `ambiguityNote`    | Same as `beneficiary`.                                                                                                                                                                         | Same as `beneficiary`.                                                                                                                                                                                  |
| **`requestedDate`** (`ExtractedDateField`)                                                                                                           | `rawMention`, `normalizedIsoDate`, `ambiguityNote` | `rawMention` **ONLY when `status === 'ABSENT'`**; `normalizedIsoDate` when `status` is `'ABSENT' \| 'AMBIGUOUS' \| 'UNRECOGNIZED'`; `ambiguityNote` whenever empty/whitespace.                 | **Yes** (e.g. `"mañana"` without a resolved ISO date, or `"próxima semana"`).                                                                                                                           |
| **`requestedTime`** (`ExtractedTimeField`)                                                                                                           | `rawMention`, `normalizedTime24h`, `ambiguityNote` | `rawMention` **ONLY when `status === 'ABSENT'`**; `normalizedTime24h` when `status` is `'ABSENT' \| 'AMBIGUOUS' \| 'UNRECOGNIZED'`; `ambiguityNote` whenever empty/whitespace.                 | **Yes** (e.g. `"en la tarde"`, `"a primera hora"`).                                                                                                                                                     |
| **`appointmentReference`** (`MentionedAppointmentReferenceField`)                                                                                    | `rawDescription`, `ambiguityNote`                  | `rawDescription` **ONLY when `status === 'ABSENT'`**; `ambiguityNote` whenever empty/whitespace.                                                                                               | N/A (no normalized ID property; canonical IDs are prohibited).                                                                                                                                          |
| **`serviceType`** (`ExtractedServiceTypeField`)                                                                                                      | `rawMention`, `normalizedType`, `ambiguityNote`    | `rawMention` **ONLY when `status === 'ABSENT'`**; `normalizedType` when `status` is `'ABSENT' \| 'AMBIGUOUS' \| 'UNRECOGNIZED'`; `ambiguityNote` whenever empty/whitespace.                    | **Yes** (e.g. `"sesión de espalda"` where `AppointmentTypeEnum` is not yet disambiguated).                                                                                                              |
| **`reason`** (`ExtractedReasonField`)                                                                                                                | `rawMention`                                       | `rawMention` **ONLY when `status === 'ABSENT'`**.                                                                                                                                              | N/A (no normalized property).                                                                                                                                                                           |
| **Ambiguity & Intent Metadata** (`intentClassification.ambiguityReason`, `missingFields`, `ambiguousFields`, `unrecognizedValues`, `sourceEvidence`) | `ambiguityReason` only                             | `ambiguityReason` whenever empty/whitespace (`""` -> `null`). **Never** normalize `intent`, `status`, `missingFields`, `ambiguousFields`, `unrecognizedValues[*].*`, or `sourceEvidence[*].*`. | N/A.                                                                                                                                                                                                    |

**Key invariant:** If `status !== 'ABSENT'` and `rawMention` (or `rawDescription`) is `""` / `"   "`, normalization does **not** convert it to `null` — Zod (`z.string().trim().min(1)`) or semantic validation rejects it as contradictory.

---

## 3. Semantic Consistency Rules

Add a deterministic `validateSchedulingExtractionSemantics(result: SchedulingExtractionResult): void` step inside `validateSchedulingExtractionResult()` immediately after `schedulingExtractionResultSchema.parse()`:

1. **`status === 'ABSENT'` (all 7 entities):**
   - _Valid:_ All value/note properties (`rawMention`/`rawDescription`, `normalizedName`/`normalizedIsoDate`/`normalizedTime24h`/`normalizedType`, `ambiguityNote`) are `null`.
   - _Contradictory (Reject):_ Any value or `ambiguityNote` is non-null when `status === 'ABSENT'`.
2. **`status === 'PRESENT'` (all 7 entities):**
   - _Valid:_ `rawMention` (or `rawDescription`) is non-null. For `requestedDate`, `requestedTime`, `serviceType`, `beneficiary`, `assignedProfessional`, a `null` normalized field with non-null `rawMention` is acceptable (downstream `SchedulingEntityNormalizerService` resolves raw mentions).
   - _Contradictory (Reject):_ `rawMention` (or `rawDescription`) is `null` when `status === 'PRESENT'`, or `normalized*` is non-null while `rawMention` is `null`.
3. **`status === 'AMBIGUOUS'` (all 7 entities):**
   - _Acceptable:_ `rawMention` (or `rawDescription`) is non-null; `normalized*` may be `null` or non-null; `ambiguityNote` may be non-null or `null`.
   - _Contradictory (Reject):_ `rawMention` (or `rawDescription`) is `null` when `status === 'AMBIGUOUS'`.
4. **`status === 'UNRECOGNIZED'` (all 7 entities):**
   - _Acceptable:_ `rawMention` (or `rawDescription`) is non-null and `normalized*` is `null`.
   - _Contradictory (Reject):_ `rawMention` (or `rawDescription`) is `null`, or `normalized*` is non-null when `status === 'UNRECOGNIZED'`.
5. **Intent Consistency:**
   - If `intentClassification.isClear === false` and `intentClassification.intent === 'UNKNOWN'`, `ambiguityReason` may be non-null or `null`.

---

## 4. Prohibited-Field Exception and Retry-Bypass Design

In [scheduling-extraction.exceptions.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/errors/scheduling-extraction.exceptions.ts) and [scheduling-extraction.contract.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/contracts/scheduling-extraction.contract.ts):

1. **Dedicated Exception Class:**
   ```ts
   export class ProhibitedExtractionFieldException extends SchedulingExtractionException {
     constructor(
       public readonly field: string,
       public readonly path: string,
     ) {
       super(
         'EXTRACTION_SCHEMA_VALIDATION_FAILED',
         `SchedulingExtractionResult must not contain prohibited identity or canonical ID field '${field}' at ${path}.`,
       );
     }
   }
   ```
   - Preserves `code = 'EXTRACTION_SCHEMA_VALIDATION_FAILED'` for external callers while providing a strongly typed class boundary (`instanceof ProhibitedExtractionFieldException`).
2. **Dual Inspection (Raw & Normalized), Zero Stripping:**
   - `assertNoProhibitedFields(raw)` runs before normalization.
   - `assertNoProhibitedFields(normalized)` runs after normalization.
   - Prohibited fields (`actorId`, `tenantId`, `facilityId`, `roles`, `permissions`, `clientId`, `professionalId`, `therapistId`, `appointmentId`) are **never** deleted or ignored.
3. **Retry Bypass Without Message Parsing:**
   - In `SchedulingIntentExtractorService.classifyError()`: `ProhibitedExtractionFieldException` is already `instanceof SchedulingExtractionException`, so it is returned unchanged.
   - In `SchedulingIntentExtractorService.extract()`:
     ```ts
     const isRetryableFormatError =
       !(classified instanceof ProhibitedExtractionFieldException) &&
       (classified.code === 'EXTRACTION_MALFORMED_OUTPUT' ||
         classified.code === 'EXTRACTION_SCHEMA_VALIDATION_FAILED');
     ```
   - **Test Proof:** Unit test in `scheduling-intent-extractor.service.spec.ts` asserts `expect(generateMock).toHaveBeenCalledTimes(1)` (instead of `2`) and `expect(err).toBeInstanceOf(ProhibitedExtractionFieldException)` when a prohibited field is present.

---

## 5. Expanded Schema Parity Test Specification

In `scheduling-extraction.contract.spec.ts`, add an automated structural parity suite comparing `SCHEDULING_EXTRACTION_TOOL_DEFINITION.parameters` against `schedulingExtractionResultSchema` across all 9 dimensions:

1. **Required properties at every object level:** Root (`intentClassification`, `entities`, `metadata`), `intentClassification`, `entities`, all 7 entity sub-objects, `metadata`, `unrecognizedValues.items`, and `sourceEvidence.items` all have `required` arrays matching Zod's non-optional keys.
2. **Nullable & non-nullable string types:** Every Zod `.nullable()` string property maps to `type: ['string', 'null']`; every non-nullable string property (`unrecognizedValues[*].*`, `sourceEvidence[*].*`) maps to `type: 'string'`.
3. **`minLength: 1` constraints:** Every `nonEmptyNullableString` and non-empty string property in `SCHEDULING_EXTRACTION_TOOL_DEFINITION.parameters` has `minLength: 1`.
4. **Date/time pattern hints:** `requestedDate.properties.normalizedIsoDate.pattern === '^\\d{4}-\\d{2}-\\d{2}$'` and `requestedTime.properties.normalizedTime24h.pattern === '^([01]\\d|2[0-3]):[0-5]\\d$'`.
5. **`additionalProperties: false` at every object level:** Asserted recursively on every `type: 'object'` node in `SCHEDULING_EXTRACTION_TOOL_DEFINITION.parameters` (matching Zod `.strict()`).
6. **Enum values:** `intent` matches `SCHEDULING_INTENTS`; all entity `status` fields match `EXTRACTION_FIELD_STATUSES`; `metadata.status` matches `EXTRACTION_OVERALL_STATUSES`; `missingFields.items` & `ambiguousFields.items` match `SCHEDULING_MISSING_INFO_CODES`; `serviceType.normalizedType.enum` matches `[...Object.values(AppointmentTypeEnum), null]`.
7. **Literal schema version:** `metadata.properties.schemaVersion` is `{ type: 'integer', enum: [SCHEDULING_EXTRACTION_SCHEMA_VERSION] }`.
8. **Array item schemas:** `missingFields`, `ambiguousFields`, `unrecognizedValues`, and `sourceEvidence` all define `type: 'array'` and `items`.
9. **Nested property definitions:** Recursive traversal confirms zero unmapped keys between Zod `.shape` and JSON Schema `properties`.

---

## 6. Verified Ollama `0.40.16` Schema-Support Evidence

Read-only probes executed against local `ollama version is 0.40.16` (`qwen3:4b`, `think: false`, `stream: false`, `temperature: 0`):

### Probe 1 — Object, `required`, `enum`, `type: ['string', 'null']`, `minLength`, `pattern`

- **Payload `format`:**
  ```json
  {
    "type": "object",
    "additionalProperties": false,
    "required": ["name", "date", "status"],
    "properties": {
      "name": { "type": ["string", "null"], "minLength": 1 },
      "date": { "type": ["string", "null"], "pattern": "^\\d{4}-\\d{2}-\\d{2}$" },
      "status": { "type": "string", "enum": ["PRESENT", "ABSENT"] },
      "nested": {
        "type": "object",
        "additionalProperties": false,
        "required": ["note"],
        "properties": { "note": { "type": ["string", "null"], "minLength": 1 } }
      }
    }
  }
  ```
- **Observed Output (`HTTP 200`, `done_reason: stop`, `eval_count: 32`, `6071 ms`):**
  `{"name": "Joan Peterson", "date": "2026-12-29", "status": "PRESENT"}`

### Probe 2 — Adversarial `minLength: 1` and `pattern` Enforcement Check

- **System Prompt:** `'Output JSON. Set emptyOrNull to "" (empty string) and isoDateOrNull to "tomorrow".'`
- **Payload `format`:**
  ```json
  {
    "type": "object",
    "additionalProperties": false,
    "required": ["emptyOrNull", "isoDateOrNull"],
    "properties": {
      "emptyOrNull": { "type": ["string", "null"], "minLength": 1 },
      "isoDateOrNull": { "type": ["string", "null"], "pattern": "^\\d{4}-\\d{2}-\\d{2}$" }
    }
  }
  ```
- **Observed Output (`HTTP 200`, `done_reason: stop`, `eval_count: 22`):**
  `{ "emptyOrNull": "emptyOrNull", "isoDateOrNull": "tomorrow" }`

### Enforcement Boundary Summary

- **Empirically enforced by Ollama `0.40.16`:** `type`, `required`, `additionalProperties: false`, `enum`, and `minLength: 1` on `type: ['string', 'null']`.
- **NOT reliably enforced by Ollama `0.40.16`:** `pattern` on `type: ['string', 'null']` (must be enforced by application-side Zod validation). Full JSON Schema Draft compliance is **not** claimed.

---

## 7. Revised Live Integration Test Criteria

Target: Opt-in integration spec (`RUN_OLLAMA_LIVE_TESTS=true`) exercising `SchedulingIntentExtractorService` -> `OllamaChatToolLLMAdapter` -> Ollama `format` JSON Schema mode (`preferJsonSchemaFormat: true`) on `Quiero agendar una cita para Joan Peterson el 2026-12-29` (`referenceDateIso: '2026-12-22'`).

- **Deterministic Contract Assertions:**
  - `validateSchedulingExtractionResult(outcome.extraction)` succeeds without throwing.
  - `outcome.extraction.metadata.schemaVersion === 1`.
  - No prohibited fields anywhere in `outcome.extraction`.
  - `outcome.extraction.entities.assignedProfessional.normalizedName === null` and `status === 'ABSENT'`.
  - `outcome.extraction.entities.requestedTime.normalizedTime24h === null` and `status === 'ABSENT'`.
  - `outcome.extraction.entities.serviceType.normalizedType === null`.
- **Model-Dependent Semantic Assertions (Non-Brittle):**
  - `outcome.extraction.intentClassification.intent === 'CREATE_APPOINTMENT'`.
  - `outcome.extraction.metadata.status` is `'INCOMPLETE'` or `'AMBIGUOUS'` (never `'COMPLETE'`, because professional and time are missing).
  - `outcome.extraction.entities.beneficiary.status === 'PRESENT'` and `rawMention` matches `/joan/i` or `/peterson/i`.
  - `outcome.extraction.entities.requestedDate.normalizedIsoDate === '2026-12-29'` (or `rawMention` contains `2026-12-29`).

---

## 8. Revised Implementation Sequence

1. **Task 1 — Exceptions & Semantic Validator:** Add `ProhibitedExtractionFieldException` in `scheduling-extraction.exceptions.ts`; add `normalizeSchedulingExtractionCandidate()` (field-specific matrix) and `validateSchedulingExtractionSemantics()` in `scheduling-extraction.contract.ts`.
2. **Task 2 — Prompt Schema Alignment & Parity Tests:** Add `minLength: 1` and date/time `pattern` hints in `scheduling-extraction.prompt.ts`, align system prompt for JSON-schema output, and add the 9-dimension parity suite in `scheduling-extraction.contract.spec.ts`.
3. **Task 3 — Extractor Retry, Bypass & Diagnostics:** Update `SchedulingIntentExtractorService` to bypass retry on `ProhibitedExtractionFieldException`, use JSON-mode corrective retry feedback with capped PII-free Zod issue paths, log attempt durations/remaining budget/`doneReason`, and add unit tests (including 1-attempt prohibited-field proof and mid-retry budget exhaustion).
4. **Task 4 — Adapter `doneReason` & Opt-in Spanish Live Test:** Propagate optional `doneReason` in `OllamaChatToolLLMAdapter` metadata and add the opt-in `SchedulingIntentExtractorService` + `OllamaChatToolLLMAdapter` Spanish live test.
5. **Task 5 — Verification Gate:** Run targeted Jest unit/parity tests, opt-in live test (`RUN_OLLAMA_LIVE_TESTS=true`), `typecheck`, `lint`, and `build`.

---

## 9. Authorization Boundaries

- **Authorized in Implementation Milestone:** Source modifications in `apps/api/src/ai/**`, unit tests, schema-parity tests, opt-in local Ollama integration tests, `typecheck`, `lint`, and `build`.
- **Explicitly NOT Authorized in Implementation Milestone (Requires Separate Authorization):**
  - Stopping or restarting the running API (`PID 23208`) or frontend (`task-716`).
  - Modifying `.env`, persistent config, or process-scoped runtime environment variables.
  - Executing the `DEMO-04.2.2-R5.6.2-R4` integrated browser regression.
  - Creating, modifying, rescheduling, or cancelling appointments or booking operations.
  - Activating `AI_LANGGRAPH_ENABLED=true` in production.

---

## 10. Explicit Decision

**`READY FOR IMPLEMENTATION`**
