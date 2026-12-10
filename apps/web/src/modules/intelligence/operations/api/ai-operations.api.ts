import { httpClient } from '../../../../shared/api/http-client';
import type {
  AiAlertDetail,
  AiAlertsOverview,
  AiOperationsOverview,
  MonitoringWindowOption,
} from '../types/ai-operations.types';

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

export async function fetchAiAlertsOverview(
  window: MonitoringWindowOption = '1h',
  signal?: AbortSignal,
): Promise<AiAlertsOverview> {
  const bounds = computeUtcWindowBounds(window);
  const search = new URLSearchParams({
    startAt: bounds.startAt,
    endAt: bounds.endAt,
  });
  return httpClient.get<AiAlertsOverview>(`/api/v1/ai/monitoring/alerts?${search.toString()}`, {
    signal,
  });
}

export async function fetchAiAlertDetail(
  alertId: string,
  signal?: AbortSignal,
): Promise<AiAlertDetail> {
  return httpClient.get<AiAlertDetail>(`/api/v1/ai/monitoring/alerts/${alertId}`, { signal });
}

export async function acknowledgeAiAlert(
  alertId: string,
  note?: string,
): Promise<{
  readonly previousState: string;
  readonly newState: string;
  readonly alreadyAcknowledged: boolean;
}> {
  return httpClient.post(`/api/v1/ai/monitoring/alerts/${alertId}/acknowledge`, { note });
}
