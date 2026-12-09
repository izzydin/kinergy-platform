import { Injectable, Optional } from '@nestjs/common';
import * as fs from 'fs';
import * as http from 'http';
import {
  DockerContainerHealthState,
  DockerContainerRunningState,
  DockerInfrastructureSnapshot,
  DockerServiceRole,
  DockerServiceSnapshot,
  IDockerHealthPort,
} from '../../observability/resource-health.types';

export interface DockerContainerSummaryRaw {
  readonly Id?: string;
  readonly Names?: readonly string[];
  readonly State?: string;
  readonly Status?: string;
  readonly Labels?: Readonly<Record<string, string>>;
}

export interface DockerContainerInspectRaw {
  readonly RestartCount?: number;
  readonly State?: {
    readonly Status?: string;
    readonly Running?: boolean;
    readonly Paused?: boolean;
    readonly Restarting?: boolean;
    readonly Health?: {
      readonly Status?: string;
    };
  };
}

export interface DockerContainerStatsRaw {
  readonly cpu_stats?: {
    readonly cpu_usage?: {
      readonly total_usage?: number;
    };
    readonly system_cpu_usage?: number;
    readonly online_cpus?: number;
  };
  readonly precpu_stats?: {
    readonly cpu_usage?: {
      readonly total_usage?: number;
    };
    readonly system_cpu_usage?: number;
  };
  readonly memory_stats?: {
    readonly usage?: number;
    readonly limit?: number;
    readonly stats?: {
      readonly cache?: number;
      readonly inactive_file?: number;
    };
  };
}

export interface DockerApiTransport {
  isSocketAvailable(): boolean;
  isRunningInContainer(): boolean;
  requestJson<T>(path: string, signal?: AbortSignal): Promise<T>;
}

const DEFAULT_DOCKER_TIMEOUT_MS = 1_500;
const DEFAULT_CACHE_TTL_MS = 15_000;

@Injectable()
export class DockerHealthAdapter implements IDockerHealthPort {
  private readonly cacheTtlMs: number;
  private readonly timeoutMs: number;
  private readonly transport: DockerApiTransport;
  private cachedSnapshot: { snapshot: DockerInfrastructureSnapshot; expiresAtMs: number } | null =
    null;
  private inFlight: Promise<DockerInfrastructureSnapshot> | null = null;

  constructor(
    @Optional() transport?: DockerApiTransport,
    @Optional() options?: { readonly cacheTtlMs?: number; readonly timeoutMs?: number },
  ) {
    this.cacheTtlMs = options?.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.timeoutMs = options?.timeoutMs ?? DEFAULT_DOCKER_TIMEOUT_MS;
    this.transport = transport ?? new DefaultDockerSocketTransport(this.timeoutMs);
  }

  async inspectDockerServices(options?: {
    readonly signal?: AbortSignal;
    readonly forceRefresh?: boolean;
  }): Promise<DockerInfrastructureSnapshot> {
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

  private async collectFresh(signal?: AbortSignal): Promise<DockerInfrastructureSnapshot> {
    const collectedAt = new Date().toISOString();
    const inContainer = this.transport.isRunningInContainer();
    const runtime: 'DOCKER' | 'HOST' = inContainer ? 'DOCKER' : 'HOST';

    if (!this.transport.isSocketAvailable()) {
      const snapshot: DockerInfrastructureSnapshot = {
        status: 'UNSUPPORTED',
        daemonAvailable: null,
        runtime,
        selfContainerScoped: inContainer,
        reason: 'DOCKER_SOCKET_UNMOUNTED',
        services: [],
        collectedAt,
        cached: false,
      };
      this.cachedSnapshot = { snapshot, expiresAtMs: Date.now() + this.cacheTtlMs };
      return snapshot;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const onExternalAbort = () => controller.abort();
    signal?.addEventListener('abort', onExternalAbort, { once: true });

    try {
      const containers = await this.transport.requestJson<DockerContainerSummaryRaw[]>(
        '/containers/json?all=1',
        controller.signal,
      );

      if (!Array.isArray(containers)) {
        const invalid: DockerInfrastructureSnapshot = {
          status: 'UNAVAILABLE',
          daemonAvailable: false,
          runtime: 'DOCKER',
          selfContainerScoped: inContainer,
          reason: 'INVALID_DOCKER_RESPONSE',
          services: [],
          collectedAt,
          cached: false,
        };
        this.cachedSnapshot = { snapshot: invalid, expiresAtMs: Date.now() + this.cacheTtlMs };
        return invalid;
      }

      const relevant = containers
        .map((c) => ({ raw: c, role: this.resolveServiceRole(c) }))
        .filter(
          (entry): entry is { raw: DockerContainerSummaryRaw; role: DockerServiceRole } =>
            entry.role !== null,
        );

      const services: DockerServiceSnapshot[] = await Promise.all(
        relevant.map((entry) =>
          this.inspectSingleService(entry.raw, entry.role, controller.signal),
        ),
      );

      const snapshot: DockerInfrastructureSnapshot = {
        status: 'AVAILABLE',
        daemonAvailable: true,
        runtime: 'DOCKER',
        selfContainerScoped: inContainer,
        reason: null,
        services,
        collectedAt,
        cached: false,
      };
      this.cachedSnapshot = { snapshot, expiresAtMs: Date.now() + this.cacheTtlMs };
      return snapshot;
    } catch (error) {
      const reason = this.classifyDockerError(error, controller.signal.aborted);
      const snapshot: DockerInfrastructureSnapshot = {
        status: 'UNAVAILABLE',
        daemonAvailable: false,
        runtime,
        selfContainerScoped: inContainer,
        reason,
        services: [],
        collectedAt,
        cached: false,
      };
      this.cachedSnapshot = { snapshot, expiresAtMs: Date.now() + this.cacheTtlMs };
      return snapshot;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onExternalAbort);
    }
  }

  private async inspectSingleService(
    summary: DockerContainerSummaryRaw,
    role: DockerServiceRole,
    signal: AbortSignal,
  ): Promise<DockerServiceSnapshot> {
    const id = summary.Id;
    let inspectData: DockerContainerInspectRaw | null = null;
    let statsData: DockerContainerStatsRaw | null = null;

    if (id) {
      try {
        inspectData = await this.transport.requestJson<DockerContainerInspectRaw>(
          `/containers/${encodeURIComponent(id)}/json`,
          signal,
        );
      } catch {
        inspectData = null;
      }

      const isRunning =
        inspectData?.State?.Running === true || summary.State?.toLowerCase() === 'running';
      if (isRunning) {
        try {
          statsData = await this.transport.requestJson<DockerContainerStatsRaw>(
            `/containers/${encodeURIComponent(id)}/stats?stream=false`,
            signal,
          );
        } catch {
          statsData = null;
        }
      }
    }

    const runningState = this.mapRunningState(
      inspectData?.State?.Status ?? summary.State,
      inspectData?.State?.Paused,
      inspectData?.State?.Restarting,
    );
    const healthState = this.mapHealthState(inspectData?.State?.Health?.Status, summary.Status);
    const cpuPercent = this.computeCpuPercent(statsData);
    const { memoryUsedBytes, memoryLimitBytes } = this.computeMemoryStats(statsData);

    return {
      service: role,
      runningState,
      healthState,
      restartCount: typeof inspectData?.RestartCount === 'number' ? inspectData.RestartCount : null,
      cpuPercent,
      memoryUsedBytes,
      memoryLimitBytes,
      lastObservedStatus: summary.Status ?? inspectData?.State?.Status ?? null,
    };
  }

  private resolveServiceRole(container: DockerContainerSummaryRaw): DockerServiceRole | null {
    const composeService = container.Labels?.['com.docker.compose.service']?.toLowerCase() ?? '';
    const rawNames = (container.Names ?? []).map((n) => n.replace(/^\//, '').toLowerCase());
    const candidates = [composeService, ...rawNames].filter(Boolean);

    for (const candidate of candidates) {
      if (candidate === 'api' || candidate === 'demo-api' || candidate.endsWith('-api')) {
        return 'api';
      }
      if (candidate === 'ollama' || candidate.endsWith('-ollama')) {
        return 'ollama';
      }
      if (
        candidate === 'postgres' ||
        candidate === 'demo-postgres' ||
        candidate.endsWith('-postgres')
      ) {
        return 'postgres';
      }
      if (candidate === 'worker' || candidate.includes('ingestion-worker')) {
        return 'worker';
      }
    }

    return null;
  }

  private mapRunningState(
    rawState?: string,
    paused?: boolean,
    restarting?: boolean,
  ): DockerContainerRunningState {
    if (restarting) {
      return 'RESTARTING';
    }
    if (paused) {
      return 'PAUSED';
    }
    const normalized = rawState?.toLowerCase();
    if (normalized === 'running') {
      return 'RUNNING';
    }
    if (normalized === 'exited' || normalized === 'dead' || normalized === 'created') {
      return 'STOPPED';
    }
    if (normalized === 'paused') {
      return 'PAUSED';
    }
    if (normalized === 'restarting') {
      return 'RESTARTING';
    }
    return 'UNKNOWN';
  }

  private mapHealthState(
    inspectHealth?: string,
    summaryStatus?: string,
  ): DockerContainerHealthState {
    const normalized = inspectHealth?.toLowerCase();
    if (normalized === 'healthy') {
      return 'HEALTHY';
    }
    if (normalized === 'unhealthy') {
      return 'UNHEALTHY';
    }
    if (normalized === 'starting') {
      return 'STARTING';
    }
    if (normalized === 'none') {
      return 'NONE';
    }

    const statusLower = summaryStatus?.toLowerCase() ?? '';
    if (statusLower.includes('(healthy)')) {
      return 'HEALTHY';
    }
    if (statusLower.includes('(unhealthy)')) {
      return 'UNHEALTHY';
    }
    if (statusLower.includes('(health: starting)')) {
      return 'STARTING';
    }

    return inspectHealth ? 'UNKNOWN' : 'NONE';
  }

  private computeCpuPercent(stats: DockerContainerStatsRaw | null): number | null {
    const cpuTotal = stats?.cpu_stats?.cpu_usage?.total_usage;
    const preCpuTotal = stats?.precpu_stats?.cpu_usage?.total_usage;
    const systemCpu = stats?.cpu_stats?.system_cpu_usage;
    const preSystemCpu = stats?.precpu_stats?.system_cpu_usage;
    if (
      typeof cpuTotal !== 'number' ||
      typeof preCpuTotal !== 'number' ||
      typeof systemCpu !== 'number' ||
      typeof preSystemCpu !== 'number'
    ) {
      return null;
    }

    const cpuDelta = cpuTotal - preCpuTotal;
    const systemDelta = systemCpu - preSystemCpu;
    if (systemDelta <= 0 || cpuDelta < 0) {
      return null;
    }
    const onlineCpus = stats?.cpu_stats?.online_cpus ?? 1;
    const pct = (cpuDelta / systemDelta) * onlineCpus * 100;
    return Number(pct.toFixed(2));
  }

  private computeMemoryStats(stats: DockerContainerStatsRaw | null): {
    memoryUsedBytes: number | null;
    memoryLimitBytes: number | null;
  } {
    const usage = stats?.memory_stats?.usage;
    const limit = stats?.memory_stats?.limit;
    if (typeof usage !== 'number') {
      return { memoryUsedBytes: null, memoryLimitBytes: null };
    }
    const cache =
      stats?.memory_stats?.stats?.inactive_file ?? stats?.memory_stats?.stats?.cache ?? 0;
    const used = Math.max(0, usage - cache);
    return {
      memoryUsedBytes: used,
      memoryLimitBytes: typeof limit === 'number' && limit > 0 ? limit : null,
    };
  }

  private classifyDockerError(error: unknown, aborted: boolean): string {
    if (aborted) {
      return 'DOCKER_API_TIMEOUT';
    }
    const code = (error as { code?: string } | null)?.code ?? '';
    if (code === 'EACCES' || code === 'EPERM') {
      return 'PERMISSION_DENIED';
    }
    if (code === 'ENOENT' || code === 'ECONNREFUSED') {
      return 'DOCKER_API_UNAVAILABLE';
    }
    return 'DOCKER_API_UNAVAILABLE';
  }
}

class DefaultDockerSocketTransport implements DockerApiTransport {
  constructor(private readonly timeoutMs: number) {}

  private getSocketPath(): string {
    return process.platform === 'win32' ? '\\\\.\\pipe\\docker_engine' : '/var/run/docker.sock';
  }

  isSocketAvailable(): boolean {
    if (process.platform === 'win32') {
      // Only probe Windows named pipe when explicitly enabled so local dev without Docker doesn't block
      return process.env.AI_DOCKER_MONITORING_ENABLED === 'true';
    }
    try {
      return fs.existsSync('/var/run/docker.sock');
    } catch {
      return false;
    }
  }

  isRunningInContainer(): boolean {
    if (process.platform === 'win32') {
      return false;
    }
    try {
      return fs.existsSync('/.dockerenv');
    } catch {
      return false;
    }
  }

  requestJson<T>(path: string, signal?: AbortSignal): Promise<T> {
    const socketPath = this.getSocketPath();
    return new Promise<T>((resolve, reject) => {
      if (signal?.aborted) {
        reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
        return;
      }

      const req = http.request(
        {
          socketPath,
          path,
          method: 'GET',
          timeout: this.timeoutMs,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => {
            if ((res.statusCode ?? 500) >= 400) {
              reject(new Error(`Docker API HTTP ${res.statusCode}`));
              return;
            }
            try {
              const raw = Buffer.concat(chunks).toString('utf8');
              resolve(JSON.parse(raw) as T);
            } catch (parseErr) {
              reject(parseErr);
            }
          });
        },
      );

      const onAbort = () => {
        req.destroy(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
      };
      signal?.addEventListener('abort', onAbort, { once: true });

      req.on('timeout', () => {
        req.destroy(Object.assign(new Error('Docker request timeout'), { code: 'ETIMEDOUT' }));
      });
      req.on('error', (err) => {
        signal?.removeEventListener('abort', onAbort);
        reject(err);
      });
      req.on('close', () => {
        signal?.removeEventListener('abort', onAbort);
      });
      req.end();
    });
  }
}
