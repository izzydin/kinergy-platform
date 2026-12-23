# DEMO-04.2.2-R5.6.2-R6.1-T4.4.1 — Extraction Metadata Status Semantics Audit

- **Date:** 2026-12-22
- **Milestone:** `DEMO-04.2.2-R5.6.2-R6.1` — Task 4.4.1
- **Audit Mode:** Strictly read-only (no source, test, config, DB, or runtime changes; no Ollama or LangGraph execution)
- **Explicit Decision:** **`ROOT CAUSE CONFIRMED — MULTIPLE LAYERS REQUIRE CORRECTION`**

---

## 1. Source Locations & Methods Inspected

- [scheduling-extraction.prompt.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/prompts/scheduling-extraction.prompt.ts): `SCHEDULING_EXTRACTION_TOOL_DEFINITION`, `buildSchedulingExtractionMessages()`
- [scheduling-extraction.contract.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/contracts/scheduling-extraction.contract.ts): `EXTRACTION_OVERALL_STATUSES`, `schedulingExtractionResultSchema`, `validateSchedulingExtractionSemantics()`
- [scheduling-intent.taxonomy.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/contracts/scheduling-intent.taxonomy.ts): `SCHEDULING_INTENT_DEFINITIONS`
- [scheduling-intent-extractor.service.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/services/scheduling-intent-extractor.service.ts): `extract()`
- [scheduling-routing-classifier.service.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/services/scheduling-routing-classifier.service.ts): `mapExtractionToRouting()` (`lines 233, 334, 389`)
- [scheduling-clarification.graph.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/graphs/scheduling-clarification.graph.ts): `normalizeAndValidateNode()`, `resolveEntitiesNode()` (`lines 835, 923-926, 1013-1136`)
- [scheduling-extraction.live.integration.spec.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/__tests__/scheduling-extraction.live.integration.spec.ts): `lines 35-66`

---

## 2. Metadata Status Definitions & Required-Field Evidence

- **Schema Enum (`scheduling-extraction.contract.ts:14-20`):**
  `EXTRACTION_OVERALL_STATUSES = ['COMPLETE', 'INCOMPLETE', 'AMBIGUOUS', 'UNSUPPORTED', 'FAILED']`
- **Extraction Execution Completeness vs. Business-Information Completeness:**
  - _Extraction execution completeness:_ Whether the model finished producing a valid extraction payload (`doneReason: "stop"`).
  - _Business-information completeness:_ Whether enough scheduling information was extracted to fulfill the requested operation (`COMPLETE` vs. `INCOMPLETE` vs. `AMBIGUOUS`).
- **Required Signals for `CREATE_APPOINTMENT` (`scheduling-intent.taxonomy.ts:39-44`):**
  - `requiredSignals`: `['beneficiary', 'assignedProfessional', 'requestedDate', 'requestedTime']`
  - `optionalSignals`: `['serviceType', 'reason']`
- **Expected Status for `Quiero agendar una cita para Joan Peterson el 2026-12-29`:**
  - `beneficiary`: `PRESENT` (`Joan Peterson`)
  - `requestedDate`: `PRESENT` (`2026-12-29`)
  - `assignedProfessional`: `ABSENT` (`null`) — **required**
  - `requestedTime`: `ABSENT` (`null`) — **required**
  - `serviceType`: `ABSENT` (`null`) — optional
  - **Expected `metadata.status` (business-information completeness):** **`INCOMPLETE`** (missing required `assignedProfessional` and `requestedTime`).

---

## 3. Live Test Assertion Assessment (`scheduling-extraction.live.integration.spec.ts:35-66`)

- Lines 39–55 verify deterministic contract invariants (`schemaVersion === 1`, no prohibited fields, `assignedProfessional` / `requestedTime` / `serviceType` all `ABSENT` + `null`).
- Line 57 verifies `intent === 'CREATE_APPOINTMENT'`.
- Line 58 asserts `expect(['INCOMPLETE', 'AMBIGUOUS']).toContain(validated.metadata.status)` — reflecting business-information completeness, which the prompt never instructed `qwen3:4b` to use.
- **Ordering Limitation:** Because line 58 threw before lines 59–64, `beneficiary.status`, `beneficiary.rawMention` (`/joan|peterson/i`), and `requestedDate` (`2026-12-29`) were not reached. Placing deterministic entity checks (`beneficiary`, `requestedDate`) before `metadata.status` (or asserting them independently) avoids masking entity-level results when `metadata.status` differs.

---

## 4. Downstream Behavior Assessment

- **`SchedulingClarificationGraph`:** Confirmed via full-file search that `scheduling-clarification.graph.ts` has **zero** references to `metadata.status`. It computes `phase = normalization.overallStatus === 'VALID' ? 'READY_FOR_ACTION' : 'NEEDS_CLARIFICATION'` (`line 835`) from `SchedulingEntityNormalizerService` and resolved `clientId` / `professionalId` / `date` / `time` (`lines 923-926, 1013-1136`). Thus, `metadata.status = 'COMPLETE'` cannot bypass clarification in the graph.
- **`SchedulingRoutingClassifierService`:** Only checks `if (!isClear && extraction.metadata.status === 'AMBIGUOUS')` (`lines 233, 334, 389`). It does **not** use `metadata.status === 'COMPLETE'` or `'INCOMPLETE'`.

---

## 5. Root-Cause Matrix

| Layer                  | Intended Responsibility                                                                                    | Actual Behavior                                                                                                                         | Finding                                |
| ---------------------- | ---------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------- |
| **Prompt**             | Instruct model on `metadata.status` semantics (`COMPLETE` vs `INCOMPLETE` vs `AMBIGUOUS` vs `UNSUPPORTED`) | `buildSchedulingExtractionMessages()` **never defines `metadata.status`**, so `qwen3:4b` treated `'COMPLETE'` as execution completeness | **Prompt defect**                      |
| **Schema / Contract**  | Define `EXTRACTION_OVERALL_STATUSES`                                                                       | Enum exists, but contract does not document whether `metadata.status` is execution vs. business completeness                            | **Cross-layer contract inconsistency** |
| **Semantic Validator** | Enforce deterministic cross-field consistency                                                              | Checks all 7 entities, but does not check `metadata.status` against missing required signals                                            | **Informational / optional**           |
| **Live Test**          | Assert contract + non-brittle semantic extraction                                                          | Asserted `metadata.status IN ['INCOMPLETE', 'AMBIGUOUS']` before `beneficiary` and `requestedDate` checks                               | **Test ordering limitation**           |
| **Downstream Graph**   | Compute `NEEDS_CLARIFICATION` from resolved fields                                                         | Ignores `metadata.status`; uses `SchedulingEntityNormalizerService` + entity resolution                                                 | **No defect (safe)**                   |

---

## 6. Recommended Minimal Correction (Do Not Implement Here)

1. **Prompt (`scheduling-extraction.prompt.ts`):** Add concise `metadata.status` rules in `buildSchedulingExtractionMessages()` explicitly defining business-information completeness:
   - `INCOMPLETE`: when any required field for the intent is `ABSENT` (for `CREATE_APPOINTMENT`: `beneficiary`, `assignedProfessional`, `requestedDate`, or `requestedTime`).
   - `COMPLETE`: ONLY when all required fields for the intent are `PRESENT`.
   - `AMBIGUOUS`: when `isClear === false` or any field is `AMBIGUOUS`.
   - `UNSUPPORTED`: when `intent === 'UNKNOWN'`.
2. **Live Test (`scheduling-extraction.live.integration.spec.ts`):** Place the `beneficiary` and `requestedDate` assertions before `metadata.status` so entity extraction is always verified independently of `metadata.status`.
3. **Note:** Do **not** make `metadata.status === 'COMPLETE'` with `ABSENT` fields a hard semantic rejection in `validateSchedulingExtractionSemantics()` without checking all existing unit test fixtures (`scheduling-intent-extractor.service.spec.ts` uses `createEmptySchedulingExtractionResult('CREATE_APPOINTMENT')` with `metadata.status: 'INCOMPLETE'`, and some fixtures may set `COMPLETE` on partial mocks).

---

## 7. Decision

**`ROOT CAUSE CONFIRMED — MULTIPLE LAYERS REQUIRE CORRECTION`**
