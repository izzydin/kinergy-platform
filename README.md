# Kinergy Platform

**Multi-tenant health, wellness, kinesiology, and gym operations platform with a local-first, security-hardened Retrieval-Augmented Generation (RAG) knowledge assistant (_Kinergy Intelligence_).**

![License](https://img.shields.io/badge/license-MIT-blue.svg)
![TypeScript](https://img.shields.io/badge/TypeScript-5.7-3178C6.svg)
![Node.js](https://img.shields.io/badge/Node.js-24%20LTS-339933.svg)
![NestJS](https://img.shields.io/badge/NestJS-10.4-E0234E.svg)
![React](https://img.shields.io/badge/React-18.3-61DAFB.svg)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-16%20%2B%20pgvector-4169E1.svg)
![Nx](https://img.shields.io/badge/Monorepo-Nx%2020-143055.svg)

Kinergy combines full-stack enterprise domain engineering—covering clinical kinesiology workflows, appointment scheduling, gym memberships, inventory, and sales—with an auditable, tenant-isolated RAG pipeline powered by PostgreSQL `pgvector`, Ollama, `bge-m3`, and `qwen3:4b`.

---

## About the Project

Health and wellness clinics that operate both clinical kinesiology services and gym facilities rely on tightly coupled operational workflows: client intake, therapist scheduling, clinical treatment sessions, facility/equipment allocation, retail/membership billing, and internal clinical or operational SOPs.

Kinergy is engineered as a modular, multi-tenant Nx monorepo that unifies these operational domains on a strict **Clean Architecture / Domain-Driven Design (DDD)** backend and a **React + TypeScript** frontend. Alongside core business operations, **Kinergy Intelligence** enables clinical staff, trainers, and management to query internal protocols, clinical manuals, and operational documentation in natural language with verified citations—while keeping document storage, vector embeddings, and LLM inference local and strictly governed by server-side RBAC and tenant boundaries.

---

## Key Capabilities

### Core Operational Domains (Implemented)

| Domain                                | Capabilities                                                                                                                                          | Implementation Scope                                                                                    |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| **Identity & Access Control**         | JWT access/refresh tokens, Argon2 password hashing, token-version invalidation, RBAC (`@Roles`, `@RequirePermissions`), user lifecycle administration | Backend + Frontend (`apps/api/src/platform/identity`, `apps/web/src/modules/auth`, `identity`)          |
| **Client Management**                 | Client profiles, medical/training history, timeline tracking, archiving and restoration                                                               | Shared domain module (`modules/client`) + Backend + Frontend (`apps/web/src/modules/client`)            |
| **Scheduling**                        | Therapist schedules, room availability, appointment booking wizard, recurrence series, conflict checks                                                | Core domain (`packages/core/src/scheduling`) + Backend + Frontend (`apps/web/src/modules/scheduling`)   |
| **Kinesiology**                       | Treatment session workspace, SOAP clinical notes, session completion, integration with billing                                                        | Core domain (`packages/core/src/kinesiology`) + Backend + Frontend (`apps/web/src/modules/kinesiology`) |
| **Gym & Trainer Operations**          | Membership plans, active/frozen/unfrozen memberships, attendance tracking, trainer dashboard                                                          | Core domain (`packages/core/src/gym`) + Backend + Frontend (`apps/web/src/modules/gym`)                 |
| **Resources & Inventory**             | Facility rooms, fixed assets with history events, inventory items, stock movements, low-stock alerts                                                  | Core domain (`packages/core/src/resources`) + Backend + Frontend (`apps/web/src/modules/resources`)     |
| **Sales, Payments & Receipts**        | Multi-item sales, cash/card payment lifecycle, receipt issuance and reprinting, sales audit hooks                                                     | Core domain (`packages/core/src/sales`) + Backend + Frontend (`apps/web/src/modules/sales`)             |
| **Operational Dashboards & Settings** | Role-aware overview dashboards, general/security settings UI                                                                                          | Frontend (`apps/web/src/modules/dashboard`, `settings`)                                                 |

### Kinergy Intelligence (Implemented)

- **Knowledge Document Management:** Multipart upload (PDF, DOCX, Markdown, Plain Text up to 10 MB), versioned documents, visibility scoping (`ALL_STAFF`, `CLINICAL_STAFF`, `MANAGEMENT`), soft-delete/restore, and authorized binary preview/download.
- **Asynchronous Ingestion Pipeline:** Staged `UPLOADED -> VALIDATING -> PROCESSING -> INDEXING -> READY` job lifecycle with retry/backoff, cancellation, and reprocessing.
- **Grounded RAG Q&A & Persistent Conversations:** Multi-turn conversation threads, persisted generation turns with lease recovery, inline source citations, and privileged Owner audit inspection.

---

## Architecture and Engineering Principles

Kinergy enforces a strict separation between framework-agnostic business logic (`packages/core`, `modules/client`), HTTP/worker orchestration (`apps/api`), and presentation (`apps/web`).

```mermaid
flowchart TB
    Web["Presentation: apps/web (React 18 + Vite)"] -->|HTTPS /api/v1| Nginx["Reverse Proxy: Nginx Unprivileged"]
    Nginx -->|HTTP :3000| Api["API & Workers: apps/api (NestJS 10)"]
    Api -->|Depends on ports| Core["Domain & Application: packages/core + modules/client"]
    Api -->|Implements outbound ports| Prisma["Persistence: PostgreSQL 16 + pgvector (Prisma 6)"]
    Api -->|Adapter ports| Storage["Storage: Local FS or S3-Compatible"]
    Api -->|Adapter ports| Ollama["Local AI Runtime: Ollama (Qwen 3 4B + BGE-M3)"]
```

### Core Architectural Principles

- **Clean & Hexagonal Architecture:** Domain entities, value objects, domain exceptions, and inbound/outbound ports live in `packages/core` and `modules/client` with zero NestJS or Prisma imports in the domain layer.
- **Domain-Driven Design & Bounded Contexts:** Business domains (`scheduling`, `kinesiology`, `gym`, `resources`, `sales`, `ai`, `client`) are modeled as isolated bounded contexts with explicit aggregate roots and repository ports.
- **Dependency Inversion:** Infrastructure adapters (`Prisma*Repository`, `OllamaLLMAdapter`, `OllamaEmbeddingAdapter`, `LocalStorageAdapter`, `S3StorageAdapter`) implement outbound ports exported separately via `@kinergy-platform/core/server`.
- **Strict TypeScript:** `strict: true` is enforced workspace-wide; unsafe `any` usage is disallowed by ESLint.
- **Thin Controllers & Use-Case Orchestration:** NestJS controllers validate transport DTOs, resolve server-side identity (`AuthenticationGuard`, `AuthorizationGuard`), and delegate to application use cases.

---

## Kinergy Intelligence — RAG-Powered Knowledge Assistant

Kinergy Intelligence is built as a security-first, local-first RAG subsystem rather than a thin wrapper around a remote LLM API. Keeping clinical SOPs and internal facility documents inside PostgreSQL `pgvector` and running inference locally via Ollama eliminates third-party model data egress while maintaining deterministic authorization, provenance, and failure handling.

```mermaid
flowchart LR
    Upload["Document Upload (PDF/DOCX/MD/TXT)"] --> Validate["Magic-Byte, Size & Risk Validation"]
    Validate --> Chunk["Structure-Aware Chunking (400-500 tokens, 60 overlap)"]
    Chunk --> Embed["BGE-M3 Embeddings (1024-dim) via Ollama"]
    Embed --> Store["PostgreSQL: knowledge_chunks + pgvector + FTS GIN"]
    Query["Authorized User Query"] --> PreAuth["Tenant + Visibility Scope Filter"]
    PreAuth --> Hybrid["Semantic (pgvector) + Lexical (FTS) + RRF (k=60)"]
    Hybrid --> Context["Bounded Context Assembly + Prompt Isolation"]
    Context --> LLM["Local Qwen 3 4B via Ollama (20s timeout, circuit breaker)"]
    LLM --> Cite["Grounded Answer + Citation & Provenance Verification"]
```

### How the Pipeline Works

1. **Document Ingestion & Validation:**
   - Accepts `application/pdf` (`unpdf`), `DOCX` (`mammoth`), `text/markdown`, and `text/plain` up to 10 MB (`maxDocumentSizeBytes`).
   - Validates MIME signatures, calculates SHA-256 checksums for deduplication, isolates parser execution, and triggers compensating storage cleanup if database persistence fails.
2. **Structure-Aware Chunking & Provenance:**
   - Splits extracted blocks using a `structure-aware` strategy targeting **450 tokens** (`minimumChunkTokens: 400`, `maximumChunkTokens: 500`) with **60-token overlap**, preserving heading paths, page numbers, and sequence numbers for exact citation traceability.
3. **Embedding Generation & Index Generations:**
   - Uses `bge-m3:latest` via `OllamaEmbeddingAdapter` to produce **1024-dimensional** dense vectors stored in PostgreSQL `pgvector` (`document_embeddings`) alongside `index_generations` for zero-downtime re-indexing.
4. **Hybrid Retrieval & Reciprocal Rank Fusion (RRF):**
   - Supports `SEMANTIC` (pgvector cosine distance), `KEYWORD` (PostgreSQL full-text search with GIN index on `knowledge_chunks.tsv`), and `HYBRID` modes, fusing candidate lists via **Reciprocal Rank Fusion** (`retrievalRrfConstant: 60`, `retrievalDefaultTopK: 5`).
   - Includes a cross-encoder reranking port (`retrievalRerankerEnabled: false` by default, configurable for HTTP/TEI endpoints).
5. **Local Generation, Resilience & Grounded Citations:**
   - Synthesizes answers locally via `OllamaLLMAdapter` using `qwen3:4b` with strict stage budgets (`retrievalTimeoutMs: 5000`, `contextBuilderTimeoutMs: 1000`, `generationTimeoutMs: 20000`), bounded retries, and a 3-failure circuit breaker.
   - Abstains cleanly when authorized evidence is insufficient; validates model-emitted citations strictly against the retrieved authorized chunk set (`CitationValidatorService`) and serves previews via short-lived HMAC-signed tokens (`PreviewTokenService`).
6. **Conversation Persistence & Worker Recovery:**
   - Conversations, turns, messages, citations, and feedback are persisted in PostgreSQL. `AiTurnGenerationWorker` recovers interrupted `PENDING` or expired-lease `STREAMING` turns while rehydrating active user roles and permissions from the database.
7. **Defense-in-Depth Security:**
   - **Pre-Retrieval Authorization:** Every vector and lexical query requires `tenantId` and enforces `allowedVisibilityScopes` fail-closed (`AND 1 = 0` when empty).
   - **Prompt Injection & Read-Only Orchestration:** System instructions are isolated from untrusted retrieved text; `ToolExecutionPolicyGuard` blocks autonomous tool execution, and `StructuredOutputValidatorService` validates model output before rendering (`marked` + sanitization).
   - **Auditability:** Document lifecycle events, retrieval/conversation denials, and background worker outcomes are recorded in an append-only `security_audit_events` PostgreSQL table (`SecurityAuditService`).

_Note on Scope:_ Kinergy Intelligence intentionally does **not** implement autonomous multi-step agents, arbitrary tool execution, or model fine-tuning.

---

## Technology Stack

| Layer                      | Technologies & Verified Versions                                                                                                                                                                                                                                                              | Role in Kinergy                                                                                                      |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| **Backend**                | Node.js `24` (`.nvmrc`), TypeScript `~5.7.3`, NestJS `^10.4.15`, `zod` `^3.24.1`, `class-validator` `^0.14.1`, `jsonwebtoken` `^9.0.3`, `argon2` `^0.45.1`, `@nestjs/swagger` `^8.1.1`, `@nestjs/throttler` `^5.2.0`, `helmet` `^8.0.0`                                                       | Modular REST API, JWT/RBAC guards, Zod env validation, Swagger docs (non-prod), rate limiting, security headers      |
| **Frontend**               | React `^18.3.1`, Vite `^5.4.11`, React Router `^6.28.0`, TanStack Query `^5.62.0`, TanStack Table `^8.21.3`, React Hook Form `^7.54.0`, Tailwind CSS `^3.4.17`, Radix UI (`@radix-ui/react-dialog` `^1.1.23`, `@radix-ui/react-slot` `^1.3.3`), `lucide-react` `^0.468.0`, `marked` `^18.2.1` | SPA presentation layer, server-state caching, accessible UI primitives (`packages/ui`), sanitized markdown rendering |
| **Database & Persistence** | PostgreSQL `16`, `pgvector` (`pgvector/pgvector:pg16`), Prisma `^6.3.1` (`@prisma/client`), AWS SDK S3 (`@aws-sdk/client-s3` `^3.1161.0`)                                                                                                                                                     | Multi-tenant relational storage, `vector(1024)` similarity search, GIN full-text search, local/S3 document storage   |
| **AI & RAG**               | Ollama (`ollama/ollama:0.5.7` in prod Compose), `qwen3:4b` (LLM), `bge-m3:latest` (1024-dim embeddings), `unpdf` `^2.2.1`, `mammoth` `^1.13.0`                                                                                                                                                | Local LLM inference, dense embeddings, PDF/DOCX text extraction, hybrid RRF retrieval                                |
| **Infrastructure**         | Docker, Docker Compose, Nginx (`nginxinc/nginx-unprivileged:1.27-alpine-slim`), GitHub Actions                                                                                                                                                                                                | Multi-stage non-root containers, reverse proxy (`/api` gateway), internal-only AI networking                         |
| **Testing & Quality**      | Jest `^29.7.0`, Supertest `^7.2.2`, Testing Library (`@testing-library/react` `^16.3.2`), `jest-axe` `^11.0.0`, MSW `^2.15.0`, ESLint `^9.20.1`, Prettier `^3.4.2`                                                                                                                            | Unit, integration, contract, API E2E, and WCAG 2.2 AA accessibility/contrast verification                            |
| **Development Tooling**    | Nx `^20.4.0`, pnpm `11.17.0`, Husky `^9.1.7`, Commitlint `^19.7.1`, `lint-staged` `^15.4.3`                                                                                                                                                                                                   | Monorepo task orchestration/caching, git hooks, Conventional Commits                                                 |

---

## Security and Engineering Quality

- **Authentication & RBAC:** Short-lived JWT access tokens (`15m` default) + refresh token rotation with replay detection (`RefreshTokenReplayDetected`), Argon2 password hashing, and server-side `AuthenticationGuard` + `AuthorizationGuard`.
- **Tenant & Resource Isolation:** Multi-tenant isolation enforced in both Prisma queries and raw `pgvector` / full-text SQL queries; cross-tenant lookups fail closed with anti-enumeration `404` responses.
- **Secrets & Infrastructure Hardening:** Fail-closed `validateEnv` (`apps/api/src/config/env.validation.ts`) rejects placeholder JWT secrets, default DB passwords, wildcard CORS, and non-loopback `http://` Ollama URLs in production. Production Compose isolates `ollama` onto an `internal: true` bridge network, removes host DB/API port publishing, enforces non-root containers (`node`, `nginx`) with `cap_drop: ALL`, `no-new-privileges:true`, `read_only: true`, and connects as DML-only `kinergy_app`.
- **Append-Only Security Audit Trail:** `security_audit_events` records document lifecycle mutations, retrieval/conversation denials, and background worker outcomes with `correlationId` propagation, allowlisted metadata (no prompts, document text, or tokens), and `Owner`-only read access (`GET /api/v1/security/audit-events`).
- **CI Quality Gates:** GitHub Actions (`.github/workflows/ci.yml`) validates Docker Compose configurations, deploys dev + least-privilege staging migrations, runs WCAG accessibility gates (`pnpm test:a11y`), and executes `pnpm validate`.

---

## Repository Structure

```text
kinergy-platform/
├── apps/
│   ├── api/                        # NestJS 10 REST API, guards, AI controllers, background workers
│   └── web/                        # React 18 + Vite SPA organized by feature modules
├── modules/
│   └── client/                     # Client bounded context (@kinergy-platform/client-domain)
├── packages/
│   ├── config/                     # Shared ESLint/workspace configuration helpers
│   ├── core/                       # Framework-agnostic DDD domains, ports, & Prisma repositories
│   ├── testing/                    # Shared test utilities, mocks, and factories
│   ├── types/                      # Shared TypeScript contracts
│   ├── ui/                         # Accessible design-system primitives (Tailwind + Radix UI)
│   ├── utils/                      # Shared utility helpers
│   └── validation/                 # Shared input sanitization & validation helpers
├── prisma/
│   ├── schema.prisma               # Relational + pgvector + security audit data model
│   ├── migrations/                 # Versioned SQL migrations
│   └── seeds/                      # Development and demo seed scripts
├── infrastructure/
│   ├── deployment/docker/          # Multi-stage Dockerfile.api, Dockerfile.web, nginx.conf
│   ├── docker/                     # PostgreSQL init scripts & least-privilege role setup
│   └── scripts/                    # Operational infrastructure scripts
├── docs/                           # Architecture, ADRs, AI security reports, API & setup guides
├── docker-compose.yml              # Local dev PostgreSQL (pgvector) + Adminer/pgAdmin (127.0.0.1)
├── docker-compose.demo.yml         # Local 3-tier demo stack (127.0.0.1)
├── docker-compose.staging.yml      # Staging verification stack with kinergy_app role (127.0.0.1)
├── docker-compose.production.yml   # Hardened production stack with internal AI network
└── .github/workflows/ci.yml        # CI pipeline
```

---

## Local Development

### Prerequisites

- **Node.js `24`** (`.nvmrc`) and **pnpm `11.17.0`**
- **Docker** & **Docker Compose** (for PostgreSQL 16 + `pgvector`)
- **Ollama** (optional; required only when `AI_ENABLED=true` with `AI_LLM_PROVIDER=ollama`)

### Setup & Run

```bash
# 1. Install dependencies (also runs prisma generate via postinstall)
pnpm install --frozen-lockfile

# 2. Configure local environment variables
cp .env.example .env

# 3. Start PostgreSQL + pgvector container
pnpm docker:up

# 4. Apply database migrations and seed initial data
pnpm prisma:migrate:deploy
pnpm prisma:seed

# 5. Start backend API and frontend web dev servers (separate terminals)
pnpm dev:api
pnpm dev:web
```

### Optional: Local AI (Ollama)

To enable live local RAG inference instead of the default `mock` providers:

```bash
ollama pull qwen3:4b
ollama pull bge-m3:latest
# Set AI_ENABLED=true, AI_LLM_PROVIDER=ollama, AI_EMBEDDING_PROVIDER=ollama in .env
```

### Quality & Validation Commands

```bash
pnpm format:check     # Check Prettier formatting
pnpm lint             # Lint all 10 workspace projects
pnpm typecheck        # TypeScript strict check across monorepo
pnpm test             # Run unit & integration test suites
pnpm test:a11y        # Run WCAG 2.2 AA accessibility & contrast tests
pnpm build            # Build all apps and packages
pnpm validate         # Run format:check, lint, typecheck, test, and build
```

---

## Project Status and Roadmap

- **Implemented:** Multi-tenant NestJS API and React SPA across Identity/RBAC, Client, Scheduling, Kinesiology, Gym, Resources, Sales/Payments, and **Kinergy Intelligence** (ingestion, chunking, `bge-m3` + `pgvector` + FTS + RRF hybrid retrieval, `qwen3:4b` generation, citations, conversation persistence, and `AI-10.1`–`AI-10.7` security & audit controls).
- **In Progress / Known Limitations:**
  - Automated 90-day audit retention archival/purge scheduling is designed (`AI-10.7`) and awaits legal retention sign-off before activation.
  - One pre-existing Kinesiology commercial-checkout E2E assertion (`apps/api/src/kinesiology/__tests__/kinesiology-business-journey-acceptance.e2e.spec.ts:1885`) currently requires alignment (`409` vs `422`).
- **Planned / Deployment Prerequisites:**
  - Live cloud production deployment requires provisioning runtime secrets (`JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET`, `AI_PREVIEW_TOKEN_SECRET`, `DATABASE_URL` with `DATABASE_SSL=true`, `CORS_ORIGINS`), upstream TLS termination, and CI/registry container image CVE scanning (`trivy`).

---

## Documentation and Contribution

- [Master Documentation Index](docs/README.md)
- [Getting Started Guide](docs/getting-started/README.md)
- [Architecture & DDD Guides](docs/architecture/README.md)
- [Architectural Decision Records (ADRs)](docs/adr/README.md)
- [API Reference Guide](docs/api/README.md)
- [Environment Configuration Reference](docs/configuration/README.md)
- [Security Specifications](docs/security/README.md) & [AI-10.7 Final Security Acceptance](docs/ai/security/AI-10.7-FINAL-ACCEPTANCE.md)
- [Testing Strategy & Quality Gates](docs/testing/README.md)
- [Platform Glossary](docs/glossary.md)

Contribution standards (DDD boundaries, strict TypeScript, Conventional Commits, and testing requirements) are documented in [CONTRIBUTING.md](CONTRIBUTING.md). Security vulnerability reporting guidelines are in [SECURITY.md](SECURITY.md). Licensed under the [MIT License](LICENSE).
