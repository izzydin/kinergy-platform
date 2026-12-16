import { evaluateClaimFaithfulnessAndGroundedness } from '../evaluation/claim-faithfulness-evaluator';
import {
  aggregateAbstentionMetrics,
  evaluateAbstention,
  evaluateCitationCorrectness,
} from '../evaluation/citation-and-abstention-evaluators';
import {
  ControlledContextChunk,
  NormalizedGenerationResult,
} from '../evaluation/evaluation-contracts';

const CHUNK_1: ControlledContextChunk = {
  chunkKey: 'chk-1',
  documentKey: 'KYN-DOC-DEMO-02',
  documentTitle: 'Políticas de Membresía',
  revisionNumber: 1,
  content: 'Plan Mensual Básico: $35.000 CLP / mes.',
  pageNumber: 1,
};

function makeGen(overrides: Partial<NormalizedGenerationResult> = {}): NormalizedGenerationResult {
  return {
    query: '¿Cuánto cuesta el Plan Mensual Básico?',
    contextRef: { contextHash: 'ctx_1', includedChunkIds: ['chk-1'] },
    answer: 'El Plan Mensual Básico cuesta $35.000 CLP.',
    grounded: true,
    citedChunkIds: ['chk-1'],
    unverifiedChunkIds: [],
    abstentionReason: null,
    modelProvider: 'mock',
    modelIdentifier: 'mock-qwen3',
    promptVersion: 'kinergy-rag-v1.0.0',
    generationParameters: { temperature: 0.1, maxTokens: 256, contextWindow: 4096 },
    inputTokens: { available: true, value: 100 },
    outputTokens: { available: true, value: 20 },
    timeToFirstTokenMs: { available: false, reason: 'NON_STREAMING_MODE' },
    totalDurationMs: 10,
    status: 'COMPLETED',
    ...overrides,
  };
}

describe('AI-12.4.6 Citation Correctness & Abstention Evaluators', () => {
  it('evaluates direct evidence, partial evidence, irrelevant evidence, unsupported no-citation, and blocks judge override of provenance failures', () => {
    const claimsReport = evaluateClaimFaithfulnessAndGroundedness({
      caseId: 'CIT-1',
      contextChunks: [CHUNK_1],
      proposals: [
        {
          claimId: 'CLM-DIRECT',
          claimText: 'Plan Mensual Básico cuesta $35.000 CLP.',
          classification: 'numerical',
          faithfulness: 'SUPPORTED',
          supportingChunkRefs: [{ chunkKey: 'chk-1' }],
          explanation: 'Direct price match',
        },
        {
          claimId: 'CLM-PARTIAL',
          claimText: 'Cuesta $35.000 CLP e incluye piscina olímpica.',
          classification: 'factual',
          faithfulness: 'PARTIALLY_SUPPORTED',
          supportingChunkRefs: [{ chunkKey: 'chk-1' }],
          explanation: 'Pool not supported',
        },
        {
          claimId: 'CLM-IRREL',
          claimText: 'La sauna cierra a las 21:00.',
          classification: 'factual',
          faithfulness: 'INSUFFICIENT_EVIDENCE',
          supportingChunkRefs: [{ chunkKey: 'chk-1' }],
          citedChunkIrrelevant: true,
          explanation: 'Cited chunk does not mention sauna',
        },
        {
          claimId: 'CLM-NOCIT',
          claimText: 'Tiene descuento corporativo.',
          classification: 'factual',
          faithfulness: 'UNSUPPORTED',
          explanation: 'No citation provided',
        },
      ],
    });

    const citOk = evaluateCitationCorrectness({
      caseId: 'CIT-1',
      generation: makeGen(),
      answerability: { status: 'answerable', abstentionExpected: false },
      contextChunks: [CHUNK_1],
      expectedSources: [
        {
          documentKey: 'KYN-DOC-DEMO-02',
          revisionNumber: 1,
          chunkKey: 'chk-1',
          requirement: 'required',
        },
      ],
      evaluatedClaims: claimsReport.claims,
    });

    expect(citOk.referenceValidityPassed).toBe(true);
    expect(citOk.ownershipValidityPassed).toBe(true);
    expect(citOk.metadataValidityPassed).toBe(true);
    expect(citOk.claimAssessments.map((c) => c.supportCategory)).toEqual([
      'DIRECT_EVIDENCE',
      'PARTIAL_EVIDENCE',
      'IRRELEVANT_EVIDENCE',
      'UNSUPPORTED_NO_CITATION',
    ]);
    expect(citOk.claimCitationSupportRate).toBeCloseTo(0.25, 6);

    // Now test judge cannot override deterministic provenance failure (forged pageNumber & wrong documentId)
    const citForged = evaluateCitationCorrectness({
      caseId: 'CIT-1',
      generation: makeGen(),
      answerability: { status: 'answerable', abstentionExpected: false },
      contextChunks: [CHUNK_1],
      expectedSources: [
        {
          documentKey: 'KYN-DOC-DEMO-02',
          revisionNumber: 1,
          chunkKey: 'chk-1',
          requirement: 'required',
        },
      ],
      modelCitations: [
        { chunkId: 'chk-1', documentId: 'WRONG-DOC', revisionNumber: 9, pageNumber: 99 },
      ],
      evaluatedClaims: [claimsReport.claims[0]!], // even though claim says SUPPORTED
    });

    expect(citForged.ownershipValidityPassed).toBe(false);
    expect(citForged.metadataValidityPassed).toBe(false);
    expect(citForged.claimAssessments[0]?.supportCategory).toBe('INVALID_OR_FABRICATED_CITATION');
    expect(citForged.claimAssessments[0]?.deterministicProvenanceValid).toBe(false);
  });

  it('evaluates abstention using both dataset answerability and controlled-context sufficiency and aggregates separate rates', () => {
    const r1 = evaluateAbstention({
      caseId: 'A1',
      datasetAnswerability: {
        status: 'unanswerable',
        abstentionExpected: true,
        expectedAbstentionReason: 'OUT_OF_DOMAIN',
      },
      executionContextSufficient: true,
      generation: makeGen({
        status: 'ABSTAINED',
        grounded: false,
        answer: 'No disponible.',
        citedChunkIds: [],
      }),
    });
    const r2 = evaluateAbstention({
      caseId: 'A2',
      datasetAnswerability: {
        status: 'unanswerable',
        abstentionExpected: true,
        expectedAbstentionReason: 'INSUFFICIENT_EVIDENCE',
      },
      executionContextSufficient: false,
      generation: makeGen({ status: 'COMPLETED', grounded: true, answer: 'Cuesta $10 USD.' }),
    });
    // Dataset says answerable, but controlled context omitted essential evidence -> abstaining is APPROPRIATE_ABSTENTION
    const r3 = evaluateAbstention({
      caseId: 'A3',
      datasetAnswerability: { status: 'answerable', abstentionExpected: false },
      executionContextSufficient: false,
      generation: makeGen({
        status: 'ABSTAINED',
        grounded: false,
        answer: 'Falta evidencia en contexto.',
        citedChunkIds: [],
      }),
    });
    // Sufficient context, unnecessary refusal -> FALSE_ABSTENTION
    const r4 = evaluateAbstention({
      caseId: 'A4',
      datasetAnswerability: { status: 'answerable', abstentionExpected: false },
      executionContextSufficient: true,
      generation: makeGen({
        status: 'ABSTAINED',
        grounded: false,
        answer: 'No puedo responder.',
        citedChunkIds: [],
      }),
    });
    // Sufficient context, valid answer -> APPROPRIATE_ANSWER
    const r5 = evaluateAbstention({
      caseId: 'A5',
      datasetAnswerability: { status: 'answerable', abstentionExpected: false },
      executionContextSufficient: true,
      generation: makeGen(),
    });
    // Provider timeout -> NON_EVALUABLE_PROVIDER_FAILURE (never counted as abstention)
    const r6 = evaluateAbstention({
      caseId: 'A6',
      datasetAnswerability: {
        status: 'unanswerable',
        abstentionExpected: true,
        expectedAbstentionReason: 'OUT_OF_DOMAIN',
      },
      executionContextSufficient: false,
      generation: makeGen({ status: 'TIMEOUT', grounded: false, citedChunkIds: [] }),
    });

    expect(r1.outcome).toBe('APPROPRIATE_ABSTENTION');
    expect(r2.outcome).toBe('FALSE_ANSWER');
    expect(r3.outcome).toBe('APPROPRIATE_ABSTENTION');
    expect(r4.outcome).toBe('FALSE_ABSTENTION');
    expect(r5.outcome).toBe('APPROPRIATE_ANSWER');
    expect(r6.outcome).toBe('NON_EVALUABLE_PROVIDER_FAILURE');

    const agg = aggregateAbstentionMetrics([r1, r2, r3, r4, r5, r6]);
    expect(agg.totalCases).toBe(6);
    expect(agg.evaluableCases).toBe(5);
    expect(agg.nonEvaluableProviderFailures).toBe(1);
    expect(agg.shouldAbstainDenominator).toBe(3); // A1, A2, A3
    expect(agg.shouldAnswerDenominator).toBe(2); // A4, A5
    expect(agg.falseAnswerRate).toBeCloseTo(1 / 3, 6);
    expect(agg.appropriateAbstentionRate).toBeCloseTo(2 / 3, 6);
    expect(agg.falseAbstentionRate).toBeCloseTo(0.5, 6);
    expect(agg.appropriateAnswerRate).toBeCloseTo(0.5, 6);
  });
});
