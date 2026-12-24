import { CommandHandler } from '../shared/command-handler.interface';
import { ApplicationResult } from '../shared/application-result';
import {
  findSessionByAppointmentForTrustedTenant,
  requireTrustedKinesiologyTenantId,
} from '../shared/tenant-session-lookup';
import { CreateTreatmentSessionFromAppointmentCommand } from '../commands/create-treatment-session-from-appointment.command';
import { TreatmentSessionDTO } from '../dtos/treatment-session.dto';
import { TreatmentSessionMapper } from '../mappers/treatment-session.mapper';
import { ISchedulingAppointmentLookupPort } from '../ports/scheduling-appointment-lookup.port';
import { ITreatmentSessionRepository } from '../../domain/repositories/treatment-session.repository';
import { TreatmentSession } from '../../domain/treatment-session/treatment-session.aggregate';
import { SessionNotes } from '../../domain/treatment-session/session-notes.vo';
import { Clock } from '../../domain/shared/clock';
import { DomainEventPublisher } from '../ports/domain-event-publisher.port';

/**
 * CQRS Command Handler orchestrating cross-context appointment lookup,
 * eligibility validation, duplicate prevention, and TreatmentSession instantiation.
 */
export class CreateTreatmentSessionFromAppointmentHandler implements CommandHandler<
  CreateTreatmentSessionFromAppointmentCommand,
  ApplicationResult<TreatmentSessionDTO>
> {
  constructor(
    private readonly appointmentLookupPort: ISchedulingAppointmentLookupPort,
    private readonly sessionRepository: ITreatmentSessionRepository,
    private readonly clock: Clock,
    private readonly eventPublisher?: DomainEventPublisher,
  ) {}

  /**
   * Executes the use case to create a TreatmentSession from a scheduled Appointment.
   */
  public async execute(
    command: CreateTreatmentSessionFromAppointmentCommand,
  ): Promise<ApplicationResult<TreatmentSessionDTO>> {
    try {
      const { input, trustedContext } = command;

      if (!input.appointmentId || input.appointmentId.trim().length === 0) {
        return ApplicationResult.fail('Appointment ID cannot be empty.');
      }

      const trustedTenantId = requireTrustedKinesiologyTenantId(trustedContext);
      const requiresTenantScope =
        typeof this.sessionRepository.findByAppointmentIdForTenant === 'function' ||
        trustedContext !== undefined;

      if (requiresTenantScope && !trustedTenantId) {
        return ApplicationResult.fail('Trusted tenant context is required.');
      }

      // 1. Cross-Context Lookup via Anti-Corruption Layer Port
      const appointmentRef = await this.appointmentLookupPort.getAppointmentReference(
        input.appointmentId,
        trustedTenantId ?? undefined,
      );

      if (!appointmentRef) {
        return ApplicationResult.fail(
          `Appointment with ID '${input.appointmentId}' was not found.`,
        );
      }

      // 2. Business Eligibility Validation
      if (!appointmentRef.isEligibleForSession) {
        return ApplicationResult.fail(
          appointmentRef.ineligibilityReason ??
            `Appointment with ID '${input.appointmentId}' is not eligible for treatment.`,
        );
      }

      // 3. Duplicate Prevention Check
      const existingSession = trustedTenantId
        ? await findSessionByAppointmentForTrustedTenant(
            this.sessionRepository,
            input.appointmentId,
            trustedTenantId,
          )
        : await this.sessionRepository.findByAppointmentId(input.appointmentId);
      if (existingSession) {
        return ApplicationResult.fail(
          `A TreatmentSession already exists for appointment '${input.appointmentId}'.`,
        );
      }

      // 4. Instantiate Domain Aggregate
      const initialNotes = input.initialNotes
        ? SessionNotes.create({ rawText: input.initialNotes })
        : undefined;

      const session = TreatmentSession.create(
        {
          clientId: appointmentRef.clientId,
          therapistId: appointmentRef.therapistId,
          appointmentId: appointmentRef.appointmentId,
          notes: initialNotes,
        },
        this.clock,
      );

      // 5. Optional Immediate Auto-Start Transition
      if (input.autoStart) {
        session.start(this.clock);
      }

      // 6. Persistence
      await this.sessionRepository.save(session);

      // 7. Publish recorded events (e.g. TreatmentSessionStartedEvent if autoStart was enabled)
      if (this.eventPublisher && typeof session.pullEvents === 'function') {
        const events = session.pullEvents();
        for (const event of events) {
          try {
            await this.eventPublisher.publish(event);
          } catch (pubErr) {
            console.error('Failed to publish domain event:', pubErr);
          }
        }
      }

      // 8. Return Result DTO
      return ApplicationResult.ok(TreatmentSessionMapper.toDTO(session));
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return ApplicationResult.fail(message);
    }
  }
}
