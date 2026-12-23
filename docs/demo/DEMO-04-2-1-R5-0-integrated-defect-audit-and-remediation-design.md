# DEMO-04.2.1-R5.0 — Integrated Defect Audit & Remediation Design

**Date:** 2026-12-22
**Task:** `DEMO-04.2.1-R5.0 — Integrated Defect Audit & Remediation Design`
**Mode:** Read-only architectural investigation and remediation design (zero code, test, configuration, or database changes)
**Recommendation:** **`READY FOR IMPLEMENTATION`** (via milestones `R5.1`–`R5.7`)

---

## 1. Executive Summary

Following the `REJECTED` acceptance decision in [DEMO-04-2-1-R4-3-integrated-regression-acceptance-report.md](file:///c:/Projects/kinergy-platform/docs/demo/DEMO-04-2-1-R4-3-integrated-regression-acceptance-report.md), this audit traced all four live-regression defects end-to-end through the actual repository source:

1. **Defect 1 (Policy question misclassified as cancellation):** `SchedulingRoutingClassifierService` only runs `isDeterministicInformationalFallback()` inside its `catch` block (`L125`), so when `SchedulingIntentExtractorService` (`qwen3:4b`) succeeds and misclassifies `"¿Con cuánta anticipación debo cancelar una cita para que no me descuenten la sesión?"` as `CANCEL_APPOINTMENT`, `mapExtractionToRouting()` (`L247`) routes it straight into scheduling.
2. **Defect 2 (Availability request passed as client identifier):** `SchedulingClarificationGraph.routeAfterNormalize()` (`L923`) routes `CHECK_AVAILABILITY` into `resolveEntitiesNode()` (`L957-985`), and neither `SchedulingEntityNormalizerService.normalizeNameField()` nor `resolveEntitiesNode()` rejects a full interrogative sentence when `qwen3:4b` copies the prompt into `beneficiary` (or skips client lookup when `CHECK_AVAILABILITY` does not require a beneficiary).
3. **Defect 3 (Active workflow intercepts unrelated informational questions):** In `SchedulingRoutingClassifierService.mapExtractionToRouting()` (`L193-243`), when `hasActiveWorkflow` is `true` and `intent === 'UNKNOWN'`, any incidental entity (such as `serviceType: "kinesiología"`) makes `hasSchedulingSignal === true`, blocking the informational bypass (`L207`) and falling through to `source: 'ACTIVE_WORKFLOW'` (`L228`).
4. **Defect 4 (Terminal `FAILED` state not visually visible):** In `use-generation-lifecycle.ts` (`L945-967`), when `backendTurnManaged` is `true`, `failedConv` is `null` (preserving canonical `GET /messages`), and `dispatch({ type: 'FAIL', error })` updates `state.status = 'FAILED'`; however, `chat-workspace.tsx` (`L306`, `L494-501`) only renders `statusAnnouncement` inside `<div className="sr-only">` and renders no visible error alert/banner.

All four defects have clean, independent remediation boundaries (`R5.1`–`R5.4`) that preserve DDD/hexagonal architecture, `AI_LANGGRAPH_ENABLED=false` defaults, idempotency, and appointment safety.

---

## 2. Repository Baseline and Inspected Evidence

Inspected directly:

- Regression & acceptance reports: `R1.2`, `R2.3`, `R3.4`, `R4.0`, `R4.1`, `R4.2`, `R4.3`.
- Routing & extraction: `apps/api/src/ai/adapters/rag/rag-turn-pipeline.adapter.ts`, `apps/api/src/ai/agent/services/scheduling-routing-classifier.service.ts`, `apps/api/src/ai/agent/services/scheduling-intent-extractor.service.ts`, `apps/api/src/ai/agent/prompts/scheduling-extraction.prompt.ts`.
- Graph & entity resolution: `apps/api/src/ai/agent/services/scheduling-turn-router.service.ts`, `apps/api/src/ai/agent/graphs/scheduling-clarification.graph.ts`, `apps/api/src/ai/agent/services/scheduling-entity-normalizer.service.ts`, `apps/api/src/ai/agent/services/scheduling-identity-resolver.service.ts`.
- Frontend lifecycle & UI: `apps/web/src/modules/intelligence/assistant/hooks/use-generation-lifecycle.ts`, `apps/web/src/modules/intelligence/assistant/components/chat-workspace.tsx`.

---

## 3. Defect 1 Root-Cause Analysis

- **Observed Symptom:** `"¿Con cuánta anticipación debo cancelar una cita para que no me descuenten la sesión?"` routed to `langgraph-scheduling` (`intent=CANCEL_APPOINTMENT, source=INTENT_EXTRACTOR`) and returned `"No active client matched ..."` with `0` citations.
- **Actual Source Location:** `apps/api/src/ai/agent/services/scheduling-routing-classifier.service.ts` (`L125` catch-only fallback; `L178-315` `mapExtractionToRouting()`).
- **Triggering Condition:** `qwen3:4b` returns `intent: 'CANCEL_APPOINTMENT'` (without timing out or failing schema validation) on a Spanish policy question containing `"cancelar"` and `"cita"`.
- **Why Existing Tests Failed to Detect It:** `r2-2-nl-intent-routing.spec.ts` mocked `extractor.extract()` to reject (timeout/schema error) for the policy-question regression cases rather than testing an LLM extraction that succeeds with `CANCEL_APPOINTMENT` on a clear policy question.
- **Proposed Minimal Correction:** Apply deterministic informational/policy precedence (`INFORMATIONAL_POLICY_OR_PREP_PATTERN` when `!EXPLICIT_MUTATION_INTENT_PATTERN.test(normalized)`) **before** trusting `intent !== 'UNKNOWN'` in `mapExtractionToRouting()` (and/or before calling `extractor.extract()` when `!input.hasActiveWorkflow`).
- **Regression Tests Needed:** All 10 cases in Section 14 (including conflicting LLM `CANCEL_APPOINTMENT` vs deterministic policy question, explicit `"Quiero cancelar mi cita"`, `"¿Cómo puedo cancelar una cita?"`, confirmation/rejection, ambiguous `"¿Puedo cambiar mi cita?"`, and extractor timeout).
- **Potential Side Effects:** An overly broad policy pattern could swallow a real mutation; mitigated by running `EXPLICIT_MUTATION_INTENT_PATTERN` **first** so explicit mutations always retain scheduling precedence.

---

## 4. Defect 2 Root-Cause Analysis

- **Observed Symptom:** `"¿Qué horarios hay disponibles para evaluación con Therapist Demo el 2026-12-28?"` (`intent=CHECK_AVAILABILITY`) returned `"No active client matched '¿Qué horarios hay disponibles para evaluación con Therapist Demo el 2026-12-28?'. Please verify or correct the name."`.
- **Actual Source Location:**
  - `apps/api/src/ai/agent/graphs/scheduling-clarification.graph.ts` (`L922-932` `routeAfterNormalize`, `L957-985` `resolveEntitiesNode`).
  - `apps/api/src/ai/agent/services/scheduling-entity-normalizer.service.ts` (`L65-70` `normalizeNameField`).
  - `apps/api/src/ai/agent/prompts/scheduling-extraction.prompt.ts`.
- **Triggering Condition:** (a) `qwen3:4b` populates `entities.beneficiary` with the entire user question when no client is named; (b) `normalizeNameField()` accepts interrogative/full-sentence strings; (c) `routeAfterNormalize()` sends `CHECK_AVAILABILITY` through `'resolve'`, and `resolveEntitiesNode()` calls `resolveClient({ clientName: clientQuery })` even though availability lookup does not require a beneficiary.
- **Why Existing Tests Failed to Detect It:** Unit tests for `CHECK_AVAILABILITY` supplied clean mocked extractions with `beneficiary.status === 'ABSENT'`.
- **Proposed Minimal Correction:**
  1. In `SchedulingEntityNormalizerService.normalizeNameField()`, reject sentence-like/interrogative values (e.g., containing `¿`/`?`, length > 60 chars, or scheduling verbs/dates) as invalid/absent name mentions rather than passing them to `resolveClient`.
  2. In `SchedulingClarificationGraph.resolveEntitiesNode()`, skip `resolveClient()` when `state.intent === 'CHECK_AVAILABILITY'` and no valid beneficiary name was requested (or route `CHECK_AVAILABILITY` directly to `check_availability` when only `professionalRef` is needed).
  3. Clarify `scheduling-extraction.prompt.ts` so `beneficiary` MUST remain `ABSENT` unless an explicit person name is stated.
- **Regression Tests Needed:** Availability with no client named, exact failed R4.1 prompt, full-sentence `beneficiary` guard, missing professional, unknown professional, missing service, ambiguous date/time, unauthorized beneficiary, incomplete/invalid extraction.
- **Potential Side Effects:** Ensure `CREATE_APPOINTMENT` / `RESCHEDULE_APPOINTMENT` / `CANCEL_APPOINTMENT` still resolve valid client names and never let model-extracted names override `trustedContext`.

---

## 5. Defect 3 Root-Cause Analysis

- **Observed Symptom:** After Scheduling A left an active `NEEDS_CLARIFICATION` checkpoint, `"¿Cuál es la diferencia entre los servicios del gimnasio y los de kinesiología en el centro?"` returned `intent=UNKNOWN, status=AMBIGUOUS` and was routed to `source=ACTIVE_WORKFLOW`, repeating Scheduling A's client-not-found error.
- **Actual Source Location:** `apps/api/src/ai/agent/services/scheduling-routing-classifier.service.ts` (`L193-243` inside `mapExtractionToRouting()` and `L138-156` in `catch`).
- **Triggering Condition:** `input.hasActiveWorkflow === true` (`activePhase = 'NEEDS_CLARIFICATION'`), `intent === 'UNKNOWN'`, `hasClinicalInfoSignal === true` (`"diferencia entre"`), **but** `hasSchedulingSignal === true` (because `qwen3:4b` extracted `serviceType: "kinesiología"` or similar), so `L207` (`hasClinicalInfoSignal && !hasSchedulingSignal`) evaluated `false` and `L220-238` defaulted to `source: 'ACTIVE_WORKFLOW'`.
- **Why Existing Tests Failed to Detect It:** `r2-4-multiturn-continuity-routing.integration.spec.ts` tested informational interruption with mocked `hasSchedulingSignal === false` (`entities` all `ABSENT`).
- **Proposed Minimal Correction:** When `input.hasActiveWorkflow` is `true`, if `!EXPLICIT_MUTATION_INTENT_PATTERN.test(normalized)` and `isDeterministicInformationalFallback(normalized)` is `true` (and `activePhase !== 'AWAITING_CONFIRMATION'` confirmation/rejection), route to `NON_SCHEDULING` (RAG) **without** deleting or mutating the existing scheduling checkpoint.
- **Regression Tests Needed:** Informational question during `NEEDS_CLARIFICATION`, during `CHECK_AVAILABILITY`, during `AWAITING_CONFIRMATION`, answering a clarification, explicit continuation, explicit interruption, structured slot/confirmation actions, ambiguous input during active workflow, expired checkpoint, RAG failure with active workflow.
- **Potential Side Effects:** If a user answers a `reason` clarification with `"dolor..."` or `"esguince..."`, those are clinical terms, not `INFORMATIONAL_POLICY_OR_PREP_PATTERN` questions (`"¿Qué es...?"`, `"diferencia entre"`), so checking interrogative/policy structure avoids hijacking genuine clarification answers.

---

## 6. Defect 4 Root-Cause Analysis

- **Observed Symptom:** When Turn 1 (`05b587ca-b04d-465b-b71a-649fbc013188`) reached terminal `FAILED` (`MODEL_NOT_FOUND`), polling stopped cleanly, **but** `"Error al generar la respuesta."` appeared only inside `<div class="sr-only">` (`L497`), with no visually visible error banner or toast.
- **Actual Source Location:** `apps/web/src/modules/intelligence/assistant/components/chat-workspace.tsx` (`L306`, `L494-501`, `L609-624`) and `apps/web/src/modules/intelligence/assistant/hooks/use-generation-lifecycle.ts` (`L325-332`, `L945-967`).
- **Triggering Condition:** `backendTurnManaged === true` → `failedConv === null` (non-canonical failed assistant message omitted from `GET /messages`) → `dispatch({ type: 'FAIL', error })` updates `state.status = 'FAILED'`, which `chat-workspace.tsx` only passes to `statusAnnouncement` inside `.sr-only`.
- **Why Existing Tests Failed to Detect It:** `generation-lifecycle.spec.tsx` verified `state.status === 'FAILED'` and `statusAnnouncement` on the hook/live region, without asserting a visible (non-`.sr-only`) error banner in `ChatWorkspace`.
- **Proposed Minimal Correction:** Render a visible, accessible error banner (`role="alert"`, localized Spanish message from `state.error` / `'Error al generar la respuesta.'`, dismissible or cleared on next submission, never exposing raw codes/stack traces) inside `ChatWorkspace` above `ChatComposer` (or at the bottom of `ChatMessageFeed`) whenever `lifecycle.state.status === 'FAILED'` (and a distinct warning banner for `state.status === 'UNKNOWN'` / `OUTCOME_UNKNOWN`), plus optional check on `activeConversation?.turns` latest terminal `FAILED` turn on reload when no canonical assistant reply exists for that turn.
- **Regression Tests Needed:** Terminal `FAILED` visual banner (not `.sr-only`-only), HTTP `304` polling + `FAILED`, non-canonical assistant attempt, subsequent `COMPLETED` turn clearing error banner, `OUTCOME_UNKNOWN` distinct banner, unmount cleanup, reload behavior.
- **Potential Side Effects:** Must not duplicate messages in `ChatMessageFeed` or expose raw `errorCode`/`stack`.

---

## 7. Runtime Execution Traces (Before vs Proposed)

- **Defect 1:** `User ("¿Con cuánta anticipación debo cancelar...")` → `RAGTurnPipelineAdapter` → `SchedulingRoutingClassifierService.classifyTurn()` → `extractor.extract()` returns `CANCEL_APPOINTMENT` → _(Current)_ `mapExtractionToRouting` returns `SCHEDULING` → _(Proposed)_ deterministic policy check overrides to `NON_SCHEDULING` → `RAGOrchestratorService`.
- **Defect 2:** `User ("¿Qué horarios hay disponibles...")` → `CHECK_AVAILABILITY` → `normalizeNode` → `routeAfterNormalize` → `resolveEntitiesNode` → _(Current)_ `resolveClient(fullSentence)` → `No active client matched` → _(Proposed)_ `normalizeNameField` rejects sentence + `CHECK_AVAILABILITY` skips `resolveClient` → `check_availability` node → `AVAILABILITY_SLOTS`.
- **Defect 3:** `User ("¿Cuál es la diferencia...")` with `hasActiveWorkflow=true` → `extractor` returns `UNKNOWN` + `serviceType` → _(Current)_ `hasSchedulingSignal=true` → `ACTIVE_WORKFLOW` → _(Proposed)_ `isDeterministicInformationalFallback()` routes to `NON_SCHEDULING` (checkpoint preserved).
- **Defect 4:** `GET /conversations/:id` returns `turns[0].status = FAILED` → `use-generation-lifecycle` throws & dispatches `FAIL` → _(Current)_ `.sr-only` only → _(Proposed)_ visible `role="alert"` banner + `.sr-only` live region.

---

## 8. Shared Architectural Findings

- **Routing Precedence (`A`):** Precedence is split between `SchedulingRoutingClassifierService.classifyTurn()` (catch block) and `mapExtractionToRouting()`. Unifying deterministic informational/mutation precedence inside `SchedulingRoutingClassifierService` creates one authoritative decision point while keeping `RAGTurnPipelineAdapter` as the orchestrator.
- **Structured Scheduling Data (`B`):** `SchedulingEntityNormalizerService` validates dates/times strictly but leaves `normalizeNameField()` unconstrained against full sentences, and `SchedulingClarificationGraph` runs `resolveClient` on `CHECK_AVAILABILITY`.
- **Workflow Lifecycle (`C`):** The existing LangGraph checkpoint model (`NEEDS_CLARIFICATION`, `AWAITING_CONFIRMATION`, etc.) is sufficient; no new checkpoint table or phase is needed—only smarter interruption routing in `R5.3`.
- **Error Lifecycle (`D`):** Backend projection (`GetConversationUseCase`) and polling (`use-generation-lifecycle.ts`) already work; Defect 4 is purely frontend visual presentation.
- **Failure Isolation (`E`):** All four fixes (`R5.1`–`R5.4`) can be implemented and tested independently without weakening tenant isolation, authorization, idempotency, confirmation, or RAG citations.

---

## 9. Proposed Routing Decision Model

Precedence order in `SchedulingRoutingClassifierService`:

1. **Empty input** → `UNKNOWN` (`NON_SCHEDULING` safe/error).
2. **`AWAITING_CONFIRMATION` deterministic confirm/reject** → `SCHEDULING` (`ACTIVE_WORKFLOW`).
3. **Explicit mutation / availability request (`EXPLICIT_MUTATION_INTENT_PATTERN`)** → proceed to `extractor` (never downgraded to `NON_SCHEDULING` by informational patterns).
4. **Strong deterministic informational/policy question (`isDeterministicInformationalFallback(normalized)`)**:
   - When `!hasActiveWorkflow` OR (`hasActiveWorkflow && activePhase !== 'AWAITING_CONFIRMATION'` and not a clarification-field answer) → `NON_SCHEDULING` (RAG), **even if** `extractor` returned `CANCEL_APPOINTMENT` or extracted `serviceType`.
5. **Valid LLM extraction** → `SCHEDULING` / `AMBIGUOUS` / `NON_SCHEDULING`.
6. **Active workflow continuation (`hasActiveWorkflow`)** → `ACTIVE_WORKFLOW` only when input is not a deterministic informational question.
7. **Extraction failure (`catch`)** → deterministic informational fallback if applicable; else fail closed (`errorCode`).

---

## 10. Proposed Structured Scheduling Input Contract

For `CHECK_AVAILABILITY`:

- `intent`: `'CHECK_AVAILABILITY'`
- `beneficiary`: `null` / `ABSENT` (not required for availability lookup; never populated from interrogative sentences; `normalizeNameField` rejects strings with `?`/`¿`, > 60 chars, or > 5 words).
- `assignedProfessional`: optional normalized name (e.g., `"Therapist Demo"`), resolved via `identityResolver.resolveProfessional()`.
- `serviceType`: normalized `AppointmentTypeEnum` (e.g., `EVALUATION`).
- `requestedDate` / `requestedTime`: normalized ISO date (`2026-12-28`) and optional window.
- `resolveEntitiesNode`: runs `resolveClient` **only** when `state.intent !== 'CHECK_AVAILABILITY'` (or when a valid explicit `beneficiaryName` was provided for booking/reschedule/cancel).

---

## 11. Proposed Workflow Continuation Model

- An active checkpoint (`NEEDS_CLARIFICATION`, `AWAITING_SLOT_SELECTION`, etc.) is **preserved** (never deleted) when the user asks an unrelated informational question (`NON_SCHEDULING`).
- `RAGTurnPipelineAdapter` routes `NON_SCHEDULING` directly to `RAGOrchestratorService` without calling `schedulingTurnRouter.executeSchedulingTurn()`, leaving the LangGraph checkpoint untouched for subsequent scheduling turns.
- Structured actions (`metadata.schedulingAction`) always retain top precedence.

---

## 12. Proposed Frontend Terminal Failure Presentation

- In `chat-workspace.tsx`, render a visible `role="alert"` banner (using existing UI alert/destructive styling) when `state.status === 'FAILED'` (displaying `'No se pudo completar la respuesta en este momento. Por favor intenta nuevamente.'` or `'Error al generar la respuesta.'`), and a distinct non-error warning alert when `state.status === 'UNKNOWN'` (`OUTCOME_UNKNOWN`).
- Keep `.sr-only` `role="status"` live-region announcement for screen readers without duplicating visible text.
- Clear the error banner automatically on the next `SUBMIT` or `RESET` / conversation switch.
- Never expose `errorCode`, stack traces, or provider details, and never convert non-canonical `FAILED` attempts into canonical messages.

---

## 13. Detailed `R5.1`–`R5.7` Implementation Roadmap

| Milestone | Objective                                                 | Likely Files to Change                                                                                                        | Dependencies                    | Key Acceptance Criteria                                                                                                      |
| --------- | --------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| **R5.1**  | Fix informational vs scheduling classification precedence | `scheduling-routing-classifier.service.ts`, `r2-2-nl-intent-routing.spec.ts`                                                  | None                            | Policy/prep questions route to `NON_SCHEDULING` even if extractor outputs `CANCEL_APPOINTMENT`; explicit mutations preserved |
| **R5.2**  | Fix availability entity extraction & graph client lookup  | `scheduling-entity-normalizer.service.ts`, `scheduling-clarification.graph.ts`, `scheduling-extraction.prompt.ts`, unit specs | None (parallelizable with R5.1) | `CHECK_AVAILABILITY` never passes full sentence to `resolveClient`; `AVAILABILITY_SLOTS` renders                             |
| **R5.3**  | Fix active-workflow interruption vs continuation routing  | `scheduling-routing-classifier.service.ts`, `r2-4-multiturn-continuity-routing.integration.spec.ts`                           | R5.1                            | Informational questions reach RAG during active `NEEDS_CLARIFICATION` without deleting checkpoint                            |
| **R5.4**  | Add visible terminal `FAILED` / `UNKNOWN` UI banner       | `chat-workspace.tsx`, `generation-lifecycle.spec.tsx` (or `chat-workspace` spec)                                              | None (parallelizable)           | Visible `role="alert"` renders on `FAILED`, distinct from `OUTCOME_UNKNOWN`, accessible, no raw codes                        |
| **R5.5**  | Independent verification of R5.1–R5.4 suites & boundaries | Test suites, `tsc`, `lint`, `build`                                                                                           | R5.1–R5.4                       | All unit/integration/typecheck/lint/build checks green                                                                       |
| **R5.6**  | Integrated browser regression (R4.1 + R4.2 scenarios)     | Local `:3000` API + `:4200` web + Ollama                                                                                      | R5.5                            | Question A & B, Scheduling A & B, Ambiguous C, visible `FAILED` + recovery all pass                                          |
| **R5.7**  | Independent acceptance review                             | Acceptance report                                                                                                             | R5.6                            | `ACCEPTED` for local demo; production remains `NO-GO`                                                                        |

---

## 14. Regression Test Matrix

Covers all required cases across `R5.1`–`R5.4`:

- **R5.1 (10 cases):** Cancellation-policy question (`NON_SCHEDULING`), explicit cancellation (`SCHEDULING`), how-to-cancel (`NON_SCHEDULING`), cancellation deadline (`NON_SCHEDULING`), confirm cancellation (`SCHEDULING`), reject cancellation (`SCHEDULING`), ambiguous `"¿Puedo cambiar mi cita?"` (`AMBIGUOUS`), LLM `CANCEL_APPOINTMENT` conflicting with policy question (`NON_SCHEDULING`), LLM `UNKNOWN` conflicting with explicit mutation (`SCHEDULING`), timeout/schema failure (`NON_SCHEDULING` for policy, `errorCode` for mutation/ambiguous).
- **R5.2 (10 cases):** Exact failed R4.1 availability prompt (`check_availability` → `AVAILABILITY_SLOTS`), all entities supplied, no client named, missing professional, missing service, ambiguous date/time, unknown professional, unauthorized beneficiary, incomplete extraction, invalid entity types.
- **R5.3 (12 cases):** Informational with no workflow, with active availability, with active clarification, while `AWAITING_CONFIRMATION`, answering clarification, explicit continuation, explicit interruption, structured slot selection, structured confirmation, ambiguous during active workflow, expired checkpoint, RAG failure during active workflow.
- **R5.4 (10 cases):** Terminal `FAILED` visible banner, `FAILED` with HTTP `304`, non-canonical assistant attempt, subsequent `COMPLETED` turn, multi-turn mixed statuses, unmount during polling, `OUTCOME_UNKNOWN` distinct banner, safe error text, screen-reader announcement, page reload after failure.

---

## 15. Security and Data-Integrity Impact Assessment

- **Tenant & Actor Isolation:** Preserved (`TrustedAiContext` derived solely from backend JWT/auth context; model-extracted names never authorize access).
- **Appointment Safety:** Zero mutation without explicit confirmation; `CHECK_AVAILABILITY` remains read-only; `appt_1794326167014_b54pvhh` untouched.
- **Configuration:** `AI_LANGGRAPH_ENABLED=false` remains the repository default in `.env` and `ai.config.ts`.

---

## 16. Risks and Dependencies

- **Ollama Non-Determinism (`qwen3:4b`):** Prompt-only fixes are insufficient; deterministic guards in `SchedulingRoutingClassifierService` and `SchedulingEntityNormalizerService` are mandatory so LLM misclassifications cannot break routing or entity lookup.
- **Cold-Start Latency (`~37.2s` observed in R4.2):** Keep Ollama models warmed before R5.6 browser regression so RAG turns complete well within the `35s` frontend polling window.

---

## 17. Explicit Recommendation

**`READY FOR IMPLEMENTATION`** — Proceed sequentially (or `R5.1`/`R5.2`/`R5.4` in parallel, then `R5.3` → `R5.5` → `R5.6` → `R5.7`) starting with `R5.1`.
