import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import {
  BaseCheckpointSaver,
  ChannelVersions,
  Checkpoint,
  CheckpointListOptions,
  CheckpointMetadata,
  CheckpointTuple,
  PendingWrite,
  WRITES_IDX_MAP,
  getCheckpointId,
} from '@langchain/langgraph-checkpoint';
import { PrismaService } from '../../../platform/persistence/prisma/prisma.service';
import { classifyAiException } from '../../observability/ai-exception-classifier';
import { AI_RUN_TRACER_PORT, type IAiRunTracerPort } from '../../observability/ai-run-tracer.port';
import { SCHEDULING_TRACE_OPERATIONS } from '../../observability/scheduling-trace-topology';
import {
  ILangGraphCheckpointerProvider,
  LangGraphCheckpointerBackend,
} from '../ports/langgraph-checkpointer.port';

type RunnableConfig = Parameters<BaseCheckpointSaver['getTuple']>[0];

interface SerializedEnvelope {
  readonly t: string;
  readonly d: string;
}

/**
 * Durable PostgreSQL-backed LangGraph BaseCheckpointSaver using Kynergy's PrismaService.
 * Enforces tenantId isolation on every checkpoint read, list, write, and delete operation.
 */
@Injectable()
export class PrismaLangGraphCheckpointerAdapter
  extends BaseCheckpointSaver
  implements ILangGraphCheckpointerProvider
{
  private readonly logger = new Logger(PrismaLangGraphCheckpointerAdapter.name);

  constructor(
    private readonly prisma: PrismaService,
    @Optional()
    @Inject(AI_RUN_TRACER_PORT)
    private readonly runTracer?: IAiRunTracerPort,
  ) {
    super();
  }

  public getCheckpointer(): BaseCheckpointSaver {
    return this;
  }

  public getBackendType(): LangGraphCheckpointerBackend {
    return 'postgres';
  }

  public async checkHealth(): Promise<{
    isHealthy: boolean;
    backend: LangGraphCheckpointerBackend;
  }> {
    try {
      await this.prisma.getClient().aiLanggraphCheckpoint.count({ take: 1 });
      return { isHealthy: true, backend: 'postgres' };
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : 'Unknown database error';
      this.logger.warn(`PostgreSQL checkpointer health probe failed: ${msg}`);
      return { isHealthy: false, backend: 'postgres' };
    }
  }

  public async getTuple(config: RunnableConfig): Promise<CheckpointTuple | undefined> {
    if (!this.runTracer || !this.runTracer.isEnabled()) {
      return this.getTupleInternal(config);
    }

    const opName = SCHEDULING_TRACE_OPERATIONS.checkpoint('get_tuple');
    return this.runTracer.runInSpan(
      {
        name: opName,
        runType: 'chain',
        metadata: {
          subsystem: 'scheduling',
          operation: opName,
          checkpoint_backend: 'postgres',
        },
        tags: ['subsystem:scheduling', 'checkpoint:postgres', `op:${opName}`],
      },
      async (run) => {
        const startedAt = performance.now();
        try {
          const tuple = await this.getTupleInternal(config);
          const durationMs = Math.round((performance.now() - startedAt) * 100) / 100;
          try {
            const outcome = tuple ? 'FOUND' : 'NOT_FOUND';
            run.setMetadata({
              checkpoint_backend: 'postgres',
              checkpoint_outcome: outcome,
              ...(tuple ? { pending_writes_count: tuple.pendingWrites?.length ?? 0 } : {}),
            });
            run.setOutputs({
              operation: opName,
              checkpoint_backend: 'postgres',
              checkpoint_outcome: outcome,
              ...(tuple ? { pending_writes_count: tuple.pendingWrites?.length ?? 0 } : {}),
              duration_ms: durationMs,
            });
            run.setOutcome(tuple ? 'SUCCESS' : 'EMPTY');
          } catch {
            // Telemetry failures must never fail checkpoint retrieval.
          }
          return tuple;
        } catch (err: unknown) {
          const durationMs = Math.round((performance.now() - startedAt) * 100) / 100;
          try {
            const classified = classifyAiException(err);
            run.setMetadata({
              checkpoint_backend: 'postgres',
              checkpoint_outcome: 'FAILED',
              error_category: classified.errorCategory,
              error_code: classified.errorCode,
            });
            run.setOutputs({
              operation: opName,
              checkpoint_backend: 'postgres',
              checkpoint_outcome: 'FAILED',
              error_category: classified.errorCategory,
              error_code: classified.errorCode,
              duration_ms: durationMs,
            });
            run.setOutcome('FAILED');
          } catch {
            // Ignore telemetry errors.
          }
          throw err;
        }
      },
    );
  }

  private async getTupleInternal(config: RunnableConfig): Promise<CheckpointTuple | undefined> {
    const tenantId = this.requireTenantId(config);
    const threadId = this.requireThreadId(config);
    const checkpointNs = this.getCheckpointNs(config);
    const checkpointId = getCheckpointId(config);

    const db = this.prisma.getClient();
    const row = checkpointId
      ? await db.aiLanggraphCheckpoint.findUnique({
          where: {
            tenantId_threadId_checkpointNs_checkpointId: {
              tenantId,
              threadId,
              checkpointNs,
              checkpointId,
            },
          },
        })
      : await db.aiLanggraphCheckpoint.findFirst({
          where: { tenantId, threadId, checkpointNs },
          orderBy: { checkpointId: 'desc' },
        });

    if (!row) {
      return undefined;
    }

    const writes = await db.aiLanggraphCheckpointWrite.findMany({
      where: {
        tenantId: row.tenantId,
        threadId: row.threadId,
        checkpointNs: row.checkpointNs,
        checkpointId: row.checkpointId,
      },
      orderBy: [{ taskPath: 'asc' }, { taskId: 'asc' }, { idx: 'asc' }],
    });

    return this.toCheckpointTuple({ ...row, writes });
  }

  public async *list(
    config: RunnableConfig,
    options?: CheckpointListOptions,
  ): AsyncGenerator<CheckpointTuple> {
    const tenantId = this.requireTenantId(config);
    const threadId = this.getOptionalThreadId(config);
    const checkpointNs =
      typeof config.configurable?.['checkpoint_ns'] === 'string'
        ? config.configurable['checkpoint_ns']
        : undefined;
    const beforeId = options?.before ? getCheckpointId(options.before) : undefined;

    const db = this.prisma.getClient();
    const rows = await db.aiLanggraphCheckpoint.findMany({
      where: {
        tenantId,
        ...(threadId ? { threadId } : {}),
        ...(checkpointNs !== undefined ? { checkpointNs } : {}),
        ...(beforeId ? { checkpointId: { lt: beforeId } } : {}),
      },
      orderBy: [{ checkpointId: 'desc' }],
      ...(options?.limit !== undefined && !options.filter ? { take: options.limit } : {}),
    });

    let yielded = 0;
    for (const row of rows) {
      const writes = await db.aiLanggraphCheckpointWrite.findMany({
        where: {
          tenantId: row.tenantId,
          threadId: row.threadId,
          checkpointNs: row.checkpointNs,
          checkpointId: row.checkpointId,
        },
        orderBy: [{ taskPath: 'asc' }, { taskId: 'asc' }, { idx: 'asc' }],
      });
      const tuple = await this.toCheckpointTuple({ ...row, writes });
      if (options?.filter && !this.matchesMetadataFilter(tuple.metadata, options.filter)) {
        continue;
      }
      yield tuple;
      yielded += 1;
      if (options?.limit !== undefined && yielded >= options.limit) {
        break;
      }
    }
  }

  public async put(
    config: RunnableConfig,
    checkpoint: Checkpoint,
    metadata: CheckpointMetadata,
    newVersions: ChannelVersions,
  ): Promise<RunnableConfig> {
    if (!this.runTracer || !this.runTracer.isEnabled()) {
      return this.putInternal(config, checkpoint, metadata, newVersions);
    }

    const opName = SCHEDULING_TRACE_OPERATIONS.checkpoint('put');
    return this.runTracer.runInSpan(
      {
        name: opName,
        runType: 'chain',
        metadata: {
          subsystem: 'scheduling',
          operation: opName,
          checkpoint_backend: 'postgres',
        },
        tags: ['subsystem:scheduling', 'checkpoint:postgres', `op:${opName}`],
      },
      async (run) => {
        const startedAt = performance.now();
        try {
          const nextConfig = await this.putInternal(config, checkpoint, metadata, newVersions);
          const durationMs = Math.round((performance.now() - startedAt) * 100) / 100;
          try {
            run.setMetadata({
              checkpoint_backend: 'postgres',
              checkpoint_outcome: 'PERSISTED',
            });
            run.setOutputs({
              operation: opName,
              checkpoint_backend: 'postgres',
              checkpoint_outcome: 'PERSISTED',
              duration_ms: durationMs,
            });
            run.setOutcome('SUCCESS');
          } catch {
            // Telemetry failures must never fail checkpoint persistence.
          }
          return nextConfig;
        } catch (err: unknown) {
          const durationMs = Math.round((performance.now() - startedAt) * 100) / 100;
          try {
            const classified = classifyAiException(err);
            run.setMetadata({
              checkpoint_backend: 'postgres',
              checkpoint_outcome: 'FAILED',
              error_category: classified.errorCategory,
              error_code: classified.errorCode,
            });
            run.setOutputs({
              operation: opName,
              checkpoint_backend: 'postgres',
              checkpoint_outcome: 'FAILED',
              error_category: classified.errorCategory,
              error_code: classified.errorCode,
              duration_ms: durationMs,
            });
            run.setOutcome('FAILED');
          } catch {
            // Ignore telemetry errors.
          }
          throw err;
        }
      },
    );
  }

  private async putInternal(
    config: RunnableConfig,
    checkpoint: Checkpoint,
    metadata: CheckpointMetadata,
    _newVersions: ChannelVersions,
  ): Promise<RunnableConfig> {
    const tenantId = this.requireTenantId(config);
    const threadId = this.requireThreadId(config);
    const checkpointNs = this.getCheckpointNs(config);
    const parentCheckpointId = getCheckpointId(config) ?? null;

    const [cpType, cpBytes] = await this.serde.dumpsTyped(checkpoint);
    const [metaType, metaBytes] = await this.serde.dumpsTyped(metadata);
    const metaEnvelope: SerializedEnvelope = {
      t: metaType,
      d: Buffer.from(metaBytes).toString('base64'),
    };

    await this.prisma.getClient().aiLanggraphCheckpoint.upsert({
      where: {
        tenantId_threadId_checkpointNs_checkpointId: {
          tenantId,
          threadId,
          checkpointNs,
          checkpointId: checkpoint.id,
        },
      },
      create: {
        tenantId,
        threadId,
        checkpointNs,
        checkpointId: checkpoint.id,
        parentCheckpointId,
        type: cpType,
        checkpoint: Buffer.from(cpBytes),
        metadata: Buffer.from(JSON.stringify(metaEnvelope), 'utf8'),
      },
      update: {
        parentCheckpointId,
        type: cpType,
        checkpoint: Buffer.from(cpBytes),
        metadata: Buffer.from(JSON.stringify(metaEnvelope), 'utf8'),
      },
    });

    return {
      configurable: {
        tenantId,
        thread_id: threadId,
        checkpoint_ns: checkpointNs,
        checkpoint_id: checkpoint.id,
      },
    };
  }

  public async putWrites(
    config: RunnableConfig,
    writes: PendingWrite[],
    taskId: string,
    taskPath = '',
  ): Promise<void> {
    if (!this.runTracer || !this.runTracer.isEnabled()) {
      return this.putWritesInternal(config, writes, taskId, taskPath);
    }

    const opName = SCHEDULING_TRACE_OPERATIONS.checkpoint('put_writes');
    return this.runTracer.runInSpan(
      {
        name: opName,
        runType: 'chain',
        metadata: {
          subsystem: 'scheduling',
          operation: opName,
          checkpoint_backend: 'postgres',
          pending_writes_count: writes.length,
        },
        tags: ['subsystem:scheduling', 'checkpoint:postgres', `op:${opName}`],
      },
      async (run) => {
        const startedAt = performance.now();
        try {
          await this.putWritesInternal(config, writes, taskId, taskPath);
          const durationMs = Math.round((performance.now() - startedAt) * 100) / 100;
          try {
            run.setMetadata({
              checkpoint_backend: 'postgres',
              checkpoint_outcome: 'PERSISTED',
              pending_writes_count: writes.length,
            });
            run.setOutputs({
              operation: opName,
              checkpoint_backend: 'postgres',
              checkpoint_outcome: 'PERSISTED',
              pending_writes_count: writes.length,
              duration_ms: durationMs,
            });
            run.setOutcome('SUCCESS');
          } catch {
            // Telemetry failures must never fail pending-write persistence.
          }
        } catch (err: unknown) {
          const durationMs = Math.round((performance.now() - startedAt) * 100) / 100;
          try {
            const classified = classifyAiException(err);
            run.setMetadata({
              checkpoint_backend: 'postgres',
              checkpoint_outcome: 'FAILED',
              pending_writes_count: writes.length,
              error_category: classified.errorCategory,
              error_code: classified.errorCode,
            });
            run.setOutputs({
              operation: opName,
              checkpoint_backend: 'postgres',
              checkpoint_outcome: 'FAILED',
              pending_writes_count: writes.length,
              error_category: classified.errorCategory,
              error_code: classified.errorCode,
              duration_ms: durationMs,
            });
            run.setOutcome('FAILED');
          } catch {
            // Ignore telemetry errors.
          }
          throw err;
        }
      },
    );
  }

  private async putWritesInternal(
    config: RunnableConfig,
    writes: PendingWrite[],
    taskId: string,
    taskPath = '',
  ): Promise<void> {
    const tenantId = this.requireTenantId(config);
    const threadId = this.requireThreadId(config);
    const checkpointNs = this.getCheckpointNs(config);
    const checkpointId = getCheckpointId(config);

    if (!checkpointId) {
      throw new Error('LangGraph putWrites requires checkpoint_id in configurable.');
    }

    const serializedWrites = await Promise.all(
      writes.map(async ([channel, value], index) => {
        const [valType, valBytes] = await this.serde.dumpsTyped(value);
        const idx = WRITES_IDX_MAP[channel] ?? index;
        return {
          channel,
          idx,
          type: valType,
          value: Buffer.from(valBytes),
        };
      }),
    );

    await this.prisma.runInTransaction(async (tx) => {
      for (const item of serializedWrites) {
        await tx.aiLanggraphCheckpointWrite.upsert({
          where: {
            tenantId_threadId_checkpointNs_checkpointId_taskId_idx: {
              tenantId,
              threadId,
              checkpointNs,
              checkpointId,
              taskId,
              idx: item.idx,
            },
          },
          create: {
            tenantId,
            threadId,
            checkpointNs,
            checkpointId,
            taskId,
            idx: item.idx,
            channel: item.channel,
            type: item.type,
            value: item.value,
            taskPath,
          },
          update: {
            channel: item.channel,
            type: item.type,
            value: item.value,
            taskPath,
          },
        });
      }
    });
  }

  public async deleteThreadForTenant(tenantId: string, threadId: string): Promise<void> {
    const normalizedTenant = tenantId.trim();
    const normalizedThread = threadId.trim();
    if (!normalizedTenant || !normalizedThread) {
      throw new Error('deleteThreadForTenant requires non-empty tenantId and threadId.');
    }
    await this.prisma.runInTransaction(async (tx) => {
      await tx.aiLanggraphCheckpointWrite.deleteMany({
        where: {
          tenantId: normalizedTenant,
          threadId: normalizedThread,
        },
      });
      await tx.aiLanggraphCheckpoint.deleteMany({
        where: {
          tenantId: normalizedTenant,
          threadId: normalizedThread,
        },
      });
    });
  }

  public async deleteThread(_threadId: string): Promise<void> {
    throw new Error(
      'Unscoped deleteThread is forbidden for multi-tenant safety; call deleteThreadForTenant(tenantId, threadId).',
    );
  }

  private async toCheckpointTuple(row: {
    tenantId: string;
    threadId: string;
    checkpointNs: string;
    checkpointId: string;
    parentCheckpointId: string | null;
    type: string;
    checkpoint: Uint8Array;
    metadata: Uint8Array;
    writes: Array<{
      taskId: string;
      channel: string;
      type: string;
      value: Uint8Array;
    }>;
  }): Promise<CheckpointTuple> {
    const checkpoint = (await this.serde.loadsTyped(
      row.type,
      new Uint8Array(row.checkpoint),
    )) as Checkpoint;

    const metaRaw = Buffer.from(row.metadata).toString('utf8');
    const metaEnvelope = JSON.parse(metaRaw) as SerializedEnvelope;
    const metadata = (await this.serde.loadsTyped(
      metaEnvelope.t,
      new Uint8Array(Buffer.from(metaEnvelope.d, 'base64')),
    )) as CheckpointMetadata;

    const pendingWrites = await Promise.all(
      row.writes.map(async (w) => {
        const val = await this.serde.loadsTyped(w.type, new Uint8Array(w.value));
        return [w.taskId, w.channel, val] as [string, string, unknown];
      }),
    );

    return {
      config: {
        configurable: {
          tenantId: row.tenantId,
          thread_id: row.threadId,
          checkpoint_ns: row.checkpointNs,
          checkpoint_id: row.checkpointId,
        },
      },
      checkpoint,
      metadata,
      parentConfig: row.parentCheckpointId
        ? {
            configurable: {
              tenantId: row.tenantId,
              thread_id: row.threadId,
              checkpoint_ns: row.checkpointNs,
              checkpoint_id: row.parentCheckpointId,
            },
          }
        : undefined,
      pendingWrites,
    };
  }

  private matchesMetadataFilter(
    metadata: CheckpointMetadata | undefined,
    filter: Record<string, unknown>,
  ): boolean {
    if (!metadata) {
      return false;
    }
    const metaRecord = metadata as Record<string, unknown>;
    return Object.entries(filter).every(([key, value]) => metaRecord[key] === value);
  }

  private requireTenantId(config: RunnableConfig): string {
    const raw = config.configurable?.['tenantId'];
    if (typeof raw !== 'string' || raw.trim().length === 0) {
      throw new Error(
        'LangGraph checkpoint operation requires a non-empty tenantId in configurable.',
      );
    }
    return raw.trim();
  }

  private requireThreadId(config: RunnableConfig): string {
    const raw = config.configurable?.['thread_id'];
    if (typeof raw !== 'string' || raw.trim().length === 0) {
      throw new Error(
        'LangGraph checkpoint operation requires a non-empty thread_id in configurable.',
      );
    }
    return raw.trim();
  }

  private getOptionalThreadId(config: RunnableConfig): string | undefined {
    const raw = config.configurable?.['thread_id'];
    if (typeof raw !== 'string') {
      return undefined;
    }
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }

  private getCheckpointNs(config: RunnableConfig): string {
    const raw = config.configurable?.['checkpoint_ns'];
    return typeof raw === 'string' ? raw : '';
  }
}
