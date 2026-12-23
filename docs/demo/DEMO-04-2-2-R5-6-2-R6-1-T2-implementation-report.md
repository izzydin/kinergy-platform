# DEMO-04.2.2-R5.6.2-R6.1 — Task 2 Implementation Report: Prompt Schema Alignment & Parity Tests

- **Date:** 2026-12-22
- **Milestone:** `DEMO-04.2.2-R5.6.2-R6.1` — Task 2
- **Explicit Decision:** **`IMPLEMENTED`**

---

## 1. Executive Summary

Implemented **Task 2 — Prompt Schema Alignment & Parity Tests** from the approved `R5.6.2-R6.1` remediation design:

1. Aligned `SCHEDULING_EXTRACTION_TOOL_DEFINITION.parameters` in [scheduling-extraction.prompt.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/prompts/scheduling-extraction.prompt.ts) with `schedulingExtractionResultSchema` (`minLength: 1` on non-empty nullable and non-nullable strings, ISO date / 24h time `pattern` hints).
2. Aligned `buildSchedulingExtractionMessages()` system instructions with Ollama JSON Schema `format` mode, removing tool-call (`record_scheduling_extraction`) wording while preserving all extraction semantics.
3. Added a recursive 9-dimension structural parity test suite and prompt-alignment verification in [scheduling-extraction.contract.spec.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/__tests__/scheduling-extraction.contract.spec.ts).

---

## 2. Pre-Implementation Audit

- `SCHEDULING_EXTRACTION_TOOL_DEFINITION.parameters` previously omitted `minLength: 1` on `nullableStringSchema`, `unrecognizedValues.items.properties.{field,rawValue,reason}`, and `sourceEvidence.items.properties.{field,excerpt}`, and omitted `pattern` hints on `requestedDate.normalizedIsoDate` and `requestedTime.normalizedTime24h`.
- `buildSchedulingExtractionMessages()` previously instructed the model: `'Your ONLY job is to call \`record_scheduling_extraction\` (or return matching JSON) with intent and candidate entities.'`, which conflicted with `OllamaChatToolLLMAdapter`'s `preferJsonSchemaFormat: true` mode (`payload['format']`without`payload['tools']`).
- No other test asserted on `record_scheduling_extraction` in `buildSchedulingExtractionMessages()`.

---

## 3. Schema Changes

In [scheduling-extraction.prompt.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/prompts/scheduling-extraction.prompt.ts):

- **`nullableStringSchema`:** `{ type: ['string', 'null'], minLength: 1 }` (covers `intentClassification.ambiguityReason`, `beneficiary.{rawMention,normalizedName,ambiguityNote}`, `assignedProfessional.{rawMention,normalizedName,ambiguityNote}`, `requestedDate.{rawMention,ambiguityNote}`, `requestedTime.{rawMention,ambiguityNote}`, `appointmentReference.{rawDescription,ambiguityNote}`, `serviceType.{rawMention,ambiguityNote}`, `reason.rawMention`).
- **`nonEmptyStringSchema`:** `{ type: 'string', minLength: 1 }` (covers `unrecognizedValues.items.properties.{field,rawValue,reason}` and `sourceEvidence.items.properties.{field,excerpt}`).
- **`requestedDate.properties.normalizedIsoDate`:** `{ type: ['string', 'null'], pattern: '^\\d{4}-\\d{2}-\\d{2}$' }`.
- **`requestedTime.properties.normalizedTime24h`:** `{ type: ['string', 'null'], pattern: '^([01]\\d|2[0-3]):[0-5]\\d$' }`.

---

## 4. Prompt Changes

In `buildSchedulingExtractionMessages()`:

- Replaced `'Your ONLY job is to call \`record_scheduling_extraction\` (or return matching JSON) with intent and candidate entities.'` with:
  - `'Your ONLY job is to return ONLY a single valid JSON object (no Markdown fences, no explanatory prose) with intent and candidate entities.'`
  - `'Use the exact enum values defined by the schema and use null (never empty strings "") for absent or unresolved nullable fields.'`
- Confirmed zero references to calling `record_scheduling_extraction` or invoking a tool remain in `buildSchedulingExtractionMessages()`.
- Preserved all existing instructions for intents, identity/trust rules, ambiguity/missing info, reference-date handling, Spanish input, and `<untrusted_prior_context>` / `<untrusted_current_message>` boundaries.

---

## 5. Parity Test Coverage

| Dimension                     | Coverage                                                                                                                                                                                                                                        | Result |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| Required properties           | Recursive `assertRecursiveParity()` checks `required` vs non-optional Zod keys at root, `intentClassification`, `entities`, all 7 entities, `metadata`, `unrecognizedValues.items`, `sourceEvidence.items`.                                     | Passed |
| Nullable/non-nullable strings | Recursive check maps `ZodNullable<ZodString>` -> `['string', 'null']` and `ZodString` -> `'string'`.                                                                                                                                            | Passed |
| `minLength`                   | Derived dynamically from `ZodString._def.checks` (`kind === 'min' && value === 1`) across all string and nullable-string properties.                                                                                                            | Passed |
| Date/time patterns            | Derived from `ZodString._def.checks` (`kind === 'regex'`) + explicit assertions for `normalizedIsoDate` and `normalizedTime24h`.                                                                                                                | Passed |
| Strict objects                | Recursive `additionalProperties: false` assertion on every `type: 'object'` node including array item objects.                                                                                                                                  | Passed |
| Enums                         | Verified `ZodEnum` / `ZodNativeEnum` values (order-independent) against `SCHEDULING_INTENTS`, `EXTRACTION_FIELD_STATUSES`, `EXTRACTION_OVERALL_STATUSES`, `SCHEDULING_MISSING_INFO_CODES`, and `[...Object.values(AppointmentTypeEnum), null]`. | Passed |
| Schema version                | Verified `metadata.properties.schemaVersion` equals `{ type: 'integer', enum: [1] }` via `ZodLiteral`.                                                                                                                                          | Passed |
| Array item schemas            | Recursive `ZodArray` check verifies `type: 'array'`, `items` presence, and item sub-schemas for all 4 arrays.                                                                                                                                   | Passed |
| Nested properties             | Recursive key-set equality (`Object.keys(shape)` vs `Object.keys(jsonNode.properties)`) at every object and array-item level.                                                                                                                   | Passed |

Parity is **automatically derived from Zod** via `assertRecursiveParity()` traversing `schedulingExtractionResultSchema` using Zod v3 public class types and `_def` metadata (`_def.checks`, `_def.values`, `_def.value`), rather than a manually maintained key list.

---

## 6. Test Evidence

- **Focused Jest Suite:**
  `pnpm nx test api --testPathPattern="scheduling-extraction.contract.spec" --no-coverage`
  - **Result:** `1 passed, 1 total` suite (`21 passed, 21 total` tests, `0` failed, `0` skipped).
- **TypeScript Typecheck:**
  `pnpm typecheck` (`tsc --noEmit -p tsconfig.base.json`)
  - **Result:** Exited `0`.
- **ESLint (`api`):**
  `pnpm nx lint api`
  - **Result:** Exited `0` (`0` errors; `12` pre-existing warnings in unrelated files, `0` warnings in modified files).

---

## 7. Enforcement Boundary

- **Parity tests establish:** Structural alignment between `SCHEDULING_EXTRACTION_TOOL_DEFINITION.parameters` and `schedulingExtractionResultSchema`.
- **Zod establishes:** Authoritative runtime structural, regex, and type validation.
- **Task 1 semantic validator establishes:** Cross-field `status`/value consistency.
- **Ollama `0.40.16` empirical evidence (from `R5.6.2-R6` / `R6.1`):** Enforces `type`, `required`, `additionalProperties: false`, `enum`, and `minLength: 1` on `type: ['string', 'null']`, but does **not** reliably enforce `pattern` on `type: ['string', 'null']`. Full JSON Schema Draft compliance is not claimed; date/time patterns remain application-validated by Zod.

---

## 8. Scope and Security Verification

- **Task 1 files untouched:** `scheduling-extraction.contract.ts`, `scheduling-extraction.exceptions.ts`, and `index.ts` had zero Task 2 modifications.
- **Forbidden files untouched:** `scheduling-intent-extractor.service.ts`, `ollama-chat-tool-llm.adapter.ts`, `ai.config.ts`, `.env`, graph/router/continuity/DB/frontend files.
- **Runtime/DB:** No API/frontend restart, no PostgreSQL writes, and no appointment/booking mutations occurred.

---

## 9. Outstanding Issues

- Tasks 3–5 of `R5.6.2-R6.1` (extractor retry-bypass + diagnostics, adapter `doneReason` + opt-in Spanish live test, and subsequent authorized `R5.6.2-R4` browser regression) remain pending separate authorization.

---

## 10. Final Decision

**`IMPLEMENTED`**
