import { TurnStatus } from '@kinergy-platform/core';
import { Request, Response } from 'express';
import {
  CorrelationContext,
  CorrelationContextMiddleware,
  normalizeExternalCorrelationId,
} from '../../../platform/audit/correlation-context';
import { AiTurnDispatcherService } from '../../services/generation/ai-turn-dispatcher.service';
import { StructuredAiLoggerService } from '../structured-ai-logger.service';

describe('AI-11.1.03: Correlation Context Propagation & Isolation', () => {
  it('generates UUID correlationId/requestId on new requests without headers and echoes response headers', () => {
    const middleware = new CorrelationContextMiddleware();
    const headersSet: Record<string, string> = {};
    const req = { headers: {}, ip: '127.0.0.1' } as unknown as Request;
    const res = {
      setHeader: (k: string, v: string) => {
        headersSet[k] = v;
      },
    } as unknown as Response;

    let observedId: string | undefined;
    middleware.use(req, res, () => {
      observedId = CorrelationContext.current()?.correlationId;
    });

    expect(observedId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
    expect(headersSet['x-correlation-id']).toBe(observedId);
    expect(headersSet['x-request-id']).toBe(observedId);
  });

  it('preserves valid external correlation IDs and rejects untrusted/malformed headers', () => {
    expect(normalizeExternalCorrelationId('req-valid_123:abc.1')).toBe('req-valid_123:abc.1');
    expect(normalizeExternalCorrelationId('bad\nheader\ninjection')).toBeNull();
    expect(normalizeExternalCorrelationId('has spaces <script>')).toBeNull();
    expect(normalizeExternalCorrelationId('a'.repeat(129))).toBeNull();

    const middleware = new CorrelationContextMiddleware();
    const headersSet: Record<string, string> = {};
    const req = {
      headers: { 'x-correlation-id': 'evil\r\n{"injected":true}' },
      ip: '127.0.0.1',
    } as unknown as Request;
    const res = {
      setHeader: (k: string, v: string) => {
        headersSet[k] = v;
      },
    } as unknown as Response;

    let observedId: string | undefined;
    middleware.use(req, res, () => {
      observedId = CorrelationContext.current()?.correlationId;
    });

    expect(observedId).toBeDefined();
    expect(observedId).not.toContain('evil');
    expect(headersSet['x-correlation-id']).toBe(observedId);
  });

  it('handles missing correlation context safely without inventing misleading relationships', () => {
    expect(CorrelationContext.current()).toBeNull();
    const logger = new StructuredAiLoggerService();
    const event = logger.info({
      event: 'ai.health.checked',
      component: 'AiHealthService',
      operation: 'health.check',
    });

    expect(event).not.toBeNull();
    expect('correlationId' in (event ?? {})).toBe(false);
  });

  it('isolates concurrent requests with distinct correlation IDs without leakage', async () => {
    const middleware = new CorrelationContextMiddleware();

    const runRequest = (corrId: string, delayMs: number): Promise<string | undefined> =>
      new Promise((resolve) => {
        const req = {
          headers: { 'x-correlation-id': corrId },
          ip: '127.0.0.1',
        } as unknown as Request;
        const res = { setHeader: () => undefined } as unknown as Response;
        middleware.use(req, res, () => {
          setTimeout(() => {
            resolve(CorrelationContext.current()?.correlationId);
          }, delayMs);
        });
      });

    const [idA, idB, idC] = await Promise.all([
      runRequest('corr-concurrent-A', 25),
      runRequest('corr-concurrent-B', 5),
      runRequest('corr-concurrent-C', 15),
    ]);

    expect(idA).toBe('corr-concurrent-A');
    expect(idB).toBe('corr-concurrent-B');
    expect(idC).toBe('corr-concurrent-C');
    expect(CorrelationContext.current()).toBeNull();
  });

  it('propagates correlationId across detached background turn dispatch and cancellation', async () => {
    let observedInWorker: string | undefined;
    let observedChannel: string | undefined;
    let observedSignalAborted = false;

    const fakeTurnRepo = {
      findById: jest.fn().mockResolvedValue({ id: 'turn-1', status: TurnStatus.PENDING }),
    };
    const fakeExecuteTurn = {
      execute: jest
        .fn()
        .mockImplementation(async (cmd: { signal: AbortSignal; correlationId?: string }) => {
          observedInWorker = CorrelationContext.current()?.correlationId;
          observedChannel = CorrelationContext.current()?.sourceChannel;
          await new Promise<void>((resolve) => {
            cmd.signal.addEventListener('abort', () => {
              observedSignalAborted = cmd.signal.aborted;
              resolve();
            });
          });
        }),
    };

    const dispatcher = new AiTurnDispatcherService(fakeTurnRepo as never, fakeExecuteTurn as never);

    await CorrelationContext.run(
      {
        correlationId: 'corr-bg-turn-99',
        requestId: 'req-bg-99',
        ipAddress: null,
        userAgent: null,
        sourceChannel: 'API',
      },
      async () => {
        const res = await dispatcher.dispatchTurn({
          tenantId: 'tenant-1',
          userId: 'user-1',
          conversationId: 'conv-1',
          turnId: 'turn-1',
          attemptId: 'att-1',
          attemptNumber: 1,
          actorContext: { roles: ['Owner'], permissions: [] },
        });
        expect(res.dispatched).toBe(true);
      },
    );

    // Wait for setImmediate to start worker execution
    await new Promise((r) => setTimeout(r, 20));
    expect(observedInWorker).toBe('corr-bg-turn-99');
    expect(observedChannel).toBe('WORKER');

    await dispatcher.cancelTurn('tenant-1', 'conv-1', 'turn-1', 'User cancelled');
    await new Promise((r) => setTimeout(r, 20));
    expect(observedSignalAborted).toBe(true);
  });

  it('propagates correlationId across nested retry callbacks', async () => {
    const seenIds: Array<string | undefined> = [];

    await CorrelationContext.run(
      {
        correlationId: 'corr-retry-42',
        requestId: 'corr-retry-42',
        ipAddress: null,
        userAgent: null,
        sourceChannel: 'WORKER',
      },
      async () => {
        for (let attempt = 1; attempt <= 2; attempt++) {
          await Promise.resolve().then(() => {
            seenIds.push(CorrelationContext.current()?.correlationId);
          });
        }
      },
    );

    expect(seenIds).toEqual(['corr-retry-42', 'corr-retry-42']);
    expect(CorrelationContext.current()).toBeNull();
  });
});
