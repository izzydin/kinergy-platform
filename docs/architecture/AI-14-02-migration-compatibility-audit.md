# AI-14.2.1 — Production Database Migration Compatibility Audit

**Document ID:** `AI-14-02-migration-compatibility-audit`  
**Date:** 2026-12-22  
**Audit Type:** Read-Only Prisma Migration & Schema Compatibility Audit  
**Global Feature Flag (`AI_LANGGRAPH_ENABLED`):** **`false`** (Unchanged; no migrations executed against production)  
**Related Documents:**

- [AI-14-production-prerequisite-register.md](file:///c:/Projects/kinergy-platform/docs/architecture/AI-14-production-prerequisite-register.md) (`PREREQ-DB-01`, `PREREQ-DB-02`, `PREREQ-DB-03`)
- [AI-14-01-infrastructure-audit.md](file:///c:/Projects/kinergy-platform/docs/architecture/AI-14-01-infrastructure-audit.md)
- [deployment-runbook.md](file:///c:/Projects/kinergy-platform/docs/operations/deployment-runbook.md)

---

## 1. Executive Summary

Kynergy's repository contains **34 chronological Prisma migrations** (`prisma/migrations/`, provider `postgresql` in `migration_lock.toml`), ending with the three AI-13 scheduling and LangGraph persistence migrations (`20261217000000`, `20261217000001`, `20261218000000`).

- **Schema & Lock Safety:** The AI-13 migrations (`20261217*` and `20261218*`) are **purely additive** (`CREATE TABLE` / `CREATE INDEX` / `DROP CONSTRAINT` on the newly created `ai_langgraph_checkpoint_writes` table). They introduce **zero** destructive operations, **zero** table rewrites, **zero** non-null backfills, and **zero** locks on existing `appointments`, `ai_conversations`, or `ai_conversation_messages` tables.
- **Expand-and-Contract Compatibility:** Because these migrations are additive, they are safe to apply before API rollout while `AI_LANGGRAPH_ENABLED=false`.
- **Production State (`BLOCKED`):** The target production PostgreSQL version, extensions (`pgvector`, `pg_trgm`, `pgcrypto`, `uuid-ossp`), and `_prisma_migrations` state cannot be verified from the repository and remain **`BLOCKED`** (`PREREQ-DB-01`).

---

## 2. Migration Inventory (Chronological Order)

All 34 migrations in `prisma/migrations/` were inspected. The relevant scheduling, AI conversation, alerting, and LangGraph migrations are:

| Order  | Migration ID                                                    | Scope / Tables Affected                                                                                                      | Change Type                              |
| ------ | --------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| 1      | `20260729000000_init_base_tables`                               | Core platform tables including `appointments`                                                                                | Base schema                              |
| 14     | `20261104000000_align_treatment_sessions_and_scheduling_schema` | `appointments` & treatment sessions                                                                                          | Schema alignment                         |
| 15     | `20261110010000_align_trainer_receptionist_permissions`         | RBAC / permissions                                                                                                           | Seed/permission alignment                |
| 17–20  | `20261119*` – `20261120*`                                       | Knowledge docs, chunks, `pgvector` (`1024` dims), FTS                                                                        | Additive RAG tables & indexes            |
| 21–23  | `20261123103500` – `20261125110000`                             | `ai_conversations`, `ai_conversation_messages`, citations, feedback                                                          | Additive AI conversation tables          |
| 30–31  | `20261209010000` – `20261209020000`                             | AI alerting & notification attempt tables                                                                                    | Additive alerting tables                 |
| **32** | **`20261217000000_add_ai_langgraph_checkpoints`**               | `ai_langgraph_checkpoints`, `ai_langgraph_checkpoint_writes`, `idx_lg_cp_lookup`, `idx_lg_cp_writes_sort`, FK constraint     | **Additive (New Tables + Indexes + FK)** |
| **33** | **`20261217000001_drop_lg_checkpoint_writes_fk`**               | Drops FK `ai_langgraph_checkpoint_writes_tenant_id_thread_id_checkpo_fkey`                                                   | **Constraint Drop on New Table**         |
| **34** | **`20261218000000_add_ai_scheduling_booking_operations`**       | `ai_scheduling_booking_operations`, unique `idempotency_key` index, `idx_ai_bk_op_tenant_conv`, `idx_ai_bk_op_tenant_status` | **Additive (`IF NOT EXISTS`)**           |

---

## 3. Compatibility, Locking & Risk Analysis (`20261217*` – `20261218*`)

### 3.1 Detailed SQL Review

1. **`20261217000000_add_ai_langgraph_checkpoints/migration.sql`:**
   - Creates `ai_langgraph_checkpoints` (composite PK `tenant_id, thread_id, checkpoint_ns, checkpoint_id`) and `ai_langgraph_checkpoint_writes` (composite PK `tenant_id, thread_id, checkpoint_ns, checkpoint_id, task_id, idx`), two B-tree indexes, and an `ON DELETE CASCADE` FK.
   - **Risk:** Low. Does not touch any existing table.
2. **`20261217000001_drop_lg_checkpoint_writes_fk/migration.sql`:**
   - Executes `ALTER TABLE "ai_langgraph_checkpoint_writes" DROP CONSTRAINT "ai_langgraph_checkpoint_writes_tenant_id_thread_id_checkpo_fkey";` because LangGraph `putWrites()` can precede `put()` during supersteps.
   - **Risk:** Low when applied immediately after `20261217000000` on an empty table (`AccessExclusiveLock` on an empty table completes in milliseconds). Historical migrations MUST NOT be edited to merge these two files.
3. **`20261218000000_add_ai_scheduling_booking_operations/migration.sql`:**
   - Uses `CREATE TABLE IF NOT EXISTS "ai_scheduling_booking_operations"` and `CREATE [UNIQUE] INDEX IF NOT EXISTS`.
   - **Risk:** Low. Purely additive and idempotent; does not modify `appointments` or `ai_conversations`.

### 3.2 Destructive, Locking, & Transactional Findings

- **Destructive Operations:** None in `20261217*`–`20261218*` (only drops the newly added FK in `20261217000001`).
- **Table Rewrites / Long Locks / Non-Null Backfills:** None on existing tables.
- **Prisma Transactional & Rollback Limitations:** `prisma migrate deploy` executes each migration in a transaction by default (if a statement fails, that migration rolls back cleanly), **but Prisma has no automatic `down` rollback** once a migration commits. Rolling back a committed migration requires either leaving the additive tables unused (`AI_LANGGRAPH_ENABLED=false`) or restoring from a pre-migration `pg_dump` backup.
- **Least-Privilege Role Risk (`kinergy_app` vs `kinergy_migrator`):** `init-prod-roles.sql` configures `ALTER DEFAULT PRIVILEGES FOR ROLE kinergy_migrator` so new tables automatically grant `SELECT, INSERT, UPDATE, DELETE` to `kinergy_app`. If the production database was provisioned without `init-prod-roles.sql` default privileges, `kinergy_app` will fail at runtime with PostgreSQL permission denied (`42501`) on `ai_langgraph_*` and `ai_scheduling_booking_operations`.

---

## 4. PostgreSQL Version, Extensions & Checkpoint Readiness

- **Expected Engine & Extensions:** `pgvector/pgvector:pg16` with `uuid-ossp`, `pgcrypto`, `pg_trgm`, and `vector` (`infrastructure/docker/init-prod-roles.sql:7-10`).
- **Production Verification Status:** **`BLOCKED`** — Production PostgreSQL version, installed extensions, and current `_prisma_migrations` state are unknown (`PREREQ-DB-01`).
- **Checkpoint Provider Readiness:** `PrismaLangGraphCheckpointerAdapter` (`apps/api/src/ai/agent/adapters/prisma-langgraph-checkpointer.adapter.ts`) reads/writes `ai_langgraph_checkpoints` and `ai_langgraph_checkpoint_writes` via `PrismaService` with mandatory `tenantId` scoping. `LANGGRAPH_CHECKPOINTER_PROVIDER=postgres` is enforced in `NODE_ENV=production` (`env.validation.ts`, `ai.module.ts`, `agent-runtime.module.ts`).
- **Staging Drift Note:** AI-13.11 noted that `docker-compose.staging.yml` (`:5434`) was behind `kinergy_dev` (`:5433`) and must be brought up to date via `prisma migrate deploy`.

---

## 5. Deployment Sequencing, Backup & Expand-and-Contract Strategy

- **Expand-and-Contract Assessment:** No multi-release contract phase is needed because `20261217*`–`20261218*` are purely additive. They form a safe **Expand** step that is 100% compatible with existing API replicas and `AI_LANGGRAPH_ENABLED=false`.
- **Mandatory Execution Sequence (Per `docs/operations/deployment-runbook.md`):**
  1. **Pre-Migration Check:** Run `pnpm prisma migrate status` as `kinergy_migrator` to determine exact pending migrations (and detect any partial/failed `_prisma_migrations` rows).
  2. **Pre-Migration Backup:** Capture compressed `pg_dump -Fc` backup + SHA256 checksum (per `infrastructure/scripts/backup-staging-db.sh` pattern) and verify restore procedure (`restore-staging-db.sh`) in non-prod.
  3. **Execute Migrations:** Run `pnpm prisma migrate deploy` externally as `kinergy_migrator` (`Dockerfile.api` intentionally excludes `prisma/`).
  4. **Verify Permissions:** Confirm `kinergy_app` has DML (`SELECT, INSERT, UPDATE, DELETE`) on `ai_langgraph_checkpoints`, `ai_langgraph_checkpoint_writes`, and `ai_scheduling_booking_operations`, and zero DDL (`CREATE`) privileges.
  5. **Deploy API (`AI_LANGGRAPH_ENABLED=false`):** Roll out updated API containers; verify `/api/v1/health/readiness`.

---

## 6. Remediation Tasks (For AI-14.3)

1. Obtain production PostgreSQL version, extension list, and `prisma migrate status` output (`PREREQ-DB-01`).
2. Align `docker-compose.staging.yml` (`:5434`) migrations and verify `backup` + `restore` scripts end-to-end.
3. Verify `kinergy_app` DML permissions on `ai_langgraph_*` and `ai_scheduling_booking_operations` after `migrate deploy`.
4. Confirm `LANGGRAPH_CHECKPOINTER_PROVIDER=postgres` health probe passes (`PREREQ-DB-02`).
