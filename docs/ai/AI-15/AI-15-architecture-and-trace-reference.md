# AI-15 — LangSmith Architecture and Trace Reference

**Authoritative Sources:** `apps/api/src/ai/observability/`, `apps/api/src/ai/services/rag/`, `apps/api/src/ai/agent/`, `packages/core/src/ai/`

---

## 1. Responsibility Boundaries (LangSmith vs. AI-11/Prometheus vs. AI-12)

| System                                                                   | Authoritative Responsibility                                                                                                   | Dependency Direction                                                                 |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------ |
| **AI-11 & Prometheus (`AiMetricsService`, `StructuredAiLoggerService`)** | Operational counters, gauges, histograms, SLO alerting, and structured JSON logs                                               | Always active & independent of LangSmith                                             |
| **AI-12 (`kynergy-eval-v1`, `kinergy-scheduling-eval-v1`)**              | Canonical evaluation datasets, ground truth, evaluators, `ExperimentManifest`, and CI regression gates                         | Canonical authority; zero `langsmith` imports in `packages/core`                     |
| **AI-15 LangSmith (`LangSmithRunTracerAdapter`)**                        | Optional, asynchronous, metadata-only execution tracing for RAG & LangGraph debugging and one-way dataset/experiment mirroring | Strictly optional infrastructure adapter (`IAiRunTracerPort` / `AI_RUN_TRACER_PORT`) |

```mermaid
flowchart LR
  App["RAG & LangGraph Application Core"] -->|"IAiRunTracerPort (Hexagonal Port)"| Router{"AI_LANGSMITH_ENABLED?"}
  Router -->|"false (default) / missing key"| Noop["NoopRunTracerAdapter"]
  Router -->|"true + API key"| Adapter["LangSmithRunTracerAdapter"]
  Adapter --> Sanitizer["LangSmithPayloadSanitizer (Allowlist + Redaction)"]
  Sanitizer --> Queue["LangSmithDeliveryQueue (500 items / 2MB / 16KB)"]
  Queue -->|"Async HTTP (3s timeout, 1 retry)"| Cloud["LangSmith API"]
  App --> Prom["AiMetricsService (Prometheus) & StructuredAiLogger"]
```

---

## 2. Trace Model & Identifier Distinction

- **HTTP / App Request (`request_id`, `correlation_id`):** Identifies an incoming API request (`CorrelationContext`).
- **Execution (`execution_id`):** Identifies a single RAG or scheduling turn execution (`AiRunContextStore` via `AsyncLocalStorage`).
- **LangSmith Trace & Run (`traceId`, `runId`):** A root `startSpan` / `runInSpan` call generates a `runId` and root `traceId`; child spans inherit `traceId` and set `parentRunId = parent.runId`.
- **W3C Trace (`w3c_trace_id`):** Optional W3C `TraceContext` propagated from HTTP headers when present.
- **LangGraph Thread / Conversation (`threadId`, `conversationId`):** Identifies multi-turn stateful workflow persistence across requests. **Must never be conflated with `traceId`** — raw `conversationId` and `threadId` are excluded from exported LangSmith metadata.
- **Completion & Error Behavior:** Root and child spans complete via `end()` / `runInSpan` exit, recording `outcome` (`SUCCESS`, `EMPTY`, `ABSTAINED`, `PARTIAL_FALLBACK`, `CANCELLED`, `TIMEOUT`, `FAILED`, `COMPLETED`) and sanitized `error_category` / `error_code` on exceptions.

---

## 3. Naming Conventions (Verified in Source)

### 3.1 RAG Pipeline (`RAG_TRACE_OPERATIONS`, `rag-trace-topology.ts`)

| Constant             | Actual Span Name         | Stage Purpose                                                 |
| -------------------- | ------------------------ | ------------------------------------------------------------- |
| `ROOT`               | `rag.execute`            | Top-level RAG orchestration (`RAGOrchestratorService`)        |
| `QUERY_INITIALIZE`   | `rag.query.initialize`   | Request & tenant/security context initialization              |
| `QUERY_NORMALIZE`    | `rag.query.normalize`    | Query normalization (`QueryEmbeddingService`)                 |
| `EMBEDDING_GENERATE` | `rag.embedding.generate` | Query vector generation (`bge-m3:latest`)                     |
| `RETRIEVAL_HYBRID`   | `rag.retrieval.hybrid`   | Hybrid search coordination (`SecureSemanticSearchService`)    |
| `RETRIEVAL_VECTOR`   | `rag.retrieval.vector`   | Vector similarity search (`pgvector`)                         |
| `RETRIEVAL_FULLTEXT` | `rag.retrieval.fulltext` | Lexical/full-text search (PostgreSQL)                         |
| `RETRIEVAL_RRF`      | `rag.retrieval.rrf`      | Reciprocal Rank Fusion merging                                |
| `RERANK`             | `rag.rerank`             | Cross-encoder / local reranking                               |
| `CONTEXT_BUILD`      | `rag.context.build`      | Bounded XML context construction (`RAGContextBuilderService`) |
| `LLM_GENERATE`       | `rag.llm.generate`       | Grounded LLM generation (`GroundedGenerationService`)         |
| `CITATIONS_VALIDATE` | `rag.citations.validate` | Citation provenance validation (`CitationValidatorService`)   |
| `RESPONSE_FINALIZE`  | `rag.response.finalize`  | Final grounded/abstained response assembly                    |

### 3.2 Scheduling Agent (`SCHEDULING_TRACE_OPERATIONS`, `scheduling-trace-topology.ts`)

| Constant / Helper   | Actual Span Name               | Stage Purpose                                                                                    |
| ------------------- | ------------------------------ | ------------------------------------------------------------------------------------------------ |
| `ROOT`              | `scheduling.execute`           | Top-level scheduling turn (`SchedulingTurnRouterService`)                                        |
| `CLASSIFY`          | `scheduling.route.classify`    | Intent/routing classification (`SchedulingRoutingClassifierService`)                             |
| `LLM_EXTRACT`       | `scheduling.llm.extract`       | Entity extraction (`SchedulingIntentExtractorService`)                                           |
| `ROUTE`             | `scheduling.route`             | Route selection (`RAGTurnPipelineAdapter`)                                                       |
| `CONTINUITY`        | `scheduling.continuity`        | Workflow continuity resolution (`SchedulingConversationContinuityService`)                       |
| `GRAPH_INVOKE`      | `scheduling.graph.invoke`      | LangGraph invocation (`LangGraphExecutionService`)                                               |
| `node(name)`        | `scheduling.node.<nodeName>`   | Individual graph node execution (14 nodes in `SchedulingClarificationGraph`)                     |
| `tool(name)`        | `scheduling.tool.<toolName>`   | Allowlisted tool execution (`SchedulingToolBoundaryService`)                                     |
| `checkpoint(op)`    | `scheduling.checkpoint.<op>`   | `get_tuple`, `put`, `put_writes`, `list`, `delete_thread` (`PrismaLangGraphCheckpointerAdapter`) |
| `RESPONSE_FINALIZE` | `scheduling.response.finalize` | Final scheduling turn response                                                                   |

---

## 4. RAG & LangGraph Execution Paths

```text
rag.execute
├── rag.query.initialize
├── rag.query.normalize
├── rag.embedding.generate
├── rag.retrieval.hybrid
│   ├── rag.retrieval.vector
│   ├── rag.retrieval.fulltext
│   └── rag.retrieval.rrf
├── rag.rerank
├── rag.context.build
├── rag.llm.generate
├── rag.citations.validate
└── rag.response.finalize
```

- **Empty Retrieval & Abstention:** When retrieval returns `0` chunks or similarity falls below threshold (`0.5` / `0.60`), `rag.execute` short-circuits `rag.llm.generate`, emits `outcome: 'ABSTAINED'` and `abstention_reason`, and returns `grounded: false` with zero citations.
- **HITL Interruptions vs. Application Failures:** When `SchedulingClarificationGraph` reaches `NEEDS_CLARIFICATION` or `AWAITING_CONFIRMATION`, `LangGraphExecutionService` records `execution_mode`, `interrupt_count`, `interrupt_reason`, and `awaiting_action` as an expected workflow suspension (`INTERRUPTED`), **not** an error. Subsequent turns resume via `scheduling.checkpoint.get_tuple` (`execution_mode: 'RESUME'`, `recovery_status`).

---

## 5. Trace Metadata Reference (`langsmith-metadata.schema.ts`)

`LangSmithPayloadSanitizer` enforces `MAX_METADATA_KEYS_PER_EVENT = 64` and `MAX_SERIALIZED_EVENT_BYTES = 16_384`. Unknown keys are **dropped**.

| Field Name                                                                  | Type                           | Origin                                | Privacy & Export Behavior                                    |
| --------------------------------------------------------------------------- | ------------------------------ | ------------------------------------- | ------------------------------------------------------------ |
| `service`, `environment`, `subsystem`, `operation`                          | `string`                       | Adapter / topology                    | Safe static enum/identifier; exported                        |
| `provider`, `model`, `model_config`, `prompt_version`                       | `string`                       | AI config / LLM adapter               | Safe model metadata; exported                                |
| `search_mode`, `top_k`, `reranking_enabled`, `rrf_constant`                 | `string`/`int`/`bool`/`number` | Retrieval config                      | Safe config; exported                                        |
| `outcome`, `error_category`, `error_code`                                   | `string`                       | Execution / `ai-exception-classifier` | Sanitized enum; exported                                     |
| `correlation_id`, `request_id`, `execution_id`, `w3c_trace_id`              | `string`                       | `CorrelationContext` / `TraceContext` | Correlation IDs; exported                                    |
| `eval_run_id`, `eval_dataset_id`, `eval_case_id`                            | `string`                       | AI-12 evaluator context               | Synthetic eval IDs; exported                                 |
| `phase`, `intent`, `graph_id`, `graph_node`, `tool_name`                    | `string`                       | LangGraph / tool boundary             | Safe state enums; exported                                   |
| `grounded`, `abstention_reason`, `query_length`                             | `bool`/`string`/`int`          | RAG orchestrator                      | Safe metrics (no query text); exported                       |
| `duration_ms`, `candidate_count`, `result_count`, `retry_count`             | `number`/`int`                 | Stage timings & counts                | Safe operational counts; exported                            |
| `interrupt_count`, `interrupt_reason`, `awaiting_action`, `recovery_status` | `int`/`string`                 | HITL / checkpointer                   | Safe workflow state; exported                                |
| Raw `tenantId`, `userId`, `clientName`, `inputs`, `outputs`                 | —                              | Blocked by allowlist                  | **NEVER EXPORTED** (`INPUTS=false`, `OUTPUTS=false` default) |

---

## 6. Synthetic Trace Interpretation Examples

1. **Successful RAG Q&A:** `rag.execute` (`outcome: SUCCESS`, `grounded: true`) with all 12 child spans; `inputs`/`outputs` omitted.
2. **RAG Abstention:** `rag.execute` (`outcome: ABSTAINED`, `abstention_reason: LOW_SIMILARITY`, `grounded: false`); `rag.llm.generate` skipped.
3. **Scheduling Availability Query:** `scheduling.execute` $\to$ `scheduling.route.classify` (`intent: CHECK_AVAILABILITY`) $\to$ `scheduling.tool.check_appointment_availability` (`outcome: SUCCESS`); zero mutating tools.
4. **Appointment Creation (Confirmation):** Turn 1 ends `phase: AWAITING_CONFIRMATION`; Turn 2 (`scheduling_action: CONFIRM_OPERATION`) runs `scheduling.tool.create_appointment` once.
5. **Interrupted Scheduling Workflow:** `scheduling.graph.invoke` suspends (`interrupt_reason: MISSING_REQUIRED_ENTITIES`, `awaiting_action: CLARIFICATION`); `scheduling.checkpoint.put` persists state.
6. **Resumed Scheduling Workflow:** Next turn runs `scheduling.checkpoint.get_tuple` (`recovery_status: RESTORED`, `execution_mode: RESUME`) and completes workflow.
7. **Tool Failure:** `scheduling.tool.check_appointment_availability` records `outcome: FAILED`, `error_category: EXTERNAL_DEPENDENCY`; graph avoids `CONFIRMED`.
8. **Telemetry Delivery Failure:** `LangSmithDeliveryQueue` drops/retries on HTTP `401`/`429`/`ECONNREFUSED`; RAG/Scheduling completes normally and `AiMetricsService` remains unaffected.

---

## 7. Known Instrumentation Limitations

- **Disabled by Default:** `AI_LANGSMITH_ENABLED=false` emits zero spans (`NoopRunTracerAdapter`).
- **Uninstrumented Internal Helpers:** Low-level Prisma repository internals, NestJS middleware outside `ai-http-tracing.middleware.ts`, and `packages/core` pure domain methods do not emit separate LangSmith spans.
- **Native LangGraph Callbacks:** Routed through `LangSmithPayloadSanitizer`; raw graph state and message history are intentionally omitted when `AI_LANGSMITH_INPUTS_ENABLED=false` / `OUTPUTS_ENABLED=false`.
- **Bounded Queue Drops:** Under sustained outage (`> 500` events or `> 2 MB`), oldest/excess telemetry events are dropped to protect API memory.

| Constant             | Actual Span Name         | Stage Purpose                                                 |
| -------------------- | ------------------------ | ------------------------------------------------------------- |
| `ROOT`               | `rag.execute`            | Top-level RAG orchestration (`RAGOrchestratorService`)        |
| `QUERY_INITIALIZE`   | `rag.query.initialize`   | Request & tenant/security context initialization              |
| `QUERY_NORMALIZE`    | `rag.query.normalize`    | Query normalization (`QueryEmbeddingService`)                 |
| `EMBEDDING_GENERATE` | `rag.embedding.generate` | Query vector generation (`bge-m3:latest`)                     |
| `RETRIEVAL_HYBRID`   | `rag.retrieval.hybrid`   | Hybrid search coordination (`SecureSemanticSearchService`)    |
| `RETRIEVAL_VECTOR`   | `rag.retrieval.vector`   | Vector similarity search (`pgvector`)                         |
| `RETRIEVAL_FULLTEXT` | `rag.retrieval.fulltext` | Lexical/full-text search (PostgreSQL)                         |
| `RETRIEVAL_RRF`      | `rag.retrieval.rrf`      | Reciprocal Rank Fusion merging                                |
| `RERANK`             | `rag.rerank`             | Cross-encoder / local reranking                               |
| `CONTEXT_BUILD`      | `rag.context.build`      | Bounded XML context construction (`RAGContextBuilderService`) |
| `LLM_GENERATE`       | `rag.llm.generate`       | Grounded LLM generation (`GroundedGenerationService`)         |
| `CITATIONS_VALIDATE` | `rag.citations.validate` | Citation provenance validation (`CitationValidatorService`)   |
| `RESPONSE_FINALIZE`  | `rag.response.finalize`  | Final grounded/abstained response assembly                    |

### 3.2 Scheduling Agent (`SCHEDULING_TRACE_OPERATIONS`, `scheduling-trace-topology.ts`)

| Constant / Helper   | Actual Span Name               | Stage Purpose                                                                                    |
| ------------------- | ------------------------------ | ------------------------------------------------------------------------------------------------ |
| `ROOT`              | `scheduling.execute`           | Top-level scheduling turn (`SchedulingTurnRouterService`)                                        |
| `CLASSIFY`          | `scheduling.route.classify`    | Intent/routing classification (`SchedulingRoutingClassifierService`)                             |
| `LLM_EXTRACT`       | `scheduling.llm.extract`       | Entity extraction (`SchedulingIntentExtractorService`)                                           |
| `ROUTE`             | `scheduling.route`             | Route selection (`RAGTurnPipelineAdapter`)                                                       |
| `CONTINUITY`        | `scheduling.continuity`        | Workflow continuity resolution (`SchedulingConversationContinuityService`)                       |
| `GRAPH_INVOKE`      | `scheduling.graph.invoke`      | LangGraph invocation (`LangGraphExecutionService`)                                               |
| `node(name)`        | `scheduling.node.<nodeName>`   | Individual graph node execution (14 nodes in `SchedulingClarificationGraph`)                     |
| `tool(name)`        | `scheduling.tool.<toolName>`   | Allowlisted tool execution (`SchedulingToolBoundaryService`)                                     |
| `checkpoint(op)`    | `scheduling.checkpoint.<op>`   | `get_tuple`, `put`, `put_writes`, `list`, `delete_thread` (`PrismaLangGraphCheckpointerAdapter`) |
| `RESPONSE_FINALIZE` | `scheduling.response.finalize` | Final scheduling turn response                                                                   |

---

## 4. RAG & LangGraph Execution Paths

```text
rag.execute
├── rag.query.initialize
├── rag.query.normalize
├── rag.embedding.generate
├── rag.retrieval.hybrid
│   ├── rag.retrieval.vector
│   ├── rag.retrieval.fulltext
│   └── rag.retrieval.rrf
├── rag.rerank
├── rag.context.build
├── rag.llm.generate
├── rag.citations.validate
└── rag.response.finalize
```

- **Empty Retrieval & Abstention:** When retrieval returns `0` chunks or similarity falls below threshold (`0.5` / `0.60`), `rag.execute` short-circuits `rag.llm.generate`, emits `outcome: 'ABSTAINED'` and `abstention_reason`, and returns `grounded: false` with zero citations.
- **HITL Interruptions vs. Application Failures:** When `SchedulingClarificationGraph` reaches `NEEDS_CLARIFICATION` or `AWAITING_CONFIRMATION`, `LangGraphExecutionService` records `execution_mode`, `interrupt_count`, `interrupt_reason`, and `awaiting_action` as an expected workflow suspension (`INTERRUPTED`), **not** an error. Subsequent turns resume via `scheduling.checkpoint.get_tuple` (`execution_mode: 'RESUME'`, `recovery_status`).

---

## 5. Trace Metadata Reference (`langsmith-metadata.schema.ts`)

`LangSmithPayloadSanitizer` enforces `MAX_METADATA_KEYS_PER_EVENT = 64` and `MAX_SERIALIZED_EVENT_BYTES = 16_384`. Unknown keys are **dropped**.

| Field Name                                                                  | Type                           | Origin                                | Privacy & Export Behavior                                    |
| --------------------------------------------------------------------------- | ------------------------------ | ------------------------------------- | ------------------------------------------------------------ |
| `service`, `environment`, `subsystem`, `operation`                          | `string`                       | Adapter / topology                    | Safe static enum/identifier; exported                        |
| `provider`, `model`, `model_config`, `prompt_version`                       | `string`                       | AI config / LLM adapter               | Safe model metadata; exported                                |
| `search_mode`, `top_k`, `reranking_enabled`, `rrf_constant`                 | `string`/`int`/`bool`/`number` | Retrieval config                      | Safe config; exported                                        |
| `outcome`, `error_category`, `error_code`                                   | `string`                       | Execution / `ai-exception-classifier` | Sanitized enum; exported                                     |
| `correlation_id`, `request_id`, `execution_id`, `w3c_trace_id`              | `string`                       | `CorrelationContext` / `TraceContext` | Correlation IDs; exported                                    |
| `eval_run_id`, `eval_dataset_id`, `eval_case_id`                            | `string`                       | AI-12 evaluator context               | Synthetic eval IDs; exported                                 |
| `phase`, `intent`, `graph_id`, `graph_node`, `tool_name`                    | `string`                       | LangGraph / tool boundary             | Safe state enums; exported                                   |
| `grounded`, `abstention_reason`, `query_length`                             | `bool`/`string`/`int`          | RAG orchestrator                      | Safe metrics (no query text); exported                       |
| `duration_ms`, `candidate_count`, `result_count`, `retry_count`             | `number`/`int`                 | Stage timings & counts                | Safe operational counts; exported                            |
| `interrupt_count`, `interrupt_reason`, `awaiting_action`, `recovery_status` | `int`/`string`                 | HITL / checkpointer                   | Safe workflow state; exported                                |
| Raw `tenantId`, `userId`, `clientName`, `inputs`, `outputs`                 | —                              | Blocked by allowlist                  | **NEVER EXPORTED** (`INPUTS=false`, `OUTPUTS=false` default) |

---

## 6. Synthetic Trace Interpretation Examples

1. **Successful RAG Q&A:** `rag.execute` (`outcome: SUCCESS`, `grounded: true`) with all 12 child spans; `inputs`/`outputs` omitted.
2. **RAG Abstention:** `rag.execute` (`outcome: ABSTAINED`, `abstention_reason: LOW_SIMILARITY`, `grounded: false`); `rag.llm.generate` skipped.
3. **Scheduling Availability Query:** `scheduling.execute` $\to$ `scheduling.route.classify` (`intent: CHECK_AVAILABILITY`) $\to$ `scheduling.tool.check_appointment_availability` (`outcome: SUCCESS`); zero mutating tools.
4. **Appointment Creation (Confirmation):** Turn 1 ends `phase: AWAITING_CONFIRMATION`; Turn 2 (`scheduling_action: CONFIRM_OPERATION`) runs `scheduling.tool.create_appointment` once.
5. **Interrupted Scheduling Workflow:** `scheduling.graph.invoke` suspends (`interrupt_reason: MISSING_REQUIRED_ENTITIES`, `awaiting_action: CLARIFICATION`); `scheduling.checkpoint.put` persists state.
6. **Resumed Scheduling Workflow:** Next turn runs `scheduling.checkpoint.get_tuple` (`recovery_status: RESTORED`, `execution_mode: RESUME`) and completes workflow.
7. **Tool Failure:** `scheduling.tool.check_appointment_availability` records `outcome: FAILED`, `error_category: EXTERNAL_DEPENDENCY`; graph avoids `CONFIRMED`.
8. **Telemetry Delivery Failure:** `LangSmithDeliveryQueue` drops/retries on HTTP `401`/`429`/`ECONNREFUSED`; RAG/Scheduling completes normally and `AiMetricsService` remains unaffected.

---

## 7. Known Instrumentation Limitations

- **Disabled by Default:** `AI_LANGSMITH_ENABLED=false` emits zero spans (`NoopRunTracerAdapter`).
- **Uninstrumented Internal Helpers:** Low-level Prisma repository internals, NestJS middleware outside `ai-http-tracing.middleware.ts`, and `packages/core` pure domain methods do not emit separate LangSmith spans.
- **Native LangGraph Callbacks:** Routed through `LangSmithPayloadSanitizer`; raw graph state and message history are intentionally omitted when `AI_LANGSMITH_INPUTS_ENABLED=false` / `OUTPUTS_ENABLED=false`.
- **Bounded Queue Drops:** Under sustained outage (`> 500` events or `> 2 MB`), oldest/excess telemetry events are dropped to protect API memory.
