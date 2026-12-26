import { RecurrenceSeries, RecurrenceSeriesId } from '../recurrence';

export interface RecurrenceSeriesRepository {
  /**
   * @deprecated Internal/administrative use only. Tenant-facing operations must use findByIdForTenant.
   */
  findById(id: RecurrenceSeriesId | string): Promise<RecurrenceSeries | null>;
  findByIdForTenant?(
    id: RecurrenceSeriesId | string,
    tenantId: string,
  ): Promise<RecurrenceSeries | null>;
  findByIdForTenantForUpdate?(
    id: RecurrenceSeriesId | string,
    tenantId: string,
  ): Promise<RecurrenceSeries | null>;
  /**
   * @deprecated Internal/administrative use only. Tenant-facing operations must use findByClientIdForTenant.
   */
  findByClientId(clientId: string): Promise<RecurrenceSeries[]>;
  findByClientIdForTenant?(clientId: string, tenantId: string): Promise<RecurrenceSeries[]>;
  save(series: RecurrenceSeries): Promise<void>;
}
