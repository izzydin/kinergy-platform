# DEMO-04.2.1-R5.4.1 — Visible Terminal Failure Presentation Implementation Report

- **Date:** 2026-12-22
- **Milestone:** `DEMO-04.2.1-R5.4.1` (Visible Terminal Failure Presentation Implementation)
- **Architecture Baseline:** `docs/demo/DEMO-04-2-1-R5-4-0-terminal-failure-presentation-architecture-audit.md`
- **Status:** IMPLEMENTED & VERIFIED (Unit/Component Tests, Typecheck, Lint, Build)

---

## 1. Executive Summary

Implemented visible, accessible terminal failure (`FAILED`) and unknown-outcome (`OUTCOME_UNKNOWN`) feedback in `ChatWorkspace` (`apps/web/src/modules/intelligence/assistant/components/chat-workspace.tsx`) without altering backend persistence, `use-generation-lifecycle.ts` polling, `.env` defaults (`AI_LANGGRAPH_ENABLED=false`), or database records.

Previously, terminal `FAILED` turns were only announced inside a `.sr-only` `aria-live="polite"` region (`data-testid="generation-live-region"`), leaving sighted users without any visible error banner when an assistant attempt failed non-canonically or when a conversation was reloaded with a failed latest turn.

---

## 2. Root Cause Addressed

1. **`FAILED` lifecycle state:** `ChatWorkspace` exposed `Error al generar la respuesta.` only in `.sr-only` (`generation-live-region`), with no visible alert in the main chat viewport.
2. **Persisted `FAILED` after reload:** On page reload, `useGenerationLifecycle` resets to `IDLE`, while `conversation.turns` contains the latest turn with `status: 'FAILED'` and no canonical `ASSISTANT` message in `messages` for that `turnId`.
3. **`OUTCOME_UNKNOWN` containment:** `UNKNOWN` lifecycle state needed a distinct non-destructive warning banner with an explicit `Verificar estado` reconciliation action (`reconcileGeneration(conversationId)`), without prompting blind retries and without duplicating `SchedulingOutcomeCard` when the card already renders `OUTCOME_UNKNOWN` for that turn.

---

## 3. Changes Implemented

### 3.1 Production Code (`apps/web/src/modules/intelligence/assistant/components/chat-workspace.tsx`)

- **Imports:** Added `AlertCircle`, `AlertTriangle`, `RefreshCw` from `lucide-react` and `Alert`, `AlertDescription`, `AlertTitle`, `Button` from `@kinergy-platform/ui`.
- **State Derivation:**
  - `isUnknownOutcomeState`: `isUnknownOutcome || generationState.status === 'UNKNOWN'`.
  - `isLifecycleFailedState`: `generationState.status === 'FAILED' && !isUnknownOutcomeState && (!generationState.conversationId || generationState.conversationId === activeConversationId)`.
  - `hasSchedulingOutcomeUnknownCard`: checks whether `messages` already contains an `ASSISTANT` message for the active turn whose `schedulingInteraction` has `kind === 'OPERATION_ERROR'` and `errorCode === 'OUTCOME_UNKNOWN'`.
  - `hasPersistedLatestTurnFailure`: selects the latest turn in `conversation.turns` by maximum `turnIndex` and checks `latestTurn.status === 'FAILED'` with no canonical `ASSISTANT` message for `latestTurn.id` (suppressed while actively generating or when a newer turn is active).
  - `showVisibleUnknownAlert`: `isUnknownOutcomeState && !hasSchedulingOutcomeUnknownCard`.
  - `showVisibleFailedAlert`: `(isLifecycleFailedState || hasPersistedLatestTurnFailure) && !showVisibleUnknownAlert`.
- **Screen-Reader Deduplication:** Updated `statusAnnouncement` so `FAILED` and `UNKNOWN` return `''` when the visible `role="alert"` banner is rendered, preventing simultaneous duplicate announcements with `generation-live-region`.
- **Visible Alerts above `<ChatComposer>`:**
  - **Destructive `FAILED` Alert (`data-testid="generation-failed-alert"`):** `<Alert variant="destructive">` with `AlertCircle`, title `No se pudo generar la respuesta`, and safe generic description `No se pudo completar la respuesta en este momento. Por favor intenta nuevamente.` (never exposes internal errors, stack traces, or provider details).
  - **Warning `OUTCOME_UNKNOWN` Alert (`data-testid="generation-unknown-alert"`):** `<Alert variant="warning">` with `AlertTriangle`, title `Resultado pendiente de verificación`, guidance `No se pudo confirmar si la solicitud se completó en el servidor. Verifica el estado antes de volver a enviar la misma operación.`, and `Verificar estado` `<Button>` (`data-testid="generation-unknown-reconcile-button"`) invoking `reconcileGeneration(conversationId)`.

### 3.2 Regression Tests (`apps/web/src/modules/intelligence/assistant/__tests__/chat-workspace-failure-visibility.spec.tsx`)

Added 4 component-level DOM-visibility tests covering:

1. Visible destructive `Alert` (`role="alert"`, not inside `.sr-only`) when lifecycle is `FAILED`, redaction of internal error strings, suppression of duplicate `.sr-only` text, single-alert rendering, and clearing on subsequent `PENDING` (`SUBMIT`) and `COMPLETED`.
2. Visible persisted `FAILED` alert on conversation reload (`IDLE` lifecycle + `latestTurn.status === 'FAILED'` with no canonical assistant message).
3. Suppression of persisted `FAILED` alert when an older turn failed before a later `COMPLETED` turn, or when a lifecycle failure belongs to a different conversation.
4. Distinct `OUTCOME_UNKNOWN` warning alert with `Verificar estado` invoking `reconcileGeneration(conversationId)`, and suppression of the banner when `SchedulingOutcomeCard` (`data-testid="scheduling-error-card"`) already renders `OUTCOME_UNKNOWN` for that turn.

---

## 4. Files Changed

| File                                                                                               | Change Type |
| -------------------------------------------------------------------------------------------------- | ----------- |
| `apps/web/src/modules/intelligence/assistant/components/chat-workspace.tsx`                        | Modified    |
| `apps/web/src/modules/intelligence/assistant/__tests__/chat-workspace-failure-visibility.spec.tsx` | Created     |
| `docs/demo/DEMO-04-2-1-R5-4-1-visible-terminal-failure-implementation-report.md`                   | Created     |

---

## 5. Verification Results

Executed after the final edit:

1. **Targeted Web Jest Suites:**
   - Command: `pnpm nx test web --testFile="chat-workspace-failure-visibility|generation-lifecycle|conversation-retrieval|scheduling-confirmation-lifecycle" --no-coverage`
   - Result: `TEST_EXIT=0` — **5 passed, 5 total** suites; **53 passed, 53 total** tests (`0` failed, `0` skipped):
     - `scheduling-confirmation-lifecycle.component.spec.tsx` — PASS
     - `generation-lifecycle-and-cancellation.spec.tsx` — PASS
     - `generation-lifecycle.spec.tsx` — PASS
     - `conversation-retrieval.spec.tsx` — PASS
     - `chat-workspace-failure-visibility.spec.tsx` — PASS
2. **Workspace TypeScript Check:**
   - Command: `pnpm tsc --noEmit -p tsconfig.base.json`
   - Result: `TSC_EXIT=0`
3. **Web ESLint:**
   - Command: `pnpm nx lint web`
   - Result: `LINT_WEB_EXIT=0` (`All files pass linting`)
4. **Web Production Build:**
   - Command: `pnpm nx build web`
   - Result: `BUILD_WEB_EXIT=0` (`vite build` succeeded)

---

## 6. Constraints & Scope Compliance

- Backend code, `use-generation-lifecycle.ts` polling, `.env` (`AI_LANGGRAPH_ENABLED=false`), `ai.config.ts`, and database records were not modified.
- `R5.4.2` independent verification was not started.
