# RELEASE-01.0 — Working Tree Inventory

**Audit Type:** Strictly Read-Only  
**Date:** 2026-12-26  
**Final Verdict:** **`READY FOR RELEASE REMEDIATION`**

---

## 1. Repository State Summary

| Property                          | Observed Value                                                                                                             |
| :-------------------------------- | :------------------------------------------------------------------------------------------------------------------------- |
| **Current Branch**                | `main`                                                                                                                     |
| **HEAD Commit**                   | `f1654851bcb208757f557230f356da59872aca70` (`feat(scheduling): enforce tenant ownership and transactional recurrence uow`) |
| **Staged Changes**                | `0` files                                                                                                                  |
| **Tracked Modified (`M`)**        | `75` files (`+4,051 / -850` lines)                                                                                         |
| **Untracked (`??`)**              | `40` files                                                                                                                 |
| **Deleted (`D`) / Renamed (`R`)** | `0` files                                                                                                                  |
| **Total Changed/Untracked**       | `115` files                                                                                                                |

### Recent Commit History

- `f1654851` `feat(scheduling): enforce tenant ownership and transactional recurrence uow`
- `4bafbcbb` `fix(ai): isolate r3.2 ollama failure tests and add infra workflow`
- `135a6003` `fix(ai-observability): align prometheus environment label in scheduling alerts test`
- `050d28a1` `fix(ai): stabilize scheduling agent, privacy guard, and demo readiness`
- `34a901e0` `feat(ai): implement scheduling agent and natural-language routing`

---

## 2. Tracked Modified Files (`75`)

### Root & CI/CD / Infrastructure (`7`)

- `.env.example` (+1)
- `.github/workflows/ci.yml` (+19)
- `.gitignore` (+1)
- `docker-compose.production.yml`
- `docker-compose.staging.yml`
- `infrastructure/docker/init-prod-roles.sql`
- `infrastructure/docker/init-staging-roles.sql`

### Backend Config & Platform (`4`)

- `apps/api/src/config/__tests__/secrets-configuration-security.spec.ts`
- `apps/api/src/config/env.validation.spec.ts`
- `apps/api/src/config/env.validation.ts`
- `apps/api/src/platform/persistence/prisma/prisma.service.ts`

### Backend AI / LangGraph & Evaluation (`5`)

- `apps/api/src/ai/agent/graphs/scheduling-clarification.graph.ts`
- `apps/api/src/ai/agent/services/scheduling-routing-classifier.service.ts`
- `apps/api/src/ai/evaluation/results/baseline-generation-controlled-dev-v1-draft.json`
- `apps/api/src/ai/evaluation/results/baseline-keyword-dev-v1-draft.json`
- `apps/api/src/ai/evaluation/results/kynergy-eval-v1-preflight-manifest.json`

### Backend Scheduling API (`17`)

- `apps/api/src/scheduling/__tests__/recurring-appointments.controller.spec.ts`
- `apps/api/src/scheduling/__tests__/recurring-appointments.integration.spec.ts`
- `apps/api/src/scheduling/__tests__/scheduling-business-workflows.e2e.spec.ts`
- `apps/api/src/scheduling/__tests__/scheduling-uow-di.spec.ts`
- `apps/api/src/scheduling/controllers/recurring-appointments.controller.ts`
- `apps/api/src/scheduling/dto/__tests__/recurring-appointments-validation.spec.ts`
- `apps/api/src/scheduling/dto/cancel-recurrence-series.dto.ts`
- `apps/api/src/scheduling/dto/create-recurrence-series.dto.ts`
- `apps/api/src/scheduling/dto/edit-future-occurrences.dto.ts`
- `apps/api/src/scheduling/dto/edit-single-occurrence.dto.ts`
- `apps/api/src/scheduling/dto/index.ts`
- `apps/api/src/scheduling/dto/recurrence-response.dto.ts`
- `apps/api/src/scheduling/dto/skip-occurrence.dto.ts`
- `apps/api/src/scheduling/dto/zod-schemas.ts`
- `apps/api/src/scheduling/filters/index.ts`
- `apps/api/src/scheduling/filters/scheduling-exception.filter.ts`
- `apps/api/src/scheduling/scheduling.module.ts`

### Frontend Assistant & Scheduling (`13`)

- `apps/web/src/modules/intelligence/assistant/__tests__/scheduling-confirmation-lifecycle.component.spec.tsx`
- `apps/web/src/modules/intelligence/assistant/__tests__/scheduling-e2e-acceptance.spec.tsx`
- `apps/web/src/modules/intelligence/assistant/components/scheduling-outcome-card.tsx`
- `apps/web/src/modules/intelligence/assistant/hooks/use-generation-lifecycle.ts`
- `apps/web/src/modules/scheduling/components/__tests__/calendar-components.spec.tsx`
- `apps/web/src/modules/scheduling/components/__tests__/recurrence-management.spec.tsx`
- `apps/web/src/modules/scheduling/components/__tests__/scheduling-cross-feature-reliability.spec.tsx`
- `apps/web/src/modules/scheduling/components/month-view-grid.tsx`
- `apps/web/src/modules/scheduling/components/rooms/schedule-maintenance-modal.tsx`
- `apps/web/src/modules/scheduling/components/week-view-grid.tsx`
- `apps/web/src/modules/scheduling/routes/__tests__/calendar-page.spec.tsx`
- `apps/web/src/modules/scheduling/utils/__tests__/calendar-date.utils.spec.ts`
- `apps/web/src/modules/scheduling/utils/calendar-date.utils.ts`

### Core Scheduling Domain & Persistence (`28`)

- `packages/core/src/scheduling/application/appointment/commands/create-appointment.command.ts`
- `packages/core/src/scheduling/application/recurrence/commands/create-recurrence-series.command.ts`
- `packages/core/src/scheduling/application/recurrence/commands/edit-future-occurrences.command.ts`
- `packages/core/src/scheduling/application/recurrence/commands/generate-recurring-occurrences.command.ts`
- `packages/core/src/scheduling/application/recurrence/handlers/cancel-recurrence-series.handler.ts`
- `packages/core/src/scheduling/application/recurrence/handlers/create-recurrence-series.handler.spec.ts`
- `packages/core/src/scheduling/application/recurrence/handlers/create-recurrence-series.handler.ts`
- `packages/core/src/scheduling/application/recurrence/handlers/edit-future-occurrences.handler.ts`
- `packages/core/src/scheduling/application/recurrence/handlers/edit-single-occurrence.handler.ts`
- `packages/core/src/scheduling/application/recurrence/handlers/generate-recurring-occurrences.handler.ts`
- `packages/core/src/scheduling/application/recurrence/handlers/skip-recurrence-occurrence.handler.ts`
- `packages/core/src/scheduling/application/recurrence/index.ts`
- `packages/core/src/scheduling/application/recurrence/recurrence-exceptions.integration.spec.ts`
- `packages/core/src/scheduling/application/recurrence/recurrence-pipeline-qa.integration.spec.ts`
- `packages/core/src/scheduling/application/recurrence/transactional-recurrence-uow.spec.ts`
- `packages/core/src/scheduling/application/shared/application-result.ts`
- `packages/core/src/scheduling/application/shared/index.ts`
- `packages/core/src/scheduling/application/shared/tenant-appointment-lookup.ts`
- `packages/core/src/scheduling/domain/exceptions/index.ts`
- `packages/core/src/scheduling/domain/exceptions/scheduling.exception.ts`
- `packages/core/src/scheduling/domain/recurrence/recurrence-series.aggregate.ts`
- `packages/core/src/scheduling/domain/repositories/recurrence-series.repository.ts`
- `packages/core/src/scheduling/domain/services/resource-conflict-hardening.integration.spec.ts`
- `packages/core/src/scheduling/infrastructure/persistence/prisma/repositories/index.ts`
- `packages/core/src/scheduling/infrastructure/persistence/prisma/repositories/prisma-appointment.repository.ts`
- `packages/core/src/scheduling/infrastructure/persistence/prisma/repositories/prisma-recurrence-series.repository.ts`
- `packages/core/src/scheduling/infrastructure/persistence/prisma/repositories/prisma-scheduling-persistence.spec.ts`
- `packages/core/src/scheduling/infrastructure/persistence/scheduling-performance-benchmark.spec.ts`

### Database Schema (`1`)

- `prisma/schema.prisma`

---

## 3. Untracked Files (`40`)

- **AI / LangGraph (`3`):** `apps/api/src/ai/agent/services/scheduling-slot-selection.resolver.ts`, `apps/api/src/ai/agent/__tests__/scheduling-slot-selection.resolver.spec.ts`, `apps/api/src/ai/agent/__tests__/scheduling-nl-slot-selection.workflow.spec.ts`
- **API Scheduling Recurrence (`12`):** `recurring-appointments.{correlation-http,flag-integration,idempotency-postgres}.integration.spec.ts`, `dto/{date-order.validator,generate-recurring-occurrences.dto,iana-timezone.validator,recurrence-command.mapper,recurrence-idempotency-header}.ts`, `filters/recurrence-http-error.mapper.ts`, `filters/__tests__/recurrence-http-error.mapper.spec.ts`, `observability/nestjs-recurrence-observability.adapter.ts`, `observability/__tests__/nestjs-recurrence-observability.adapter.spec.ts`
- **Core Scheduling Recurrence (`13`):** `application/recurrence/{edit-future-rollback.live.integration.spec,recurrence-application-error,recurrence-command-idempotency.spec,recurrence-error-propagation.spec,recurrence-lifecycle-remediation.spec,recurrence-lifecycle.live.integration.spec,recurrence-observability.port,recurrence-observability.spec}.ts`, `application/shared/recurrence-idempotency.port.ts`, `domain/exceptions/{duplicate-occurrence,idempotency.exceptions,recurrence-occurrence-conflict}.exception.ts`, `infrastructure/persistence/prisma/repositories/prisma-recurrence-idempotency.adapter.ts`
- **Prisma Migration (`1`):** `prisma/migrations/20261224000003_add_recurrence_command_idempotency/migration.sql`
- **Deployment & Local Verification (`4`):** `docker-compose.production.local.yml`, `docker-compose.production.verify.yml`, `infrastructure/scripts/generate-local-pg-tls.sh`, `docs/deployment/AI-OPTIONAL-PRO-05B.4.8.3.0.7-isolated-verification-runbook.md`
- **DEMO-05 Documentation (`6`):** `docs/demo/DEMO-05.{0,1,2,3,4.1,4.2}-*.md`
- **Release Audit (`1`):** `docs/release/` (this audit)
