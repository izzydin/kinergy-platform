# DEMO-04.2.1-R5.4.0 — Visible Terminal Failure Presentation: Architecture Audit

**Date:** 2026-12-22
**Task:** `DEMO-04.2.1-R5.4.0 — Visible Terminal Failure Presentation: Architecture Audit`
**Mode:** Read-only architecture audit (zero code, test, configuration, or database changes)
**Explicit Decision:** **`READY FOR IMPLEMENTATION`**

---

## 1. Explicit Decision

**`READY FOR IMPLEMENTATION`** — Backend `FAILED` projection (`GET /api/v1/ai/conversations/:id` `turns[]`), frontend polling termination (`use-generation-lifecycle.ts`), and `OUTCOME_UNKNOWN` semantics (`SchedulingOutcomeCard`, `isUnknownOutcome`) are already sound. The missing visible error is strictly a presentation gap in `ChatWorkspace` (`apps/web/src/modules/intelligence/assistant/components/chat-workspace.tsx`), which can be resolved cleanly using `@kinergy-platform/ui`'s existing `Alert` primitive.

---

## 2. Actual Frontend / Backend Execution Path

1. **Submission:** `ChatComposer` → `ChatWorkspace.handleSendMessage()` → `useGenerationLifecycle.submitMessage()` (`apps/web/src/modules/intelligence/assistant/hooks/use-generation-lifecycle.ts`).
2. **Backend Turn Execution:** `POST /api/v1/ai/conversations` (or `/:id/turns`) reserves turn and executes `RAGTurnPipelineAdapter`. On failure, PostgreSQL persists `ai_conversation_turns.status = 'FAILED'` and a non-canonical `ASSISTANT` attempt (`is_canonical = false`).
3. **Polling & Terminal Detection:** `useGenerationLifecycle` polls `conversationApi.getConversation(targetConvId, { signal })` (`GET /api/v1/ai/conversations/:id`), surviving HTTP `304` responses, and matches `convDetail.turns.find((t) => t.id === turnId)`.
4. **State Transition on `FAILED` (`L325-332`, `L945-969`):**
   - `useGenerationLifecycle` throws `new Error('No se pudo completar la respuesta en este momento. Por favor intenta nuevamente.')`.
   - In `catch`, `backendTurnManaged === true` sets `failedConv = null` (correctly preserving canonical `GET /messages`), and `dispatch({ type: 'FAIL', error })` sets `state.status = 'FAILED'` and `state.error = error`.
   - On `35_000 ms` polling timeout or `OUTCOME_UNKNOWN`, `dispatch({ type: 'MARK_UNKNOWN', error })` sets `state.status = 'UNKNOWN'`.
5. **UI Rendering (`chat-workspace.tsx`):** `statusAnnouncement` (`L292-311`) maps `state.status === 'FAILED'` → `'Error al generar la respuesta.'` and `state.status === 'UNKNOWN'` → `'Estado de generación indeterminado. Verificando con el servidor...'`, passing it **only** into `<div role="status" aria-live="polite" className="sr-only">` (`L494-501`).

---

## 3. Relevant Response Contracts and Status Semantics

- **Backend `BackendTurnStatus` (`conversation-contract.types.ts:22-23`):** `'PENDING' | 'STREAMING' | 'COMPLETED' | 'FAILED' | 'CANCELLED' | 'INTERRUPTED'`.
- **Frontend `GenerationStatus` (`generation.types.ts:15-24`):** `'IDLE' | 'PENDING' | 'STREAMING' | 'CANCELLING' | 'COMPLETED' | 'FAILED' | 'CANCELLED' | 'INTERRUPTED' | 'UNKNOWN'`.
- **Semantics:**
  - `FAILED`: The generation or operation attempt definitively failed; no business mutation occurred; safe for the user to re-submit a new turn if desired.
  - `OUTCOME_UNKNOWN` (or `state.status === 'UNKNOWN'`): Final server outcome cannot yet be confirmed; must NOT be presented as confirmed failure or success, and must NOT offer a normal blind retry that could duplicate a mutation (must surface verification/reconciliation guidance via `reconcileGeneration`).

---

## 4. Root Cause of the Missing Visible Error

When `backendTurnManaged === true`, `useGenerationLifecycle` intentionally does **not** inject a synthetic failed `ChatMessage` into `activeConversation.messages` (`L945`), and `GET /messages` omits non-canonical `FAILED` assistant attempts. Consequently, `ChatMessageFeed` (`L609-624`) renders only the `USER` message (never `MessageStatusIndicator`), while `ChatWorkspace` renders `lifecycle.state.status === 'FAILED'` **only** inside `<div className="sr-only">` (`L497`).

---

## 5. Exact Components and Files Requiring Modification

1. **[chat-workspace.tsx](file:///c:/Projects/kinergy-platform/apps/web/src/modules/intelligence/assistant/components/chat-workspace.tsx):** Render a visible `@kinergy-platform/ui` `Alert` banner above `ChatComposer` (inside the `!isLoadingConversation && !is403 && !isNotFound && !isConversationError` view) for `state.status === 'FAILED'` (and `state.status === 'UNKNOWN'`, plus persisted latest-turn `FAILED` on reload when no canonical assistant reply exists for that turn).
2. **Frontend Regression Tests:** Add DOM visibility tests (e.g., in `apps/web/src/modules/intelligence/assistant/__tests__/chat-workspace-failure-visibility.spec.tsx` or existing `ChatWorkspace` / `generation-lifecycle` tests) asserting that the alert is **not** `.sr-only` and renders distinct UI for `FAILED` vs `UNKNOWN`.

_(No backend, API DTO, `use-generation-lifecycle.ts` polling, or `SchedulingOutcomeCard` changes are needed.)_

---

## 6. Expected `FAILED` Behavior

- Render a visible `Alert` (`variant="destructive"`, `data-testid="generation-failed-alert"`) in `ChatWorkspace` above `ChatComposer`:
  - Title: `'No se pudo generar la respuesta'`
  - Safe localized Spanish body: `'No se pudo completar la respuesta en este momento. Por favor intenta nuevamente.'` (never exposing raw `errorCode`, stack traces, SQL, or model reasoning).
  - Optional dismiss / clear on next `SUBMIT` or conversation switch.
  - Keep existing `.sr-only` announcement (`'Error al generar la respuesta.'`) or avoid double-announcing by setting `role="region"` / `aria-label` on the visual banner if `sr-only` `role="status"` already announces, OR using `role="alert"` on the visual banner and omitting duplicate `FAILED` text from `sr-only` `statusAnnouncement`.

---

## 7. Expected `OUTCOME_UNKNOWN` Behavior

- Render a visually distinct warning `Alert` (`variant="warning"`, `data-testid="generation-unknown-alert"`) when `state.status === 'UNKNOWN'` (and no `SchedulingOutcomeCard` `OUTCOME_UNKNOWN` is already handling it):
  - Title: `'Resultado pendiente de verificación'`
  - Body: `'No se pudo confirmar si la solicitud se completó en el servidor. Verifica el estado antes de volver a enviar la misma operación.'`
  - Action: `'Verificar estado'` button calling `void reconcileGeneration()` (never a blind retry button).

---

## 8. Accessibility and Design-System Requirements

- Reuse `@kinergy-platform/ui`'s `Alert`, `AlertTitle`, `AlertDescription`, and `Button` (`packages/ui/src/components/alert/alert.tsx`) with existing `variant="destructive"` and `variant="warning"` tokens.
- Prevent duplicate screen-reader announcements by ensuring only one live region announces `FAILED` / `UNKNOWN` per transition.
- Maintain keyboard focusability and responsive layout (`px-4 pb-2`) above `ChatComposer`.

---

## 9. Existing Tests and Coverage Gaps

- **Covered:**
  - `generation-lifecycle.spec.tsx` (`15/15` passing): tests `useGenerationLifecycle` hook transitions, `FAILED` detection via `getConversation()`, `304`/network resilience, turn correlation, and `OUTCOME_UNKNOWN` non-retry.
  - `scheduling-confirmation-lifecycle` / `scheduling-outcome-card`: tests `SchedulingOutcomeCard` for `OUTCOME_UNKNOWN`.
- **Coverage Gap:**
  - No test renders `ChatWorkspace` and asserts a **visually visible** (non-`.sr-only`) error alert when `state.status === 'FAILED'` or `state.status === 'UNKNOWN'`, or after page reload when the latest persisted turn in `turns[]` is `FAILED`.

---

## 10. Minimal Recommended Implementation

1. Import `Alert`, `AlertTitle`, `AlertDescription`, `Button` from `@kinergy-platform/ui` and `AlertCircle`, `AlertTriangle`, `RefreshCw` from `lucide-react` in `chat-workspace.tsx`.
2. Derive:
   - `latestTurn = persistentConversation?.turns?.[persistentConversation.turns.length - 1]`
   - `hasPersistedLatestTurnFailure = Boolean(latestTurn && latestTurn.status === 'FAILED' && !(activeConversation?.messages ?? []).some((m) => m.turnId === latestTurn.id && m.role === 'assistant'))`
   - `showFailedAlert = state.status === 'FAILED' || (state.status === 'IDLE' && hasPersistedLatestTurnFailure)`
   - `showUnknownAlert = state.status === 'UNKNOWN'`
3. Render the corresponding `Alert` above `ChatComposer`, clearing `state.status` automatically on next `SUBMIT` (`resetGeneration()` / `dispatch({ type: 'SUBMIT' })`) or conversation navigation.

---

## 11. Risks and Regression Scenarios

- **Risk of stale error across conversation switch:** Ensure `resetGeneration()` runs on `conversationId` change (or `state.conversationId` matches current `conversationId` / `'new'`).
- **Risk of double announcement:** Avoid having both `role="alert"` and `role="status"` fire simultaneously for the same `FAILED` event.
- **Regression scenarios for `R5.4.1`:** Terminal `FAILED` visible alert, `FAILED` with HTTP `304`, non-canonical assistant attempt, subsequent `COMPLETED` turn clearing alert, `OUTCOME_UNKNOWN` distinct warning + `Verificar estado`, page reload showing persisted `FAILED` turn, and conversation switch isolation.
