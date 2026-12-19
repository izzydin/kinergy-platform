import { createHash, randomUUID } from 'crypto';
import { PERMISSIONS } from '../../../platform/identity/authorization/permissions';
import {
  MODIFIABLE_APPOINTMENT_STATUSES,
  type DiscoveredAppointmentSummary,
} from '../contracts/scheduling-appointment-discovery.contract';
import {
  DEFAULT_BOOKING_PROPOSAL_TTL_MS,
  type BookingOperationLifecycleStatus,
} from '../contracts/scheduling-booking-operation.contract';
import {
  CancelFieldProvenance,
  MODIFICATION_OPERATION_SCHEMA_VERSION,
  ModificationConfirmationBinding,
  OriginalAppointmentSnapshot,
  PendingCancelOperation,
  PendingRescheduleOperation,
  ProposedRescheduleChanges,
  RescheduleFieldProvenance,
  originalAppointmentSnapshotSchema,
  pendingCancelOperationSchema,
  pendingRescheduleOperationSchema,
  proposedRescheduleChangesSchema,
} from '../contracts/scheduling-modification-operation.contract';
import type { TrustedGraphExecutionContext } from '../ports/langgraph-execution.port';
import {
  type OperationConfirmationInterpretation,
  SchedulingConfirmationRecognizer,
} from './scheduling-confirmation.recognizer';

export type ModificationValidationOutcome<TOp> =
  | { readonly ok: true; readonly operation: TOp }
  | {
      readonly ok: false;
      readonly reasonCode:
        | 'SCHEMA_INCOMPATIBLE'
        | 'INVALID_LIFECYCLE_STATE'
        | 'PROPOSAL_EXPIRED'
        | 'PROPOSAL_HASH_MISMATCH'
        | 'OPERATION_MISMATCH'
        | 'VERSION_MISMATCH'
        | 'STALE_APPOINTMENT_STATE'
        | 'ACTOR_MISMATCH'
        | 'SCOPE_MISMATCH'
        | 'UNAUTHORIZED'
        | 'RECONCILIATION_REQUIRED';
      readonly message: string;
      readonly operation: TOp;
    };

const TERMINAL_STATUSES = new Set<BookingOperationLifecycleStatus>([
  'SUCCEEDED',
  'REJECTED',
  'EXPIRED',
  'FAILED',
]);

const APPOINTMENT_TERMINAL_STATUSES = new Set<string>(['COMPLETED', 'CANCELLED', 'NO_SHOW']);

export class SchedulingModificationOperationLifecycle {
  private readonly confirmationRecognizer = new SchedulingConfirmationRecognizer();

  public interpretConfirmationUtterance(
    utterance: string,
    expectedType: 'RESCHEDULE' | 'CANCEL',
  ): OperationConfirmationInterpretation {
    return this.confirmationRecognizer.interpretForOperation(utterance, expectedType);
  }

  public computeRescheduleProposalHash(params: {
    readonly originalAppointment: OriginalAppointmentSnapshot;
    readonly proposedChanges: ProposedRescheduleChanges;
    readonly actorId: string;
    readonly tenantId: string;
    readonly facilityId: string | null;
  }): string {
    const canonical = JSON.stringify({
      operationType: 'RESCHEDULE',
      appointmentId: params.originalAppointment.appointmentId,
      expectedVersion: params.originalAppointment.expectedVersion,
      clientId: params.originalAppointment.clientId,
      therapistId: params.originalAppointment.therapistId,
      serviceType: params.originalAppointment.serviceType,
      originalStartTimeIso: params.originalAppointment.startTimeIso,
      originalEndTimeIso: params.originalAppointment.endTimeIso,
      originalRoomId: params.originalAppointment.roomId,
      newStartTimeIso: params.proposedChanges.newStartTimeIso,
      newEndTimeIso: params.proposedChanges.newEndTimeIso,
      newRoomId: params.proposedChanges.newRoomId,
      actorId: params.actorId,
      tenantId: params.tenantId,
      facilityId: params.facilityId ?? null,
    });
    return createHash('sha256').update(canonical).digest('hex');
  }

  public computeCancelProposalHash(params: {
    readonly originalAppointment: OriginalAppointmentSnapshot;
    readonly reason: string;
    readonly actorId: string;
    readonly tenantId: string;
    readonly facilityId: string | null;
  }): string {
    const canonical = JSON.stringify({
      operationType: 'CANCEL',
      appointmentId: params.originalAppointment.appointmentId,
      expectedVersion: params.originalAppointment.expectedVersion,
      clientId: params.originalAppointment.clientId,
      therapistId: params.originalAppointment.therapistId,
      serviceType: params.originalAppointment.serviceType,
      startTimeIso: params.originalAppointment.startTimeIso,
      endTimeIso: params.originalAppointment.endTimeIso,
      reason: params.reason.trim(),
      actorId: params.actorId,
      tenantId: params.tenantId,
      facilityId: params.facilityId ?? null,
    });
    return createHash('sha256').update(canonical).digest('hex');
  }

  public createRescheduleProposal(params: {
    readonly originalAppointment: OriginalAppointmentSnapshot;
    readonly proposedChanges: ProposedRescheduleChanges;
    readonly trustedContext: TrustedGraphExecutionContext;
    readonly fieldProvenance?: Partial<RescheduleFieldProvenance>;
    readonly now?: Date;
    readonly ttlMs?: number;
    readonly operationId?: string;
  }): PendingRescheduleOperation {
    const originalAppointment = originalAppointmentSnapshotSchema.parse(params.originalAppointment);
    const proposedChanges = proposedRescheduleChangesSchema.parse(params.proposedChanges);
    const now = params.now ?? new Date();
    const ttlMs = Math.max(1000, params.ttlMs ?? DEFAULT_BOOKING_PROPOSAL_TTL_MS);
    const operationId = params.operationId ?? `rsop_${randomUUID()}`;
    const facilityId = params.trustedContext.facilityId ?? null;

    const proposalHash = this.computeRescheduleProposalHash({
      originalAppointment,
      proposedChanges,
      actorId: params.trustedContext.actorId,
      tenantId: params.trustedContext.tenantId,
      facilityId,
    });

    const idempotencyKey = createHash('sha256')
      .update(`${operationId}:${proposalHash}`)
      .digest('hex')
      .slice(0, 32);

    const fieldProvenance: RescheduleFieldProvenance = {
      appointmentId: 'BACKEND_RESOLVED',
      expectedVersion: 'BACKEND_RESOLVED',
      newStartTimeIso: 'BACKEND_VALIDATED',
      newEndTimeIso: 'DOMAIN_DERIVED',
      newRoomId: 'BACKEND_VALIDATED',
      actorId: 'TRUSTED_CONTEXT',
      tenantId: 'TRUSTED_CONTEXT',
      facilityId: 'TRUSTED_CONTEXT',
      ...params.fieldProvenance,
    };

    return {
      operationId,
      schemaVersion: MODIFICATION_OPERATION_SCHEMA_VERSION,
      proposalHash,
      idempotencyKey,
      operationType: 'RESCHEDULE',
      status: 'READY_FOR_CONFIRMATION',
      originalAppointment,
      proposedChanges,
      actorId: params.trustedContext.actorId,
      tenantId: params.trustedContext.tenantId,
      facilityId,
      fieldProvenance,
      createdAtIso: now.toISOString(),
      expiresAtIso: new Date(now.getTime() + ttlMs).toISOString(),
      confirmedAtIso: null,
      confirmedByActorId: null,
      executionResult: null,
    };
  }

  public createCancelProposal(params: {
    readonly originalAppointment: OriginalAppointmentSnapshot;
    readonly reason: string;
    readonly trustedContext: TrustedGraphExecutionContext;
    readonly fieldProvenance?: Partial<CancelFieldProvenance>;
    readonly now?: Date;
    readonly ttlMs?: number;
    readonly operationId?: string;
  }): PendingCancelOperation {
    const originalAppointment = originalAppointmentSnapshotSchema.parse(params.originalAppointment);
    const trimmedReason = params.reason.trim();
    if (!trimmedReason) {
      throw new Error('Cancellation reason is required.');
    }

    const now = params.now ?? new Date();
    const ttlMs = Math.max(1000, params.ttlMs ?? DEFAULT_BOOKING_PROPOSAL_TTL_MS);
    const operationId = params.operationId ?? `cnop_${randomUUID()}`;
    const facilityId = params.trustedContext.facilityId ?? null;

    const proposalHash = this.computeCancelProposalHash({
      originalAppointment,
      reason: trimmedReason,
      actorId: params.trustedContext.actorId,
      tenantId: params.trustedContext.tenantId,
      facilityId,
    });

    const idempotencyKey = createHash('sha256')
      .update(`${operationId}:${proposalHash}`)
      .digest('hex')
      .slice(0, 32);

    const fieldProvenance: CancelFieldProvenance = {
      appointmentId: 'BACKEND_RESOLVED',
      expectedVersion: 'BACKEND_RESOLVED',
      reason: 'USER_PROVIDED',
      actorId: 'TRUSTED_CONTEXT',
      tenantId: 'TRUSTED_CONTEXT',
      facilityId: 'TRUSTED_CONTEXT',
      ...params.fieldProvenance,
    };

    return {
      operationId,
      schemaVersion: MODIFICATION_OPERATION_SCHEMA_VERSION,
      proposalHash,
      idempotencyKey,
      operationType: 'CANCEL',
      status: 'READY_FOR_CONFIRMATION',
      originalAppointment,
      reason: trimmedReason,
      actorId: params.trustedContext.actorId,
      tenantId: params.trustedContext.tenantId,
      facilityId,
      fieldProvenance,
      createdAtIso: now.toISOString(),
      expiresAtIso: new Date(now.getTime() + ttlMs).toISOString(),
      confirmedAtIso: null,
      confirmedByActorId: null,
      executionResult: null,
    };
  }

  public confirmRescheduleOperation(params: {
    readonly operation: PendingRescheduleOperation;
    readonly confirmation: ModificationConfirmationBinding;
    readonly trustedContext: TrustedGraphExecutionContext;
    readonly now?: Date;
  }): ModificationValidationOutcome<PendingRescheduleOperation> {
    const parsed = pendingRescheduleOperationSchema.safeParse(params.operation);
    if (!parsed.success) {
      return {
        ok: false,
        reasonCode: 'SCHEMA_INCOMPATIBLE',
        message: 'Unsupported or malformed reschedule operation payload.',
        operation: params.operation,
      };
    }

    const op = parsed.data;
    const expectedHash = this.computeRescheduleProposalHash({
      originalAppointment: op.originalAppointment,
      proposedChanges: op.proposedChanges,
      actorId: op.actorId,
      tenantId: op.tenantId,
      facilityId: op.facilityId,
    });

    const baseCheck = this.validateConfirmationBase({
      operation: op,
      expectedHash,
      requiredPermission: PERMISSIONS.APPOINTMENTS.UPDATE,
      confirmation: params.confirmation,
      trustedContext: params.trustedContext,
      now: params.now,
    });

    if (!baseCheck.ok) {
      return baseCheck;
    }

    return {
      ok: true,
      operation: {
        ...op,
        status: 'CONFIRMED',
        confirmedAtIso: params.confirmation.confirmedAtIso,
        confirmedByActorId: params.trustedContext.actorId,
      },
    };
  }

  public confirmCancelOperation(params: {
    readonly operation: PendingCancelOperation;
    readonly confirmation: ModificationConfirmationBinding;
    readonly trustedContext: TrustedGraphExecutionContext;
    readonly now?: Date;
  }): ModificationValidationOutcome<PendingCancelOperation> {
    const parsed = pendingCancelOperationSchema.safeParse(params.operation);
    if (!parsed.success) {
      return {
        ok: false,
        reasonCode: 'SCHEMA_INCOMPATIBLE',
        message: 'Unsupported or malformed cancel operation payload.',
        operation: params.operation,
      };
    }

    const op = parsed.data;
    const expectedHash = this.computeCancelProposalHash({
      originalAppointment: op.originalAppointment,
      reason: op.reason,
      actorId: op.actorId,
      tenantId: op.tenantId,
      facilityId: op.facilityId,
    });

    const baseCheck = this.validateConfirmationBase({
      operation: op,
      expectedHash,
      requiredPermission: PERMISSIONS.APPOINTMENTS.DELETE,
      confirmation: params.confirmation,
      trustedContext: params.trustedContext,
      now: params.now,
    });

    if (!baseCheck.ok) {
      return baseCheck;
    }

    return {
      ok: true,
      operation: {
        ...op,
        status: 'CONFIRMED',
        confirmedAtIso: params.confirmation.confirmedAtIso,
        confirmedByActorId: params.trustedContext.actorId,
      },
    };
  }

  public canExecuteRescheduleOperation(params: {
    readonly operation: PendingRescheduleOperation;
    readonly trustedContext: TrustedGraphExecutionContext;
    readonly now?: Date;
  }): ModificationValidationOutcome<PendingRescheduleOperation> {
    const parsed = pendingRescheduleOperationSchema.safeParse(params.operation);
    if (!parsed.success) {
      return {
        ok: false,
        reasonCode: 'SCHEMA_INCOMPATIBLE',
        message: 'Unsupported or malformed reschedule operation payload.',
        operation: params.operation,
      };
    }

    const op = parsed.data;
    const expectedHash = this.computeRescheduleProposalHash({
      originalAppointment: op.originalAppointment,
      proposedChanges: op.proposedChanges,
      actorId: op.actorId,
      tenantId: op.tenantId,
      facilityId: op.facilityId,
    });

    return this.validateExecutionBase({
      operation: op,
      expectedHash,
      requiredPermission: PERMISSIONS.APPOINTMENTS.UPDATE,
      trustedContext: params.trustedContext,
      now: params.now,
    });
  }

  public canExecuteCancelOperation(params: {
    readonly operation: PendingCancelOperation;
    readonly trustedContext: TrustedGraphExecutionContext;
    readonly now?: Date;
  }): ModificationValidationOutcome<PendingCancelOperation> {
    const parsed = pendingCancelOperationSchema.safeParse(params.operation);
    if (!parsed.success) {
      return {
        ok: false,
        reasonCode: 'SCHEMA_INCOMPATIBLE',
        message: 'Unsupported or malformed cancel operation payload.',
        operation: params.operation,
      };
    }

    const op = parsed.data;
    const expectedHash = this.computeCancelProposalHash({
      originalAppointment: op.originalAppointment,
      reason: op.reason,
      actorId: op.actorId,
      tenantId: op.tenantId,
      facilityId: op.facilityId,
    });

    return this.validateExecutionBase({
      operation: op,
      expectedHash,
      requiredPermission: PERMISSIONS.APPOINTMENTS.DELETE,
      trustedContext: params.trustedContext,
      now: params.now,
    });
  }

  private validateExecutionBase<
    TOp extends PendingRescheduleOperation | PendingCancelOperation,
  >(params: {
    readonly operation: TOp;
    readonly expectedHash: string;
    readonly requiredPermission: string;
    readonly trustedContext: TrustedGraphExecutionContext;
    readonly now?: Date;
  }): ModificationValidationOutcome<TOp> {
    const { operation, expectedHash, requiredPermission, trustedContext } = params;
    const now = params.now ?? new Date();

    if (operation.status === 'OUTCOME_UNKNOWN') {
      return {
        ok: false,
        reasonCode: 'RECONCILIATION_REQUIRED',
        message: 'Operation outcome is unknown and must be reconciled before retrying.',
        operation,
      };
    }

    if (operation.status !== 'CONFIRMED') {
      return {
        ok: false,
        reasonCode: 'INVALID_LIFECYCLE_STATE',
        message: `Operation '${operation.operationId}' must be CONFIRMED before execution (current: '${operation.status}').`,
        operation,
      };
    }

    if (!operation.confirmedAtIso || !operation.confirmedByActorId) {
      return {
        ok: false,
        reasonCode: 'INVALID_LIFECYCLE_STATE',
        message: 'Operation is missing confirmation binding metadata.',
        operation,
      };
    }

    if (Date.parse(operation.expiresAtIso) <= now.getTime()) {
      return {
        ok: false,
        reasonCode: 'PROPOSAL_EXPIRED',
        message: 'Confirmed operation has expired and must be re-proposed.',
        operation: this.invalidateProposal(operation, 'EXPIRED'),
      };
    }

    if (operation.proposalHash !== expectedHash) {
      return {
        ok: false,
        reasonCode: 'PROPOSAL_HASH_MISMATCH',
        message: 'Operation payload hash mismatch detected.',
        operation,
      };
    }

    if (
      operation.actorId !== trustedContext.actorId ||
      operation.confirmedByActorId !== trustedContext.actorId
    ) {
      return {
        ok: false,
        reasonCode: 'ACTOR_MISMATCH',
        message: 'Authenticated actor does not match the confirming actor.',
        operation,
      };
    }

    if (
      operation.tenantId !== trustedContext.tenantId ||
      (operation.facilityId ?? null) !== (trustedContext.facilityId ?? null)
    ) {
      return {
        ok: false,
        reasonCode: 'SCOPE_MISMATCH',
        message: 'Trusted tenant or facility scope does not match the confirmed operation.',
        operation,
      };
    }

    const hasPermission =
      trustedContext.permissions.includes('*') ||
      trustedContext.permissions.includes(requiredPermission);
    if (!hasPermission) {
      return {
        ok: false,
        reasonCode: 'UNAUTHORIZED',
        message: `Actor lacks required '${requiredPermission}' permission.`,
        operation,
      };
    }

    return { ok: true, operation };
  }

  public validateFreshAppointmentState<
    TOp extends PendingRescheduleOperation | PendingCancelOperation,
  >(
    operation: TOp,
    currentAppointment: DiscoveredAppointmentSummary | null,
  ): ModificationValidationOutcome<TOp> {
    if (!currentAppointment) {
      return {
        ok: false,
        reasonCode: 'STALE_APPOINTMENT_STATE',
        message: 'The appointment no longer exists or is no longer accessible.',
        operation: this.invalidateProposal(operation, 'EXPIRED'),
      };
    }

    if (currentAppointment.appointmentId !== operation.originalAppointment.appointmentId) {
      return {
        ok: false,
        reasonCode: 'OPERATION_MISMATCH',
        message: 'Authoritative appointment ID does not match the pending operation.',
        operation: this.invalidateProposal(operation, 'EXPIRED'),
      };
    }

    if (currentAppointment.version !== operation.originalAppointment.expectedVersion) {
      return {
        ok: false,
        reasonCode: 'STALE_APPOINTMENT_STATE',
        message: `Appointment version changed from ${operation.originalAppointment.expectedVersion} to ${currentAppointment.version}; revalidation required.`,
        operation: this.invalidateProposal(operation, 'EXPIRED'),
      };
    }

    if (operation.operationType === 'RESCHEDULE') {
      const isReschedulable = (MODIFIABLE_APPOINTMENT_STATUSES as readonly string[]).includes(
        currentAppointment.status,
      );
      if (!isReschedulable) {
        return {
          ok: false,
          reasonCode: 'STALE_APPOINTMENT_STATE',
          message: `Appointment status '${currentAppointment.status}' cannot be rescheduled.`,
          operation: this.invalidateProposal(operation, 'EXPIRED'),
        };
      }
    } else if (APPOINTMENT_TERMINAL_STATUSES.has(currentAppointment.status)) {
      return {
        ok: false,
        reasonCode: 'STALE_APPOINTMENT_STATE',
        message: `Appointment status '${currentAppointment.status}' is terminal and cannot be cancelled.`,
        operation: this.invalidateProposal(operation, 'EXPIRED'),
      };
    }

    return { ok: true, operation };
  }

  public invalidateProposal<TOp extends PendingRescheduleOperation | PendingCancelOperation>(
    operation: TOp,
    targetStatus: 'REJECTED' | 'EXPIRED',
  ): TOp {
    if (TERMINAL_STATUSES.has(operation.status)) {
      return operation;
    }
    return {
      ...operation,
      status: targetStatus,
    };
  }

  private validateConfirmationBase<
    TOp extends PendingRescheduleOperation | PendingCancelOperation,
  >(params: {
    readonly operation: TOp;
    readonly expectedHash: string;
    readonly requiredPermission: string;
    readonly confirmation: ModificationConfirmationBinding;
    readonly trustedContext: TrustedGraphExecutionContext;
    readonly now?: Date;
  }): ModificationValidationOutcome<TOp> {
    const { operation, expectedHash, requiredPermission, confirmation, trustedContext } = params;
    const now = params.now ?? new Date();

    if (operation.status !== 'READY_FOR_CONFIRMATION') {
      return {
        ok: false,
        reasonCode: 'INVALID_LIFECYCLE_STATE',
        message: `Operation '${operation.operationId}' cannot be confirmed from status '${operation.status}'.`,
        operation,
      };
    }

    if (Date.parse(operation.expiresAtIso) <= now.getTime()) {
      return {
        ok: false,
        reasonCode: 'PROPOSAL_EXPIRED',
        message: 'The pending operation proposal has expired.',
        operation: this.invalidateProposal(operation, 'EXPIRED'),
      };
    }

    if (operation.proposalHash !== expectedHash || confirmation.proposalHash !== expectedHash) {
      return {
        ok: false,
        reasonCode: 'PROPOSAL_HASH_MISMATCH',
        message: 'Operation payload hash does not match confirmation binding.',
        operation,
      };
    }

    if (confirmation.operationId !== operation.operationId) {
      return {
        ok: false,
        reasonCode: 'OPERATION_MISMATCH',
        message: 'Confirmation operationId does not match pending operation.',
        operation,
      };
    }

    if (confirmation.expectedVersion !== operation.originalAppointment.expectedVersion) {
      return {
        ok: false,
        reasonCode: 'VERSION_MISMATCH',
        message: 'Confirmation expectedVersion does not match pending operation.',
        operation,
      };
    }

    if (
      operation.actorId !== trustedContext.actorId ||
      confirmation.actorId !== trustedContext.actorId
    ) {
      return {
        ok: false,
        reasonCode: 'ACTOR_MISMATCH',
        message: 'Authenticated actor does not match the actor who created the proposal.',
        operation,
      };
    }

    if (
      operation.tenantId !== trustedContext.tenantId ||
      confirmation.tenantId !== trustedContext.tenantId ||
      (operation.facilityId ?? null) !== (trustedContext.facilityId ?? null) ||
      (confirmation.facilityId ?? null) !== (trustedContext.facilityId ?? null)
    ) {
      return {
        ok: false,
        reasonCode: 'SCOPE_MISMATCH',
        message: 'Trusted tenant or facility scope does not match the pending operation.',
        operation,
      };
    }

    const hasPermission =
      trustedContext.permissions.includes('*') ||
      trustedContext.permissions.includes(requiredPermission);
    if (!hasPermission) {
      return {
        ok: false,
        reasonCode: 'UNAUTHORIZED',
        message: `Actor lacks required '${requiredPermission}' permission.`,
        operation,
      };
    }

    return { ok: true, operation };
  }

  public validateOperationAccess<
    TOp extends PendingRescheduleOperation | PendingCancelOperation,
  >(params: {
    readonly operation: TOp;
    readonly trustedContext: TrustedGraphExecutionContext;
    readonly requiredPermission: string;
  }):
    | { readonly ok: true }
    | {
        readonly ok: false;
        readonly reasonCode: 'ACTOR_MISMATCH' | 'SCOPE_MISMATCH' | 'UNAUTHORIZED';
        readonly message: string;
      } {
    const { operation, trustedContext, requiredPermission } = params;
    if (operation.actorId !== trustedContext.actorId) {
      return {
        ok: false,
        reasonCode: 'ACTOR_MISMATCH',
        message: 'Authenticated actor does not match the operation owner.',
      };
    }
    if (
      operation.tenantId !== trustedContext.tenantId ||
      (operation.facilityId ?? null) !== (trustedContext.facilityId ?? null)
    ) {
      return {
        ok: false,
        reasonCode: 'SCOPE_MISMATCH',
        message: 'Trusted tenant or facility scope does not match the operation.',
      };
    }
    const hasPermission =
      trustedContext.permissions.includes('*') ||
      trustedContext.permissions.includes('*:*') ||
      trustedContext.permissions.includes('appointments.*') ||
      trustedContext.permissions.includes(requiredPermission);
    if (!hasPermission) {
      return {
        ok: false,
        reasonCode: 'UNAUTHORIZED',
        message: `Actor lacks required '${requiredPermission}' permission.`,
      };
    }
    return { ok: true };
  }
}
