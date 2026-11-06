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
  isLeadSource,
  isLeadStatus,
  isLeadWarmth,
  Lead,
  type LeadSource,
  type LeadStatus,
  type LeadWarmth,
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

const LEAD_COLUMNS = `id, tenant_id, ad_account_id, source, external_lead_id, form_id,
  campaign_id, ad_id, full_name, email, phone, postcode, property_type, message, status,
  warmth, raw_payload, captured_at, created_at, updated_at`;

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

interface LeadRow extends Record<string, unknown> {
  readonly id: string;
  readonly tenant_id: string;
  readonly ad_account_id: string | null;
  readonly source: string;
  readonly external_lead_id: string;
  readonly form_id: string | null;
  readonly campaign_id: string | null;
  readonly ad_id: string | null;
  readonly full_name: string | null;
  readonly email: string | null;
  readonly phone: string | null;
  readonly postcode: string | null;
  readonly property_type: string | null;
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

  async saveLeadWithOutbox(record: LeadIngestionRecord): Promise<LeadIngestionOutcome> {
    const lead = record.lead;
    const serializedPayload = JSON.stringify(lead.rawPayload) ?? '{}';

    return this.database.transaction<LeadIngestionOutcome>(async (transaction) => {
      const result = await transaction.query<LeadRow>(
        `INSERT INTO discovery.leads (
           id, tenant_id, ad_account_id, source, external_lead_id, form_id, campaign_id,
           ad_id, full_name, email, phone, postcode, property_type, message, status,
           warmth, raw_payload, captured_at
         )
         VALUES (
           $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16,
           $17::jsonb, $18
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
          lead.adId,
          lead.fullName,
          lead.email,
          lead.phone,
          lead.postcode,
          lead.propertyType,
          lead.message,
          lead.status,
          lead.warmth,
          serializedPayload,
          lead.capturedAt,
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
