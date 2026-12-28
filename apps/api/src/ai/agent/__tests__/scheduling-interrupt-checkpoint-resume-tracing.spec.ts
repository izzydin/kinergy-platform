import { Annotation, END, MemorySaver, START, StateGraph, interrupt } from '@langchain/langgraph';
import type { Checkpoint, CheckpointMetadata } from '@langchain/langgraph-checkpoint';
import { DEFAULT_AI_CONFIG } from '../../config/ai.config';
import {
  AiRunContext,
  AiRunContextStore,
  AiRunHandle,
  AiRunOutcome,
  IAiRunTracerPort,
  StartAiRunOptions,
  generateRunId,
} from '../../observability/ai-run-tracer.port';
import { LangSmithPayloadSanitizer } from '../../observability/langsmith-payload-sanitizer';
import { NoopRunTracerAdapter } from '../../observability/noop-run-tracer.adapter';
import { PrismaService } from '../../../platform/persistence/prisma/prisma.service';
import { LangGraphRuntimeAdapter } from '../adapters/langgraph-runtime.adapter';
import { PrismaLangGraphCheckpointerAdapter } from '../adapters/prisma-langgraph-checkpointer.adapter';
import { InvalidGraphLifecycleTransitionException } from '../errors/langgraph-runtime.exceptions';
import { ILangGraphCheckpointerProvider } from '../ports/langgraph-checkpointer.port';
import { TrustedGraphExecutionContext } from '../ports/langgraph-execution.port';
import { LangGraphExecutionService } from '../services/langgraph-execution.service';
import { LangGraphRegistryService } from '../services/langgraph-registry.service';

interface CapturedSpan {
  readonly name: string;
  readonly runType: StartAiRunOptions['runType'];
  readonly traceId: string;
  readonly runId: string;
  readonly parentRunId?: string;
  readonly metadata: Record<string, unknown>;
  readonly outputs: Record<string, unknown>;
  outcome?: AiRunOutcome;
}

class RecordingRunTracer implements IAiRunTracerPort {
  public readonly spans: CapturedSpan[] = [];
  private readonly throwOnRecord: boolean;

  constructor(options?: { throwOnRecord?: boolean }) {
    this.throwOnRecord = options?.throwOnRecord === true;
  }

  public isEnabled(): boolean {
    return true;
  }

  public getActiveContext(): AiRunContext | null {
    return AiRunContextStore.current();
  }

  public startSpan(options: StartAiRunOptions): AiRunHandle {
    const parent = options.parentContext ?? AiRunContextStore.current();
    const runId = generateRunId();
    const traceId = parent?.traceId ?? runId;
    const captured: CapturedSpan = {
      name: options.name,
      runType: options.runType,
      traceId,
      runId,
      parentRunId: parent?.runId,
      metadata: { ...(options.metadata ?? {}) },
      outputs: {},
    };
    this.spans.push(captured);

    const throwIfConfigured = () => {
      if (this.throwOnRecord) {
        throw new Error('Simulated telemetry exporter failure');
      }
    };

    return {
      runId,
      traceId,
      isRecording: true,
      setMetadata: (meta) => {
        throwIfConfigured();
        Object.assign(captured.metadata, meta);
      },
      addTags: () => undefined,
      setInputs: () => undefined,
      setOutputs: (out) => {
        throwIfConfigured();
        Object.assign(captured.outputs, out);
      },
      setOutcome: (outcome) => {
        throwIfConfigured();
        captured.outcome = outcome;
      },
      recordSafeError: () => undefined,
      end: async () => undefined,
    };
  }

  public async runInSpan<T>(
    options: StartAiRunOptions,
    fn: (run: AiRunHandle) => Promise<T>,
  ): Promise<T> {
    const parent = options.parentContext ?? AiRunContextStore.current();
    const handle = this.startSpan(options);
    const nextCtx: AiRunContext = {
      traceId: handle.traceId,
      runId: handle.runId,
      parentRunId: parent?.runId,
      sampled: true,
    };
    return AiRunContextStore.run(nextCtx, () => fn(handle));
  }

  public async flush(): Promise<void> {
    return undefined;
  }

  public async shutdown(): Promise<void> {
    return undefined;
  }
}

function makeTrustedContext(
  overrides?: Partial<TrustedGraphExecutionContext>,
): TrustedGraphExecutionContext {
  return {
    actorId: 'actor-staff-1',
    roles: ['Receptionist'],
    tenantId: 'tenant-secret-1',
    facilityId: 'facility-1',
    permissions: ['appointments.read', 'appointments.create'],
    conversationId: 'conv-secret-thread-1',
    executionId: 'exec-1',
    correlationId: 'corr-1',
    requestId: 'req-1',
    ...overrides,
  };
}

describe('AI-15.5.6 Interrupt, Checkpoint Persistence, and Resumption Tracing', () => {
  describe('PrismaLangGraphCheckpointerAdapter instrumentation', () => {
    function createMockPrisma() {
      const checkpoints = new Map<string, Record<string, unknown>>();
      const writes = new Map<string, Record<string, unknown>>();
      let failNextOp = false;

      const client = {
        aiLanggraphCheckpoint: {
          count: jest.fn(async () => checkpoints.size),
          findUnique: jest.fn(
            async ({
              where,
            }: {
              where: {
                tenantId_threadId_checkpointNs_checkpointId: {
                  tenantId: string;
                  threadId: string;
                  checkpointNs: string;
                  checkpointId: string;
                };
              };
            }) => {
              if (failNextOp) {
                failNextOp = false;
                throw new Error('ECONNREFUSED postgres checkpoint read');
              }
              const k = where.tenantId_threadId_checkpointNs_checkpointId;
              return (
                checkpoints.get(
                  `${k.tenantId}::${k.threadId}::${k.checkpointNs}::${k.checkpointId}`,
                ) ?? null
              );
            },
          ),
          findFirst: jest.fn(
            async ({
              where,
            }: {
              where: { tenantId: string; threadId: string; checkpointNs: string };
            }) => {
              if (failNextOp) {
                failNextOp = false;
                throw new Error('ECONNREFUSED postgres checkpoint read');
              }
              const matches = Array.from(checkpoints.values()).filter(
                (r) =>
                  r['tenantId'] === where.tenantId &&
                  r['threadId'] === where.threadId &&
                  r['checkpointNs'] === where.checkpointNs,
              );
              return matches.at(-1) ?? null;
            },
          ),
          upsert: jest.fn(
            async ({
              where,
              create,
            }: {
              where: {
                tenantId_threadId_checkpointNs_checkpointId: {
                  tenantId: string;
                  threadId: string;
                  checkpointNs: string;
                  checkpointId: string;
                };
              };
              create: Record<string, unknown>;
            }) => {
              if (failNextOp) {
                failNextOp = false;
                throw new Error('ECONNREFUSED postgres checkpoint write');
              }
              const k = where.tenantId_threadId_checkpointNs_checkpointId;
              checkpoints.set(
                `${k.tenantId}::${k.threadId}::${k.checkpointNs}::${k.checkpointId}`,
                create,
              );
              return create;
            },
          ),
        },
        aiLanggraphCheckpointWrite: {
          findMany: jest.fn(
            async ({
              where,
            }: {
              where: {
                tenantId: string;
                threadId: string;
                checkpointNs: string;
                checkpointId: string;
              };
            }) => {
              return Array.from(writes.values()).filter(
                (w) =>
                  w['tenantId'] === where.tenantId &&
                  w['threadId'] === where.threadId &&
                  w['checkpointNs'] === where.checkpointNs &&
                  w['checkpointId'] === where.checkpointId,
              );
            },
          ),
        },
      };

      const prisma = {
        getClient: () => client,
        runInTransaction: jest.fn(async (fn: (tx: unknown) => Promise<void>) => {
          if (failNextOp) {
            failNextOp = false;
            throw new Error('Transaction failed during putWrites');
          }
          await fn({
            aiLanggraphCheckpointWrite: {
              upsert: async ({
                where,
                create,
              }: {
                where: {
                  tenantId_threadId_checkpointNs_checkpointId_taskId_idx: {
                    tenantId: string;
                    threadId: string;
                    checkpointNs: string;
                    checkpointId: string;
                    taskId: string;
                    idx: number;
                  };
                };
                create: Record<string, unknown>;
              }) => {
                const k = where.tenantId_threadId_checkpointNs_checkpointId_taskId_idx;
                writes.set(
                  `${k.tenantId}::${k.threadId}::${k.checkpointNs}::${k.checkpointId}::${k.taskId}::${k.idx}`,
                  create,
                );
                return create;
              },
            },
          });
        }),
        setFailNextOp: () => {
          failNextOp = true;
        },
      };

      return prisma;
    }

    it('traces get_tuple (NOT_FOUND/FOUND), put (PERSISTED), and put_writes (PERSISTED) without leaking threadId or state', async () => {
      const mockPrisma = createMockPrisma();
      const tracer = new RecordingRunTracer();
      const adapter = new PrismaLangGraphCheckpointerAdapter(
        mockPrisma as unknown as PrismaService,
        tracer,
      );

      const baseConfig = {
        configurable: {
          tenantId: 'tenant-secret-1',
          thread_id: 'thread-secret-999',
          checkpoint_ns: '',
        },
      };

      const emptyTuple = await adapter.getTuple(baseConfig);
      expect(emptyTuple).toBeUndefined();
      expect(tracer.spans[0]!.name).toBe('scheduling.checkpoint.get_tuple');
      expect(tracer.spans[0]!.outcome).toBe('EMPTY');
      expect(tracer.spans[0]!.metadata['checkpoint_outcome']).toBe('NOT_FOUND');

      const checkpoint: Checkpoint = {
        v: 1,
        id: 'cp-secret-1',
        ts: new Date().toISOString(),
        channel_values: { patientName: 'Maria Secret' },
        channel_versions: {},
        versions_seen: {},
      };
      const meta: CheckpointMetadata = { source: 'loop', step: 1, parents: {} };

      const savedConfig = await adapter.put(baseConfig, checkpoint, meta, {});
      expect(savedConfig.configurable?.['checkpoint_id']).toBe('cp-secret-1');
      expect(tracer.spans[1]!.name).toBe('scheduling.checkpoint.put');
      expect(tracer.spans[1]!.outcome).toBe('SUCCESS');
      expect(tracer.spans[1]!.metadata['checkpoint_outcome']).toBe('PERSISTED');

      await adapter.putWrites(
        { configurable: { ...baseConfig.configurable, checkpoint_id: 'cp-secret-1' } },
        [
          ['channelA', { sensitive: 'secret-write-1' }],
          ['channelB', { sensitive: 'secret-write-2' }],
        ],
        'task-1',
      );
      expect(tracer.spans[2]!.name).toBe('scheduling.checkpoint.put_writes');
      expect(tracer.spans[2]!.outcome).toBe('SUCCESS');
      expect(tracer.spans[2]!.metadata['pending_writes_count']).toBe(2);

      const foundTuple = await adapter.getTuple(baseConfig);
      expect(foundTuple).toBeDefined();
      expect(tracer.spans[3]!.name).toBe('scheduling.checkpoint.get_tuple');
      expect(tracer.spans[3]!.outcome).toBe('SUCCESS');
      expect(tracer.spans[3]!.metadata['checkpoint_outcome']).toBe('FOUND');
      expect(tracer.spans[3]!.metadata['pending_writes_count']).toBe(2);

      const serialized = JSON.stringify(tracer.spans);
      expect(serialized).not.toContain('tenant-secret-1');
      expect(serialized).not.toContain('thread-secret-999');
      expect(serialized).not.toContain('cp-secret-1');
      expect(serialized).not.toContain('Maria Secret');
      expect(serialized).not.toContain('secret-write-1');
    });

    it('records FAILED and rethrows when checkpoint persistence fails, and isolates exporter errors', async () => {
      const mockPrisma = createMockPrisma();
      const tracer = new RecordingRunTracer();
      const adapter = new PrismaLangGraphCheckpointerAdapter(
        mockPrisma as unknown as PrismaService,
        tracer,
      );

      mockPrisma.setFailNextOp();
      await expect(
        adapter.put(
          { configurable: { tenantId: 't1', thread_id: 'th1' } },
          {
            v: 1,
            id: 'cp-fail',
            ts: new Date().toISOString(),
            channel_values: {},
            channel_versions: {},
            versions_seen: {},
          },
          { source: 'loop', step: 1, parents: {} },
          {},
        ),
      ).rejects.toThrow('ECONNREFUSED');

      expect(tracer.spans[0]!.outcome).toBe('FAILED');
      expect(tracer.spans[0]!.metadata['checkpoint_outcome']).toBe('FAILED');

      const failingTracer = new RecordingRunTracer({ throwOnRecord: true });
      const resilientAdapter = new PrismaLangGraphCheckpointerAdapter(
        mockPrisma as unknown as PrismaService,
        failingTracer,
      );
      const saved = await resilientAdapter.put(
        { configurable: { tenantId: 't1', thread_id: 'th1' } },
        {
          v: 1,
          id: 'cp-ok',
          ts: new Date().toISOString(),
          channel_values: {},
          channel_versions: {},
          versions_seen: {},
        },
        { source: 'loop', step: 1, parents: {} },
        {},
      );
      expect(saved.configurable?.['checkpoint_id']).toBe('cp-ok');
    });

    it('performs zero tracing overhead when NoopRunTracerAdapter is active', async () => {
      const mockPrisma = createMockPrisma();
      const adapter = new PrismaLangGraphCheckpointerAdapter(
        mockPrisma as unknown as PrismaService,
        new NoopRunTracerAdapter(),
      );
      const res = await adapter.getTuple({ configurable: { tenantId: 't1', thread_id: 'th1' } });
      expect(res).toBeUndefined();
    });
  });

  describe('LangGraphExecutionService interrupt & resume tracing', () => {
    function setupExecutionService(tracer: IAiRunTracerPort) {
      const memorySaver = new MemorySaver();
      const checkpointerProvider: ILangGraphCheckpointerProvider = {
        getCheckpointer: () => memorySaver,
        getBackendType: () => 'memory',
        checkHealth: async () => ({ isHealthy: true, backend: 'memory' }),
      };
      const aiConfig = {
        ...DEFAULT_AI_CONFIG,
        enabled: true,
        langgraphEnabled: true,
        langgraphCanaryTenantIds: ['tenant-secret-1', 'tenant-secret-2'],
        langgraphCanaryUserIds: [],
        langgraphExecutionTimeoutMs: 5000,
      };
      const runtime = new LangGraphRuntimeAdapter(aiConfig, checkpointerProvider);
      const registry = new LangGraphRegistryService(checkpointerProvider);
      const executionService = new LangGraphExecutionService(
        aiConfig,
        runtime,
        registry,
        undefined,
        undefined,
        tracer,
      );

      let sideEffectExecutions = 0;
      const HitlState = Annotation.Root({
        prompt: Annotation<string>(),
        answer: Annotation<string>(),
      });

      const builder = new StateGraph(HitlState)
        .addNode('ask_user', (state) => {
          const reply = interrupt({ question: state.prompt });
          return { answer: String(reply) };
        })
        .addNode('commit_action', () => {
          sideEffectExecutions += 1;
          return {};
        })
        .addEdge(START, 'ask_user')
        .addEdge('ask_user', 'commit_action')
        .addEdge('commit_action', END);

      registry.register({
        graphId: 'hitl.test.graph',
        description: 'Synthetic HITL interrupt/resume test graph',
        buildAndCompile: (checkpointer) =>
          builder.compile({ checkpointer }) as unknown as ReturnType<
            import('../ports/langgraph-definition.port').ILangGraphDefinition['buildAndCompile']
          >,
      });

      return { executionService, getSideEffectExecutions: () => sideEffectExecutions };
    }

    it('traces initial interrupt as SUCCESS/INTERRUPTED and resume as a separate trace without duplicating business side effects', async () => {
      const tracer = new RecordingRunTracer();
      const { executionService, getSideEffectExecutions } = setupExecutionService(tracer);

      const interruptRes = await executionService.execute({
        graphId: 'hitl.test.graph',
        threadId: 'thread-hitl-1',
        input: { prompt: 'Confirmar cita secreta?' },
        trustedContext: makeTrustedContext({ executionId: 'exec-1' }),
      });

      expect(interruptRes.status).toBe('INTERRUPTED');
      expect(getSideEffectExecutions()).toBe(0);
      expect(tracer.spans).toHaveLength(1);
      expect(tracer.spans[0]!.name).toBe('scheduling.graph.invoke');
      expect(tracer.spans[0]!.outcome).toBe('SUCCESS');
      expect(tracer.spans[0]!.outputs).toMatchObject({
        status: 'INTERRUPTED',
        execution_mode: 'EXECUTE',
        interrupt_count: 1,
        interrupt_reason: 'HUMAN_IN_THE_LOOP',
        awaiting_action: 'HUMAN_INPUT',
      });

      const resumeRes = await executionService.execute({
        graphId: 'hitl.test.graph',
        threadId: 'thread-hitl-1',
        resumePayload: 'Sí, confirmar',
        trustedContext: makeTrustedContext({ executionId: 'exec-2' }),
      });

      expect(resumeRes.status).toBe('COMPLETED');
      expect(getSideEffectExecutions()).toBe(1);
      expect(tracer.spans).toHaveLength(2);
      expect(tracer.spans[1]!.name).toBe('scheduling.graph.invoke');
      expect(tracer.spans[1]!.outcome).toBe('SUCCESS');
      expect(tracer.spans[1]!.outputs).toMatchObject({
        status: 'COMPLETED',
        execution_mode: 'RESUME',
      });
      // Separate traces per HTTP invocation (no long-lived open span across requests)
      expect(tracer.spans[1]!.traceId).not.toBe(tracer.spans[0]!.traceId);

      const serialized = JSON.stringify(tracer.spans);
      expect(serialized).not.toContain('thread-hitl-1');
      expect(serialized).not.toContain('Confirmar cita secreta');
      expect(serialized).not.toContain('Sí, confirmar');
    });

    it('rejects invalid resume when thread is not interrupted and records FAILED', async () => {
      const tracer = new RecordingRunTracer();
      const { executionService } = setupExecutionService(tracer);

      await expect(
        executionService.execute({
          graphId: 'hitl.test.graph',
          threadId: 'thread-never-interrupted',
          resumePayload: 'Confirm',
          trustedContext: makeTrustedContext({ executionId: 'exec-bad-resume' }),
        }),
      ).rejects.toThrow(InvalidGraphLifecycleTransitionException);

      expect(tracer.spans).toHaveLength(1);
      expect(tracer.spans[0]!.outputs['status']).toBe('FAILED');
    });

    it('isolates concurrent workflows across threads/tenants', async () => {
      const tracer = new RecordingRunTracer();
      const { executionService } = setupExecutionService(tracer);

      const [resA, resB] = await Promise.all([
        executionService.execute({
          graphId: 'hitl.test.graph',
          threadId: 'thread-a',
          input: { prompt: 'Prompt A' },
          trustedContext: makeTrustedContext({
            tenantId: 'tenant-secret-1',
            executionId: 'exec-a',
          }),
        }),
        executionService.execute({
          graphId: 'hitl.test.graph',
          threadId: 'thread-b',
          input: { prompt: 'Prompt B' },
          trustedContext: makeTrustedContext({
            tenantId: 'tenant-secret-2',
            executionId: 'exec-b',
          }),
        }),
      ]);

      expect(resA.status).toBe('INTERRUPTED');
      expect(resB.status).toBe('INTERRUPTED');
      expect(tracer.spans).toHaveLength(2);
      expect(tracer.spans[0]!.traceId).not.toBe(tracer.spans[1]!.traceId);
    });
  });

  describe('LangSmithPayloadSanitizer AI-15.5.6 privacy enforcement', () => {
    it('allows approved interrupt/checkpoint/resume metadata while blocking raw thread/checkpoint payloads', () => {
      const sanitizer = new LangSmithPayloadSanitizer({ allowHashedIds: false });
      const res = sanitizer.sanitizeMetadata(
        {
          execution_mode: 'RESUME',
          interrupt_count: 1,
          interrupt_reason: 'HUMAN_IN_THE_LOOP',
          awaiting_action: 'AWAITING_CONFIRMATION',
          recovery_status: 'INTERRUPTED_RESUMABLE',
          prior_phase: 'AWAITING_CONFIRMATION',
          pending_writes_count: 2,
          checkpoint_backend: 'postgres',
          checkpoint_outcome: 'RESTORED',
          checkpoint: 'raw-checkpoint-bytes',
          thread_id: 'raw-thread-id',
        } as Record<string, string | number>,
        { tenantId: 'tenant-1', threadId: 'raw-thread-id' },
      );

      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.value).toEqual({
          execution_mode: 'RESUME',
          interrupt_count: 1,
          interrupt_reason: 'HUMAN_IN_THE_LOOP',
          awaiting_action: 'AWAITING_CONFIRMATION',
          recovery_status: 'INTERRUPTED_RESUMABLE',
          prior_phase: 'AWAITING_CONFIRMATION',
          pending_writes_count: 2,
          checkpoint_backend: 'postgres',
          checkpoint_outcome: 'RESTORED',
        });
        expect(res.value['thread_id']).toBeUndefined();
      }
    });
  });
});
