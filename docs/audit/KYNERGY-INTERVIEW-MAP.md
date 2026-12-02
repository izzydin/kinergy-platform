# KYNERGY — Senior Engineering Interview Preparation Map

## 1. Full-Stack & Frontend Architecture

### 1.1 In-Memory Access Token + HttpOnly Refresh Cookie (`AuthTokenStore` & `AuthTransportManager`)

- **What it is**: Storing short-lived JWT access tokens in JS memory (`auth-token-store.ts`) paired with HttpOnly refresh cookies and a single-flight concurrency lock (`auth-transport.ts`).
- **Why Kynergy uses it**: Prevents XSS from exfiltrating access tokens from `localStorage`/`sessionStorage` while avoiding thundering-herd 401 refresh storms.
- **Alternatives**: Pure cookie-based sessions (BFF), `localStorage` JWTs.
- **Trade-offs**: Requires silent refresh on page reload (`BOOTSTRAPPING` state in `useAuthState`); slightly more complex interceptor logic.
- **Senior Concepts**: XSS vs CSRF threat models, single-flight promise deduplication, `credentials: 'same-origin'`, `X-Retry-Attempt` loop prevention.
- **Interview Questions**:
  1. Why store the access token in memory instead of `localStorage`, and how do you handle page refreshes?
  2. How do you prevent 10 concurrent 401 responses from triggering 10 refresh token rotation calls (which would trigger replay detection)?
  3. How do you coordinate TanStack Query cache clearing on logout or 401 failure?

### 1.2 TanStack Query + URL-Driven Server State (`useTableUrlState` & `createQueryClient`)

- **What it is**: Server-state caching (`@tanstack/react-query`) combined with URL-synchronized table pagination/filtering (`use-table-url-state.ts`, `@tanstack/react-table`).
- **Why Kynergy uses it**: Makes filtered/paginated views shareable, bookmarkable, and resilient to browser navigation while deduplicating network requests.
- **Alternatives**: Redux Toolkit Query, SWR, client-side state.
- **Trade-offs**: URL param serialization/deserialization overhead; requires careful hierarchical query keys (`clientQueryKeys`) for targeted invalidation.
- **Senior Concepts**: `staleTime` vs `gcTime`, `keepPreviousData`, optimistic updates with rollback, exponential backoff skipping 4xx errors.
- **Interview Questions**:
  1. How do you design hierarchical query keys so mutations invalidate only the affected lists/details?
  2. Why skip automatic retries on 4xx HTTP errors while retrying 5xx/network errors?
  3. How does `useTableUrlState` prevent excessive API calls during search typing?

---

## 2. Backend Architecture & Persistence

### 2.1 Modular Monolith + Clean / Hexagonal Architecture (`packages/core`, `modules/client`, `apps/api`)

- **What it is**: Single deployable NestJS process with strict bounded-context isolation, pure TS domain/application layers (`@kinergy-platform/core`), and swappable Prisma/HTTP adapters (`@kinergy-platform/core/server`).
- **Why Kynergy uses it**: Enforces domain purity and testability (367 unit tests in `packages/core` with zero DB/NestJS boot) without distributed-systems overhead.
- **Alternatives**: Microservices, traditional layered MVC/CRUD.
- **Trade-offs**: Verbose NestJS `useFactory` DI wiring; risk of cross-module coupling (`SalesModule` <-> `KinesiologyModule` `forwardRef()`).
- **Senior Concepts**: Dependency Inversion Principle (Ports & Adapters), bounded context facades (`ClientFacade`), `AggregateRoot` & `ValueObject` invariants.
- **Interview Questions**:
  1. How do you prevent Prisma or NestJS types from leaking into your domain layer in a TypeScript monorepo?
  2. When would you extract a bounded context from Kynergy's modular monolith into a microservice, and what seams already exist (`ClientFacade`, ports)?
  3. How do you handle cross-context validation (e.g., `CompositeSaleSourceValidatorAdapter`) without creating tight coupling?

### 2.2 Refresh Token Rotation with Family Replay Detection (`RefreshTokenUseCase`)

- **What it is**: Issuing a new refresh token on every `/auth/refresh` inside a DB transaction and revoking the entire `familyId` if a previously used/revoked token is replayed.
- **Why Kynergy uses it**: Detects stolen refresh tokens immediately and invalidates the entire session family.
- **Alternatives**: Stateless long-lived refresh tokens, sliding-window sessions.
- **Trade-offs**: Requires DB state (`RefreshToken` table) and atomic transactions (`PrismaUnitOfWork` + `AsyncLocalStorage`).
- **Senior Concepts**: `AsyncLocalStorage` Unit of Work propagation, Argon2id vs PBKDF2, constant-time/dummy hash verification against timing attacks (`DUMMY_ARGON2_HASH`).
- **Interview Questions**:
  1. Walk through what happens when an attacker replays a rotated refresh token.
  2. How does `PrismaService` propagate a transaction client across multiple repositories without passing `tx` to every method signature?
  3. Why did Kynergy implement a `DUMMY_ARGON2_HASH` check when a user email is not found during login?

### 2.3 Multi-Tenancy Without PostgreSQL RLS (`AI-10.2-POSTGRES-RLS-DECISION.md`)

- **What it is**: Enforcing tenant isolation via application-derived `tenantId` (`AuthenticatedUserContext`, `@TrustedAi()`) and parameterized SQL `WHERE tenant_id = ...` predicates rather than Postgres RLS.
- **Why Kynergy uses it**: Avoids Prisma connection-pool session variable (`SET LOCAL`) bleed risks and prevents RLS predicates from degrading `pgvector` HNSW index query plans.
- **Alternatives**: PostgreSQL RLS, schema-per-tenant, database-per-tenant.
- **Trade-offs**: Requires disciplined `tenantId` filtering in every repository query; some legacy tables (`Client`, `Appointment`) still lack `tenant_id` columns.
- **Senior Concepts**: Connection pooling (`PgBouncer`/Prisma) vs session state, HNSW index selectivity, defense-in-depth (`@TrustedAi` ignoring client-supplied `tenantId`).
- **Interview Questions**:
  1. Why can PostgreSQL RLS be dangerous with connection-pooled ORMs like Prisma, and how can it affect `pgvector` HNSW index performance?
  2. How do you prevent IDOR/cross-tenant data leaks when RLS is not enabled?

---

## 3. AI Engineering & Agentic AI

### 3.1 Hybrid RAG with `pgvector` HNSW + `tsvector` GIN + RRF (`SecureSemanticSearchService`)

- **What it is**: Parallel semantic search (`<=>` cosine over 1024-dim `bge-m3` embeddings) and lexical search (`ts_rank` over `tsvector` GIN) fused via Reciprocal Rank Fusion (`k=60`).
- **Why Kynergy uses it**: Pure vector search misses exact clinical codes/acronyms; pure keyword search misses semantic synonyms. Running both in PostgreSQL avoids operating a separate vector DB.
- **Alternatives**: Pinecone/Qdrant + Elasticsearch, BM25-only.
- **Trade-offs**: PostgreSQL HNSW memory footprint; `LocalCrossEncoderRerankingAdapter` currently defaults to a heuristic mock rather than a neural cross-encoder.
- **Senior Concepts**: HNSW (`m`, `ef_construction`) vs IVFFlat vs Exact Scan, RRF score fusion, `IndexGeneration` blue-green atomic promotion (`unique_active_index_generation_per_tenant`).
- **Interview Questions**:
  1. Why combine dense vector search with `tsvector` lexical search using RRF instead of summing raw cosine and `ts_rank` scores?
  2. How does Kynergy's `IndexGeneration` table enable zero-downtime re-indexing when changing chunking or embedding models?
  3. What happens during ingestion if embedding generation fails halfway through a document? (Explain why embeddings are generated outside DB transactions.)

### 3.2 Structure-Aware Chunking & Grounded Generation (`StructureAwareChunkerService`, `RAGOrchestratorService`)

- **What it is**: Deterministic BPE-tokenized chunking (400–500 tokens, 60-token overlap) preserving headings/tables/code blocks, paired with application-level abstention (`minSimilarity < 0.60`), XML prompt isolation, and post-generation `CitationValidatorService`.
- **Why Kynergy uses it**: Fixed character splitting breaks clinical negations and tables; post-generation citation validation prevents hallucinated sources.
- **Alternatives**: RecursiveCharacterTextSplitter, unconstrained LLM responses.
- **Trade-offs**: Higher ingestion complexity; strict JSON output mode (`format: 'json'`) can occasionally fail parsing (handled by `GroundedGenerationService` retry).
- **Senior Concepts**: Token budget allocation (`chatContextWindow - chatMaxTokens - systemPrompt`), dropping whole chunks vs mid-text truncation, authoritative metadata resolution.
- **Interview Questions**:
  1. Why drop complete lower-ranked chunks when hitting the context window limit instead of truncating the last chunk mid-sentence?
  2. How does `CitationValidatorService` prevent the LLM from fabricating citations or exfiltrating data via Markdown images?

### 3.3 AI Security & Read-Only Orchestration (`AI-10.4-READ-ONLY-ORCHESTRATION.md`)

- **What it is**: Defense-in-depth against indirect prompt injection (`SuspiciousContentDetector`, XML delimiters, history sanitization) and deterministic prohibition of tool execution (`ToolExecutionPolicyGuard`, zero tool schemas sent to Ollama).
- **Why Kynergy uses it**: In a clinical/business platform, an injected document must never trigger unauthorized state mutations (e.g., creating sales or modifying patient records).
- **Alternatives**: Agentic tool-calling with human-in-the-loop confirmation, LLM-based guardrails.
- **Trade-offs**: Read-only assistant cannot perform actions for the user; regex-based `SuspiciousContentDetector` can have false positives/negatives compared to classifier guardrails.
- **Senior Concepts**: Indirect prompt injection, confused deputy problem, fail-closed `VisibilityScope` RBAC pre-filtering, ZIP-bomb/macro/ClamAV upload defense.
- **Interview Questions**:
  1. How do you enforce RBAC on RAG retrieval so a receptionist cannot infer management-only documents from LLM answers?
  2. Why did Kynergy enforce read-only orchestration deterministically in code (`ToolExecutionPolicyGuard`) rather than relying solely on system prompt instructions?
  3. What file-upload attack vectors are mitigated in `DocumentContentValidatorService` and `ParserSandboxService`?
