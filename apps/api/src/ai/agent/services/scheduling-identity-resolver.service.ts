import { Injectable } from '@nestjs/common';
import {
  EntityResolutionOutcome,
  MAX_RESOLUTION_CANDIDATES,
  ResolvedCandidateSummary,
} from '../contracts/scheduling-resolution.contract';
import type { TrustedGraphExecutionContext } from '../ports/langgraph-execution.port';
import type {
  ClientLookupSummary,
  ProfessionalLookupSummary,
} from '../ports/scheduling-identity-lookup.port';
import type { ValidatedEntityReference } from '../state/scheduling-agent-state.types';
import { SchedulingToolBoundaryService } from './scheduling-tool-boundary.service';

/**
 * Resolves extracted client and professional name candidates through SchedulingToolBoundaryService.
 * Never auto-selects from multiple matches, never fabricates IDs, and invalidates stale
 * canonical references when the user changes or corrects the mentioned name.
 */
@Injectable()
export class SchedulingIdentityResolverService {
  constructor(private readonly toolBoundary: SchedulingToolBoundaryService) {}

  public invalidateIfNameChanged(
    priorRef: ValidatedEntityReference | null,
    latestName: string | null,
  ): ValidatedEntityReference | null {
    if (!priorRef) {
      return null;
    }
    if (!latestName) {
      return null;
    }
    const normalizedPrior = priorRef.displayLabel.trim().toLowerCase();
    const normalizedLatest = latestName.trim().toLowerCase();
    return normalizedPrior === normalizedLatest ? priorRef : null;
  }

  public async resolveClient(params: {
    readonly clientName: string;
    readonly trustedContext: TrustedGraphExecutionContext;
    readonly nowIso?: string;
  }): Promise<EntityResolutionOutcome> {
    const query = params.clientName.trim();
    const res = await this.toolBoundary.invoke<{
      items: readonly ClientLookupSummary[];
      total: number;
    }>({
      toolName: 'search_clients',
      rawArguments: { query, limit: MAX_RESOLUTION_CANDIDATES },
      trustedContext: params.trustedContext,
    });

    if (!res.ok) {
      return {
        status: res.errorCode === 'TOOL_UNAUTHORIZED' ? 'ACCESS_DENIED' : 'LOOKUP_FAILED',
        queryText: query,
        resolvedRef: null,
        candidates: [],
        message: res.message,
      };
    }

    const candidates: ResolvedCandidateSummary[] = res.data.items
      .slice(0, MAX_RESOLUTION_CANDIDATES)
      .map((c) => ({
        id: c.id,
        displayLabel: c.fullName,
        detailLabel: c.status,
      }));

    return this.classifyCandidates(query, candidates, 'client', params.nowIso);
  }

  public async resolveProfessional(params: {
    readonly professionalName: string;
    readonly trustedContext: TrustedGraphExecutionContext;
    readonly nowIso?: string;
  }): Promise<EntityResolutionOutcome> {
    const query = params.professionalName.trim();
    const res = await this.toolBoundary.invoke<{
      items: readonly ProfessionalLookupSummary[];
      total: number;
    }>({
      toolName: 'search_professionals',
      rawArguments: { query, limit: MAX_RESOLUTION_CANDIDATES },
      trustedContext: params.trustedContext,
    });

    if (!res.ok) {
      return {
        status: res.errorCode === 'TOOL_UNAUTHORIZED' ? 'ACCESS_DENIED' : 'LOOKUP_FAILED',
        queryText: query,
        resolvedRef: null,
        candidates: [],
        message: res.message,
      };
    }

    const candidates: ResolvedCandidateSummary[] = res.data.items
      .slice(0, MAX_RESOLUTION_CANDIDATES)
      .map((p) => ({
        id: p.id,
        displayLabel: p.displayName,
        detailLabel: p.role,
      }));

    return this.classifyCandidates(query, candidates, 'professional', params.nowIso);
  }

  private classifyCandidates(
    query: string,
    candidates: readonly ResolvedCandidateSummary[],
    entityKind: 'client' | 'professional',
    nowIso?: string,
  ): EntityResolutionOutcome {
    if (candidates.length === 0) {
      return {
        status: 'NO_MATCH',
        queryText: query,
        resolvedRef: null,
        candidates: [],
        message: `No active ${entityKind} matched '${query}'. Please verify or correct the name.`,
      };
    }

    if (candidates.length === 1) {
      const only = candidates[0]!;
      return {
        status: 'UNIQUE_MATCH',
        queryText: query,
        resolvedRef: {
          id: only.id,
          displayLabel: only.displayLabel,
          validatedAtIso: nowIso ?? new Date().toISOString(),
        },
        candidates,
        message: `Resolved ${entityKind} '${only.displayLabel}'.`,
      };
    }

    return {
      status: 'MULTIPLE_MATCHES',
      queryText: query,
      resolvedRef: null,
      candidates,
      message: `Multiple ${entityKind}s matched '${query}'. Please specify which one you mean.`,
    };
  }
}
