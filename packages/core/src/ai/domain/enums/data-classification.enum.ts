export enum DataClassification {
  PUBLIC = 'PUBLIC',
  INTERNAL = 'INTERNAL',
  CONFIDENTIAL = 'CONFIDENTIAL',
  RESTRICTED = 'RESTRICTED',
}

/**
 * Only PUBLIC and INTERNAL classifications are eligible for the initial RAG knowledge base.
 * CONFIDENTIAL and RESTRICTED are prohibited in the initial release.
 */
export const PERMITTED_INITIAL_CLASSIFICATIONS: ReadonlySet<DataClassification> = new Set([
  DataClassification.PUBLIC,
  DataClassification.INTERNAL,
]);
