export const MODEL_INVENTORY_PORT = Symbol('ModelInventoryPort');

export type ModelRole = 'LLM' | 'EMBEDDING';

export type ModelAvailabilityStatus =
  'UNKNOWN' | 'AVAILABLE' | 'MISSING' | 'UNAVAILABLE' | 'DEGRADED';

export type ModelLoadedState = 'LOADED' | 'UNLOADED' | 'UNKNOWN' | 'UNSUPPORTED';

export interface ModelInventoryEntry {
  readonly name: string;
  readonly identifier: string;
  readonly tag: string | null;
  readonly digest: string | null;
  readonly sizeBytes: number | null;
  readonly format: string | null;
  readonly family: string | null;
  readonly parameterSize: string | null;
  readonly quantizationLevel: string | null;
  readonly installed: true;
}

export interface ModelInventorySnapshot {
  readonly providerId: string;
  readonly providerType: 'ollama' | 'mock';
  readonly status: 'SUCCESS' | 'UNAVAILABLE' | 'INVALID_RESPONSE' | 'DISABLED';
  readonly models: readonly ModelInventoryEntry[];
  readonly verifiedAt: string;
  readonly errorCategory: string | null;
  readonly errorCode: string | null;
  readonly cached: boolean;
}

export interface ModelHealthSnapshot {
  readonly provider: 'ollama' | 'mock';
  readonly role: ModelRole;
  readonly configuredIdentifier: string;
  readonly actualProviderIdentifier: string | null;
  readonly tag: string | null;
  readonly digest: string | null;
  readonly versionOrRevision: string | null;
  readonly sizeBytes: number | null;
  readonly format: string | null;
  readonly family: string | null;
  readonly availability: ModelAvailabilityStatus;
  readonly loadedState: ModelLoadedState;
  readonly lastSuccessfulVerificationAt: string | null;
  readonly lastFailureCategory: string | null;
  readonly verifiedAt: string;
  readonly digestChanged: boolean;
}

export interface IModelInventoryPort {
  discoverInstalledModels(
    signal?: AbortSignal,
    options?: { readonly forceRefresh?: boolean },
  ): Promise<ModelInventorySnapshot>;
}
