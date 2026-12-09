import { Inject, Injectable, Optional } from '@nestjs/common';
import { AI_CONFIG_TOKEN } from '../../ai.tokens';
import { AiConfiguration, DEFAULT_AI_CONFIG } from '../../config/ai.config';
import {
  IProviderHealthCheckerPort,
  ProviderHealthFailureReason,
  ProviderHealthSnapshot,
} from '../../observability/provider-health.types';

interface OllamaTagsProbePayload {
  readonly models?: unknown;
}

interface OllamaVersionProbePayload {
  readonly version?: unknown;
}

/**
 * Infrastructure adapter verifying Ollama HTTP API reachability and version
 * without exposing raw Ollama response payloads outside the adapter boundary.
 */
@Injectable()
export class OllamaProviderHealthAdapter implements IProviderHealthCheckerPort {
  private readonly config: AiConfiguration;
  private lastSuccessfulCheckAt: string | null = null;
  private lastFailedCheckAt: string | null = null;
  private lastKnownVersion: string | null = null;

  constructor(
    @Optional()
    @Inject(AI_CONFIG_TOKEN)
    config?: Partial<AiConfiguration>,
  ) {
    this.config = { ...DEFAULT_AI_CONFIG, ...config };
  }

  public async checkConnectivity(signal?: AbortSignal): Promise<ProviderHealthSnapshot> {
    const checkedAt = new Date().toISOString();

    if (!this.config.enabled || !this.config.healthCheckEnabled) {
      return {
        providerId: 'ollama-primary',
        providerType: 'ollama',
        connectivity: 'UNKNOWN',
        providerVersion: null,
        lastSuccessfulCheckAt: this.lastSuccessfulCheckAt,
        lastFailedCheckAt: this.lastFailedCheckAt,
        errorCategory: null,
        errorCode: null,
        failureReason: 'PROVIDER_DISABLED',
        checkDurationMs: 0,
        checkedAt,
        operationalStatus: 'DISABLED',
        cached: false,
      };
    }

    const baseUrl = this.config.ollamaBaseUrl?.trim() ?? '';
    if (!baseUrl) {
      this.lastFailedCheckAt = checkedAt;
      return {
        providerId: 'ollama-primary',
        providerType: 'ollama',
        connectivity: 'UNKNOWN',
        providerVersion: null,
        lastSuccessfulCheckAt: this.lastSuccessfulCheckAt,
        lastFailedCheckAt: this.lastFailedCheckAt,
        errorCategory: 'CONFIGURATION_INVALID',
        errorCode: 'PROVIDER_NOT_CONFIGURED',
        failureReason: 'PROVIDER_NOT_CONFIGURED',
        checkDurationMs: 0,
        checkedAt,
        operationalStatus: 'OFFLINE',
        cached: false,
      };
    }

    if (!this.isValidBaseUrl(baseUrl)) {
      this.lastFailedCheckAt = checkedAt;
      return {
        providerId: 'ollama-primary',
        providerType: 'ollama',
        connectivity: 'UNKNOWN',
        providerVersion: null,
        lastSuccessfulCheckAt: this.lastSuccessfulCheckAt,
        lastFailedCheckAt: this.lastFailedCheckAt,
        errorCategory: 'CONFIGURATION_INVALID',
        errorCode: 'AI_CONFIGURATION_INVALID',
        failureReason: 'INVALID_CONFIGURATION',
        checkDurationMs: 0,
        checkedAt,
        operationalStatus: 'OFFLINE',
        cached: false,
      };
    }

    const normalizedBaseUrl = baseUrl.replace(/\/+$/, '');
    const timeoutMs = Math.max(100, this.config.healthTimeoutMs ?? 3000);
    const startPerf = performance.now();

    try {
      const requestSignal = this.composeSignal(timeoutMs, signal);
      const response = await fetch(`${normalizedBaseUrl}/api/tags`, {
        method: 'GET',
        signal: requestSignal,
      });

      const durationMs = this.roundDuration(performance.now() - startPerf);

      if (!response.ok) {
        this.lastFailedCheckAt = checkedAt;
        return {
          providerId: 'ollama-primary',
          providerType: 'ollama',
          connectivity: 'UNAVAILABLE',
          providerVersion: this.lastKnownVersion,
          lastSuccessfulCheckAt: this.lastSuccessfulCheckAt,
          lastFailedCheckAt: this.lastFailedCheckAt,
          errorCategory: 'PROVIDER_UNAVAILABLE',
          errorCode: `PROVIDER_HTTP_${response.status}`,
          failureReason: 'HTTP_ERROR',
          checkDurationMs: durationMs,
          checkedAt,
          operationalStatus: 'OFFLINE',
          cached: false,
        };
      }

      let parsed: OllamaTagsProbePayload;
      try {
        parsed = (await response.json()) as OllamaTagsProbePayload;
      } catch {
        this.lastFailedCheckAt = checkedAt;
        return {
          providerId: 'ollama-primary',
          providerType: 'ollama',
          connectivity: 'UNAVAILABLE',
          providerVersion: this.lastKnownVersion,
          lastSuccessfulCheckAt: this.lastSuccessfulCheckAt,
          lastFailedCheckAt: this.lastFailedCheckAt,
          errorCategory: 'INVALID_RESPONSE',
          errorCode: 'PROVIDER_INVALID_RESPONSE',
          failureReason: 'INVALID_RESPONSE',
          checkDurationMs: durationMs,
          checkedAt,
          operationalStatus: 'OFFLINE',
          cached: false,
        };
      }

      if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.models)) {
        this.lastFailedCheckAt = checkedAt;
        return {
          providerId: 'ollama-primary',
          providerType: 'ollama',
          connectivity: 'UNAVAILABLE',
          providerVersion: this.lastKnownVersion,
          lastSuccessfulCheckAt: this.lastSuccessfulCheckAt,
          lastFailedCheckAt: this.lastFailedCheckAt,
          errorCategory: 'INVALID_RESPONSE',
          errorCode: 'PROVIDER_INVALID_RESPONSE',
          failureReason: 'INVALID_RESPONSE',
          checkDurationMs: durationMs,
          checkedAt,
          operationalStatus: 'OFFLINE',
          cached: false,
        };
      }

      const discoveredModels = parsed.models
        .filter(
          (
            m,
          ): m is {
            name?: unknown;
            model?: unknown;
            digest?: unknown;
            size?: unknown;
            details?: { format?: unknown; family?: unknown };
          } => Boolean(m) && typeof m === 'object',
        )
        .map((m) => ({
          name: typeof m.name === 'string' ? m.name : '',
          model: typeof m.model === 'string' ? m.model : '',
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
        }))
        .filter((m) => m.name.length > 0 || m.model.length > 0);

      const discoveredVersion = await this.probeVersion(normalizedBaseUrl, timeoutMs, signal);
      if (discoveredVersion !== null) {
        this.lastKnownVersion = discoveredVersion;
      }

      this.lastSuccessfulCheckAt = checkedAt;
      return {
        providerId: 'ollama-primary',
        providerType: 'ollama',
        connectivity: 'AVAILABLE',
        providerVersion: discoveredVersion,
        lastSuccessfulCheckAt: this.lastSuccessfulCheckAt,
        lastFailedCheckAt: this.lastFailedCheckAt,
        errorCategory: null,
        errorCode: null,
        failureReason: 'NONE',
        checkDurationMs: this.roundDuration(performance.now() - startPerf),
        checkedAt,
        operationalStatus: 'OPERATIONAL',
        cached: false,
        discoveredModels,
      };
    } catch (err: unknown) {
      const durationMs = this.roundDuration(performance.now() - startPerf);
      this.lastFailedCheckAt = checkedAt;
      const classified = this.classifyFetchError(err);

      return {
        providerId: 'ollama-primary',
        providerType: 'ollama',
        connectivity: 'UNAVAILABLE',
        providerVersion: this.lastKnownVersion,
        lastSuccessfulCheckAt: this.lastSuccessfulCheckAt,
        lastFailedCheckAt: this.lastFailedCheckAt,
        errorCategory: classified.errorCategory,
        errorCode: classified.errorCode,
        failureReason: classified.failureReason,
        checkDurationMs: durationMs,
        checkedAt,
        operationalStatus: 'OFFLINE',
        cached: false,
      };
    }
  }

  private async probeVersion(
    baseUrl: string,
    timeoutMs: number,
    externalSignal?: AbortSignal,
  ): Promise<string | null> {
    try {
      const response = await fetch(`${baseUrl}/api/version`, {
        method: 'GET',
        signal: this.composeSignal(Math.min(timeoutMs, 1500), externalSignal),
      });
      if (!response.ok) {
        return null;
      }
      const payload = (await response.json()) as OllamaVersionProbePayload;
      if (
        payload &&
        typeof payload.version === 'string' &&
        payload.version.trim().length > 0 &&
        payload.version.trim().length <= 64
      ) {
        return payload.version.trim();
      }
      return null;
    } catch {
      // Version discovery failure must not fail primary API availability
      return null;
    }
  }

  private isValidBaseUrl(raw: string): boolean {
    try {
      const parsed = new URL(raw);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return false;
      }
      if (parsed.username || parsed.password) {
        return false;
      }
      return true;
    } catch {
      return false;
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

  private classifyFetchError(err: unknown): {
    failureReason: ProviderHealthFailureReason;
    errorCategory: string;
    errorCode: string;
  } {
    const errorObj = err as {
      name?: string;
      code?: string;
      message?: string;
      cause?: { code?: string; name?: string; message?: string };
    };

    const code = (errorObj?.cause?.code ?? errorObj?.code ?? '').toUpperCase();
    const name = (errorObj?.name ?? '').toUpperCase();
    const msg = `${errorObj?.message ?? ''} ${errorObj?.cause?.message ?? ''}`.toLowerCase();

    if (
      code === 'ECONNREFUSED' ||
      msg.includes('econnrefused') ||
      msg.includes('connection refused')
    ) {
      return {
        failureReason: 'CONNECTION_REFUSED',
        errorCategory: 'PROVIDER_UNAVAILABLE',
        errorCode: 'PROVIDER_CONNECTION_REFUSED',
      };
    }

    if (
      code === 'ENOTFOUND' ||
      code === 'EAI_AGAIN' ||
      msg.includes('enotfound') ||
      msg.includes('getaddrinfo')
    ) {
      return {
        failureReason: 'DNS_FAILURE',
        errorCategory: 'PROVIDER_UNAVAILABLE',
        errorCode: 'PROVIDER_DNS_FAILURE',
      };
    }

    if (
      code === 'UND_ERR_CONNECT_TIMEOUT' ||
      code === 'ETIMEDOUT' ||
      msg.includes('connect timeout') ||
      msg.includes('connection timed out')
    ) {
      return {
        failureReason: 'CONNECTION_TIMEOUT',
        errorCategory: 'PROVIDER_TIMEOUT',
        errorCode: 'PROVIDER_CONNECTION_TIMEOUT',
      };
    }

    if (
      name === 'TIMEOUTERROR' ||
      name === 'ABORTERROR' ||
      msg.includes('aborted due to timeout') ||
      msg.includes('timed out')
    ) {
      return {
        failureReason: 'REQUEST_TIMEOUT',
        errorCategory: 'PROVIDER_TIMEOUT',
        errorCode: 'PROVIDER_REQUEST_TIMEOUT',
      };
    }

    return {
      failureReason: 'PROVIDER_UNAVAILABLE',
      errorCategory: 'PROVIDER_UNAVAILABLE',
      errorCode: 'PROVIDER_ENDPOINT_UNREACHABLE',
    };
  }

  private roundDuration(value: number): number {
    if (!Number.isFinite(value) || value < 0) return 0;
    return Math.round(value * 100) / 100;
  }
}
