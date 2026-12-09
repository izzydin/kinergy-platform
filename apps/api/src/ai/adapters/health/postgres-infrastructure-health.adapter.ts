import { Injectable, Optional } from '@nestjs/common';
import { PrismaService } from '../../../platform/persistence/prisma/prisma.service';
import {
  DatabaseFailureCategory,
  DatabaseInfrastructureSnapshot,
  IDatabaseInfrastructureHealthPort,
  PgvectorHealthSnapshot,
  PostgresHealthSnapshot,
} from '../../observability/resource-health.types';

const DEFAULT_DB_HEALTH_TIMEOUT_MS = 1_500;
const DEFAULT_CACHE_TTL_MS = 15_000;
const EXPECTED_VECTOR_DIMENSIONS = 1024;

export interface PostgresInfrastructureHealthOptions {
  readonly timeoutMs?: number;
  readonly cacheTtlMs?: number;
  readonly expectedDimensions?: number;
}

@Injectable()
export class PostgresInfrastructureHealthAdapter implements IDatabaseInfrastructureHealthPort {
  private readonly timeoutMs: number;
  private readonly cacheTtlMs: number;
  private readonly expectedDimensions: number;
  private cachedSnapshot: { snapshot: DatabaseInfrastructureSnapshot; expiresAtMs: number } | null =
    null;
  private inFlight: Promise<DatabaseInfrastructureSnapshot> | null = null;

  constructor(
    @Optional() private readonly prisma?: PrismaService,
    @Optional() options?: PostgresInfrastructureHealthOptions,
  ) {
    this.timeoutMs = Math.min(options?.timeoutMs ?? DEFAULT_DB_HEALTH_TIMEOUT_MS, 2_000);
    this.cacheTtlMs = options?.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.expectedDimensions = options?.expectedDimensions ?? EXPECTED_VECTOR_DIMENSIONS;
  }

  async checkDatabaseInfrastructure(options?: {
    readonly signal?: AbortSignal;
    readonly forceRefresh?: boolean;
  }): Promise<DatabaseInfrastructureSnapshot> {
    const now = Date.now();
    if (!options?.forceRefresh && this.cachedSnapshot && now < this.cachedSnapshot.expiresAtMs) {
      return {
        ...this.cachedSnapshot.snapshot,
        cached: true,
      };
    }

    if (!options?.forceRefresh && this.inFlight) {
      return this.inFlight;
    }

    const promise = this.collectFresh(options?.signal).finally(() => {
      if (this.inFlight === promise) {
        this.inFlight = null;
      }
    });

    if (!options?.forceRefresh) {
      this.inFlight = promise;
    }

    return promise;
  }

  private async collectFresh(signal?: AbortSignal): Promise<DatabaseInfrastructureSnapshot> {
    const collectedAt = new Date().toISOString();
    const configuredPoolLimit = this.parseConfiguredPoolLimit();

    if (!this.prisma) {
      const snapshot: DatabaseInfrastructureSnapshot = {
        postgres: {
          status: 'UNSUPPORTED',
          reachable: false,
          latencyMs: null,
          connectionAcquisitionDurationMs: null,
          activeConnections: null,
          idleConnections: null,
          maxConnections: null,
          configuredPoolLimit,
          poolExhausted: false,
          databaseSizeBytes: null,
          failureCategory: null,
          reason: 'PRISMA_CLIENT_UNAVAILABLE',
        },
        pgvector: {
          status: 'UNSUPPORTED',
          extensionInstalled: null,
          extensionVersion: null,
          schemaCompatible: null,
          expectedDimensions: this.expectedDimensions,
          vectorQueryHealthy: null,
          vectorQueryLatencyMs: null,
          failureCategory: null,
          reason: 'PRISMA_CLIENT_UNAVAILABLE',
        },
        collectedAt,
        cached: false,
      };
      this.cachedSnapshot = { snapshot, expiresAtMs: Date.now() + this.cacheTtlMs };
      return snapshot;
    }

    const pingStart = Date.now();
    try {
      await this.runBoundedQuery('SELECT 1 AS ok', signal);
    } catch (error) {
      const failureCategory = this.classifyDatabaseError(error);
      const latencyMs = Date.now() - pingStart;
      const snapshot: DatabaseInfrastructureSnapshot = {
        postgres: {
          status: 'UNAVAILABLE',
          reachable: false,
          latencyMs,
          connectionAcquisitionDurationMs: latencyMs,
          activeConnections: null,
          idleConnections: null,
          maxConnections: null,
          configuredPoolLimit,
          poolExhausted: failureCategory === 'POOL_EXHAUSTION',
          databaseSizeBytes: null,
          failureCategory,
          reason: failureCategory,
        },
        pgvector: {
          status: 'UNAVAILABLE',
          extensionInstalled: null,
          extensionVersion: null,
          schemaCompatible: null,
          expectedDimensions: this.expectedDimensions,
          vectorQueryHealthy: null,
          vectorQueryLatencyMs: null,
          failureCategory: 'DATABASE_UNAVAILABLE',
          reason: 'POSTGRES_UNAVAILABLE',
        },
        collectedAt,
        cached: false,
      };
      this.cachedSnapshot = { snapshot, expiresAtMs: Date.now() + this.cacheTtlMs };
      return snapshot;
    }

    const pingLatencyMs = Date.now() - pingStart;

    const [poolStats, pgvector] = await Promise.all([
      this.collectPoolAndSizeStats(configuredPoolLimit, signal),
      this.checkPgvectorCapability(signal),
    ]);

    const postgres: PostgresHealthSnapshot = {
      status: poolStats.poolExhausted ? 'UNAVAILABLE' : 'AVAILABLE',
      reachable: true,
      latencyMs: pingLatencyMs,
      connectionAcquisitionDurationMs: pingLatencyMs,
      activeConnections: poolStats.activeConnections,
      idleConnections: poolStats.idleConnections,
      maxConnections: poolStats.maxConnections,
      configuredPoolLimit,
      poolExhausted: poolStats.poolExhausted,
      databaseSizeBytes: poolStats.databaseSizeBytes,
      failureCategory: poolStats.poolExhausted ? 'POOL_EXHAUSTION' : null,
      reason: poolStats.reason,
    };

    const snapshot: DatabaseInfrastructureSnapshot = {
      postgres,
      pgvector,
      collectedAt,
      cached: false,
    };
    this.cachedSnapshot = { snapshot, expiresAtMs: Date.now() + this.cacheTtlMs };
    return snapshot;
  }

  private async collectPoolAndSizeStats(
    configuredPoolLimit: number | null,
    signal?: AbortSignal,
  ): Promise<{
    activeConnections: number | null;
    idleConnections: number | null;
    maxConnections: number | null;
    databaseSizeBytes: number | null;
    poolExhausted: boolean;
    reason: string | null;
  }> {
    let activeConnections: number | null = null;
    let idleConnections: number | null = null;
    let maxConnections: number | null = null;
    let databaseSizeBytes: number | null = null;
    let reason: string | null = null;

    try {
      const activityRows = await this.runBoundedQuery<
        Array<{ state: string | null; cnt: number | bigint }>
      >(
        'SELECT state, count(*)::int AS cnt FROM pg_stat_activity WHERE datname = current_database() GROUP BY state',
        signal,
      );
      if (Array.isArray(activityRows)) {
        let active = 0;
        let idle = 0;
        for (const row of activityRows) {
          const count = Number(row.cnt ?? 0);
          if (row.state === 'active') {
            active += count;
          } else if (row.state === 'idle' || row.state === 'idle in transaction') {
            idle += count;
          }
        }
        activeConnections = active;
        idleConnections = idle;
      }
    } catch (error) {
      const category = this.classifyDatabaseError(error);
      if (category === 'PERMISSION_DENIED') {
        reason = 'POOL_METRICS_PERMISSION_DENIED';
      }
    }

    try {
      const maxRows = await this.runBoundedQuery<Array<{ max_connections: number | string }>>(
        "SELECT current_setting('max_connections')::int AS max_connections",
        signal,
      );
      const rawMax = maxRows?.[0]?.max_connections;
      if (rawMax !== undefined && rawMax !== null) {
        maxConnections = Number(rawMax);
      }
    } catch {
      maxConnections = null;
    }

    try {
      const sizeRows = await this.runBoundedQuery<Array<{ size_bytes: number | bigint | string }>>(
        'SELECT pg_database_size(current_database())::bigint AS size_bytes',
        signal,
      );
      const rawSize = sizeRows?.[0]?.size_bytes;
      if (rawSize !== undefined && rawSize !== null) {
        databaseSizeBytes = Number(rawSize);
      }
    } catch {
      databaseSizeBytes = null;
    }

    const effectiveLimit = configuredPoolLimit ?? maxConnections;
    const poolExhausted =
      effectiveLimit !== null &&
      effectiveLimit > 0 &&
      activeConnections !== null &&
      activeConnections >= effectiveLimit;

    return {
      activeConnections,
      idleConnections,
      maxConnections,
      databaseSizeBytes,
      poolExhausted,
      reason: poolExhausted ? 'POOL_EXHAUSTION' : reason,
    };
  }

  private async checkPgvectorCapability(signal?: AbortSignal): Promise<PgvectorHealthSnapshot> {
    try {
      const extRows = await this.runBoundedQuery<Array<{ extversion?: string }>>(
        "SELECT extversion FROM pg_extension WHERE extname = 'vector'",
        signal,
      );

      if (!Array.isArray(extRows) || extRows.length === 0) {
        return {
          status: 'UNAVAILABLE',
          extensionInstalled: false,
          extensionVersion: null,
          schemaCompatible: null,
          expectedDimensions: this.expectedDimensions,
          vectorQueryHealthy: null,
          vectorQueryLatencyMs: null,
          failureCategory: 'VECTOR_EXTENSION_MISSING',
          reason: 'VECTOR_EXTENSION_MISSING',
        };
      }

      const extensionVersion = extRows[0]?.extversion ?? null;
      const expectedType = `vector(${this.expectedDimensions})`;

      const schemaRows = await this.runBoundedQuery<Array<{ column_type?: string }>>(
        "SELECT format_type(a.atttypid, a.atttypmod) AS column_type FROM pg_attribute a JOIN pg_class c ON a.attrelid = c.oid JOIN pg_namespace n ON c.relnamespace = n.oid WHERE n.nspname = 'public' AND c.relname = 'document_embeddings' AND a.attname = 'embedding' AND NOT a.attisdropped",
        signal,
      );

      const actualType = schemaRows?.[0]?.column_type ?? null;
      const schemaCompatible = actualType === expectedType;
      if (!schemaCompatible) {
        return {
          status: 'UNAVAILABLE',
          extensionInstalled: true,
          extensionVersion,
          schemaCompatible: false,
          expectedDimensions: this.expectedDimensions,
          vectorQueryHealthy: null,
          vectorQueryLatencyMs: null,
          failureCategory: 'VECTOR_SCHEMA_MISMATCH',
          reason: actualType ? 'VECTOR_DIMENSION_MISMATCH' : 'VECTOR_COLUMN_MISSING',
        };
      }

      const vectorStart = Date.now();
      try {
        await this.runBoundedQuery(
          "SELECT ('[0,0,0]'::vector <=> '[0,0,0]'::vector)::float8 AS distance",
          signal,
        );
        const vectorQueryLatencyMs = Date.now() - vectorStart;
        return {
          status: 'AVAILABLE',
          extensionInstalled: true,
          extensionVersion,
          schemaCompatible: true,
          expectedDimensions: this.expectedDimensions,
          vectorQueryHealthy: true,
          vectorQueryLatencyMs,
          failureCategory: null,
          reason: null,
        };
      } catch (vectorError) {
        const vectorQueryLatencyMs = Date.now() - vectorStart;
        const failureCategory = this.classifyVectorError(vectorError);
        return {
          status: 'UNAVAILABLE',
          extensionInstalled: true,
          extensionVersion,
          schemaCompatible: true,
          expectedDimensions: this.expectedDimensions,
          vectorQueryHealthy: false,
          vectorQueryLatencyMs,
          failureCategory,
          reason: failureCategory,
        };
      }
    } catch (error) {
      const failureCategory = this.classifyDatabaseError(error);
      return {
        status: 'UNAVAILABLE',
        extensionInstalled: null,
        extensionVersion: null,
        schemaCompatible: null,
        expectedDimensions: this.expectedDimensions,
        vectorQueryHealthy: false,
        vectorQueryLatencyMs: null,
        failureCategory,
        reason: failureCategory,
      };
    }
  }

  private async runBoundedQuery<T = unknown>(sql: string, signal?: AbortSignal): Promise<T> {
    if (!this.prisma) {
      throw new Error('Prisma client unavailable');
    }
    if (signal?.aborted) {
      throw Object.assign(new Error('Health check aborted'), { code: 'ABORTED' });
    }

    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;

    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(
          Object.assign(new Error('Database health check timeout'), { code: 'QUERY_TIMEOUT' }),
        );
      }, this.timeoutMs);

      if (signal) {
        onAbort = () => {
          reject(Object.assign(new Error('Health check aborted'), { code: 'ABORTED' }));
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }
    });

    try {
      const queryPromise = this.prisma.$queryRawUnsafe<T>(sql);
      return await Promise.race([queryPromise, timeoutPromise]);
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
      if (signal && onAbort) {
        signal.removeEventListener('abort', onAbort);
      }
    }
  }

  private parseConfiguredPoolLimit(): number | null {
    const rawUrl = process.env.DATABASE_URL;
    if (!rawUrl) {
      return null;
    }
    try {
      const parsed = new URL(rawUrl);
      const rawLimit = parsed.searchParams.get('connection_limit');
      if (!rawLimit) {
        return null;
      }
      const n = Number(rawLimit);
      return Number.isInteger(n) && n > 0 ? n : null;
    } catch {
      return null;
    }
  }

  private classifyDatabaseError(error: unknown): DatabaseFailureCategory {
    const err = error as { code?: string; message?: string; meta?: { code?: string } } | null;
    const code = (err?.code ?? err?.meta?.code ?? '').toUpperCase();
    const message = (err?.message ?? '').toLowerCase();

    if (code === 'QUERY_TIMEOUT' || code === 'ABORTED' || code === '57014') {
      return 'QUERY_TIMEOUT';
    }
    if (code === 'ECONNREFUSED') {
      return 'CONNECTION_REFUSED';
    }
    if (
      code === 'P2024' ||
      code === '53300' ||
      message.includes('connection pool') ||
      message.includes('too many connections')
    ) {
      return 'POOL_EXHAUSTION';
    }
    if (
      code === 'ETIMEDOUT' ||
      code === 'ENOTFOUND' ||
      code === 'EAI_AGAIN' ||
      (message.includes('timed out') && /\bconnect(ing|ion)?\b/.test(message))
    ) {
      return 'CONNECTION_TIMEOUT';
    }
    if (
      code === '28P01' ||
      code === '28000' ||
      message.includes('password authentication failed') ||
      message.includes('authentication failed')
    ) {
      return 'AUTHENTICATION_FAILURE';
    }
    if (code === '42501' || message.includes('permission denied')) {
      return 'PERMISSION_DENIED';
    }
    if (message.includes('timeout')) {
      return 'QUERY_TIMEOUT';
    }
    return 'DATABASE_UNAVAILABLE';
  }

  private classifyVectorError(error: unknown): DatabaseFailureCategory {
    const base = this.classifyDatabaseError(error);
    if (base !== 'DATABASE_UNAVAILABLE') {
      return base;
    }
    return 'VECTOR_OPERATION_FAILURE';
  }
}
