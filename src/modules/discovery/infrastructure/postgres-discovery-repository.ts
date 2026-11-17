import { AppError } from '../../../shared/index.js';
import type { Database } from '../../../shared/ports/database.js';
import {
  AdAccountConnection,
  isAdAccountProvider,
  isAdAccountStatus,
  type AdAccountStatus,
} from '../domain/ad-account-connection.js';
import {
  CampaignMetrics,
  isCampaignStatus,
  type CampaignStatus,
} from '../domain/campaign-metrics.js';
import {
  isMarketingCampaignStatus,
  isMarketingChannel,
  MarketingCampaign,
  type MarketingChannel,
  type MarketingCampaignStatus,
} from '../domain/campaign.js';
import {
  isLeadSource,
  isLeadStatus,
  isLeadTimeline,
  isLeadWarmth,
  isLoftType,
  isSuitabilityStatus,
  Lead,
  type LeadSource,
  type LeadStatus,
  type LeadWarmth,
  type LeadTimeline,
  type LoftType,
  type SuitabilityStatus,
} from '../domain/lead.js';
import type {
  DiscoveryRepository,
  LeadIngestionOutcome,
  LeadIngestionRecord,
} from '../application/ports/discovery-repository.js';

const AD_ACCOUNT_COLUMNS = `id, tenant_id, provider, external_account_id, account_name, page_id,
  currency, timezone, access_token_ciphertext, token_expires_at, status, last_synced_at,
  created_at, updated_at`;

const CAMPAIGN_COLUMNS = `id, tenant_id, ad_account_id, external_campaign_id, name, status,
  objective, daily_budget, lifetime_budget, spend_cents, impressions, clicks, leads,
  synced_at, created_at, updated_at`;

const MARKETING_CAMPAIGN_COLUMNS = `id, tenant_id, name, channel, public_key,
  external_campaign_id, utm_source, utm_medium, utm_campaign, landing_page, status,
  created_at, updated_at`;

const LEAD_COLUMNS = `id, tenant_id, ad_account_id, source, external_lead_id, form_id,
  campaign_id, campaign_key, ad_id, full_name, email, phone, postcode, property_type,
  loft_type, timeline, budget_cents, bedrooms, suitability, consent_given, consent_at,
  consent_version, consent_source, consent_text_hash, marketing_opt_in, utm_source,
  utm_medium, utm_campaign, utm_term, utm_content, landing_page, referrer, ip_hash,
  retention_expires_at, redacted_at, message, status, warmth, raw_payload, captured_at,
  created_at, updated_at`;

interface AdAccountRow extends Record<string, unknown> {
  readonly id: string;
  readonly tenant_id: string;
  readonly provider: string;
  readonly external_account_id: string;
  readonly account_name: string;
  readonly page_id: string | null;
  readonly currency: string;
  readonly timezone: string;
  readonly access_token_ciphertext: string;
  readonly token_expires_at: Date | string | null;
  readonly status: string;
  readonly last_synced_at: Date | string | null;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
}

interface CampaignRow extends Record<string, unknown> {
  readonly id: string;
  readonly tenant_id: string;
  readonly ad_account_id: string;
  readonly external_campaign_id: string;
  readonly name: string;
  readonly status: string;
  readonly objective: string | null;
  readonly daily_budget: number | null;
  readonly lifetime_budget: number | null;
  readonly spend_cents: number;
  readonly impressions: number;
  readonly clicks: number;
  readonly leads: number;
  readonly synced_at: Date | string;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
}

interface MarketingCampaignRow extends Record<string, unknown> {
  readonly id: string;
  readonly tenant_id: string;
  readonly name: string;
  readonly channel: string;
  readonly public_key: string;
  readonly external_campaign_id: string | null;
  readonly utm_source: string | null;
  readonly utm_medium: string | null;
  readonly utm_campaign: string | null;
  readonly landing_page: string | null;
  readonly status: string;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
}

interface LeadRow extends Record<string, unknown> {
  readonly id: string;
  readonly tenant_id: string;
  readonly ad_account_id: string | null;
  readonly source: string;
  readonly external_lead_id: string;
  readonly form_id: string | null;
  readonly campaign_id: string | null;
  readonly campaign_key: string | null;
  readonly ad_id: string | null;
  readonly full_name: string | null;
  readonly email: string | null;
  readonly phone: string | null;
  readonly postcode: string | null;
  readonly property_type: string | null;
  readonly loft_type: string | null;
  readonly timeline: string | null;
  readonly budget_cents: number | null;
  readonly bedrooms: number | null;
  readonly suitability: string;
  readonly consent_given: boolean;
  readonly consent_at: Date | string | null;
  readonly consent_version: string | null;
  readonly consent_source: string | null;
  readonly consent_text_hash: string | null;
  readonly marketing_opt_in: boolean;
  readonly utm_source: string | null;
  readonly utm_medium: string | null;
  readonly utm_campaign: string | null;
  readonly utm_term: string | null;
  readonly utm_content: string | null;
  readonly landing_page: string | null;
  readonly referrer: string | null;
  readonly ip_hash: string | null;
  readonly retention_expires_at: Date | string | null;
  readonly redacted_at: Date | string | null;
  readonly message: string | null;
  readonly status: string;
  readonly warmth: string;
  readonly raw_payload: unknown;
  readonly captured_at: Date | string;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
}

function discoveryDataCorruption(field: string): AppError {
  return new AppError(`Stored discovery record has an invalid ${field}`, {
    statusCode: 500,
    code: 'DISCOVERY_DATA_CORRUPT',
    details: { field },
  });
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { readonly code?: unknown }).code === '23505'
  );
}

function constraintName(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('constraint' in error)) {
    return undefined;
  }
  const constraint = (error as { readonly constraint?: unknown }).constraint;
  return typeof constraint === 'string' ? constraint : undefined;
}

function toDate(value: Date | string, field: string): Date {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw discoveryDataCorruption(field);
  }
  return date;
}

function toNullableDate(value: Date | string | null, field: string): Date | null {
  return value === null ? null : toDate(value, field);
}

function toProvider(value: string): 'facebook' {
  if (!isAdAccountProvider(value)) {
    throw discoveryDataCorruption('provider');
  }
  return value;
}

function toAdAccountStatus(value: string): AdAccountStatus {
  if (!isAdAccountStatus(value)) {
    throw discoveryDataCorruption('status');
  }
  return value;
}

function toCampaignStatus(value: string): CampaignStatus {
  if (!isCampaignStatus(value)) {
    throw discoveryDataCorruption('status');
  }
  return value;
}

function toMarketingChannel(value: string): MarketingChannel {
  if (!isMarketingChannel(value)) {
    throw discoveryDataCorruption('channel');
  }
  return value;
}

function toMarketingCampaignStatus(value: string): MarketingCampaignStatus {
  if (!isMarketingCampaignStatus(value)) {
    throw discoveryDataCorruption('status');
  }
  return value;
}

function toLeadSource(value: string): LeadSource {
  if (!isLeadSource(value)) {
    throw discoveryDataCorruption('source');
  }
  return value;
}

function toLeadStatus(value: string): LeadStatus {
  if (!isLeadStatus(value)) {
    throw discoveryDataCorruption('status');
  }
  return value;
}

function toLeadWarmth(value: string): LeadWarmth {
  if (!isLeadWarmth(value)) {
    throw discoveryDataCorruption('warmth');
  }
  return value;
}

function toLoftType(value: string | null): LoftType | null {
  if (value === null) {
    return null;
  }
  if (!isLoftType(value)) {
    throw discoveryDataCorruption('loft_type');
  }
  return value;
}

function toLeadTimeline(value: string | null): LeadTimeline | null {
  if (value === null) {
    return null;
  }
  if (!isLeadTimeline(value)) {
    throw discoveryDataCorruption('timeline');
  }
  return value;
}

function toSuitability(value: string): SuitabilityStatus {
  if (!isSuitabilityStatus(value)) {
    throw discoveryDataCorruption('suitability');
  }
  return value;
}

function toJsonObject(value: unknown): Readonly<Record<string, unknown>> {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  throw discoveryDataCorruption('raw_payload');
}

function requireRow<Row>(rows: readonly Row[], field: string): Row {
  const row = rows[0];
  if (row === undefined) {
    throw discoveryDataCorruption(field);
  }
  return row;
}

function mapAdAccount(row: AdAccountRow): AdAccountConnection {
  return AdAccountConnection.reconstitute({
    id: row.id,
    tenantId: row.tenant_id,
    provider: toProvider(row.provider),
    externalAccountId: row.external_account_id,
    accountName: row.account_name,
    pageId: row.page_id,
    currency: row.currency,
    timezone: row.timezone,
    credential: row.access_token_ciphertext,
    tokenExpiresAt: toNullableDate(row.token_expires_at, 'token_expires_at'),
    status: toAdAccountStatus(row.status),
    lastSyncedAt: toNullableDate(row.last_synced_at, 'last_synced_at'),
    createdAt: toDate(row.created_at, 'created_at'),
    updatedAt: toDate(row.updated_at, 'updated_at'),
  });
}

function mapCampaign(row: CampaignRow): CampaignMetrics {
  return CampaignMetrics.reconstitute({
    id: row.id,
    tenantId: row.tenant_id,
    adAccountId: row.ad_account_id,
    externalCampaignId: row.external_campaign_id,
    name: row.name,
    status: toCampaignStatus(row.status),
    objective: row.objective,
    dailyBudgetCents: row.daily_budget,
    lifetimeBudgetCents: row.lifetime_budget,
    spendCents: row.spend_cents,
    impressions: row.impressions,
    clicks: row.clicks,
    leads: row.leads,
    syncedAt: toDate(row.synced_at, 'synced_at'),
    createdAt: toDate(row.created_at, 'created_at'),
    updatedAt: toDate(row.updated_at, 'updated_at'),
  });
}

function mapMarketingCampaign(row: MarketingCampaignRow): MarketingCampaign {
  return MarketingCampaign.reconstitute({
    id: row.id,
    tenantId: row.tenant_id,
    name: row.name,
    channel: toMarketingChannel(row.channel),
    publicKey: row.public_key,
    externalCampaignId: row.external_campaign_id,
    utmSource: row.utm_source,
    utmMedium: row.utm_medium,
    utmCampaign: row.utm_campaign,
    landingPage: row.landing_page,
    status: toMarketingCampaignStatus(row.status),
    createdAt: toDate(row.created_at, 'created_at'),
    updatedAt: toDate(row.updated_at, 'updated_at'),
  });
}

function mapLead(row: LeadRow): Lead {
  return Lead.reconstitute({
    id: row.id,
    tenantId: row.tenant_id,
    adAccountId: row.ad_account_id,
    source: toLeadSource(row.source),
    externalLeadId: row.external_lead_id,
    formId: row.form_id,
    campaignId: row.campaign_id,
    adId: row.ad_id,
    fullName: row.full_name,
    email: row.email,
    phone: row.phone,
    postcode: row.postcode,
    propertyType: row.property_type,
    message: row.message,
    status: toLeadStatus(row.status),
    warmth: toLeadWarmth(row.warmth),
    rawPayload: toJsonObject(row.raw_payload),
    intake: {
      loftType: toLoftType(row.loft_type),
      timeline: toLeadTimeline(row.timeline),
      budgetCents: row.budget_cents,
      bedrooms: row.bedrooms,
      suitability: toSuitability(row.suitability),
      consent: {
        given: row.consent_given,
        at: toNullableDate(row.consent_at, 'consent_at'),
        version: row.consent_version,
        source: row.consent_source,
        textHash: row.consent_text_hash,
        marketingOptIn: row.marketing_opt_in,
      },
      attribution: {
        campaignKey: row.campaign_key,
        utmSource: row.utm_source,
        utmMedium: row.utm_medium,
        utmCampaign: row.utm_campaign,
        utmTerm: row.utm_term,
        utmContent: row.utm_content,
        landingPage: row.landing_page,
        referrer: row.referrer,
      },
      retentionExpiresAt: toNullableDate(row.retention_expires_at, 'retention_expires_at'),
      ipHash: row.ip_hash,
    },
    redactedAt: toNullableDate(row.redacted_at, 'redacted_at'),
    capturedAt: toDate(row.captured_at, 'captured_at'),
    createdAt: toDate(row.created_at, 'created_at'),
    updatedAt: toDate(row.updated_at, 'updated_at'),
  });
}

/**
 * Discovery-owned PostgreSQL adapter.
 *
 * Every statement is parameterized and touches only `discovery.*`, plus the
 * platform-owned `shared.outbox_events` table for durable lead handoff. Tenant
 * scoping is mandatory on every tenant-scoped access path; the one deliberate
 * exception is the Page-id lookup used to route an inbound webhook.
 */
export class PostgresDiscoveryRepository implements DiscoveryRepository {
  constructor(private readonly database: Database) {}

  async saveAdAccount(connection: AdAccountConnection): Promise<AdAccountConnection> {
    try {
      const result = await this.database.query<AdAccountRow>(
        `INSERT INTO discovery.ad_accounts (
           id, tenant_id, provider, external_account_id, account_name, page_id,
           currency, timezone, access_token_ciphertext, token_expires_at, status, last_synced_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
         ON CONFLICT (tenant_id, provider, external_account_id) DO UPDATE
           SET account_name = EXCLUDED.account_name,
               page_id = EXCLUDED.page_id,
               currency = EXCLUDED.currency,
               timezone = EXCLUDED.timezone,
               access_token_ciphertext = EXCLUDED.access_token_ciphertext,
               token_expires_at = EXCLUDED.token_expires_at,
               status = EXCLUDED.status,
               last_synced_at = EXCLUDED.last_synced_at
         RETURNING ${AD_ACCOUNT_COLUMNS}`,
        [
          connection.id,
          connection.tenantId,
          connection.provider,
          connection.externalAccountId,
          connection.accountName,
          connection.pageId,
          connection.currency,
          connection.timezone,
          connection.credential,
          connection.tokenExpiresAt,
          connection.status,
          connection.lastSyncedAt,
        ],
      );

      return mapAdAccount(requireRow(result.rows, 'ad_account'));
    } catch (error) {
      if (isUniqueViolation(error)) {
        if (constraintName(error) === 'ad_accounts_provider_page_uq') {
          throw AppError.conflict(
            'This Facebook page is already connected to another tenant',
            'FACEBOOK_PAGE_CONFLICT',
          );
        }
        throw AppError.conflict('This ad account is already connected', 'AD_ACCOUNT_CONFLICT');
      }
      throw error;
    }
  }

  async findAdAccountByTenantId(tenantId: string): Promise<AdAccountConnection | undefined> {
    const result = await this.database.query<AdAccountRow>(
      `SELECT ${AD_ACCOUNT_COLUMNS}
       FROM discovery.ad_accounts
       WHERE tenant_id = $1
       ORDER BY created_at DESC
       LIMIT 1`,
      [tenantId],
    );

    const row = result.rows[0];
    return row === undefined ? undefined : mapAdAccount(row);
  }

  async findAdAccountById(tenantId: string, id: string): Promise<AdAccountConnection | undefined> {
    const result = await this.database.query<AdAccountRow>(
      `SELECT ${AD_ACCOUNT_COLUMNS}
       FROM discovery.ad_accounts
       WHERE tenant_id = $1 AND id = $2
       LIMIT 1`,
      [tenantId, id],
    );

    const row = result.rows[0];
    return row === undefined ? undefined : mapAdAccount(row);
  }

  async findAdAccountByExternalId(
    tenantId: string,
    externalAccountId: string,
  ): Promise<AdAccountConnection | undefined> {
    const result = await this.database.query<AdAccountRow>(
      `SELECT ${AD_ACCOUNT_COLUMNS}
       FROM discovery.ad_accounts
       WHERE tenant_id = $1 AND provider = 'facebook' AND external_account_id = $2
       LIMIT 1`,
      [tenantId, externalAccountId],
    );

    const row = result.rows[0];
    return row === undefined ? undefined : mapAdAccount(row);
  }

  async findAdAccountByPageId(pageId: string): Promise<AdAccountConnection | undefined> {
    const result = await this.database.query<AdAccountRow>(
      `SELECT ${AD_ACCOUNT_COLUMNS}
       FROM discovery.ad_accounts
       WHERE provider = 'facebook' AND page_id = $1
       LIMIT 1`,
      [pageId],
    );

    const row = result.rows[0];
    return row === undefined ? undefined : mapAdAccount(row);
  }

  async listAdAccounts(tenantId: string): Promise<readonly AdAccountConnection[]> {
    const result = await this.database.query<AdAccountRow>(
      `SELECT ${AD_ACCOUNT_COLUMNS}
       FROM discovery.ad_accounts
       WHERE tenant_id = $1
       ORDER BY created_at DESC`,
      [tenantId],
    );

    return result.rows.map(mapAdAccount);
  }

  async saveCampaignMetrics(
    metrics: readonly CampaignMetrics[],
  ): Promise<readonly CampaignMetrics[]> {
    if (metrics.length === 0) {
      return [];
    }

    return this.database.transaction(async (transaction) => {
      const saved: CampaignMetrics[] = [];

      for (const metric of metrics) {
        const result = await transaction.query<CampaignRow>(
          `INSERT INTO discovery.campaign_metrics (
             id, tenant_id, ad_account_id, external_campaign_id, name, status, objective,
             daily_budget, lifetime_budget, spend_cents, impressions, clicks, leads, synced_at
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
           ON CONFLICT (tenant_id, external_campaign_id) DO UPDATE
             SET ad_account_id = EXCLUDED.ad_account_id,
                 name = EXCLUDED.name,
                 status = EXCLUDED.status,
                 objective = EXCLUDED.objective,
                 daily_budget = EXCLUDED.daily_budget,
                 lifetime_budget = EXCLUDED.lifetime_budget,
                 spend_cents = EXCLUDED.spend_cents,
                 impressions = EXCLUDED.impressions,
                 clicks = EXCLUDED.clicks,
                 leads = EXCLUDED.leads,
                 synced_at = EXCLUDED.synced_at
           RETURNING ${CAMPAIGN_COLUMNS}`,
          [
            metric.id,
            metric.tenantId,
            metric.adAccountId,
            metric.externalCampaignId,
            metric.name,
            metric.status,
            metric.objective,
            metric.dailyBudgetCents,
            metric.lifetimeBudgetCents,
            metric.spendCents,
            metric.impressions,
            metric.clicks,
            metric.leads,
            metric.syncedAt,
          ],
        );

        saved.push(mapCampaign(requireRow(result.rows, 'campaign')));
      }

      return saved;
    });
  }

  async findCampaignByExternalId(
    tenantId: string,
    externalCampaignId: string,
  ): Promise<CampaignMetrics | undefined> {
    const result = await this.database.query<CampaignRow>(
      `SELECT ${CAMPAIGN_COLUMNS}
       FROM discovery.campaign_metrics
       WHERE tenant_id = $1 AND external_campaign_id = $2
       LIMIT 1`,
      [tenantId, externalCampaignId],
    );

    const row = result.rows[0];
    return row === undefined ? undefined : mapCampaign(row);
  }

  async listCampaignMetrics(tenantId: string, limit: number): Promise<readonly CampaignMetrics[]> {
    const result = await this.database.query<CampaignRow>(
      `SELECT ${CAMPAIGN_COLUMNS}
       FROM discovery.campaign_metrics
       WHERE tenant_id = $1
       ORDER BY spend_cents DESC, name ASC
       LIMIT $2`,
      [tenantId, limit],
    );

    return result.rows.map(mapCampaign);
  }

  async saveMarketingCampaign(campaign: MarketingCampaign): Promise<MarketingCampaign> {
    try {
      const result = await this.database.query<MarketingCampaignRow>(
        `INSERT INTO discovery.campaigns (
           id, tenant_id, name, channel, public_key, external_campaign_id,
           utm_source, utm_medium, utm_campaign, landing_page, status
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         ON CONFLICT (tenant_id, public_key) DO UPDATE
           SET name = EXCLUDED.name,
               channel = EXCLUDED.channel,
               external_campaign_id = EXCLUDED.external_campaign_id,
               utm_source = EXCLUDED.utm_source,
               utm_medium = EXCLUDED.utm_medium,
               utm_campaign = EXCLUDED.utm_campaign,
               landing_page = EXCLUDED.landing_page,
               status = EXCLUDED.status
         RETURNING ${MARKETING_CAMPAIGN_COLUMNS}`,
        [
          campaign.id,
          campaign.tenantId,
          campaign.name,
          campaign.channel,
          campaign.publicKey,
          campaign.externalCampaignId,
          campaign.utmSource,
          campaign.utmMedium,
          campaign.utmCampaign,
          campaign.landingPage,
          campaign.status,
        ],
      );

      return mapMarketingCampaign(requireRow(result.rows, 'campaign'));
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw AppError.conflict(
          'A campaign with this public key already exists',
          'CAMPAIGN_PUBLIC_KEY_TAKEN',
        );
      }
      throw error;
    }
  }

  async findMarketingCampaignByPublicKey(
    tenantId: string,
    publicKey: string,
  ): Promise<MarketingCampaign | undefined> {
    const result = await this.database.query<MarketingCampaignRow>(
      `SELECT ${MARKETING_CAMPAIGN_COLUMNS}
       FROM discovery.campaigns
       WHERE tenant_id = $1 AND public_key = $2
       LIMIT 1`,
      [tenantId, publicKey],
    );

    const row = result.rows[0];
    return row === undefined ? undefined : mapMarketingCampaign(row);
  }

  async listMarketingCampaigns(
    tenantId: string,
    limit: number,
  ): Promise<readonly MarketingCampaign[]> {
    const result = await this.database.query<MarketingCampaignRow>(
      `SELECT ${MARKETING_CAMPAIGN_COLUMNS}
       FROM discovery.campaigns
       WHERE tenant_id = $1
       ORDER BY created_at DESC, id ASC
       LIMIT $2`,
      [tenantId, limit],
    );

    return result.rows.map(mapMarketingCampaign);
  }

  async findLeadByExternalId(
    tenantId: string,
    source: LeadSource,
    externalLeadId: string,
  ): Promise<Lead | undefined> {
    const result = await this.database.query<LeadRow>(
      `SELECT ${LEAD_COLUMNS}
       FROM discovery.leads
       WHERE tenant_id = $1 AND source = $2 AND external_lead_id = $3
       LIMIT 1`,
      [tenantId, source, externalLeadId],
    );

    const row = result.rows[0];
    return row === undefined ? undefined : mapLead(row);
  }

  async findLeadById(tenantId: string, leadId: string): Promise<Lead | undefined> {
    const result = await this.database.query<LeadRow>(
      `SELECT ${LEAD_COLUMNS}
       FROM discovery.leads
       WHERE tenant_id = $1 AND id = $2
       LIMIT 1`,
      [tenantId, leadId],
    );

    const row = result.rows[0];
    return row === undefined ? undefined : mapLead(row);
  }

  async findRecentLeadByContact(
    tenantId: string,
    contactFingerprint: string,
    since: Date,
  ): Promise<Lead | undefined> {
    const result = await this.database.query<LeadRow>(
      `SELECT ${LEAD_COLUMNS}
       FROM discovery.leads
       WHERE tenant_id = $1
         AND contact_fingerprint = $2
         AND captured_at >= $3
         AND redacted_at IS NULL
         AND status <> 'archived'
       ORDER BY captured_at DESC
       LIMIT 1`,
      [tenantId, contactFingerprint, since],
    );

    const row = result.rows[0];
    return row === undefined ? undefined : mapLead(row);
  }

  async saveLeadWithOutbox(record: LeadIngestionRecord): Promise<LeadIngestionOutcome> {
    const lead = record.lead;
    const intake = lead.intake;
    const serializedPayload = JSON.stringify(lead.rawPayload) ?? '{}';

    return this.database.transaction<LeadIngestionOutcome>(async (transaction) => {
      const result = await transaction.query<LeadRow>(
        `INSERT INTO discovery.leads (
           id, tenant_id, ad_account_id, source, external_lead_id, form_id, campaign_id,
           campaign_key, ad_id, full_name, email, phone, postcode, property_type, loft_type,
           timeline, budget_cents, bedrooms, suitability, consent_given, consent_at,
           consent_version, consent_source, marketing_opt_in, utm_source, utm_medium,
           utm_campaign, utm_term, utm_content, landing_page, referrer, ip_hash,
           retention_expires_at, redacted_at, message, status, warmth, raw_payload, captured_at,
           consent_text_hash, contact_fingerprint, outreach_approved_at
         )
         VALUES (
           $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17,
           $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28, $29, $30, $31, $32, $33,
           $34, $35, $36, $37, $38::jsonb, $39, $40, $41,
           CASE WHEN $42 THEN now() ELSE NULL END
         )
         ON CONFLICT (tenant_id, source, external_lead_id) DO NOTHING
         RETURNING ${LEAD_COLUMNS}`,
        [
          lead.id,
          lead.tenantId,
          lead.adAccountId,
          lead.source,
          lead.externalLeadId,
          lead.formId,
          lead.campaignId,
          intake.attribution.campaignKey,
          lead.adId,
          lead.fullName,
          lead.email,
          lead.phone,
          lead.postcode,
          lead.propertyType,
          intake.loftType,
          intake.timeline,
          intake.budgetCents,
          intake.bedrooms,
          intake.suitability,
          intake.consent.given,
          intake.consent.at,
          intake.consent.version,
          intake.consent.source,
          intake.consent.marketingOptIn,
          intake.attribution.utmSource,
          intake.attribution.utmMedium,
          intake.attribution.utmCampaign,
          intake.attribution.utmTerm,
          intake.attribution.utmContent,
          intake.attribution.landingPage,
          intake.attribution.referrer,
          intake.ipHash,
          intake.retentionExpiresAt,
          lead.redactedAt,
          lead.message,
          lead.status,
          lead.warmth,
          serializedPayload,
          lead.capturedAt,
          intake.consent.textHash,
          record.contactFingerprint,
          record.outreachApproved,
        ],
      );

      const row = result.rows[0];
      if (row === undefined) {
        // A concurrent delivery already inserted this leadgen id. No outbox row
        // is written, so the AI engine grades the lead exactly once.
        return { status: 'duplicate' };
      }

      await transaction.query(
        `INSERT INTO shared.outbox_events (tenant_id, event_type, payload, occurred_at)
         VALUES ($1, $2, $3::jsonb, $4)`,
        [
          lead.tenantId,
          record.outbox.eventType,
          JSON.stringify(record.outbox.payload) ?? '{}',
          record.outbox.occurredAt,
        ],
      );

      return { status: 'ingested', lead: mapLead(row) };
    });
  }

  async updateLead(lead: Lead): Promise<Lead> {
    const intake = lead.intake;
    return this.database.transaction<Lead>(async (transaction) => {
      const result = await transaction.query<LeadRow>(
        `UPDATE discovery.leads
       SET full_name = $3,
           email = $4,
           phone = $5,
           postcode = $6,
           message = $7,
           raw_payload = $8::jsonb,
           status = $9,
           warmth = $10,
           loft_type = $11,
           timeline = $12,
           budget_cents = $13,
           bedrooms = $14,
           suitability = $15,
           consent_given = $16,
           consent_at = $17,
           consent_version = $18,
           consent_source = $19,
           marketing_opt_in = $20,
           utm_source = $21,
           utm_medium = $22,
           utm_campaign = $23,
           utm_term = $24,
           utm_content = $25,
           landing_page = $26,
           referrer = $27,
           ip_hash = $28,
           retention_expires_at = $29,
           redacted_at = $30,
           -- Redaction drops the duplicate-detection fingerprint too, otherwise
           -- an erased lead could still be linked to later submissions.
           contact_fingerprint = CASE
             WHEN $30::timestamptz IS NULL THEN contact_fingerprint
             ELSE NULL
           END
       WHERE tenant_id = $1 AND id = $2
       RETURNING ${LEAD_COLUMNS}`,
        [
          lead.tenantId,
          lead.id,
          lead.fullName,
          lead.email,
          lead.phone,
          lead.postcode,
          lead.message,
          JSON.stringify(lead.rawPayload) ?? '{}',
          lead.status,
          lead.warmth,
          intake.loftType,
          intake.timeline,
          intake.budgetCents,
          intake.bedrooms,
          intake.suitability,
          intake.consent.given,
          intake.consent.at,
          intake.consent.version,
          intake.consent.source,
          intake.consent.marketingOptIn,
          intake.attribution.utmSource,
          intake.attribution.utmMedium,
          intake.attribution.utmCampaign,
          intake.attribution.utmTerm,
          intake.attribution.utmContent,
          intake.attribution.landingPage,
          intake.attribution.referrer,
          intake.ipHash,
          intake.retentionExpiresAt,
          lead.redactedAt,
        ],
      );

      const row = result.rows[0];
      if (row === undefined) {
        throw AppError.notFound('Lead not found');
      }

      if (lead.redactedAt !== null) {
        // The queued outbox payload holds its own copy of the enquiry, so an
        // erasure that only touched discovery.leads would leave the personal
        // data queued for delivery.
        await transaction.query(
          `UPDATE shared.outbox_events
           SET payload = payload - 'fullName' - 'email' - 'phone' - 'postcode' - 'message'
           WHERE tenant_id = $1 AND payload->>'leadId' = $2`,
          [lead.tenantId, lead.id],
        );
      }

      return mapLead(row);
    });
  }

  async approveLeadOutreach(
    tenantId: string,
    leadId: string,
    actorUserId: string,
    now: Date,
  ): Promise<boolean> {
    const result = await this.database.query<{ id: string }>(
      `UPDATE discovery.leads
       SET outreach_approved_at = COALESCE(outreach_approved_at, $3),
           outreach_approved_by = COALESCE(outreach_approved_by, $4)
       WHERE tenant_id = $1
         AND id = $2
         AND redacted_at IS NULL
       RETURNING id`,
      [tenantId, leadId, now, actorUserId],
    );

    return (result.rowCount ?? 0) > 0;
  }

  async redactExpiredLeads(tenantId: string, now: Date): Promise<number> {
    return this.database.transaction<number>(async (transaction) => {
      const redacted = await transaction.query<{ id: string }>(
        `UPDATE discovery.leads
         SET full_name = NULL,
             email = NULL,
             phone = NULL,
             postcode = NULL,
             message = NULL,
             raw_payload = '{}'::jsonb,
             ip_hash = NULL,
             referrer = NULL,
             landing_page = NULL,
             utm_source = NULL,
             utm_medium = NULL,
             utm_campaign = NULL,
             utm_term = NULL,
             utm_content = NULL,
             contact_fingerprint = NULL,
             status = 'archived',
             redacted_at = $2,
             retention_expires_at = NULL
         WHERE tenant_id = $1
           AND redacted_at IS NULL
           AND retention_expires_at IS NOT NULL
           AND retention_expires_at <= $2
         RETURNING id`,
        [tenantId, now],
      );

      const ids = redacted.rows.map((row) => row.id);
      if (ids.length > 0) {
        // The outbox payload carries a full copy of the enquiry, so redacting
        // only discovery.leads would leave the personal data behind.
        await transaction.query(
          `UPDATE shared.outbox_events
           SET payload = payload - 'fullName' - 'email' - 'phone' - 'postcode' - 'message'
           WHERE tenant_id = $1
             AND payload->>'leadId' = ANY($2::text[])`,
          [tenantId, ids],
        );
      }

      return ids.length;
    });
  }

  async listTenantIdsWithExpiredLeads(now: Date, limit: number): Promise<readonly string[]> {
    const result = await this.database.query<{ tenant_id: string }>(
      `SELECT DISTINCT tenant_id
       FROM discovery.leads
       WHERE redacted_at IS NULL
         AND retention_expires_at IS NOT NULL
         AND retention_expires_at <= $1
       LIMIT $2`,
      [now, limit],
    );

    return result.rows.map((row) => row.tenant_id);
  }

  async listLeads(tenantId: string, limit: number): Promise<readonly Lead[]> {
    const result = await this.database.query<LeadRow>(
      `SELECT ${LEAD_COLUMNS}
       FROM discovery.leads
       WHERE tenant_id = $1
       ORDER BY captured_at DESC, created_at DESC
       LIMIT $2`,
      [tenantId, limit],
    );

    return result.rows.map(mapLead);
  }
}
