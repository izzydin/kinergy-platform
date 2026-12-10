---
trigger: model_decision
description: 'Apply when designing features, adding or refactoring bounded contexts, modifying cross-module dependencies, creating ADRs, or working in packages/core or modules/client.'
---

# Architecture & Monorepo Boundaries

## Nx Monorepo Layout

Workspace packages are declared in `pnpm-workspace.yaml` (`apps/*`, `libs/*`, `packages/*`, `modules/*`):

- **Applications:**
  - `apps/api` (`api`) — NestJS 10 backend (`@nx/js:tsc`).
  - `apps/web` (`web`) — React 18 + Vite SPA (`@nx/vite:build`).
- **Domain & Shared Packages (`tsconfig.base.json` path aliases):**
  - `@kinergy-platform/core` (`packages/core/src/index.ts`) and `@kinergy-platform/core/server` (`packages/core/src/server.ts`) — Core domain models, ports, use cases, and server persistence adapters.
  - `@kinergy-platform/client-domain` (`modules/client/index.ts`) — Client Management bounded context.
  - `@kinergy-platform/ui` (`packages/ui/src/index.ts`) — Shared UI primitives.
  - `@kinergy-platform/types`, `@kinergy-platform/utils`, `@kinergy-platform/config`, `@kinergy-platform/validation`, `@kinergy-platform/testing`.

## Bounded Contexts

Keep domain models, use cases, and persistence mappings isolated per bounded context:

- **Identity (IAM):** `apps/api/src/platform/identity/` (`User`, `Role`, `Permission`, `RefreshToken`).
- **Client Management:** `modules/client/` (`Client`, `ClientTimelineEntry`, `ClientFacade` / `IClientFacade`).
- **Scheduling:** `packages/core/src/scheduling/` + `apps/api/src/scheduling/` (`Appointment`, `RecurrenceSeries`, `Room`).
- **Kinesiology:** `packages/core/src/kinesiology/` + `apps/api/src/kinesiology/` (`TreatmentSession`, SOAP notes).
- **Gym Management:** `packages/core/src/gym/` + `apps/api/src/gym/` (`Membership`, `MembershipPlan`, `AttendanceRecord`).
- **Resources Management:** `packages/core/src/resources/` + `apps/api/src/resources/` (`InventoryItem`, `StockMovement`, `FixedAsset`).
- **Sales & Payments:** `packages/core/src/sales/` + `apps/api/src/sales/` (`Sale`, `Payment`, `Receipt`; integer-cent `Money`, never floats).
- **Kinergy Intelligence (AI/RAG):** `packages/core/src/ai/` + `apps/api/src/ai/` + `apps/web/src/modules/intelligence/`.

## Dependency & Layer Rules

- **Inward Flow:** `Infrastructure -> Presentation -> Application -> Domain`.
- **Domain Purity:** Domain entities, value objects, and domain services in `packages/core` and `modules/client` MUST NOT import NestJS, Express, React, or Prisma.
- **Public Interfaces:** Consume packages only via their barrel exports (`index.ts` or `server.ts`); never deep-import internal files across package boundaries.
- **Cross-Context Integration:** Reference external aggregates by scalar ID (e.g., `clientId`, `roomId`) or via explicit application ports/facades (e.g., `IClientFacade`, `CrossDomainCommercialIntegration`).

## Architectural Decision Records (ADRs)

- Record significant architectural decisions in `docs/adr/` (or domain ADR hubs like `docs/architecture/resources/adr/` and `docs/ai/AI-01-ADRS/`) using the established numbered format (`docs/adr/0001-record-architecture-decisions.md`).
- **Source-of-Truth Priority:** Executable code/config > ADRs > Architecture docs > Agent rules.
