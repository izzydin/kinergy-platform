# RELEASE-01.3 — Final Worktree and Commit Audit

**Audit Date:** 2026-12-26  
**Scope:** Strictly read-only pre-commit release integrity audit across `AI-OPTIONAL-PRO-05B`, `AI-OPTIONAL-PRO-05B.4.8`, `DEMO-05`, and `RELEASE-01`  
**Verdict:** **READY WITH DOCUMENTED LIMITATIONS**

---

## 1. Executive Summary

The Kinergy Platform working tree on branch `main` (HEAD `f1654851bcb208757f557230f356da59872aca70`) contains **121 changed/untracked files** (`0` staged, `76` modified tracked files, `45` untracked files) spanning four cohesive workstreams:

1. **`AI-OPTIONAL-PRO-05B`** (`72` files: `46` modified, `26` untracked) — Recurrence command idempotency (`RecurrenceCommandIdempotency`, `PrismaRecurrenceIdempotencyAdapter`, migration `20261224000003_add_recurrence_command_idempotency`), transactional unit-of-work hardening, structured error propagation, and `RECURRENCE_API_ENABLED=false` default gating.
2. **`AI-OPTIONAL-PRO-05B.4.8`** (`15` files: `11` modified, `4` untracked) — Production PostgreSQL TLS enforcement (`sslmode=require|verify-ca|verify-full`, `kinergy_app` runtime identity, `DATABASE_SSL` guardrails in `env.validation.ts` and `PrismaService`), fail-closed Compose secret/SQL role provisioning, and isolated local TLS verification runbook/overrides.
3. **`DEMO-05`** (`24` files: `15` modified, `9` untracked) — Facility timezone alignment to `America/La_Paz` (`DEMO-05.1`), calendar query cache invalidation and navigation affordance (`DEMO-05.2`), natural-language Spanish slot selection (`DEMO-05.3`), and live verification reports (`DEMO-05.4.1`, `DEMO-05.4.2`).
4. **`RELEASE-01`** (`10` files: `4` modified, `6` untracked) — Pre-commit SSL test fixture alignment (`ai-14-4-canary-controls.spec.ts`), evaluation test output isolation to `os.tmpdir()` (`RELEASE-01.2`), and release audit/remediation reports.

### Key Audit Findings

- **Commit boundaries are clean and verifiable:** No unexplained or unrelated files exist in the working tree. All `121` files map cleanly to the four workstreams.
- **Feature flag defaults are preserved:** `AI_LANGGRAPH_ENABLED` defaults to `false` (`apps/api/src/config/env.validation.ts`, `.env.example`), and `RECURRENCE_API_ENABLED` defaults to `false` (`apps/api/src/config/env.validation.ts`, `apps/api/src/scheduling/scheduling.module.ts`, `docker-compose.production.yml`, `docker-compose.staging.yml`).
- **Pre-existing formatting blocker remains:** `pnpm format:check` fails (exit code `1`) solely on three `HEAD`-tracked evaluation JSON files in `apps/api/src/ai/evaluation/results/` (`baseline-generation-controlled-dev-v1-draft.json`, `baseline-keyword-dev-v1-draft.json`, `kynergy-eval-v1-preflight-manifest.json`). All three parse as valid JSON and have `semanticallyIdentical: true` when pretty-printed.
- **Live Ollama writer residual:** `apps/api/src/ai/evaluation/__tests__/live-ollama-generation-baseline.integration.spec.ts` is skipped by default (`RUN_LIVE_OLLAMA_BASELINE !== 'true'`), so it does not affect standard `pnpm test:api` runs, **but** when explicitly enabled (`RUN_LIVE_OLLAMA_BASELINE=true`), it writes `baseline-generation-live-qwen3-dev-v1-0-0.json` directly into `apps/api/src/ai/evaluation/results/`.
- **Non-mutating gates verified in this audit:** `pnpm typecheck` (`exit 0`) and `pnpm lint` (`exit 0`, 10/10 projects) pass; `pnpm format:check` fails only on the 3 JSON files above.

---

## 2. Initial Git Baseline

Verified at audit start via read-only Git commands:

- **Branch:** `main`
- **HEAD Commit:** `f1654851bcb208757f557230f356da59872aca70` — `feat(scheduling): enforce tenant ownership and transactional recurrence uow`
- **Staged Files:** `0`
- **Unstaged Tracked Modified Files:** `76` (`4052 insertions(+), 756 deletions(-)`)
- **Untracked Files (non-ignored):** `45`
- **Deleted / Renamed Files:** `0`

Recent commit history (`git log -n 10 --oneline`):

- `f1654851` `feat(scheduling): enforce tenant ownership and transactional recurrence uow`
- `4bafbcbb` `fix(ai): isolate r3.2 ollama failure tests and add infra workflow`
- `135a6003` `fix(ai-observability): align prometheus environment label in scheduling alerts test`
- `050d28a1` `fix(ai): stabilize scheduling agent, privacy guard, and demo readiness`
- `34a901e0` `feat(ai): implement scheduling agent and natural-language routing`
- `e05f1498` `feat(ai): implement langgraph infrastructure and scheduling agent state`
- `2d9d0b18` `ci: add Docker Hub credentials to postgres services`
- `937724b4` `fix(ai): handle unseeded db in preflight test and relax circuit breaker timing`
- `d72d6ca8` `feat(ai): implement performance benchmarking suite and fix evaluation tests`
- `7200fa6b` `fix(ai): handle active-generation race for duplicate clientTurnId`

---

## 3. Complete Changed-File Inventory & 4. Workstream Classification

Every file in the working tree (`76` modified `M`, `45` untracked `??`) is classified below into exactly one workstream.

### 4.1 `AI-OPTIONAL-PRO-05B` (72 files: 46 Modified, 26 Untracked) -> Proposed Commit 2

| Path                                                                                                                   | Status | Purpose                                                                                                     | Required | Dependencies                     |
| ---------------------------------------------------------------------------------------------------------------------- | ------ | ----------------------------------------------------------------------------------------------------------- | -------- | -------------------------------- |
| `prisma/schema.prisma`                                                                                                 | `M`    | Adds `RecurrenceCommandOperationType`, `RecurrenceCommandIdempotencyStatus`, `RecurrenceCommandIdempotency` | Yes      | Migration `20261224000003`       |
| `prisma/migrations/20261224000003_add_recurrence_command_idempotency/migration.sql`                                    | `??`   | Creates idempotency enums, table, unique scope, and status index                                            | Yes      | `20261224000002`                 |
| `packages/core/src/scheduling/application/appointment/commands/create-appointment.command.ts`                          | `M`    | Adds `correlationId?: string` to `TrustedAppointmentCommandContext`                                         | Yes      | Recurrence mappers/handlers      |
| `packages/core/src/scheduling/application/shared/application-result.ts`                                                | `M`    | Adds `ApplicationErrorCategory` and `ApplicationErrorDetails`                                               | Yes      | Recurrence error propagation     |
| `packages/core/src/scheduling/application/shared/index.ts`                                                             | `M`    | Exports `recurrence-idempotency.port`                                                                       | Yes      | `recurrence-idempotency.port.ts` |
| `packages/core/src/scheduling/application/shared/recurrence-idempotency.port.ts`                                       | `??`   | Defines `RECURRENCE_IDEMPOTENCY_PORT` and `RecurrenceIdempotencyPort`                                       | Yes      | Core recurrence handlers         |
| `packages/core/src/scheduling/application/shared/tenant-appointment-lookup.ts`                                         | `M`    | Adds `findSeriesForTrustedTenantLocked`                                                                     | Yes      | `RecurrenceSeriesRepository`     |
| `packages/core/src/scheduling/application/recurrence/index.ts`                                                         | `M`    | Exports `recurrence-application-error` & `recurrence-observability.port`                                    | Yes      | Recurrence app layer             |
| `packages/core/src/scheduling/application/recurrence/recurrence-application-error.ts`                                  | `??`   | Structured recurrence application error helpers                                                             | Yes      | `ApplicationResult`              |
| `packages/core/src/scheduling/application/recurrence/recurrence-observability.port.ts`                                 | `??`   | Defines `RECURRENCE_OBSERVABILITY_PORT`                                                                     | Yes      | `SchedulingModule`               |
| `packages/core/src/scheduling/application/recurrence/commands/create-recurrence-series.command.ts`                     | `M`    | Adds idempotency/correlation fields                                                                         | Yes      | Handler & DTO mapper             |
| `packages/core/src/scheduling/application/recurrence/commands/edit-future-occurrences.command.ts`                      | `M`    | Adds idempotency/correlation fields                                                                         | Yes      | Handler & DTO mapper             |
| `packages/core/src/scheduling/application/recurrence/commands/generate-recurring-occurrences.command.ts`               | `M`    | Adds correlation/observability context                                                                      | Yes      | Handler & DTO mapper             |
| `packages/core/src/scheduling/application/recurrence/handlers/cancel-recurrence-series.handler.ts`                     | `M`    | Transactional UoW + structured error handling                                                               | Yes      | `SchedulingUnitOfWork`           |
| `packages/core/src/scheduling/application/recurrence/handlers/create-recurrence-series.handler.ts`                     | `M`    | Idempotency + UoW + observability integration                                                               | Yes      | `RecurrenceIdempotencyPort`      |
| `packages/core/src/scheduling/application/recurrence/handlers/edit-future-occurrences.handler.ts`                      | `M`    | Idempotency + locked series lookup + UoW                                                                    | Yes      | `RecurrenceIdempotencyPort`      |
| `packages/core/src/scheduling/application/recurrence/handlers/edit-single-occurrence.handler.ts`                       | `M`    | Locked series lookup + structured errors                                                                    | Yes      | `SchedulingUnitOfWork`           |
| `packages/core/src/scheduling/application/recurrence/handlers/generate-recurring-occurrences.handler.ts`               | `M`    | UoW + duplicate/conflict handling                                                                           | Yes      | `SchedulingUnitOfWork`           |
| `packages/core/src/scheduling/application/recurrence/handlers/skip-recurrence-occurrence.handler.ts`                   | `M`    | UoW + locked series lookup + structured errors                                                              | Yes      | `SchedulingUnitOfWork`           |
| `packages/core/src/scheduling/domain/exceptions/index.ts`                                                              | `M`    | Exports new recurrence/idempotency exceptions                                                               | Yes      | Domain exceptions                |
| `packages/core/src/scheduling/domain/exceptions/scheduling.exception.ts`                                               | `M`    | Base exception refinements for error mapping                                                                | Yes      | Core scheduling                  |
| `packages/core/src/scheduling/domain/exceptions/duplicate-occurrence.exception.ts`                                     | `??`   | `DuplicateOccurrenceException`                                                                              | Yes      | Recurrence generation            |
| `packages/core/src/scheduling/domain/exceptions/idempotency.exceptions.ts`                                             | `??`   | `IdempotencyRecordConflictError` and related exceptions                                                     | Yes      | Idempotency adapter              |
| `packages/core/src/scheduling/domain/exceptions/recurrence-occurrence-conflict.exception.ts`                           | `??`   | `RecurrenceOccurrenceConflictException`                                                                     | Yes      | Recurrence handlers              |
| `packages/core/src/scheduling/domain/recurrence/recurrence-series.aggregate.ts`                                        | `M`    | Aggregate invariants for recurrence lifecycle                                                               | Yes      | Core domain                      |
| `packages/core/src/scheduling/domain/repositories/recurrence-series.repository.ts`                                     | `M`    | Adds `findByIdForTenantForUpdate`                                                                           | Yes      | Prisma repo & lookup             |
| `packages/core/src/scheduling/infrastructure/persistence/prisma/repositories/index.ts`                                 | `M`    | Exports `PrismaRecurrenceIdempotencyAdapter`                                                                | Yes      | `SchedulingModule`               |
| `packages/core/src/scheduling/infrastructure/persistence/prisma/repositories/prisma-appointment.repository.ts`         | `M`    | Transactional/conflict persistence hardening                                                                | Yes      | Recurrence generation            |
| `packages/core/src/scheduling/infrastructure/persistence/prisma/repositories/prisma-recurrence-series.repository.ts`   | `M`    | Implements `findByIdForTenantForUpdate`                                                                     | Yes      | `RecurrenceSeriesRepository`     |
| `packages/core/src/scheduling/infrastructure/persistence/prisma/repositories/prisma-recurrence-idempotency.adapter.ts` | `??`   | Prisma implementation of `RecurrenceIdempotencyPort`                                                        | Yes      | `prisma/schema.prisma`           |
| `apps/api/src/scheduling/scheduling.module.ts`                                                                         | `M`    | Wires `RECURRENCE_IDEMPOTENCY_PORT`, `RECURRENCE_OBSERVABILITY_PORT`, `RECURRENCE_API_CONFIG`               | Yes      | Core adapters & controllers      |
| `apps/api/src/scheduling/controllers/recurring-appointments.controller.ts`                                             | `M`    | Feature-flag guard + idempotency header + error mapping                                                     | Yes      | DTOs & filters                   |
| `apps/api/src/scheduling/dto/index.ts`                                                                                 | `M`    | Exports new DTOs, validators, mappers, headers                                                              | Yes      | Controller                       |
| `apps/api/src/scheduling/dto/cancel-recurrence-series.dto.ts`                                                          | `M`    | DTO alignment for recurrence cancel                                                                         | Yes      | Controller                       |
| `apps/api/src/scheduling/dto/create-recurrence-series.dto.ts`                                                          | `M`    | DTO validation with timezone/date order                                                                     | Yes      | Validators                       |
| `apps/api/src/scheduling/dto/edit-future-occurrences.dto.ts`                                                           | `M`    | DTO validation updates                                                                                      | Yes      | Controller                       |
| `apps/api/src/scheduling/dto/edit-single-occurrence.dto.ts`                                                            | `M`    | DTO validation updates                                                                                      | Yes      | Controller                       |
| `apps/api/src/scheduling/dto/recurrence-response.dto.ts`                                                               | `M`    | Response contract updates                                                                                   | Yes      | Controller                       |
| `apps/api/src/scheduling/dto/skip-occurrence.dto.ts`                                                                   | `M`    | DTO validation updates                                                                                      | Yes      | Controller                       |
| `apps/api/src/scheduling/dto/zod-schemas.ts`                                                                           | `M`    | Zod schema alignment                                                                                        | Yes      | DTOs                             |
| `apps/api/src/scheduling/dto/date-order.validator.ts`                                                                  | `??`   | Custom date-order validator                                                                                 | Yes      | DTOs                             |
| `apps/api/src/scheduling/dto/generate-recurring-occurrences.dto.ts`                                                    | `??`   | DTO for generating occurrences                                                                              | Yes      | Controller                       |
| `apps/api/src/scheduling/dto/iana-timezone.validator.ts`                                                               | `??`   | IANA timezone validator                                                                                     | Yes      | DTOs                             |
| `apps/api/src/scheduling/dto/recurrence-command.mapper.ts`                                                             | `??`   | Maps HTTP DTOs + trusted context to core commands                                                           | Yes      | Controller                       |
| `apps/api/src/scheduling/dto/recurrence-idempotency-header.ts`                                                         | `??`   | `RECURRENCE_IDEMPOTENCY_KEY_HEADER` extraction/validation                                                   | Yes      | Controller                       |
| `apps/api/src/scheduling/filters/index.ts`                                                                             | `M`    | Exports `recurrence-http-error.mapper`                                                                      | Yes      | Controller                       |
| `apps/api/src/scheduling/filters/scheduling-exception.filter.ts`                                                       | `M`    | Maps recurrence/idempotency errors to HTTP statuses                                                         | Yes      | `recurrence-http-error.mapper`   |
| `apps/api/src/scheduling/filters/recurrence-http-error.mapper.ts`                                                      | `??`   | Structured error-to-HTTP mapper                                                                             | Yes      | `ApplicationErrorDetails`        |
| `apps/api/src/scheduling/observability/nestjs-recurrence-observability.adapter.ts`                                     | `??`   | NestJS logger/metrics adapter for recurrence                                                                | Yes      | `RECURRENCE_OBSERVABILITY_PORT`  |
| `apps/api/src/scheduling/__tests__/recurring-appointments.controller.spec.ts`                                          | `M`    | Controller unit tests                                                                                       | Yes      | Controller                       |
| `apps/api/src/scheduling/__tests__/recurring-appointments.integration.spec.ts`                                         | `M`    | Recurrence API integration tests                                                                            | Yes      | Scheduling module                |
| `apps/api/src/scheduling/__tests__/scheduling-business-workflows.e2e.spec.ts`                                          | `M`    | Scheduling E2E workflow tests                                                                               | Yes      | Scheduling module                |
| `apps/api/src/scheduling/__tests__/scheduling-uow-di.spec.ts`                                                          | `M`    | UoW & idempotency DI tests                                                                                  | Yes      | `SchedulingModule`               |
| `apps/api/src/scheduling/__tests__/recurring-appointments.correlation-http.integration.spec.ts`                        | `??`   | Correlation ID propagation HTTP integration test                                                            | Yes      | Controller                       |
| `apps/api/src/scheduling/__tests__/recurring-appointments.flag-integration.spec.ts`                                    | `??`   | `RECURRENCE_API_ENABLED` flag gating integration test                                                       | Yes      | Controller                       |
| `apps/api/src/scheduling/__tests__/recurring-appointments.idempotency-postgres.integration.spec.ts`                    | `??`   | Postgres recurrence idempotency integration test                                                            | Yes      | Migration `20261224000003`       |
| `apps/api/src/scheduling/dto/__tests__/recurring-appointments-validation.spec.ts`                                      | `M`    | DTO validation unit tests                                                                                   | Yes      | DTOs                             |
| `apps/api/src/scheduling/filters/__tests__/recurrence-http-error.mapper.spec.ts`                                       | `??`   | HTTP error mapper unit tests                                                                                | Yes      | `recurrence-http-error.mapper`   |
| `apps/api/src/scheduling/observability/__tests__/nestjs-recurrence-observability.adapter.spec.ts`                      | `??`   | Observability adapter unit tests                                                                            | Yes      | Observability adapter            |
| `packages/core/src/scheduling/application/recurrence/handlers/create-recurrence-series.handler.spec.ts`                | `M`    | Handler unit tests                                                                                          | Yes      | Handler                          |
| `packages/core/src/scheduling/application/recurrence/recurrence-exceptions.integration.spec.ts`                        | `M`    | Recurrence exception tests                                                                                  | Yes      | Handlers                         |
| `packages/core/src/scheduling/application/recurrence/recurrence-pipeline-qa.integration.spec.ts`                       | `M`    | Pipeline QA integration tests                                                                               | Yes      | Handlers                         |
| `packages/core/src/scheduling/application/recurrence/transactional-recurrence-uow.spec.ts`                             | `M`    | Transactional UoW tests                                                                                     | Yes      | Handlers & UoW                   |
| `packages/core/src/scheduling/application/recurrence/edit-future-rollback.live.integration.spec.ts`                    | `??`   | Live Postgres rollback test for edit-future                                                                 | Yes      | Postgres & UoW                   |
| `packages/core/src/scheduling/application/recurrence/recurrence-command-idempotency.spec.ts`                           | `??`   | Unit tests for recurrence command idempotency                                                               | Yes      | `RecurrenceIdempotencyPort`      |
| `packages/core/src/scheduling/application/recurrence/recurrence-error-propagation.spec.ts`                             | `??`   | Error propagation tests                                                                                     | Yes      | `ApplicationResult`              |
| `packages/core/src/scheduling/application/recurrence/recurrence-lifecycle-remediation.spec.ts`                         | `??`   | Lifecycle remediation tests                                                                                 | Yes      | Recurrence handlers              |
| `packages/core/src/scheduling/application/recurrence/recurrence-lifecycle.live.integration.spec.ts`                    | `??`   | Live Postgres recurrence lifecycle test                                                                     | Yes      | Postgres & UoW                   |
| `packages/core/src/scheduling/application/recurrence/recurrence-observability.spec.ts`                                 | `??`   | Observability port tests                                                                                    | Yes      | Observability port               |
| `packages/core/src/scheduling/domain/services/resource-conflict-hardening.integration.spec.ts`                         | `M`    | Conflict hardening tests                                                                                    | Yes      | Domain services                  |
| `packages/core/src/scheduling/infrastructure/persistence/prisma/repositories/prisma-scheduling-persistence.spec.ts`    | `M`    | Persistence unit/integration tests                                                                          | Yes      | Prisma repos                     |
| `packages/core/src/scheduling/infrastructure/persistence/scheduling-performance-benchmark.spec.ts`                     | `M`    | Performance benchmark tests                                                                                 | Yes      | Prisma repos                     |

### 4.2 `AI-OPTIONAL-PRO-05B.4.8` (15 files: 11 Modified, 4 Untracked) -> Proposed Commit 3

| Path                                                                             | Status | Purpose                                                                                  | Required               | Dependencies                          |
| -------------------------------------------------------------------------------- | ------ | ---------------------------------------------------------------------------------------- | ---------------------- | ------------------------------------- |
| `.env.example`                                                                   | `M`    | Documents production `DATABASE_SSL` & `sslmode` rule                                     | Yes                    | None                                  |
| `.gitignore`                                                                     | `M`    | Ignores `infrastructure/docker/.local-tls/` self-signed certs                            | Yes                    | `generate-local-pg-tls.sh`            |
| `.github/workflows/ci.yml`                                                       | `M`    | Supplies synthetic CI env vars for Compose config validation                             | Yes                    | Compose files                         |
| `apps/api/src/config/env.validation.ts`                                          | `M`    | Enforces `kinergy_app`, `sslmode`, `DATABASE_SSL`, `RECURRENCE_API_ENABLED=false`        | Yes                    | None                                  |
| `apps/api/src/config/env.validation.spec.ts`                                     | `M`    | Tests TLS, `kinergy_app`, and `RECURRENCE_API_ENABLED` validation                        | Yes                    | `env.validation.ts`                   |
| `apps/api/src/config/__tests__/secrets-configuration-security.spec.ts`           | `M`    | Tests fail-closed secrets in Compose & SQL scripts                                       | Yes                    | Compose & SQL                         |
| `apps/api/src/platform/persistence/prisma/prisma.service.ts`                     | `M`    | Constructor fail-closed TLS `sslmode` check in prod / `DATABASE_SSL=true`                | Yes                    | None                                  |
| `docker-compose.production.yml`                                                  | `M`    | Fail-closed `${VAR:?}` secrets, `sslmode=require`, `RECURRENCE_API_ENABLED:-false`       | Yes                    | `init-prod-roles.sql`                 |
| `docker-compose.staging.yml`                                                     | `M`    | Fail-closed `${VAR:?}` secrets, `RECURRENCE_API_ENABLED:-false`                          | Yes                    | `init-staging-roles.sql`              |
| `infrastructure/docker/init-prod-roles.sql`                                      | `M`    | Removes hardcoded passwords; requires `\getenv` `MIGRATOR_DB_PASSWORD`/`APP_DB_PASSWORD` | Yes                    | `docker-compose.production.yml`       |
| `infrastructure/docker/init-staging-roles.sql`                                   | `M`    | Removes hardcoded passwords; requires `\getenv` staging passwords                        | Yes                    | `docker-compose.staging.yml`          |
| `docker-compose.production.local.yml`                                            | `??`   | Local production-image TLS verification override                                         | Optional (recommended) | `generate-local-pg-tls.sh`            |
| `docker-compose.production.verify.yml`                                           | `??`   | Isolated `kinergy-verify-pro05b` Compose verification override                           | Optional (recommended) | `docker-compose.production.local.yml` |
| `infrastructure/scripts/generate-local-pg-tls.sh`                                | `??`   | Generates gitignored self-signed local Postgres TLS certs                                | Optional (recommended) | `.gitignore`                          |
| `docs/deployment/AI-OPTIONAL-PRO-05B.4.8.3.0.7-isolated-verification-runbook.md` | `??`   | Verification runbook for local TLS production Compose                                    | Optional (docs)        | Compose overrides                     |

### 4.3 `DEMO-05` (24 files: 15 Modified, 9 Untracked) -> Proposed Commit 4

| Path                                                                                                         | Status | Purpose                                                                                             | Required        | Dependencies                      |
| ------------------------------------------------------------------------------------------------------------ | ------ | --------------------------------------------------------------------------------------------------- | --------------- | --------------------------------- |
| `apps/api/src/ai/agent/services/scheduling-slot-selection.resolver.ts`                                       | `??`   | Resolves Spanish NL slot selections against offered slots (`America/La_Paz`)                        | Yes             | `AvailabilityCheckResult`         |
| `apps/api/src/ai/agent/services/scheduling-routing-classifier.service.ts`                                    | `M`    | Routes NL slot selection to `SELECT_SLOT` when active slots exist                                   | Yes             | `SchedulingSlotSelectionResolver` |
| `apps/api/src/ai/agent/graphs/scheduling-clarification.graph.ts`                                             | `M`    | Invokes resolver on `SELECT_SLOT`, handles ambiguity/no-match, preserves confirmation gate          | Yes             | Classifier & resolver             |
| `apps/api/src/ai/agent/__tests__/scheduling-slot-selection.resolver.spec.ts`                                 | `??`   | Unit tests for ordinal, time, descriptive, ambiguous, expired selections                            | Yes             | Resolver                          |
| `apps/api/src/ai/agent/__tests__/scheduling-nl-slot-selection.workflow.spec.ts`                              | `??`   | Graph workflow tests for NL slot selection & proposal gate                                          | Yes             | Graph & classifier                |
| `apps/web/src/modules/scheduling/utils/calendar-date.utils.ts`                                               | `M`    | Aligns `DEFAULT_FACILITY_TIMEZONE` and calendar date formatting to `America/La_Paz`                 | Yes             | None                              |
| `apps/web/src/modules/scheduling/components/week-view-grid.tsx`                                              | `M`    | Uses `America/La_Paz` helpers for week positioning                                                  | Yes             | `calendar-date.utils.ts`          |
| `apps/web/src/modules/scheduling/components/month-view-grid.tsx`                                             | `M`    | Uses `America/La_Paz` helpers for month positioning                                                 | Yes             | `calendar-date.utils.ts`          |
| `apps/web/src/modules/scheduling/components/rooms/schedule-maintenance-modal.tsx`                            | `M`    | Timezone alignment in maintenance modal                                                             | Yes             | `calendar-date.utils.ts`          |
| `apps/web/src/modules/intelligence/assistant/hooks/use-generation-lifecycle.ts`                              | `M`    | Invalidates `schedulingQueryKeys.all` on `OPERATION_RESULT` (`CREATED`, `RESCHEDULED`, `CANCELLED`) | Yes             | `schedulingQueryKeys`             |
| `apps/web/src/modules/intelligence/assistant/components/scheduling-outcome-card.tsx`                         | `M`    | Adds `Ver en calendario` navigation affordance for `CREATED` outcomes                               | Yes             | Router & outcome contract         |
| `apps/web/src/modules/scheduling/utils/__tests__/calendar-date.utils.spec.ts`                                | `M`    | Tests `America/La_Paz` conversions and midnight boundaries                                          | Yes             | `calendar-date.utils.ts`          |
| `apps/web/src/modules/scheduling/components/__tests__/calendar-components.spec.tsx`                          | `M`    | Tests week/month rendering in `America/La_Paz`                                                      | Yes             | Calendar grids                    |
| `apps/web/src/modules/scheduling/components/__tests__/recurrence-management.spec.tsx`                        | `M`    | Aligns timezone expectations to `America/La_Paz`                                                    | Yes             | `calendar-date.utils.ts`          |
| `apps/web/src/modules/scheduling/components/__tests__/scheduling-cross-feature-reliability.spec.tsx`         | `M`    | Aligns timezone expectations to `America/La_Paz`                                                    | Yes             | `calendar-date.utils.ts`          |
| `apps/web/src/modules/scheduling/routes/__tests__/calendar-page.spec.tsx`                                    | `M`    | Aligns calendar page test expectations                                                              | Yes             | Calendar page                     |
| `apps/web/src/modules/intelligence/assistant/__tests__/scheduling-confirmation-lifecycle.component.spec.tsx` | `M`    | Tests `Ver en calendario` visibility/navigation                                                     | Yes             | `SchedulingOutcomeCard`           |
| `apps/web/src/modules/intelligence/assistant/__tests__/scheduling-e2e-acceptance.spec.tsx`                   | `M`    | Tests `useGenerationLifecycle` cache invalidation                                                   | Yes             | `use-generation-lifecycle.ts`     |
| `docs/demo/DEMO-05.0-end-to-end-booking-readiness-audit.md`                                                  | `??`   | DEMO-05.0 audit report                                                                              | Optional (docs) | None                              |
| `docs/demo/DEMO-05.1-facility-timezone-alignment-report.md`                                                  | `??`   | DEMO-05.1 report                                                                                    | Optional (docs) | None                              |
| `docs/demo/DEMO-05.2-calendar-query-invalidation-report.md`                                                  | `??`   | DEMO-05.2 report                                                                                    | Optional (docs) | None                              |
| `docs/demo/DEMO-05.3-natural-language-slot-selection-report.md`                                              | `??`   | DEMO-05.3 report                                                                                    | Optional (docs) | None                              |
| `docs/demo/DEMO-05.4.1-live-booking-verification-readiness-report.md`                                        | `??`   | DEMO-05.4.1 readiness report                                                                        | Optional (docs) | None                              |
| `docs/demo/DEMO-05.4.2-live-booking-verification-report.md`                                                  | `??`   | DEMO-05.4.2 live verification report                                                                | Optional (docs) | None                              |

### 4.4 `RELEASE-01` (10 files: 4 Modified, 6 Untracked) -> Split by Dependency

| Path                                                                                      | Status | Purpose                                                                       | Required        | Commit Assignment                             |
| ----------------------------------------------------------------------------------------- | ------ | ----------------------------------------------------------------------------- | --------------- | --------------------------------------------- |
| `apps/api/src/ai/agent/__tests__/ai-14-4-canary-controls.spec.ts`                         | `M`    | Updates `validProdBaseEnv.DATABASE_URL` to `kinergy_app` + `?sslmode=require` | Yes             | **Commit 3** (required for TLS tests to pass) |
| `apps/api/src/ai/evaluation/__tests__/baseline-generation-evaluation.integration.spec.ts` | `M`    | Isolates runtime eval writes to `os.tmpdir()`                                 | Yes             | **Commit 1** (or RELEASE-01 eval commit)      |
| `apps/api/src/ai/evaluation/__tests__/baseline-keyword-evaluation.integration.spec.ts`    | `M`    | Isolates runtime eval writes to `os.tmpdir()`                                 | Yes             | **Commit 1** (or RELEASE-01 eval commit)      |
| `apps/api/src/ai/evaluation/__tests__/human-review-cli.spec.ts`                           | `M`    | Isolates CLI preflight manifest test writes to `os.tmpdir()`                  | Yes             | **Commit 1** (or RELEASE-01 eval commit)      |
| `docs/release/RELEASE-01.0-change-classification.md`                                      | `??`   | RELEASE-01.0 classification report                                            | Optional (docs) | Commit 1 / Release docs                       |
| `docs/release/RELEASE-01.0-commit-plan.md`                                                | `??`   | RELEASE-01.0 commit plan                                                      | Optional (docs) | Commit 1 / Release docs                       |
| `docs/release/RELEASE-01.0-validation-failure-analysis.md`                                | `??`   | RELEASE-01.0 failure analysis                                                 | Optional (docs) | Commit 1 / Release docs                       |
| `docs/release/RELEASE-01.0-working-tree-inventory.md`                                     | `??`   | RELEASE-01.0 inventory                                                        | Optional (docs) | Commit 1 / Release docs                       |
| `docs/release/RELEASE-01.1-validation-remediation-report.md`                              | `??`   | RELEASE-01.1 remediation report                                               | Optional (docs) | Commit 1 / Release docs                       |
| `docs/release/RELEASE-01.2-evaluation-artifact-isolation.md`                              | `??`   | RELEASE-01.2 isolation report                                                 | Optional (docs) | Commit 1 / Release docs                       |

---

## 5. Recurrence & Idempotency Audit (`AI-OPTIONAL-PRO-05B`)

- **Schema & Migration Ordering:** `prisma/migrations/20261224000003_add_recurrence_command_idempotency/migration.sql` follows `20261224000002_add_recurrence_occurrence_uniqueness` cleanly and matches `prisma/schema.prisma` (`RecurrenceCommandOperationType`, `RecurrenceCommandIdempotencyStatus`, `RecurrenceCommandIdempotency`, unique key `uq_recurrence_cmd_idempotency_scope`).
- **DI Wiring:** `apps/api/src/scheduling/scheduling.module.ts` imports `PrismaRecurrenceIdempotencyAdapter` from `@kinergy-platform/core/server` (exported in `packages/core/src/scheduling/infrastructure/persistence/prisma/repositories/index.ts`), registers `RECURRENCE_IDEMPOTENCY_PORT` and `RECURRENCE_OBSERVABILITY_PORT`, and injects them into `CreateRecurrenceSeriesHandler` and `EditFutureOccurrencesHandler`.
- **Transactional & Tenant Boundaries:** `PrismaRecurrenceIdempotencyAdapter` resolves the active `AsyncLocalStorage` transaction client via `PrismaSchedulingUnitOfWork.getCurrentTransactionClient()` and scopes all queries by `tenantId`, `operationType`, and `idempotencyKey`. `findSeriesForTrustedTenantLocked` enforces `findByIdForTenantForUpdate`.
- **Feature-Flag Gating:** `RECURRENCE_API_ENABLED` defaults to `false` in `env.validation.ts`, `scheduling.module.ts`, `docker-compose.production.yml`, and `docker-compose.staging.yml`.

---

## 6. TLS & Infrastructure Security Audit (`AI-OPTIONAL-PRO-05B.4.8`)

- **Fail-Closed Env & Prisma Validation:**
  - `apps/api/src/config/env.validation.ts` enforces in `NODE_ENV=production`: `DATABASE_URL` must use `kinergy_app`, forbid `localhost`/`127.0.0.1`/`::1`, forbid hardcoded dev/prod/staging password markers, forbid `DATABASE_SSL=false`, and require `sslmode` in `['require', 'verify-ca', 'verify-full']`. Non-production with `DATABASE_SSL=true` also requires `sslmode=require|verify-ca|verify-full`.
  - `apps/api/src/platform/persistence/prisma/prisma.service.ts` enforces the same `sslmode` and `DATABASE_SSL !== 'false'` check in its constructor before `super(...)`.
- **Compose & SQL Secrets Hardening:**
  - `docker-compose.production.yml` and `docker-compose.staging.yml` replace default passwords with `${VAR:?... is required}` and pass `sslmode=require` + `DATABASE_SSL: 'true'` in production.
  - `infrastructure/docker/init-prod-roles.sql` and `init-staging-roles.sql` remove hardcoded passwords and require `\getenv` environment variables, failing with `\quit 1` / `RAISE EXCEPTION` if unset.
- **Secret Exposure Check:** No real credentials, tokens, or private keys appear in the working tree. `docker-compose.production.local.yml` contains explicitly labeled local-only verification defaults (`kinergy_local_verify_*`, `local-verify-only-*`) and mounts gitignored self-signed certs (`infrastructure/docker/.local-tls/`).

---

## 7. DEMO-05 Completeness Audit

- **NL Slot Selection (`DEMO-05.3`):** `SchedulingSlotSelectionResolver` (`apps/api/src/ai/agent/services/scheduling-slot-selection.resolver.ts`) resolves Spanish ordinals, explicit times, and period descriptions strictly against active offered slots in `America/La_Paz`, returning `AMBIGUOUS` or `NO_MATCH` safely without inventing slots. `SchedulingRoutingClassifierService` and `SchedulingClarificationGraph` preserve the mandatory `CONFIRM_BOOKING` gate before appointment creation.
- **Facility Timezone (`DEMO-05.1`):** `calendar-date.utils.ts`, `week-view-grid.tsx`, `month-view-grid.tsx`, and `schedule-maintenance-modal.tsx` consistently project UTC timestamps into `America/La_Paz` while keeping UTC persistence intact.
- **Cache Invalidation (`DEMO-05.2`):** `use-generation-lifecycle.ts` invalidates `schedulingQueryKeys.all` on `OPERATION_RESULT` (`CREATED`, `RESCHEDULED`, `CANCELLED`) only after reconciliation, and `scheduling-outcome-card.tsx` exposes `Ver en calendario` only for `CREATED` outcomes.
- **Feature Flag Default:** `AI_LANGGRAPH_ENABLED` remains `false` by default in `env.validation.ts` and `.env.example`.

---

## 8. Evaluation Artifact Isolation Audit (`RELEASE-01.2`)

- Verified via `git diff -- apps/api/src/ai/evaluation/results/` that the three tracked JSON files (`baseline-generation-controlled-dev-v1-draft.json`, `baseline-keyword-dev-v1-draft.json`, `kynergy-eval-v1-preflight-manifest.json`) are **unmodified relative to HEAD**.
- Verified via `node -e "JSON.parse(...)"` that all three files are valid JSON and `JSON.stringify(parsed, null, 2)` is semantically identical (`semanticallyIdentical: true`), differing only in whitespace/line-wrapping.
- `baseline-generation-evaluation.integration.spec.ts`, `baseline-keyword-evaluation.integration.spec.ts`, and `human-review-cli.spec.ts` write runtime outputs to `os.tmpdir()` and assert SHA-256 immutability of the tracked baseline files.

---

## 9. Live Ollama Writer Investigation

Inspected `apps/api/src/ai/evaluation/__tests__/live-ollama-generation-baseline.integration.spec.ts` (lines 1–100) and `apps/api/src/ai/evaluation/cli/run-baseline-suite.ts` (lines 1–80):

1. **Activation Guard:** Controlled by `process.env['RUN_LIVE_OLLAMA_BASELINE'] === 'true'` (line 21). Skipped during normal `pnpm test:api` and `pnpm validate` runs.
2. **Output Destination:** Line 29 sets `const resultsDir = path.resolve(__dirname, '../results');` and `runId = 'baseline-generation-live-qwen3-dev-v1-0-0'`. If `results/baseline-generation-live-qwen3-dev-v1-0-0.json` exists, it unlinks and overwrites it via `FilesystemEvaluationResultsRepository(resultsDir)`.
3. **Safety & Remediation Status:** Safe for normal CI/local `pnpm test:api` because it is `describe.skip` by default, **not safe** to run with `RUN_LIVE_OLLAMA_BASELINE=true` if dirtying `apps/api/src/ai/evaluation/results/` is undesired. Should be isolated to `os.tmpdir()` (or gated behind an explicit `WRITE_LIVE_BASELINE_OUTPUT=true` flag) in a follow-up `RELEASE-01.x` task.
4. **CLI Preservation:** `apps/api/src/ai/evaluation/cli/run-baseline-suite.ts` retains its explicit `apps/api/src/ai/evaluation/results` output path for intentional developer baseline generation.

---

## 10. Dependency & Commit-Boundary Analysis

- **Commit 1 (Pre-existing JSON Formatting + Eval Isolation):** Must come first (or format the 3 JSONs first) so `pnpm format:check` passes cleanly for all subsequent commits and Husky pre-commit/validation hooks. Formatting only changes whitespace (`semanticallyIdentical: true`).
- **Commit 2 (`AI-OPTIONAL-PRO-05B`):** Self-contained across Prisma schema/migration, `packages/core`, and `apps/api/src/scheduling`. Must include `20261224000003_add_recurrence_command_idempotency/migration.sql` and `prisma-recurrence-idempotency.adapter.ts` together with `scheduling.module.ts`.
- **Commit 3 (`AI-OPTIONAL-PRO-05B.4.8` + SSL test fixture):** Must bundle `env.validation.ts`, `prisma.service.ts`, Compose/SQL hardening, and `ai-14-4-canary-controls.spec.ts` together so `pnpm test:api` passes after Commit 3.
- **Commit 4 (`DEMO-05`):** Independent of `AI-OPTIONAL-PRO-05B` and `AI-OPTIONAL-PRO-05B.4.8` at runtime, and cleanly separated across `apps/api/src/ai/agent` and `apps/web/src/modules/{intelligence,scheduling}`.

---

## 11. Proposed Exact Commit Sequence and File Lists

### Commit 1 — `chore(ai): format baseline evaluation artifacts and isolate eval test outputs`

- **Action before staging:** Run Prettier on the 3 `HEAD`-tracked JSONs (`baseline-generation-controlled-dev-v1-draft.json`, `baseline-keyword-dev-v1-draft.json`, `kynergy-eval-v1-preflight-manifest.json`).
- **Files (13):** The 3 formatted JSONs + 3 modified eval specs (`baseline-generation-evaluation.integration.spec.ts`, `baseline-keyword-evaluation.integration.spec.ts`, `human-review-cli.spec.ts`) + `docs/release/RELEASE-01.*.md` (including `RELEASE-01.3-final-worktree-and-commit-audit.md` if desired in release docs).
- **Gate:** `pnpm format:check` + targeted eval specs.

### Commit 2 — `feat(scheduling): add recurrence command idempotency and transactional hardening`

- **Files (72):** All 46 modified + 26 untracked files listed in Section 4.1 (`prisma/schema.prisma`, `20261224000003_add_recurrence_command_idempotency/migration.sql`, `packages/core/src/scheduling/**`, `apps/api/src/scheduling/**`).
- **Gate:** `pnpm typecheck`, `pnpm nx test core`, `pnpm nx test api --testPathPattern=scheduling`.

### Commit 3 — `chore(security): enforce production postgres tls and fail-closed compose secrets`

- **Files (16):** All 11 modified + 4 untracked files listed in Section 4.2 + `apps/api/src/ai/agent/__tests__/ai-14-4-canary-controls.spec.ts`.
- **Gate:** `pnpm nx test api --testPathPattern="env.validation|secrets-configuration-security|ai-14-4-canary-controls"`, plus `docker compose ... config -q` with synthetic env vars.

### Commit 4 — `feat(scheduling): align facility timezone, invalidate calendar cache, and add nl slot selection`

- **Files (24):** All 15 modified + 9 untracked files listed in Section 4.3 (`apps/api/src/ai/agent/**`, `apps/web/src/modules/**`, `docs/demo/DEMO-05.*.md`).
- **Gate:** `pnpm nx test web`, `pnpm nx test api --testPathPattern="scheduling-slot-selection|scheduling-nl-slot-selection"`, `pnpm validate`.

**Excluded from all commits:** Any local `.env*` overrides, `infrastructure/docker/.local-tls/` (gitignored), and any unrequested untracked outputs.

---

## 12. Validation Evidence & Outstanding Gates

| Check                          | Status                                                             | Evidence Classification                              | Notes                                                                                 |
| ------------------------------ | ------------------------------------------------------------------ | ---------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `pnpm format:check`            | **FAIL (exit 1)**                                                  | Verified during this audit                           | Fails **only** on the 3 `HEAD`-tracked JSONs in `apps/api/src/ai/evaluation/results/` |
| `pnpm typecheck`               | **PASS (exit 0)**                                                  | Verified during this audit                           | `tsc --noEmit -p tsconfig.base.json`                                                  |
| `pnpm lint`                    | **PASS (exit 0)**                                                  | Verified during this audit                           | 10/10 Nx projects passed (0 errors; 4 warnings `core`, 12 warnings `api`)             |
| `pnpm test:api`                | **466/466 suites (4,873 tests) PASS, 5 live-infra suites skipped** | Supported by `RELEASE-01.1` / `RELEASE-01.2` reports | **Not re-run during this read-only audit**                                            |
| `pnpm test:web` / `pnpm build` | **Supported by prior milestones**                                  | Supported by prior reports                           | **Requires execution on final integrated commit (`pnpm validate`)**                   |
| Live DB / Browser / Ollama E2E | **PASS**                                                           | Supported by `DEMO-05.4.2` report                    | Verified against local stack; test appointment cancelled                              |

**Required before final push:** Format the 3 evaluation JSONs in Commit 1, then run `pnpm validate` (`format:check`, `lint`, `typecheck`, `test`, `build`) after the commit sequence completes.

---

## 13. Risks & Blockers

1. **Formatting Gate Blocker (`pnpm format:check`):** Currently exits `1` on the 3 `HEAD`-tracked JSONs. Must be resolved in Commit 1 before `pnpm validate` can pass.
2. **Live Ollama Test Side Effect:** Running `RUN_LIVE_OLLAMA_BASELINE=true` will still write `baseline-generation-live-qwen3-dev-v1-0-0.json` into tracked `apps/api/src/ai/evaluation/results/`. Mitigated for standard CI/dev because it is skipped by default.
3. **Database Migration Requirement:** Deploying Commit 2 requires applying `prisma/migrations/20261224000003_add_recurrence_command_idempotency/migration.sql` (`prisma migrate deploy`) before enabling `RECURRENCE_API_ENABLED=true`.

---

## 14. Final Git Integrity Verification

Verified immediately after writing this report:

- Only `docs/release/RELEASE-01.3-final-worktree-and-commit-audit.md` was added.
- Zero existing tracked or untracked files were modified, formatted, staged, committed, or deleted.

---

## 15. Final Verdict

**READY WITH DOCUMENTED LIMITATIONS**

All 121 working-tree files are fully accounted for, commit boundaries are clean, security and feature-flag invariants (`AI_LANGGRAPH_ENABLED=false`, `RECURRENCE_API_ENABLED=false`) are preserved, and the only blocking gate (`pnpm format:check` on 3 pre-existing JSONs) has a deterministic, whitespace-only remediation in Commit 1.
