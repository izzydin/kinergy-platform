# KYNERGY — Implementation Status Matrix & Technical Debt

## 1. Implementation Status Matrix

Status definitions:

- **VERIFIED**: Implementation and configuration confirmed in source, build/CI, and tests.
- **IMPLEMENTED**: Source implementation exists, but operational verification or runtime wiring is incomplete.
- **PARTIAL**: Some functionality exists, but key pieces are stubbed, in-memory, or incomplete.
- **DESIGNED**: Documented or architecturally specified, but not implemented in code.
- **PLANNED**: Explicitly deferred future work.
- **NOT ADOPTED**: Evaluated/considered and explicitly rejected.

| Capability / Component                              | Status                 | Evidence & Notes                                                                                                                                           |
| :-------------------------------------------------- | :--------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Nx + pnpm Monorepo & CI Gates**                   | **VERIFIED**           | `nx.json`, `pnpm-workspace.yaml`, `.github/workflows/ci.yml`, `pnpm validate`                                                                              |
| **AuthN (JWT + Refresh Rotation + Argon2id)**       | **VERIFIED**           | `AccessTokenService`, `RefreshTokenUseCase` (replay detection), `Argon2PasswordHasher`, E2E specs                                                          |
| **RBAC & Permission Guards**                        | **VERIFIED**           | `AuthenticationGuard`, `AuthorizationGuard`, `DefaultAuthorizationEvaluator`, `RequirePermission` (web)                                                    |
| **Rate Limiting & Security Headers**                | **VERIFIED**           | `CustomThrottlerGuard` (`APP_GUARD`), `helmet`, `SecurityHeadersMiddleware`, `nginx.conf`                                                                  |
| **Client, Sales, Gym, Kinesiology, Resources CRUD** | **VERIFIED**           | Pure domain/application in `packages/core` & `modules/client`, Prisma repos, integration/E2E specs                                                         |
| **PostgreSQL + pgvector + FTS Schema**              | **VERIFIED**           | 23 migrations in `prisma/migrations/`, HNSW `vector(1024)` index, `tsvector` GIN index                                                                     |
| **Document Upload, Validation & Parsing**           | **VERIFIED**           | `SecureDocumentUploadService`, `DocumentContentValidatorService`, `unpdf`/`mammoth`/`marked`                                                               |
| **Structure-Aware Chunking & Indexing**             | **VERIFIED**           | `StructureAwareChunkerService`, `EmbeddingGenerationPipelineService`, `VectorIndexingOrchestratorService`                                                  |
| **Hybrid Retrieval (pgvector + tsvector + RRF)**    | **VERIFIED**           | `SecureSemanticSearchService`, `PrismaSemanticRetrievalRepository`, `PrismaLexicalRetrievalRepository`                                                     |
| **DB-Backed AI Conversation & Feedback**            | **VERIFIED**           | `AiConversationModule`, 6 Prisma repos, `AiTurnDispatcherService`, `AiTurnGenerationWorker`                                                                |
| **AI Prompt Isolation & Read-Only Guard**           | **VERIFIED**           | `rag-prompt.template.ts`, `SuspiciousContentDetector`, `CitationValidatorService`, `ToolExecutionPolicyGuard`                                              |
| **Local Ollama LLM & Embedding Inference**          | **IMPLEMENTED**        | `OllamaLLMAdapter` & `OllamaEmbeddingAdapter` exist and have `ollama-live.integration.spec.ts`, but default env is `AI_ENABLED=false` / `mock`             |
| **S3 Object Storage Adapter**                       | **IMPLEMENTED**        | `S3StorageAdapter` (`@aws-sdk/client-s3`) implemented & unit-tested; demo/dev default to `LocalStorageAdapter`                                             |
| **ClamAV Malware Scanning**                         | **IMPLEMENTED**        | `StreamMalwareScannerAdapter` supports ClamAV `zINSTREAM`, but no ClamAV service is in `docker-compose*.yml`                                               |
| **External Cross-Encoder Reranker (TEI/HTTP)**      | **PARTIAL**            | `LocalCrossEncoderRerankingAdapter` supports HTTP/TEI, but defaults to `'mock'` (`scoreWithSimulatedCrossAttention`) and has no Compose service            |
| **Therapist Schedule Persistence**                  | **PARTIAL**            | `SchedulingModule` binds `THERAPIST_SCHEDULE_REPOSITORY_TOKEN` to `DefaultTherapistScheduleRepository` (in-memory `Map`, 24/7 UTC); no DB table            |
| **Domain Event Dispatching**                        | **PARTIAL**            | Implemented in `Client` (`ClientTimelineProjectionHandler`) and `Sales`; `DefaultGymEventPublisherPort` & `DefaultResourcesEventPublisher` are no-op stubs |
| **Unit of Work**                                    | **PARTIAL**            | Two separate mechanisms (`PrismaUnitOfWork` vs `PrismaSalesUnitOfWork`); not used uniformly across all modules                                             |
| **CQRS Read/Write Separation**                      | **PARTIAL**            | Structural command/query handlers exist everywhere, but only `modules/client` (`ClientTimelineEntry`) has a dedicated read projection                      |
| **Legacy In-Memory RAG Conversation Store**         | **PARTIAL**            | `InMemoryConversationRepositoryAdapter` (24h TTL `Map`) remains wired in `AiModule` for `POST /api/v1/ai/knowledge/query`                                  |
| **Cloud Infrastructure / K8s / Terraform**          | **DESIGNED / PLANNED** | Staging/prod Compose files exist for verification; no cloud IaC or orchestration manifests exist                                                           |
| **PostgreSQL Row-Level Security (RLS)**             | **NOT ADOPTED**        | Explicitly rejected in `AI-10.2-POSTGRES-RLS-DECISION.md` due to Prisma pooling & pgvector HNSW plan impact                                                |
| **Playwright E2E / MSW in Jest**                    | **NOT ADOPTED**        | Backend uses Supertest; Jest frontend tests spy on `global.fetch` due to MSW v2 ESM/CJS conflict with `ts-jest`                                            |

---

## 2. Technical Debt and Architectural Risks

### Critical / High Severity

1. **[High] In-Memory `DefaultTherapistScheduleRepository` in Production Wiring**: `apps/api/src/scheduling/scheduling.module.ts` binds `THERAPIST_SCHEDULE_REPOSITORY_TOKEN` to an in-memory `Map` returning 24/7 UTC availability. There is no `therapist_schedules` table in `prisma/schema.prisma`, so custom therapist schedules are not persisted across restarts.
2. **[High] Missing Optimistic Concurrency Checks in Gym & Kinesiology Repositories**: `PrismaMembershipRepository.save()` and `PrismaTreatmentSessionRepository.save()` perform `upsert` without checking `priorVersion` (unlike `PrismaClientRepository`, `PrismaAppointmentRepository`, and `PrismaInventoryItemRepository`), risking silent lost updates under concurrent writes.
3. **[High] Incomplete `tenantId` Column Coverage Across Core Tables**: `Client`, `Appointment`, `Room`, `TreatmentSession`, `MembershipPlan`, `Membership`, and `AttendanceRecord` lack `tenant_id` columns in `prisma/schema.prisma`, limiting multi-tenant database isolation for non-AI, non-Sales domains.
4. **[High] Mocked Default Cross-Encoder Reranker**: `LocalCrossEncoderRerankingAdapter` defaults to `'mock'` (`scoreWithSimulatedCrossAttention`), which is a lexical/overlap heuristic rather than neural cross-encoder reranking.

### Medium Severity

5. **[Medium] Duplicate `GlobalSanitizationValidationPipe` Registration**: Registered both in `apps/api/src/main.ts` (`app.useGlobalPipes`) and `apps/api/src/app.module.ts` (`APP_PIPE`), causing sanitization and validation to execute twice per request.
6. **[Medium] Dead Production Dependency (`@nestjs/jwt`)**: Declared in `package.json` (`^11.0.2` / `11.0.2`) with zero code/config usage (`jsonwebtoken` is used directly).
7. **[Medium] Auth & Handler Pattern Inconsistencies**: `ClientController` manually invokes `authenticateAndAuthorize()` instead of `@UseGuards(AuthenticationGuard, AuthorizationGuard)`; `SalesController` retains fallback `new CreateSaleHandler(...)` instantiation; `DefaultAuthorizationEvaluator` hardcodes cross-domain permission aliases (OCP violation).
8. **[Medium] Dual Conversation Persistence & Stubbed AI Provider**: `InMemoryConversationRepositoryAdapter` remains wired in `AiModule` alongside `AiConversationModule`'s Prisma repositories; `PendingDocumentIndexingAdapter` is still registered as a provider in `AiModule`.
9. **[Medium] Duplicated `InputSanitizer` & Domain Shared Kernels**: `InputSanitizer` is duplicated identically in `packages/validation/src/sanitizer/input-sanitizer.ts` and `apps/api/src/common/sanitizer/input-sanitizer.ts`; each bounded context in `packages/core` duplicates `AggregateRoot`/`ValueObject` base classes.
10. **[Medium] Circular Dependency (`SalesModule` <-> `KinesiologyModule`)**: Resolved via `forwardRef()`, indicating coupling between billing and clinical session checkout.
11. **[Medium] Two Separate Unit of Work Implementations**: `PrismaUnitOfWork` (`platform/persistence`) and `PrismaSalesUnitOfWork` (`packages/core/src/sales`) both use `AsyncLocalStorage` independently.

### Low / Informational Severity

12. **[Low] Unused DevDependencies & Unwired `lint-staged`**: `@nx/devkit`, `@nx/nest`, `@nx/workspace`, `@typescript-eslint/eslint-plugin`, and `@typescript-eslint/parser` have zero direct imports; `lint-staged.config.js` is never called by `.husky/pre-commit` (which runs `pnpm validate`).
13. **[Low] `@types/express` Version Skew**: `@types/express@5.0.6` is installed while transitive `express` under `@nestjs/platform-express` is `4.22.1`.
14. **[Low] No-Op Event Publishers**: `DefaultGymEventPublisherPort` and `DefaultResourcesEventPublisher` are empty stubs.
15. **[Informational] Seed Password Hash Algorithm Mismatch**: `prisma/seeds/identity.seed.ts` hashes demo passwords with PBKDF2-SHA512 while runtime auth uses Argon2id (handled transparently by `Argon2PasswordHasher` legacy fallback).
16. **[Informational] Missing Global Jest Coverage Threshold**: `jest.preset.js` configures `coverageDirectory` without `coverageThreshold`.
