import React from 'react';
import { Server } from 'lucide-react';
import { Badge, Card } from '@kinergy-platform/ui';
import type { AiOperationsHealthSummary } from '../types/ai-operations.types';

export interface ProviderModelHealthSectionProps {
  readonly health: AiOperationsHealthSummary | null;
}

export const ProviderModelHealthSection: React.FC<ProviderModelHealthSectionProps> = ({
  health,
}) => {
  const infra = health?.infrastructure;
  const llmInf = health?.inference?.llm;
  const embedInf = health?.inference?.embedding;

  return (
    <Card
      id="provider-model-health"
      data-testid="section-provider-model-health"
      className="rounded-xl border-border/60 p-4 space-y-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Server className="h-4 w-4 text-primary" aria-hidden="true" />
          <h2 className="text-sm font-semibold">Provider &amp; Model Health</h2>
        </div>
        <Badge variant="outline" className="text-[10px]">
          Overall: {health?.overallStatus ?? 'UNKNOWN'}
        </Badge>
      </div>

      {/* Preserve 5 distinct AI-11.4 states */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3 text-xs">
        <div className="rounded-lg border border-border/50 p-3">
          <p className="text-[11px] text-muted-foreground">1. Ollama Process</p>
          <p className="font-semibold mt-1">{infra?.aiRuntime.ollamaProcessStatus ?? 'UNKNOWN'}</p>
          {infra?.aiRuntime.ollamaProcessRestarted && (
            <p className="text-[10px] text-amber-600 mt-0.5">Process restart detected</p>
          )}
        </div>

        <div className="rounded-lg border border-border/50 p-3">
          <p className="text-[11px] text-muted-foreground">2. Ollama API</p>
          <p className="font-semibold mt-1">{health?.provider.connectivity ?? 'UNKNOWN'}</p>
          <p className="text-[10px] text-muted-foreground mt-0.5 truncate">
            {health?.provider.providerId ?? 'Unavailable'}{' '}
            {health?.provider.version ? `v${health.provider.version}` : ''}
          </p>
        </div>

        <div className="rounded-lg border border-border/50 p-3">
          <p className="text-[11px] text-muted-foreground">3. Models Installed</p>
          <p className="font-semibold mt-1">LLM: {health?.models.llm.availability ?? 'UNKNOWN'}</p>
          <p className="text-[10px] text-muted-foreground mt-0.5">
            Embed: {health?.models.embedding.availability ?? 'UNKNOWN'}
          </p>
        </div>

        <div className="rounded-lg border border-border/50 p-3">
          <p className="text-[11px] text-muted-foreground">4. Models Loaded</p>
          <p className="font-semibold mt-1">LLM: {health?.models.llm.loadedState ?? 'UNKNOWN'}</p>
          <p className="text-[10px] text-muted-foreground mt-0.5">
            Embed: {health?.models.embedding.loadedState ?? 'UNKNOWN'}
          </p>
        </div>

        <div className="rounded-lg border border-border/50 p-3">
          <p className="text-[11px] text-muted-foreground">5. Inference Execution</p>
          <p className="font-semibold mt-1">LLM: {llmInf?.status ?? 'UNKNOWN'}</p>
          <p className="text-[10px] text-muted-foreground mt-0.5">
            Embed: {embedInf?.status ?? 'UNKNOWN'}
            {llmInf?.lastErrorCategory ? ` · ${llmInf.lastErrorCategory}` : ''}
          </p>
        </div>
      </div>

      <dl className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs pt-1 border-t border-border/40">
        <div>
          <dt className="text-muted-foreground">Configured Models</dt>
          <dd className="font-medium mt-0.5 truncate">
            {health?.models.llm.configuredIdentifier ?? 'Unavailable'} /{' '}
            {health?.models.embedding.configuredIdentifier ?? 'Unavailable'}
          </dd>
        </div>
        <div>
          <dt className="text-muted-foreground">Last Successful Check</dt>
          <dd className="font-medium mt-0.5">
            {health?.provider.lastSuccessfulCheckAt
              ? new Date(health.provider.lastSuccessfulCheckAt).toISOString()
              : 'Unavailable'}
          </dd>
        </div>
        <div>
          <dt className="text-muted-foreground">Last Provider Failure Category</dt>
          <dd className="font-medium mt-0.5">{health?.provider.lastFailureCategory ?? 'None'}</dd>
        </div>
      </dl>
    </Card>
  );
};
