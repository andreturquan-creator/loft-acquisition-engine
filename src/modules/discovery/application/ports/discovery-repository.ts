import type { AdAccountConnection } from '../../domain/ad-account-connection.js';
import type { CampaignMetrics } from '../../domain/campaign-metrics.js';
import type { MarketingCampaign } from '../../domain/campaign.js';
import type { Lead, LeadSource } from '../../domain/lead.js';

/**
 * Durable integration event written to `shared.outbox_events` in the same
 * transaction as the business change it describes.
 */
export interface OutboxEventRecord {
  readonly eventType: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly occurredAt: Date;
}

export interface LeadIngestionRecord {
  readonly lead: Lead;
  readonly outbox: OutboxEventRecord;
  /**
   * Tenant-scoped hash of the lead's contact identifier, used for duplicate
   * detection. Kept out of the `Lead` aggregate because it is a lookup aid, not
   * a business attribute of the enquiry.
   */
  readonly contactFingerprint: string | null;
  /**
   * Whether the lead may enter automated outreach immediately. True only for
   * sources whose provenance is verified (a signed provider webhook); open
   * public form submissions require an explicit approval.
   */
  readonly outreachApproved: boolean;
}

export type LeadIngestionOutcome =
  { readonly status: 'ingested'; readonly lead: Lead } | { readonly status: 'duplicate' };

/**
 * Persistence port owned by the discovery application layer. The Postgres
 * adapter implements it against `discovery.*` plus the shared outbox table.
 */
export interface DiscoveryRepository {
  saveAdAccount(connection: AdAccountConnection): Promise<AdAccountConnection>;

  /** Most recently connected account for a tenant, used when no id is supplied. */
  findAdAccountByTenantId(tenantId: string): Promise<AdAccountConnection | undefined>;

  findAdAccountById(tenantId: string, id: string): Promise<AdAccountConnection | undefined>;

  findAdAccountByExternalId(
    tenantId: string,
    externalAccountId: string,
  ): Promise<AdAccountConnection | undefined>;

  /**
   * Tenant lookup used by the lead webhook. This is deliberately not
   * tenant-scoped because the webhook carries a Page id, not a tenant id.
   */
  findAdAccountByPageId(pageId: string): Promise<AdAccountConnection | undefined>;

  listAdAccounts(tenantId: string): Promise<readonly AdAccountConnection[]>;

  /** Upserts each campaign and returns the persisted projection. */
  saveCampaignMetrics(metrics: readonly CampaignMetrics[]): Promise<readonly CampaignMetrics[]>;

  findCampaignByExternalId(
    tenantId: string,
    externalCampaignId: string,
  ): Promise<CampaignMetrics | undefined>;

  listCampaignMetrics(tenantId: string, limit: number): Promise<readonly CampaignMetrics[]>;

  /** First-party attribution campaigns, keyed by a tenant-scoped public handle. */
  saveMarketingCampaign(campaign: MarketingCampaign): Promise<MarketingCampaign>;

  findMarketingCampaignByPublicKey(
    tenantId: string,
    publicKey: string,
  ): Promise<MarketingCampaign | undefined>;

  listMarketingCampaigns(tenantId: string, limit: number): Promise<readonly MarketingCampaign[]>;

  findLeadByExternalId(
    tenantId: string,
    source: LeadSource,
    externalLeadId: string,
  ): Promise<Lead | undefined>;

  findLeadById(tenantId: string, leadId: string): Promise<Lead | undefined>;

  /**
   * Most recent live lead in the tenant with this contact fingerprint, captured
   * at or after `since`. Used to recognise a repeat enquiry from the same person
   * even when the client supplies no idempotency key.
   */
  findRecentLeadByContact(
    tenantId: string,
    contactFingerprint: string,
    since: Date,
  ): Promise<Lead | undefined>;

  /**
   * Inserts the lead and its outbox event atomically. A duplicate
   * `(tenant_id, source, external_lead_id)` returns `duplicate` and writes no
   * outbox event, which is what makes webhook redelivery safe.
   */
  saveLeadWithOutbox(record: LeadIngestionRecord): Promise<LeadIngestionOutcome>;

  /** Replaces the mutable fields of an existing tenant-scoped lead. */
  updateLead(lead: Lead): Promise<Lead>;

  /**
   * Clears a lead for automated outreach. Idempotent: an already-approved lead
   * keeps its original approver and timestamp.
   */
  approveLeadOutreach(
    tenantId: string,
    leadId: string,
    actorUserId: string,
    now: Date,
  ): Promise<boolean>;

  /**
   * Bulk redaction for the retention control. Returns the number of leads
   * anonymised. Redaction is deliberately a set-based statement: the job never
   * loads contact data into application memory.
   */
  redactExpiredLeads(tenantId: string, now: Date): Promise<number>;

  /**
   * Tenants that currently hold at least one lead past its retention date.
   * Drives the scheduled sweep without the worker enumerating tenants from
   * another context.
   */
  listTenantIdsWithExpiredLeads(now: Date, limit: number): Promise<readonly string[]>;

  listLeads(tenantId: string, limit: number): Promise<readonly Lead[]>;
}
