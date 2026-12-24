import {
  ITreatmentSessionRepository,
  TreatmentHistoryFilter,
} from '../../domain/repositories/treatment-session.repository';
import { SessionId } from '../../domain/treatment-session/session-id.vo';
import { TreatmentSession } from '../../domain/treatment-session/treatment-session.aggregate';
import { PaginatedTreatmentHistoryDTO } from '../dtos/treatment-history-summary.dto';

export interface TrustedKinesiologyCommandContext {
  readonly tenantId?: string;
}

export function requireTrustedKinesiologyTenantId(
  trustedContext?: TrustedKinesiologyCommandContext,
): string | null {
  const tenantId =
    typeof trustedContext?.tenantId === 'string' ? trustedContext.tenantId.trim() : '';
  return tenantId.length > 0 ? tenantId : null;
}

export async function findSessionForTrustedTenant(
  sessionRepository: ITreatmentSessionRepository,
  sessionId: SessionId,
  tenantId: string,
): Promise<TreatmentSession | null> {
  if (typeof sessionRepository.findByIdForTenant === 'function') {
    return sessionRepository.findByIdForTenant(sessionId, tenantId);
  }
  return sessionRepository.findById(sessionId);
}

export async function findSessionByAppointmentForTrustedTenant(
  sessionRepository: ITreatmentSessionRepository,
  appointmentId: string,
  tenantId: string,
): Promise<TreatmentSession | null> {
  if (typeof sessionRepository.findByAppointmentIdForTenant === 'function') {
    return sessionRepository.findByAppointmentIdForTenant(appointmentId, tenantId);
  }
  return sessionRepository.findByAppointmentId(appointmentId);
}

export async function findHistoryByClientForTrustedTenant(
  sessionRepository: ITreatmentSessionRepository,
  clientId: string,
  tenantId: string,
  filter: TreatmentHistoryFilter,
): Promise<PaginatedTreatmentHistoryDTO> {
  if (typeof sessionRepository.findHistoryByClientIdForTenant === 'function') {
    return sessionRepository.findHistoryByClientIdForTenant(clientId, tenantId, filter);
  }
  return sessionRepository.findHistoryByClientId(clientId, filter);
}
