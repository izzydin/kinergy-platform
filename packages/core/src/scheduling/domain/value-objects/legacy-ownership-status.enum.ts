/**
 * Legacy tenant ownership state for Appointment records (Option C).
 *
 * - VERIFIED: Ownership established via trusted creation context or verified user relationship.
 * - UNRESOLVED: Historical record whose tenant ownership is not verified (`tenantId === null`).
 * - RECONCILED: Historical record explicitly assigned to a tenant via audited reconciliation.
 */
export enum LegacyOwnershipStatus {
  VERIFIED = 'VERIFIED',
  UNRESOLVED = 'UNRESOLVED',
  RECONCILED = 'RECONCILED',
}
