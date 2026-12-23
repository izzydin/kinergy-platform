import { Injectable, Optional } from '@nestjs/common';
import { UserStatus } from '../../../platform/identity/domain';
import { SearchUsersUseCase } from '../../../platform/identity/use-cases';
import type { TrustedGraphExecutionContext } from '../ports/langgraph-execution.port';
import type {
  ISchedulingProfessionalLookupPort,
  ProfessionalLookupSummary,
} from '../ports/scheduling-identity-lookup.port';

const PROFESSIONAL_ROLES = ['Therapist', 'Trainer', 'THERAPIST', 'TRAINER'] as const;

function stripDiacritics(value: string): string {
  return value.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

function formatDisplayNameFromEmail(email: string): string {
  const local = email.trim().split('@')[0] ?? '';
  return local
    .split(/[._-]+/)
    .filter((part) => part.length > 0)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

/**
 * Application-layer adapter bridging ISchedulingProfessionalLookupPort to Identity's SearchUsersUseCase.
 * Enforces strict tenantId isolation, ACTIVE status, professional role filtering, and PII stripping.
 */
@Injectable()
export class IdentityProfessionalLookupAdapter implements ISchedulingProfessionalLookupPort {
  constructor(
    @Optional()
    private readonly searchUsersUseCase?: SearchUsersUseCase,
  ) {}

  public async searchProfessionals(params: {
    readonly query: string;
    readonly limit: number;
    readonly trustedContext: TrustedGraphExecutionContext;
  }): Promise<{ readonly items: readonly ProfessionalLookupSummary[]; readonly total: number }> {
    if (!this.searchUsersUseCase) {
      throw new Error('SearchUsersUseCase is not configured for professional lookup.');
    }

    const normalizedQuery = stripDiacritics(params.query.trim().toLowerCase());
    const boundedLimit = Math.max(1, Math.min(20, params.limit));

    const results = await Promise.all(
      PROFESSIONAL_ROLES.map((role) =>
        this.searchUsersUseCase!.execute({
          role,
          status: UserStatus.ACTIVE,
          page: 1,
          limit: 50,
        }),
      ),
    );

    const seen = new Set<string>();
    const matched: ProfessionalLookupSummary[] = [];

    for (const page of results) {
      for (const user of page.items) {
        if (seen.has(user.id)) {
          continue;
        }
        // Strict server-side tenant boundary
        if (user.tenantId !== params.trustedContext.tenantId) {
          continue;
        }
        const displayName = formatDisplayNameFromEmail(user.email);
        const normalizedDisplay = stripDiacritics(displayName.toLowerCase());
        const emailLocal = stripDiacritics((user.email.split('@')[0] ?? '').toLowerCase());
        if (!normalizedDisplay.includes(normalizedQuery) && !emailLocal.includes(normalizedQuery)) {
          continue;
        }
        seen.add(user.id);
        const primaryRole =
          user.roles.find((r) =>
            (PROFESSIONAL_ROLES as readonly string[]).includes(r.toUpperCase()),
          ) ?? 'THERAPIST';
        matched.push({
          id: user.id,
          displayName,
          role: primaryRole,
        });
      }
    }

    const sliced = matched.slice(0, boundedLimit);
    return {
      items: sliced,
      total: sliced.length,
    };
  }

  public async getProfessionalById(params: {
    readonly professionalId: string;
    readonly trustedContext: TrustedGraphExecutionContext;
  }): Promise<ProfessionalLookupSummary | null> {
    if (!this.searchUsersUseCase) {
      throw new Error('SearchUsersUseCase is not configured for professional lookup.');
    }

    const results = await Promise.all(
      PROFESSIONAL_ROLES.map((role) =>
        this.searchUsersUseCase!.execute({
          role,
          status: UserStatus.ACTIVE,
          page: 1,
          limit: 100,
        }),
      ),
    );

    for (const page of results) {
      const found = page.items.find(
        (u) => u.id === params.professionalId && u.tenantId === params.trustedContext.tenantId,
      );
      if (found) {
        const primaryRole =
          found.roles.find((r) =>
            (PROFESSIONAL_ROLES as readonly string[]).includes(r.toUpperCase()),
          ) ?? 'THERAPIST';
        return {
          id: found.id,
          displayName: formatDisplayNameFromEmail(found.email),
          role: primaryRole,
        };
      }
    }

    return null;
  }
}
