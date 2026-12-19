import type { TrustedGraphExecutionContext } from '../ports/langgraph-execution.port';

export const SCHEDULING_CLIENT_LOOKUP_PORT = Symbol('ISchedulingClientLookupPort');
export const SCHEDULING_PROFESSIONAL_LOOKUP_PORT = Symbol('ISchedulingProfessionalLookupPort');

export interface ClientLookupSummary {
  readonly id: string;
  readonly fullName: string;
  readonly status: string;
}

export interface ProfessionalLookupSummary {
  readonly id: string;
  readonly displayName: string;
  readonly role: string;
}

export interface ISchedulingClientLookupPort {
  searchClients(params: {
    readonly query: string;
    readonly limit: number;
    readonly trustedContext: TrustedGraphExecutionContext;
  }): Promise<{ readonly items: readonly ClientLookupSummary[]; readonly total: number }>;

  getClientById(params: {
    readonly clientId: string;
    readonly trustedContext: TrustedGraphExecutionContext;
  }): Promise<ClientLookupSummary | null>;
}

export interface ISchedulingProfessionalLookupPort {
  searchProfessionals(params: {
    readonly query: string;
    readonly limit: number;
    readonly trustedContext: TrustedGraphExecutionContext;
  }): Promise<{ readonly items: readonly ProfessionalLookupSummary[]; readonly total: number }>;

  getProfessionalById(params: {
    readonly professionalId: string;
    readonly trustedContext: TrustedGraphExecutionContext;
  }): Promise<ProfessionalLookupSummary | null>;
}
