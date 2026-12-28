/**
 * Canonical LangSmith run names for the Kinergy RAG execution pipeline.
 * Strictly aligned with actual implemented stages in apps/api/src/ai/services/.
 */
export const RAG_TRACE_OPERATIONS = {
  ROOT: 'rag.execute',
  QUERY_INITIALIZE: 'rag.query.initialize',
  QUERY_NORMALIZE: 'rag.query.normalize',
  EMBEDDING_GENERATE: 'rag.embedding.generate',
  RETRIEVAL_HYBRID: 'rag.retrieval.hybrid',
  RETRIEVAL_VECTOR: 'rag.retrieval.vector',
  RETRIEVAL_FULLTEXT: 'rag.retrieval.fulltext',
  RETRIEVAL_RRF: 'rag.retrieval.rrf',
  RERANK: 'rag.rerank',
  CONTEXT_BUILD: 'rag.context.build',
  LLM_GENERATE: 'rag.llm.generate',
  CITATIONS_VALIDATE: 'rag.citations.validate',
  RESPONSE_FINALIZE: 'rag.response.finalize',
} as const;

export type RagTraceOperationName =
  (typeof RAG_TRACE_OPERATIONS)[keyof typeof RAG_TRACE_OPERATIONS];
