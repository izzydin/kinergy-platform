import {
  GenerationEvaluationAdapter,
  ILLMProviderPort,
  VisibilityScope,
} from '@kinergy-platform/core';
import { RAGContextBuilderService } from '../../services/rag/rag-context-builder.service';
import { GroundedGenerationService } from '../../services/rag/grounded-generation.service';
import { CitationValidatorService } from '../../services/rag/citation-validator.service';

describe('AI-12.4.2: GenerationEvaluationAdapter Controlled-Context Integration', () => {
  it('wires real RAGContextBuilderService, GroundedGenerationService, and CitationValidatorService without retrieval', async () => {
    const contextBuilder = new RAGContextBuilderService();
    const citationValidator = new CitationValidatorService();

    const controlledLlm: ILLMProviderPort = {
      generateText: async (prompt, opts) => {
        expect(opts?.systemPrompt).toContain('<developer_instructions>');
        expect(prompt).toContain('Plan Mensual Básico');
        return {
          text: JSON.stringify({
            answer: 'El Plan Mensual Básico cuesta $35.000 CLP [S1].',
            grounded: true,
            citedChunkIds: ['S1'],
            abstentionReason: null,
            confidence: 'high',
          }),
          promptTokens: 180,
          completionTokens: 24,
          modelIdentifier: 'mock-qwen3-4b',
          finishReason: 'stop',
        };
      },
      generateStream: async function* () {
        yield '';
      },
      getModelIdentifier: () => 'mock-qwen3-4b',
      checkHealth: async () => ({ isHealthy: true, model: 'mock-qwen3-4b', latencyMs: 1 }),
    };

    const groundedGeneration = new GroundedGenerationService(controlledLlm);
    const adapter = new GenerationEvaluationAdapter(
      contextBuilder,
      groundedGeneration,
      citationValidator,
      'mock',
    );

    const outcome = await adapter.executeEvaluationGeneration({
      caseId: 'KYN-EVAL-POL-001',
      query: '¿Cuánto cuesta el Plan Mensual Básico?',
      language: 'es',
      category: 'membership_billing',
      expectedFacts: ['$35.000 CLP'],
      requiredClaims: ['$35.000 CLP'],
      prohibitedClaims: [],
      expectedSources: [
        {
          documentKey: 'KYN-DOC-DEMO-02',
          revisionNumber: 1,
          chunkKey: 'chk-demo02-seq2',
          requirement: 'required',
        },
      ],
      answerability: { status: 'answerable', abstentionExpected: false },
      controlledContext: {
        chunks: [
          {
            chunkKey: 'chk-demo02-seq2',
            documentKey: 'KYN-DOC-DEMO-02',
            documentTitle: 'Políticas de Membresía del Gimnasio',
            revisionNumber: 1,
            content: 'Plan Mensual Básico: $35.000 CLP / mes | 30 días continuos.',
          },
        ],
      },
      config: { temperature: 0.0, maxTokens: 256 },
      authContext: {
        tenantId: 'tenant-kinergy-main',
        userId: 'eval-gen-runner',
        roles: ['ADMIN'],
        allowedVisibilityScopes: [VisibilityScope.ALL_STAFF],
      },
      executionMetadata: {
        runId: 'gen-int-1',
        correlationId: 'corr-gen-int-1',
        requestId: 'req-gen-int-1',
      },
    });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;

    expect(outcome.status).toBe('SUCCESS_ANSWER');
    expect(outcome.result.modelIdentifier).toBe('mock-qwen3-4b');
    expect(outcome.result.promptVersion).toBe('kinergy-rag-v1.0.0');
    expect(outcome.result.citedChunkIds).toEqual(['chk-demo02-seq2']);
    expect(outcome.verifiedCitations[0]?.documentTitle).toBe('Políticas de Membresía del Gimnasio');
  });
});
