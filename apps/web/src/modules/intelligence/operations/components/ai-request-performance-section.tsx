import React from 'react';
import { Activity } from 'lucide-react';
import { Badge, Card } from '@kinergy-platform/ui';
import type { AiOperationsRequestSummary } from '../types/ai-operations.types';

export interface AiRequestPerformanceSectionProps {
  readonly data: AiOperationsRequestSummary;
}

export const AiRequestPerformanceSection: React.FC<AiRequestPerformanceSectionProps> = ({
  data,
}) => {
  const maxBucket = Math.max(1, ...data.durationBuckets.map((b) => b.count));

  return (
    <Card
      id="ai-request-performance-detail"
      data-testid="section-ai-request-performance"
      className="rounded-xl border-border/60 p-4 space-y-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Activity className="h-4 w-4 text-primary" aria-hidden="true" />
          <h2 className="text-sm font-semibold">AI Request Performance</h2>
        </div>
        <div className="flex items-center gap-2">
          <Badge variant="outline" className="text-[10px]">
            Scope: {data.scope}
          </Badge>
          <Badge variant="outline" className="text-[10px]">
            {data.availability}
          </Badge>
        </div>
      </div>

      <dl className="grid grid-cols-2 sm:grid-cols-5 gap-3 text-xs">
        <div>
          <dt className="text-muted-foreground">Total Requests</dt>
          <dd className="font-semibold mt-0.5">
            {data.totalRequests !== null ? `${data.totalRequests} requests` : 'Unavailable'}
          </dd>
        </div>
        <div>
          <dt className="text-muted-foreground">Succeeded</dt>
          <dd className="font-semibold mt-0.5">
            {data.successfulRequests !== null
              ? `${data.successfulRequests} requests`
              : 'Unavailable'}
          </dd>
        </div>
        <div>
          <dt className="text-muted-foreground">Failed</dt>
          <dd className="font-semibold mt-0.5">
            {data.failedRequests !== null ? `${data.failedRequests} failures` : 'Unavailable'}
          </dd>
        </div>
        <div>
          <dt className="text-muted-foreground">Failure Rate</dt>
          <dd className="font-semibold mt-0.5">
            {data.failureRatePercent !== null ? `${data.failureRatePercent}%` : 'Unavailable'}
          </dd>
        </div>
        <div>
          <dt className="text-muted-foreground">Avg Request Duration</dt>
          <dd className="font-semibold mt-0.5">
            {data.averageDurationMs !== null ? `${data.averageDurationMs} ms` : 'Unavailable'}
          </dd>
        </div>
      </dl>

      {data.durationBuckets.length > 0 && (
        <div className="space-y-1.5">
          <p className="text-[11px] font-medium text-muted-foreground">
            Cumulative Latency Bucket Distribution (ms)
          </p>
          <div className="grid grid-cols-2 sm:grid-cols-4 md:grid-cols-6 gap-2">
            {data.durationBuckets.slice(0, 6).map((b) => (
              <div key={b.le} className="rounded-md border border-border/50 p-2 text-[11px]">
                <div className="flex items-center justify-between">
                  <span className="text-muted-foreground">&le; {b.le} ms</span>
                  <span className="font-semibold">{b.count}</span>
                </div>
                <div className="mt-1 h-1.5 w-full rounded bg-muted overflow-hidden">
                  <div
                    className="h-full bg-primary"
                    style={{ width: `${Math.round((b.count / maxBucket) * 100)}%` }}
                  />
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      <p className="text-[11px] text-muted-foreground">
        Request volume over time: <strong>Unsupported</strong> in current process-local metrics
        registry (cumulative counts only).
      </p>
    </Card>
  );
};
