import { AggregateRoot } from '../shared/aggregate-root';
import { DomainEvent } from '../shared/domain-event';
import { DocumentId } from '../value-objects/document-id.vo';
import { DocumentChecksum } from '../value-objects/document-checksum.vo';
import { VisibilityScope } from '../enums/visibility-scope.enum';
import { InitialKnowledgeCategory } from '../enums/initial-knowledge-category.enum';
import { DataClassification } from '../enums/data-classification.enum';
import { KnowledgeApprovalStatus } from '../enums/knowledge-approval-status.enum';
import {
  DocumentLifecycleStatus,
  DELETION_LIFECYCLE_STATUSES,
} from '../enums/document-lifecycle-status.enum';
import { DocumentVersionStatus } from '../enums/document-version-status.enum';
import { DocumentVersion, CreateDocumentVersionProps } from './document-version.entity';
import {
  DocumentAlreadyDeletedException,
  DocumentValidationException,
  DuplicateDocumentVersionException,
  InvalidStateTransitionException,
  UnauthorizedDocumentAccessException,
} from '../exceptions/knowledge-document.exceptions';
import {
  KnowledgeDocumentCreatedEvent,
  DocumentVersionAddedEvent,
  KnowledgeDocumentUpdatedEvent,
  KnowledgeDocumentDeletedEvent,
  KnowledgeDocumentRestoredEvent,
} from '../events/document-events';

export interface CreateKnowledgeDocumentProps {
  id?: DocumentId | string;
  title: string;
  description?: string | null;
  tenantId: string;
  uploadedBy: string;
  visibilityScope?: VisibilityScope;
  category?: InitialKnowledgeCategory;
  dataClassification?: DataClassification;
  approvalStatus?: KnowledgeApprovalStatus;
  initialVersion?: Omit<
    CreateDocumentVersionProps,
    'documentId' | 'versionNumber' | 'uploadedBy'
  > & {
    uploadedBy?: string;
  };
}

export interface ReconstituteKnowledgeDocumentProps {
  id: DocumentId | string;
  title: string;
  description?: string | null;
  tenantId: string;
  uploadedBy: string;
  visibilityScope: VisibilityScope;
  category?: InitialKnowledgeCategory;
  dataClassification?: DataClassification;
  approvalStatus?: KnowledgeApprovalStatus;
  quarantineReason?: string | null;
  reviewedBy?: string | null;
  reviewedAt?: Date | null;
  lifecycleStatus?: DocumentLifecycleStatus;
  currentVersionId: string | null;
  activeVersionId?: string | null;
  legalHold?: boolean;
  holdReason?: string | null;
  version: number;
  versions: DocumentVersion[];
  createdAt: Date;
  updatedAt: Date;
  archivedAt?: Date | null;
  deletedAt?: Date | null;
}

export interface AddDocumentVersionProps {
  originalFileName: string;
  mimeType: string;
  fileSize: number;
  checksum: DocumentChecksum | string;
  storageKey: string;
  language?: string;
  uploadedBy?: string;
  id?: string;
}

/**
 * KnowledgeDocument Aggregate Root.
 * Represents the logical container, metadata, ownership, and version lineage of an enterprise document.
 */
export class KnowledgeDocument implements AggregateRoot<DocumentId> {
  private readonly _id: DocumentId;
  private _title: string;
  private _description: string | null;
  private readonly _tenantId: string;
  private readonly _uploadedBy: string;
  private _visibilityScope: VisibilityScope;
  private _category: InitialKnowledgeCategory;
  private _dataClassification: DataClassification;
  private _approvalStatus: KnowledgeApprovalStatus;
  private _quarantineReason: string | null;
  private _reviewedBy: string | null;
  private _reviewedAt: Date | null;
  private _lifecycleStatus: DocumentLifecycleStatus;
  private _currentVersionId: string | null;
  private _activeVersionId: string | null;
  private _legalHold: boolean;
  private _holdReason: string | null;
  private _version: number;
  private readonly _versions: DocumentVersion[] = [];
  private readonly _createdAt: Date;
  private _updatedAt: Date;
  private _archivedAt: Date | null;
  private _deletedAt: Date | null;
  private _uncommittedEvents: DomainEvent[] = [];

  private constructor(props: {
    id: DocumentId;
    title: string;
    description: string | null;
    tenantId: string;
    uploadedBy: string;
    visibilityScope: VisibilityScope;
    category: InitialKnowledgeCategory;
    dataClassification: DataClassification;
    approvalStatus: KnowledgeApprovalStatus;
    quarantineReason: string | null;
    reviewedBy: string | null;
    reviewedAt: Date | null;
    lifecycleStatus: DocumentLifecycleStatus;
    currentVersionId: string | null;
    activeVersionId: string | null;
    legalHold: boolean;
    holdReason: string | null;
    version: number;
    versions: DocumentVersion[];
    createdAt: Date;
    updatedAt: Date;
    archivedAt: Date | null;
    deletedAt: Date | null;
  }) {
    this._id = props.id;
    this._title = props.title;
    this._description = props.description;
    this._tenantId = props.tenantId;
    this._uploadedBy = props.uploadedBy;
    this._visibilityScope = props.visibilityScope;
    this._category = props.category;
    this._dataClassification = props.dataClassification;
    this._approvalStatus = props.approvalStatus;
    this._quarantineReason = props.quarantineReason;
    this._reviewedBy = props.reviewedBy;
    this._reviewedAt = props.reviewedAt ? new Date(props.reviewedAt.getTime()) : null;
    this._lifecycleStatus = props.lifecycleStatus;
    this._currentVersionId = props.currentVersionId;
    this._activeVersionId = props.activeVersionId;
    this._legalHold = props.legalHold;
    this._holdReason = props.holdReason;
    this._version = props.version;
    this._versions = [...props.versions];
    this._createdAt = new Date(props.createdAt.getTime());
    this._updatedAt = new Date(props.updatedAt.getTime());
    this._archivedAt = props.archivedAt ? new Date(props.archivedAt.getTime()) : null;
    this._deletedAt = props.deletedAt ? new Date(props.deletedAt.getTime()) : null;
  }

  // --- Factory Methods ---

  public static create(props: CreateKnowledgeDocumentProps): KnowledgeDocument {
    if (!props.title || props.title.trim() === '') {
      throw new DocumentValidationException('Document title cannot be empty.');
    }
    if (!props.tenantId || props.tenantId.trim() === '') {
      throw new DocumentValidationException('Tenant identity is required for KnowledgeDocument.');
    }
    if (!props.uploadedBy || props.uploadedBy.trim() === '') {
      throw new DocumentValidationException('Uploader identity is required for KnowledgeDocument.');
    }

    const docId = props.id instanceof DocumentId ? props.id : DocumentId.create(props.id);

    const now = new Date();
    const visibilityScope = props.visibilityScope ?? VisibilityScope.ALL_STAFF;
    const category = props.category ?? InitialKnowledgeCategory.BUSINESS_PROCEDURES;
    const dataClassification = props.dataClassification ?? DataClassification.INTERNAL;
    const approvalStatus = props.approvalStatus ?? KnowledgeApprovalStatus.APPROVED_FOR_RAG;

    const doc = new KnowledgeDocument({
      id: docId,
      title: props.title.trim(),
      description: props.description?.trim() ?? null,
      tenantId: props.tenantId.trim(),
      uploadedBy: props.uploadedBy.trim(),
      visibilityScope,
      category,
      dataClassification,
      approvalStatus,
      quarantineReason: null,
      reviewedBy: null,
      reviewedAt: null,
      lifecycleStatus: DocumentLifecycleStatus.ACTIVE,
      currentVersionId: null,
      activeVersionId: null,
      legalHold: false,
      holdReason: null,
      version: 1,
      versions: [],
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      deletedAt: null,
    });

    doc.recordEvent(
      new KnowledgeDocumentCreatedEvent(doc.id.value, doc.version, {
        documentId: doc.id.value,
        tenantId: doc.tenantId,
        title: doc.title,
        uploadedBy: doc.uploadedBy,
        visibilityScope: doc.visibilityScope,
      }),
    );

    if (props.initialVersion) {
      doc.addVersion({
        ...props.initialVersion,
        uploadedBy: props.initialVersion.uploadedBy ?? props.uploadedBy,
      });
    }

    return doc;
  }

  public static reconstitute(props: ReconstituteKnowledgeDocumentProps): KnowledgeDocument {
    const docId = props.id instanceof DocumentId ? props.id : DocumentId.create(props.id);
    const deletedAt = props.deletedAt ?? null;
    const archivedAt = props.archivedAt ?? null;
    const lifecycleStatus =
      props.lifecycleStatus ??
      (deletedAt
        ? DocumentLifecycleStatus.DELETION_PENDING
        : archivedAt
          ? DocumentLifecycleStatus.ARCHIVED
          : DocumentLifecycleStatus.ACTIVE);

    return new KnowledgeDocument({
      id: docId,
      title: props.title,
      description: props.description ?? null,
      tenantId: props.tenantId,
      uploadedBy: props.uploadedBy,
      visibilityScope: props.visibilityScope,
      category: props.category ?? InitialKnowledgeCategory.BUSINESS_PROCEDURES,
      dataClassification: props.dataClassification ?? DataClassification.INTERNAL,
      approvalStatus: props.approvalStatus ?? KnowledgeApprovalStatus.APPROVED_FOR_RAG,
      quarantineReason: props.quarantineReason ?? null,
      reviewedBy: props.reviewedBy ?? null,
      reviewedAt: props.reviewedAt ?? null,
      lifecycleStatus,
      currentVersionId: props.currentVersionId,
      activeVersionId: props.activeVersionId ?? null,
      legalHold: props.legalHold ?? false,
      holdReason: props.holdReason ?? null,
      version: props.version,
      versions: props.versions,
      createdAt: props.createdAt,
      updatedAt: props.updatedAt,
      archivedAt,
      deletedAt,
    });
  }

  // --- Aggregate Root Getters ---

  public get id(): DocumentId {
    return this._id;
  }

  public get version(): number {
    return this._version;
  }

  public get title(): string {
    return this._title;
  }

  public get description(): string | null {
    return this._description;
  }

  public get tenantId(): string {
    return this._tenantId;
  }

  public get uploadedBy(): string {
    return this._uploadedBy;
  }

  public get visibilityScope(): VisibilityScope {
    return this._visibilityScope;
  }

  public get category(): InitialKnowledgeCategory {
    return this._category;
  }

  public get dataClassification(): DataClassification {
    return this._dataClassification;
  }

  public get approvalStatus(): KnowledgeApprovalStatus {
    return this._approvalStatus;
  }

  public get quarantineReason(): string | null {
    return this._quarantineReason;
  }

  public get reviewedBy(): string | null {
    return this._reviewedBy;
  }

  public get reviewedAt(): Date | null {
    return this._reviewedAt ? new Date(this._reviewedAt.getTime()) : null;
  }

  public get lifecycleStatus(): DocumentLifecycleStatus {
    return this._lifecycleStatus;
  }

  public get currentVersionId(): string | null {
    return this._currentVersionId;
  }

  public get activeVersionId(): string | null {
    return this._activeVersionId;
  }

  public get legalHold(): boolean {
    return this._legalHold;
  }

  public get holdReason(): string | null {
    return this._holdReason;
  }

  public get createdAt(): Date {
    return new Date(this._createdAt.getTime());
  }

  public get updatedAt(): Date {
    return new Date(this._updatedAt.getTime());
  }

  public get archivedAt(): Date | null {
    return this._archivedAt ? new Date(this._archivedAt.getTime()) : null;
  }

  public get deletedAt(): Date | null {
    return this._deletedAt ? new Date(this._deletedAt.getTime()) : null;
  }

  public isDeleted(): boolean {
    return this._deletedAt !== null || DELETION_LIFECYCLE_STATUSES.has(this._lifecycleStatus);
  }

  public isArchived(): boolean {
    return this._lifecycleStatus === DocumentLifecycleStatus.ARCHIVED;
  }

  public isEligibleForRetrieval(): boolean {
    return (
      this._lifecycleStatus === DocumentLifecycleStatus.ACTIVE &&
      this._deletedAt === null &&
      this._approvalStatus === KnowledgeApprovalStatus.APPROVED_FOR_RAG
    );
  }

  public isQuarantined(): boolean {
    return this._approvalStatus === KnowledgeApprovalStatus.QUARANTINED;
  }

  public quarantine(reason: string): void {
    this.assertNotDeleted();
    this._approvalStatus = KnowledgeApprovalStatus.QUARANTINED;
    this._quarantineReason = reason.slice(0, 255);
    this._activeVersionId = null;
    this._version += 1;
    this._updatedAt = new Date();
  }

  public markPendingReview(reason?: string | null): void {
    this.assertNotDeleted();
    this._approvalStatus = KnowledgeApprovalStatus.PENDING_REVIEW;
    this._quarantineReason = reason ? reason.slice(0, 255) : null;
    this._activeVersionId = null;
    this._version += 1;
    this._updatedAt = new Date();
  }

  public approveForRag(reviewerId?: string | null): void {
    this.assertNotDeleted();
    this._approvalStatus = KnowledgeApprovalStatus.APPROVED_FOR_RAG;
    this._quarantineReason = null;
    if (reviewerId) {
      this._reviewedBy = reviewerId;
      this._reviewedAt = new Date();
    }
    this._version += 1;
    this._updatedAt = new Date();
  }

  public rejectForRag(reviewerId: string, reason: string): void {
    this.assertNotDeleted();
    this._approvalStatus = KnowledgeApprovalStatus.REJECTED;
    this._quarantineReason = reason.slice(0, 255);
    this._reviewedBy = reviewerId;
    this._reviewedAt = new Date();
    this._activeVersionId = null;
    this._version += 1;
    this._updatedAt = new Date();
  }

  public updateScopeMetadata(
    category?: InitialKnowledgeCategory,
    dataClassification?: DataClassification,
  ): void {
    this.assertNotDeleted();
    if (category !== undefined) {
      this._category = category;
    }
    if (dataClassification !== undefined) {
      this._dataClassification = dataClassification;
    }
    this._version += 1;
    this._updatedAt = new Date();
  }

  // --- Domain Behaviors ---

  /**
   * Adds an immutable document version to this aggregate.
   * Guarantees sequential version numbering and duplicate checksum detection.
   */
  public addVersion(props: AddDocumentVersionProps): DocumentVersion {
    this.assertNotDeleted();

    const checksumVal =
      props.checksum instanceof DocumentChecksum
        ? props.checksum.value
        : DocumentChecksum.create(props.checksum).value;

    // Invariant: Check duplicate checksum within existing versions
    const existing = this._versions.find((v) => v.checksum === checksumVal);
    if (existing) {
      throw new DuplicateDocumentVersionException(checksumVal, existing.versionNumber);
    }

    const nextVersionNumber = this._versions.length + 1;

    const newVersion = DocumentVersion.create({
      id: props.id,
      documentId: this._id.value,
      versionNumber: nextVersionNumber,
      status: DocumentVersionStatus.PENDING,
      originalFileName: props.originalFileName,
      mimeType: props.mimeType,
      fileSize: props.fileSize,
      checksum: checksumVal,
      storageKey: props.storageKey,
      language: props.language,
      uploadedBy: props.uploadedBy ?? this._uploadedBy,
    });

    this._versions.push(newVersion);
    this._currentVersionId = newVersion.id;
    this._version += 1;
    this._updatedAt = new Date();

    this.recordEvent(
      new DocumentVersionAddedEvent(this._id.value, this._version, {
        documentId: this._id.value,
        versionId: newVersion.id,
        versionNumber: newVersion.versionNumber,
        checksum: newVersion.checksum,
        storageKey: newVersion.storageKey,
        fileSize: newVersion.fileSize,
        mimeType: newVersion.mimeType,
        uploadedBy: newVersion.uploadedBy,
      }),
    );

    return newVersion;
  }

  /**
   * Updates human-readable document metadata.
   */
  public updateMetadata(title: string, description?: string | null): void {
    this.assertNotDeleted();
    if (!title || title.trim() === '') {
      throw new DocumentValidationException('Updated document title cannot be empty.');
    }

    this._title = title.trim();
    this._description =
      description !== undefined ? (description?.trim() ?? null) : this._description;
    this._version += 1;
    this._updatedAt = new Date();

    this.recordEvent(
      new KnowledgeDocumentUpdatedEvent(this._id.value, this._version, {
        documentId: this._id.value,
        title: this._title,
        description: this._description,
      }),
    );
  }

  /**
   * Modifies the document's visibility access scope.
   */
  public changeVisibilityScope(newScope: VisibilityScope): void {
    this.assertNotDeleted();
    this._visibilityScope = newScope;
    this._version += 1;
    this._updatedAt = new Date();
  }

  /**
   * Atomically promotes a fully processed and indexed version to ACTIVE for retrieval,
   * deactivating any previously active version.
   * Deletion and archival always take precedence: cannot activate a version on a non-ACTIVE document.
   */
  public activateVersion(versionId: string): DocumentVersion {
    if (this.isDeleted()) {
      throw new InvalidStateTransitionException(
        this._lifecycleStatus,
        'ACTIVE_VERSION',
        'Cannot activate a version on a deleted or deletion-pending document.',
      );
    }
    if (this._lifecycleStatus !== DocumentLifecycleStatus.ACTIVE) {
      throw new InvalidStateTransitionException(
        this._lifecycleStatus,
        'ACTIVE_VERSION',
        'Cannot activate a version on a non-ACTIVE (e.g. ARCHIVED) document.',
      );
    }

    const targetIdx = this._versions.findIndex((v) => v.id === versionId);
    if (targetIdx === -1) {
      throw new DocumentValidationException(
        `Document version '${versionId}' does not belong to document '${this._id.value}'.`,
      );
    }

    const targetVersion = this._versions[targetIdx]!;
    if (targetVersion.status === DocumentVersionStatus.DELETED) {
      throw new InvalidStateTransitionException(
        DocumentVersionStatus.DELETED,
        DocumentVersionStatus.ACTIVE,
        'Deleted versions cannot be activated.',
      );
    }

    for (let i = 0; i < this._versions.length; i++) {
      const ver = this._versions[i]!;
      if (ver.id === versionId) {
        this._versions[i] = ver.withStatus(DocumentVersionStatus.ACTIVE);
      } else if (ver.status === DocumentVersionStatus.ACTIVE) {
        this._versions[i] = ver.withStatus(DocumentVersionStatus.INACTIVE);
      }
    }

    this._activeVersionId = versionId;
    this._version += 1;
    this._updatedAt = new Date();
    return this._versions[targetIdx]!;
  }

  /**
   * Deactivates a specific version so it is no longer eligible for retrieval.
   */
  public deactivateVersion(versionId: string): void {
    const targetIdx = this._versions.findIndex((v) => v.id === versionId);
    if (targetIdx === -1) {
      throw new DocumentValidationException(
        `Document version '${versionId}' does not belong to document '${this._id.value}'.`,
      );
    }

    const target = this._versions[targetIdx]!;
    if (target.status === DocumentVersionStatus.DELETED) {
      return;
    }

    this._versions[targetIdx] = target.withStatus(DocumentVersionStatus.INACTIVE);
    if (this._activeVersionId === versionId) {
      this._activeVersionId = null;
    }
    this._version += 1;
    this._updatedAt = new Date();
  }

  /**
   * Marks a non-active version as DELETED.
   */
  public deleteVersion(versionId: string): void {
    const targetIdx = this._versions.findIndex((v) => v.id === versionId);
    if (targetIdx === -1) {
      throw new DocumentValidationException(
        `Document version '${versionId}' does not belong to document '${this._id.value}'.`,
      );
    }

    const target = this._versions[targetIdx]!;
    if (target.status === DocumentVersionStatus.ACTIVE || this._activeVersionId === versionId) {
      throw new InvalidStateTransitionException(
        DocumentVersionStatus.ACTIVE,
        DocumentVersionStatus.DELETED,
        'Cannot delete the active retrieval version directly; deactivate or delete the document instead.',
      );
    }

    this._versions[targetIdx] = target.withStatus(DocumentVersionStatus.DELETED);
    this._version += 1;
    this._updatedAt = new Date();
  }

  /**
   * Transitions an ACTIVE document to ARCHIVED (read-only, excluded from ordinary retrieval).
   */
  public archive(archivedBy: string): void {
    this.assertNotDeleted();
    if (this._lifecycleStatus === DocumentLifecycleStatus.ARCHIVED) {
      throw new InvalidStateTransitionException(
        DocumentLifecycleStatus.ARCHIVED,
        DocumentLifecycleStatus.ARCHIVED,
        'Document is already archived.',
      );
    }
    if (!archivedBy || archivedBy.trim() === '') {
      throw new DocumentValidationException('Actor identity is required to archive a document.');
    }

    this._lifecycleStatus = DocumentLifecycleStatus.ARCHIVED;
    this._archivedAt = new Date();
    this._version += 1;
    this._updatedAt = new Date();
  }

  /**
   * Transitions an ARCHIVED document back to ACTIVE.
   */
  public unarchive(actorId: string): void {
    this.assertNotDeleted();
    if (this._lifecycleStatus !== DocumentLifecycleStatus.ARCHIVED) {
      throw new InvalidStateTransitionException(
        this._lifecycleStatus,
        DocumentLifecycleStatus.ACTIVE,
        'Only ARCHIVED documents can be unarchived.',
      );
    }
    if (!actorId || actorId.trim() === '') {
      throw new DocumentValidationException('Actor identity is required to unarchive a document.');
    }

    this._lifecycleStatus = DocumentLifecycleStatus.ACTIVE;
    this._archivedAt = null;
    this._version += 1;
    this._updatedAt = new Date();
  }

  /**
   * Places or releases a legal/operational hold on this document.
   * Placing a hold on a non-ACTIVE document never restores retrieval eligibility.
   */
  public setLegalHold(held: boolean, reason?: string | null): void {
    if (this._lifecycleStatus === DocumentLifecycleStatus.DELETED) {
      throw new DocumentAlreadyDeletedException(this._id.value);
    }
    this._legalHold = held;
    this._holdReason = held ? reason?.trim() || 'Legal or operational hold active' : null;
    this._version += 1;
    this._updatedAt = new Date();
  }

  /**
   * Soft-deletes the document aggregate (transitions to DELETION_PENDING),
   * immediately disabling retrieval while preserving immutable version history for grace-window restore.
   */
  public softDelete(deletedBy: string): void {
    if (this.isDeleted()) {
      throw new DocumentAlreadyDeletedException(this._id.value);
    }
    if (!deletedBy || deletedBy.trim() === '') {
      throw new DocumentValidationException(
        'Deleter identity is required to soft-delete a document.',
      );
    }

    this._lifecycleStatus = DocumentLifecycleStatus.DELETION_PENDING;
    this._deletedAt = new Date();
    this._version += 1;
    this._updatedAt = new Date();

    this.recordEvent(
      new KnowledgeDocumentDeletedEvent(this._id.value, this._version, {
        documentId: this._id.value,
        deletedBy: deletedBy.trim(),
        deletedAt: this._deletedAt,
      }),
    );
  }

  /**
   * Restores a DELETION_PENDING document back to ACTIVE.
   * Documents in DELETION_IN_PROGRESS, DELETION_FAILED, or DELETED cannot be restored.
   */
  public restore(): void {
    if (this._lifecycleStatus !== DocumentLifecycleStatus.DELETION_PENDING) {
      throw new InvalidStateTransitionException(
        this._lifecycleStatus,
        DocumentLifecycleStatus.ACTIVE,
        this._lifecycleStatus === DocumentLifecycleStatus.DELETED
          ? 'Permanently deleted documents cannot be reactivated.'
          : 'Only DELETION_PENDING documents can be restored.',
      );
    }

    this._lifecycleStatus = DocumentLifecycleStatus.ACTIVE;
    this._deletedAt = null;
    this._archivedAt = null;
    this._version += 1;
    this._updatedAt = new Date();

    this.recordEvent(
      new KnowledgeDocumentRestoredEvent(this._id.value, this._version, {
        documentId: this._id.value,
      }),
    );
  }

  /**
   * Transitions DELETION_PENDING or DELETION_FAILED to DELETION_IN_PROGRESS.
   */
  public startDeletion(): void {
    if (
      this._lifecycleStatus !== DocumentLifecycleStatus.DELETION_PENDING &&
      this._lifecycleStatus !== DocumentLifecycleStatus.DELETION_FAILED
    ) {
      throw new InvalidStateTransitionException(
        this._lifecycleStatus,
        DocumentLifecycleStatus.DELETION_IN_PROGRESS,
        'Physical deletion can only start from DELETION_PENDING or DELETION_FAILED.',
      );
    }

    this._lifecycleStatus = DocumentLifecycleStatus.DELETION_IN_PROGRESS;
    this._version += 1;
    this._updatedAt = new Date();
  }

  /**
   * Transitions DELETION_IN_PROGRESS to DELETION_FAILED without restoring retrieval eligibility.
   */
  public failDeletion(): void {
    if (this._lifecycleStatus !== DocumentLifecycleStatus.DELETION_IN_PROGRESS) {
      throw new InvalidStateTransitionException(
        this._lifecycleStatus,
        DocumentLifecycleStatus.DELETION_FAILED,
        'Only DELETION_IN_PROGRESS can transition to DELETION_FAILED.',
      );
    }

    this._lifecycleStatus = DocumentLifecycleStatus.DELETION_FAILED;
    this._version += 1;
    this._updatedAt = new Date();
  }

  /**
   * Transitions DELETION_IN_PROGRESS to terminal DELETED state.
   */
  public completeDeletion(): void {
    if (this._lifecycleStatus !== DocumentLifecycleStatus.DELETION_IN_PROGRESS) {
      throw new InvalidStateTransitionException(
        this._lifecycleStatus,
        DocumentLifecycleStatus.DELETED,
        'Only DELETION_IN_PROGRESS can transition to DELETED.',
      );
    }

    this._lifecycleStatus = DocumentLifecycleStatus.DELETED;
    this._activeVersionId = null;
    for (let i = 0; i < this._versions.length; i++) {
      this._versions[i] = this._versions[i]!.withStatus(DocumentVersionStatus.DELETED);
    }
    this._version += 1;
    this._updatedAt = new Date();
  }

  // --- Version Queries ---

  public getVersion(versionNumber: number): DocumentVersion | undefined {
    return this._versions.find((v) => v.versionNumber === versionNumber);
  }

  public getVersionById(versionId: string): DocumentVersion | undefined {
    return this._versions.find((v) => v.id === versionId);
  }

  public getCurrentVersion(): DocumentVersion | undefined {
    if (!this._currentVersionId) {
      return this._versions.length > 0 ? this._versions[this._versions.length - 1] : undefined;
    }
    return this._versions.find((v) => v.id === this._currentVersionId);
  }

  public getActiveVersion(): DocumentVersion | undefined {
    if (!this._activeVersionId) {
      return this._versions.find((v) => v.status === DocumentVersionStatus.ACTIVE);
    }
    return this._versions.find((v) => v.id === this._activeVersionId);
  }

  public getAllVersions(): ReadonlyArray<DocumentVersion> {
    return Object.freeze([...this._versions]);
  }

  // --- Ownership & Boundary Enforcement ---

  public assertTenantOwnership(tenantId: string): void {
    if (!tenantId || this._tenantId !== tenantId.trim()) {
      throw new UnauthorizedDocumentAccessException(
        `Cross-tenant access forbidden. Expected tenant '${this._tenantId}', got '${tenantId}'.`,
      );
    }
  }

  private assertNotDeleted(): void {
    if (this.isDeleted()) {
      throw new DocumentAlreadyDeletedException(this._id.value);
    }
  }

  // --- Event Handling ---

  private recordEvent(event: DomainEvent): void {
    this._uncommittedEvents.push(event);
  }

  public getUncommittedEvents(): ReadonlyArray<DomainEvent> {
    return Object.freeze([...this._uncommittedEvents]);
  }

  public clearEvents(): void {
    this._uncommittedEvents = [];
  }
}
