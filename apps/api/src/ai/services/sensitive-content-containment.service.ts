import { randomUUID } from 'crypto';
import {
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import {
  DataClassification,
  DocumentLifecycleStatus,
  IIngestionJobRepositoryPort,
  IKnowledgeDocumentRepositoryPort,
  IngestionStatus,
  KnowledgeApprovalStatus,
} from '@kinergy-platform/core';
import {
  INGESTION_JOB_REPOSITORY,
  KNOWLEDGE_DOCUMENT_REPOSITORY,
  VECTOR_CLEANUP_SERVICE,
} from '../ai.tokens';
import {
  CorrelationContext,
  SECURITY_AUDIT_SERVICE,
  SecurityAuditService,
} from '../../platform/audit';
import { AuthenticatedUserPayload } from '../../platform/identity/decorators/current-user.decorator';
import { PERMISSIONS } from '../../platform/identity/authorization/permissions';
import { DeletionOrchestrationService } from './deletion-orchestration.service';
import { VectorCleanupService } from './indexing/vector-cleanup.service';

export interface ContainDocumentInput {
  readonly documentId: string;
  readonly reasonCode?: string;
  readonly initiateDeletion?: boolean;
  readonly detectionTimestamp?: string;
}

export interface IncidentContainmentResult {
  readonly incidentId: string;
  readonly documentId: string;
  readonly tenantId: string;
  readonly detectionTimestamp: string;
  readonly containmentTimestamp: string;
  readonly safeClassification: DataClassification;
  readonly approvalStatus: KnowledgeApprovalStatus;
  readonly lifecycleStatus: DocumentLifecycleStatus;
  readonly cancelledIngestionJobIds: readonly string[];
  readonly deletionOperationId: string | null;
  readonly deletionStatus: string | null;
  readonly deletionSkippedReason: string | null;
  readonly correlationId: string;
}

const ACTIVE_INGESTION_STATUSES = new Set<IngestionStatus>([
  IngestionStatus.UPLOADED,
  IngestionStatus.VALIDATING,
  IngestionStatus.PROCESSING,
  IngestionStatus.INDEXING,
]);

/**
 * AI-10.9-06 Incident Containment Service for accidentally uploaded or discovered
 * sensitive/clinical content in Knowledge Center documents.
 *
 * Guarantees:
 * 1. Immediately marks the document QUARANTINED (retrieval-ineligible, activeVersionId cleared).
 * 2. Cancels all in-flight ingestion jobs to prevent reactivation or delayed indexing.
 * 3. Initiates AI-10.8 deletion propagation & reconciliation unless blocked by an active legal hold.
 * 4. Emits safe AI-10.7 audit evidence without ever duplicating sensitive document content.
 */
@Injectable()
export class SensitiveContentContainmentService {
  private readonly logger = new Logger(SensitiveContentContainmentService.name);

  constructor(
    @Inject(KNOWLEDGE_DOCUMENT_REPOSITORY)
    private readonly documentRepo: IKnowledgeDocumentRepositoryPort,
    @Inject(INGESTION_JOB_REPOSITORY)
    private readonly ingestionJobRepo: IIngestionJobRepositoryPort,
    @Optional()
    private readonly deletionOrchestrator?: DeletionOrchestrationService,
    @Optional()
    @Inject(VECTOR_CLEANUP_SERVICE)
    private readonly vectorCleanupService?: VectorCleanupService,
    @Optional()
    @Inject(SECURITY_AUDIT_SERVICE)
    private readonly auditService?: SecurityAuditService,
  ) {}

  public async containDocument(
    input: ContainDocumentInput,
    user: AuthenticatedUserPayload | null,
  ): Promise<IncidentContainmentResult> {
    const actorId = user?.id || user?.userId;
    if (!user || !user.tenantId?.trim() || !actorId?.trim()) {
      throw new ForbiddenException('Authenticated user and tenant context are required.');
    }

    if (!this.isAuthorizedIncidentHandler(user)) {
      throw new ForbiddenException(
        'Insufficient permissions to execute sensitive-content incident containment.',
      );
    }

    const tenantId = user.tenantId.trim();
    const correlationId = CorrelationContext.current()?.correlationId || randomUUID();
    const incidentId = randomUUID();
    const detectionTimestamp = input.detectionTimestamp ?? new Date().toISOString();
    const safeReasonCode = (input.reasonCode?.trim() || 'ACCIDENTAL_SENSITIVE_CONTENT_DISCLOSURE')
      .replace(/[^A-Za-z0-9_:-]/g, '_')
      .slice(0, 120);

    const doc = await this.documentRepo.findById(tenantId, input.documentId);
    if (!doc || doc.tenantId !== tenantId) {
      throw new NotFoundException(`Knowledge document '${input.documentId}' was not found.`);
    }

    // 1. Immediately quarantine if not already in terminal DELETED state
    if (!doc.isDeleted() && doc.approvalStatus !== KnowledgeApprovalStatus.QUARANTINED) {
      doc.quarantine(safeReasonCode);
      await this.documentRepo.save(doc);
    }

    // 2. Cancel all active/in-flight ingestion jobs across all versions
    const cancelledIngestionJobIds: string[] = [];
    for (const ver of doc.getAllVersions()) {
      const jobs = await this.ingestionJobRepo.findByVersionId(tenantId, ver.id);
      for (const job of jobs) {
        if (ACTIVE_INGESTION_STATUSES.has(job.status)) {
          job.cancel(`INCIDENT_CONTAINMENT:${safeReasonCode}`);
          await this.ingestionJobRepo.save(job);
          cancelledIngestionJobIds.push(job.id);
        }
      }
    }

    // 3. Immediate vector cleanup defense-in-depth (even before async deletion completes)
    if (this.vectorCleanupService) {
      try {
        await this.vectorCleanupService.cleanupDocumentVectors(tenantId, doc.id.value);
      } catch (err) {
        this.logger.warn(
          `Vector cleanup during containment failed for doc='${doc.id.value}' (will be reconciled by deletion job): ${err instanceof Error ? err.message : 'unknown'}`,
        );
      }
    }

    const containmentTimestamp = new Date().toISOString();

    // 4. Initiate AI-10.8 deletion propagation unless disabled or held
    let deletionOperationId: string | null = null;
    let deletionStatus: string | null = null;
    let deletionSkippedReason: string | null = null;
    const shouldDelete = input.initiateDeletion !== false;

    if (shouldDelete && this.deletionOrchestrator) {
      if (doc.legalHold) {
        deletionSkippedReason = 'LEGAL_HOLD_ACTIVE';
      } else {
        const delResult = await this.deletionOrchestrator.requestDeletion(doc.id.value, user);
        deletionOperationId = delResult.operationId;
        deletionStatus = delResult.deletionStatus;
      }
    } else if (!shouldDelete) {
      deletionSkippedReason = 'CONTAINMENT_ONLY_REQUESTED';
    } else {
      deletionSkippedReason = 'DELETION_ORCHESTRATOR_UNAVAILABLE';
    }

    // 5. Record AI-10.7 safe incident evidence (no sensitive document content)
    if (this.auditService) {
      await this.auditService.recordIndependent({
        eventType: 'DOCUMENT_QUARANTINED',
        category: 'DOCUMENT_LIFECYCLE',
        actor: {
          actorId: actorId.trim(),
          actorType: 'ADMIN',
          actorRoles: user.roles ? [...user.roles] : [],
        },
        tenantId,
        resourceType: 'KnowledgeDocument',
        resourceId: doc.id.value,
        outcome: 'SUCCESS',
        reasonCode: safeReasonCode,
        correlationId,
        sourceChannel: 'API',
        metadata: {
          incidentId,
          safeClassification: doc.dataClassification,
          approvalStatus: doc.approvalStatus,
          cancelledIngestionJobCount: cancelledIngestionJobIds.length,
          deletionOperationId,
          deletionSkippedReason,
          containmentTimestamp,
        },
      });
    }

    const latestDoc = (await this.documentRepo.findById(tenantId, doc.id.value)) ?? doc;

    this.logger.warn(
      `Incident containment executed: incidentId='${incidentId}' doc='${doc.id.value}' tenant='${tenantId}' cancelledJobs=${cancelledIngestionJobIds.length} deletionOp='${deletionOperationId ?? 'none'}'`,
    );

    return {
      incidentId,
      documentId: doc.id.value,
      tenantId,
      detectionTimestamp,
      containmentTimestamp,
      safeClassification: latestDoc.dataClassification,
      approvalStatus: latestDoc.approvalStatus,
      lifecycleStatus: latestDoc.lifecycleStatus,
      cancelledIngestionJobIds: Object.freeze(cancelledIngestionJobIds),
      deletionOperationId,
      deletionStatus,
      deletionSkippedReason,
      correlationId,
    };
  }

  private isAuthorizedIncidentHandler(user: AuthenticatedUserPayload): boolean {
    if (user.permissions?.includes(PERMISSIONS.AI.DOCUMENTS_MANAGE)) {
      return true;
    }
    const handlerRoles = new Set(['owner', 'superadmin', 'admin', 'administrator']);
    return (user.roles ?? []).some((r) => handlerRoles.has(r.toLowerCase()));
  }
}
