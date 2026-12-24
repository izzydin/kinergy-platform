/**
 * Domain enum representing tenant ownership verification state for RecurrenceSeries.
 */
export enum RecurrenceOwnershipStatus {
  VERIFIED = 'VERIFIED',
  UNRESOLVED = 'UNRESOLVED',
  RECONCILED = 'RECONCILED',
  RECONCILIATION_REQUIRED = 'RECONCILIATION_REQUIRED',
}
