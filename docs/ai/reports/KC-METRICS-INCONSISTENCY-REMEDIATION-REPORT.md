# Knowledge Center — Document Indexing Metrics Inconsistency Remediation Report

## 1. Executive Summary

The Knowledge Center dashboard previously reported an inconsistency relative to the Document Library:

| Metric              | Previous Dashboard | Document Library |
| ------------------- | -----------------: | ---------------: |
| Total Documents     |                  6 |                6 |
| Indexed (RAG Ready) |                  5 |   6 (`Indexado`) |
| Processing / Queued |                  0 |                0 |
| Indexing Errors     |                  0 |                0 |

Database inspection against PostgreSQL (`tenant-kinergy-main`) confirmed that all 6 active documents had `deletedAt: null`, `visibilityScope: ALL_STAFF`, an active `currentVersionId`, matching chunk and embedding counts (`7/7`, `7/7`, `6/6`, `4/4`, `6/6`, `9/9`), and a single `IngestionJob` with `status: READY`.

The root cause was a **frontend sampling defect coupled with a missing backend repository metrics aggregation endpoint**:
`KnowledgeOverviewView` fetched `useKnowledgeDocuments({ limit: 5, orderBy: 'createdAt', orderDirection: 'desc' })` for the Recent Documents widget and passed `paginatedData.total` (`6`) alongside `paginatedData.items` (only `5` items) into `KnowledgeMetricCards`, which counted `READY`, `PROCESSING`, and `FAILED` statuses over those 5 sampled items instead of the full repository scope.

## 2. Root Cause Analysis

1. **No repository-wide metrics endpoint:** `AiDocumentController` (`apps/api/src/ai/controllers/ai-document.controller.ts`) exposed `GET /api/v1/ai/knowledge/documents` (paginated list) and `GET /api/v1/ai/knowledge/documents/capabilities`, but had no aggregation endpoint returning counts across the caller's full visibility scope.
2. **Frontend sampling over paginated slice:** `KnowledgeOverviewView` (`apps/web/src/modules/intelligence/knowledge/components/knowledge-overview-view.tsx`) passed `limit: 5` items to `KnowledgeMetricCards` (`apps/web/src/modules/intelligence/knowledge/components/knowledge-metric-cards.tsx`), which filtered `sampleDocuments` (length 5) while rendering `totalDocuments` (`6`).

## 3. Architectural Resolution

### 3.1 Database-Level Canonical Aggregation (`packages/core`)

- Added `KnowledgeDocumentMetrics` and optional `getMetrics(...)` contract to `IKnowledgeDocumentRepositoryPort` (`packages/core/src/ai/ports/outbound/knowledge-document-repository.port.ts`).
- Implemented `PrismaKnowledgeDocumentRepository.getMetrics` (`packages/core/src/ai/infrastructure/persistence/prisma/repositories/prisma-knowledge-document.repository.ts`) using a single PostgreSQL `LEFT JOIN LATERAL` aggregation query:
  - Enforces `tenant_id`, `deleted_at IS NULL` (unless `includeDeleted` is true), and caller `visibility_scope` permissions (`ALL_STAFF`, `CLINICAL_STAFF`, `MANAGEMENT`).
  - Evaluates only each document's active `current_version_id` and selects its single latest `IngestionJob` (`ORDER BY created_at DESC LIMIT 1`), preventing historical failed retries or superseded versions from skewing counts.
  - Executes at the database level without loading document entities into memory.

### 3.2 REST Endpoint & DTO Contract (`apps/api`)

- Added `KnowledgeDocumentMetricsResponseDto` in `apps/api/src/ai/controllers/dtos/ai-document.dto.ts`.
- Added `GET /api/v1/ai/knowledge/documents/metrics` (`getMetrics`) in `apps/api/src/ai/controllers/ai-document.controller.ts` (placed before `@Get(':id')` to avoid route shadowing), resolving `allowedScopes` via `RetrievalSecurityPolicyService` identically to `listDocuments`.

### 3.3 Frontend Integration & Cache Synchronization (`apps/web`)

- Added `KnowledgeDocumentMetrics` type (`apps/web/src/modules/intelligence/knowledge/types/knowledge-contract.types.ts`), Zod schema `KnowledgeDocumentMetricsSchema` (`apps/web/src/modules/intelligence/knowledge/schemas/knowledge-contract.schemas.ts`), `knowledgeApi.getMetrics` (`apps/web/src/modules/intelligence/knowledge/api/knowledge.api.ts`), query key `knowledgeQueryKeys.metrics` (`apps/web/src/modules/intelligence/knowledge/api/knowledge-query-keys.ts`), and `useKnowledgeMetrics` hook (`apps/web/src/modules/intelligence/knowledge/hooks/use-knowledge-queries.ts`) with adaptive polling while `processingCount > 0`.
- Updated `KnowledgeOverviewView` and `KnowledgeMetricCards` to consume authoritative backend metrics directly and remove the `sampleDocuments` sampling logic. Existing mutations already invalidate `knowledgeQueryKeys.all`, keeping dashboard metrics synchronized after upload, delete, restore, retry, cancel, and reprocess operations.

## 4. Verification & Regression Protection

- **Prisma DB Integration Test:** `packages/core/src/ai/infrastructure/persistence/prisma/__tests__/prisma-knowledge-document-metrics.integration.spec.ts` verifies 6 `READY` documents, soft-delete exclusion, tenant isolation, RBAC visibility scope filtering, and retry/multi-version deduplication against PostgreSQL.
- **Controller Unit Tests:** `apps/api/src/ai/controllers/__tests__/ai-document.controller.spec.ts` verifies `GET /metrics` tenant/RBAC delegation and fallback aggregation.
- **Frontend Tests:** `apps/web/src/modules/intelligence/knowledge/__tests__/knowledge-overview.spec.tsx` verifies the 6-document scenario (`Total: 6`, `Indexados: 6`) even when the recent-documents list is paginated to 5 items, plus error state rendering.
