import {
  DeterministicCitationCompletenessEvaluator,
  DeterministicCitationPresenceEvaluator,
  DeterministicCitationValidityEvaluator,
  DeterministicSourceAttributionEvaluator,
} from '../../domain/evaluation/deterministic-citation-evaluators';
import {
  DeterministicContextPrecisionEvaluator,
  DeterministicContextRelevanceEvaluator,
  DeterministicRetrievalMetricsEvaluator,
} from '../../domain/evaluation/deterministic-retrieval-evaluators';
import {
  ControlledContextChunk,
  EvaluationContextSnapshot,
  NormalizedGenerationResult,
  NormalizedRetrievalResult,
} from '../../domain/evaluation/evaluation-contracts';
import { RagEvaluatorInput } from '../../domain/evaluation/rag-evaluator.contracts';
import { ILLMProviderPort } from '../../ports/outbound/llm-provider.port';
import {
  CorrectAbstentionEvaluator,
  HallucinationDetectionEvaluator,
} from '../evaluation/abstention-and-hallucination-evaluators';
import { LlmJudgeAdapter } from '../evaluation/llm-judge.adapter';
import { RagEvaluatorSuiteRunner } from '../evaluation/rag-evaluator-suite';
import {
  SemanticAnswerRelevanceEvaluator,
  SemanticFaithfulnessEvaluator,
} from '../evaluation/semantic-generation-evaluators';

function makeRetrieval(chunkIds: readonly string[]): NormalizedRetrievalResult {
  return {
    query: '¿Cuánto dura la sesión?',
    strategy: 'HYBRID_RERANKED',
    rerankingStatus: 'APPLIED',
    activeGenerationId: 'gen-cal-1',
    totalMatches: chunkIds.length,
    timingsMs: {
      embedding: { available: true, value: 4 },
      semanticSearch: { available: true, value: 8 },
      lexicalSearch: { available: true, value: 6 },
      fusion: { available: true, value: 2 },
      reranking: { available: true, value: 3 },
      total: 23,
    },
    chunks: chunkIds.map((chunkId, idx) => ({
      chunkId,
      documentId: `doc-${chunkId}`,
      revisionId: 'rev-1',
      revisionNumber: 1,
      rank: idx + 1,
      content: `Content ${chunkId}`,
      tokenCount: 40,
      semanticScore: { available: true, value: 0.9 },
      lexicalScore: { available: true, value: 0.8 },
      fusedScore: { available: true, value: 0.85 },
      rerankingScore: { available: true, value: 0.88 },
      provenance: { documentTitle: 'Kinergy Policy', language: 'es' },
    })),
  };
}

function makeSnapshot(selectedChunkIds: readonly string[]): EvaluationContextSnapshot {
  return {
    query: '¿Cuánto dura la sesión?',
    selectedChunkIds,
    excludedChunkIds: [],
    orderingPreserved: true,
    tokenUsage: {
      systemPromptTokens: 100,
      historyTokens: 0,
      evidenceTokens: selectedChunkIds.length * 40,
      totalContextTokens: 100 + selectedChunkIds.length * 40,
      budgetRemaining: 1000,
    },
    truncatedChunkCount: 0,
    promptVersion: 'v1',
    promptTemplateId: 'rag-v1',
    contextHash: 'ctx-cal',
  };
}

function makeGen(overrides: Partial<NormalizedGenerationResult> = {}): NormalizedGenerationResult {
  return {
    query: '¿Cuánto dura la sesión?',
    contextRef: { contextHash: 'ctx-cal', includedChunkIds: ['c1', 'c2', 'c_other'] },
    answer: 'La sesión dura 45 minutos [c1]. El valor es $35.000 CLP [c2].',
    grounded: true,
    citedChunkIds: ['c1', 'c2'],
    unverifiedChunkIds: [],
    abstentionReason: null,
    modelProvider: 'ollama',
    modelIdentifier: 'qwen3:4b',
    promptVersion: 'v1',
    generationParameters: { temperature: 0, maxTokens: 512, contextWindow: 4096 },
    inputTokens: { available: true, value: 100 },
    outputTokens: { available: true, value: 30 },
    timeToFirstTokenMs: { available: true, value: 90 },
    totalDurationMs: 250,
    status: 'COMPLETED',
    ...overrides,
  };
}

const BASE_CHUNKS: readonly ControlledContextChunk[] = [
  {
    chunkKey: 'c1',
    documentKey: 'D1',
    documentTitle: 'Policy',
    revisionNumber: 1,
    content: '45 minutos',
  },
  {
    chunkKey: 'c2',
    documentKey: 'D1',
    documentTitle: 'Policy',
    revisionNumber: 1,
    content: '$35.000 CLP',
  },
  {
    chunkKey: 'c_other',
    documentKey: 'D2',
    documentTitle: 'Horario',
    revisionNumber: 1,
    content: '08:00-20:00',
  },
];

function makeBaseInput(overrides: Partial<RagEvaluatorInput> = {}): RagEvaluatorInput {
  return {
    caseId: 'CAL-001',
    datasetId: 'kynergy-eval-v1',
    datasetVersion: '1.0.0',
    query: '¿Cuánto dura la sesión?',
    language: 'es',
    retrieval: makeRetrieval(['c1', 'c2']),
    contextSnapshot: makeSnapshot(['c1', 'c2']),
    contextChunks: BASE_CHUNKS,
    generation: makeGen(),
    retrievalJudgments: [
      { id: 'c1', grade: 3 },
      { id: 'c2', grade: 2 },
      { id: 'c_other', grade: 0 },
    ],
    answerability: { status: 'answerable', abstentionExpected: false },
    expectedSources: [
      { documentKey: 'D1', revisionNumber: 1, chunkKey: 'c1', requirement: 'required' },
      { documentKey: 'D1', revisionNumber: 1, chunkKey: 'c2', requirement: 'required' },
    ],
    claimEvidenceLinks: [
      { factId: 'F1', claimSummary: 'La sesión dura 45 minutos', supportingChunkKeys: ['c1'] },
      { factId: 'F2', claimSummary: 'El valor es $35.000 CLP', supportingChunkKeys: ['c2'] },
    ],
    ...overrides,
  };
}

function scriptedJudge(fn: (prompt: string) => string): LlmJudgeAdapter {
  const provider = {
    getModelIdentifier: () => 'qwen3:4b',
    generateText: jest.fn(async (prompt: string) => ({
      text: fn(prompt),
      model: 'qwen3:4b',
    })),
    streamText: jest.fn(),
  } as unknown as ILLMProviderPort;
  return new LlmJudgeAdapter(provider, {
    judgeProvider: 'ollama',
    judgeModel: 'qwen3:4b',
    temperature: 0,
    maxTokens: 512,
    timeoutMs: 15000,
    maxRetries: 0,
  });
}

describe('AI-15.9.7 Calibration, Distinctions & Property Invariants', () => {
  it('distinguishes all 8 required evaluator boundaries', async () => {
    // 1. Retrieval quality vs Answer quality
    const retEval = new DeterministicRetrievalMetricsEvaluator();
    const poorRetrievalInput = makeBaseInput({
      retrieval: makeRetrieval(['c_other', 'c_unlabeled']),
    });
    const poorRet = await retEval.evaluate(poorRetrievalInput, { k: 2, passThreshold: 0.5 });
    expect(poorRet.status).toBe('FAIL');
    expect(poorRet.score).toBe(0);

    // 2. Context relevance vs Answer relevance
    const ctxRelEval = new DeterministicContextRelevanceEvaluator();
    const offTopicJudge = scriptedJudge(() =>
      JSON.stringify({
        caseId: 'CAL-001',
        dimension: 'answer_relevance',
        score: 0,
        explanation: 'Answer is off-topic.',
        evaluatedClaimRefs: [],
        supportingContextRefs: [],
        contradictingContextRefs: [],
        uncertain: false,
        insufficientEvidence: false,
      }),
    );
    const ansRelEval = new SemanticAnswerRelevanceEvaluator(offTopicJudge);
    const goodCtxBadAns = makeBaseInput({
      generation: makeGen({ answer: 'Hoy es un día soleado.' }),
    });
    expect((await ctxRelEval.evaluate(goodCtxBadAns)).status).toBe('PASS');
    expect((await ansRelEval.evaluate(goodCtxBadAns)).status).toBe('FAIL');

    // 3. Faithfulness vs Factual plausibility
    const unfaithfulJudge = scriptedJudge(() =>
      JSON.stringify({
        caseId: 'CAL-001',
        dimension: 'faithfulness',
        score: 0,
        explanation: 'Plausible real-world claim not present in supplied context.',
        evaluatedClaimRefs: [],
        supportingContextRefs: [],
        contradictingContextRefs: [],
        uncertain: false,
        insufficientEvidence: false,
      }),
    );
    const faithRes = await new SemanticFaithfulnessEvaluator(unfaithfulJudge).evaluate(
      makeBaseInput({ generation: makeGen({ answer: 'La kinesiología mejora la movilidad.' }) }),
    );
    expect(faithRes.status).toBe('FAIL');

    // 4. Citation validity vs Citation correctness (source attribution)
    const wrongSourceInput = makeBaseInput({
      generation: makeGen({
        citedChunkIds: ['c_other'],
        answer: 'La sesión dura 45 minutos [c_other].',
      }),
    });
    expect(
      (await new DeterministicCitationValidityEvaluator().evaluate(wrongSourceInput)).status,
    ).toBe('PASS');
    expect(
      (await new DeterministicSourceAttributionEvaluator().evaluate(wrongSourceInput)).status,
    ).toBe('FAIL');

    // 5. Citation completeness vs Citation presence
    const partialCitInput = makeBaseInput({
      generation: makeGen({
        citedChunkIds: ['c1'],
        answer: 'La sesión dura 45 minutos [c1]. El valor es $35.000 CLP.',
      }),
    });
    expect(
      (await new DeterministicCitationPresenceEvaluator().evaluate(partialCitInput)).status,
    ).toBe('PASS');
    expect(
      (await new DeterministicCitationCompletenessEvaluator().evaluate(partialCitInput)).status,
    ).toBe('FAIL');

    // 6. Unsupported claims vs Contradicted claims
    const halEval = new HallucinationDetectionEvaluator();
    const unsupportedOnly = await halEval.evaluate(makeBaseInput(), {
      enableJudge: false,
      claimProposals: [
        {
          claimId: 'C1',
          claimText: 'Extra unsupported claim',
          classification: 'factual',
          faithfulness: 'UNSUPPORTED',
          explanation: 'Not in context',
        },
      ],
    });
    expect(unsupportedOnly.diagnostics['unsupportedCount']).toBe(1);
    expect(unsupportedOnly.diagnostics['contradictedCount']).toBe(0);

    // 7. Correct abstention vs Application errors
    const abstEval = new CorrectAbstentionEvaluator();
    const appErr = await abstEval.evaluate(
      makeBaseInput({ generation: makeGen({ status: 'FAILED', answer: '' }) }),
    );
    expect(appErr.status).toBe('ERROR');
    expect(appErr.diagnostics['outcome']).toBe('NON_EVALUABLE_PROVIDER_FAILURE');

    // 8. Evaluator failure vs Evaluation failure
    const suite = new RagEvaluatorSuiteRunner();
    const suiteRes = await suite.runCaseEvaluators(
      [
        {
          evaluatorId: 'crashing_eval',
          evaluatorVersion: '1.0.0',
          category: 'GENERATION',
          evaluate: async () => {
            throw new Error('boom');
          },
        },
        new DeterministicCitationPresenceEvaluator(),
      ],
      makeBaseInput(),
    );
    expect(suiteRes[0]!.status).toBe('ERROR');
    expect(suiteRes[1]!.status).toBe('PASS');
  });

  it('satisfies [0, 1] range and determinism invariants across varied retrieval/context inputs', async () => {
    const retEval = new DeterministicRetrievalMetricsEvaluator();
    const ctxPrecEval = new DeterministicContextPrecisionEvaluator();
    const corpus = ['c1', 'c2', 'c_other', 'c_extra1', 'c_extra2'];

    for (let trial = 0; trial < 10; trial++) {
      const subset = corpus.slice(0, (trial % corpus.length) + 1);
      const input = makeBaseInput({
        retrieval: makeRetrieval(subset),
        contextSnapshot: makeSnapshot(subset),
      });

      const r1 = await retEval.evaluate(input, { k: 3 });
      const r2 = await retEval.evaluate(input, { k: 3 });
      expect(r1).toEqual(r2);
      for (const m of r1.metrics) {
        if (m.value.status === 'COMPUTED') {
          expect(m.value.score).toBeGreaterThanOrEqual(0);
          expect(m.value.score).toBeLessThanOrEqual(1);
        }
      }

      const c1 = await ctxPrecEval.evaluate(input);
      const c2 = await ctxPrecEval.evaluate(input);
      expect(c1).toEqual(c2);
      if (c1.score !== null) {
        expect(c1.score).toBeGreaterThanOrEqual(0);
        expect(c1.score).toBeLessThanOrEqual(1);
      }
    }
  });
});
