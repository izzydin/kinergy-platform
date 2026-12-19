import { createHash, randomUUID } from 'crypto';
import { PERMISSIONS } from '../../../platform/identity/authorization/permissions';
import {
  BOOKING_OPERATION_SCHEMA_VERSION,
  BookingConfirmationBinding,
  BookingExecutionOutcome,
  BookingMaterialFieldProvenance,
  BookingMaterialSnapshot,
  BookingOperationLifecycleStatus,
  DEFAULT_BOOKING_PROPOSAL_TTL_MS,
  PendingBookingOperation,
  bookingMaterialSnapshotSchema,
  pendingBookingOperationSchema,
} from '../contracts/scheduling-booking-operation.contract';
import type { TrustedGraphExecutionContext } from '../ports/langgraph-execution.port';
import {
  type OperationConfirmationInterpretation,
  SchedulingConfirmationRecognizer,
} from './scheduling-confirmation.recognizer';

const VALID_TRANSITIONS: Readonly<
  Record<BookingOperationLifecycleStatus, readonly BookingOperationLifecycleStatus[]>
> = Object.freeze({
  DRAFT: ['VALIDATING', 'REJECTED', 'EXPIRED'],
  VALIDATING: ['READY_FOR_CONFIRMATION', 'FAILED', 'REJECTED', 'EXPIRED'],
  READY_FOR_CONFIRMATION: ['CONFIRMED', 'REJECTED', 'EXPIRED'],
  CONFIRMED: ['EXECUTING', 'REJECTED', 'EXPIRED'],
  EXECUTING: ['SUCCEEDED', 'FAILED', 'OUTCOME_UNKNOWN'],
  OUTCOME_UNKNOWN: ['SUCCEEDED', 'FAILED'],
  SUCCEEDED: [],
  REJECTED: [],
  EXPIRED: [],
  FAILED: [],
});

const TERMINAL_STATUSES = new Set<BookingOperationLifecycleStatus>([
  'SUCCEEDED',
  'REJECTED',
  'EXPIRED',
  'FAILED',
]);

export type OperationValidationOutcome =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reasonCode:
        | 'SCHEMA_INCOMPATIBLE'
        | 'INVALID_LIFECYCLE_STATE'
        | 'PROPOSAL_EXPIRED'
        | 'PROPOSAL_HASH_MISMATCH'
        | 'OPERATION_MISMATCH'
        | 'ACTOR_MISMATCH'
        | 'SCOPE_MISMATCH'
        | 'UNAUTHORIZED'
        | 'DUPLICATE_CONFIRMATION'
        | 'RECONCILIATION_REQUIRED';
      readonly message: string;
    };

/**
 * Pure deterministic lifecycle, confirmation binding, and invalidation policy
 * for pending kinesiology booking operations (AI-13.6.2).
 */
export class SchedulingBookingOperationLifecycle {
  private readonly confirmationRecognizer = new SchedulingConfirmationRecognizer();

  public computeProposalHash(snapshot: BookingMaterialSnapshot): string {
    const canonical = JSON.stringify({
      clientId: snapshot.clientId,
      therapistId: snapshot.therapistId,
      roomId: snapshot.roomId,
      serviceType: snapshot.serviceType,
      facilityId: snapshot.facilityId ?? null,
      facilityTimeZone: snapshot.facilityTimeZone,
      startTimeIso: snapshot.startTimeIso,
      endTimeIso: snapshot.endTimeIso,
      actorId: snapshot.actorId,
      tenantId: snapshot.tenantId,
    });
    return createHash('sha256').update(canonical).digest('hex');
  }

  public createProposal(params: {
    readonly snapshot: BookingMaterialSnapshot;
    readonly fieldProvenance?: Partial<BookingMaterialFieldProvenance>;
    readonly now?: Date;
    readonly ttlMs?: number;
    readonly operationId?: string;
    readonly initialStatus?: 'DRAFT' | 'READY_FOR_CONFIRMATION';
  }): PendingBookingOperation {
    const parsedSnapshot = bookingMaterialSnapshotSchema.parse(params.snapshot);
    const now = params.now ?? new Date();
    const ttlMs = Math.max(1000, params.ttlMs ?? DEFAULT_BOOKING_PROPOSAL_TTL_MS);
    const operationId = params.operationId ?? `bkop_${randomUUID()}`;
    const proposalHash = this.computeProposalHash(parsedSnapshot);
    const idempotencyKey = createHash('sha256')
      .update(`${operationId}:${proposalHash}`)
      .digest('hex')
      .slice(0, 32);

    const defaultProvenance: BookingMaterialFieldProvenance = {
      clientId: 'BACKEND_RESOLVED',
      clientDisplayLabel: 'BACKEND_RESOLVED',
      therapistId: 'BACKEND_RESOLVED',
      therapistDisplayLabel: 'BACKEND_RESOLVED',
      roomId: 'BACKEND_VALIDATED',
      serviceType: 'NORMALIZED',
      facilityId: 'TRUSTED_CONTEXT',
      facilityTimeZone: 'TRUSTED_CONTEXT',
      startTimeIso: 'BACKEND_VALIDATED',
      endTimeIso: 'DOMAIN_DERIVED',
      actorId: 'TRUSTED_CONTEXT',
      tenantId: 'TRUSTED_CONTEXT',
      ...params.fieldProvenance,
    };

    return {
      operationId,
      schemaVersion: BOOKING_OPERATION_SCHEMA_VERSION,
      proposalHash,
      idempotencyKey,
      operationType: 'BOOK',
      status: params.initialStatus ?? 'READY_FOR_CONFIRMATION',
      snapshot: parsedSnapshot,
      fieldProvenance: defaultProvenance,
      createdAtIso: now.toISOString(),
      expiresAtIso: new Date(now.getTime() + ttlMs).toISOString(),
      confirmedAtIso: null,
      confirmedByActorId: null,
      executionResult: null,
    };
  }

  public transitionStatus(
    operation: PendingBookingOperation,
    nextStatus: BookingOperationLifecycleStatus,
  ): PendingBookingOperation {
    const allowed = VALID_TRANSITIONS[operation.status] ?? [];
    if (!allowed.includes(nextStatus)) {
      throw new Error(
        `Invalid booking operation lifecycle transition: '${operation.status}' -> '${nextStatus}'.`,
      );
    }
    return {
      ...operation,
      status: nextStatus,
    };
  }

  public confirmOperation(params: {
    readonly operation: PendingBookingOperation;
    readonly confirmation: BookingConfirmationBinding;
    readonly trustedContext: TrustedGraphExecutionContext;
    readonly now?: Date;
  }):
    | { readonly ok: true; readonly operation: PendingBookingOperation }
    | {
        readonly ok: false;
        readonly reasonCode: Exclude<
          OperationValidationOutcome & { ok: false },
          never
        >['reasonCode'];
        readonly message: string;
        readonly operation: PendingBookingOperation;
      } {
    const { operation, confirmation, trustedContext } = params;
    const now = params.now ?? new Date();

    const schemaCheck = this.validateSchemaAndHash(operation);
    if (!schemaCheck.ok) {
      return { ...schemaCheck, operation };
    }

    if (operation.status === 'CONFIRMED') {
      return {
        ok: false,
        reasonCode: 'DUPLICATE_CONFIRMATION',
        message: 'Pending booking operation has already been confirmed.',
        operation,
      };
    }

    if (operation.status !== 'READY_FOR_CONFIRMATION') {
      return {
        ok: false,
        reasonCode: 'INVALID_LIFECYCLE_STATE',
        message: `Cannot confirm booking operation in status '${operation.status}'.`,
        operation,
      };
    }

    if (now.getTime() >= new Date(operation.expiresAtIso).getTime()) {
      return {
        ok: false,
        reasonCode: 'PROPOSAL_EXPIRED',
        message: 'Pending booking proposal has expired and must be revalidated.',
        operation: this.transitionStatus(operation, 'EXPIRED'),
      };
    }

    if (
      confirmation.operationId !== operation.operationId ||
      confirmation.proposalHash !== operation.proposalHash
    ) {
      return {
        ok: false,
        reasonCode: 'OPERATION_MISMATCH',
        message: 'Confirmation does not match the active pending booking operation.',
        operation,
      };
    }

    const authCheck = this.validateActorAndScope(operation, trustedContext);
    if (!authCheck.ok) {
      return { ...authCheck, operation };
    }

    if (confirmation.actorId !== trustedContext.actorId) {
      return {
        ok: false,
        reasonCode: 'ACTOR_MISMATCH',
        message: 'Confirmation actor does not match the authenticated actor.',
        operation,
      };
    }

    return {
      ok: true,
      operation: {
        ...this.transitionStatus(operation, 'CONFIRMED'),
        confirmedAtIso: confirmation.confirmedAtIso,
        confirmedByActorId: trustedContext.actorId,
      },
    };
  }

  public canExecuteOperation(params: {
    readonly operation: PendingBookingOperation;
    readonly trustedContext: TrustedGraphExecutionContext;
    readonly now?: Date;
  }): OperationValidationOutcome {
    const { operation, trustedContext } = params;
    const now = params.now ?? new Date();

    const schemaCheck = this.validateSchemaAndHash(operation);
    if (!schemaCheck.ok) {
      return schemaCheck;
    }

    if (operation.status === 'OUTCOME_UNKNOWN') {
      return {
        ok: false,
        reasonCode: 'RECONCILIATION_REQUIRED',
        message:
          'Previous booking execution has an unknown outcome and must be reconciled before retrying.',
      };
    }

    if (operation.status !== 'CONFIRMED') {
      return {
        ok: false,
        reasonCode: 'INVALID_LIFECYCLE_STATE',
        message: `Booking operation in status '${operation.status}' cannot execute without explicit confirmation.`,
      };
    }

    if (
      !operation.confirmedAtIso ||
      !operation.confirmedByActorId ||
      operation.confirmedByActorId !== trustedContext.actorId
    ) {
      return {
        ok: false,
        reasonCode: 'ACTOR_MISMATCH',
        message: 'Confirmed booking operation lacks valid actor confirmation binding.',
      };
    }

    if (now.getTime() >= new Date(operation.expiresAtIso).getTime()) {
      return {
        ok: false,
        reasonCode: 'PROPOSAL_EXPIRED',
        message: 'Confirmed booking proposal expired before execution.',
      };
    }

    return this.validateActorAndScope(operation, trustedContext);
  }

  public recordExecutionOutcome(
    operation: PendingBookingOperation,
    outcome: BookingExecutionOutcome,
  ): PendingBookingOperation {
    const next = this.transitionStatus(operation, outcome.status);
    return {
      ...next,
      executionResult: outcome,
    };
  }

  public invalidateIfChanged(params: {
    readonly operation: PendingBookingOperation | null | undefined;
    readonly nextSnapshot?: Partial<BookingMaterialSnapshot>;
    readonly trustedContext?: TrustedGraphExecutionContext;
    readonly now?: Date;
  }): {
    readonly invalidated: boolean;
    readonly reason: string | null;
    readonly operation: PendingBookingOperation | null;
  } {
    const { operation, nextSnapshot, trustedContext } = params;
    const now = params.now ?? new Date();

    if (!operation) {
      return { invalidated: false, reason: null, operation: null };
    }

    if (TERMINAL_STATUSES.has(operation.status)) {
      return {
        invalidated: true,
        reason: `Operation is in terminal status '${operation.status}'.`,
        operation: null,
      };
    }

    if (now.getTime() >= new Date(operation.expiresAtIso).getTime()) {
      return {
        invalidated: true,
        reason: 'Pending booking operation expired.',
        operation: null,
      };
    }

    if (trustedContext) {
      const authCheck = this.validateActorAndScope(operation, trustedContext);
      if (!authCheck.ok) {
        return {
          invalidated: true,
          reason: authCheck.message,
          operation: null,
        };
      }
    }

    if (nextSnapshot) {
      const candidate: BookingMaterialSnapshot = {
        ...operation.snapshot,
        ...nextSnapshot,
      };
      if (this.computeProposalHash(candidate) !== operation.proposalHash) {
        return {
          invalidated: true,
          reason: 'Material booking details changed; prior proposal invalidated.',
          operation: null,
        };
      }
    }

    return { invalidated: false, reason: null, operation };
  }

  public interpretConfirmationUtterance(utterance: string): OperationConfirmationInterpretation {
    return this.confirmationRecognizer.interpretForOperation(utterance, 'BOOK');
  }

  public isAffirmativeConfirmationUtterance(utterance: string): boolean {
    return this.interpretConfirmationUtterance(utterance).decision === 'CONFIRM';
  }

  public isRejectionUtterance(utterance: string): boolean {
    return this.interpretConfirmationUtterance(utterance).decision === 'REJECT';
  }

  private validateSchemaAndHash(operation: PendingBookingOperation): OperationValidationOutcome {
    const parsed = pendingBookingOperationSchema.safeParse(operation);
    if (!parsed.success) {
      return {
        ok: false,
        reasonCode: 'SCHEMA_INCOMPATIBLE',
        message: 'Pending booking operation failed schema version or structure validation.',
      };
    }
    if (this.computeProposalHash(operation.snapshot) !== operation.proposalHash) {
      return {
        ok: false,
        reasonCode: 'PROPOSAL_HASH_MISMATCH',
        message: 'Pending booking operation snapshot does not match its proposalHash.',
      };
    }
    return { ok: true };
  }

  public validateActorAndScope(
    operation: PendingBookingOperation,
    trustedContext: TrustedGraphExecutionContext,
  ): OperationValidationOutcome {
    if (trustedContext.actorId !== operation.snapshot.actorId) {
      return {
        ok: false,
        reasonCode: 'ACTOR_MISMATCH',
        message: 'Authenticated actor changed; pending booking operation is invalid.',
      };
    }
    if (
      trustedContext.tenantId !== operation.snapshot.tenantId ||
      (trustedContext.facilityId ?? null) !== operation.snapshot.facilityId
    ) {
      return {
        ok: false,
        reasonCode: 'SCOPE_MISMATCH',
        message:
          'Tenant or facility execution scope changed; pending booking operation is invalid.',
      };
    }
    const hasCreatePermission =
      trustedContext.permissions.includes(PERMISSIONS.APPOINTMENTS.CREATE) ||
      trustedContext.permissions.includes('*') ||
      trustedContext.permissions.includes('*:*') ||
      trustedContext.permissions.includes('appointments.*');
    if (!hasCreatePermission) {
      return {
        ok: false,
        reasonCode: 'UNAUTHORIZED',
        message: 'Authenticated actor no longer holds appointments.create permission.',
      };
    }
    return { ok: true };
  }
}
