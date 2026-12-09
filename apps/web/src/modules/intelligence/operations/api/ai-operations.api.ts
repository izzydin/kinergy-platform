import { httpClient } from '../../../../shared/api/http-client';
import type { AiOperationsOverview, MonitoringWindowOption } from '../types/ai-operations.types';

export interface FetchAiOperationsParams {
  readonly window?: MonitoringWindowOption;
  readonly startAt?: string;
  readonly endAt?: string;
  readonly errorLimit?: number;
}

const WINDOW_MS: Record<MonitoringWindowOption, number> = {
  '15m': 15 * 60 * 1000,
  '1h': 60 * 60 * 1000,
  '24h': 24 * 60 * 60 * 1000,
  '7d': 7 * 24 * 60 * 60 * 1000,
};

export function computeUtcWindowBounds(
  window: MonitoringWindowOption,
  nowMs = Date.now(),
): { readonly startAt: string; readonly endAt: string } {
  return {
    startAt: new Date(nowMs - WINDOW_MS[window]).toISOString(),
    endAt: new Date(nowMs).toISOString(),
  };
}

export async function fetchAiOperationsOverview(
  params: FetchAiOperationsParams = {},
  signal?: AbortSignal,
): Promise<AiOperationsOverview> {
  const window = params.window ?? '1h';
  const bounds =
    params.startAt && params.endAt
      ? { startAt: params.startAt, endAt: params.endAt }
      : computeUtcWindowBounds(window);

  const search = new URLSearchParams();
  search.set('window', window);
  search.set('startAt', bounds.startAt);
  search.set('endAt', bounds.endAt);
  if (params.errorLimit !== undefined) {
    search.set('errorLimit', String(params.errorLimit));
  }

  return httpClient.get<AiOperationsOverview>(
    `/api/v1/ai/monitoring/overview?${search.toString()}`,
    {
      signal,
    },
  );
}
