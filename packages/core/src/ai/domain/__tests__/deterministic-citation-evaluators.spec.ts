import {
  ControlledContextChunk,
  EvaluationContextSnapshot,
  NormalizedGenerationResult,
} from '../evaluation/evaluation-contracts';
import {
  DeterministicCitationCompletenessEvaluator,
  DeterministicCitationPresenceEvaluator,
  DeterministicCitationValidityEvaluator,
  DeterministicSourceAttributionEvaluator,
  extractInlineClaimAttributions,
} from '../evaluation/deterministic-citation-evaluators';
import { RagEvaluatorInput } from '../evaluation/rag-evaluator.contracts';

function makeGeneration(
  overrides: Partial<NormalizedGenerationResult> = {},
): NormalizedGenerationResult {
  return {
    query: '¿Cuánto dura la sesión?',
    contextRef: {
      contextHash: 'hash-1',
      includedChunkIds: ['c1', 'c2', 'c_other'],
    },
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
    outputTokens: { available: true, value: 40 },
    timeToFirstTokenMs: { available: true, value: 120 },
    totalDurationMs: 450,
    status: 'COMPLETED',
    ...overrides,
  };
}

function makeContextChunks(): readonly ControlledContextChunk[] {
  return [
    {
      chunkKey: 'c1',
      documentKey: 'KYN-DOC-01',
      documentTitle: 'Policy',
      revisionNumber: 1,
      content: '45 minutos',
    },
    {
      chunkKey: 'c2',
      documentKey: 'KYN-DOC-01',
      documentTitle: 'Policy',
      revisionNumber: 1,
      content: '$35.000 CLP',
    },
    {
      chunkKey: 'c_other',
      documentKey: 'KYN-DOC-02',
      documentTitle: 'Other',
      revisionNumber: 1,
      content: 'Horario',
    },
  ];
}

function makeContextSnapshot(
  excludedChunkIds: readonly string[] = ['c_excluded'],
): EvaluationContextSnapshot {
  return {
    query: '¿Cuánto dura la sesión?',
    selectedChunkIds: ['c1', 'c2', 'c_other'],
    excludedChunkIds,
    orderingPreserved: true,
    tokenUsage: {
      systemPromptTokens: 100,
      historyTokens: 0,
      evidenceTokens: 150,
      totalContextTokens: 250,
      budgetRemaining: 1000,
    },
    truncatedChunkCount: excludedChunkIds.length,
    promptVersion: 'v1',
    promptTemplateId: 'rag-v1',
    contextHash: 'hash-1',
  };
}

function makeInput(overrides: Partial<RagEvaluatorInput> = {}): RagEvaluatorInput {
  return {
    caseId: 'KYN-EVAL-CIT-001',
    datasetId: 'kynergy-eval-v1',
    datasetVersion: '1.0.0',
    query: '¿Cuánto dura la sesión?',
    language: 'es',
    generation: makeGeneration(),
    contextChunks: makeContextChunks(),
    contextSnapshot: makeContextSnapshot(),
    answerability: { status: 'answerable', abstentionExpected: false },
    expectedSources: [
      { documentKey: 'KYN-DOC-01', revisionNumber: 1, chunkKey: 'c1', requirement: 'required' },
      { documentKey: 'KYN-DOC-01', revisionNumber: 1, chunkKey: 'c2', requirement: 'required' },
    ],
    claimEvidenceLinks: [
      { factId: 'F1', claimSummary: 'La sesión dura 45 minutos', supportingChunkKeys: ['c1'] },
      { factId: 'F2', claimSummary: 'El valor es $35.000 CLP', supportingChunkKeys: ['c2'] },
    ],
    ...overrides,
  };
}

describe('AI-15.9.3 Deterministic Citation Evaluators', () => {
  const presenceEval = new DeterministicCitationPresenceEvaluator();
  const validityEval = new DeterministicCitationValidityEvaluator();
  const attributionEval = new DeterministicSourceAttributionEvaluator();
  const completenessEval = new DeterministicCitationCompletenessEvaluator();

  it('passes presence, validity, attribution, and completeness for valid expected citations', async () => {
    const input = makeInput();
    const [p, v, a, c] = await Promise.all([
      presenceEval.evaluate(input),
      validityEval.evaluate(input),
      attributionEval.evaluate(input),
      completenessEval.evaluate(input),
    ]);

    expect(p.status).toBe('PASS');
    expect(p.score).toBe(1);
    expect(v.status).toBe('PASS');
    expect(v.score).toBe(1);
    expect(a.status).toBe('PASS');
    expect(a.score).toBe(1);
    expect(c.status).toBe('PASS');
    expect(c.score).toBe(1);
  });

  it('handles no citations when required vs abstention response', async () => {
    const noCitRequired = makeInput({
      generation: makeGeneration({ citedChunkIds: [], answer: 'La sesión dura 45 minutos.' }),
    });
    expect((await presenceEval.evaluate(noCitRequired)).status).toBe('FAIL');
    expect((await validityEval.evaluate(noCitRequired)).status).toBe('FAIL');

    const abstentionOk = makeInput({
      generation: makeGeneration({
        status: 'ABSTAINED',
        abstentionReason: 'INSUFFICIENT_EVIDENCE',
        citedChunkIds: [],
        answer: 'No existe información verificada.',
      }),
      answerability: {
        status: 'unanswerable',
        abstentionExpected: true,
        expectedAbstentionReason: 'INSUFFICIENT_EVIDENCE',
      },
      requireZeroCitationsOnAbstention: true,
    });
    expect((await presenceEval.evaluate(abstentionOk)).status).toBe('PASS');
    expect((await validityEval.evaluate(abstentionOk)).status).toBe('NOT_APPLICABLE');
  });

  it('detects invalid, fabricated, excluded, and duplicate citation identifiers', async () => {
    const input = makeInput({
      generation: makeGeneration({
        citedChunkIds: ['c1', 'c1', 'c_excluded', 'c_fabricated', '   '],
      }),
    });
    const res = await validityEval.evaluate(input);
    expect(res.status).toBe('FAIL');
    // Unique valid: c1 (1); unique invalid: c_excluded, c_fabricated (2); malformed: '   ' (1) -> 1/4 = 0.25
    expect(res.score).toBeCloseTo(0.25, 6);
    expect(res.diagnostics['duplicateCitationCount']).toBe(1);
    expect(res.diagnostics['excludedCitedCount']).toBe(1);
    expect(res.diagnostics['invalidCitationCount']).toBe(3);
  });

  it('separates structural validity (valid in context) from expected source attribution (wrong source)', async () => {
    // c_other is in includedChunkIds (structurally valid!), but NOT in expectedSources
    const wrongSource = makeInput({
      generation: makeGeneration({
        citedChunkIds: ['c_other'],
        answer: 'La sesión dura 45 minutos [c_other].',
      }),
    });
    const validity = await validityEval.evaluate(wrongSource);
    const attribution = await attributionEval.evaluate(wrongSource);

    expect(validity.status).toBe('PASS');
    expect(validity.score).toBe(1);
    expect(attribution.status).toBe('FAIL');
    expect(attribution.score).toBe(0);
    expect(attribution.diagnostics['validButUnexpectedCount']).toBe(1);
    expect(attribution.diagnostics['missingRequiredCount']).toBe(2);
  });

  it('supports multiple citations for one claim and one source supporting multiple claims', async () => {
    // Multiple citations for one claim
    const multiCit = extractInlineClaimAttributions(
      'La sesión dura 45 minutos [c1, c2].',
      new Set(['c1', 'c2']),
    );
    expect(multiCit).toHaveLength(2);
    expect(multiCit[0]!.claim).toBe('La sesión dura 45 minutos');

    // One source supporting multiple claims
    const sharedSource = makeInput({
      generation: makeGeneration({
        citedChunkIds: ['c1'],
        answer: 'La sesión dura 45 minutos [c1]. El valor es $35.000 CLP [c1].',
      }),
      claimEvidenceLinks: [
        { factId: 'F1', claimSummary: 'La sesión dura 45 minutos', supportingChunkKeys: ['c1'] },
        { factId: 'F2', claimSummary: 'El valor es $35.000 CLP', supportingChunkKeys: ['c1'] },
      ],
    });
    const comp = await completenessEval.evaluate(sharedSource);
    expect(comp.status).toBe('PASS');
    expect(comp.score).toBe(1);
  });

  it('detects claim with no citation and citation with no associated expected claim', async () => {
    const partial = makeInput({
      generation: makeGeneration({
        citedChunkIds: ['c1', 'c_other'],
        answer: 'La sesión dura 45 minutos [c1]. El valor es $35.000 CLP. Horario [c_other].',
      }),
    });
    const comp = await completenessEval.evaluate(partial);
    expect(comp.status).toBe('FAIL');
    expect(comp.score).toBeCloseTo(0.5, 6);
    expect(comp.diagnostics['coveredClaims']).toBe(1);
    expect(comp.diagnostics['unsupportedClaims']).toBe(1);
  });

  it('returns NOT_APPLICABLE when expected citation or claim-level ground truth is missing', async () => {
    const noGroundTruth = makeInput({
      expectedSources: [],
      claimEvidenceLinks: [],
    });
    expect((await attributionEval.evaluate(noGroundTruth)).status).toBe('NOT_APPLICABLE');
    expect((await completenessEval.evaluate(noGroundTruth)).status).toBe('NOT_APPLICABLE');
  });

  it('never leaks raw document content in diagnostics or evidenceRefs', async () => {
    const secretContent = 'CONFIDENTIAL_RAW_DOCUMENT_TEXT_MARKER';
    const input = makeInput({
      contextChunks: [
        {
          chunkKey: 'c1',
          documentKey: 'KYN-DOC-01',
          documentTitle: 'Policy',
          revisionNumber: 1,
          content: secretContent,
        },
      ],
    });
    const res = await validityEval.evaluate(input);
    const serialized = JSON.stringify(res);
    expect(serialized).not.toContain(secretContent);
  });
});
