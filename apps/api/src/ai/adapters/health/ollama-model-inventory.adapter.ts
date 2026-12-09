import { Inject, Injectable, Optional } from '@nestjs/common';
import { AI_CONFIG_TOKEN } from '../../ai.tokens';
import { AiConfiguration, DEFAULT_AI_CONFIG } from '../../config/ai.config';
import {
  IModelInventoryPort,
  ModelInventoryEntry,
  ModelInventorySnapshot,
} from '../../observability/model-health.types';

interface RawOllamaTagModel {
  readonly name?: unknown;
  readonly model?: unknown;
  readonly digest?: unknown;
  readonly size?: unknown;
  readonly details?: {
    readonly format?: unknown;
    readonly family?: unknown;
    readonly parameter_size?: unknown;
    readonly quantization_level?: unknown;
  };
}

/**
 * Splits a `<repo>[:<tag>]` Ollama identifier cleanly, respecting registry ports (`host:port/repo:tag`).
 */
export function parseOllamaModelIdentifier(raw: string | undefined | null): {
  readonly repo: string;
  readonly tag: string | null;
  readonly canonical: string;
} {
  if (typeof raw !== 'string') {
    return { repo: '', tag: null, canonical: '' };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { repo: '', tag: null, canonical: '' };
  }
  const lastSlash = trimmed.lastIndexOf('/');
  const colonIdx = trimmed.lastIndexOf(':');
  if (colonIdx > lastSlash) {
    const repo = trimmed.slice(0, colonIdx);
    const tag = trimmed.slice(colonIdx + 1) || null;
    return {
      repo,
      tag,
      canonical: tag ? `${repo}:${tag}` : `${repo}:latest`,
    };
  }
  return {
    repo: trimmed,
    tag: 'latest',
    canonical: `${trimmed}:latest`,
  };
}

/**
 * Exact Ollama model matching with `:latest` default tag normalization (no unsafe substring/prefix matching).
 */
export function matchOllamaModelIdentifier(
  configuredIdentifier: string,
  entry: Pick<ModelInventoryEntry, 'name' | 'identifier'>,
): boolean {
  const configured = parseOllamaModelIdentifier(configuredIdentifier);
  if (!configured.canonical) {
    return false;
  }
  const byName = parseOllamaModelIdentifier(entry.name);
  const byId = parseOllamaModelIdentifier(entry.identifier);
  return configured.canonical === byName.canonical || configured.canonical === byId.canonical;
}

@Injectable()
export class OllamaModelInventoryAdapter implements IModelInventoryPort {
  private readonly config: AiConfiguration;
  private cachedSnapshot: ModelInventorySnapshot | null = null;
  private cachedAtMs: number | null = null;

  constructor(
    @Optional()
    @Inject(AI_CONFIG_TOKEN)
    config?: Partial<AiConfiguration>,
  ) {
    this.config = { ...DEFAULT_AI_CONFIG, ...config };
  }

  public async discoverInstalledModels(
    signal?: AbortSignal,
    options?: { readonly forceRefresh?: boolean },
  ): Promise<ModelInventorySnapshot> {
    const verifiedAt = new Date().toISOString();

    if (!this.config.enabled || !this.config.healthCheckEnabled) {
      return {
        providerId: 'ollama-primary',
        providerType: 'ollama',
        status: 'DISABLED',
        models: [],
        verifiedAt,
        errorCategory: null,
        errorCode: null,
        cached: false,
      };
    }

    const cacheTtlMs = this.config.healthCacheTtlMs ?? 0;
    if (
      !options?.forceRefresh &&
      cacheTtlMs > 0 &&
      this.cachedSnapshot &&
      this.cachedAtMs !== null &&
      Date.now() - this.cachedAtMs < cacheTtlMs
    ) {
      return {
        ...this.cachedSnapshot,
        cached: true,
      };
    }

    const baseUrl = this.config.ollamaBaseUrl?.trim().replace(/\/+$/, '') ?? '';
    if (!baseUrl) {
      return {
        providerId: 'ollama-primary',
        providerType: 'ollama',
        status: 'UNAVAILABLE',
        models: [],
        verifiedAt,
        errorCategory: 'CONFIGURATION_INVALID',
        errorCode: 'PROVIDER_NOT_CONFIGURED',
        cached: false,
      };
    }

    const timeoutMs = Math.max(100, this.config.healthTimeoutMs ?? 3000);

    try {
      const requestSignal = this.composeSignal(timeoutMs, signal);
      const response = await fetch(`${baseUrl}/api/tags`, {
        method: 'GET',
        signal: requestSignal,
      });

      if (!response.ok) {
        return {
          providerId: 'ollama-primary',
          providerType: 'ollama',
          status: 'UNAVAILABLE',
          models: [],
          verifiedAt,
          errorCategory: 'PROVIDER_UNAVAILABLE',
          errorCode: `PROVIDER_HTTP_${response.status}`,
          cached: false,
        };
      }

      let payload: { models?: unknown };
      try {
        payload = (await response.json()) as { models?: unknown };
      } catch {
        return {
          providerId: 'ollama-primary',
          providerType: 'ollama',
          status: 'INVALID_RESPONSE',
          models: [],
          verifiedAt,
          errorCategory: 'INVALID_RESPONSE',
          errorCode: 'PROVIDER_INVALID_RESPONSE',
          cached: false,
        };
      }

      if (!payload || typeof payload !== 'object' || !Array.isArray(payload.models)) {
        return {
          providerId: 'ollama-primary',
          providerType: 'ollama',
          status: 'INVALID_RESPONSE',
          models: [],
          verifiedAt,
          errorCategory: 'INVALID_RESPONSE',
          errorCode: 'PROVIDER_INVALID_RESPONSE',
          cached: false,
        };
      }

      const models = (payload.models as RawOllamaTagModel[])
        .filter((m) => Boolean(m) && typeof m === 'object')
        .map((m): ModelInventoryEntry | null => {
          const name = typeof m.name === 'string' ? m.name.trim() : '';
          const identifier = typeof m.model === 'string' ? m.model.trim() : name;
          if (!name && !identifier) {
            return null;
          }
          const parsed = parseOllamaModelIdentifier(name || identifier);
          return {
            name: name || identifier,
            identifier: identifier || name,
            tag: parsed.tag,
            digest: typeof m.digest === 'string' && m.digest.trim() ? m.digest.trim() : null,
            sizeBytes: typeof m.size === 'number' && Number.isFinite(m.size) ? m.size : null,
            format:
              typeof m.details?.format === 'string' && m.details.format.trim()
                ? m.details.format.trim()
                : null,
            family:
              typeof m.details?.family === 'string' && m.details.family.trim()
                ? m.details.family.trim()
                : null,
            parameterSize:
              typeof m.details?.parameter_size === 'string' && m.details.parameter_size.trim()
                ? m.details.parameter_size.trim()
                : null,
            quantizationLevel:
              typeof m.details?.quantization_level === 'string' &&
              m.details.quantization_level.trim()
                ? m.details.quantization_level.trim()
                : null,
            installed: true,
          };
        })
        .filter((m): m is ModelInventoryEntry => m !== null);

      const snapshot: ModelInventorySnapshot = {
        providerId: 'ollama-primary',
        providerType: 'ollama',
        status: 'SUCCESS',
        models,
        verifiedAt,
        errorCategory: null,
        errorCode: null,
        cached: false,
      };

      this.cachedSnapshot = snapshot;
      this.cachedAtMs = Date.now();
      return snapshot;
    } catch (err: unknown) {
      const name = (err as { name?: string })?.name?.toUpperCase() ?? '';
      const isTimeout = name === 'TIMEOUTERROR' || name === 'ABORTERROR';
      return {
        providerId: 'ollama-primary',
        providerType: 'ollama',
        status: 'UNAVAILABLE',
        models: [],
        verifiedAt,
        errorCategory: isTimeout ? 'PROVIDER_TIMEOUT' : 'PROVIDER_UNAVAILABLE',
        errorCode: isTimeout ? 'PROVIDER_REQUEST_TIMEOUT' : 'PROVIDER_ENDPOINT_UNREACHABLE',
        cached: false,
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
