/**
 * Campaign spend projection for the acquisition dashboard.
 *
 * Spend lives in discovery (`campaign_metrics`), while pipeline, quotations and
 * revenue live in crm. `crm` asks discovery for this snapshot and joins it in
 * memory rather than reaching into another schema.
 */
export interface CampaignPerformanceEntry {
  /**
   * Attribution key. A client-owned marketing campaign is keyed by its public
   * handle; a provider-only campaign (synced from Facebook) by its external id.
   */
  readonly key: string;
  readonly name: string;
  readonly channel: string;
  readonly externalCampaignId: string | null;
  readonly spendCents: number;
  readonly platformLeads: number;
}

export interface CampaignPerformanceSnapshot {
  readonly campaigns: readonly CampaignPerformanceEntry[];
}

export interface CampaignPerformanceLookup {
  getPerformance(tenantId: string): Promise<CampaignPerformanceSnapshot>;
}
