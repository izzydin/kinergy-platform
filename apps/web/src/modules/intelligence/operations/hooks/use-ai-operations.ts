import { useQuery } from '@tanstack/react-query';
import { fetchAiOperationsOverview } from '../api/ai-operations.api';
import type { AiOperationsOverview, MonitoringWindowOption } from '../types/ai-operations.types';

export const aiOperationsQueryKeys = {
  all: ['ai', 'operations'] as const,
  overview: (window: MonitoringWindowOption) => ['ai', 'operations', 'overview', window] as const,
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
