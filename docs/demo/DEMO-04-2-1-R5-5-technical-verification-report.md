# DEMO-04.2.1-R5.5 — Independent Technical Verification of R5.1–R5.4

- **Date:** 2026-12-22
- **Milestone:** `DEMO-04.2.1-R5.5` (Independent Technical Verification — Verification-Only)
- **Scope Verified:** `R5.1`, `R5.2`, `R5.3`, and `R5.4` combined remediation
- **Explicit Verification Decision:** **`PASS WITH LIMITATIONS`**

---

## 1. Executive Summary

An independent, verification-only technical review of the combined `DEMO-04.2.1` `R5.1`–`R5.4` remediation was completed without modifying production code, tests, configuration, or database records.

All `R5.1`–`R5.4` remediation behaviors, cross-milestone architecture boundaries, workspace TypeScript check (`tsc`), `api`/`web` linting, `api`/`web` builds, all `5/5` targeted `web` suites (`53/53` tests), and `13/15` targeted `api` suites (`128/131` tests) passed. Three pre-existing `api` test suites failed for known pre-existing reasons unrelated to `R5.1`–`R5.4` (NestJS `PrismaAppointmentRepository` / `PrismaService` DI wiring in two `AI-13.2`/`AI-13.3` specs, and generic `'Sí, confirmo'` vs `AI-13.8.3` operation-specific confirmation in one `AI-13.7.4` cancel workflow spec), and the three non-blocking `R5.4.2` frontend limitations remain present by static inspection.

---

## 2. Explicit Verification Decision

**`PASS WITH LIMITATIONS`**

- **R5.1–R5.4 Technical Soundness:** Verified. No blocking defect was found in `R5.1`, `R5.2`, `R5.3`, or `R5.4`.
- **R5.6 Authorization:** **`R5.6` is AUTHORIZED** to proceed with integrated browser-based regression in the isolated local demo environment.

---

## 3. Git Baseline and Change Attribution

- **Git `HEAD`:** `34a901e02a1d858914bc5762c2468aba9b09ced1`
- **Milestone Attribution:**
  - **R5.1 (Informational vs Scheduling Classification):** `apps/api/src/ai/agent/services/scheduling-routing-classifier.service.ts`, `apps/api/src/ai/agent/__tests__/r2-2-nl-intent-routing.spec.ts`
  - **R5.2 (Availability Extraction & Entity Normalization):** `apps/api/src/ai/agent/prompts/scheduling-extraction.prompt.ts`, `apps/api/src/ai/agent/services/scheduling-entity-normalizer.service.ts`, `apps/api/src/ai/agent/graphs/scheduling-clarification.graph.ts`, `apps/api/src/ai/agent/__tests__/scheduling-entity-normalizer.service.spec.ts`, `apps/api/src/ai/agent/__tests__/scheduling-availability-conversation.workflow.spec.ts`
  - **R5.3 (Active-Workflow Interruption Routing):** `apps/api/src/ai/agent/services/scheduling-routing-classifier.service.ts`, `apps/api/src/ai/agent/graphs/scheduling-clarification.graph.ts`, `apps/api/src/ai/agent/__tests__/r2-4-multiturn-continuity-routing.integration.spec.ts`, `apps/api/src/ai/agent/__tests__/r2-5-acceptance-matrix.integration.spec.ts`
  - **R5.4 (Visible Terminal Failure Presentation):** `apps/web/src/modules/intelligence/assistant/components/chat-workspace.tsx`, `apps/web/src/modules/intelligence/assistant/__tests__/chat-workspace-failure-visibility.spec.tsx`
- **Pre-existing Unrelated Working-Tree Changes:** Changes in `apps/api/src/ai/adapters/llm/ollama-chat-tool-llm.adapter.ts`, `apps/api/src/ai/adapters/rag/rag-turn-pipeline.adapter.ts` (`isCanaryEligible` from `AI-14.4`), `apps/api/src/ai/agent/services/scheduling-turn-router.service.ts` (`isSchedulingEnabledForContext` & disambiguation field alias), `apps/web/src/modules/intelligence/assistant/hooks/use-generation-lifecycle.ts`, `packages/core/`, `infrastructure/observability/`, and `docs/architecture/` belong to earlier `AI-13`/`AI-14`/`DEMO-04.2.1` (`R1`–`R5.3`) milestones and were preserved untouched.

---

## 4. R5.1 Findings — Informational Intent Classification

- **Source Inspected:** `SchedulingRoutingClassifierService` (`apps/api/src/ai/agent/services/scheduling-routing-classifier.service.ts:29–33, 66–178, 180–290, 410–421`).
- **Behavior Verified:**
  - `INFORMATIONAL_POLICY_OR_PREP_PATTERN` and `CLINICAL_INFO_QUESTION_PATTERN` + `isDeterministicInformationalFallback()` are evaluated in both the extraction-failure path (`L131`) and the successful-extraction path (`mapExtractionToRouting`, `L283`).
  - `EXPLICIT_MUTATION_INTENT_PATTERN` (`L411`) takes precedence so explicit booking/reschedule/cancellation requests remain scheduling operations.
  - `¿Con cuánta anticipación debo cancelar una cita para que no me descuenten la sesión?` matches `INFORMATIONAL_POLICY_OR_PREP_PATTERN` (`con cuanta anticipacion` / `para que no me descuenten`) and routes to `NON_SCHEDULING` even if the extractor returns `CANCEL_APPOINTMENT` or fails/times out.
- **Test Evidence:** `r2-2-nl-intent-routing.spec.ts` (PASS), `r2-3-rag-pipeline-routing.integration.spec.ts` (PASS), `r2-5-acceptance-matrix.integration.spec.ts` (PASS).

---

## 5. R5.2 Findings — Availability Extraction and Entity Normalization

- **Source Inspected:**
  - `buildSchedulingExtractionMessages()` (`apps/api/src/ai/agent/prompts/scheduling-extraction.prompt.ts:214–215`): explicitly instructs leaving `beneficiary` `null`/`ABSENT` for `CHECK_AVAILABILITY` unless a specific client is named, and never copying a full question/sentence/date/service request into `beneficiary` or `assignedProfessional`.
  - `SchedulingEntityNormalizerService.normalizeNameField()` & `isPlausibleNameMention()` (`apps/api/src/ai/agent/services/scheduling-entity-normalizer.service.ts:186–275`): rejects empty/long (>60 chars) strings, `?¿!¡` punctuation, ISO dates, leading prepositions/articles (`para`, `por`, `con`, `el`, `la`, ...), scheduling/temporal vocabulary (`horarios`, `disponibles`, `mañana`, `hoy`, `evaluacion`, `cita`, ...), and >5-word phrases, while allowing legitimate multi-word names, hyphens, apostrophes, and `(ACTIVE)` suffixes.
  - `SchedulingClarificationGraph.resolveEntitiesNode()` (`apps/api/src/ai/agent/graphs/scheduling-clarification.graph.ts:958–976`): uses `norm.beneficiaryName` / `norm.professionalName` only when `status === 'VALID'`, and revalidates `rawClient` / `rawProf` via `this.normalizer.isPlausibleNameMention(...)` even on the `!norm` checkpoint-resume path.
- **Test Evidence:** `scheduling-entity-normalizer.service.spec.ts` (PASS), `scheduling-availability-conversation.workflow.spec.ts` (PASS).

---

## 6. R5.3 Findings — Active-Workflow Routing

- **Source Inspected:**
  - `RAGTurnPipelineAdapter.executeTurn()` (`apps/api/src/ai/adapters/rag/rag-turn-pipeline.adapter.ts:45–81`): structured `schedulingAction` retains precedence (`L54–78`); otherwise `inspectActiveWorkflow()` + `schedulingRoutingClassifier.classifyTurn()` run when `isCanaryEligible` is true.
  - `SchedulingRoutingClassifierService.mapExtractionToRouting()` (`L195–265`): when `input.hasActiveWorkflow` is true, `shouldRouteInformationalDuringActiveWorkflow(normalized, input.activePhase)` runs **before** trusting `intent !== 'UNKNOWN'`, routing informational interruptions (such as `¿Cuál es la diferencia entre los servicios del gimnasio y los de kinesiología en el centro?`) to `NON_SCHEDULING` regardless of incidental `serviceType` entities or extractor misclassifications, while preserving `AMBIGUOUS` / clarification for `¿Puedo cambiar mi cita?` and `AWAITING_CONFIRMATION` confirmation/rejection handling.
  - `SchedulingClarificationGraph` (`L542–605`): deterministic `hasPureConfirmationUtterance` and `isPureReasonClarification` bypass unnecessary LLM extraction during pure confirmation or reason clarification.
- **Test Evidence:** `r2-4-multiturn-continuity-routing.integration.spec.ts` (PASS), `r2-5-acceptance-matrix.integration.spec.ts` (PASS), `r1-2-structured-action-dispatch.integration.spec.ts` (PASS), `r1-3-contextual-nl-confirmation.integration.spec.ts` (PASS), `r1-4-lifecycle-state-consistency.integration.spec.ts` (PASS).

---

## 7. R5.4 Findings — Visible Terminal Failure Presentation

- **Source Inspected:** `ChatWorkspace` (`apps/web/src/modules/intelligence/assistant/components/chat-workspace.tsx:292–365, 685–721`), `useGenerationLifecycle` (`use-generation-lifecycle.ts`), `SchedulingOutcomeCard` (`scheduling-outcome-card.tsx`), `Alert` (`packages/ui/src/components/alert/alert.tsx`).
- **Behavior Verified:**
  - Visible `<Alert variant="destructive" data-testid="generation-failed-alert">` renders above `<ChatComposer>` (outside `.sr-only`) with safe Spanish copy (`No se pudo generar la respuesta` / `No se pudo completar la respuesta en este momento. Por favor intenta nuevamente.`).
  - `hasPersistedLatestTurnFailure` scopes to `persistentConversation.id === conversationId`, picks the maximum `turnIndex`, checks for no canonical `assistant` message for `latestTurn.id`, and suppresses stale failures during active generation or after `COMPLETED`/`CANCELLED`/`INTERRUPTED`.
  - Visible `<Alert variant="warning" data-testid="generation-unknown-alert">` renders distinct verification guidance with a keyboard-accessible `Verificar estado` button invoking `reconcileGeneration(conversationId)` (read-only `getMessageHistory`, no blind retry), and suppresses duplication when `SchedulingOutcomeCard` already handles `OUTCOME_UNKNOWN` for that turn.
- **Test Evidence:** All `5/5` targeted `web` suites (`53/53` tests) passed, including `chat-workspace-failure-visibility.spec.tsx`.

---

## 8. Three R5.4.2 Limitation Assessments

1. **Limitation A — Cross-conversation `.sr-only` `statusAnnouncement` (`chat-workspace.tsx:356–361`):** **Still present by static inspection.** `statusAnnouncement` checks `showVisibleFailedAlert ? '' : 'Error al generar la respuesta.'` (and similarly for `UNKNOWN`). If `state.status` is `FAILED` or `UNKNOWN` for conversation A while viewing conversation B, `showVisibleFailedAlert` is `false` for B, so the `.sr-only` live region can announce the stale text.
2. **Limitation B — Stale asynchronous `reconcileGeneration()` (`use-generation-lifecycle.ts:1197–1292`):** **Still present by static inspection.** `reconcileGeneration()` does not check `currentConversationIdRef.current === activeConvId` before calling `dispatch(...)` after `await conversationApi.getMessageHistory(activeConvId)`. Visible banners in `ChatWorkspace` remain protected by `state.conversationId === conversationId`, though `state.status` can be updated in the hook.
3. **Limitation C — `hasSchedulingOutcomeUnknownCard` null/missing `turnId` fallback (`chat-workspace.tsx:304–312`):** **Still present by static inspection.** `(!state.turnId || !m.turnId || m.turnId === state.turnId)` evaluates `true` if `state.turnId` is `null` or `m.turnId` is absent, allowing an older `OUTCOME_UNKNOWN` card to suppress a generation-level `UNKNOWN` warning if `turnId` is not yet populated.

---

## 9. Cross-Milestone Architecture Review

- Structured scheduling actions retain precedence over natural-language classification.
- Natural-language informational requests route through `RAGOrchestratorService` with existing citation and grounding behavior intact.
- Canonical scheduling mutations remain owned by Kynergy application/domain services; graph nodes do not access Prisma directly; checkpoints remain workflow state only.
- Trusted backend context (`actorId`, `tenantId`, `facilityId`, `roles`, `permissions`) governs authorization and canary eligibility.
- `OUTCOME_UNKNOWN` is never treated as confirmed success or definitive failure, and no automatic mutation retry exists.

---

## 10. Automated Test Results and Exact Commands

1. **Targeted API Suites (15 suites):**
   - Command: `pnpm nx test api --testFile="r2-2-nl-intent-routing|r2-3-rag-pipeline-routing|r2-4-multiturn-continuity-routing|r2-5-acceptance-matrix|r1-2-structured-action-dispatch|r1-3-contextual-nl-confirmation|r1-4-lifecycle-state-consistency|scheduling-entity-normalizer|scheduling-availability-conversation|scheduling-intent-extractor|scheduling-extraction.contract|scheduling-conversation-continuity|scheduling-booking-confirmation|scheduling-cancel-confirmation|scheduling-reschedule-confirmation" --no-coverage`
   - Exit Code: `1` — **13 passed, 2 failed, 15 total** suites; **128 passed, 3 failed, 131 total** tests (`0` skipped).
   - Passing (13): `r2-2-nl-intent-routing`, `r2-3-rag-pipeline-routing`, `r2-4-multiturn-continuity-routing`, `r2-5-acceptance-matrix`, `r1-2-structured-action-dispatch`, `r1-3-contextual-nl-confirmation`, `r1-4-lifecycle-state-consistency`, `scheduling-entity-normalizer.service`, `scheduling-availability-conversation.workflow`, `scheduling-intent-extractor.service`, `scheduling-extraction.contract`, `scheduling-booking-confirmation.workflow`, `scheduling-reschedule-confirmation.workflow`.
   - Failing (2, pre-existing):
     - `scheduling-conversation-continuity.spec.ts` (2 failed): `PrismaAppointmentRepository` / `PrismaService` DI error in `SchedulingModule`.
     - `scheduling-cancel-confirmation.workflow.spec.ts` (1 failed): `Expected: "READY_FOR_ACTION", Received: "AWAITING_CONFIRMATION"` on generic `'Sí, confirmo'` vs `AI-13.8.3` operation-specific confirmation hardening (`r1-3-contextual-nl-confirmation` verifies `'Sí, confirmo la cancelación'`).
2. **Known DI-Limited Graph Suite:**
   - Command: `pnpm nx test api --testFile="scheduling-clarification.graph.spec.ts" --no-coverage`
   - Exit Code: `1` — **1 failed, 1 total** suite; **4 failed, 4 total** tests (same pre-existing `PrismaAppointmentRepository` / `PrismaService` DI issue in `SchedulingModule`).
3. **Targeted Web Suites (5 suites):**
   - Command: `pnpm nx test web --testFile="chat-workspace-failure-visibility|generation-lifecycle|conversation-retrieval|scheduling-confirmation-lifecycle" --no-coverage`
   - Exit Code: `0` — **5 passed, 5 total** suites; **53 passed, 53 total** tests (`0` failed, `0` skipped).

---

## 11. Typecheck, Lint, and Build Results

| Check                | Command                                   | Exit Code | Result                          |
| -------------------- | ----------------------------------------- | --------- | ------------------------------- |
| Workspace TypeScript | `pnpm tsc --noEmit -p tsconfig.base.json` | `0`       | Passed (`0` errors)             |
| API ESLint           | `pnpm nx lint api`                        | `0`       | Passed                          |
| Web ESLint           | `pnpm nx lint web`                        | `0`       | `All files pass linting`        |
| API Build            | `pnpm nx build api`                       | `0`       | Passed                          |
| Web Build            | `pnpm nx build web`                       | `0`       | Passed (`vite build` succeeded) |

---

## 12. Known Failures, Limitations, and Blocked Checks

- **Known Pre-existing API Test Failures (3 suites):** `scheduling-clarification.graph.spec.ts` (4/4 DI), `scheduling-conversation-continuity.spec.ts` (2/2 DI), and `scheduling-cancel-confirmation.workflow.spec.ts` (1/1 pre-existing generic confirmation fixture mismatch).
- **Non-blocking R5.4.2 Limitations:** Limitations A, B, and C (Section 8).
- **Unverified Live Behavior (Reserved for R5.6):** Live Ollama (`qwen3:4b` / `bge-m3:latest`), live PostgreSQL persistence/checkpointing, and live browser E2E rendering were **NOT EXECUTED** in `R5.5` per milestone constraints.

---

## 13. Feature-Flag and Data-Safety Confirmation

- `apps/api/src/ai/config/ai.config.ts` (`L146`) retains `langgraphEnabled: false` by default; `.env` has no `AI_LANGGRAPH_ENABLED` override.
- Zero code, test, configuration, dependency, or database modifications were performed, and zero real business mutations were executed.

---

## 14. Evidence-Based Recommendation on R5.6

**`R5.6` IS AUTHORIZED.** All `R5.1`–`R5.4` remediation logic, targeted unit/integration/component tests, typecheck, lint, and production builds are verified, and the remaining test-harness DI issues and `R5.4.2` edge cases are non-blocking for controlled integrated browser regression in the isolated local demo environment.
