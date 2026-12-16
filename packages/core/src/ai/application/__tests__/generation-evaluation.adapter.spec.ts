import { VisibilityScope } from '../../domain/enums/visibility-scope.enum';
import {
  LLMProviderUnavailableException,
  ProviderTimeoutException,
} from '../../domain/exceptions/ai-provider.exceptions';
import { CitationValidationResult } from '../../domain/models/citation-validation-result.model';
import { RAGConstructedContext } from '../../domain/models/rag-constructed-context.model';
import { RAGEvidenceChunk } from '../../domain/models/rag-evidence-chunk.model';
import { StructuredGenerationResult } from '../../domain/models/structured-generation-result.model';
import { RAGSourceCitation } from '../../domain/value-objects/rag-source-citation.vo';
import { ICitationValidatorPort } from '../../ports/inbound/citation-validator.port';
import {
  GenerateGroundedPromptCommand,
  IGroundedGenerationPort,
} from '../../ports/inbound/grounded-generation.port';
import {
  BuildContextCommand,
  IRAGContextBuilderPort,
} from '../../ports/inbound/rag-context-builder.port';
import { RetrievalAuthContext } from '../../ports/inbound/semantic-search.use-case';
import {
  GenerationEvaluationAdapter,
  GenerationEvaluationInput,
} from '../evaluation/generation-evaluation.adapter';

const AUTH: RetrievalAuthContext = {
  tenantId: 'tenant-eval-gen',
  userId: 'eval-gen-user',
  roles: ['STAFF'],
  allowedVisibilityScopes: [VisibilityScope.ALL_STAFF],
};

function makeInput(overrides: Partial<GenerationEvaluationInput> = {}): GenerationEvaluationInput {
  return {
    caseId: 'KYN-EVAL-POL-001',
    query: '¿Cuánto cuesta el Plan Mensual Básico?',
    language: 'es',
    category: 'membership_billing',
    expectedFacts: ['Plan Mensual Básico cuesta $35.000 CLP.'],
    requiredClaims: ['Plan Mensual Básico cuesta $35.000 CLP.'],
    prohibitedClaims: ['Inventar descuentos'],
    expectedSources: [
      {
        documentKey: 'KYN-DOC-DEMO-02',
        revisionNumber: 1,
        chunkKey: 'chk-1',
        requirement: 'required',
      },
    ],
    answerability: { status: 'answerable', abstentionExpected: false },
    controlledContext: {
      chunks: [
        {
          chunkKey: 'chk-1',
          documentKey: 'KYN-DOC-DEMO-02',
          documentTitle: 'Políticas de Membresía',
          revisionNumber: 1,
          content: 'Plan Mensual Básico: $35.000 CLP / mes, 30 días continuos.',
          sectionPath: ['2. Categorías'],
        },
        {
          chunkKey: 'chk-2',
          documentKey: 'KYN-DOC-DEMO-02',
          documentTitle: 'Políticas de Membresía',
          revisionNumber: 1,
          content: 'Matrícula inicial: $15.000 CLP.',
          sectionPath: ['2. Categorías'],
        },
      ],
    },
    config: { temperature: 0.1, maxTokens: 256 },
    requestedPromptVersion: 'kinergy-rag-v1.0.0',
    authContext: AUTH,
    executionMetadata: {
      runId: 'gen-run-1',
      correlationId: 'corr-gen-1',
      requestId: 'req-gen-1',
    },
    ...overrides,
  };
}

function makeFakeContextBuilder(truncateSecond = false): {
  builder: IRAGContextBuilderPort;
  capturedCommands: BuildContextCommand[];
} {
  const capturedCommands: BuildContextCommand[] = [];
  return {
    capturedCommands,
    builder: {
      buildContext: async (cmd) => {
        capturedCommands.push(cmd);
        const chunks = cmd.evidenceChunks.map((c) => c as RAGEvidenceChunk);
        const included = truncateSecond ? chunks.slice(0, 1) : chunks;
        const excluded = truncateSecond ? chunks.slice(1) : [];
        return RAGConstructedContext.create({
          formattedContext: included
            .map((c) => `<evidence id="${c.chunkId}">${c.content}</evidence>`)
            .join('\n'),
          includedChunks: included,
          excludedChunks: excluded,
          totalContextTokens: 120,
          evidenceTokens: 80,
          historyTokens: 0,
          systemPromptTokens: 40,
          budgetRemaining: 3976,
          omittedChunkCount: excluded.length,
        });
      },
    },
  };
}

describe('AI-12.4.2 GenerationEvaluationAdapter', () => {
  it('forwards controlled context in exact order, records actual prompt/model metadata, and validates citations', async () => {
    const { builder, capturedCommands } = makeFakeContextBuilder(true);
    let capturedGenCmd: GenerateGroundedPromptCommand | undefined;

    const genPort: IGroundedGenerationPort = {
      generateGroundedAnswer: async (cmd) => {
        capturedGenCmd = cmd;
        return StructuredGenerationResult.create({
          rawText:
            '{"answer":"Cuesta $35.000 CLP.","grounded":true,"citedChunkIds":["chk-1","chk-2"]}',
          answer: 'Cuesta $35.000 CLP [chk-1].',
          grounded: true,
          citedChunkIds: ['chk-1', 'chk-2'], // chk-2 was excluded by truncation
          confidence: 'high',
          modelIdentifier: 'qwen3:4b',
          promptTokens: 120,
          completionTokens: 18,
          promptVersion: 'kinergy-rag-v1.0.0-actual',
          finishReason: 'stop',
        });
      },
    };

    const validator: ICitationValidatorPort = {
      validateResponse: (cmd) =>
        CitationValidationResult.create({
          isValid: true,
          isGrounded: true,
          adjustedAnswer: cmd.generationResult.answer,
          verifiedCitations: [
            RAGSourceCitation.fromEvidenceChunk(cmd.constructedContext.includedChunks[0]!),
          ],
          unverifiedChunkIds: ['chk-2'],
          claims: [],
          abstentionReason: null,
          inconsistencies: ['chk-2 was excluded by budget'],
        }),
    };

    const adapter = new GenerationEvaluationAdapter(builder, genPort, validator, 'ollama');
    const out = await adapter.executeEvaluationGeneration(makeInput());

    expect(capturedCommands[0]?.evidenceChunks.map((c) => c.chunkId)).toEqual(['chk-1', 'chk-2']);
    expect(capturedGenCmd?.temperature).toBe(0.1);
    expect(capturedGenCmd?.maxTokens).toBe(256);

    expect(out.ok).toBe(true);
    if (!out.ok) return;

    expect(out.status).toBe('SUCCESS_ANSWER');
    expect(out.result.promptVersion).toBe('kinergy-rag-v1.0.0-actual');
    expect(out.result.modelIdentifier).toBe('qwen3:4b');
    expect(out.result.inputTokens).toEqual({ available: true, value: 120 });
    expect(out.result.outputTokens).toEqual({ available: true, value: 18 });
    expect(out.result.timeToFirstTokenMs).toEqual({
      available: false,
      reason: 'NON_STREAMING_MODE',
    });

    // Truncation and effective context fidelity preserved
    expect(out.contextSnapshot.selectedChunkIds).toEqual(['chk-1']);
    expect(out.contextSnapshot.excludedChunkIds).toEqual(['chk-2']);
    expect(out.contextSnapshot.truncatedChunkCount).toBe(1);
    expect(out.result.citedChunkIds).toEqual(['chk-1']);
    expect(out.result.unverifiedChunkIds).toEqual(['chk-2']);
  });

  it('distinguishes valid abstention and empty response from provider failures', async () => {
    const { builder } = makeFakeContextBuilder(false);

    const abstentionAdapter = new GenerationEvaluationAdapter(builder, {
      generateGroundedAnswer: async () =>
        StructuredGenerationResult.create({
          rawText: '{}',
          answer: 'No se dispone de información verificada.',
          grounded: false,
          citedChunkIds: [],
          abstentionReason: 'INSUFFICIENT_EVIDENCE',
          confidence: 'high',
          modelIdentifier: 'qwen3:4b',
          promptTokens: 50,
          completionTokens: 12,
          promptVersion: 'kinergy-rag-v1.0.0',
          finishReason: 'stop',
        }),
    });
    const absOut = await abstentionAdapter.executeEvaluationGeneration(makeInput());
    expect(absOut.ok).toBe(true);
    if (absOut.ok) {
      expect(absOut.status).toBe('SUCCESS_ABSTENTION');
      expect(absOut.result.status).toBe('ABSTAINED');
      expect(absOut.result.abstentionReason).toBe('INSUFFICIENT_EVIDENCE');
    }

    const emptyAdapter = new GenerationEvaluationAdapter(builder, {
      generateGroundedAnswer: async () =>
        StructuredGenerationResult.create({
          rawText: '{}',
          answer: '   ',
          grounded: true,
          citedChunkIds: [],
          confidence: 'low',
          modelIdentifier: 'qwen3:4b',
          promptTokens: 50,
          completionTokens: 0,
          promptVersion: 'kinergy-rag-v1.0.0',
          finishReason: 'stop',
        }),
    });
    const emptyOut = await emptyAdapter.executeEvaluationGeneration(makeInput());
    expect(emptyOut.ok).toBe(true);
    if (emptyOut.ok) {
      expect(emptyOut.status).toBe('SUCCESS_EMPTY_RESPONSE');
    }

    const timeoutAdapter = new GenerationEvaluationAdapter(builder, {
      generateGroundedAnswer: async () => {
        throw new ProviderTimeoutException('Ollama request timed out');
      },
    });
    const timeoutOut = await timeoutAdapter.executeEvaluationGeneration(makeInput());
    expect(timeoutOut.ok).toBe(false);
    if (!timeoutOut.ok) {
      expect(timeoutOut.status).toBe('PROVIDER_TIMEOUT');
      expect(timeoutOut.error.retryable).toBe(true);
    }

    const unavailAdapter = new GenerationEvaluationAdapter(builder, {
      generateGroundedAnswer: async () => {
        throw new LLMProviderUnavailableException('Ollama offline');
      },
    });
    const unavailOut = await unavailAdapter.executeEvaluationGeneration(makeInput());
    expect(unavailOut.ok).toBe(false);
    if (!unavailOut.ok) {
      expect(unavailOut.status).toBe('PROVIDER_UNAVAILABLE');
    }
  });
});
