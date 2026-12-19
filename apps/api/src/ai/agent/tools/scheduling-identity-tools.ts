import { Inject, Injectable } from '@nestjs/common';
import {
  ISchedulingToolHandler,
  SchedulingToolDefinition,
  clientSummaryOutputSchema,
  getClientByIdToolInputSchema,
  getProfessionalByIdToolInputSchema,
  professionalSummaryOutputSchema,
  searchClientsToolInputSchema,
  searchClientsToolOutputSchema,
  searchProfessionalsToolInputSchema,
  searchProfessionalsToolOutputSchema,
} from '../contracts/scheduling-tool.contract';
import type { TrustedGraphExecutionContext } from '../ports/langgraph-execution.port';
import {
  ClientLookupSummary,
  ISchedulingClientLookupPort,
  ISchedulingProfessionalLookupPort,
  ProfessionalLookupSummary,
  SCHEDULING_CLIENT_LOOKUP_PORT,
  SCHEDULING_PROFESSIONAL_LOOKUP_PORT,
} from '../ports/scheduling-identity-lookup.port';

@Injectable()
export class SearchClientsToolHandler implements ISchedulingToolHandler<
  { query: string; limit?: number },
  { items: readonly ClientLookupSummary[]; total: number }
> {
  public readonly definition: SchedulingToolDefinition<
    { query: string; limit?: number },
    { items: readonly ClientLookupSummary[]; total: number }
  > = {
    name: 'search_clients',
    description: 'Search authorized active clients by name.',
    accessMode: 'READ_ONLY',
    requiredPermissions: ['clients.read'],
    requiresConfirmation: false,
    inputSchema: searchClientsToolInputSchema,
    outputSchema: searchClientsToolOutputSchema,
  };

  constructor(
    @Inject(SCHEDULING_CLIENT_LOOKUP_PORT)
    private readonly clientLookup: ISchedulingClientLookupPort,
  ) {}

  public async execute(
    input: { query: string; limit?: number },
    trustedContext: TrustedGraphExecutionContext,
  ): Promise<{ items: readonly ClientLookupSummary[]; total: number }> {
    return this.clientLookup.searchClients({
      query: input.query,
      limit: input.limit ?? 5,
      trustedContext,
    });
  }
}

@Injectable()
export class GetClientByIdToolHandler implements ISchedulingToolHandler<
  { clientId: string },
  ClientLookupSummary
> {
  public readonly definition: SchedulingToolDefinition<{ clientId: string }, ClientLookupSummary> =
    {
      name: 'get_client_by_id',
      description: 'Retrieve an authorized active client by canonical ID.',
      accessMode: 'READ_ONLY',
      requiredPermissions: ['clients.read'],
      requiresConfirmation: false,
      inputSchema: getClientByIdToolInputSchema,
      outputSchema: clientSummaryOutputSchema,
    };

  constructor(
    @Inject(SCHEDULING_CLIENT_LOOKUP_PORT)
    private readonly clientLookup: ISchedulingClientLookupPort,
  ) {}

  public async execute(
    input: { clientId: string },
    trustedContext: TrustedGraphExecutionContext,
  ): Promise<ClientLookupSummary> {
    const found = await this.clientLookup.getClientById({
      clientId: input.clientId,
      trustedContext,
    });
    if (!found) {
      throw new Error(`Client '${input.clientId}' was not found within authorized scope.`);
    }
    return found;
  }
}

@Injectable()
export class SearchProfessionalsToolHandler implements ISchedulingToolHandler<
  { query: string; limit?: number },
  { items: readonly ProfessionalLookupSummary[]; total: number }
> {
  public readonly definition: SchedulingToolDefinition<
    { query: string; limit?: number },
    { items: readonly ProfessionalLookupSummary[]; total: number }
  > = {
    name: 'search_professionals',
    description: 'Search authorized active kinesiology professionals within the current tenant.',
    accessMode: 'READ_ONLY',
    requiredPermissions: ['appointments.read'],
    requiresConfirmation: false,
    inputSchema: searchProfessionalsToolInputSchema,
    outputSchema: searchProfessionalsToolOutputSchema,
  };

  constructor(
    @Inject(SCHEDULING_PROFESSIONAL_LOOKUP_PORT)
    private readonly professionalLookup: ISchedulingProfessionalLookupPort,
  ) {}

  public async execute(
    input: { query: string; limit?: number },
    trustedContext: TrustedGraphExecutionContext,
  ): Promise<{ items: readonly ProfessionalLookupSummary[]; total: number }> {
    return this.professionalLookup.searchProfessionals({
      query: input.query,
      limit: input.limit ?? 5,
      trustedContext,
    });
  }
}

@Injectable()
export class GetProfessionalByIdToolHandler implements ISchedulingToolHandler<
  { professionalId: string },
  ProfessionalLookupSummary
> {
  public readonly definition: SchedulingToolDefinition<
    { professionalId: string },
    ProfessionalLookupSummary
  > = {
    name: 'get_professional_by_id',
    description:
      'Retrieve an authorized active professional by canonical ID within current tenant.',
    accessMode: 'READ_ONLY',
    requiredPermissions: ['appointments.read'],
    requiresConfirmation: false,
    inputSchema: getProfessionalByIdToolInputSchema,
    outputSchema: professionalSummaryOutputSchema,
  };

  constructor(
    @Inject(SCHEDULING_PROFESSIONAL_LOOKUP_PORT)
    private readonly professionalLookup: ISchedulingProfessionalLookupPort,
  ) {}

  public async execute(
    input: { professionalId: string },
    trustedContext: TrustedGraphExecutionContext,
  ): Promise<ProfessionalLookupSummary> {
    const found = await this.professionalLookup.getProfessionalById({
      professionalId: input.professionalId,
      trustedContext,
    });
    if (!found) {
      throw new Error(
        `Professional '${input.professionalId}' was not found within authorized tenant scope.`,
      );
    }
    return found;
  }
}
