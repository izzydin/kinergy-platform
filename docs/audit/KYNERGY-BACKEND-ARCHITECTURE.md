# KYNERGY — Backend Architecture, Persistence & Design Patterns

## 1. NestJS Application Bootstrap (`apps/api/src/main.ts` & `app.module.ts`)

- **Entrypoint (`apps/api/src/main.ts`)**:
  - `NestFactory.create(AppModule)` with `app.enableShutdownHooks()`.
  - Reads `PORT` (`3000`) and `API_PREFIX` (`'api/v1'`) from `ConfigService`.
  - **Reverse Proxy**: `trust proxy` set on Express instance (default `1`).
  - **Middleware**: `helmet(helmetSecurityOptions)` -> `SecurityHeadersMiddleware` -> `compression()` -> `app.enableCors(corsConfig.createCorsOptions())`.
  - **Global Prefix**: `app.setGlobalPrefix(globalPrefix, { exclude: [`${globalPrefix}/(.*)`, globalPrefix] })`.
  - **Global Filter**: `GlobalExceptionFilter` (`apps/api/src/common/filters/global-exception.filter.ts`) redacts tokens/DB URLs/passwords/PANs and propagates `x-correlation-id` / `x-request-id`.
  - **Global Pipes**: `GlobalSanitizationValidationPipe` (`InputSanitizer.sanitize()` + `ValidationPipe` with `whitelist: true, forbidNonWhitelisted: true, transform: true`). **Note**: Registered twice—in `main.ts` and as `APP_PIPE` in `app.module.ts`.
  - **Global Guards**: `CustomThrottlerGuard` (`APP_GUARD` in `RateLimitingModule`). `AuthenticationGuard` and `AuthorizationGuard` are applied per-controller/per-route.
  - **Swagger**: Mounted at `/api/docs` when `app.swaggerEnabled` is true (`NODE_ENV !== 'production' && SWAGGER_ENABLED !== 'false'`).
- **Root Module (`apps/api/src/app.module.ts`)**:
  - Imports `ConfigModule.forRoot({ isGlobal: true, validate: validateEnv, load: [appConfig, databaseConfig] })`, `PlatformModule` (`@Global()`), `SchedulingModule`, `KinesiologyModule`, `GymModule`, `ResourcesModule`, `SalesModule`, and `AiModule.forRoot()`.

---

## 2. Bounded Contexts & Modules

| Bounded Context               | Domain & App Location                                 | Infrastructure / Controllers                                                                                                                                                    | Key Aggregates & Entities                                                                                                                                                         |
| :---------------------------- | :---------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Platform / Identity**       | `apps/api/src/platform/identity/`                     | `platform/persistence/prisma/`, `AuthController`, `UsersController`                                                                                                             | `User`, `RefreshToken`, `UserStatusStateMachine`                                                                                                                                  |
| **Platform / Storage**        | `apps/api/src/platform/storage/`                      | `LocalStorageAdapter`, `S3StorageAdapter`, `StorageController`                                                                                                                  | `ObjectStoragePort`, `MediaStorageService`                                                                                                                                        |
| **Client**                    | `modules/client/{domain,application}`                 | `modules/client/infrastructure/persistence/prisma/`, `ClientController`, `ClientFacade`                                                                                         | `Client`, `ClientTimelineEntry` (read-model)                                                                                                                                      |
| **Scheduling**                | `packages/core/src/scheduling/`                       | `packages/core/src/scheduling/infrastructure/persistence/prisma/`, `AppointmentsController`, `RecurringAppointmentsController`, `RoomsController`                               | `Appointment`, `RecurrenceSeries`, `Room`, `TherapistSchedule`                                                                                                                    |
| **Gym**                       | `packages/core/src/gym/`                              | `packages/core/src/gym/infrastructure/persistence/prisma/`, `MembershipPlansController`, `MembershipsController`, `AttendanceController`, `TrainerDashboardController`          | `Membership`, `MembershipPlan`, `AttendanceRecord`                                                                                                                                |
| **Kinesiology**               | `packages/core/src/kinesiology/`                      | `apps/api/src/kinesiology/infrastructure/`, `TreatmentSessionsController`                                                                                                       | `TreatmentSession`                                                                                                                                                                |
| **Resources**                 | `packages/core/src/resources/`                        | `packages/core/src/resources/infrastructure/persistence/prisma/`, `InventoryController`, `FixedAssetsController`, `ResourceValuationController`, `ResourceOverviewController`   | `FixedAsset`, `InventoryItem`, `StockMovement`, `AssetMaintenanceRecord`                                                                                                          |
| **Sales & Payments**          | `packages/core/src/sales/`                            | `packages/core/src/sales/infrastructure/persistence/prisma/`, `SalesController`, `PaymentsController`, `ReceiptsController`                                                     | `Sale`, `SaleItem`, `Payment`, `Receipt`, `ReceiptSequence`                                                                                                                       |
| **AI (Kynergy Intelligence)** | `packages/core/src/ai/` & `apps/api/src/ai/services/` | `packages/core/src/ai/infrastructure/persistence/prisma/`, `AiDocumentController`, `AiIngestionController`, `AiRAGController`, `AiHealthController`, `AiConversationController` | `KnowledgeDocument`, `DocumentVersion`, `IngestionJob`, `KnowledgeChunk`, `IndexGeneration`, `DocumentEmbedding`, `AiConversation`, `AiConversationTurn`, `AiConversationMessage` |

---

## 3. Request Lifecycle Trace (`POST /api/v1/sales`)

1. **Middleware (`apps/api/src/main.ts`)**: Express `trust proxy` -> `helmet` -> `SecurityHeadersMiddleware` -> `compression` -> `CORS`.
2. **Global Rate Limiting (`CustomThrottlerGuard`)**: `getTracker()` extracts `user:<sub>` from verified Bearer JWT or falls back to `ip:<clientIp>`.
3. **Controller Guards (`SalesController`)**:
   - `AuthenticationGuard` validates JWT via `AccessTokenService`, loads `User` via `PrismaUserRepository`, verifies `UserStatus.ACTIVE` and `tokenVersion`, and attaches `AuthenticatedUserContext`.
   - `AuthorizationGuard` checks `@Roles(...)` and `@Permissions('sales.create')` via `DefaultAuthorizationEvaluator`.
4. **Global Pipe (`GlobalSanitizationValidationPipe`)**: Sanitizes input via `InputSanitizer.sanitize()` and validates `CreateSaleRequestDto` via `class-validator`.
5. **Controller (`SalesController.createSale`)**: Extracts `tenantId` from `@CurrentUser()`, builds `CreateSaleCommand`, invokes `CreateSaleHandler.execute()`.
6. **Application Handler (`CreateSaleHandler`)**: Enforces sale authorization and tenant isolation, validates source via `CompositeSaleSourceValidatorAdapter`, creates `Sale` aggregate, and calls `PrismaSaleRepository.save()`.
7. **Persistence (`PrismaSaleRepository`)**: Resolves `PrismaSalesUnitOfWork.getCurrentTransactionClient()` or `prisma.getClient()`, maps domain aggregate via `PrismaSaleMapper`, and persists to PostgreSQL.
8. **Exception Handling**: `SalesExceptionFilter` or `GlobalExceptionFilter` catches domain/HTTP errors and returns a redacted JSON error envelope.

---

## 4. Database & Persistence Audit

- **Schema (`prisma/schema.prisma`)**: PostgreSQL (`DATABASE_URL`), **29 models**, **21 enums**. Uses `@@map("snake_case")` tables and `@map("snake_case")` columns.
- **Migrations (`prisma/migrations/`)**: **23 migrations** including:
  - `pg_trgm` GIN indexes on `clients` (`20260730000000`).
  - Monetary & discount `CHECK` constraints on `sales`, `sale_items`, `payments`, `receipts` (`20261001000000`, `20261001010000`).
  - Partial unique indexes for active clinical session billing and payment references (`20261016000000`).
  - `pgvector` extension, `document_embeddings` (`Unsupported("vector(1024)")`, `CHECK ("dimensions" = 1024)`), HNSW cosine index `idx_document_embeddings_hnsw`, and `unique_active_index_generation_per_tenant` (`20261120000000`).
  - Stored generated `tsvector` column `knowledge_chunks.tsv` with GIN index (`20261120010000`).
  - AI conversation partial unique indexes, `CHECK` constraints, and PL/pgSQL immutability/turn-lease triggers (`20261123103500`, `20261124190000`, `20261125110000`).
- **Tenant Ownership & Isolation**:
  - **No PostgreSQL RLS**: Explicitly rejected (`AI-10.2-POSTGRES-RLS-DECISION.md`) due to Prisma pooling and pgvector HNSW plan concerns. Enforced via application/SQL `tenant_id` predicates.
  - **Models without `tenantId`**: `Client`, `ClientTimelineEntry`, `RecurrenceSeries`, `RecurrenceException`, `Appointment`, `AppointmentNote`, `Room`, `MaintenanceWindow`, `TreatmentSession`, `MembershipPlan`, `Membership`, `AttendanceRecord`, `DocumentVersion`, `EmbeddingProfile`, `DocumentEmbedding`.
- **Seeding (`prisma/seed.ts`, `prisma/seeds/*.ts`)**:
  - Idempotent seeds for permissions, 4 system roles, `Owner` user, demo fixtures, and sales/receipts in `tenant-kinergy-main`, guarded by `assertSafeDemoEnvironment()`.
  - _Discrepancy_: Seed user passwords use PBKDF2-SHA512 (`$pbkdf2-sha512$...`) while runtime auth uses Argon2id (`Argon2PasswordHasher` supports both on verify).
- **In-Memory / Unfinished Persistence Findings**:
  - `THERAPIST_SCHEDULE_REPOSITORY_TOKEN` is bound to `DefaultTherapistScheduleRepository` (in-memory `Map` returning 24/7 UTC availability; no DB table).
  - `CONVERSATION_REPOSITORY_PORT` in `AiModule` is bound to `InMemoryConversationRepositoryAdapter` (24h TTL `Map`) for legacy stateless RAG, while `AiConversationModule` uses Prisma repositories.
  - `PrismaMembershipRepository.save()` and `PrismaTreatmentSessionRepository.save()` use `upsert` without optimistic concurrency `version` checks (unlike `PrismaClientRepository`, `PrismaAppointmentRepository`, and `PrismaInventoryItemRepository`).

---

## 5. Architecture & Design Patterns Evaluation

| Pattern                          | How Kynergy Applies It                                                                                                                    | Source Evidence                                                                       | Status              | Deviations / Inconsistencies                                                                                         |
| :------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------ | :------------------ | :------------------------------------------------------------------------------------------------------------------- |
| **Modular Monolith**             | Distinct NestJS feature modules in `apps/api` + `modules/client` communicating via facades/ports.                                         | `app.module.ts`, `ClientFacade`, `CompositeSaleSourceValidatorAdapter`                | **Complete**        | `PlatformModule` is `@Global()`; `SalesModule` <-> `KinesiologyModule` circularity uses `forwardRef()`.              |
| **Clean Architecture**           | Pure TS domain/application in `packages/core` and `modules/client`; Prisma/NestJS adapters isolated in `/server` and `apps/api`.          | `packages/core/src/index.ts`, `packages/core/src/server.ts`                           | **Complete**        | `ClientController` manually runs auth/RBAC; `SalesController` has fallback handler instantiation.                    |
| **Hexagonal (Ports & Adapters)** | Explicit port interfaces + DI tokens bound to swappable adapters.                                                                         | `ObjectStoragePort`, `packages/core/src/ai/ports/*`                                   | **Complete**        | Some ports bind to in-memory/no-op defaults (`DefaultTherapistScheduleRepository`, `DefaultGymEventPublisherPort`).  |
| **DDD**                          | Aggregates, Value Objects, Domain Services, Policies, Specifications, Domain Events.                                                      | `Client`, `Sale`, `Appointment`, `TreatmentSession`, `Money`, `TimeRange`             | **Complete**        | Shared kernel (`AggregateRoot`, `ValueObject`) duplicated per context.                                               |
| **CQRS**                         | Separate Command/Query objects and dedicated Handlers per action.                                                                         | `packages/core/src/*/application/`, `modules/client/application/`                     | **Partial**         | Most reads/writes share Prisma tables; only `modules/client` has a separate read projection (`ClientTimelineEntry`). |
| **SOLID**                        | SRP use-cases/handlers and DIP port interfaces throughout.                                                                                | `packages/core`, `apps/api/src/platform/identity/`                                    | **Mostly Complete** | `DefaultAuthorizationEvaluator.hasPermissionPattern` hardcodes cross-domain permission aliases (OCP).                |
| **Repository Pattern**           | Domain repository interfaces + Prisma implementations/mappers.                                                                            | `PrismaClientRepository`, `PrismaSaleRepository`, `PrismaSemanticRetrievalRepository` | **Complete**        | `InMemoryConversationRepositoryAdapter` & `DefaultTherapistScheduleRepository` coexist with Prisma repos.            |
| **Dependency Injection**         | NestJS DI with Symbol/string tokens and `useFactory` wiring.                                                                              | `*.tokens.ts`, `*.module.ts`                                                          | **Complete**        | Verbose manual `useFactory` wiring; duplicated `GlobalSanitizationValidationPipe` registration.                      |
| **Factory**                      | `JwtTokenFactory`, `Client.register()`, `AiModule.forRoot()`, `StorageModule.register()`.                                                 | `jwt-token-factory.ts`, `ai.module.ts`, `storage.module.ts`                           | **Complete**        | —                                                                                                                    |
| **Strategy**                     | `Argon2PasswordHasher` (Argon2id/PBKDF2), `StorageModule` (`local`/`s3`), `AiModule` (`mock`/`ollama`), `CompositeDocumentParserAdapter`. | `argon2-password-hasher.ts`, `composite-document-parser.adapter.ts`                   | **Complete**        | —                                                                                                                    |
| **Adapter**                      | `S3StorageAdapter`, `OllamaLLMAdapter`, `KinesiologySourceValidatorAdapter`.                                                              | `apps/api/src/ai/adapters/`, `apps/api/src/platform/storage/adapters/`                | **Complete**        | —                                                                                                                    |
| **Domain Events**                | Aggregates record events; `Client` dispatches to `ClientTimelineProjectionHandler`; `Sales` publishes audit events.                       | `DomainEventDispatcher`, `SalesAuditEventPublisher`                                   | **Partial**         | `DefaultGymEventPublisherPort` and `DefaultResourcesEventPublisher` are no-op stubs.                                 |
| **Unit of Work**                 | `PrismaUnitOfWork` (`AsyncLocalStorage`) and `PrismaSalesUnitOfWork` (`AsyncLocalStorage`).                                               | `prisma-unit-of-work.ts`, `prisma-sales-unit-of-work.ts`                              | **Partial**         | Two separate UoW implementations; not used uniformly across all multi-aggregate writes.                              |
