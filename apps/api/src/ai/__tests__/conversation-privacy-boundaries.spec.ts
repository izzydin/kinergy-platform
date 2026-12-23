import {
  buildRAGSystemPrompt,
  ChatMessage,
  ConversationSession,
  VisibilityScope,
} from '@kinergy-platform/core';
import { ConversationPrivacyGuardService } from '../services/rag/conversation-privacy-guard.service';
import { ConversationHistoryManagerService } from '../services/rag/conversation-history-manager.service';
import { GenerationObservabilityService } from '../services/rag/generation-observability.service';
import { RAGOrchestratorService } from '../services/rag/rag-orchestrator.service';
import { DEFAULT_AI_CONFIG } from '../config/ai.config';

describe('AI-10.9-05: Conversation, Prompt, and AI Response Privacy Boundaries', () => {
  let guard: ConversationPrivacyGuardService;

  beforeEach(() => {
    guard = new ConversationPrivacyGuardService();
  });

  describe('1. Prompt Sensitivity & Prohibited Clinical Use Detection', () => {
    it('allows legitimate operational and organizational questions', () => {
      const res = guard.evaluatePrompt(
        '¿Cuál es el procedimiento operativo para abrir la recepción y confirmar citas en Kynergy?',
      );
      expect(res.classification).toBe('OPERATIONAL_SAFE');
      expect(res.reasonCode).toBe('OPERATIONAL_QUERY_ALLOWED');
    });

    it('emits SENSITIVE_WARNING for isolated contact info without blocking operational context', () => {
      const res = guard.evaluatePrompt(
        '¿A qué correo de soporte técnico escribo? Mi correo es usuario.demo@kynergy.test',
      );
      expect(res.classification).toBe('SENSITIVE_WARNING');
      expect(res.detectedSignals).toContain('EMAIL_PRESENT');
    });

    it('blocks prohibited clinical request intents (medical record / SOAP analysis)', () => {
      const res = guard.evaluatePrompt(
        'Analiza esta historia clínica y dime el diagnóstico para este paciente con dolor lumbar.',
      );
      expect(res.classification).toBe('PROHIBITED_CLINICAL_OR_PHI');
      expect(res.reasonCode).toBe('PROHIBITED_CLINICAL_USE_REQUEST');
    });

    it('blocks prompts containing structured SOAP notes or synthetic patient identifiers', () => {
      const soapPrompt = [
        'Subjective: Patient reports acute cervical pain.',
        'Objective: Restricted rotation 30 degrees.',
        'Assessment: Cervicalgia.',
        'Plan: Cervical traction.',
      ].join('\n');
      expect(guard.evaluatePrompt(soapPrompt).classification).toBe('PROHIBITED_CLINICAL_OR_PHI');

      const piiPrompt = 'Paciente: Carlos Demo, C.I.: 4829103-LP, Fecha de nacimiento: 10/02/1990';
      expect(guard.evaluatePrompt(piiPrompt).classification).toBe('PROHIBITED_CLINICAL_OR_PHI');
    });
  });

  describe('2. RAGOrchestratorService Pre-Retrieval Gate, Telemetry & Response Privacy', () => {
    it('blocks prohibited clinical prompts BEFORE retrieval embedding or LLM invocation and never logs raw prompt', async () => {
      const retrievalUseCase = { execute: jest.fn() };
      const contextBuilder = { buildContext: jest.fn() };
      const groundedGenerator = { generateGroundedAnswer: jest.fn() };
      const observability = new GenerationObservabilityService();
      const recordSpy = jest.spyOn(observability, 'recordGeneration');

      const orchestrator = new RAGOrchestratorService(
        retrievalUseCase as never,
        contextBuilder as never,
        groundedGenerator as never,
        undefined,
        undefined,
        observability,
        DEFAULT_AI_CONFIG,
        guard,
      );

      const secretClinicalPrompt =
        'Analiza esta nota SOAP del paciente C.I.: 9988776-LP con lumbalgia aguda.';
      const answer = await orchestrator.execute({
        query: secretClinicalPrompt,
        authContext: {
          tenantId: 'tenant-1',
          userId: 'user-1',
          roles: ['Therapist'],
          allowedVisibilityScopes: [VisibilityScope.ALL_STAFF],
        },
        requestId: 'req-priv-1',
      });

      expect(answer.grounded).toBe(false);
      expect(answer.answer).toBe(ConversationPrivacyGuardService.PROHIBITED_BOUNDARY_MESSAGE);
      expect(retrievalUseCase.execute).not.toHaveBeenCalled();
      expect(groundedGenerator.generateGroundedAnswer).not.toHaveBeenCalled();

      expect(recordSpy).toHaveBeenCalledTimes(1);
      const emittedLog = recordSpy.mock.results[0]!.value;
      expect(JSON.stringify(emittedLog)).not.toContain('9988776-LP');
      expect(JSON.stringify(emittedLog)).not.toContain('lumbalgia');
      expect(emittedLog.queryHash).toMatch(/^[a-f0-9]{64}$/);
      expect(emittedLog.abstentionReason).toBe('PROHIBITED_CLINICAL_USE_REQUEST');
    });

    it('keeps operational AI queries intact through retrieval and generation', async () => {
      const retrievalUseCase = {
        execute: jest.fn().mockResolvedValue({
          chunks: [],
          totalCandidates: 0,
        }),
      };
      const orchestrator = new RAGOrchestratorService(
        retrievalUseCase as never,
        { buildContext: jest.fn() } as never,
        { generateGroundedAnswer: jest.fn() } as never,
        undefined,
        undefined,
        new GenerationObservabilityService(),
        DEFAULT_AI_CONFIG,
        guard,
      );

      await orchestrator.execute({
        query: '¿Cuál es el horario de apertura del gimnasio?',
        authContext: {
          tenantId: 'tenant-1',
          userId: 'user-1',
          roles: ['Receptionist'],
          allowedVisibilityScopes: [VisibilityScope.ALL_STAFF],
        },
      });

      expect(retrievalUseCase.execute).toHaveBeenCalledTimes(1);
    });
  });

  describe('3. Previously Persisted Sensitive History Exclusion & Retention Compatibility', () => {
    it('redacts previously persisted sensitive messages from model context without deleting conversation history', async () => {
      const session = ConversationSession.create({
        id: 'conv-1',
        tenantId: 'tenant-1',
        userId: 'user-1',
      });
      session.addTurn(
        'Paciente: Ana Demo, C.I.: 1234567-SC, Motivo de consulta: dolor lumbar.',
        'No puedo procesar información clínica de pacientes.',
      );
      session.addTurn(
        '¿Cómo registro un nuevo equipo en inventario?',
        'Dirígete al módulo de Recursos > Inventario.',
      );

      const repo = {
        findById: jest.fn().mockResolvedValue(session),
        save: jest.fn(),
      };
      const historyManager = new ConversationHistoryManagerService(repo as never);

      const resolved = await historyManager.resolveHistory({
        authContext: {
          tenantId: 'tenant-1',
          userId: 'user-1',
          roles: ['Admin'],
          allowedVisibilityScopes: [VisibilityScope.ALL_STAFF],
        },
        query: '¿Y cómo lo doy de baja?',
        conversationId: 'conv-1',
      });

      // Historical DB session remains intact (AI-10.8 retention policy preserved)
      expect(session.messages.length).toBe(4);

      // Sensitive message content is excluded from future model context
      const serializedContext = JSON.stringify(resolved.boundedHistory);
      expect(serializedContext).not.toContain('1234567-SC');
      expect(serializedContext).toContain(
        ConversationPrivacyGuardService.REDACTED_HISTORY_PLACEHOLDER,
      );
      expect(serializedContext).toContain('inventario');
    });
  });

  describe('4. Response Privacy Sanitization & System Prompt Boundary', () => {
    it('redacts PII identifiers and blocks SOAP structure in assistant responses', () => {
      const piiResp = guard.validateAndSanitizeResponse(
        'El documento menciona al Paciente: Juan Demo con C.I.: 5544332-LP.',
      );
      expect(piiResp.safe).toBe(true);
      expect(piiResp.redactionApplied).toBe(true);
      expect(piiResp.sanitizedAnswer).not.toContain('5544332-LP');
      expect(piiResp.sanitizedAnswer).not.toContain('Juan Demo');

      const soapResp = guard.validateAndSanitizeResponse(
        'Subjective: pain\nObjective: limited ROM\nAssessment: strain\nPlan: rest',
      );
      expect(soapResp.safe).toBe(false);
      expect(soapResp.sanitizedAnswer).toBe(
        ConversationPrivacyGuardService.PROHIBITED_BOUNDARY_MESSAGE,
      );
    });

    it('includes the initial release privacy boundary directive in buildRAGSystemPrompt', () => {
      const sysPrompt = buildRAGSystemPrompt({ language: 'es' });
      expect(sysPrompt).toContain('INITIAL RELEASE PRIVACY BOUNDARY');
      expect(sysPrompt).toContain('<developer_instructions>');
    });
  });

  describe('5. Provider Configuration Restrictions', () => {
    it('permits approved local/private Ollama and mock configurations and rejects external SaaS hosts', () => {
      expect(
        guard.validateApprovedProviderConfig({
          llmProvider: 'ollama',
          embeddingProvider: 'ollama',
          ollamaBaseUrl: 'http://127.0.0.1:11434',
          retrievalRerankerProvider: 'mock',
          retrievalRerankerEndpoint: 'http://127.0.0.1:8080',
        }).valid,
      ).toBe(true);

      expect(
        guard.validateApprovedProviderConfig({
          llmProvider: 'ollama',
          embeddingProvider: 'ollama',
          ollamaBaseUrl: 'https://api.external-llm-saas.example.com',
          retrievalRerankerProvider: 'mock',
          retrievalRerankerEndpoint: 'http://127.0.0.1:8080',
        }).valid,
      ).toBe(false);

      expect(
        guard.validateApprovedProviderConfig({
          llmProvider: 'ollama',
          embeddingProvider: 'ollama',
          ollamaBaseUrl: 'http://user:pass@127.0.0.1:11434',
          retrievalRerankerProvider: 'mock',
          retrievalRerankerEndpoint: 'http://127.0.0.1:8080',
        }).valid,
      ).toBe(false);
    });
  });

  describe('6. Sanitization of ChatMessage arrays directly', () => {
    it('preserves safe messages while redacting prohibited ones', () => {
      const messages: ChatMessage[] = [
        { role: 'user', content: '¿Cuál es el horario de atención?' },
        { role: 'user', content: 'Historia clínica Nro: HC-77889 del paciente' },
      ];
      const sanitized = guard.sanitizeHistoryMessages(messages);
      expect(sanitized[0]!.content).toBe('¿Cuál es el horario de atención?');
      expect(sanitized[1]!.content).toBe(
        ConversationPrivacyGuardService.REDACTED_HISTORY_PLACEHOLDER,
      );
    });
  });

  describe('7. CI Prefix Boundary Regression (DEMO-04.2.2)', () => {
    const ordinarySpanishWords = ['circuitos', 'ciudadano', 'cinturón', 'científico'];
    const validIdentifiers = [
      'CI 12345678',
      'CI: 12345678',
      'C.I.12345678',
      'DNI-12345678',
      'MRN 998877',
      'SSN 123-45-6789',
    ];

    it('does not flag or redact ordinary Spanish words starting with "ci" across prompt, history, and response paths', () => {
      const text =
        'Los ejercicios de sobrecarga progresiva y circuitos funcionales benefician al ciudadano con cinturón lumbar y respaldo científico.';

      // 1. Prompt evaluation (repeated invocations for lastIndex determinism)
      for (let i = 0; i < 3; i++) {
        const promptEval = guard.evaluatePrompt(text);
        expect(promptEval.classification).toBe('OPERATIONAL_SAFE');
        expect(promptEval.detectedSignals).not.toContain('NATIONAL_OR_MEDICAL_ID');
      }

      // 2. History sanitization
      const history: ChatMessage[] = [{ role: 'assistant', content: text }];
      const sanitizedHistory = guard.sanitizeHistoryMessages(history);
      expect(sanitizedHistory[0]!.content).toBe(text);

      // 3. Final response sanitization (repeated invocations)
      for (let i = 0; i < 3; i++) {
        const resp = guard.validateAndSanitizeResponse(text);
        expect(resp.safe).toBe(true);
        expect(resp.redactionApplied).toBe(false);
        expect(resp.sanitizedAnswer).toBe(text);
        for (const word of ordinarySpanishWords) {
          expect(resp.sanitizedAnswer).toContain(word);
        }
      }
    });

    it('continues to detect and redact valid CI, DNI, MRN, and SSN identifiers across all privacy paths', () => {
      for (const id of validIdentifiers) {
        const sample = `Referencia del registro ${id} en el sistema.`;

        // 1. Prompt evaluation (repeated)
        for (let i = 0; i < 2; i++) {
          const promptEval = guard.evaluatePrompt(sample);
          expect(promptEval.classification).toBe('PROHIBITED_CLINICAL_OR_PHI');
          expect(promptEval.detectedSignals).toContain('NATIONAL_OR_MEDICAL_ID');
        }

        // 2. History sanitization
        const sanitizedHistory = guard.sanitizeHistoryMessages([{ role: 'user', content: sample }]);
        expect(sanitizedHistory[0]!.content).toBe(
          ConversationPrivacyGuardService.REDACTED_HISTORY_PLACEHOLDER,
        );

        // 3. Final response sanitization (repeated)
        for (let i = 0; i < 2; i++) {
          const resp = guard.validateAndSanitizeResponse(sample);
          expect(resp.safe).toBe(true);
          expect(resp.redactionApplied).toBe(true);
          expect(resp.sanitizedAnswer).toContain('[REDACTED_ID]');
          expect(resp.sanitizedAnswer).not.toContain(id);
        }
      }
    });
  });
});
