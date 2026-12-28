import { CorrelationContext } from '../../../platform/audit/correlation-context';
import { OllamaChatToolLLMAdapter } from '../../adapters/llm/ollama-chat-tool-llm.adapter';
import { AiMetricsService } from '../ai-metrics.service';
import { AI_METRIC_NAMES } from '../ai-metrics.types';
import { AiTracingService } from '../ai-tracing.service';
import { AiSpanRecord } from '../ai-tracing.types';
import { LangSmithRunTracerAdapter } from '../langsmith-run-tracer.adapter';
import { NoopRunTracerAdapter } from '../noop-run-tracer.adapter';
import { createStructuredAiLogEvent } from '../structured-ai-logger.service';
import { TraceContext } from '../trace-context';

describe('AI-15.3.6 AI-11 & LangSmith Coexistence + OllamaChatToolLLMAdapter Instrumentation', () => {
  it('propagates shared correlationId across AI-11 tracing, metrics, logs, and LangSmith without conflicts', async () => {
    const ai11Spans: AiSpanRecord[] = [];
    const ai11Tracing = new AiTracingService(
      { exportSpan: (s) => void ai11Spans.push(s) },
      { enabled: true, sampleRate: 1 },
    );
    const metrics = new AiMetricsService(undefined, { enabled: true });

    const lsRequests: string[] = [];
    const lsTracer = new LangSmithRunTracerAdapter(
      {
        langsmithEnabled: true,
        langsmithApiKey: 'mock-key',
        langsmithEndpoint: 'https://mock-ls.local',
      },
      {
        fetchImplementation: async (_input, init) => {
          if (init?.body) {
            lsRequests.push(
              typeof init.body === 'string' ? init.body : await new Response(init.body).text(),
            );
          }
          return new Response('{}', { status: 202 });
        },
      },
    );

    const noopTracer = new NoopRunTracerAdapter();

    await CorrelationContext.run(
      {
        correlationId: 'corr-coexist-1',
        requestId: 'req-coexist-1',
        ipAddress: null,
        userAgent: null,
        sourceChannel: 'API',
      },
      async () => {
        await TraceContext.run(
          {
            traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
            spanId: '00f067aa0ba902b7',
            sampled: true,
          },
          async () => {
            await ai11Tracing.startSpan({ name: 'ai.request', kind: 'INTERNAL' }, async () => {
              await lsTracer.runInSpan({ name: 'rag.query', runType: 'chain' }, async (run) => {
                await noopTracer.runInSpan(
                  { name: 'noop.child', runType: 'chain' },
                  async () => undefined,
                );
                metrics.recordRequestCompleted({
                  operation: 'rag.query',
                  provider: 'mock',
                  model: 'qwen3:4b',
                  status: 'SUCCESS',
                  durationMs: 12,
                });
                const logEvent = createStructuredAiLogEvent({
                  level: 'INFO',
                  event: 'ai.request.completed',
                  component: 'CoexistenceTest',
                  operation: 'rag.query',
                  status: 'SUCCESS',
                });
                expect(logEvent.correlationId).toBe('corr-coexist-1');
                expect(logEvent.traceId).toBe('4bf92f3577b34da6a3ce929d0e0e4736');
                run.setOutcome('SUCCESS');
              });
            });
          },
        );
      },
    );

    await lsTracer.flush(1000);
    await lsTracer.shutdown();

    expect(ai11Spans.length).toBe(1);
    expect(ai11Spans[0]?.name).toBe('ai.request');
    const metricSnap = metrics.getRegistry().getMetricSnapshot(AI_METRIC_NAMES.REQUESTS_TOTAL);
    expect(metricSnap?.scalarSeries[0]?.value).toBe(1);
    expect(lsRequests.join('\n')).toContain('corr-coexist-1');
  });

  it('records AI-11 span and metrics in OllamaChatToolLLMAdapter without altering inference result', async () => {
    const spans: AiSpanRecord[] = [];
    const tracing = new AiTracingService(
      { exportSpan: (s) => void spans.push(s) },
      { enabled: true, sampleRate: 1 },
    );
    const metrics = new AiMetricsService(undefined, { enabled: true });

    const originalFetch = global.fetch;
    global.fetch = (async () =>
      new Response(
        JSON.stringify({
          model: 'qwen3:4b',
          message: { role: 'assistant', content: '{"intent":"BOOK"}' },
          done: true,
          done_reason: 'stop',
          prompt_eval_count: 15,
          eval_count: 8,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )) as typeof fetch;

    try {
      const adapter = new OllamaChatToolLLMAdapter({}, metrics, tracing);
      const res = await adapter.generateChatWithTools([{ role: 'user', content: 'agendar cita' }]);
      expect(res.content).toBe('{"intent":"BOOK"}');
      expect(res.metadata.promptTokens).toBe(15);
      expect(res.metadata.completionTokens).toBe(8);
    } finally {
      global.fetch = originalFetch;
    }

    expect(spans.length).toBe(1);
    expect(spans[0]?.name).toBe('ai.llm.chat_with_tools');
    const genSnap = metrics.getRegistry().getMetricSnapshot(AI_METRIC_NAMES.GENERATION_DURATION_MS);
    expect(genSnap?.histogramSeries.length).toBeGreaterThanOrEqual(1);
  });
});
