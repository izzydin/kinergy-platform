---
trigger: model_decision
description: 'Apply when working in prisma/**/*, repositories, or persistence adapters, or modifying PostgreSQL/pgvector schemas, migrations, transactions, or tenant scoping.'
---

# Database & Persistence Conventions (PostgreSQL + Prisma)

## Schema & Migrations

- **Single Schema:** `prisma/schema.prisma` (`postgresql` datasource) owns all relational and vector models across bounded contexts.
- **Commands:**
  - `pnpm prisma:generate` — Regenerate Prisma Client after schema changes (also runs on `postinstall`).
  - `pnpm prisma:migrate` — Create/apply development migrations (`prisma migrate dev`).
  - `pnpm prisma:migrate:deploy` — Apply committed migrations in CI/staging/production.
  - `pnpm prisma:migrate:status` / `pnpm db:status` — Check migration state.
  - `pnpm prisma:seed` / `pnpm db:seed` — Run `prisma/seed.ts`.
- **Never** edit already-applied migration SQL files retroactively; create a new forward migration instead.

## Tenant Scoping & Referential Integrity

- **Mandatory Tenant Isolation:** Multi-tenant tables carry `tenantId` (`@map("tenant_id")`) with indexes (`@@index([tenantId])`, `@@index([tenantId, status])`) and compound unique constraints where applicable (e.g., `@@unique([id, tenantId], name: "unique_document_tenant")`, `@@unique([tenantId, saleId], name: "unique_tenant_sale_receipt")`).
- **Query Discipline:** Every repository read, update, and delete MUST filter by `tenantId` (from authenticated server context, never client input).
- **Referential Integrity:** Define explicit foreign keys and `onDelete` policies (`Restrict` for protected domain references like `User -> Role`, `Cascade` for owned child artifacts like `RefreshToken -> User`).

## Transaction Boundaries

- Use `PrismaService` (`apps/api/src/platform/persistence/prisma/`) and explicit `$transaction` / Unit-of-Work boundaries for multi-aggregate or multi-table atomic writes (e.g., Sales/Payments/Receipts, StockMovements, AI conversation turn + message + citation persistence).
- Keep domain logic pure: repositories map Prisma records to/from `@kinergy-platform/core` domain objects and never leak Prisma types into domain entities.

## Vector & Full-Text Persistence (`pgvector`)

- `pgvector` is enabled in PostgreSQL 16 (`pgvector/pgvector:pg16` in CI/Docker).
- `DocumentEmbedding.embedding` uses `Unsupported("vector(1024)")` (matching `bge-m3:latest` 1024-dim vectors) with cosine distance indexing (`vector_cosine_ops`).
- `KnowledgeChunk` stores `tsvector` (`tsv`) alongside text and JSON provenance for hybrid semantic + lexical retrieval.
- CI also validates least-privilege staging DB roles (`infrastructure/docker/init-staging-roles.sql`).
