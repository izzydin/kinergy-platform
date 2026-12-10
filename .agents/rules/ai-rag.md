---
trigger: model_decision
description: 'Apply when working in apps/api/src/ai, packages/core/src/ai, apps/web/src/modules/intelligence, or docs/ai, or modifying RAG ingestion, chunking, BGE-M3/Qwen3 4B, pgvector search, or AI security.'
---

# Kinergy Intelligence (AI / RAG) Architecture & Constraints

## Module Locations

- **Core Domain & Ports:** `packages/core/src/ai/`
- **Backend API & Pipeline:** `apps/api/src/ai/` (`controllers/`, `conversation/`, `services/`, `adapters/`, `alerting/`, `observability/`, `config/ai.config.ts`, `ai.module.ts`, `ai.tokens.ts`)
- **Frontend Workspace:** `apps/web/src/modules/intelligence/` (`assistant/`, `knowledge/`, `navigation/`, `routes/`)
- **Schema:** `prisma/schema.prisma` (`KnowledgeDocument`, `DocumentVersion`, `IngestionJob`, `KnowledgeChunk`, `EmbeddingProfile`, `IndexGeneration`, `DocumentEmbedding`, `VectorIndexingJob`, `DocumentDeletionJob`, `AiConversation`, `AiConversationTurn`, `AiConversationMessage`, `AiConversationCitation`, `AiMessageFeedback`, `AiConversationAuditLog`)

## Document Ingestion & Lifecycle

- **Supported Formats:** PDF (`unpdf`), DOCX (`mammoth`), Markdown, Plain Text (`CompositeDocumentParserAdapter` + `ParserSandboxService`).
- **Upload Security (`SecureDocumentUploadService`):** Enforces 10 MB max (`maxDocumentSizeBytes`), MIME allowlist, magic-byte validation, `IMalwareScannerPort` hook, SHA-256 versioning (`DocumentVersion`), and tenant storage quotas.
- **Lifecycle:** `DRAFT -> INGESTING -> INDEXED` (or `FAILED` with `IngestionRetryPolicy` & `IngestionRecoveryWorker`). Deletion uses `DocumentDeletionJob`, `DeletionOrchestrationService`, and `DeletionReconciliationService` to propagate cleanup across storage and vectors.

## Chunking, Embeddings & Independent Tokenizers

- **Structure-Aware Chunking (`StructureAwareChunkerService`):** Target `450` tokens (min `400`, max `500`), `60`-token sentence-aligned overlap. Preserves markdown headers, repeats table headers on splits, respects code fences and Spanish/English abbreviations, and generates deterministic RFC 4122 UUIDs.
- **Independent Tokenizer & Token Accounting (`DeterministicBpeTokenizerAdapter`):** Implements `ITokenizerPort` 100% in-process (zero network/Ollama/Python dependency), calibrated for XLM-RoBERTa / BGE-M3 Spanish and English subword distributions (`8192` max context). Used consistently for chunking, history windowing (`chatMaxHistoryTokens: 500`, `chatMaxHistoryTurns: 10`), and context budgeting.
- **Embeddings (`OllamaEmbeddingAdapter`):** Targets `bge-m3:latest` producing `1024`-dimensional L2-normalized dense vectors (batch size `16`), persisted in `DocumentEmbedding` (`Unsupported("vector(1024)")`, `vector_cosine_ops`).

## Retrieval, Hybrid Search, Reranking & Context Assembly

- **Semantic & Full-Text Retrieval:** PostgreSQL `pgvector` cosine distance (`<=>`) combined with `KnowledgeChunk.tsv` (`tsvector` + `ts_rank_cd`) via Reciprocal Rank Fusion (RRF, `retrievalRrfConstant: 60`, candidate limit `20`). `retrievalSearchMode` supports `SEMANTIC` (default), `KEYWORD`, or `HYBRID`; default `topK: 5` (max `50`), similarity threshold `0.6`.
- **Optional Reranking:** `LocalCrossEncoderRerankingAdapter` (`bge-reranker-m3`) is **disabled by default** (`retrievalRerankerEnabled: false`, `retrievalRerankerProvider: 'mock'`, `80ms` timeout). Do not assume reranking is active unless explicitly enabled.
- **Context Assembly (`RAGContextBuilderService`):** Deduplicates by `chunkId`, enforces strict evidence token ceiling (`2200` tokens), preserves document/ranking order, and **never** silently substring-truncates text (to preserve clinical negations such as `"no realizar carga"`); drops complete lower-ranked chunks when over budget.

## Grounded Generation, Attribution & Persistence

- **Generation (`GroundedGenerationService` / `OllamaLLMAdapter`):** Targets `qwen3:4b` (`chatContextWindow: 4096`, `chatMaxTokens: 512`, `chatTemperature: 0.2` / `0.1` in RAG prompt config, JSON-schema constrained output).
- **Source Attribution (`CitationValidatorService`):** Validates cited `chunkId`s against supplied context, prunes hallucinated citations, enriches `RAGSourceCitation` metadata, and enforces abstention when evidence is insufficient.
- **Conversation Persistence:** Persisted in PostgreSQL via Prisma (`AiConversation*` models, `PersistMessageStateUseCase`, `ExecuteConversationTurnUseCase`, `LoadCanonicalConversationHistoryUseCase`) with `conversationTtlHours: 24`. Note: `InMemoryConversationRepositoryAdapter` also exists for legacy/isolated tests—verify which repository binding is active before assuming persistence behavior.

## Timeouts, Resilience & Security Boundaries

- **Pipeline Timeouts (`DEFAULT_AI_CONFIG`):** `retrievalTimeoutMs: 5000`, `contextBuilderTimeoutMs: 1000`, `generationTimeoutMs: 20000` (overall request `30000`, health `3000`), `generationMaxRetries: 1`, plus circuit breakers (`failureThreshold: 3`).
- **Tenant & Document Authorization:** `RetrievalSecurityPolicyService` enforces pre-retrieval `tenant_id` filtering and RBAC scope ceilings before any chunk reaches context assembly. Frontend Knowledge Center (`/intelligence/knowledge`) is role-guarded (`IntelligenceKnowledgeGuard`).
- **Prompt Injection Defenses (AI-10.4):** Structural XML trust boundaries (`<developer_instructions>`, `<retrieved_evidence>`, `<user_query>`), 5-character XML escaping, deterministic `SuspiciousContentDetector`, unconditional read-only `ToolExecutionPolicyGuard`, and output sanitization.

## Provider Configuration & Mock-vs-Production Status

- **Safe Defaults (`DEFAULT_AI_CONFIG`):** `AI_ENABLED=false`, `AI_LLM_PROVIDER=mock`, `AI_EMBEDDING_PROVIDER=mock`, `AI_OLLAMA_BASE_URL=http://127.0.0.1:11434`.
- **Implementation vs. Runtime Status:** The Clean Architecture RAG pipeline, security defenses, and UI are implemented and tested, **but live inference requires explicit runtime configuration** (`AI_ENABLED=true`, `ollama` providers, active Ollama daemon on port `11434` with `qwen3:4b` and `bge-m3:latest` pulled, and ingested knowledge documents). Never describe mock responses or unconfigured environments as live production inference.
