# DEMO-04.2.1-R2.0 — Backend Terminal Status Projection & Frontend Polling Audit

**Document ID:** `DEMO-04-2-1-R2-0-terminal-status-visibility-audit`  
**Date:** 2026-12-22  
**Audit Type:** Read-Only Investigation (Zero code, test, config, or DB modifications; awaiting review before R2.1)  
**Global Feature Flag (`AI_LANGGRAPH_ENABLED`):** **`false`** in `.env` and `ai.config.ts`

---

## 1. Backend Turn-Status Lifecycle

Verified in `CreateConversationWithInitialTurnUseCase`, `ReserveConversationTurnUseCase`, `AiTurnGenerationWorker`, and [execute-conversation-turn.use-case.ts](file:///c:/Projects/kinergy-platform/packages/core/src/ai/application/use-cases/execute-conversation-turn.use-case.ts):

1. **Reservation (`POST /api/v1/ai/conversations` or `POST .../turns`):** Creates `AiConversationTurn` (`status = PENDING`, `activeAttemptNumber = 1`, `activeAttemptId = assistantMessageId`), `USER` message (`status = SUCCESS`), and `ASSISTANT` placeholder (`status = PENDING`, `isCanonical = false`).
2. **Execution (`ExecuteConversationTurnUseCase.execute()`):** Transitions turn & assistant attempt to `STREAMING`, loads canonical history, and invokes `RAGTurnPipelineAdapter.executeTurn()`.
3. **Atomic Terminal Finalization (`lines 350-480`, inside `txRunner`):**
   - `SUCCESS` / `ABSTAINED`: Updates `ASSISTANT` message (`status = SUCCESS`, `isCanonical = true`, `content`, `sources`, `metadata`) and `Turn` (`status = COMPLETED`, `completedAt`).
   - `CANCELLED`: Updates `ASSISTANT` message (`status = CANCELLED`, `isCanonical = false`) and `Turn` (`status = CANCELLED`, `completedAt`).
   - `FAILED` (any non-success/non-cancelled outcome, e.g., `ROUTING_CLASSIFICATION_FAILED`): Updates `ASSISTANT` message (`status = FAILED`, `isCanonical = false`, `errorCode`, `errorMessage`) and `Turn` (`status = FAILED`, `completedAt`) **atomically in the same transaction**.

---

## 2. Backend Projection & Endpoint Contract

1. **`GET /api/v1/ai/conversations/:id/messages` ([ai-conversation.controller.ts:599-620](file:///c:/Projects/kinergy-platform/apps/api/src/ai/conversation/ai-conversation.controller.ts#L599-L620) → `GetMessageHistoryUseCase` → [prisma-ai-conversation-message.repository.ts:265-330](file:///c:/Projects/kinergy-platform/packages/core/src/ai/infrastructure/persistence/prisma/repositories/prisma-ai-conversation-message.repository.ts#L265-L330)):**
   - Queries `listCanonicalHistory()` with `where: { OR: [{ role: 'USER' }, { isCanonical: true }] }`.
   - **By design, `FAILED` non-canonical assistant attempts (`isCanonical = false`) are excluded from `/messages`.**
2. **`GET /api/v1/ai/conversations/:id` ([ai-conversation.controller.ts:563-595](file:///c:/Projects/kinergy-platform/apps/api/src/ai/conversation/ai-conversation.controller.ts#L563-L595) → [get-conversation.use-case.ts:43-120](file:///c:/Projects/kinergy-platform/packages/core/src/ai/application/use-cases/get-conversation.use-case.ts#L43-L120)):**
   - Enforces `TrustedAi` (`tenantId` + `userId`) ownership and queries PostgreSQL directly (no cache).
   - Returns `ConversationDetailResponseDto` containing `turns: TurnSummaryDto[]` with `id` (`turnId`), `turnIndex`, `status` (`PENDING | STREAMING | COMPLETED | FAILED | CANCELLED | INTERRUPTED`), `clientTurnId`, `activeAttemptId`, `activeAttemptNumber`, `createdAt`, `completedAt`, and `activeTurnId`.
   - **Conclusion:** `GET /api/v1/ai/conversations/:id` **already provides the authoritative, tenant-scoped terminal turn status** for the exact `turnId` submitted, without exposing internal stack traces or provider exceptions.

---

## 3. Frontend Polling Lifecycle

Verified in [use-generation-lifecycle.ts:249-410, 665-820](file:///c:/Projects/kinergy-platform/apps/web/src/modules/intelligence/assistant/hooks/use-generation-lifecycle.ts#L249-L410) and [conversation.api.ts:231-250](file:///c:/Projects/kinergy-platform/apps/web/src/modules/intelligence/assistant/api/conversation.api.ts#L231-L250):

- `submitMessage()` receives `conversationId`, `turnId`, and `assistantAttemptId` from `POST /conversations` or `POST .../turns`.
- `pollBackendTurnCompletion()` polls `conversationApi.getMessageHistory(targetConvId)` every `350 ms` up to `timeoutMs = 35_000`.
- It **never** calls `conversationApi.getConversation(targetConvId)` during polling.
- When `pollBackendTurnCompletion()` times out at `35_000 ms`, it throws `TimeoutError`, which `submitMessage()`'s `catch` block (`lines 796-803`) classifies as `isUnknownOutcome = true` (`"Estado de generación indeterminado. Verificando con el servidor..."`).
- HTTP `304 Not Modified`: Browser `fetch` serves the cached `200` JSON body (`[userMessage]`) transparently, so `targetMsg` remains `undefined` on every poll.

---

## 4. Root Cause Confirmation

`pollBackendTurnCompletion()` relies exclusively on `GET /messages` to detect `targetMsg.status === 'FAILED'`, even though `GET /messages` (`listCanonicalHistory`) intentionally excludes `isCanonical = false, status = 'FAILED'` assistant attempts. Consequently, a backend `FAILED` turn is invisible to the polling loop until the `35s` client timeout expires.

---

## 5. Explanation of the `STREAMING`-vs-`FAILED` Discrepancy

- In DEMO-04.2.1 Scenario 1, `POST /conversations` occurred at `13:21:21.194Z`. `GET /conversations/:id` was fetched **once** immediately at `~13:21:21.2Z` (when `AiTurnGenerationWorker` had just transitioned the turn to `STREAMING`).
- The backend turn did not finalize to `FAILED` until `13:21:50.103Z` (`28.909 s` later).
- Because the frontend never polled `GET /conversations/:id` again after `13:21:21.2Z`, it never observed the authoritative `FAILED` transition. `GET /conversations/:id` was **not** stale—it simply wasn't polled.

---

## 6. Proposed Terminal-State Contract

| Status (`BackendTurnStatus` / UI)                         | Required Frontend Behavior                                                                                                                                                                                                    |
| --------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PENDING`                                                 | Continue bounded polling (`GET /conversations/:id` by `turn.id === turnId`).                                                                                                                                                  |
| `STREAMING`                                               | Dispatch `STREAM_START` (idempotent) and continue bounded polling.                                                                                                                                                            |
| `COMPLETED`                                               | Fetch `GET /messages` to hydrate canonical assistant message + citations, invalidate conversation/list caches, dispatch `COMPLETE`, stop polling.                                                                             |
| `FAILED`                                                  | Stop polling immediately, invalidate conversation caches, surface a safe recoverable error (`"No se pudo completar la respuesta. Por favor intenta nuevamente."`) without exposing internal stack traces/provider exceptions. |
| `CANCELLED`                                               | Stop polling, invalidate caches, throw `AbortError` (transitions to `cancelled`).                                                                                                                                             |
| `INTERRUPTED`                                             | Stop polling, invalidate caches, dispatch `INTERRUPT`.                                                                                                                                                                        |
| `OUTCOME_UNKNOWN` (scheduling / client timeout / offline) | Preserve existing `isUnknownOutcome` & `SchedulingOutcomeCard` reconciliation UI; **never** offer a blind retry for uncertain mutations.                                                                                      |
| Unknown / unrecognized status                             | Continue bounded polling until deadline; if deadline expires, transition safely to `isUnknownOutcome` without assuming success or failure.                                                                                    |

---

## 7. Recommended Polling Behavior

In `pollBackendTurnCompletion` (`use-generation-lifecycle.ts`):

1. Poll `conversationApi.getConversation(targetConvId, { signal })` at `~750 ms` intervals (reducing request rate from ~100/35s to ~46/35s to avoid hitting `THROTTLE_LIMIT=120/60s`).
2. Locate the **exact** submitted turn: `const targetTurn = conv.turns?.find((t) => t.id === turnId)`. Never infer status from older turns or conversation-level `activeTurnId`.
3. Only call `conversationApi.getMessageHistory(targetConvId)` when `targetTurn.status === 'COMPLETED'` (or if `turns` is absent from a legacy/mock response, retain safe fallback check on `getMessageHistory`).
4. Transient network errors during polling: catch only transient `statusCode === 0` / `502` / `503` within the bounded deadline, or let terminal `4xx` / `TimeoutError` exit cleanly without creating duplicate messages.

---

## 8. Required Backend Changes

**None.** `GET /api/v1/ai/conversations/:id` (`GetConversationUseCase` with `includeTurns: true`) already returns the authoritative, tenant- and user-scoped `turns[]` array with `id`, `status`, and `completedAt`.

---

## 9. Required Frontend Changes (R2.1 Scope)

1. `apps/web/src/modules/intelligence/assistant/hooks/use-generation-lifecycle.ts`: Update `pollBackendTurnCompletion()` to poll `conversationApi.getConversation()` by `turnId`, handle all terminal `BackendTurnStatus` values (`COMPLETED`, `FAILED`, `CANCELLED`, `INTERRUPTED`), and hydrate `getMessageHistory()` on `COMPLETED`.
2. `apps/web/src/modules/intelligence/assistant/__tests__/generation-lifecycle.spec.tsx` (or `generation-lifecycle-and-cancellation.spec.tsx`): Add the Section 10 regression tests.

---

## 10. Regression Test Matrix (Frontend `generation-lifecycle.spec.tsx`)

Mock `conversationApi.getConversation` and `conversationApi.getMessageHistory` cleanly:

1. Target turn remains `PENDING` across polls, then becomes `COMPLETED` → fetches `getMessageHistory` and completes.
2. Target turn transitions `STREAMING` → `COMPLETED` → dispatches `STREAM_START` then `COMPLETE`.
3. Target turn becomes `FAILED` with **no** canonical assistant message in `getMessageHistory` → stops polling immediately and surfaces recoverable error (not `TimeoutError`).
4. An unrelated older turn (`turn-0`) is `FAILED` while target `turn-1` is `PENDING` → continues polling `turn-1`.
5. HTTP `304` cached response (`getConversation` returns unchanged `STREAMING` / `getMessageHistory` returns `[userMsg]`) → continues until `COMPLETED` or deadline.
6. `getConversation` temporarily returns `STREAMING` before `FAILED` → detects `FAILED` as soon as backend transitions.
7. Transient network failure during polling → bounded handling without duplicate messages.
8. Polling reaches `timeoutMs` deadline → throws `TimeoutError` (`isUnknownOutcome = true`).
9. `OUTCOME_UNKNOWN` preserved on client timeout/network interruption (no blind auto-retry).
10. New turn (`turn-2`) starts while older turn (`turn-1`) is `FAILED` or `COMPLETED` → tracks `turn-2` independently.

---

## 11. Exact Files Expected to Change in R2.1

1. `apps/web/src/modules/intelligence/assistant/hooks/use-generation-lifecycle.ts`
2. `apps/web/src/modules/intelligence/assistant/__tests__/generation-lifecycle.spec.tsx`

---

## 12. Risks & Acceptance Criteria

- **Risks:** Legacy unit-test mocks that only mock `conversationApi.getMessageHistory` without `conversationApi.getConversation` (mitigate by checking `typeof conversationApi.getConversation === 'function'` or updating test mocks in `generation-lifecycle*.spec.tsx`).
- **Acceptance Criteria:** `FAILED` turns stop polling immediately and show a recoverable error without changing canonical message history, RAG routing, or LangGraph scheduling logic.
