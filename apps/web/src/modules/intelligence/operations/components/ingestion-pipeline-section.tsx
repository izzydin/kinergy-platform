import React from 'react';
import { Database } from 'lucide-react';
import { Badge, Card } from '@kinergy-platform/ui';
import type { AiOperationsIngestionSummary } from '../types/ai-operations.types';

export interface IngestionPipelineSectionProps {
  readonly data: AiOperationsIngestionSummary;
}

function fmt(value: number | null | undefined, unit: string): string {
  if (value === null || value === undefined) return 'Unavailable';
  return `${value.toLocaleString('en-US')} ${unit}`;
}

export const IngestionPipelineSection: React.FC<IngestionPipelineSectionProps> = ({ data }) => {
  const stageEntries = Object.entries(data.stageDurationsMs);

  return (
    <Card
      id="ingestion-pipeline"
      data-testid="section-ingestion-pipeline"
      className="rounded-xl border-border/60 p-4 space-y-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Database className="h-4 w-4 text-primary" aria-hidden="true" />
          <h2 className="text-sm font-semibold">Ingestion Pipeline Health</h2>
        </div>
        <div className="flex items-center gap-2">
          <Badge variant="outline" className="text-[10px]">
            Window: {data.window}
          </Badge>
          <Badge variant="outline" className="text-[10px]">
            {data.availability}
          </Badge>
        </div>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <div className="space-y-2">
          <p className="text-[11px] font-medium text-muted-foreground uppercase tracking-wide">
            Current Queue State (Live DB)
          </p>
          <dl className="grid grid-cols-2 gap-3 text-xs">
            <div>
              <dt className="text-muted-foreground">Pending Jobs</dt>
              <dd className="font-semibold mt-0.5">{fmt(data.pendingJobs, 'jobs')}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">Active Jobs</dt>
              <dd className="font-semibold mt-0.5">{fmt(data.activeJobs, 'jobs')}</dd>
            </div>
          </dl>
        </div>

        <div className="space-y-2">
          <p className="text-[11px] font-medium text-muted-foreground uppercase tracking-wide">
            Windowed Volume ({data.window})
          </p>
          <dl className="grid grid-cols-2 sm:grid-cols-3 gap-3 text-xs">
            <div>
              <dt className="text-muted-foreground">Uploaded Docs</dt>
              <dd className="font-semibold mt-0.5">{fmt(data.uploadedDocuments, 'docs')}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">Indexed Docs</dt>
              <dd className="font-semibold mt-0.5">{fmt(data.indexedDocuments, 'docs')}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">Failed Jobs</dt>
              <dd className="font-semibold mt-0.5">{fmt(data.failedJobs, 'jobs')}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">Retry Attempts</dt>
              <dd className="font-semibold mt-0.5">{fmt(data.retryAttempts, 'retries')}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">Throughput</dt>
              <dd className="font-semibold mt-0.5">{fmt(data.throughputPerHour, 'docs/hr')}</dd>
            </div>
          </dl>
        </div>
      </div>

      {stageEntries.length > 0 && (
        <div className="space-y-1.5">
          <p className="text-[11px] font-medium text-muted-foreground">
            Processing Stage Durations (Process-Local Averages)
          </p>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs">
            {stageEntries.map(([stage, stats]) => (
              <div key={stage} className="rounded-md border border-border/50 px-2.5 py-2">
                <p className="text-[11px] text-muted-foreground">{stage}</p>
                <p className="font-semibold mt-0.5">
                  {stats.averageMs !== null ? `${stats.averageMs} ms` : 'Unavailable'} (
                  {stats.count})
                </p>
              </div>
            ))}
          </div>
        </div>
      )}
    </Card>
  );
};
