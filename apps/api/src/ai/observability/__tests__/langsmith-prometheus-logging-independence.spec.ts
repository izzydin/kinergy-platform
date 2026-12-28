import { Logger } from '@nestjs/common';
import { z } from 'zod';
import { CorrelationContext } from '../../../platform/audit/correlation-context';
import { TrustedGraphExecutionContext } from '../../agent/ports/langgraph-execution.port';
import { TrustedExecutionContextService } from '../../agent/security/trusted-execution-context.service';
import { SchedulingToolBoundaryService } from '../../agent/services/scheduling-tool-boundary.service';
import { AiMetricsService } from '../ai-metrics.service';
import { AiTracingService } from '../ai-tracing.service';
import { LangSmithRunTracerAdapter } from '../langsmith-run-tracer.adapter';

function makeTrustedCtx(execId: string): TrustedGraphExecutionContext {
  return {
    actorId: 'staff-prom-1',
    roles: ['Receptionist'],
    tenantId: 'tenant-prom-secret',
    facilityId: 'facility-1',
    permissions: ['appointments.read'],
    conversationId: 'conv-prom-secret',
    executionId: execId,
    correlationId: `corr-${execId}`,
    requestId: `req-${execId}`,
  };
}

describe('AI-15.7.6 Prometheus, Structured Logging, and Error Reporting Independence', () => {
  it('keeps Prometheus metrics and AI-11 tracing independent across disabled, 0% sampled, and failing LangSmith modes', async () => {
    const failingFetch: typeof fetch = async () => {
      throw new Error('ECONNREFUSED');
    };

    const metrics = new AiMetricsService();
    const ai11 = new AiTracingService();
    const trustedCtxService = new TrustedExecutionContextService({
      isEnabled: () => true,
      listRegisteredGraphIds: () => [],
      execute: jest.fn(),
      getState: jest.fn(),
    });

    const modes = [
      new LangSmithRunTracerAdapter({ langsmithEnabled: false }),
      new LangSmithRunTracerAdapter(
        {
          langsmithEnabled: true,
          langsmithApiKey: 'ls-key',
          langsmithEndpoint: 'https://mock-ls.local',
          langsmithSampleRate: 0,
        },
        { fetchImplementation: failingFetch },
      ),
      new LangSmithRunTracerAdapter(
        {
          langsmithEnabled: true,
          langsmithApiKey: 'ls-key',
          langsmithEndpoint: 'https://mock-ls.local',
          langsmithSampleRate: 1.0,
          langsmithTimeoutMs: 100,
          langsmithFlushTimeoutMs: 200,
          langsmithMaxRetries: 0,
        },
        { fetchImplementation: failingFetch },
      ),
    ];

    for (let i = 0; i < modes.length; i += 1) {
      const boundary = new SchedulingToolBoundaryService(
        trustedCtxService,
        ai11,
        metrics,
        modes[i],
      );
      boundary.registerTool({
        definition: {
          name: 'find_appointments',
          description: 'Find appointments',
          accessMode: 'READ_ONLY',
          requiredPermissions: ['appointments.read'],
          requiresConfirmation: false,
          inputSchema: z.object({}),
          outputSchema: z.object({ appointments: z.array(z.unknown()) }),
        },
        execute: async () => ({ appointments: [] }),
      });

      const res = await boundary.invoke({
        toolName: 'find_appointments',
        rawArguments: {},
        trustedContext: makeTrustedCtx(`exec-${i}`),
      });
      expect(res.ok).toBe(true);
      await modes[i]!.shutdown();
    }

    const promText = metrics.renderPrometheusMetrics();
    expect(promText).toContain('scheduling.tool.find_appointments');
    // No high-cardinality tenant/thread/correlation IDs in Prometheus labels
    expect(promText).not.toContain('tenant-prom-secret');
    expect(promText).not.toContain('conv-prom-secret');
    expect(promText).not.toContain('corr-exec-0');
  });

  it('prevents log storms during sustained LangSmith failures and never logs secrets', async () => {
    const warnSpy = jest.spyOn(Logger.prototype, 'warn');
    const failingFetch: typeof fetch = async () => {
      throw new Error('ECONNREFUSED secret_bearer_token_do_not_log');
    };

    const tracer = new LangSmithRunTracerAdapter(
      {
        langsmithEnabled: true,
        langsmithApiKey: 'ls-log-storm-secret-key',
        langsmithEndpoint: 'https://mock-ls.local',
        langsmithMaxRetries: 0,
        langsmithTimeoutMs: 100,
        langsmithFlushTimeoutMs: 300,
      },
      { fetchImplementation: failingFetch },
    );

    try {
      for (let i = 0; i < 30; i += 1) {
        await tracer.runInSpan(
          { name: 'rag.execute', runType: 'chain', metadata: { subsystem: 'rag' } },
          async () => undefined,
        );
      }
      await tracer.flush(300);
      await tracer.shutdown();

      // Bounded warning logging prevents recursive/storm log amplification
      const lsWarnings = warnSpy.mock.calls.filter(
        (c) => typeof c[0] === 'string' && c[0].includes('LangSmith'),
      );
      expect(lsWarnings.length).toBeLessThanOrEqual(1);
      const joinedLogs = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
      expect(joinedLogs).not.toContain('ls-log-storm-secret-key');
      expect(joinedLogs).not.toContain('secret_bearer_token_do_not_log');
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('preserves original business exceptions and CorrelationContext when LangSmith fails', async () => {
    const failingFetch: typeof fetch = async () => {
      throw new Error('ECONNREFUSED');
    };
    const tracer = new LangSmithRunTracerAdapter(
      {
        langsmithEnabled: true,
        langsmithApiKey: 'ls-err-key',
        langsmithEndpoint: 'https://mock-ls.local',
        langsmithMaxRetries: 0,
        langsmithFlushTimeoutMs: 200,
      },
      { fetchImplementation: failingFetch },
    );

    await CorrelationContext.run(
      {
        correlationId: 'corr-business-preserve-1',
        requestId: 'req-business-preserve-1',
        ipAddress: null,
        userAgent: null,
        sourceChannel: 'API',
      },
      async () => {
        await expect(
          tracer.runInSpan({ name: 'rag.execute', runType: 'chain' }, async () => {
            throw new Error('BUSINESS_VALIDATION_ERROR');
          }),
        ).rejects.toThrow('BUSINESS_VALIDATION_ERROR');

        expect(CorrelationContext.current()?.correlationId).toBe('corr-business-preserve-1');
      },
    );

    await tracer.shutdown();
  });
});
