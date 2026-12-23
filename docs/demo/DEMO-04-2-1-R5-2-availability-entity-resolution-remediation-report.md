# DEMO-04.2.1-R5.2 — Availability Entity Extraction and Graph Remediation Report

**Date:** 2026-12-22
**Task:** `DEMO-04.2.1-R5.2.0 — Availability Entity Extraction and Graph Remediation`
**Global Feature Flag (`AI_LANGGRAPH_ENABLED`):** `false` (unchanged in `.env` and `ai.config.ts`)
**Explicit Implementation Decision:** **`IMPLEMENTED`**

---

## 1. Initial Audit and Actual Execution Path

Inspected `SchedulingClarificationGraph`, `SchedulingEntityNormalizerService`, `scheduling-intent.taxonomy.ts`, `scheduling-extraction.prompt.ts`, and `scheduling-availability-conversation.workflow.spec.ts`:

- **Domain contract (`scheduling-intent.taxonomy.ts:30-37`):** `CHECK_AVAILABILITY` requires only `requestedDate` (`assignedProfessional`, `requestedTime`, `serviceType`, `beneficiary` are optional in taxonomy; `checkAvailabilityNode` at `L2995-3050` requires `professionalRef`, `serviceType`, `requestedDateIso`, and treats `clientRef` as optional `null`).
- **Execution path:** User question → `SchedulingIntentExtractorService` (`qwen3:4b`) → `SchedulingEntityNormalizerService.normalizeAndValidate()` → `routeAfterNormalize()` → `resolveEntitiesNode()` → `checkAvailabilityNode()` → `check_appointment_availability` tool → `AVAILABILITY_SLOTS`.

---

## 2. Root Cause Confirmed

1. `SchedulingEntityNormalizerService.normalizeNameField()` (`L197-225`) accepted any non-empty `rawMention` as `status: 'VALID'`, including complete Spanish interrogative sentences when `qwen3:4b` copied the user prompt into `entities.beneficiary`.
2. `SchedulingClarificationGraph.resolveEntitiesNode()` (`L957-962`) read `norm?.beneficiaryName.normalizedValue ?? state.untrustedExtraction.rawClientQuery`, allowing unvalidated sentence strings in `rawClientQuery` to reach `identityResolver.resolveClient()`.
3. `scheduling-extraction.prompt.ts` did not explicitly instruct the model to keep `beneficiary` `ABSENT` on `CHECK_AVAILABILITY` unless a client is named, nor forbid copying full sentences/questions into name fields.

---

## 3. Files Changed and Reasons

1. [scheduling-extraction.prompt.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/prompts/scheduling-extraction.prompt.ts): Added explicit `CHECK_AVAILABILITY` beneficiary rule and prohibited copying full questions/sentences/dates into `beneficiary` or `assignedProfessional`.
2. [scheduling-entity-normalizer.service.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/services/scheduling-entity-normalizer.service.ts): Added `isPlausibleNameMention()` guard inside `normalizeNameField()` rejecting punctuation (`?¿!¡`), `> 60` chars, `> 5` words, ISO dates, and scheduling/question verbs when `> 2` words (returning `ABSENT`), while preserving valid multi-word names (`"María José González Pérez"`, `"Dr. Juan Carlos Soto"`, `"Therapist Demo"`).
3. [scheduling-clarification.graph.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/graphs/scheduling-clarification.graph.ts): Updated `resolveEntitiesNode()` (`L957-968`) to use `norm.beneficiaryName.normalizedValue` / `norm.professionalName.normalizedValue` only when `status === 'VALID'`, preventing fallback to unvalidated `rawClientQuery` / `rawProfessionalQuery` when normalization ran.
4. [scheduling-entity-normalizer.service.spec.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/__tests__/scheduling-entity-normalizer.service.spec.ts) & [scheduling-availability-conversation.workflow.spec.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/__tests__/scheduling-availability-conversation.workflow.spec.ts): Added R5.2 regression tests.

---

## 4. Entity-Resolution Contract & Trace (Before vs After)

- **Before (`R4.1`):** `"¿Qué horarios hay disponibles para evaluación con Therapist Demo el 2026-12-28?"` → extractor puts full sentence in `beneficiary` → `normalizeNameField` marks `VALID` → `resolveEntitiesNode` calls `resolveClient(fullSentence)` → `"No active client matched ..."`.
- **After (`R5.2`):** Full sentence in `beneficiary` → `isPlausibleNameMention()` returns `false` → `beneficiaryName: ABSENT` → `resolveEntitiesNode` skips `resolveClient()`, resolves `professionalRef`, and invokes `check_appointment_availability` → `COMPLETED` with `availabilityResult.status = 'AVAILABLE'` (`AVAILABILITY_SLOTS`).

---

## 5. Regression Test Matrix & Validation Results

Executed against current repository state:

- `pnpm nx test api --testFile="scheduling-entity-normalizer.service.spec.ts|scheduling-availability-conversation.workflow.spec.ts|r2-2-nl-intent-routing|r2-3-rag-pipeline-routing|r2-4-multiturn-continuity-routing|r2-5-acceptance-matrix|r1-2-structured-action-dispatch" --no-coverage`: **PASS** (`7/7` suites, `66/66` tests, `0` failed, `0` skipped, `41.733 s`, `TEST_EXIT=0`).
  - Covers: R5.2 polluted-`beneficiary` availability workflow (`clientRef: null`, `checkAvailability` called, `AVAILABLE` slots), multi-word name preservation (`María José González Pérez`, `Dr. Juan Carlos Soto`), missing professional/service/date clarification (existing tests 1–16 in `scheduling-availability-conversation.workflow.spec.ts`), and structured actions (`r1-2`).
- Note on pre-existing unrelated failure: `scheduling-clarification.graph.spec.ts` (`handles extraction provider failure...`) fails in `Test.createTestingModule` with a pre-existing Nest DI error (`PrismaAppointmentRepository` / `PrismaService` in `SchedulingModule`), unrelated to `R5.2`.
- `pnpm tsc --noEmit -p tsconfig.base.json`: **PASS** (`TSC_EXIT=0`).
- `pnpm nx lint api`: **PASS** (`LINT_EXIT=0`, `0` errors, `12` pre-existing warnings).

---

## 6. Architectural, Security & Data-Integrity Assessment

- Preserves DDD/hexagonal boundaries (no Prisma access in graph nodes; `TrustedGraphExecutionContext` authorization and tenant scoping intact; `R5.1` routing and `R5.3` scope untouched).
- Zero real appointment mutations occurred (`appt_1794326167014_b54pvhh` untouched; `.env` and `ai.config.ts` keep `AI_LANGGRAPH_ENABLED=false`).

---

## 7. Recommendation for R5.2.1

**Ready for independent verification in `R5.2.1`.** Stopped here without starting `R5.2.1` or `R5.3`.
