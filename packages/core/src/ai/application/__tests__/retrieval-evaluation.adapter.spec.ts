import {
  RetrievalEvaluationAdapter,
  RetrievalEvaluationInput,
} from '../evaluation/retrieval-evaluation.adapter';
import { RetrievalSearchMode } from '../../domain/enums/retrieval-search-mode.enum';
import { VisibilityScope } from '../../domain/enums/visibility-scope.enum';
import {
  RetrievalProviderException,
  UnauthorizedRetrievalException,
} from '../../domain/exceptions/retrieval.exceptions';
import { RetrievalResult } from '../../domain/models/retrieval-result.model';
import { RetrievedChunk } from '../../domain/models/retrieved-chunk.model';
import { RetrievalProvenance } from '../../domain/value-objects/retrieval-provenance.vo';
import { RetrievalCriteria } from '../../domain/value-objects/retrieval-criteria.vo';
import { RetrievalQuery } from '../../domain/value-objects/retrieval-query.vo';
import {
  ISemanticSearchUseCase,
  RetrievalAuthContext,
  SemanticSearchCommand,
} from '../../ports/inbound/semantic-search.use-case';

const VALID_AUTH: RetrievalAuthContext = {
  tenantId: 'tenant-eval-test',
  userId: 'eval-runner-01',
  roles: ['STAFF'],
  allowedVisibilityScopes: [VisibilityScope.ALL_STAFF],
};

function makeChunk(params: {
  chunkId: string;
  documentId: string;
  revisionId?: string;
  similarity: number;
  title?: string;
}): RetrievedChunk {
  return RetrievedChunk.create({
    id: params.chunkId,
    chunkId: params.chunkId,
    documentId: params.documentId,
    documentVersionId: params.revisionId ?? 'rev-1',
    indexGenerationId: 'gen-1',
    content: `Content for ${params.chunkId}`,
    tokenCount: 12,
    similarity: params.similarity,
    distance: 1 - params.similarity,
    provenance: RetrievalProvenance.create({
      documentTitle: params.title ?? `Title ${params.documentId}`,
      documentVersionNumber: 1,
      originalFileName: `${params.documentId}.md`,
      mimeType: 'text/markdown',
      chunkSequence: 0,
      language: 'es',
    }),
  });
}

function makeInput(overrides: Partial<RetrievalEvaluationInput> = {}): RetrievalEvaluationInput {
  return {
    caseId: 'KYN-EVAL-POL-001',
    query: '¿Cuánto cuesta el Plan Mensual Básico?',
    language: 'es',
    category: 'membership_billing',
    datasetVersion: '1.0.0-draft.1',
    corpusSnapshotId: 'KYNERGY_EVAL_CORPUS_SNAPSHOT_2026_12_15',
    expectedDocumentIds: ['doc-2'],
    documentJudgments: [{ documentId: 'doc-2', revisionId: 'rev-1', grade: 3 }],
    chunkJudgments: [],
    kValues: [3, 5],
    config: { searchMode: 'SEMANTIC', topK: 5, minSimilarity: 0.35 },
    authContext: VALID_AUTH,
    executionMetadata: {
      runId: 'run-1',
      correlationId: 'corr-1',
      requestId: 'req-1',
    },
    ...overrides,
  };
}

describe('AI-12.3.2 RetrievalEvaluationAdapter', () => {
  it('forwards query, configuration, and authContext and preserves authoritative rank and scores', async () => {
    let capturedCommand: SemanticSearchCommand | undefined;
    const fakeUseCase: ISemanticSearchUseCase = {
      execute: async (cmd) => {
        capturedCommand = cmd;
        return RetrievalResult.create({
          query: RetrievalQuery.create({
            query: cmd.query,
            criteria: RetrievalCriteria.create({
              tenantId: cmd.authContext.tenantId,
              allowedVisibilityScopes: [...cmd.authContext.allowedVisibilityScopes],
            }),
          }),
          // Intentionally out-of-score order (0.71 before 0.92) + duplicate chunkId to verify no reordering/dedup
          chunks: [
            makeChunk({ chunkId: 'chk-a', documentId: 'doc-1', similarity: 0.71 }),
            makeChunk({ chunkId: 'chk-b', documentId: 'doc-2', similarity: 0.92 }),
            makeChunk({ chunkId: 'chk-a', documentId: 'doc-1', similarity: 0.71 }),
            makeChunk({ chunkId: 'chk-c', documentId: 'doc-1', similarity: 0.65 }),
            makeChunk({ chunkId: 'chk-d', documentId: 'doc-3', similarity: 0.6 }),
          ],
          totalMatches: 5,
          activeGenerationId: 'gen-1',
          executionDurationMs: 42,
          embeddingDurationMs: 12,
          searchDurationMs: 25,
        });
      },
    };

    const adapter = new RetrievalEvaluationAdapter(fakeUseCase);
    const outcome = await adapter.executeEvaluationRetrieval(makeInput());

    expect(capturedCommand?.query).toBe('¿Cuánto cuesta el Plan Mensual Básico?');
    expect(capturedCommand?.topK).toBe(5);
    expect(capturedCommand?.minSimilarity).toBe(0.35);
    expect(capturedCommand?.searchMode).toBe(RetrievalSearchMode.SEMANTIC);
    expect(capturedCommand?.authContext).toEqual(VALID_AUTH);
    expect(capturedCommand?.correlationId).toBe('corr-1');

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;

    expect(outcome.status).toBe('SUCCESS_WITH_RESULTS');
    // Raw chunks keep duplicates and original rank order
    expect(outcome.result.chunks.map((c) => [c.chunkId, c.rank])).toEqual([
      ['chk-a', 1],
      ['chk-b', 2],
      ['chk-a', 3],
      ['chk-c', 4],
      ['chk-d', 5],
    ]);
    // Score preservation: semanticScore available, lexical/fused/reranking explicitly unavailable
    expect(outcome.result.chunks[0]?.semanticScore).toEqual({ available: true, value: 0.71 });
    expect(outcome.result.chunks[0]?.lexicalScore.available).toBe(false);
    expect(outcome.result.chunks[0]?.fusedScore.available).toBe(false);
    expect(outcome.result.chunks[0]?.rerankingScore.available).toBe(false);

    // Document view projects unique documents by first occurrence
    expect(
      outcome.documentView.map((d) => [d.documentId, d.documentRank, d.firstChunkRank]),
    ).toEqual([
      ['doc-1', 1, 1],
      ['doc-2', 2, 2],
      ['doc-3', 3, 5],
    ]);
    expect(outcome.documentView[0]?.matchingChunkIds).toEqual(['chk-a', 'chk-a', 'chk-c']);

    // Timing metadata distinguishes adapter wall clock from retrieval duration
    expect(outcome.retrievalDurationMs).toBe(42);
    expect(outcome.adapterDurationMs).toBeGreaterThanOrEqual(0);
    expect(outcome.result.timingsMs.embedding).toEqual({ available: true, value: 12 });
    expect(outcome.result.timingsMs.semanticSearch).toEqual({ available: true, value: 25 });
  });

  it('distinguishes empty successful retrieval and fewer-than-K results from failures', async () => {
    const emptyUseCase: ISemanticSearchUseCase = {
      execute: async (cmd) =>
        RetrievalResult.empty(
          RetrievalQuery.create({
            query: cmd.query,
            criteria: RetrievalCriteria.create({
              tenantId: cmd.authContext.tenantId,
              allowedVisibilityScopes: [...cmd.authContext.allowedVisibilityScopes],
            }),
          }),
          'gen-1',
          15,
        ),
    };
    const adapter1 = new RetrievalEvaluationAdapter(emptyUseCase);
    const emptyOutcome = await adapter1.executeEvaluationRetrieval(makeInput());
    expect(emptyOutcome.ok).toBe(true);
    if (emptyOutcome.ok) {
      expect(emptyOutcome.status).toBe('SUCCESS_EMPTY');
      expect(emptyOutcome.result.chunks).toHaveLength(0);
      expect(emptyOutcome.result.rerankingStatus).toBe('SKIPPED_EMPTY');
    }

    const fewerUseCase: ISemanticSearchUseCase = {
      execute: async (cmd) =>
        RetrievalResult.create({
          query: RetrievalQuery.create({
            query: cmd.query,
            criteria: RetrievalCriteria.create({
              tenantId: cmd.authContext.tenantId,
              allowedVisibilityScopes: [...cmd.authContext.allowedVisibilityScopes],
            }),
          }),
          chunks: [makeChunk({ chunkId: 'chk-1', documentId: 'doc-1', similarity: 0.85 })],
          totalMatches: 1,
          activeGenerationId: 'gen-1',
          executionDurationMs: 18,
        }),
    };
    const adapter2 = new RetrievalEvaluationAdapter(fewerUseCase);
    const fewerOutcome = await adapter2.executeEvaluationRetrieval(
      makeInput({ config: { topK: 5 } }),
    );
    expect(fewerOutcome.ok).toBe(true);
    if (fewerOutcome.ok) {
      expect(fewerOutcome.status).toBe('SUCCESS_FEWER_THAN_K');
      expect(fewerOutcome.result.chunks).toHaveLength(1);
    }
  });

  it('rejects invalid input without calling the retrieval use case', async () => {
    const spy = jest.fn();
    const adapter = new RetrievalEvaluationAdapter({ execute: spy });
    const outcome = await adapter.executeEvaluationRetrieval(makeInput({ query: '   ' }));

    expect(spy).not.toHaveBeenCalled();
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.status).toBe('INVALID_INPUT');
      expect(outcome.error.code).toBe('INVALID_EVALUATION_CASE');
    }
  });

  it('maps authorization, timeout, and embedding provider failures explicitly', async () => {
    const authAdapter = new RetrievalEvaluationAdapter({
      execute: async () => {
        throw new UnauthorizedRetrievalException('Cross-tenant denied');
      },
    });
    const authOut = await authAdapter.executeEvaluationRetrieval(makeInput());
    expect(authOut.ok).toBe(false);
    if (!authOut.ok) {
      expect(authOut.status).toBe('AUTHORIZATION_FAILURE');
      expect(authOut.error.code).toBe('AUTHORIZATION_FAILURE');
    }

    const timeoutAdapter = new RetrievalEvaluationAdapter({
      execute: async () => {
        throw new RetrievalProviderException('Ollama timed out', true);
      },
    });
    const timeoutOut = await timeoutAdapter.executeEvaluationRetrieval(makeInput());
    expect(timeoutOut.ok).toBe(false);
    if (!timeoutOut.ok) {
      expect(timeoutOut.status).toBe('TIMEOUT');
      expect(timeoutOut.error.retryable).toBe(true);
    }

    const embedAdapter = new RetrievalEvaluationAdapter({
      execute: async () => {
        throw new RetrievalProviderException('Ollama 500', false);
      },
    });
    const embedOut = await embedAdapter.executeEvaluationRetrieval(makeInput());
    expect(embedOut.ok).toBe(false);
    if (!embedOut.ok) {
      expect(embedOut.status).toBe('EMBEDDING_FAILURE');
    }
  });
});
