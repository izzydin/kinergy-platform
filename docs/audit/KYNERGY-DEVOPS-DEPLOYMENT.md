# KYNERGY — DevOps & Deployment Audit

## 1. Environment Matrix

| Environment                   | Compose / Config File                             | Database                                                                                         | API Runtime                                                                                            | Web Runtime                                     | AI / Ollama                                                       |
| :---------------------------- | :------------------------------------------------ | :----------------------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------- | :---------------------------------------------- | :---------------------------------------------------------------- |
| **Local Dev**                 | `docker-compose.yml` + `pnpm dev:api` / `dev:web` | `pgvector/pgvector:pg16` (`127.0.0.1:5432`, `kinergy_dev`) + Adminer (`8080`) + pgAdmin (`5050`) | Nx serve (`localhost:3000`), Swagger enabled                                                           | Vite dev (`localhost:4200`), optional MSW       | Host Ollama (`127.0.0.1:11434`) or `mock`                         |
| **Local Demo**                | `docker-compose.demo.yml`                         | `pgvector/pgvector:pg16` (`127.0.0.1:5433`)                                                      | `Dockerfile.api` (`NODE_ENV=development`, `SWAGGER_ENABLED=true`, local `.storage`, port `3000`)       | `Dockerfile.web` Nginx (`8080`)                 | Disabled/mock unless configured                                   |
| **CI**                        | `.github/workflows/ci.yml`                        | Ephemeral `pgvector/pgvector:pg16` services (`5433` dev + `5434` staging roles)                  | Built & tested via `pnpm validate`                                                                     | Built & tested via `pnpm validate`              | Mocked (`ollama-live` skips)                                      |
| **Staging**                   | `docker-compose.staging.yml`                      | `pgvector/pgvector:pg16` (`127.0.0.1:5434`, `init-staging-roles.sql`)                            | `Dockerfile.api` (`NODE_ENV=production`, `SWAGGER_ENABLED=false`, `kinergy_app` DML-only, port `3001`) | `Dockerfile.web` Nginx (`8081`)                 | Optional / disabled by default                                    |
| **Production (Verification)** | `docker-compose.production.yml`                   | `pgvector/pgvector:pg16` (`init-prod-roles.sql`)                                                 | Hardened `Dockerfile.api` (`read_only`, `cap_drop: ALL`, `kinergy_app`)                                | Hardened `Dockerfile.web` (`read_only`, `8080`) | Optional `ollama:0.5.7` (`profiles: [ai]`, `kinergy_ai_internal`) |

_Note: `docker-compose.production.yml` and `docker-compose.staging.yml` are local/containerized verification topologies; no cloud IaC (Terraform, Kubernetes, Helm, ECS) exists in the repository._

---

## 2. Docker & Nginx Architecture

### 2.1 API Image (`infrastructure/deployment/docker/Dockerfile.api`)

- **5-Stage Build**: `base` (`node:24.12.0-bookworm-slim`, `pnpm@11.17.0`, `tini`) -> `dependencies` (`pnpm install --frozen-lockfile`) -> `builder` (`pnpm prisma generate` + `pnpm nx run-many -t build -p api core client-domain`) -> `pruner` (`pnpm deploy` / prod pruning) -> `runner`.
- **Runtime Hardening**: Non-root `USER node`, maps workspace packages into `node_modules/@kinergy-platform/*`, `HEALTHCHECK` on `http://127.0.0.1:3000/api/v1/health`, `ENTRYPOINT ["/usr/bin/tini", "--"]`, `CMD ["node", "dist/apps/api/src/main.js"]`.

### 2.2 Web Image (`infrastructure/deployment/docker/Dockerfile.web`) & Nginx (`nginx.conf`)

- **2-Stage Build**: `web-builder` (`node:24.12.0-bookworm-slim`, builds with `VITE_API_BASE_URL=/api/v1`, `VITE_ENABLE_MSW=false`, deletes `mockServiceWorker.js`) -> `web-runner` (`nginxinc/nginx-unprivileged:1.27-alpine-slim`).
- **Nginx (`infrastructure/deployment/docker/nginx.conf`)**:
  - Listens on `8080` as non-root `USER nginx`, `server_tokens off`, `client_max_body_size 10m`, gzip enabled.
  - Security headers: `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy`, `Permissions-Policy`, `X-XSS-Protection: 0`.
  - Routes: `/healthz` (`200 healthy`), `/api` -> `http://api:3000` (with WebSocket/SSE headers and JSON `502` fallback), `/assets/` (`max-age=31536000, immutable`), `/` SPA fallback (`index.html` with `no-cache, no-store, must-revalidate`).

### 2.3 `.dockerignore`

- Excludes `.git`, `.github`, `.husky`, `node_modules`, `dist`, `coverage`, `tmp`, `.nx`, `.env`, `.env.*` (`!.env.example`), `*.pem/*.key/*.cert/*.crt`, `docs/`, `*.md` (`!package.json`), logs, test files, and Jest configs.

---

## 3. Database Initialization, Migrations & Seeding

- **Extensions (`init-db.sql`, `init-staging-roles.sql`, `init-prod-roles.sql`)**: Enables `uuid-ossp`, `pgcrypto`, `pg_trgm`, and `vector`.
- **Least-Privilege Roles (Staging & Production)**:
  - `kinergy_migrator`: DDL + DML privileges (`MIGRATION_DATABASE_URL`).
  - `kinergy_app`: DML-only (`REVOKE CREATE ON SCHEMA public`), used by runtime API containers.
  - `kinergy_test` (staging only): DML + `TRUNCATE`.
- **Migrations & Seeds**:
  - `pnpm prisma:migrate:deploy` applies the 23 migrations in `prisma/migrations/`.
  - `pnpm prisma:seed` runs `ts-node prisma/seed.ts` (blocked in production by `assertSafeDemoEnvironment()`).

---

## 4. Health Checks & CI/CD Pipeline

### 4.1 API Health Endpoints (`apps/api/src/app.controller.ts`, `@SkipThrottle()`)

- `GET /api/v1/health`: 2000ms `SELECT 1` DB check, returns `status: 'ok' | 'degraded'`.
- `GET /api/v1/health/liveness`: Process liveness probe.
- `GET /api/v1/health/readiness`: Throws `503 ServiceUnavailableException` if DB is unreachable.

### 4.2 GitHub Actions (`.github/workflows/ci.yml`)

- **Triggers**: `push` and `pull_request` to `main`.
- **Services**: `postgres` (`5433`) and `staging-postgres` (`5434`), both `pgvector/pgvector:pg16`.
- **Pipeline Steps**:
  1. Setup `pnpm@11.17.0` and Node `24` (`.nvmrc`), `pnpm install --frozen-lockfile`.
  2. Deploy migrations to dev DB (`5433`), initialize staging roles via `psql` on `5434`, and deploy migrations as `kinergy_migrator`.
  3. Validate all 4 Docker Compose configs (`docker compose -f <file> config -q`).
  4. Run `pnpm test:a11y`.
  5. Run `pnpm validate` (`format:check`, `lint`, `typecheck`, `test`, `build`).

---

## 5. Environment Configuration Surface (`.env.example`)

_(Variable names only; no secret values exposed.)_

- **Server**: `NODE_ENV`, `PORT`, `API_PREFIX`, `SWAGGER_ENABLED`.
- **Database**: `DATABASE_URL`, `MIGRATION_DATABASE_URL`, `DATABASE_MAX_CONNECTIONS`, `DATABASE_SSL`.
- **JWT**: `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET`, `JWT_ACCESS_EXPIRES_IN`, `JWT_REFRESH_EXPIRES_IN`, `JWT_ISSUER`, `JWT_AUDIENCE`.
- **CORS**: `CORS_ORIGINS`, `CORS_ALLOWED_METHODS`, `CORS_ALLOWED_HEADERS`, `CORS_EXPOSED_HEADERS`, `CORS_MAX_AGE`, `CORS_ALLOW_CREDENTIALS`, `CORS_TENANT_DOMAIN_PATTERN`.
- **Rate Limiting**: `AUTH_LOGIN_LIMIT/WINDOW`, `AUTH_REFRESH_LIMIT/WINDOW`, `AUTH_LOGOUT_LIMIT/WINDOW`, `AUTH_ME_LIMIT/WINDOW`.
- **Argon2id & Password Policy**: `ARGON2_MEMORY_COST`, `ARGON2_TIME_COST`, `ARGON2_PARALLELISM`, `ARGON2_HASH_LENGTH`, `PASSWORD_MIN_LENGTH`, `PASSWORD_MAX_LENGTH`, `PASSWORD_REQUIRE_UPPERCASE`, `PASSWORD_REQUIRE_LOWERCASE`, `PASSWORD_REQUIRE_NUMBER`, `PASSWORD_REQUIRE_SPECIAL_CHAR`, `PASSWORD_HISTORY_LIMIT`.
- **Frontend (`VITE_*`)**: `VITE_API_BASE_URL`, `VITE_APP_TITLE`, `VITE_ENABLE_MSW`, `VITE_ENABLE_TELEMETRY`.
- **Nx Windows Stability**: `NX_ISOLATED_PLUGINS`, `NX_PLUGIN_NO_TIMEOUTS`.
- **Storage**: `STORAGE_PROVIDER`, `STORAGE_LOCAL_ROOT`, `STORAGE_S3_ENDPOINT`, `STORAGE_S3_REGION`, `STORAGE_S3_BUCKET`, `STORAGE_S3_ACCESS_KEY_ID`, `STORAGE_S3_SECRET_ACCESS_KEY`, `STORAGE_S3_FORCE_PATH_STYLE`, `STORAGE_MAX_FILE_SIZE_BYTES`, `STORAGE_SIGNED_URL_EXPIRATION_SECONDS`, `STORAGE_TENANT_QUOTA_BYTES`.
- **AI / Ollama**: `AI_ENABLED`, `AI_LLM_PROVIDER`, `AI_EMBEDDING_PROVIDER`, `AI_OLLAMA_BASE_URL`, `AI_OLLAMA_REQUEST_TIMEOUT_MS`, `AI_OLLAMA_HEALTH_TIMEOUT_MS`, `AI_CHAT_MODEL`, `AI_CHAT_TEMPERATURE`, `AI_CHAT_MAX_OUTPUT_TOKENS`, `AI_CHAT_CONTEXT_WINDOW`, `AI_CHAT_MAX_CONCURRENT_REQUESTS`, `AI_EMBEDDING_MODEL`, `AI_EMBEDDING_DIMENSIONS`, `AI_EMBEDDING_BATCH_SIZE`, `AI_EMBEDDING_MAX_CONCURRENT_REQUESTS`, `AI_HEALTH_CHECK_ENABLED`, `AI_PROVIDER_STARTUP_CHECK`, `AI_PROVIDER_FAILURE_THRESHOLD`, `AI_PREVIEW_TOKEN_SECRET`.
