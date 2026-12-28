import {
  DeterministicCitationPresenceEvaluator,
  DeterministicCitationValidityEvaluator,
} from '../../domain/evaluation/deterministic-citation-evaluators';
import { IRagEvaluator, RagEvaluatorInput } from '../../domain/evaluation/rag-evaluator.contracts';
import {
  aggregateEvaluatorResults,
  RagEvaluatorSuiteRunner,
} from '../evaluation/rag-evaluator-suite';

function makeInput(overrides: Partial<RagEvaluatorInput> = {}): RagEvaluatorInput {
  return {
    caseId: 'KYN-EVAL-SUITE-001',
    datasetId: 'kynergy-eval-v1',
    datasetVersion: '1.0.0',
    query: '¿Cuánto dura la sesión?',
    language: 'es',
    generation: {
      query: '¿Cuánto dura la sesión?',
      contextRef: { contextHash: 'h1', includedChunkIds: ['c1'] },
      answer: 'La sesión dura 45 minutos [c1].',
      grounded: true,
      citedChunkIds: ['c1'],
      unverifiedChunkIds: [],
      abstentionReason: null,
      modelProvider: 'ollama',
      modelIdentifier: 'qwen3:4b',
      promptVersion: 'v1',
      generationParameters: { temperature: 0, maxTokens: 512, contextWindow: 4096 },
      inputTokens: { available: true, value: 80 },
      outputTokens: { available: true, value: 20 },
      timeToFirstTokenMs: { available: true, value: 100 },
      totalDurationMs: 300,
      status: 'COMPLETED',
    },
    answerability: { status: 'answerable', abstentionExpected: false },
    ...overrides,
  };
}

describe('AI-15.9.6 RagEvaluatorSuiteRunner & Aggregation', () => {
  const runner = new RagEvaluatorSuiteRunner();

  it('isolates an unhandled evaluator exception without suppressing independent evaluators', async () => {
    const throwingEvaluator: IRagEvaluator = {
      evaluatorId: 'broken_evaluator',
      evaluatorVersion: '1.0.0',
      category: 'GENERATION',
      evaluate: async () => {
        throw new Error('Unexpected judge crash');
      },
    };

    const results = await runner.runCaseEvaluators(
      [
        throwingEvaluator,
        new DeterministicCitationPresenceEvaluator(),
        new DeterministicCitationValidityEvaluator(),
      ],
      makeInput(),
    );

    expect(results).toHaveLength(3);
    expect(results[0]!.evaluatorId).toBe('broken_evaluator');
    expect(results[0]!.status).toBe('ERROR');
    expect(results[0]!.score).toBeNull();
    expect(results[1]!.status).toBe('PASS');
    expect(results[1]!.score).toBe(1);
    expect(results[2]!.status).toBe('PASS');
    expect(results[2]!.score).toBe(1);
  });

  it('aggregates PASS/FAIL scores separately from ERROR, SKIPPED, and NOT_APPLICABLE without coercing to 0', () => {
    const summaries = aggregateEvaluatorResults([
      {
        evaluatorId: 'eval_a',
        evaluatorVersion: '1.0.0',
        category: 'GENERATION',
        mode: 'SEMANTIC',
        status: 'PASS',
        score: 1,
        metrics: [],
        evidenceRefs: [],
        diagnostics: {},
        durationMs: 10,
      },
      {
        evaluatorId: 'eval_a',
        evaluatorVersion: '1.0.0',
        category: 'GENERATION',
        mode: 'SEMANTIC',
        status: 'ERROR',
        score: null,
        metrics: [],
        evidenceRefs: [],
        diagnostics: {},
        durationMs: 10,
      },
      {
        evaluatorId: 'eval_a',
        evaluatorVersion: '1.0.0',
        category: 'GENERATION',
        mode: 'SEMANTIC',
        status: 'SKIPPED',
        score: null,
        metrics: [],
        evidenceRefs: [],
        diagnostics: {},
        durationMs: 0,
      },
      {
        evaluatorId: 'eval_a',
        evaluatorVersion: '1.0.0',
        category: 'GENERATION',
        mode: 'SEMANTIC',
        status: 'NOT_APPLICABLE',
        score: null,
        metrics: [],
        evidenceRefs: [],
        diagnostics: {},
        durationMs: 0,
      },
    ]);

    expect(summaries).toHaveLength(1);
    const s = summaries[0]!;
    expect(s.totalCases).toBe(4);
    expect(s.passCount).toBe(1);
    expect(s.errorCount).toBe(1);
    expect(s.skippedCount).toBe(1);
    expect(s.notApplicableCount).toBe(1);
    expect(s.meanScore).toBe(1); // ERROR/SKIPPED/N/A are NOT coerced to 0!
    expect(s.executionSuccessRate).toBe(0.25);
    expect(s.errorRate).toBe(0.25);
  });
});
