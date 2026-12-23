# AI-14.2.2 — Production-Equivalent Database Migration Rehearsal Report

**Document ID:** `AI-14-02-migration-rehearsal-report`  
**Date:** 2026-12-22  
**Rehearsal Target:** `kinergy-staging-postgres` (`127.0.0.1:5434`, database `kinergy_staging`, image `pgvector/pgvector:pg16`, PostgreSQL `16.16`)  
**Global Feature Flag (`AI_LANGGRAPH_ENABLED`):** **`false`** (Unchanged)  
**Rehearsal Outcome:** **PASSED on Local Docker Staging (`kinergy_staging`)** — **Production Target Remains `BLOCKED`** pending infrastructure-owner confirmation of production DB host, TLS, and migration execution (`PREREQ-DB-01`).

---

## 1. Environment Identity & Pre-Rehearsal State

- **Engine:** `PostgreSQL 16.16 (Debian 16.16-1.pgdg12+1) on x86_64-pc-linux-gnu` (`pgvector/pgvector:pg16`)
- **Installed Extensions:** `pg_trgm 1.6`, `pgcrypto 1.3`, `plpgsql 1.0`, `uuid-ossp 1.1`, `vector 0.8.7`
- **Roles:** `kinergy_staging_admin` (superuser), `kinergy_migrator` (non-superuser, DDL+DML), `kinergy_app` (non-superuser, DML-only), `kinergy_test`
- **Initial Migration Head:** `20261104000000_align_treatment_sessions_and_scheduling_schema` (`20` pending migrations: `20261110010000` through `20261218000000`)
- **Initial Data Baseline:** `appointments = 1` row

---

## 2. Pre-Migration Backup Evidence

Executed compressed `pg_dump -Fc` backup prior to `prisma migrate deploy`:

- **Artifact:** `backups/rehearsal/kinergy_staging_pre_rehearsal_20261222_082737.dump` (`115,477` bytes)
- **SHA256:** `62c2b300712592bc39f358284768b9ef4ee3fa45ab1ec20b2b380af3837eddb8`

---

## 3. Migration Execution & Timing

Executed via `kinergy_migrator` (the exact non-superuser identity intended for production):

```powershell
$env:DATABASE_URL="postgresql://kinergy_migrator:<REDACTED>@127.0.0.1:5434/kinergy_staging?schema=public"
pnpm prisma migrate deploy
pnpm prisma migrate status
```

- **Exit Code:** `0`
- **Total Duration (20 migrations):** `2,201 ms`
- **Post-Deploy `prisma migrate status`:** `34 migrations found in prisma/migrations` → `Database schema is up to date!`
- **AI-13 Migrations Applied:**
  - `20261217000000_add_ai_langgraph_checkpoints`
  - `20261217000001_drop_lg_checkpoint_writes_fk`
  - `20261218000000_add_ai_scheduling_booking_operations`

---

## 4. Post-Migration Validation Results

| Check                                                   | Result   | Observed Evidence                                                                                                                                                                                                                                                                                                      |
| ------------------------------------------------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Existing Data Preservation**                          | **PASS** | `appointments` count remained `1` before and after migration.                                                                                                                                                                                                                                                          |
| **Schema & Indexes**                                    | **PASS** | All 8 expected indexes verified across `ai_langgraph_checkpoints`, `ai_langgraph_checkpoint_writes`, and `ai_scheduling_booking_operations` (including `ai_scheduling_booking_operations_idempotency_key_key`, `idx_lg_cp_lookup`, `idx_lg_cp_writes_sort`, `idx_ai_bk_op_tenant_conv`, `idx_ai_bk_op_tenant_status`). |
| **Constraints / FK Integrity**                          | **PASS** | 3 primary keys verified; FK `ai_langgraph_checkpoint_writes_tenant_id_thread_id_checkpo_fkey` confirmed dropped by `20261217000001`.                                                                                                                                                                                   |
| **`kinergy_app` Least-Privilege DML**                   | **PASS** | `has_table_privilege('kinergy_app', ..., 'SELECT,INSERT,UPDATE,DELETE')` returned `true` for `ai_langgraph_checkpoints`, `ai_langgraph_checkpoint_writes`, `ai_scheduling_booking_operations`, and `ai_conversations`. `CREATE TABLE` as `kinergy_app` failed with `ERROR: permission denied for schema public`.       |
| **Checkpoint & Booking Operation CRUD (`kinergy_app`)** | **PASS** | `INSERT` / `SELECT` / `DELETE` succeeded as `kinergy_app` on both `ai_langgraph_checkpoints` and `ai_scheduling_booking_operations` (synthetic test rows cleaned up).                                                                                                                                                  |

---

## 5. Restore Rehearsal & Failed-Migration Simulation

Executed in a disposable database (`kinergy_rehearsal_disposable`) on `kinergy-staging-postgres`, then dropped:

1. **Restore Rehearsal (`pg_restore`):**
   - Restored `kinergy_staging_pre_rehearsal_20261222_082737.dump` into `kinergy_rehearsal_disposable` with `--no-owner --no-privileges`.
   - Verified `restored_appointments = 1` and `_prisma_migrations` head reverted to `20261104000000_align_treatment_sessions_and_scheduling_schema`.
2. **Failed-Migration Simulation:**
   - Executed `BEGIN; CREATE TABLE rehearsal_tmp(id int); SELECT 1/0; COMMIT;` inside `kinergy_rehearsal_disposable`.
   - Observed `ERROR: division by zero`; `to_regclass('public.rehearsal_tmp')` returned `NULL` (clean transactional rollback) and `appointments_after_failure = 1`.

---

## 6. Unresolved Production Differences & Explicit Blockers

- **Local Staging vs. Target Production (`BLOCKED`):** This rehearsal ran against local Docker `kinergy-staging-postgres` (`127.0.0.1:5434`, `pgvector/pgvector:pg16`). Target production PostgreSQL host, managed service provider, TLS (`sslmode=verify-full`), actual production data volume, and `_prisma_migrations` state remain **unverified (`BLOCKED`)** (`PREREQ-DB-01`, `PREREQ-INFRA-01`).
- **Live API Container Coexistence:** A rolling old/new `staging-api` container pair was not started against `:5434` during this rehearsal; however, `20261217*`–`20261218*` are purely additive and `AI_LANGGRAPH_ENABLED=false` leaves the new tables unused.
