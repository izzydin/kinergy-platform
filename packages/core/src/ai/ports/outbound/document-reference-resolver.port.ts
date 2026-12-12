import { ExtractedDocumentReference } from '../../domain/services/document-reference-extractor';
import { VisibilityScope } from '../../domain/enums/visibility-scope.enum';

export type DocumentReferenceResolutionStatus =
  'INDEXED' | 'PROCESSING' | 'INDEXING_FAILED' | 'NO_CONTENT' | 'INACCESSIBLE' | 'NOT_FOUND';

export interface ResolvedDocumentReference {
  readonly reference: ExtractedDocumentReference;
  readonly status: DocumentReferenceResolutionStatus;
  readonly documentId?: string;
  readonly activeVersionId?: string | null;
  readonly title?: string;
  readonly originalFileName?: string | null;
  readonly visibilityScope?: VisibilityScope;
  readonly versionNumber?: number | null;
  readonly chunkCount?: number;
}

export const DOCUMENT_REFERENCE_RESOLVER_PORT = Symbol('DOCUMENT_REFERENCE_RESOLVER_PORT');

export interface IDocumentReferenceResolverPort {
  resolveByReference(
    tenantId: string,
    reference: ExtractedDocumentReference,
    allowedVisibilityScopes: readonly VisibilityScope[],
  ): Promise<ResolvedDocumentReference>;
}
