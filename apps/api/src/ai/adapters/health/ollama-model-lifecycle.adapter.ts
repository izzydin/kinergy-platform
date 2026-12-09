import { Inject, Injectable, Optional } from '@nestjs/common';
import { AI_CONFIG_TOKEN } from '../../ai.tokens';
import { AiConfiguration, DEFAULT_AI_CONFIG } from '../../config/ai.config';
import {
  IModelLifecyclePort,
  ModelLifecycleInventory,
  RuntimeLoadedModelEntry,
} from '../../observability/resource-health.types';

interface RawOllamaPsModel {
  readonly name?: unknown;
  readonly model?: unknown;
  readonly digest?: unknown;
  readonly size?: unknown;
  readonly size_vram?: unknown;
  readonly expires_at?: unknown;
}

@Injectable()
export class OllamaModelLifecycleAdapter implements IModelLifecyclePort {
  private readonly config: AiConfiguration;

  constructor(
    @Optional()
    @Inject(AI_CONFIG_TOKEN)
    config?: Partial<AiConfiguration>,
  ) {
    this.config = { ...DEFAULT_AI_CONFIG, ...config };
  }

  public async inspectLoadedModels(signal?: AbortSignal): Promise<ModelLifecycleInventory> {
    const observedAt = new Date().toISOString();

    if (!this.config.enabled || !this.config.healthCheckEnabled) {
      return {
        status: 'DISABLED',
        loadedModels: [],
        observedAt,
      };
    }

    const baseUrl = this.config.ollamaBaseUrl?.trim().replace(/\/+$/, '') ?? '';
    if (!baseUrl) {
      return {
        status: 'UNAVAILABLE',
        loadedModels: [],
        observedAt,
      };
    }

    const timeoutMs = Math.max(100, this.config.healthTimeoutMs ?? 3000);

    try {
      const requestSignal = this.composeSignal(timeoutMs, signal);
      const response = await Promise.resolve(
        fetch(`${baseUrl}/api/ps`, {
          method: 'GET',
          signal: requestSignal,
        }),
      );

      if (!response || !response.ok) {
        return {
          status: 'UNAVAILABLE',
          loadedModels: [],
          observedAt,
        };
      }

      const payload = (await response.json()) as { models?: unknown };
      if (!payload || typeof payload !== 'object' || !Array.isArray(payload.models)) {
        return {
          status: 'UNAVAILABLE',
          loadedModels: [],
          observedAt,
        };
      }

      const loadedModels: RuntimeLoadedModelEntry[] = (payload.models as RawOllamaPsModel[])
        .filter((m) => Boolean(m) && typeof m === 'object')
        .map((m): RuntimeLoadedModelEntry | null => {
          const name = typeof m.name === 'string' ? m.name.trim() : '';
          const model = typeof m.model === 'string' ? m.model.trim() : name;
          if (!name && !model) {
            return null;
          }
          const sizeBytes = typeof m.size === 'number' && Number.isFinite(m.size) ? m.size : null;
          const vramBytes =
            typeof m.size_vram === 'number' && Number.isFinite(m.size_vram) ? m.size_vram : null;
          const placement: RuntimeLoadedModelEntry['placement'] =
            vramBytes === null
              ? 'UNKNOWN'
              : vramBytes === 0
                ? 'CPU'
                : sizeBytes !== null && vramBytes >= sizeBytes
                  ? 'GPU'
                  : 'HYBRID';
          return {
            name: name || model,
            model: model || name,
            digest: typeof m.digest === 'string' && m.digest.trim() ? m.digest.trim() : null,
            sizeBytes,
            vramBytes,
            placement,
            expiresAt:
              typeof m.expires_at === 'string' && m.expires_at.trim() ? m.expires_at.trim() : null,
          };
        })
        .filter((m): m is RuntimeLoadedModelEntry => m !== null);

      return {
        status: 'SUCCESS',
        loadedModels,
        observedAt,
      };
    } catch {
      return {
        status: 'UNAVAILABLE',
        loadedModels: [],
        observedAt,
      };
    }
  }

  private composeSignal(timeoutMs: number, externalSignal?: AbortSignal): AbortSignal {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    if (!externalSignal) {
      return timeoutSignal;
    }
    if (typeof AbortSignal.any === 'function') {
      return AbortSignal.any([timeoutSignal, externalSignal]);
    }
    return externalSignal.aborted ? externalSignal : timeoutSignal;
  }
}
