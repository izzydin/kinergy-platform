export enum DocumentDeletionJobStatus {
  ACCEPTED = 'ACCEPTED',
  IN_PROGRESS = 'IN_PROGRESS',
  RETRY_PENDING = 'RETRY_PENDING',
  COMPLETED = 'COMPLETED',
  FAILED = 'FAILED',
  PARTIAL_FAILED = 'PARTIAL_FAILED',
  MANUAL_INTERVENTION_REQUIRED = 'MANUAL_INTERVENTION_REQUIRED',
}

export type DeletionFailureClassification = 'TRANSIENT' | 'PERMANENT';

export interface CreateDocumentDeletionJobProps {
  id?: string;
  tenantId: string;
  documentId: string;
  requestedBy: string;
  correlationId: string;
  deletionScope?: string;
  targetVersionIds?: string[];
  maxAttempts?: number;
}

export interface ReconstituteDocumentDeletionJobProps {
  id: string;
  tenantId: string;
  documentId: string;
  requestedBy: string;
  correlationId: string;
  status: DocumentDeletionJobStatus;
  deletionScope: string;
  targetVersionIds: string[];
  attemptCount: number;
  maxAttempts: number;
  vectorsCleaned: boolean;
  chunksCleaned: boolean;
  storageCleaned: boolean;
  citationsRedacted: boolean;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  failureClassification?: DeletionFailureClassification | null;
  requestedAt: Date;
  lastAttemptAt?: Date | null;
  nextRetryAt?: Date | null;
  startedAt: Date | null;
  completedAt: Date | null;
  updatedAt: Date;
}

/**
 * Durable deletion operation workflow aggregate.
 * Tracks stable operationId, tenant/document scope, per-representation cleanup checkpoints,
 * and idempotent retry state independently of KnowledgeDocument cascade deletes.
 */
export class DocumentDeletionJob {
  public readonly id: string;
  public readonly tenantId: string;
  public readonly documentId: string;
  public readonly requestedBy: string;
  public readonly correlationId: string;
  public readonly deletionScope: string;
  public readonly targetVersionIds: readonly string[];
  public readonly maxAttempts: number;
  public readonly requestedAt: Date;

  private _status: DocumentDeletionJobStatus;
  private _attemptCount: number;
  private _vectorsCleaned: boolean;
  private _chunksCleaned: boolean;
  private _storageCleaned: boolean;
  private _citationsRedacted: boolean;
  private _lastErrorCode: string | null;
  private _lastErrorMessage: string | null;
  private _failureClassification: DeletionFailureClassification | null;
  private _lastAttemptAt: Date | null;
  private _nextRetryAt: Date | null;
  private _startedAt: Date | null;
  private _completedAt: Date | null;
  private _updatedAt: Date;

  private constructor(props: ReconstituteDocumentDeletionJobProps) {
    this.id = props.id;
    this.tenantId = props.tenantId;
    this.documentId = props.documentId;
    this.requestedBy = props.requestedBy;
    this.correlationId = props.correlationId;
    this.deletionScope = props.deletionScope;
    this.targetVersionIds = Object.freeze([...props.targetVersionIds]);
    this.maxAttempts = props.maxAttempts;
    this.requestedAt = new Date(props.requestedAt.getTime());

    this._status = props.status;
    this._attemptCount = props.attemptCount;
    this._vectorsCleaned = props.vectorsCleaned;
    this._chunksCleaned = props.chunksCleaned;
    this._storageCleaned = props.storageCleaned;
    this._citationsRedacted = props.citationsRedacted;
    this._lastErrorCode = props.lastErrorCode;
    this._lastErrorMessage = props.lastErrorMessage;
    this._failureClassification = props.failureClassification ?? null;
    this._lastAttemptAt = props.lastAttemptAt ? new Date(props.lastAttemptAt.getTime()) : null;
    this._nextRetryAt = props.nextRetryAt ? new Date(props.nextRetryAt.getTime()) : null;
    this._startedAt = props.startedAt ? new Date(props.startedAt.getTime()) : null;
    this._completedAt = props.completedAt ? new Date(props.completedAt.getTime()) : null;
    this._updatedAt = new Date(props.updatedAt.getTime());
  }

  public static create(props: CreateDocumentDeletionJobProps): DocumentDeletionJob {
    if (!props.tenantId?.trim()) throw new Error('tenantId is required for DocumentDeletionJob.');
    if (!props.documentId?.trim())
      throw new Error('documentId is required for DocumentDeletionJob.');
    if (!props.requestedBy?.trim())
      throw new Error('requestedBy is required for DocumentDeletionJob.');
    if (!props.correlationId?.trim()) {
      throw new Error('correlationId is required for DocumentDeletionJob.');
    }

    const now = new Date();
    return new DocumentDeletionJob({
      id:
        props.id?.trim() ||
        (typeof globalThis !== 'undefined' && globalThis.crypto?.randomUUID
          ? globalThis.crypto.randomUUID()
          : `del_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`),
      tenantId: props.tenantId.trim(),
      documentId: props.documentId.trim(),
      requestedBy: props.requestedBy.trim(),
      correlationId: props.correlationId.trim(),
      status: DocumentDeletionJobStatus.ACCEPTED,
      deletionScope: props.deletionScope?.trim() || 'FULL_DOCUMENT',
      targetVersionIds: props.targetVersionIds ?? [],
      attemptCount: 0,
      maxAttempts: props.maxAttempts ?? 5,
      vectorsCleaned: false,
      chunksCleaned: false,
      storageCleaned: false,
      citationsRedacted: false,
      lastErrorCode: null,
      lastErrorMessage: null,
      failureClassification: null,
      requestedAt: now,
      lastAttemptAt: null,
      nextRetryAt: null,
      startedAt: null,
      completedAt: null,
      updatedAt: now,
    });
  }

  public static reconstitute(props: ReconstituteDocumentDeletionJobProps): DocumentDeletionJob {
    return new DocumentDeletionJob(props);
  }

  public get status(): DocumentDeletionJobStatus {
    return this._status;
  }
  public get attemptCount(): number {
    return this._attemptCount;
  }
  public get vectorsCleaned(): boolean {
    return this._vectorsCleaned;
  }
  public get chunksCleaned(): boolean {
    return this._chunksCleaned;
  }
  public get storageCleaned(): boolean {
    return this._storageCleaned;
  }
  public get citationsRedacted(): boolean {
    return this._citationsRedacted;
  }
  public get lastErrorCode(): string | null {
    return this._lastErrorCode;
  }
  public get lastErrorMessage(): string | null {
    return this._lastErrorMessage;
  }
  public get failureClassification(): DeletionFailureClassification | null {
    return this._failureClassification;
  }
  public get lastAttemptAt(): Date | null {
    return this._lastAttemptAt ? new Date(this._lastAttemptAt.getTime()) : null;
  }
  public get nextRetryAt(): Date | null {
    return this._nextRetryAt ? new Date(this._nextRetryAt.getTime()) : null;
  }
  public get startedAt(): Date | null {
    return this._startedAt ? new Date(this._startedAt.getTime()) : null;
  }
  public get completedAt(): Date | null {
    return this._completedAt ? new Date(this._completedAt.getTime()) : null;
  }
  public get updatedAt(): Date {
    return new Date(this._updatedAt.getTime());
  }

  public isTerminal(): boolean {
    return this._status === DocumentDeletionJobStatus.COMPLETED;
  }

  public hasAnyCompletedStep(): boolean {
    return (
      this._vectorsCleaned || this._chunksCleaned || this._storageCleaned || this._citationsRedacted
    );
  }

  public markInProgress(): void {
    if (this._status === DocumentDeletionJobStatus.COMPLETED) {
      return;
    }
    this._status = DocumentDeletionJobStatus.IN_PROGRESS;
    this._attemptCount += 1;
    const now = new Date();
    this._startedAt = this._startedAt ?? now;
    this._lastAttemptAt = now;
    this._nextRetryAt = null;
    this._lastErrorCode = null;
    this._lastErrorMessage = null;
    this._failureClassification = null;
    this._updatedAt = now;
  }

  public markVectorsCleaned(): void {
    this._vectorsCleaned = true;
    this._updatedAt = new Date();
  }

  public markStorageCleaned(): void {
    this._storageCleaned = true;
    this._updatedAt = new Date();
  }

  public markChunksCleaned(): void {
    this._chunksCleaned = true;
    this._updatedAt = new Date();
  }

  public markCitationsRedacted(): void {
    this._citationsRedacted = true;
    this._updatedAt = new Date();
  }

  public markCompleted(): void {
    this._status = DocumentDeletionJobStatus.COMPLETED;
    this._vectorsCleaned = true;
    this._storageCleaned = true;
    this._chunksCleaned = true;
    this._citationsRedacted = true;
    this._lastErrorCode = null;
    this._lastErrorMessage = null;
    this._completedAt = new Date();
    this._updatedAt = new Date();
  }

  public markFailed(
    errorCode: string,
    errorMessage: string,
    options?: {
      classification?: DeletionFailureClassification;
      nextRetryAt?: Date | null;
    },
  ): void {
    const classification = options?.classification ?? 'TRANSIENT';
    this._failureClassification = classification;
    this._lastErrorCode = errorCode.slice(0, 100);
    this._lastErrorMessage = errorMessage;

    if (classification === 'PERMANENT' || this._attemptCount >= this.maxAttempts) {
      this._status = DocumentDeletionJobStatus.MANUAL_INTERVENTION_REQUIRED;
      this._nextRetryAt = null;
    } else if (options?.nextRetryAt) {
      this._status = DocumentDeletionJobStatus.RETRY_PENDING;
      this._nextRetryAt = new Date(options.nextRetryAt.getTime());
    } else {
      this._status = this.hasAnyCompletedStep()
        ? DocumentDeletionJobStatus.PARTIAL_FAILED
        : DocumentDeletionJobStatus.FAILED;
      this._nextRetryAt = null;
    }
    this._updatedAt = new Date();
  }

  public retry(): void {
    if (this._status === DocumentDeletionJobStatus.COMPLETED) {
      return;
    }
    this._status = DocumentDeletionJobStatus.ACCEPTED;
    this._nextRetryAt = null;
    this._lastErrorCode = null;
    this._lastErrorMessage = null;
    this._failureClassification = null;
    this._updatedAt = new Date();
  }

  public getCompletedSteps(): string[] {
    const steps: string[] = [];
    if (this._vectorsCleaned) steps.push('vectors');
    if (this._storageCleaned) steps.push('storage');
    if (this._chunksCleaned) steps.push('chunks');
    if (this._citationsRedacted) steps.push('citations');
    return steps;
  }

  public getPendingSteps(): string[] {
    const steps: string[] = [];
    if (!this._vectorsCleaned) steps.push('vectors');
    if (!this._storageCleaned) steps.push('storage');
    if (!this._chunksCleaned) steps.push('chunks');
    if (!this._citationsRedacted) steps.push('citations');
    return steps;
  }
}
