import { execFile } from 'child_process';
import { promisify } from 'util';
import { Inject, Injectable, Optional } from '@nestjs/common';
import { AI_CONFIG_TOKEN } from '../../ai.tokens';
import { AiConfiguration, DEFAULT_AI_CONFIG } from '../../config/ai.config';
import {
  IOllamaProcessPort,
  OllamaProcessSnapshot,
} from '../../observability/resource-health.types';

const execFileAsync = promisify(execFile);

export interface OllamaProcessSample {
  readonly pid: number;
  readonly memoryBytes: number | null;
  readonly cpuPercent: number | null;
}

export interface OllamaProcessMonitorDeps {
  readonly platform?: string;
  readonly queryLocalOllamaProcesses?: (
    timeoutMs: number,
    signal?: AbortSignal,
  ) => Promise<readonly OllamaProcessSample[]>;
}

function isLoopbackOllamaUrl(baseUrl: string | undefined): boolean {
  if (!baseUrl) return false;
  try {
    const parsed = new URL(baseUrl);
    const host = parsed.hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1';
  } catch {
    return false;
  }
}

@Injectable()
export class OllamaProcessMonitorAdapter implements IOllamaProcessPort {
  private readonly config: AiConfiguration;
  private readonly deps: OllamaProcessMonitorDeps;
  private previousPidSignature: string | null = null;

  constructor(
    @Optional()
    @Inject(AI_CONFIG_TOKEN)
    config?: Partial<AiConfiguration>,
    @Optional()
    deps?: OllamaProcessMonitorDeps,
  ) {
    this.config = { ...DEFAULT_AI_CONFIG, ...config };
    this.deps = deps ?? {};
  }

  public async inspectOllamaProcess(signal?: AbortSignal): Promise<OllamaProcessSnapshot> {
    const collectedAt = new Date().toISOString();

    if (!this.config.enabled || !this.config.healthCheckEnabled) {
      return {
        status: 'UNKNOWN',
        reason: 'PROCESS_INSPECTION_DISABLED',
        processCount: null,
        memoryBytes: null,
        cpuPercent: null,
        restarted: false,
        collectedAt,
      };
    }

    if (!isLoopbackOllamaUrl(this.config.ollamaBaseUrl)) {
      return {
        status: 'UNSUPPORTED',
        reason: 'REMOTE_OR_CONTAINER_ISOLATED',
        processCount: null,
        memoryBytes: null,
        cpuPercent: null,
        restarted: false,
        collectedAt,
      };
    }

    const timeoutMs = Math.min(Math.max(250, this.config.healthTimeoutMs ?? 2000), 2000);
    const platform = this.deps.platform ?? process.platform;

    try {
      const samples = this.deps.queryLocalOllamaProcesses
        ? await this.deps.queryLocalOllamaProcesses(timeoutMs, signal)
        : await this.defaultQueryLocalProcesses(platform, timeoutMs, signal);

      if (samples.length === 0) {
        this.previousPidSignature = null;
        return {
          status: 'STOPPED',
          reason: 'PROCESS_NOT_FOUND',
          processCount: 0,
          memoryBytes: null,
          cpuPercent: null,
          restarted: false,
          collectedAt,
        };
      }

      const pidSignature = samples
        .map((s) => s.pid)
        .sort((a, b) => a - b)
        .join(',');
      const restarted =
        this.previousPidSignature !== null && this.previousPidSignature !== pidSignature;
      this.previousPidSignature = pidSignature;

      let totalMem = 0;
      let hasMem = false;
      let totalCpu = 0;
      let hasCpu = false;

      for (const sample of samples) {
        if (sample.memoryBytes !== null && Number.isFinite(sample.memoryBytes)) {
          totalMem += sample.memoryBytes;
          hasMem = true;
        }
        if (sample.cpuPercent !== null && Number.isFinite(sample.cpuPercent)) {
          totalCpu += sample.cpuPercent;
          hasCpu = true;
        }
      }

      return {
        status: 'RUNNING',
        reason: 'PROCESS_RUNNING',
        processCount: samples.length,
        memoryBytes: hasMem ? totalMem : null,
        cpuPercent: hasCpu ? Math.round(totalCpu * 100) / 100 : null,
        restarted,
        collectedAt,
      };
    } catch (err: unknown) {
      const code = ((err as { code?: string })?.code ?? '').toUpperCase();
      const killed = (err as { killed?: boolean })?.killed === true;
      const name = ((err as { name?: string })?.name ?? '').toUpperCase();

      if (code === 'EACCES' || code === 'EPERM') {
        return {
          status: 'UNKNOWN',
          reason: 'PERMISSION_DENIED',
          processCount: null,
          memoryBytes: null,
          cpuPercent: null,
          restarted: false,
          collectedAt,
        };
      }
      if (killed || name === 'ABORTERROR' || name === 'TIMEOUTERROR' || code === 'ETIMEDOUT') {
        return {
          status: 'UNKNOWN',
          reason: 'PROCESS_INSPECTION_TIMEOUT',
          processCount: null,
          memoryBytes: null,
          cpuPercent: null,
          restarted: false,
          collectedAt,
        };
      }
      return {
        status: 'UNKNOWN',
        reason: 'PROCESS_INSPECTION_ERROR',
        processCount: null,
        memoryBytes: null,
        cpuPercent: null,
        restarted: false,
        collectedAt,
      };
    }
  }

  private async defaultQueryLocalProcesses(
    platform: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<readonly OllamaProcessSample[]> {
    if (platform === 'win32') {
      const { stdout } = await execFileAsync(
        'tasklist',
        ['/FI', 'IMAGENAME eq ollama.exe', '/FO', 'CSV', '/NH'],
        { timeout: timeoutMs, windowsHide: true, signal },
      );
      const lines = stdout
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l.startsWith('"') && l.toLowerCase().includes('ollama'));
      return lines.map((line) => {
        const cols = line.split('","').map((c) => c.replace(/^"|"$/g, ''));
        const pid = Number(cols[1]) || 0;
        const memKbRaw = (cols[4] ?? '').replace(/[^0-9]/g, '');
        const memoryBytes = memKbRaw ? Number(memKbRaw) * 1024 : null;
        return { pid, memoryBytes, cpuPercent: null };
      });
    }

    if (platform === 'linux' || platform === 'darwin') {
      const { stdout } = await execFileAsync('ps', ['-eo', 'pid=,rss=,pcpu=,comm='], {
        timeout: timeoutMs,
        signal,
      });
      const lines = stdout
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l.length > 0);
      const samples: OllamaProcessSample[] = [];
      for (const line of lines) {
        const match = /^(\d+)\s+(\d+)\s+([\d.]+)\s+(.+)$/.exec(line);
        if (!match) continue;
        const comm = match[4]?.toLowerCase() ?? '';
        if (!comm.includes('ollama')) continue;
        samples.push({
          pid: Number(match[1]),
          memoryBytes: Number(match[2]) * 1024,
          cpuPercent: Number(match[3]),
        });
      }
      return samples;
    }

    return [];
  }
}
