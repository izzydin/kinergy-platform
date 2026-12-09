export const PROVIDER_HEALTH_CHECKER_PORT = Symbol('ProviderHealthCheckerPort');

export type ProviderConnectivityStatus = 'UNKNOWN' | 'AVAILABLE' | 'UNAVAILABLE' | 'DEGRADED';

export type ProviderOperationalStatus = 'OPERATIONAL' | 'DEGRADED' | 'DISABLED' | 'OFFLINE';

export type ProviderHealthFailureReason =
  | 'NONE'
  | 'CONNECTION_REFUSED'
  | 'DNS_FAILURE'
  | 'CONNECTION_TIMEOUT'
  | 'REQUEST_TIMEOUT'
  | 'HTTP_ERROR'
  | 'INVALID_RESPONSE'
  | 'PROVIDER_DISABLED'
  | 'PROVIDER_NOT_CONFIGURED'
  | 'INVALID_CONFIGURATION'
  | 'PROVIDER_UNAVAILABLE';

export interface ProviderDiscoveredModelSummary {
  readonly name: string;
  readonly model: string;
  readonly digest?: string | null;
  readonly sizeBytes?: number | null;
  readonly format?: string | null;
  readonly family?: string | null;
}

export interface ProviderHealthSnapshot {
  readonly providerId: string;
  readonly providerType: 'ollama' | 'mock';
  readonly connectivity: ProviderConnectivityStatus;
  readonly providerVersion: string | null;
  readonly lastSuccessfulCheckAt: string | null;
  readonly lastFailedCheckAt: string | null;
  readonly errorCategory: string | null;
  readonly errorCode: string | null;
  readonly failureReason: ProviderHealthFailureReason;
  readonly checkDurationMs: number;
  readonly checkedAt: string;
  readonly operationalStatus: ProviderOperationalStatus;
  readonly cached: boolean;
  readonly discoveredModels?: readonly ProviderDiscoveredModelSummary[];
}

export interface IProviderHealthCheckerPort {
  checkConnectivity(signal?: AbortSignal): Promise<ProviderHealthSnapshot>;
}
