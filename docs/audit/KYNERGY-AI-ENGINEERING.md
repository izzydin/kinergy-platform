# KYNERGY — AI Engineering Audit (Kynergy Intelligence)

## 1. Executive Reality Check: Real vs. Mocked / Simulated

| Component                        | Implementation Reality                                                                 | Default Runtime State               | Evidence                                                                    |
| :------------------------------- | :------------------------------------------------------------------------------------- | :---------------------------------- | :-------------------------------------------------------------------------- |
| **AI Subsystem Gate**            | Configurable via env (`AI_ENABLED`)                                                    | **Disabled (`false`)**              | `apps/api/src/ai/config/ai.config.ts:65-75`                                 |
| **Chat LLM (`qwen3:4b`)**        | **REAL** HTTP `fetch` to Ollama `/api/generate` (`OllamaLLMAdapter`)                   | **`mock`** (`MockLLMAdapter`)       | `ai.module.ts:481-490`, `ollama-llm.adapter.ts`                             |
| **Embeddings (`bge-m3:latest`)** | **REAL** HTTP `fetch` to Ollama `/api/embeddings` (`OllamaEmbeddingAdapter`, 1024-dim) | **`mock`** (`MockEmbeddingAdapter`) | `ai.module.ts:492-501`, `ollama-embedding.adapter.ts`                       |
| **Document Parsing**             | **REAL** (`unpdf`, `mammoth`, `marked`, `TextDecoder`)                                 | **Active**                          | `apps/api/src/ai/adapters/parsers/*.ts`                                     |
| **Semantic Search**              | **REAL** PostgreSQL `pgvector` HNSW cosine (`<=>`)                                     | **Active** (when AI enabled)        | `prisma-semantic-retrieval.repository.ts`                                   |
| **Lexical Search**               | **REAL** PostgreSQL `tsvector` GIN + `ts_rank` + `websearch_to_tsquery`                | **Active** (when AI enabled)        | `prisma-lexical-retrieval.repository.ts`                                    |
| **Reranker**                     | **MOCK / HEURISTIC** (`scoreWithSimulatedCrossAttention`) or optional HTTP/TEI sidecar | **Disabled (`false`, `'mock'`)**    | `local-cross-encoder-reranking.adapter.ts:158-250`                          |
| **Conversation Persistence**     | **REAL** PostgreSQL (`AiConversationModule`) + legacy in-memory `Map` (`AiModule`)     | **Active (DB)**                     | `ai-conversation.module.ts`, `in-memory-conversation-repository.adapter.ts` |

---

## 2. Infrastructure

- **Configuration (`apps/api/src/ai/config/ai.config.ts:65-133`)**:
  - `ollamaBaseUrl`: `'http://127.0.0.1:11434'`
  - `chatModel`: `'qwen3:4b'` (GGUF `Q4_K_M`, 4.0B params per `docs/ai/AI-02-INFRASTRUCTURE.md:86-100`)
  - `embeddingModel`: `'bge-m3:latest'` (`F16`, 566.7M params, strictly **1024 dimensions** enforced by `OllamaEmbeddingAdapter.BGE_M3_DIMENSIONS = 1024` and DB `CHECK ("dimensions" = 1024)`)
  - `requestTimeoutMs: 30000`, `healthTimeoutMs: 3000`, `chatTemperature: 0.2`, `chatMaxTokens: 512`, `chatContextWindow: 4096`, `chatMaxConcurrent: 1`, `embeddingBatchSize: 16`, `embeddingMaxConcurrent: 2`, `failureThreshold: 3`.
- **Docker & Network Isolation**:
  - PostgreSQL + pgvector uses `pgvector/pgvector:pg16` across all Compose files.
  - `docker-compose.production.yml:96-119` defines an optional `ollama` service (`profiles: ['ai']`, `ollama/ollama:0.5.7`, `mem_limit: 8g`, `pids_limit: 256`, `cap_drop: [ALL]`) attached exclusively to `kinergy_ai_internal` (`internal: true`, no host ports).
- **Vector Benchmarking (`scripts/benchmark-vector-index.ts`)**:
  - Evaluates 20,000 synthetic 1024-dim vectors across Exact Scan, IVFFlat (`lists=100`), and HNSW (`m=16, ef_construction=64`), restoring production HNSW cosine index `idx_document_embeddings_hnsw`.
- **Health Endpoint (`apps/api/src/ai/controllers/ai-health.controller.ts:16-22`)**:
  - `GET /api/v1/ai/health` inspects Ollama `/api/tags` and `/api/ps` (VRAM residency) when `llmProvider === 'ollama'`.

---

## 3. Document Ingestion

- **Upload Endpoints (`apps/api/src/ai/controllers/ai-document.controller.ts`)**:
  - `POST /api/v1/ai/knowledge/documents` and `POST /:id/versions` (`AuthenticationGuard`, `AuthorizationGuard`, `@RequirePermissions(PERMISSIONS.AI.DOCUMENTS_UPLOAD)`).
  - Multer limits: `fileSize: 10 MB`, `files: 1`, `fields: 10`, `parts: 15`.
- **Two-Phase Upload (`SecureDocumentUploadService.uploadDocument`, `secure-document-upload.service.ts:95-292`)**:
  1. Validates tenant/user & SHA-256 deduplication.
  2. Runs `DocumentContentValidatorService.validate()` (`document-content-validator.service.ts:76-411`): magic bytes sniffing (`%PDF-`, `PK\x03\x04`, strict UTF-8), rejects PDF `/Launch`/`/JavaScript`/`/JS`, checks DOCX ZIP central directory (max 1,000 entries, max 50 MB uncompressed, max 100:1 compression ratio, path traversal, no nested archives).
  3. Runs `StreamMalwareScannerAdapter` (`stream-malware-scanner.adapter.ts:34-267`): built-in EICAR/MZ/ELF/VBA heuristics + optional ClamAV `zINSTREAM` TCP daemon (fail-closed).
  4. Uploads to `ObjectStoragePort` under tenant partition with opaque UUID key.
  5. Persists `KnowledgeDocument`, `DocumentVersion`, `IngestionJob` (compensating storage delete on DB error) and triggers `IngestionOrchestratorService.processJob()` asynchronously.
- **Parsing & Sandbox (`apps/api/src/ai/adapters/parsers/`, `ParserSandboxService`)**:
  - PDF (`unpdf`, max 500 pages, rejects `/Encrypt` & scanned/OCR-required PDFs), DOCX (`mammoth`, disables `externalFileAccess` & images, rejects macros), Markdown (`marked.lexer` AST, strips HTML/scripts), Plain Text (`TextDecoder` UTF-8/ISO-8859-1).
  - `ParserSandboxService`: 30s timeout, 5M char cap, strips ANSI/control chars, redacts secrets/paths.
- **Chunking & Vector Indexing**:
  - Lifecycle: `UPLOADED -> VALIDATING -> PROCESSING -> INDEXING -> READY` (with cooperative cancellation & crash recovery).
  - `StructureAwareChunkerService` (`structure-aware-chunker.service.ts:92-132`) uses `DeterministicBpeTokenizerAdapter`: target `450` tokens, min `400`, max `500`, overlap `60` tokens, preserving sections, table headers, and code fences.
  - `EmbeddingGenerationPipelineService` batches 16 chunks outside DB transactions; `VectorIndexingOrchestratorService` persists via `PrismaVectorStoreRepository` into `document_embeddings` linked to `index_generations`.

---

## 4. Retrieval

- **Orchestration (`SecureSemanticSearchService.execute`, `secure-semantic-search.service.ts:84-268`)**:
  - Modes: `SEMANTIC` (default), `KEYWORD`, `HYBRID`. Default `topK: 5` (max `50`), `minSimilarity: 0.6`.
- **Semantic Search (`PrismaSemanticRetrievalRepository`)**:
  - Parameterized `$queryRawUnsafe` using pgvector `<=>` cosine distance (`1 - (de."embedding" <=> $1::vector)`), ordered by distance + `de.id`.
- **Lexical Search (`PrismaLexicalRetrievalRepository`)**:
  - Parameterized `$queryRawUnsafe` using PostgreSQL `ts_rank`, `websearch_to_tsquery`, and stored generated `kc."tsv"` (`tsvector` GIN) with `'english'`/`'spanish'` `regconfig`.
- **Hybrid & RRF (`SecureSemanticSearchService.executeHybridSearch`, L578–839)**:
  - Concurrent semantic + lexical arms (`limit: 20` each) via `Promise.allSettled`, fused with `ReciprocalRankFusion.fuse` (`k = 60`).
- **Reranking (`LocalCrossEncoderRerankingAdapter`, L34–258)**:
  - Disabled by default. `'mock'` mode computes a deterministic heuristic from token overlap, phrase match, and base similarity; `'tei'`/`'http'` mode calls external `POST {endpoint}/rerank` (80ms timeout, circuit-broken).
- **Filtering & Isolation**:
  - `RetrievalSecurityPolicyService` maps user roles to `VisibilityScope` (`ALL_STAFF`, `CLINICAL_STAFF`, `MANAGEMENT`).
  - SQL enforces `tenant_id` on `ig`, `kd`, `kc`, `kd.deleted_at IS NULL`, `ig.status = 'ACTIVE'`, and fail-closed `visibility_scope` filtering.

---

## 5. Generation & Citation Validation

- **RAG Orchestration (`RAGOrchestratorService.execute`, `rag-orchestrator.service.ts:126-300+`)**:
  - Enforces **application-level abstention** without calling Ollama if 0 chunks return or `topSimilarityScore < 0.60`.
- **Context Assembly (`RAGContextBuilderService`, `rag-context-builder.service.ts:45-130`)**:
  - Allocates token budget within `4096` window, drops complete lower-ranked chunks rather than mid-text slicing, wraps evidence in XML `<retrieved_evidence>`/`<evidence_chunk>`, filters version contamination, and drops `SUSPICIOUS_HIGH` chunks.
- **Prompt Template (`packages/core/src/ai/domain/prompts/rag-prompt.template.ts`)**:
  - Version `kinergy-rag-v1.0.0`. `<developer_instructions>` enforces grounding, clinical negation preservation, abstention, anti-injection, and strict JSON output (`answer`, `grounded`, `citedChunkIds`, `abstentionReason`, `confidence`).
- **Ollama Invocation (`OllamaLLMAdapter`, `ollama-llm.adapter.ts:45-374`)**:
  - Direct HTTP `fetch` to `/api/generate` (`format: 'json'`, `think: false`, `temperature: 0.2`, `num_predict: 512`, `num_ctx: 4096`), `chatMaxConcurrent: 1`, 30s `AbortController` timeout, circuit breaker (`failureThreshold: 3`), and 1 retry on malformed JSON (`GroundedGenerationService`).
- **Citation Validation (`CitationValidatorService`, `citation-validator.service.ts:39-177`)**:
  - Strips fabricated `citedChunkIds`, resolves title/page/score authoritatively from stored evidence, overrides `grounded = false` on zero verified citations, and strips `<img>`/`<script>` exfiltration vectors.

---

## 6. Conversation Management

- **DB-Backed Subsystem (`AiConversationModule`, `ai-conversation.controller.ts`)**:
  - Persists `AiConversation`, `AiConversationTurn`, `AiConversationMessage`, `AiConversationCitation`, `AiMessageFeedback`, and `AiConversationAuditLog` via Prisma repositories + `PrismaAiConversationTransactionRunner` (retry on `P2034`, `P1017`, `P2024`, `40001`, `40P01`).
  - `AiTurnDispatcherService` executes turns asynchronously via `RAGTurnPipelineAdapter` -> `RAGOrchestratorService`; `AiTurnGenerationWorker` recovers stalled turns (15s poll, 5m stale threshold).
  - Enforces creator ownership (`conv.userId === userId`) via `@TrustedAi()`, except `PrivilegedInspectConversationUseCase` (`audit-inspect`).
- **Frontend (`apps/web/src/modules/intelligence/`)**:
  - Zod-validated API clients for `/api/v1/ai/health`, `/api/v1/ai/knowledge/documents`, `/api/v1/ai/conversations`, and stateless `/api/v1/ai/knowledge/query`.

---

## 7. AI Security & Evaluation

- **Prompt Injection Defense**:
  - XML delimiter isolation + entity escaping + `validatePromptStructure`.
  - `SuspiciousContentDetector` (`suspicious-content-detector.service.ts`): 19 deterministic regex rules across 8 categories (`SYSTEM_OVERRIDE`, `PROMPT_EXTRACTION`, `UNAUTHORIZED_ACCESS`, `PRIVILEGED_ACTION`, `IDENTITY_HIJACK`, `ENCODED_PAYLOAD`, `DATA_EXFILTRATION`, `CITATION_FORGERY`).
  - `ConversationHistoryManagerService` strips client-supplied `system` roles.
- **Read-Only Orchestration (`AI-10.4-READ-ONLY-ORCHESTRATION.md`)**:
  - Zero tool/function schemas sent to Ollama; `ToolExecutionPolicyGuard` throws `ToolExecutionProhibitedException` on any tool call; `AiModule` has zero DI imports of domain mutation modules.
- **Provider & Network Security**:
  - Rejects credentials embedded in Ollama URLs; production Docker isolates Ollama on `kinergy_ai_internal` (`internal: true`).
  - Global `CustomThrottlerGuard` (120 req/60s) + `chatMaxConcurrent: 1`.
- **AI Evaluation & Tests (263 AI spec files: 121 `apps/api`, 75 `packages/core`, 67 `apps/web`)**:
  - **Live Hardware Spec**: `ollama-live.integration.spec.ts` tests real local `qwen3:4b` and `bge-m3:latest` (skips if Ollama is offline).
  - **Chunking Quality Evaluation**: `evaluation-runner.ts` runs real parsers/chunker over an 11-document synthetic corpus.
  - **Retrieval & Security Specs**: DB integration tests for semantic/lexical/hybrid retrieval, `adversarial-prompt-injection-corpus.spec.ts`, `llm-security-evaluation.spec.ts` (mocked/captured payloads), `read-only-orchestration-security.spec.ts`, and `ai-09-10-it08-e2e-acceptance.spec.tsx`.
