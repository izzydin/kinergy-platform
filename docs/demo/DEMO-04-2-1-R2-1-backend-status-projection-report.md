# DEMO-04.2.1-R2.1 — Backend Terminal Turn Status Projection Report

**Document ID:** `DEMO-04-2-1-R2-1-backend-status-projection-report`  
**Date:** 2026-12-22  
**Global Feature Flag (`AI_LANGGRAPH_ENABLED`):** **`false`** (Unchanged)  
**Baseline:** [DEMO-04-2-1-R2-0-terminal-status-visibility-audit.md](file:///c:/Projects/kinergy-platform/docs/demo/DEMO-04-2-1-R2-0-terminal-status-visibility-audit.md)

---

## 1. Backend Change Assessment

Per the approved R2.0 audit, **no backend production code change was required**:

- `GET /api/v1/ai/conversations/:id` (`AiConversationController.getConversation` → `GetConversationUseCase` with `includeTurns: true` → `AiConversationResponseMapper.toConversationDetailResponse`) **already** returns the authoritative, tenant- and user-scoped `turns: TurnSummaryResponseDto[]` directly from PostgreSQL without exposing internal stack traces or provider exceptions.
- Canonical message history (`GetMessageHistoryUseCase` / `GET /api/v1/ai/conversations/:id/messages`) remains unchanged and continues to exclude non-canonical `FAILED` assistant attempts.

---

## 2. Files Changed

- [conversation-and-message-workflows.use-cases.spec.ts](file:///c:/Projects/kinergy-platform/packages/core/src/ai/application/__tests__/conversation-and-message-workflows.use-cases.spec.ts#L185-L265) — Added regression tests (`DEMO-04.2.1-R2.1`) verifying `PENDING`, `STREAMING`, `COMPLETED`, and `FAILED` turn projection, `activeTurnId = null` on terminal `FAILED`, strict `TurnSummaryDto` field surface (no internal error leakage), and cross-tenant / unauthorized `userId` rejection.

---

## 3. API Contract (Before & After — Unchanged)

`GET /api/v1/ai/conversations/:id` returns `ConversationDetailResponseDto`:

- `id`, `title`, `turnCounter`, `messageCounter`, `lastActivityAt`, `createdAt`, `updatedAt`, `isArchived`, `activeTurnId`
- `turns[]`: `{ id, turnIndex, status, clientTurnId, activeAttemptId, activeAttemptNumber, createdAt, completedAt }`

---

## 4. Status Freshness & Authorization Verification

- **Status Freshness:** `GetConversationUseCase.execute()` queries PostgreSQL directly on every call (`findByIdWithDetails`); `ExecuteConversationTurnUseCase` updates `Turn.status` and `AiConversationMessage.status` atomically in a single transaction.
- **Authorization & Tenant Isolation:** `AiConversationController.getConversation()` uses `@TrustedAi()` (`tenantId`, `actorId`) and `GetConversationUseCase` rejects missing/mismatched `tenantId` or `userId` with `ConversationNotFoundError`.

---

## 5. Validation Commands & Observed Results

- `pnpm nx test core --testFile="conversation-and-message-workflows.use-cases"`: **`1/1` suite passed (`24/24` tests, `0` failed, `0` skipped)** in `1.929 s`.
- `pnpm nx test api --testFile="ai-conversation.controller|ai-conversation-security"`: **`2/2` suites passed (`45/45` tests, `0` failed, `0` skipped)**.
- `pnpm nx lint core`: **`0` errors** (`4` pre-existing warnings in unrelated domain specs).
- `pnpm tsc --noEmit -p tsconfig.base.json`: **Passed (`0` errors)**.

---

## 6. Remaining Limitations

- Frontend polling in `use-generation-lifecycle.ts` still polls `GET /messages` until **R2.2** is implemented.
