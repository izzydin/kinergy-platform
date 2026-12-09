import React from 'react';
import { Cpu } from 'lucide-react';
import { Badge, Card } from '@kinergy-platform/ui';
import type { AiOperationsHealthSummary } from '../types/ai-operations.types';

export interface InfrastructureGpuSectionProps {
  readonly health: AiOperationsHealthSummary | null;
}

function formatGiB(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined) return 'Unavailable';
  return `${(bytes / 1024 ** 3).toFixed(2)} GiB`;
}

export const InfrastructureGpuSection: React.FC<InfrastructureGpuSectionProps> = ({ health }) => {
  const infra = health?.infrastructure;
  const sysScope = health?.resources?.system?.scope ?? 'HOST';
  const gpus = infra?.compute.gpus ?? [];
  const volumes = infra?.storage.volumes ?? [];
  const services = infra?.containers.services ?? [];
  const bottlenecks = infra?.pressure?.bottlenecks ?? [];

  return (
    <Card
      id="infrastructure-gpu-health"
      data-testid="section-infrastructure-gpu"
      className="rounded-xl border-border/60 p-4 space-y-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Cpu className="h-4 w-4 text-primary" aria-hidden="true" />
          <h2 className="text-sm font-semibold">GPU &amp; Infrastructure Health</h2>
        </div>
        <div className="flex items-center gap-2">
          <Badge variant="outline" className="text-[10px]">
            Memory Scope: {sysScope}
          </Badge>
          <Badge variant="outline" className="text-[10px]">
            Infra: {infra?.overallStatus ?? 'UNKNOWN'}
          </Badge>
        </div>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-3 gap-4 text-xs">
        {/* GPU */}
        <div className="rounded-lg border border-border/50 p-3 space-y-1.5">
          <div className="flex items-center justify-between">
            <span className="font-medium">NVIDIA GPU (Device-Wide)</span>
            <Badge variant="outline" className="text-[10px]">
              {infra?.compute.gpuStatus ?? 'UNKNOWN'}
            </Badge>
          </div>
          {gpus.length === 0 ? (
            <p className="text-muted-foreground">
              {infra?.compute.gpuStatus === 'UNSUPPORTED'
                ? 'GPU telemetry unsupported in this environment.'
                : 'No GPU device telemetry available.'}
            </p>
          ) : (
            gpus.map((gpu, idx) => (
              <div key={`${gpu.deviceName}-${idx}`} className="space-y-0.5">
                <p className="font-semibold truncate">{gpu.deviceName}</p>
                <p className="text-muted-foreground">
                  Util: {gpu.utilizationPercent ?? '—'}% · VRAM: {formatGiB(gpu.memoryUsedBytes)} /{' '}
                  {formatGiB(gpu.memoryTotalBytes)} ({gpu.memoryUtilizationPercent ?? '—'}%)
                </p>
              </div>
            ))
          )}
          <p className="text-[10px] text-muted-foreground">
            Periodic device-wide snapshot (not per-request GPU attribution).
          </p>
        </div>

        {/* Compute & Storage */}
        <div className="rounded-lg border border-border/50 p-3 space-y-1.5">
          <div className="flex items-center justify-between">
            <span className="font-medium">Compute &amp; Storage</span>
            <Badge variant="outline" className="text-[10px]">
              Pressure: {infra?.pressure?.overallPressure ?? 'UNKNOWN'}
            </Badge>
          </div>
          <p className="text-muted-foreground">
            CPU ({sysScope}):{' '}
            <strong className="text-foreground">
              {infra?.compute.cpuUtilizationPercent !== null &&
              infra?.compute.cpuUtilizationPercent !== undefined
                ? `${infra.compute.cpuUtilizationPercent}%`
                : 'Unavailable'}
            </strong>
          </p>
          <p className="text-muted-foreground">
            Memory ({sysScope}):{' '}
            <strong className="text-foreground">
              {infra?.compute.systemMemoryUtilizationPercent !== null &&
              infra?.compute.systemMemoryUtilizationPercent !== undefined
                ? `${infra.compute.systemMemoryUtilizationPercent}%`
                : 'Unavailable'}
            </strong>
          </p>
          {volumes.length > 0 ? (
            volumes.map((v) => (
              <p key={v.mountScope} className="text-muted-foreground">
                Disk ({v.mountScope}):{' '}
                <strong className="text-foreground">
                  {v.utilizationPercent !== null ? `${v.utilizationPercent}%` : 'Unavailable'}
                </strong>
              </p>
            ))
          ) : (
            <p className="text-muted-foreground">Disk: {infra?.storage.status ?? 'UNKNOWN'}</p>
          )}
        </div>

        {/* PostgreSQL & pgvector */}
        <div className="rounded-lg border border-border/50 p-3 space-y-1.5">
          <div className="flex items-center justify-between">
            <span className="font-medium">PostgreSQL &amp; pgvector</span>
            <Badge variant="outline" className="text-[10px]">
              {infra?.database.postgresStatus ?? 'UNKNOWN'}
            </Badge>
          </div>
          <p className="text-muted-foreground">
            Reachable:{' '}
            <strong className="text-foreground">
              {infra?.database.reachable === null || infra?.database.reachable === undefined
                ? 'Unknown'
                : infra.database.reachable
                  ? 'Yes'
                  : 'No'}
            </strong>{' '}
            {infra?.database.latencyMs !== null && infra?.database.latencyMs !== undefined
              ? `(${infra.database.latencyMs} ms)`
              : ''}
          </p>
          <p className="text-muted-foreground">
            pgvector:{' '}
            <strong className="text-foreground">
              {infra?.database.pgvectorStatus ?? 'UNKNOWN'}
            </strong>
            {infra?.database.extensionVersion ? ` v${infra.database.extensionVersion}` : ''}
          </p>
          <p className="text-muted-foreground">
            Pool:{' '}
            {infra?.database.poolExhausted
              ? 'EXHAUSTED'
              : infra?.database.activeConnections !== null &&
                  infra?.database.activeConnections !== undefined
                ? `${infra.database.activeConnections} active / ${infra.database.idleConnections ?? 0} idle`
                : 'Unavailable'}
          </p>
        </div>
      </div>

      {/* Docker Services */}
      <div className="space-y-1.5 text-xs">
        <div className="flex items-center justify-between">
          <span className="font-medium">Docker Services</span>
          <Badge variant="outline" className="text-[10px]">
            {infra?.containers.status ?? 'UNKNOWN'}
            {infra?.containers.reason ? ` (${infra.containers.reason})` : ''}
          </Badge>
        </div>
        {services.length > 0 && (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2">
            {services.map((svc) => (
              <div key={svc.service} className="rounded-md border border-border/50 px-2.5 py-2">
                <p className="font-semibold uppercase text-[11px]">{svc.service}</p>
                <p className="text-muted-foreground text-[11px]">
                  Run: {svc.runningState} · Health: {svc.healthState}
                </p>
              </div>
            ))}
          </div>
        )}
      </div>

      {bottlenecks.length > 0 && (
        <div className="space-y-1.5 text-xs">
          <p className="font-medium">Active Bottleneck Findings</p>
          <div className="space-y-1">
            {bottlenecks.map((b, idx) => (
              <div
                key={`${b.category}-${idx}`}
                className="rounded-md border border-amber-500/40 bg-amber-500/5 px-2.5 py-1.5 flex items-center justify-between gap-2"
              >
                <span>
                  <strong>[{b.confidence}]</strong> {b.category}: {b.summary}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}
    </Card>
  );
};
