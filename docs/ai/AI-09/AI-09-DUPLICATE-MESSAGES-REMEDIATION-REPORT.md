# AI-09 Engineering Report — Duplicate Messages and Assistant Responses in Kynergy Intelligence

**Date:** 2026-12-05  
**Scope:** Kynergy Intelligence (`apps/web`, `apps/api`)  
**Status:** Resolved & Verified

---

## A. Executive Summary

Submitting a single question in Kynergy Intelligence produced two identical user messages and two assistant responses (one labeled `assistant` and one labeled `qwen3:4b`, with different generation latencies).

The root cause was **dual execution + client/server ID divergence** caused by a contract drift between AI-09.3-FE.08 and AI-09.3-BE.06:

1. **Duplicate Execution:** `CreateConversationWithInitialTurnUseCase`, `ReserveConversationTurnUseCase`, and `RegenerateConversationTurnUseCase` already dispatch backend RAG + `qwen3:4b` generation via `AiTurnDispatcherService` (`ExecuteConversationTurnUseCase`) and persist the canonical `USER` and `ASSISTANT` messages in PostgreSQL. However, `useGenerationLifecycle` (`submitMessage` and `regenerateMessage`) also called `assistantApi.queryKnowledge` (`POST /api/v1/ai/knowledge/query`), triggering a second independent RAG + `qwen3:4b` execution.
2. **Duplicate Rendering & Identifier Divergence:** `useGenerationLifecycle` wrote client-UUID copies of the user and assistant messages (`metadata.model = 'qwen3:4b'`) to `localStorage` (`assistantStorageService`), while `AiConversationResponseMapper.toMessageHistoryResponse` omitted `metadata` and `toDomainChatMessage` hardcoded `model: 'assistant'` for persisted assistant messages. Because client UUIDs did not match server-generated IDs, `ChatWorkspace` rendered both pairs.

**Fix:** Removed the duplicate `assistantApi.queryKnowledge` execution and `localStorage` writes for backend-managed turns, added canonical turn-completion polling against `GET /api/v1/ai/conversations/:id/messages`, exposed persisted `metadata` on `MessageResponseDto` so the single canonical assistant message displays `qwen3:4b` and its true `latencyMs`, and added `(turnId, role)` deduplication in `ChatWorkspace`.

---

## B. Root Cause Analysis

### 1. Exact Source Files & Methods

| Layer                | File                                                                                                      | Symbol / Method                                  | Role in Issue                                                                                                                                                                     |
| -------------------- | --------------------------------------------------------------------------------------------------------- | ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Frontend Hook        | `apps/web/src/modules/intelligence/assistant/hooks/use-generation-lifecycle.ts`                           | `submitMessage`, `regenerateMessage`             | Called `conversationApi.createConversation`/`reserveTurn`/`regenerateMessage` **and** `assistantApi.queryKnowledge`, and wrote client-UUID messages to `assistantStorageService`. |
| Frontend Workspace   | `apps/web/src/modules/intelligence/assistant/components/chat-workspace.tsx`                               | `activeConversation` (`useMemo`)                 | Merged `persistedMessages` with `localConversation.messages` solely by `!persistedIds.has(m.id)`, letting client-UUID duplicates appear alongside server messages.                |
| Frontend Adapter     | `apps/web/src/modules/intelligence/assistant/adapters/conversation-status.adapter.ts`                     | `toDomainChatMessage`                            | Hardcoded `model: 'assistant'` because `MessageResponseDto` did not forward persisted `metadata`.                                                                                 |
| Backend Mapper / DTO | `apps/api/src/ai/conversation/mappers/ai-conversation-response.mapper.ts`, `dtos/ai-conversation.dtos.ts` | `toMessageHistoryResponse`, `MessageResponseDto` | `GetMessageHistoryUseCase` returned `metadata`, but `AiConversationResponseMapper` omitted it from `MessageResponseDto`.                                                          |

### 2. Execution Flow Before Fix

1. User submits prompt in `ChatComposer`.
2. `useGenerationLifecycle.submitMessage` calls `POST /api/v1/ai/conversations` (or `POST /api/v1/ai/conversations/:id/turns`).
3. Backend persists 1 `AiConversationTurn`, 1 `USER` message, and 1 `PENDING` `ASSISTANT` message, and dispatches `ExecuteConversationTurnUseCase` (**Qwen3 Execution #1**, persists canonical `ASSISTANT` message with `metadata.model = 'qwen3:4b'`).
4. Immediately afterward, `useGenerationLifecycle.submitMessage` calls `POST /api/v1/ai/knowledge/query` (**Qwen3 Execution #2**), stores client-UUID `user` and `assistant` (`model: 'qwen3:4b'`) messages in `localStorage`, and invalidates TanStack Query.
5. `ChatWorkspace` receives `[serverUser, serverAssistant]` (`model: 'assistant'`) from `GET /api/v1/ai/conversations/:id/messages` and merges `[localUser, localAssistant]` (`model: 'qwen3:4b'`) from `localStorage` because client UUIDs `!==` server UUIDs.
6. UI renders 2 user messages and 2 assistant messages (`assistant` vs `qwen3:4b`) with different latencies.

---

## C. Implementation Details

1. **Backend Telemetry Exposure (No Schema Migration Required):**
   - Added optional `metadata?: Record<string, unknown> | null` to `MessageResponseDto` (`apps/api/src/ai/conversation/dtos/ai-conversation.dtos.ts`) and mapped `msgDto.metadata = m.metadata ?? null` in `AiConversationResponseMapper.toMessageHistoryResponse` (`apps/api/src/ai/conversation/mappers/ai-conversation-response.mapper.ts`).
2. **Frontend Contract & Adapter Alignment:**
   - Added `metadata` to `MessageResponse` (`apps/web/src/modules/intelligence/assistant/types/conversation-contract.types.ts`) and `messageResponseSchema` (`apps/web/src/modules/intelligence/assistant/schemas/conversation-contract.schemas.ts`).
   - Updated `toDomainChatMessage` (`apps/web/src/modules/intelligence/assistant/adapters/conversation-status.adapter.ts`) to map `metadata.model` (displaying `qwen3:4b` on the canonical assistant message), `metadata.latencyMs`, `metadata.retrievalCount`, `metadata.finishReason`, and `metadata.isGrounded`.
3. **Single-Execution Lifecycle & Server-ID Synchronization:**
   - Added `SYNC_SERVER_IDS` to `generationStateReducer` (`apps/web/src/modules/intelligence/assistant/types/generation.types.ts`).
   - Updated `useGenerationLifecycle` (`apps/web/src/modules/intelligence/assistant/hooks/use-generation-lifecycle.ts`) to synchronize server `conversationId`, `turnId`, `userMessageId`, and `assistantAttemptId`, seed the conversation detail query cache on creation, and poll `conversationApi.getMessageHistory` via `pollBackendTurnCompletion` instead of calling `assistantApi.queryKnowledge` or writing duplicate client-UUID messages to `localStorage`. Preserved the `queryKnowledge` + `assistantStorageService` path strictly for offline/headless fallback when backend turn reservation is unavailable.
4. **Defense-in-Depth Workspace Deduplication:**
   - Updated `ChatWorkspace` (`apps/web/src/modules/intelligence/assistant/components/chat-workspace.tsx`) to deduplicate fallback `localStorage` messages by `(turnId, role)` against `persistedMessages` without deduplicating distinct turns that share identical prompt text.

---

## D. Testing Evidence

- **New Frontend Regression Suite:** `apps/web/src/modules/intelligence/assistant/__tests__/duplicate-message-prevention.spec.tsx` (4/4 tests passing):
  - Verifies 1 submission produces 1 `createConversation` call, 0 `queryKnowledge` calls, 1 user message, 1 assistant message displaying `qwen3:4b`, and no duplicate `'assistant'` message or `localStorage` copy.
  - Verifies stale `localStorage` entries sharing `(turnId, role)` with persisted messages are deduplicated.
  - Verifies two legitimate consecutive user submissions with identical text on distinct turns are both preserved.
  - Verifies `toDomainChatMessage` maps canonical `qwen3:4b`, `latencyMs`, `retrievalCount`, `finishReason`, and `isGrounded`.
- **New Backend Regression Suite:** `apps/api/src/ai/conversation/__tests__/ai-conversation-response.mapper.spec.ts` (1/1 test passing):
  - Verifies `AiConversationResponseMapper.toMessageHistoryResponse` preserves `metadata` (`qwen3:4b`, `latencyMs`, `retrievalCount`, `isGrounded`).
- **Updated Outdated FE.08 Test Mocks:** Updated pre-BE.06 test mocks across `conversation-creation.spec.tsx`, `generation-lifecycle.spec.tsx`, `recovery-and-reconciliation.spec.tsx`, `generation-lifecycle-and-cancellation.spec.tsx`, `response-regeneration.spec.tsx`, `ai-09-5-e2e-acceptance.spec.tsx`, `conversation-and-streaming.integration.spec.tsx`, `conversation-continuation.spec.tsx`, `conversation-e2e-scenarios.spec.tsx`, `intelligence-generation-streaming-resilience.spec.tsx`, and `intelligence-message-submission-resilience.spec.tsx` to reflect backend-managed turn polling and offline fallback boundaries.
- **Backend Conversation Tests:** `ai-conversation-response.mapper.spec.ts`, `ai-conversation.controller.spec.ts`, `ai-conversation-api.integration.spec.ts` — **3/3 suites passed (39/39 tests)**.
- **Full Validation Gate (`pnpm validate`):** Executed `format:check`, `lint`, `typecheck`, `test`, and `build` across all 10 workspace projects (results recorded in final handoff).

---

## E. Regression Assessment

- **Conversation creation, continuation, regeneration, cancellation, and offline fallback:** Preserved; idempotent `clientTurnId` and PostgreSQL partial unique index (`ai_conversation_active_generation_idx`) remain intact.
- **RAG citations & grounding:** Citations and `isGrounded` metadata are preserved on the single canonical assistant message.
- **Tenant isolation & RBAC:** Unchanged; all conversation endpoints enforce `AuthenticationGuard`, `AuthorizationGuard`, and `(tenantId, userId)` scoping.

---

## F. Remaining Risks

- **Polling vs. SSE:** Backend turn execution is asynchronous without a dedicated turn-level SSE stream; the frontend polls `GET /api/v1/ai/conversations/:id/messages` every 350ms (up to 35s) until terminal status. Adding SSE turn streaming in a future iteration can replace polling without changing the canonical message contract.
- **Browser / Live Ollama Verification:** Automated tests mock Ollama and HTTP transport; live end-to-end verification in a running browser against local Ollama (`qwen3:4b`) is recommended when the demo stack is started.
