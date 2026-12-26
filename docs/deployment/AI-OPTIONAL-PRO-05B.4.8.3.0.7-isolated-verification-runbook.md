# AI-OPTIONAL-PRO-05B.4.8.3.0.7 — Isolated Local Container Verification Runbook

> **Status:** Consolidated Runbook (Ready for Review / Separate Execution Authorization)  
> **Compose Project:** `kinergy-verify-pro05b`  
> **Compose Stack (Exact Order):**
> `docker compose -p kinergy-verify-pro05b -f docker-compose.production.yml -f docker-compose.production.local.yml -f docker-compose.production.verify.yml`

---

## 1. Purpose & Non-Negotiable Safeguards

This runbook verifies production-image PostgreSQL role initialization, TLS transport security, Prisma `6.19.3` migration deployment, API startup gates, health endpoints, and `RECURRENCE_API_ENABLED=false` enforcement in an isolated local Docker stack without touching `kinergy_dev`, `kinergy_tx_verify`, or the pre-existing `kinergy_prod_postgres_data` volume.

### Hard Safeguards

- **Protected resources:** Never touch `kinergy_dev`, `kinergy_tx_verify`, or `kinergy_prod_postgres_data` (`com.docker.compose.project=kinergy-platform`).
- **No broad cleanup:** Never run `docker compose down -v`, `docker system prune`, or unrestricted `docker rm`/`rmi`/`volume rm`/`network rm`. Clean up **only** resources whose immutable IDs and ownership labels match the persisted verification manifest.
- **Disabled features:** Keep `RECURRENCE_API_ENABLED=false`, `AI_ENABLED=false`, and `AI_LANGGRAPH_ENABLED=false` (unchanged default).
- **Manifest-first durability:** Persist and read back `kinergy-verify-pro05b-manifest.json` immediately after each resource creation. If creation succeeds but manifest persistence fails, **stop immediately** and preserve the resource rather than auto-deleting it.
- **No secret logging:** Never print, log, or persist `APP_DB_PASSWORD`, `MIGRATOR_DB_PASSWORD`, `POSTGRES_PASSWORD`, `JWT_*`, or full credential-bearing `DATABASE_URL` values.

---

## 2. Isolated Resource & Ownership Contract

| Resource Type       | Verification Name                     | Ownership Labels                                                                                       |
| ------------------- | ------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Compose Project     | `kinergy-verify-pro05b`               | `com.docker.compose.project=kinergy-verify-pro05b`                                                     |
| Postgres Container  | `kinergy-verify-pro05b-postgres`      | `com.docker.compose.project=kinergy-verify-pro05b`, `com.kinergy.verify.project=kinergy-verify-pro05b` |
| API Container       | `kinergy-verify-pro05b-api`           | `com.docker.compose.project=kinergy-verify-pro05b`, `com.kinergy.verify.project=kinergy-verify-pro05b` |
| Web Container       | `kinergy-verify-pro05b-web`           | `com.docker.compose.project=kinergy-verify-pro05b`, `com.kinergy.verify.project=kinergy-verify-pro05b` |
| Postgres Volume     | `kinergy_verify_pro05b_postgres_data` | `com.docker.compose.project=kinergy-verify-pro05b`, `com.kinergy.verify.project=kinergy-verify-pro05b` |
| Storage Volume      | `kinergy_verify_pro05b_storage_data`  | `com.docker.compose.project=kinergy-verify-pro05b`, `com.kinergy.verify.project=kinergy-verify-pro05b` |
| App Network         | `kinergy-verify-pro05b-network`       | `com.docker.compose.project=kinergy-verify-pro05b`, `com.kinergy.verify.project=kinergy-verify-pro05b` |
| AI Internal Network | `kinergy-verify-pro05b-ai-internal`   | `com.docker.compose.project=kinergy-verify-pro05b`, `com.kinergy.verify.project=kinergy-verify-pro05b` |
| Migration Image     | `kinergy-migrator:verify-pro05b`      | `com.kinergy.verify.project=kinergy-verify-pro05b`                                                     |
| Host Web Binding    | `127.0.0.1:8080:8080`                 | Loopback-only via `docker-compose.production.verify.yml`                                               |

> **Note:** Image labels (`com.kinergy.verify.project` on `kinergy-migrator:verify-pro05b`) and container/volume/network labels are verified independently against their respective `docker inspect` / `docker image inspect` / `docker volume inspect` / `docker network inspect` outputs.

---

## 3. Ephemeral Secret Generation & Lifecycle (Pre-Compose Wrapper)

Every `docker compose` invocation (including `docker compose ... config`) **must** execute inside a PowerShell `try/finally` block that generates and validates `APP_DB_PASSWORD` in memory first.

- **Residual local exposure:** Running verification containers retain injected environment variables in `docker inspect` / `/proc/<pid>/environ` until those containers are removed. Clearing `$env:APP_DB_PASSWORD` in `finally` clears the host PowerShell variable without masking any original exception.

```powershell
$ErrorActionPreference = 'Stop'
try {
    # Ephemeral high-entropy password (32 chars, [A-Za-z0-9_-], no padding/reserved chars)
    $env:APP_DB_PASSWORD = (& node -e "process.stdout.write(require('node:crypto').randomBytes(24).toString('base64url'))")
    if ([string]::IsNullOrEmpty($env:APP_DB_PASSWORD) -or
        $env:APP_DB_PASSWORD -cnotmatch '^[A-Za-z0-9._~-]{32,}$') {
        throw "APP_DB_PASSWORD generation or validation failed. No Docker operations are permitted."
    }

    # Synthetic-only non-production credentials for remaining Compose variables
    # (MIGRATOR_DB_PASSWORD must also avoid literal '%' for raw WHATWG URL setter round-trip)
    # Execute Steps 1–11 here...
}
finally {
    Remove-Item Env:APP_DB_PASSWORD -ErrorAction SilentlyContinue
    Remove-Item Env:MIGRATOR_DB_PASSWORD -ErrorAction SilentlyContinue
    Remove-Item Env:POSTGRES_PASSWORD -ErrorAction SilentlyContinue
    Remove-Item Env:JWT_ACCESS_SECRET -ErrorAction SilentlyContinue
    Remove-Item Env:JWT_REFRESH_SECRET -ErrorAction SilentlyContinue
    Remove-Item Env:MIGRATION_DATABASE_URL -ErrorAction SilentlyContinue
}
```

---

## 4. Ordered Execution Steps (Steps 1–11)

### Step 1 — Preflight Collision Checks, Protected DB Snapshots & Initial Manifest

1. **Docker & TLS Preflight (Abort if any exist):**
   - `docker ps -a --format "{{.Names}}" | Select-String "^kinergy-verify-pro05b"` → must be empty.
   - `docker volume ls --format "{{.Name}}" | Select-String "^kinergy_verify_pro05b_"` → must be empty.
   - `docker network ls --format "{{.Name}}" | Select-String "^kinergy-verify-pro05b-"` → must be empty.
   - `docker images --format "{{.Repository}}:{{.Tag}}" | Select-String "^kinergy-migrator:verify-pro05b$"` → must be empty.
   - `Test-Path infrastructure/docker/.local-tls` (and any files inside it) → must be `False`; abort rather than overwriting pre-existing certificates.
   - Verify `127.0.0.1:8080` is not listening.
   - Verify host `.env` has no `RECURRENCE_API_ENABLED` and `$env:RECURRENCE_API_ENABLED` is `$null`.
2. **Compose Resolution Check:** Run `docker compose -p kinergy-verify-pro05b -f docker-compose.production.yml -f docker-compose.production.local.yml -f docker-compose.production.verify.yml config --format json` (after secret preflight) and confirm zero `kinergy-prod-*` / `kinergy_prod_*` names, `db=/kinergy_prod`, `user=kinergy_app`, `sslmode=require`, `DATABASE_SSL=true`, `RECURRENCE_API_ENABLED=false`, `AI_ENABLED=false`, and `127.0.0.1:8080:8080`.
3. **Protected Database Snapshots:** Capture deterministic UTF-8 SHA-256 hashes over complete rows (`SELECT row_to_json(r) FROM (SELECT * FROM "<table>" ORDER BY ...) r`, canonicalized key order) for `appointments`, `recurrence_series`, `recurrence_exceptions`, `recurrence_command_idempotency`, and `_prisma_migrations` in both `kinergy_dev` and `kinergy_tx_verify`.
4. **Initialize Manifest:** Atomically write `kinergy-verify-pro05b-manifest.json` (`temp + Move-Item -Force`) with `preflight.tlsDirExistedBefore: false` and read it back to verify JSON integrity.

### Step 2 — Negative PostgreSQL Initialization Tests (Fresh Ephemeral `PGDATA`)

Run each test in an isolated `docker run --rm` (`pgvector/pgvector:pg16`, no named volume, fresh `/tmp/pgdata`, mounting `infrastructure/docker/init-prod-roles.sql:/docker-entrypoint-initdb.d/01-init-prod-roles.sql:ro`):

- **Bootstrap:** `gosu postgres initdb -D /tmp/pgdata --username=kinergy_prod_user --auth=trust` → `gosu postgres pg_ctl -D /tmp/pgdata -l /tmp/pg.log start` → assert `SELECT current_user, usesuper FROM pg_user WHERE usename='kinergy_prod_user'` returns `kinergy_prod_user|t` and `pg_roles` count for `('kinergy_migrator','kinergy_app')` is `0`.
- **2a (Unset `MIGRATOR_DB_PASSWORD`):** `psql -v ON_ERROR_STOP=1 -U kinergy_prod_user -d postgres -f /docker-entrypoint-initdb.d/01-init-prod-roles.sql` → must exit non-zero and output `ERROR: MIGRATOR_DB_PASSWORD environment variable is required.`
- **2b (Empty `MIGRATOR_DB_PASSWORD=""`):** Same invocation with empty `MIGRATOR_DB_PASSWORD` → must exit non-zero and output `MIGRATOR_DB_PASSWORD must be provided to initialize kinergy_migrator.`
- **Post-failure proof:** Query `SELECT count(*)::int FROM pg_roles WHERE rolname IN ('kinergy_migrator','kinergy_app')` on that same `/tmp/pgdata` → must equal `0`.

### Step 3 — Local TLS Generation & PostgreSQL Startup

1. Run `./infrastructure/scripts/generate-local-pg-tls.sh` and immediately record `server.crt` and `server.key` paths, `existedBefore: false`, and SHA-256 hashes in the manifest (read-back verified).
2. Start PostgreSQL: `docker compose -p kinergy-verify-pro05b -f docker-compose.production.yml -f docker-compose.production.local.yml -f docker-compose.production.verify.yml up -d postgres`.
3. Immediately record immutable IDs and `com.docker.compose.project` / `com.kinergy.verify.project` labels for `kinergy-verify-pro05b-postgres`, `kinergy_verify_pro05b_postgres_data`, `kinergy-verify-pro05b-network`, and `kinergy-verify-pro05b-ai-internal` in the manifest (read-back verified).
4. Wait for healthy `pg_isready`. Verify container UID (`id -u postgres`), `/etc/postgresql/tls/server.key` readability (`ls -ln`), and `SHOW log_statement;` (`none`). _(Abort if `postgres` fails to read `server.key` due to host UID mismatch.)_

### Step 4 — Role Privilege & TLS Verification on PostgreSQL

1. Verify `kinergy_app` and `kinergy_migrator` exist in `pg_roles` (`rolsuper = false`, `rolcanlogin = true`).
2. Verify `has_schema_privilege('kinergy_app', 'public', 'CREATE')` is `false` and `CREATE TABLE _priv_test(id int);` as `kinergy_app` fails with `permission denied for schema public`.
3. Verify `has_schema_privilege('kinergy_migrator', 'public', 'CREATE')` is `true`.

### Step 5 — Migration Builder Image Creation & Integrity Preflight

1. Build `kinergy-migrator:verify-pro05b` from `Dockerfile.api`:
   `docker build --target builder --label com.kinergy.verify.project=kinergy-verify-pro05b -f infrastructure/deployment/docker/Dockerfile.api -t kinergy-migrator:verify-pro05b .`
2. Immediately persist `repoTag`, `id` (`docker image inspect --format '{{.Id}}'`), `createdAt`, and `label` in `manifest.images[]` (read-back verified).

### Step 6 — Single-Container Migration Preflight & Execution

1. Construct `$env:MIGRATION_DATABASE_URL` in PowerShell memory using raw WHATWG `URL` setters (`username = 'kinergy_migrator'`, `password = $env:MIGRATOR_DB_PASSWORD`, `schema=public`, `sslmode=require`), rejecting empty or `%`-containing passwords.
2. Execute **one** `docker run --rm --network kinergy-verify-pro05b-network -e MIGRATION_DATABASE_URL -e MIGRATOR_DB_PASSWORD kinergy-migrator:verify-pro05b node -e ...` command that:
   - Asserts `process.cwd() === '/app'`.
   - Asserts `/app/prisma/schema.prisma` exists, `/app/prisma/migrations` has `41` directories (`20260729000000_init_base_tables` .. `20261224000003_add_recurrence_command_idempotency`), every directory has `migration.sql`, and the sorted `dirName:sha256(migration.sql)` SHA-256 equals `c8742ca34bcde67c9879c8a3358fa0b2b03a4b221af88b007dfc56ff24046d30`.
   - Asserts `./node_modules/.bin/prisma --version` reports exact `6.19.3`.
   - Asserts `MIGRATION_DATABASE_URL` round-trips `kinergy_migrator` + password and targets `postgres:5432/kinergy_prod?schema=public&sslmode=require` without printing secrets.
   - Connects via `@prisma/client` and asserts `SELECT current_user::text AS usr, current_database()::text AS db, s.ssl FROM pg_stat_ssl s WHERE s.pid = pg_backend_pid()` returns `usr === 'kinergy_migrator'`, `db === 'kinergy_prod'`, and `ssl === true`.
   - Only if all assertions pass, executes `./node_modules/.bin/prisma migrate deploy --schema=/app/prisma/schema.prisma`.

### Step 7 — API TLS Rejection & API/Web Startup

1. **Fail-closed TLS check:** Run an ephemeral container from the built API image with `DATABASE_SSL=false` (`docker compose ... run --rm --no-deps -e DATABASE_SSL=false api node dist/apps/api/src/main.js`) → must exit non-zero before serving.
2. **Start API & Web:** `docker compose -p kinergy-verify-pro05b -f docker-compose.production.yml -f docker-compose.production.local.yml -f docker-compose.production.verify.yml up -d api web`.
3. Immediately persist immutable IDs and ownership labels for `kinergy-verify-pro05b-api`, `kinergy-verify-pro05b-web`, and `kinergy_verify_pro05b_storage_data` in the manifest (read-back verified).
4. Verify `docker exec kinergy-verify-pro05b-api printenv RECURRENCE_API_ENABLED` returns `false` and `pg_stat_ssl` shows `ssl = true` for `kinergy_app`.

### Step 8 — Health Endpoint Verification

- `GET http://127.0.0.1:8080/healthz` → `200` (`healthy`).
- `GET http://127.0.0.1:8080/api/v1/health` → `200`.

### Step 9 — Unauthenticated & Authenticated Recurrence-Disabled Checks

1. **Unauthenticated (`401`):** `POST http://127.0.0.1:8080/api/v1/scheduling/recurring-appointments` with no `Authorization` header → assert `401 Unauthorized`.
2. **Authenticated (`403`):** Seed 1 synthetic `Role` (`ADMIN`), 1 `Permission` (`appointments.create`), and 1 `User` (`id = 'usr-verify-pro05b'`, `status = 'ACTIVE'`, `tenant_id = 'tenant-verify-pro05b'`) in the ephemeral `kinergy_prod` database; sign an `HS256` JWT (`{ sub: 'usr-verify-pro05b' }`, `iss: 'kinergy-platform'`, `aud: 'kinergy-api'`); send `POST http://127.0.0.1:8080/api/v1/scheduling/recurring-appointments` → assert `403 Forbidden` with `code: 'RECURRENCE_DISABLED'`, and verify `0` rows in `recurrence_series` and `appointments`.

### Step 10 — Dependency-Ordered, Ownership-Verified Cleanup

Before deleting any resource, verify its immutable `Id` (or `Mountpoint`) and `com.docker.compose.project` / `com.kinergy.verify.project` label against `kinergy-verify-pro05b-manifest.json`. **Abort cleanup immediately on any mismatch.**

1. `docker rm -f` `kinergy-verify-pro05b-api` and `kinergy-verify-pro05b-web` (by recorded `Id`).
2. `docker rm -f` `kinergy-verify-pro05b-postgres` (by recorded `Id`).
3. Verify zero containers reference `kinergy_verify_pro05b_*` volumes or `kinergy-verify-pro05b-*` networks.
4. `docker volume rm` `kinergy_verify_pro05b_postgres_data` and `kinergy_verify_pro05b_storage_data` (by verified name + label).
5. `docker network rm` `kinergy-verify-pro05b-network` and `kinergy-verify-pro05b-ai-internal` (by recorded `Id` + label).
6. `docker rmi` `kinergy-migrator:verify-pro05b` (only after verifying tag resolves to recorded `Id` + `com.kinergy.verify.project=kinergy-verify-pro05b`).
7. Remove `infrastructure/docker/.local-tls/server.crt` and `server.key` (only after verifying SHA-256 matches manifest), then remove `.local-tls` only if `preflight.tlsDirExistedBefore === false` and empty.

### Step 11 — Post-Cleanup Protected Database Snapshot Comparison

Re-run the Step 1.3 deterministic 5-table SHA-256 snapshot against `kinergy_dev` and `kinergy_tx_verify` and assert 100% `rowCount` and `sha256` equality, and confirm `kinergy_prod_postgres_data` remains untouched and host `RECURRENCE_API_ENABLED` remains unset.

---

## 5. Recovery Matrix (On Interruption or Manifest Failure)

| Condition                                           | Required Action                                                                                                                                                                    |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Creation succeeded, manifest write failed           | Halt immediately; do **not** auto-delete; write durable `kinergy-verify-pro05b-recovery.json` with immutable `Id` + label, read back, then clean up strictly by verified ID/label. |
| Manifest valid & complete                           | Execute Step 10 in exact dependency order.                                                                                                                                         |
| Manifest valid & incomplete                         | Clean up only manifest-recorded resources whose ID + label verify; inspect remaining state manually.                                                                               |
| Manifest corrupt / unreadable, or ID/label mismatch | Abort automated cleanup; inspect labels manually before any removal.                                                                                                               |
| Recorded resource already absent                    | Log as absent and continue only for remaining verified entries.                                                                                                                    |
