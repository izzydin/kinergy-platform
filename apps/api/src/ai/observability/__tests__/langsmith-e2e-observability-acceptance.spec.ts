import { createE2eTestEnvironment } from '../../__tests__/e2e-infra/e2e-test-environment';
import { DEFAULT_AI_CONFIG } from '../../config/ai.config';
import { AiMetricsService } from '../ai-metrics.service';
import { NOOP_RUN_HANDLE } from '../ai-run-tracer.port';
import { LangSmithRunTracerAdapter } from '../langsmith-run-tracer.adapter';

describe('AI-15.13.5 — LangSmith Observability, Privacy, and Resilience Acceptance', () => {
  it('OBS-02: locks default LangSmith flags to false and emits zero HTTP calls when disabled', async () => {
    expect(DEFAULT_AI_CONFIG.langsmithEnabled).toBe(false);
    expect(DEFAULT_AI_CONFIG.langsmithInputsEnabled).toBe(false);
    expect(DEFAULT_AI_CONFIG.langsmithOutputsEnabled).toBe(false);
    expect(DEFAULT_AI_CONFIG.langsmithMetadataAllowHashedIds).toBe(false);

    const env = createE2eTestEnvironment({ profile: 'FAST_ACCEPTANCE', langSmithEnabled: false });
    const metrics = new AiMetricsService();
    const tracer = new LangSmithRunTracerAdapter(
      { ...DEFAULT_AI_CONFIG, langsmithEnabled: false },
      { fetchImplementation: env.fetchCapture as unknown as typeof fetch },
    );

    try {
      const handle = tracer.startSpan({ name: 'rag.execute', runType: 'chain' });
      expect(handle).toBe(NOOP_RUN_HANDLE);
      expect(metrics.isEnabled()).toBe(true);
      await tracer.flush(1000);
      await tracer.shutdown();

      expect(env.outboundTelemetry).toHaveLength(0);
      expect(tracer.isEnabled()).toBe(false);
      expect(tracer.getQueueStats().depth).toBe(0);
    } finally {
      env.cleanup();
    }
  });

  it('OBS-01, 08 & 09: correlates root/child spans and strips PII, clinical text, secrets, and raw inputs/outputs at export boundary', async () => {
    const env = createE2eTestEnvironment({ profile: 'FAST_ACCEPTANCE', langSmithEnabled: true });
    const tracer = new LangSmithRunTracerAdapter(
      {
        langsmithEnabled: true,
        langsmithApiKey: 'ls-test-key',
        langsmithEndpoint: 'https://mock-ls.local',
        langsmithProject: 'kinergy-e2e',
        langsmithInputsEnabled: false,
        langsmithOutputsEnabled: false,
        langsmithMetadataAllowHashedIds: false,
      },
      { fetchImplementation: env.fetchCapture as unknown as typeof fetch },
    );

    try {
      await tracer.runInSpan(
        {
          name: 'rag.execute',
          runType: 'chain',
          metadata: {
            request_id: 'req-obs-1',
            correlation_id: 'corr-obs-1',
            execution_status: 'STARTED',
            clientName: 'SYNTH_CLIENT_NAME_LEAK',
            patientEmail: 'patient@example.invalid',
            phone: '+59170099999',
            secretKey: 'lsv2_secret_should_never_export',
            tenantId: env.tenantId,
          } as Record<string, string>,
          inputs: {
            userMessage: 'RAW_CONVERSATION_LEAK_SOAP_DIAGNOSIS',
            graphState: { appointmentDetails: 'APPT_SECRET_LEAK' },
          },
        },
        async (root) => {
          await tracer.runInSpan(
            {
              name: 'rag.llm.generate',
              runType: 'llm',
              metadata: { model_name: 'qwen3:4b', provider: 'ollama' },
            },
            async (child) => {
              expect(child.traceId).toBe(root.traceId);
              expect(child.runId).not.toBe(root.runId);
              return { answer: 'RAW_OUTPUT_LEAK' };
            },
          );
        },
      );

      await tracer.flush(2000);
      await tracer.shutdown();

      expect(env.outboundTelemetry.length).toBeGreaterThan(0);
      const allBodies = env.outboundTelemetry.map((r) => r.bodyText).join('\n');
      expect(allBodies).not.toContain('SYNTH_CLIENT_NAME_LEAK');
      expect(allBodies).not.toContain('patient@example.invalid');
      expect(allBodies).not.toContain('+59170099999');
      expect(allBodies).not.toContain('lsv2_secret_should_never_export');
      expect(allBodies).not.toContain('RAW_CONVERSATION_LEAK_SOAP_DIAGNOSIS');
      expect(allBodies).not.toContain('APPT_SECRET_LEAK');
      expect(allBodies).not.toContain('RAW_OUTPUT_LEAK');
      expect(allBodies).not.toContain(env.tenantId);
    } finally {
      env.cleanup();
    }
  });

  it('OBS-03, 04, 07 & 11: remains fail-open under network failure, invalid 401 key, and bounded shutdown while keeping Prometheus independent', async () => {
    for (const scenario of [
      { name: 'network-failure', throwNetworkError: true, statusCode: 202 },
      { name: 'invalid-401', throwNetworkError: false, statusCode: 401 },
      { name: 'rate-limit-429', throwNetworkError: false, statusCode: 429 },
    ]) {
      const env = createE2eTestEnvironment({
        profile: 'FAST_ACCEPTANCE',
        langSmithEnabled: true,
        langSmithStatusCode: scenario.statusCode,
        throwNetworkError: scenario.throwNetworkError,
      });
      const metrics = new AiMetricsService();
      const tracer = new LangSmithRunTracerAdapter(
        {
          langsmithEnabled: true,
          langsmithApiKey: 'ls-invalid-key',
          langsmithEndpoint: 'https://mock-ls.local',
          langsmithProject: 'kinergy-e2e',
          langsmithInputsEnabled: false,
          langsmithOutputsEnabled: false,
          langsmithMetadataAllowHashedIds: false,
        },
        { fetchImplementation: env.fetchCapture as unknown as typeof fetch },
      );

      try {
        const root = tracer.startSpan({ name: 'scheduling.execute', runType: 'chain' });
        root.end();
        metrics.recordRequestCompleted({
          operation: 'scheduling.execute',
          provider: 'ollama',
          model: 'qwen3:4b',
          status: 'SUCCESS',
          durationMs: 12,
        });
        expect(metrics.getInternalErrorCount()).toBe(0);

        await expect(tracer.flush(500)).resolves.not.toThrow();
        const startShutdown = Date.now();
        await expect(tracer.shutdown()).resolves.not.toThrow();
        expect(Date.now() - startShutdown).toBeLessThan(5000);
      } finally {
        env.cleanup();
      }
    }
  }, 20000);
});
