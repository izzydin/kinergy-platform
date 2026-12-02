# KYNERGY — Technical Inventory & Repository Overview

## Executive Summary

Kynergy (`@kinergy-platform/source` v0.1.0) is a **Modular Monolith** built on **Nx 20.8.4** and **pnpm 11.17.0** workspaces, targeting **Node.js 24** and **TypeScript 5.7.3**. It comprises two primary applications—a **React 18 + Vite 5** SPA (`apps/web`) and a **NestJS 10 + Express** API (`apps/api`)—backed by **PostgreSQL 16 + pgvector** via **Prisma 6.19.3**, and an optional local-first AI RAG subsystem (**Kynergy Intelligence**) powered by **Ollama** (`qwen3:4b` and `bge-m3:latest`).

- **Total Direct Dependencies**: **84** (37 production `dependencies`, 47 `devDependencies`), all hoisted in the root `package.json`. Sub-package manifests (`modules/client/package.json`, `packages/core/package.json`) declare zero external dependencies.
- **Architectural Maturity**: Domain-Driven Design (DDD), Clean/Hexagonal Architecture, and structural CQRS are consistently applied across `packages/core`, `modules/client`, and `apps/api`, with **984 test files** and strict CI gates (`pnpm validate`).
- **Key Audit Findings**:
  - **Real vs. Simulated AI**: Semantic search (`pgvector` HNSW cosine), lexical search (`tsvector` GIN), document parsing (`unpdf`, `mammoth`, `marked`), Ollama LLM/embedding HTTP adapters, and PostgreSQL conversation persistence are **implemented in source**. However, AI is **disabled by default** (`AI_ENABLED=false`, `AI_LLM_PROVIDER=mock`, `AI_EMBEDDING_PROVIDER=mock`), and the cross-encoder reranker defaults to a **deterministic heuristic mock** (`LocalCrossEncoderRerankingAdapter` in `'mock'` mode).
  - **Dead/Redundant Dependencies**: `@nestjs/jwt` (`11.0.2`, Prod) has zero usage (`jsonwebtoken` is used instead); `@nx/devkit`, `@nx/nest`, `@nx/workspace`, `@typescript-eslint/eslint-plugin`, and `@typescript-eslint/parser` have zero direct references; `lint-staged` is configured but not invoked by Husky.
  - **Persistence Gaps**: `DefaultTherapistScheduleRepository` is an in-memory `Map` stub; `InMemoryConversationRepositoryAdapter` remains wired for legacy stateless RAG queries alongside the Prisma-backed `AiConversationModule`; PostgreSQL RLS is intentionally omitted in favor of application/SQL `tenant_id` predicates.

---

## 1. Repository Overview

### 1.1 Monorepo & Workspace Configuration

| Property                | Value                                                                                                             | Evidence                                                                                  |
| :---------------------- | :---------------------------------------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------- |
| **Monorepo Name**       | `@kinergy-platform/source` (`0.1.0`, `private: true`)                                                             | `package.json:2-4`                                                                        |
| **Package Manager**     | `pnpm@11.17.0` (`lockfileVersion: '9.0'`)                                                                         | `package.json:6`, `pnpm-lock.yaml`                                                        |
| **Build Orchestrator**  | `nx` (`^20.4.0` declared, `20.8.4` resolved)                                                                      | `nx.json`, `package.json:120`                                                             |
| **Node.js Requirement** | `24` (CI uses `node-version-file: .nvmrc`; Docker uses `node:24.12.0-bookworm-slim`)                              | `.nvmrc:1`, `.github/workflows/ci.yml`, `infrastructure/deployment/docker/Dockerfile.api` |
| **TypeScript**          | `~5.7.3` (`5.7.3` resolved), `strict: true`, `noUncheckedIndexedAccess: true`, `target: es2022`                   | `package.json:128`, `tsconfig.base.json:11,33-47`                                         |
| **Workspace Roots**     | `apps/*`, `libs/*`, `libs/*/*`, `packages/*`, `modules/*`, `modules/*/*`                                          | `pnpm-workspace.yaml:1-7`                                                                 |
| **Linting**             | ESLint `9.39.5` flat config (`@eslint/js`, `typescript-eslint`, `eslint-config-prettier`)                         | `eslint.config.js`                                                                        |
| **Formatting**          | Prettier `3.9.6` (`singleQuote: true`, `trailingComma: "all"`, `printWidth: 100`, `endOfLine: "lf"`)              | `.prettierrc`                                                                             |
| **Git Hooks & Commits** | Husky `9.1.7` (`pre-commit` -> `pnpm validate`; `commit-msg` -> `commitlint`) + `@commitlint/config-conventional` | `.husky/pre-commit`, `.husky/commit-msg`, `.commitlintrc.json`                            |

### 1.2 Applications & Shared Packages (10 Nx Projects)

| Project         | Path                  | Role                                                                                                                                                |
| :-------------- | :-------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------- |
| `api`           | `apps/api`            | NestJS 10 REST API, composition root, Auth/RBAC, Storage, AI orchestration, Domain controllers                                                      |
| `web`           | `apps/web`            | React 18 + Vite 5 SPA frontend                                                                                                                      |
| `client-domain` | `modules/client`      | Self-contained Client bounded context (Domain, Application, Prisma Infrastructure, NestJS Presentation + `ClientFacade`)                            |
| `core`          | `packages/core`       | Pure domain & application layers (`scheduling`, `gym`, `kinesiology`, `resources`, `sales`, `ai`) + `@kinergy-platform/core/server` Prisma adapters |
| `ui`            | `packages/ui`         | Design system tokens, Tailwind primitives (`cn`, `Slot`, `cva`), accessible Radix-based components                                                  |
| `config`        | `packages/config`     | Static shared app constants (`APP_NAME`, `DEFAULT_API_VERSION: 'v1'`, `SUPPORTED_LOCALES`)                                                          |
| `types`         | `packages/types`      | Shared utility TypeScript types (`Nullable`, `Optional`, `EntityId`, `Result`, `ThemeMode`)                                                         |
| `utils`         | `packages/utils`      | Shared helper functions (`formatDate`, `isNonEmptyString`)                                                                                          |
| `validation`    | `packages/validation` | `ValidationResult` helpers and `InputSanitizer`                                                                                                     |
| `testing`       | `packages/testing`    | Shared test builders, factories, fixtures, matchers, mocks, DB helpers                                                                              |
| _(empty)_       | `libs/`               | Contains only `.gitkeep` (no active libraries)                                                                                                      |

### 1.3 Build & Validation Commands (`package.json`)

- `pnpm validate`: `run-s format:check lint typecheck test build` (`package.json:23`)
- `pnpm test`: `run-s test:client-domain test:core test:ui test:web test:api` (`package.json:11`)
- `pnpm test:a11y`: `nx test ui --testFile="accessibility|contrast" && nx test web --testFile=accessibility` (`package.json:17`)
- `pnpm build`: `nx run-many -t build` (`package.json:10`)
- `pnpm lint`: `nx run-many -t lint` (`package.json:18`)
- `pnpm typecheck`: `tsc --noEmit -p tsconfig.base.json` (`package.json:22`)
- `pnpm prisma:generate` / `prisma:migrate` / `prisma:migrate:deploy` / `prisma:seed` (`package.json:26-30`)
- `pnpm dev:api` / `dev:web` (`package.json:31-32`)
- `pnpm docker:up` / `docker:down` / `demo:up` / `demo:down` / `demo:reset` (`package.json:33-37`)

### 1.4 Simplified Repository Tree

```text
kinergy-platform/
├── .github/workflows/ci.yml        # GitHub Actions CI pipeline
├── .husky/                         # pre-commit (pnpm validate) & commit-msg (commitlint)
├── apps/
│   ├── api/                        # NestJS 10 backend application
│   └── web/                        # React 18 + Vite 5 frontend SPA
├── docs/                           # ADRs, AI specs, architecture, security, testing docs
├── infrastructure/
│   ├── deployment/docker/          # Dockerfile.api, Dockerfile.web, nginx.conf
│   └── docker/                     # init-db.sql, init-staging-roles.sql, init-prod-roles.sql
├── libs/                           # Empty (.gitkeep)
├── modules/
│   └── client/                     # Client bounded context (@kinergy-platform/client-domain)
├── packages/
│   ├── config/                     # Shared static config
│   ├── core/                       # Core domain/application & /server Prisma adapters
│   ├── testing/                    # Shared test utilities & fixtures
│   ├── types/                      # Shared TS types
│   ├── ui/                         # Design system & Radix/Tailwind components
│   ├── utils/                      # Shared utilities
│   └── validation/                 # InputSanitizer & validation helpers
├── prisma/
│   ├── schema.prisma               # 29 models, 21 enums (PostgreSQL + pgvector)
│   ├── migrations/                 # 23 SQL migrations
│   └── seeds/                      # identity, demo-fixtures, sales seeds
├── scripts/                        # benchmark-vector-index.ts, reconciliation & verification scripts
├── docker-compose*.yml             # dev, demo, staging, production compose stacks
├── eslint.config.js                # ESLint 9 flat config
├── jest.preset.js                  # Root Jest preset
├── nx.json                         # Nx 20 workspace config
├── package.json                    # Hoisted root dependencies (84 total)
├── pnpm-lock.yaml                  # Lockfile v9.0
├── pnpm-workspace.yaml             # Workspace globs & allowBuilds
└── tsconfig.base.json              # Strict TS config & path aliases
```

---

## 2. Complete Dependency Inventory

All **84** direct dependencies are declared in root `package.json` and resolved in `pnpm-lock.yaml` (`lockfileVersion: '9.0'`).

### 2.1 Frontend Dependencies (14 Direct: 13 Prod, 1 Dev)

| Package                          | Declared   | Resolved  | Scope         | Usage Evidence & Status                                                                     |
| :------------------------------- | :--------- | :-------- | :------------ | :------------------------------------------------------------------------------------------ |
| `react`                          | `^18.3.1`  | `18.3.1`  | Direct / Prod | **VERIFIED**: 497 files (`apps/web/src/**`, `packages/ui/src/**`, `packages/testing/**`)    |
| `react-dom`                      | `^18.3.1`  | `18.3.1`  | Direct / Prod | **VERIFIED**: `apps/web/src/main.tsx`, portals in `sidebar.tsx`, `SlotInject.tsx`           |
| `react-router-dom`               | `^6.28.0`  | `6.30.4`  | Direct / Prod | **VERIFIED**: 274 files (`apps/web/src/app/routes/app-router.tsx`, `router-provider.tsx`)   |
| `@tanstack/react-query`          | `^5.62.0`  | `5.101.4` | Direct / Prod | **VERIFIED**: 250 files (`query-provider.tsx`, `query-client.factory.ts`, module hooks)     |
| `@tanstack/react-query-devtools` | `^5.101.4` | `5.101.4` | Direct / Dev  | **VERIFIED**: `apps/web/src/app/providers/query-provider.tsx` (dev-only)                    |
| `@tanstack/react-table`          | `^8.21.3`  | `8.21.3`  | Direct / Prod | **VERIFIED**: 22 files (`apps/web/src/shared/table/components/data-table.tsx`, list tables) |
| `@radix-ui/react-dialog`         | `^1.1.23`  | `1.1.23`  | Direct / Prod | **VERIFIED**: `packages/ui/src/components/overlay/dialog.tsx`                               |
| `@radix-ui/react-slot`           | `^1.3.3`   | `1.3.3`   | Direct / Prod | **VERIFIED**: `packages/ui/src/primitives/slot.tsx` (`asChild` polymorphism)                |
| `react-hook-form`                | `^7.54.0`  | `7.82.0`  | Direct / Prod | **VERIFIED**: 45 files (`apps/web/src/shared/forms/**`, module forms)                       |
| `@hookform/resolvers`            | `^3.9.1`   | `3.10.0`  | Direct / Prod | **VERIFIED**: 38 files (`@hookform/resolvers/zod` in `use-login-form.ts`, etc.)             |
| `lucide-react`                   | `^0.468.0` | `0.468.0` | Direct / Prod | **VERIFIED**: 210 files (`apps/web/src/**`, `packages/ui/src/**`)                           |
| `class-variance-authority`       | `^0.7.1`   | `0.7.1`   | Direct / Prod | **VERIFIED**: `packages/ui/src/primitives/variants.ts`                                      |
| `clsx`                           | `^2.1.1`   | `2.1.1`   | Direct / Prod | **VERIFIED**: `packages/ui/src/primitives/cn.ts`, `apps/web/src/shared/lib/utils.ts`        |
| `tailwind-merge`                 | `^2.6.0`   | `2.6.1`   | Direct / Prod | **VERIFIED**: `packages/ui/src/primitives/cn.ts`, `apps/web/src/shared/lib/utils.ts`        |

### 2.2 Backend Dependencies (19 Direct: 18 Prod, 1 Dev)

| Package                         | Declared    | Resolved   | Scope         | Usage Evidence & Status                                                                                           |
| :------------------------------ | :---------- | :--------- | :------------ | :---------------------------------------------------------------------------------------------------------------- |
| `@nestjs/common`                | `^10.4.15`  | `10.4.22`  | Direct / Prod | **VERIFIED**: 298 files in `apps/api/src/**`                                                                      |
| `@nestjs/core`                  | `^10.4.15`  | `10.4.22`  | Direct / Prod | **VERIFIED**: 43 files (`main.ts`, `app.module.ts`, `authorization.guard.ts`)                                     |
| `@nestjs/config`                | `^3.3.0`    | `3.3.0`    | Direct / Prod | **VERIFIED**: 21 files (`app.module.ts`, `app.config.ts`, `database.config.ts`)                                   |
| `@nestjs/platform-express`      | `^10.4.15`  | `10.4.22`  | Direct / Prod | **VERIFIED**: `ai-document.controller.ts` (`FileInterceptor`); wraps transitive `express@4.22.1` & `multer@2.0.2` |
| `@nestjs/swagger`               | `^8.1.1`    | `8.1.1`    | Direct / Prod | **VERIFIED**: 96 files (`main.ts`, controllers, DTOs)                                                             |
| `@nestjs/throttler`             | `^5.2.0`    | `5.2.0`    | Direct / Prod | **VERIFIED**: `apps/api/src/platform/rate-limiting/**`                                                            |
| `@nestjs/jwt`                   | `^11.0.2`   | `11.0.2`   | Direct / Prod | **DEAD / UNUSED**: Zero code/config imports (`jsonwebtoken` is used instead)                                      |
| `@prisma/client`                | `^6.3.1`    | `6.19.3`   | Direct / Prod | **VERIFIED**: 182 files across `apps/api/src/**`, `packages/core/src/**`, `modules/client/**`, `prisma/**`        |
| `prisma`                        | `^6.3.1`    | `6.19.3`   | Direct / Dev  | **VERIFIED**: CLI scripts (`postinstall`, `prisma:*`), CI, and `Prisma` namespace types                           |
| `argon2`                        | `^0.45.1`   | `0.45.1`   | Direct / Prod | **VERIFIED**: `apps/api/src/platform/identity/password/argon2-password-hasher.ts`                                 |
| `jsonwebtoken`                  | `^9.0.3`    | `9.0.3`    | Direct / Prod | **VERIFIED**: 18 files (`apps/api/src/platform/identity/tokens/jwt-token-factory.ts`, specs)                      |
| `class-validator`               | `^0.14.1`   | `0.14.4`   | Direct / Prod | **VERIFIED**: 50 files (DTOs + `GlobalSanitizationValidationPipe`)                                                |
| `class-transformer`             | `^0.5.1`    | `0.5.1`    | Direct / Prod | **VERIFIED**: 31 files (DTOs across `apps/api/src/**`)                                                            |
| `compression`                   | `^1.7.5`    | `1.8.1`    | Direct / Prod | **VERIFIED**: `apps/api/src/main.ts`                                                                              |
| `helmet`                        | `^8.0.0`    | `8.3.0`    | Direct / Prod | **VERIFIED**: `apps/api/src/main.ts`, `helmet-security.config.ts`                                                 |
| `@aws-sdk/client-s3`            | `^3.1161.0` | `3.1161.0` | Direct / Prod | **VERIFIED**: `apps/api/src/platform/storage/adapters/s3-storage.adapter.ts`                                      |
| `@aws-sdk/s3-request-presigner` | `^3.1161.0` | `3.1161.0` | Direct / Prod | **VERIFIED**: `apps/api/src/platform/storage/adapters/s3-storage.adapter.ts`                                      |
| `reflect-metadata`              | `^0.2.2`    | `0.2.2`    | Direct / Prod | **VERIFIED**: NestJS/class-transformer runtime + explicit imports in `payments-api.integration.spec.ts`           |
| `rxjs`                          | `^7.8.1`    | `7.8.2`    | Direct / Prod | **VERIFIED (Peer)**: Zero direct imports; required peer dependency of NestJS                                      |

### 2.3 AI & Document Parsing Dependencies (3 Direct Prod)

| Package   | Declared  | Resolved | Scope         | Usage Evidence & Status                                                     |
| :-------- | :-------- | :------- | :------------ | :-------------------------------------------------------------------------- |
| `unpdf`   | `^2.2.1`  | `2.2.1`  | Direct / Prod | **VERIFIED**: `apps/api/src/ai/adapters/parsers/pdf-parser.adapter.ts`      |
| `mammoth` | `^1.13.0` | `1.13.0` | Direct / Prod | **VERIFIED**: `apps/api/src/ai/adapters/parsers/docx-parser.adapter.ts`     |
| `marked`  | `^18.2.1` | `18.2.1` | Direct / Prod | **VERIFIED**: `apps/api/src/ai/adapters/parsers/markdown-parser.adapter.ts` |

_(Note: No `ollama`, `langchain`, `openai`, or standalone vector DB npm packages are installed. Ollama is invoked via native `fetch`, and pgvector is queried via Prisma `$queryRawUnsafe`.)_

### 2.4 Shared Utilities (2 Direct Prod)

| Package | Declared  | Resolved  | Scope         | Usage Evidence & Status                                                                                                 |
| :------ | :-------- | :-------- | :------------ | :---------------------------------------------------------------------------------------------------------------------- |
| `zod`   | `^3.24.1` | `3.25.76` | Direct / Prod | **VERIFIED**: 36 files across `apps/api/src/**` (env, scheduling, admin) and `apps/web/src/**` (env, forms, AI schemas) |
| `tslib` | `^2.8.1`  | `2.8.1`   | Direct / Prod | **VERIFIED (Compiler)**: Zero direct imports; emitted by TypeScript `"importHelpers": true`                             |

### 2.5 Testing Dependencies (10 Direct Dev)

| Package                     | Declared   | Resolved  | Scope        | Usage Evidence & Status                                                                       |
| :-------------------------- | :--------- | :-------- | :----------- | :-------------------------------------------------------------------------------------------- |
| `jest`                      | `^29.7.0`  | `29.7.0`  | Direct / Dev | **VERIFIED**: 5 Jest project configs + 70+ spec files                                         |
| `ts-jest`                   | `^29.2.5`  | `29.4.12` | Direct / Dev | **VERIFIED**: All 5 `jest.config.*` files                                                     |
| `jest-environment-jsdom`    | `^30.4.1`  | `30.4.1`  | Direct / Dev | **VERIFIED**: `apps/web/jest.config.ts`, `packages/ui/jest.config.ts`                         |
| `jsdom`                     | `^30.0.1`  | `30.0.1`  | Direct / Dev | **VERIFIED**: `jest.config.ts` + 12+ spec files                                               |
| `@testing-library/react`    | `^16.3.2`  | `16.3.2`  | Direct / Dev | **VERIFIED**: 248 frontend test files                                                         |
| `@testing-library/jest-dom` | `^7.0.0`   | `7.0.0`   | Direct / Dev | **VERIFIED**: 226 frontend test files                                                         |
| `jest-axe`                  | `^11.0.0`  | `11.0.0`  | Direct / Dev | **VERIFIED**: 14 accessibility test files (`pnpm test:a11y`)                                  |
| `@nestjs/testing`           | `^10.4.15` | `10.4.22` | Direct / Dev | **VERIFIED**: 83 backend test files                                                           |
| `supertest`                 | `^7.2.2`   | `7.2.2`   | Direct / Dev | **VERIFIED**: 30 backend integration/e2e test files                                           |
| `msw`                       | `^2.15.0`  | `2.15.0`  | Direct / Dev | **VERIFIED (Dev Browser Only)**: `apps/web/src/test/mocks/**` (unused in Jest due to ESM/CJS) |

### 2.6 Build Tooling, Linting & TypeScript Types (31 Direct Dev)

| Package                            | Declared   | Resolved  | Scope        | Usage Evidence & Status                                                              |
| :--------------------------------- | :--------- | :-------- | :----------- | :----------------------------------------------------------------------------------- |
| `typescript`                       | `~5.7.3`   | `5.7.3`   | Direct / Dev | **VERIFIED**: `typecheck` script, `tsconfig*.json`                                   |
| `ts-node`                          | `^10.9.2`  | `10.9.2`  | Direct / Dev | **VERIFIED**: `prisma.seed` (`ts-node prisma/seed.ts`)                               |
| `vite`                             | `^5.4.11`  | `5.4.21`  | Direct / Dev | **VERIFIED**: `apps/web/vite.config.ts`                                              |
| `@vitejs/plugin-react`             | `^4.3.4`   | `4.7.0`   | Direct / Dev | **VERIFIED**: `apps/web/vite.config.ts`                                              |
| `tailwindcss`                      | `^3.4.17`  | `3.4.19`  | Direct / Dev | **VERIFIED**: `apps/web/tailwind.config.js`, `postcss.config.js`                     |
| `postcss`                          | `^8.4.49`  | `8.5.22`  | Direct / Dev | **VERIFIED**: `apps/web/postcss.config.js`                                           |
| `autoprefixer`                     | `^10.4.20` | `10.5.4`  | Direct / Dev | **VERIFIED**: `apps/web/postcss.config.js`                                           |
| `nx`                               | `^20.4.0`  | `20.8.4`  | Direct / Dev | **VERIFIED**: `nx.json`, `package.json` scripts                                      |
| `@nx/eslint`                       | `^20.4.0`  | `20.8.4`  | Direct / Dev | **VERIFIED**: 10 `project.json` files                                                |
| `@nx/jest`                         | `^20.4.0`  | `20.8.4`  | Direct / Dev | **VERIFIED**: `jest.preset.js`, 5 `project.json` files                               |
| `@nx/js`                           | `^20.4.0`  | `20.8.4`  | Direct / Dev | **VERIFIED**: 9 `project.json` files                                                 |
| `@nx/vite`                         | `^20.4.0`  | `20.8.4`  | Direct / Dev | **VERIFIED**: `apps/web/project.json`                                                |
| `@nx/devkit`                       | `^20.4.0`  | `20.8.4`  | Direct / Dev | **DEAD / UNUSED**: Zero direct code/config references                                |
| `@nx/nest`                         | `^20.4.0`  | `20.8.4`  | Direct / Dev | **DEAD / UNUSED**: Zero direct code/config references (`apps/api` uses `@nx/js:tsc`) |
| `@nx/workspace`                    | `^20.4.0`  | `20.8.4`  | Direct / Dev | **DEAD / UNUSED**: Zero direct code/config references                                |
| `eslint`                           | `^9.20.1`  | `9.39.5`  | Direct / Dev | **VERIFIED**: `eslint.config.js`                                                     |
| `@eslint/js`                       | `^10.0.1`  | `10.0.1`  | Direct / Dev | **VERIFIED**: `eslint.config.js`                                                     |
| `typescript-eslint`                | `^8.24.0`  | `8.65.0`  | Direct / Dev | **VERIFIED**: `eslint.config.js`                                                     |
| `eslint-config-prettier`           | `^10.0.1`  | `10.1.8`  | Direct / Dev | **VERIFIED**: `eslint.config.js`                                                     |
| `@typescript-eslint/eslint-plugin` | `^8.24.0`  | `8.65.0`  | Direct / Dev | **REDUNDANT / UNUSED**: Zero direct imports (bundled by `typescript-eslint` v8)      |
| `@typescript-eslint/parser`        | `^8.24.0`  | `8.65.0`  | Direct / Dev | **REDUNDANT / UNUSED**: Zero direct imports (bundled by `typescript-eslint` v8)      |
| `prettier`                         | `^3.4.2`   | `3.9.6`   | Direct / Dev | **VERIFIED**: `format`, `format:check`, `lint-staged.config.js`                      |
| `@types/compression`               | `^1.7.5`   | `1.8.1`   | Direct / Dev | **VERIFIED**: Ambient types for `compression`                                        |
| `@types/express`                   | `^5.0.0`   | `5.0.6`   | Direct / Dev | **VERIFIED (Version Skew)**: Ambient types v5 vs transitive `express@4.22.1`         |
| `@types/jest`                      | `^29.5.14` | `29.5.14` | Direct / Dev | **VERIFIED**: Ambient Jest globals                                                   |
| `@types/jest-axe`                  | `^3.5.9`   | `3.5.9`   | Direct / Dev | **VERIFIED**: Ambient `jest-axe` types                                               |
| `@types/jsonwebtoken`              | `^9.0.10`  | `9.0.10`  | Direct / Dev | **VERIFIED**: Ambient `jsonwebtoken` types                                           |
| `@types/node`                      | `^22.13.4` | `22.20.1` | Direct / Dev | **VERIFIED**: Ambient Node.js types                                                  |
| `@types/react`                     | `^18.3.18` | `18.3.31` | Direct / Dev | **VERIFIED**: Ambient React 18 types                                                 |
| `@types/react-dom`                 | `^18.3.5`  | `18.3.7`  | Direct / Dev | **VERIFIED**: Ambient React DOM 18 types                                             |
| `@types/supertest`                 | `^7.2.1`   | `7.2.1`   | Direct / Dev | **VERIFIED**: Ambient Supertest types                                                |

### 2.7 DevOps & Infrastructure Tooling (5 Direct Dev)

| Package                           | Declared  | Resolved | Scope        | Usage Evidence & Status                                                                           |
| :-------------------------------- | :-------- | :------- | :----------- | :------------------------------------------------------------------------------------------------ |
| `husky`                           | `^9.1.7`  | `9.1.7`  | Direct / Dev | **VERIFIED**: `package.json` (`prepare`), `.husky/*`                                              |
| `@commitlint/cli`                 | `^19.7.1` | `19.8.1` | Direct / Dev | **VERIFIED**: `.husky/commit-msg`                                                                 |
| `@commitlint/config-conventional` | `^19.6.0` | `19.8.1` | Direct / Dev | **VERIFIED**: `.commitlintrc.json`                                                                |
| `lint-staged`                     | `^15.4.3` | `15.5.2` | Direct / Dev | **UNUSED IN HOOKS**: `lint-staged.config.js` exists, but `.husky/pre-commit` runs `pnpm validate` |
| `npm-run-all2`                    | `^9.0.2`  | `9.0.2`  | Direct / Dev | **VERIFIED**: `run-s` in `test` and `validate` scripts                                            |

### 2.8 Notable Absent / Custom-Implemented Technologies

- **HTTP Client (Frontend)**: Custom `fetch` wrapper (`apps/web/src/shared/api/http-client.ts`). `axios@1.18.1` is only a transitive dependency in `pnpm-lock.yaml`.
- **Charts & Date Libraries**: None installed (uses native `Date` and `Intl.DateTimeFormat`).
- **Passport / Fastify / BullMQ / Playwright**: None installed. Uses custom NestJS guards, Express, in-process polling workers, and Supertest.
