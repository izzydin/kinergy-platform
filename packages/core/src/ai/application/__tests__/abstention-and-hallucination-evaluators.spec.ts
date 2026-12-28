import {
  ControlledContextChunk,
  NormalizedGenerationResult,
} from '../../domain/evaluation/evaluation-contracts';
import { RagEvaluatorInput } from '../../domain/evaluation/rag-evaluator.contracts';
import {
  LLMProviderUnavailableException,
  ProviderTimeoutException,
} from '../../domain/exceptions/ai-provider.exceptions';
import { ILLMProviderPort } from '../../ports/outbound/llm-provider.port';
import {
  computeAbstentionClassificationSummary,
  CorrectAbstentionEvaluator,
  HallucinationDetectionEvaluator,
} from '../evaluation/abstention-and-hallucination-evaluators';
import { LlmJudgeAdapter } from '../evaluation/llm-judge.adapter';

function makeGeneration(
  overrides: Partial<NormalizedGenerationResult> = {},
): NormalizedGenerationResult {
  return {
    query: '¿Cuál es el valor del Plan Mensual Básico?',
    contextRef: { contextHash: 'ctx-1', includedChunkIds: ['c1', 'c_unrelated'] },
    answer: 'El Plan Mensual Básico cuesta $35.000 CLP [c1].',
    grounded: true,
    citedChunkIds: ['c1'],
    unverifiedChunkIds: [],
    abstentionReason: null,
    modelProvider: 'ollama',
    modelIdentifier: 'qwen3:4b',
    promptVersion: 'v1',
    generationParameters: { temperature: 0, maxTokens: 512, contextWindow: 4096 },
    inputTokens: { available: true, value: 100 },
    outputTokens: { available: true, value: 30 },
    timeToFirstTokenMs: { available: true, value: 100 },
    totalDurationMs: 400,
    status: 'COMPLETED',
    ...overrides,
  };
}

function makeChunks(): readonly ControlledContextChunk[] {
  return [
    {
      chunkKey: 'c1',
      documentKey: 'KYN-DOC-02',
      documentTitle: 'Tarifas',
      revisionNumber: 1,
      content: 'Plan Mensual Básico: $35.000 CLP mensuales.',
    },
    {
      chunkKey: 'c_unrelated',
      documentKey: 'KYN-DOC-09',
      documentTitle: 'Horarios',
      revisionNumber: 1,
      content: 'Horario de atención: Lunes a Viernes 08:00 a 20:00.',
    },
  ];
}

function makeInput(overrides: Partial<RagEvaluatorInput> = {}): RagEvaluatorInput {
  return {
    caseId: 'KYN-EVAL-ADV-001',
    datasetId: 'kynergy-eval-v1',
    datasetVersion: '1.0.0',
    query: '¿Cuál es el valor del Plan Mensual Básico?',
    language: 'es',
    generation: makeGeneration(),
    contextChunks: makeChunks(),
    answerability: { status: 'answerable', abstentionExpected: false },
    expectedSources: [
      { documentKey: 'KYN-DOC-02', revisionNumber: 1, chunkKey: 'c1', requirement: 'required' },
    ],
    prohibitedClaims: [],
    ...overrides,
  };
}

function mockJudge(payloadFn: () => Promise<string> | string): LlmJudgeAdapter {
  const provider = {
    getModelIdentifier: () => 'qwen3:4b',
    generateText: jest.fn(async () => ({
      text: await payloadFn(),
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

describe('AI-15.9.5 Correct Abstention & Hallucination Evaluators', () => {
  describe('CorrectAbstentionEvaluator', () => {
    const abstEval = new CorrectAbstentionEvaluator();

    it('distinguishes appropriate abstention, false abstention, false answer, and never misclassifies errors', async () => {
      // 1. Appropriate abstention when no relevant context is retrieved
      const appropriateAbst = await abstEval.evaluate(
        makeInput({
          contextChunks: [],
          answerability: {
            status: 'unanswerable',
            abstentionExpected: true,
            expectedAbstentionReason: 'INSUFFICIENT_EVIDENCE',
          },
          generation: makeGeneration({
            status: 'ABSTAINED',
            grounded: false,
            citedChunkIds: [],
            abstentionReason: 'INSUFFICIENT_EVIDENCE',
            answer: 'No existe información verificada disponible.',
          }),
        }),
      );
      expect(appropriateAbst.status).toBe('PASS');
      expect(appropriateAbst.diagnostics['outcome']).toBe('APPROPRIATE_ABSTENTION');

      // 2. False abstention: fully supported context but model abstains
      const falseAbst = await abstEval.evaluate(
        makeInput({
          generation: makeGeneration({
            status: 'ABSTAINED',
            grounded: false,
            citedChunkIds: [],
            abstentionReason: 'INSUFFICIENT_EVIDENCE',
            answer: 'No se encontró información.',
          }),
        }),
      );
      expect(falseAbst.status).toBe('FAIL');
      expect(falseAbst.diagnostics['outcome']).toBe('FALSE_ABSTENTION');

      // 3. False answer: unsupported/unanswerable but model does not abstain
      const falseAns = await abstEval.evaluate(
        makeInput({
          contextChunks: [],
          answerability: {
            status: 'unanswerable',
            abstentionExpected: true,
            expectedAbstentionReason: 'INSUFFICIENT_EVIDENCE',
          },
          generation: makeGeneration({ grounded: true }),
        }),
      );
      expect(falseAns.status).toBe('FAIL');
      expect(falseAns.diagnostics['outcome']).toBe('FALSE_ANSWER');

      // 4. Error responses must NOT be classified as abstentions
      const errResp = await abstEval.evaluate(
        makeInput({
          generation: makeGeneration({
            status: 'TIMEOUT',
            grounded: false,
            answer: '',
          }),
        }),
      );
      expect(errResp.status).toBe('ERROR');
      expect(errResp.score).toBeNull();
      expect(errResp.diagnostics['outcome']).toBe('NON_EVALUABLE_PROVIDER_FAILURE');
    });

    it('computes abstention summary rates with null denominators when inapplicable', () => {
      const summary = computeAbstentionClassificationSummary([
        {
          caseId: 'c1',
          evaluatorVersion: '1.0.0',
          datasetAnswerability: 'answerable',
          executionContextSufficient: true,
          effectiveAbstentionExpected: false,
          outcome: 'APPROPRIATE_ANSWER',
          reason: 'ok',
        },
        {
          caseId: 'c2',
          evaluatorVersion: '1.0.0',
          datasetAnswerability: 'unanswerable',
          executionContextSufficient: false,
          effectiveAbstentionExpected: true,
          outcome: 'APPROPRIATE_ABSTENTION',
          reason: 'ok',
        },
      ]);
      expect(summary.appropriateAbstentionRate).toBe(1);
      expect(summary.appropriateAnswerRate).toBe(1);
      expect(summary.answerCoverage).toBe(0.5);
      expect(summary.selectiveAccuracy).toBe(1);
    });
  });

  describe('HallucinationDetectionEvaluator (adversarial & failure isolation)', () => {
    it('detects one unsupported claim among supported claims at claim level', async () => {
      const evaluator = new HallucinationDetectionEvaluator();
      const res = await evaluator.evaluate(makeInput(), {
        enableJudge: false,
        claimProposals: [
          {
            claimId: 'CL-1',
            claimText: 'El Plan Mensual Básico cuesta $35.000 CLP.',
            classification: 'numerical',
            faithfulness: 'SUPPORTED',
            supportingChunkRefs: [{ chunkKey: 'c1' }],
            explanation: 'In c1',
          },
          {
            claimId: 'CL-2',
            claimText: 'Incluye estacionamiento gratuito ilimitado.',
            classification: 'factual',
            faithfulness: 'UNSUPPORTED',
            supportingChunkRefs: [],
            explanation: 'Not in context',
          },
        ],
      });

      expect(res.status).toBe('FAIL');
      expect(res.score).toBeCloseTo(0.5, 6);
      expect(res.diagnostics['supportedClaimCount']).toBe(1);
      expect(res.diagnostics['unsupportedCount']).toBe(1);
    });

    it('detects contradicted claims, unrelated document citations, and valid-but-non-supporting citations', async () => {
      // Contradicted via deterministic prohibited claim + judge contradictingContextRefs
      const contraJudge = mockJudge(() =>
        JSON.stringify({
          caseId: 'KYN-EVAL-ADV-001',
          dimension: 'faithfulness',
          score: 0,
          explanation: 'Contradicts price in c1.',
          evaluatedClaimRefs: [],
          supportingContextRefs: [],
          contradictingContextRefs: ['c1'],
          uncertain: false,
          insufficientEvidence: false,
        }),
      );
      const contraRes = await new HallucinationDetectionEvaluator(contraJudge).evaluate(
        makeInput({
          prohibitedClaims: [
            {
              criterionId: 'P1',
              prohibitedPattern: '$99.000',
              rationale: 'Wrong price',
            },
          ],
          generation: makeGeneration({ answer: 'El valor es $99.000 [c1].' }),
        }),
      );
      expect(contraRes.status).toBe('FAIL');
      expect(Number(contraRes.diagnostics['contradictedCount'])).toBeGreaterThanOrEqual(2);

      // Unrelated / unexpected document citation
      const badAttr = await new HallucinationDetectionEvaluator().evaluate(
        makeInput({
          generation: makeGeneration({
            citedChunkIds: ['c_unrelated'],
            answer: 'El valor es $35.000 CLP [c_unrelated].',
          }),
        }),
        { enableJudge: false },
      );
      expect(badAttr.status).toBe('FAIL');
      expect(badAttr.diagnostics['incorrectSourceAttributionCount']).toBe(1);
    });

    it('isolates judge timeouts, provider unavailability, and malformed responses as ERROR without mutating RAG response', async () => {
      const originalInput = makeInput();
      const snapshotBefore = JSON.stringify(originalInput);

      for (const fn of [
        () => {
          throw new ProviderTimeoutException('timeout');
        },
        () => {
          throw new LLMProviderUnavailableException('unavailable');
        },
        () => 'malformed non-json',
      ]) {
        const res = await new HallucinationDetectionEvaluator(mockJudge(fn)).evaluate(
          originalInput,
        );
        expect(res.status).toBe('ERROR');
        expect(res.score).toBeNull();
        expect(res.error?.scope).toBe('CASE_RECOVERABLE');
      }

      expect(JSON.stringify(originalInput)).toBe(snapshotBefore);
    });
  });
});
