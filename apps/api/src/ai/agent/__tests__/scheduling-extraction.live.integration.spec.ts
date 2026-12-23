import { OllamaChatToolLLMAdapter } from '../../adapters/llm/ollama-chat-tool-llm.adapter';
import { DEFAULT_AI_CONFIG } from '../../config/ai.config';
import {
  PROHIBITED_EXTRACTION_FIELDS,
  SchedulingIntentExtractorService,
  validateSchedulingExtractionResult,
} from '../index';

const describeLive =
  process.env['AI_SCHEDULING_EXTRACTION_LIVE_TEST'] === 'true' ? describe : describe.skip;

/**
 * Opt-in live Spanish extraction test isolated strictly to
 * SchedulingIntentExtractorService -> OllamaChatToolLLMAdapter (preferJsonSchemaFormat: true).
 *
 * Disabled by default; never invokes LangGraph, appointment repositories, or booking mutations.
 */
describeLive(
  'SchedulingIntentExtractorService Opt-In Live Spanish Integration (R5.6.2-R6.1 Task 4)',
  () => {
    it('extracts CREATE_APPOINTMENT for Spanish booking request without inventing missing fields', async () => {
      const adapter = new OllamaChatToolLLMAdapter({
        ...DEFAULT_AI_CONFIG,
        enabled: true,
        llmProvider: 'ollama',
        ollamaBaseUrl: process.env['AI_OLLAMA_BASE_URL'] ?? 'http://127.0.0.1:11434',
        chatModel: process.env['AI_CHAT_MODEL'] ?? 'qwen3:4b',
      });

      const health = await adapter.checkHealth();
      if (!health.isHealthy) {
        throw new Error(
          `Ollama prerequisite unavailable at ${process.env['AI_OLLAMA_BASE_URL'] ?? 'http://127.0.0.1:11434'} for model ${health.model}.`,
        );
      }

      const extractor = new SchedulingIntentExtractorService(adapter);
      const outcome = await extractor.extract({
        currentMessage: 'Quiero agendar una cita para Joan Peterson el 2026-12-29',
        referenceDateIso: '2026-12-22',
        timeoutMs: 30_000,
      });

      // 1. Deterministic contract assertions
      const validated = validateSchedulingExtractionResult(outcome.extraction);
      expect(validated.metadata.schemaVersion).toBe(1);
      for (const prohibited of PROHIBITED_EXTRACTION_FIELDS) {
        expect(prohibited in validated).toBe(false);
        expect(prohibited in validated.entities).toBe(false);
      }
      expect(validated.entities.assignedProfessional.status).toBe('ABSENT');
      expect(validated.entities.assignedProfessional.normalizedName).toBeNull();
      expect(validated.entities.requestedTime.status).toBe('ABSENT');
      expect(validated.entities.requestedTime.normalizedTime24h).toBeNull();
      expect(validated.entities.serviceType.status).toBe('ABSENT');
      expect(validated.entities.serviceType.normalizedType).toBeNull();

      // 2. Non-brittle semantic assertions (verify beneficiary & date before metadata.status)
      expect(validated.intentClassification.intent).toBe('CREATE_APPOINTMENT');
      expect(validated.entities.beneficiary.status).toBe('PRESENT');
      expect(validated.entities.beneficiary.rawMention ?? '').toMatch(/joan|peterson/i);
      expect(validated.entities.requestedDate.status).toBe('PRESENT');
      const dateMatches =
        validated.entities.requestedDate.normalizedIsoDate === '2026-12-29' ||
        (validated.entities.requestedDate.rawMention ?? '').includes('2026-12-29');
      expect(dateMatches).toBe(true);
      expect(validated.metadata.status).toBe('INCOMPLETE');
    }, 35_000);
  },
);
