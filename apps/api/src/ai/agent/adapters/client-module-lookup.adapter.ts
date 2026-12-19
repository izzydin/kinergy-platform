import { Inject, Injectable, Optional } from '@nestjs/common';
import { CLIENT_FACADE_TOKEN, IClientFacade } from '@kinergy-platform/client-domain';
import type { TrustedGraphExecutionContext } from '../ports/langgraph-execution.port';
import type {
  ClientLookupSummary,
  ISchedulingClientLookupPort,
} from '../ports/scheduling-identity-lookup.port';

/**
 * Application-layer adapter bridging ISchedulingClientLookupPort to ClientModule's IClientFacade.
 * Strips unnecessary PII (email, phone, referenceNumber) and filters to ACTIVE clients.
 *
 * Note: Client schema in prisma/schema.prisma does not currently carry a tenantId column;
 * trustedContext.tenantId is accepted at this boundary for forward compatibility.
 */
@Injectable()
export class ClientModuleLookupAdapter implements ISchedulingClientLookupPort {
  constructor(
    @Optional()
    @Inject(CLIENT_FACADE_TOKEN)
    private readonly clientFacade?: IClientFacade,
  ) {}

  public async searchClients(params: {
    readonly query: string;
    readonly limit: number;
    readonly trustedContext: TrustedGraphExecutionContext;
  }): Promise<{ readonly items: readonly ClientLookupSummary[]; readonly total: number }> {
    if (!this.clientFacade) {
      throw new Error('Client facade (IClientFacade) is not configured for client lookup.');
    }

    const boundedLimit = Math.max(1, Math.min(20, params.limit));
    const matches = await this.clientFacade.searchClientsSummary(params.query, boundedLimit);

    const active = matches
      .filter((c) => c.status === 'ACTIVE')
      .slice(0, boundedLimit)
      .map((c) => ({
        id: c.id,
        fullName: c.fullName,
        status: c.status,
      }));

    return {
      items: active,
      total: active.length,
    };
  }

  public async getClientById(params: {
    readonly clientId: string;
    readonly trustedContext: TrustedGraphExecutionContext;
  }): Promise<ClientLookupSummary | null> {
    if (!this.clientFacade) {
      throw new Error('Client facade (IClientFacade) is not configured for client lookup.');
    }

    const summary = await this.clientFacade.getClientSummary(params.clientId);
    if (!summary || summary.status !== 'ACTIVE') {
      return null;
    }

    return {
      id: summary.id,
      fullName: summary.fullName,
      status: summary.status,
    };
  }
}
