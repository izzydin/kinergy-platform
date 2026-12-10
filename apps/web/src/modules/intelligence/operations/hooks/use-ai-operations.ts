import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  acknowledgeAiAlert,
  fetchAiAlertDetail,
  fetchAiAlertsOverview,
  fetchAiOperationsOverview,
} from '../api/ai-operations.api';
import type {
  AiAlertDetail,
  AiAlertsOverview,
  AiOperationsOverview,
  MonitoringWindowOption,
} from '../types/ai-operations.types';

export const aiOperationsQueryKeys = {
  all: ['ai', 'operations'] as const,
  overview: (window: MonitoringWindowOption) => ['ai', 'operations', 'overview', window] as const,
  alerts: (window: MonitoringWindowOption) => ['ai', 'operations', 'alerts', window] as const,
  alertDetail: (alertId: string) => ['ai', 'operations', 'alert-detail', alertId] as const,
};

export interface UseAiOperationsOptions {
  readonly window?: MonitoringWindowOption;
  readonly refetchIntervalMs?: number | false;
  readonly enabled?: boolean;
}

export function useAiOperationsOverview(options: UseAiOperationsOptions = {}) {
  const window = options.window ?? '1h';
  return useQuery<AiOperationsOverview, Error>({
    queryKey: aiOperationsQueryKeys.overview(window),
    queryFn: ({ signal }) => fetchAiOperationsOverview({ window, errorLimit: 20 }, signal),
    enabled: options.enabled ?? true,
    refetchInterval: options.refetchIntervalMs ?? 30_000,
    refetchIntervalInBackground: false,
    staleTime: 10_000,
  });
}

export function useAiAlertsOverview(options: UseAiOperationsOptions = {}) {
  const window = options.window ?? '1h';
  return useQuery<AiAlertsOverview, Error>({
    queryKey: aiOperationsQueryKeys.alerts(window),
    queryFn: ({ signal }) => fetchAiAlertsOverview(window, signal),
    enabled: options.enabled ?? true,
    refetchInterval: options.refetchIntervalMs ?? 30_000,
    refetchIntervalInBackground: false,
    staleTime: 10_000,
  });
}

export function useAiAlertDetail(alertId: string | null, enabled = true) {
  return useQuery<AiAlertDetail, Error>({
    queryKey: aiOperationsQueryKeys.alertDetail(alertId ?? 'none'),
    queryFn: ({ signal }) => fetchAiAlertDetail(alertId!, signal),
    enabled: enabled && Boolean(alertId),
    staleTime: 5_000,
  });
}

export function useAcknowledgeAiAlert() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ alertId, note }: { readonly alertId: string; readonly note?: string }) =>
      acknowledgeAiAlert(alertId, note),
    onSuccess: async (_data, variables) => {
      await queryClient.invalidateQueries({ queryKey: aiOperationsQueryKeys.all });
      await queryClient.invalidateQueries({
        queryKey: aiOperationsQueryKeys.alertDetail(variables.alertId),
      });
    },
  });
}
