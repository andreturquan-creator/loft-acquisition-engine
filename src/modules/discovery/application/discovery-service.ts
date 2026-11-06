import { randomUUID } from 'node:crypto';
import {
  AppError,
  isAppError,
  type DomainEvent,
  type EventBus,
  type Logger,
} from '../../../shared/index.js';
import type { TenantVerification, TenantVerificationService } from '../../tenant/index.js';
import {
  AdAccountConnection,
  type AdAccountProvider,
  type AdAccountStatus,
} from '../domain/ad-account-connection.js';
import { CampaignMetrics, type CampaignStatus } from '../domain/campaign-metrics.js';
import { isUuid } from '../domain/identifiers.js';
import { Lead, type LeadSource, type LeadStatus, type LeadWarmth } from '../domain/lead.js';
import type { DiscoveryRepository, LeadIngestionRecord } from './ports/discovery-repository.js';
import type {
  FacebookLeadNotification,
  FacebookLeadSubmission,
  FacebookMarketingGateway,
  FacebookWebhookChallengeInput,
} from './ports/facebook-gateway.js';
import type { TokenCipher } from './ports/token-cipher.js';

export interface AdAccountSummary {
  readonly id: string;
  readonly tenantId: string;
  readonly provider: AdAccountProvider;
  readonly externalAccountId: string;
  readonly accountName: string;
  readonly pageId: string | null;
  readonly currency: string;
  readonly timezone: string;
  readonly status: AdAccountStatus;
  readonly tokenExpiresAt: Date | null;
  readonly lastSyncedAt: Date | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface CampaignSummary {
  readonly id: string;
  readonly externalCampaignId: string;
  readonly name: string;
  readonly status: CampaignStatus;
  readonly objective: string | null;
  readonly dailyBudgetCents: number | null;
  readonly lifetimeBudgetCents: number | null;
  readonly spendCents: number;
  readonly impressions: number;
  readonly clicks: number;
  readonly leads: number;
  readonly syncedAt: Date;
}

export interface LeadSummary {
  readonly id: string;
  readonly tenantId: string;
  readonly adAccountId: string | null;
  readonly source: LeadSource;
  readonly externalLeadId: string;
  readonly formId: string | null;
  readonly campaignId: string | null;
  readonly adId: string | null;
  readonly fullName: string | null;
  readonly email: string | null;
  readonly phone: string | null;
  readonly postcode: string | null;
  readonly propertyType: string | null;
  readonly message: string | null;
  readonly status: LeadStatus;
  readonly warmth: LeadWarmth;
  readonly capturedAt: Date;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface ConnectAdAccountRequest {
  readonly code: string;
  readonly redirectUri: string;
  readonly externalAccountId?: string;
  readonly pageId?: string;
}

export interface CampaignSyncResult {
  readonly adAccountId: string;
  readonly syncedCampaigns: number;
  readonly syncedAt: Date;
}

export type LeadIngestionStatus = 'processed' | 'duplicate' | 'ignored' | 'partial';

export interface LeadIngestionResult {
  readonly status: LeadIngestionStatus;
  readonly received: number;
  readonly ingested: number;
  readonly duplicates: number;
  readonly ignored: number;
  readonly failed: number;
}

/**
 * Payload of `discovery.lead.captured`. It is written to the shared outbox and
 * is the contract the ai-engine grades against, so it carries the contact
 * details an outreach workflow needs without leaking the raw provider payload.
 */
export interface LeadCapturedEventPayload {
  readonly [key: string]: unknown;
  readonly leadId: string;
  readonly tenantId: string;
  readonly source: LeadSource;
  readonly externalLeadId: string;
  readonly adAccountId: string | null;
  readonly formId: string | null;
  readonly campaignId: string | null;
  readonly adId: string | null;
  readonly fullName: string | null;
  readonly email: string | null;
  readonly phone: string | null;
  readonly postcode: string | null;
  readonly propertyType: string | null;
  readonly message: string | null;
  /**
   * Capture-time scoring evidence. It is carried in the event (the durable
   * outbox row) rather than stored on the lead so the ai-engine can grade the
   * first touch immediately without a second caller round-trip.
   */
  readonly timeline: string | null;
  readonly budgetCents: number | null;
  readonly status: LeadStatus;
  readonly warmth: LeadWarmth;
  readonly capturedAt: string;
}

export const DISCOVERY_EVENT_TYPES = {
  adAccountConnected: 'discovery.ad_account.connected',
  adAccountDisconnected: 'discovery.ad_account.disconnected',
  campaignsSynced: 'discovery.campaigns.synced',
  campaignBudgetUpdated: 'discovery.campaign.budget_updated',
  leadCaptured: 'discovery.lead.captured',
} as const;

export type DiscoveryEventType = (typeof DISCOVERY_EVENT_TYPES)[keyof typeof DISCOVERY_EVENT_TYPES];

export interface DiscoveryService {
  connectAdAccount(tenantId: string, input: ConnectAdAccountRequest): Promise<AdAccountSummary>;
  disconnectAdAccount(tenantId: string, externalAccountId: string): Promise<AdAccountSummary>;
  listAdAccounts(tenantId: string): Promise<readonly AdAccountSummary[]>;
  syncCampaigns(tenantId: string, externalAccountId?: string): Promise<CampaignSyncResult>;
  listCampaigns(tenantId: string, limit?: number): Promise<readonly CampaignSummary[]>;
  updateCampaignBudget(
    tenantId: string,
    externalCampaignId: string,
    dailyBudgetCents: number,
  ): Promise<CampaignSummary>;
  ingestLeadWebhook(payload: Buffer, signature: string | undefined): Promise<LeadIngestionResult>;
  listLeads(tenantId: string, limit?: number): Promise<readonly LeadSummary[]>;
  verifyWebhookChallenge(input: FacebookWebhookChallengeInput): string;
}

const MAX_LIST_LIMIT = 100;
const DEFAULT_LIST_LIMIT = 25;
const EXTERNAL_ACCOUNT_PATTERN = /^act_[0-9]{5,32}$/;

function toAdAccountSummary(connection: AdAccountConnection): AdAccountSummary {
  return {
    id: connection.id,
    tenantId: connection.tenantId,
    provider: connection.provider,
    externalAccountId: connection.externalAccountId,
    accountName: connection.accountName,
    pageId: connection.pageId,
    currency: connection.currency,
    timezone: connection.timezone,
    status: connection.status,
    tokenExpiresAt: connection.tokenExpiresAt,
    lastSyncedAt: connection.lastSyncedAt,
    createdAt: connection.createdAt,
    updatedAt: connection.updatedAt,
  };
}

function toCampaignSummary(campaign: CampaignMetrics): CampaignSummary {
  return {
    id: campaign.id,
    externalCampaignId: campaign.externalCampaignId,
    name: campaign.name,
    status: campaign.status,
    objective: campaign.objective,
    dailyBudgetCents: campaign.dailyBudgetCents,
    lifetimeBudgetCents: campaign.lifetimeBudgetCents,
    spendCents: campaign.spendCents,
    impressions: campaign.impressions,
    clicks: campaign.clicks,
    leads: campaign.leads,
    syncedAt: campaign.syncedAt,
  };
}

function toLeadSummary(lead: Lead): LeadSummary {
  return {
    id: lead.id,
    tenantId: lead.tenantId,
    adAccountId: lead.adAccountId,
    source: lead.source,
    externalLeadId: lead.externalLeadId,
    formId: lead.formId,
    campaignId: lead.campaignId,
    adId: lead.adId,
    fullName: lead.fullName,
    email: lead.email,
    phone: lead.phone,
    postcode: lead.postcode,
    propertyType: lead.propertyType,
    message: lead.message,
    status: lead.status,
    warmth: lead.warmth,
    capturedAt: lead.capturedAt,
    createdAt: lead.createdAt,
    updatedAt: lead.updatedAt,
  };
}

function leadCapturedPayload(
  lead: Lead,
  submission: FacebookLeadSubmission,
): LeadCapturedEventPayload {
  return {
    leadId: lead.id,
    tenantId: lead.tenantId,
    source: lead.source,
    externalLeadId: lead.externalLeadId,
    adAccountId: lead.adAccountId,
    formId: lead.formId,
    campaignId: lead.campaignId,
    adId: lead.adId,
    fullName: lead.fullName,
    email: lead.email,
    phone: lead.phone,
    postcode: lead.postcode,
    propertyType: lead.propertyType,
    message: lead.message,
    timeline: submission.timeline ?? null,
    budgetCents: submission.budgetCents ?? null,
    status: lead.status,
    warmth: lead.warmth,
    capturedAt: lead.capturedAt.toISOString(),
  };
}

function normalizeLimit(limit: number | undefined): number {
  if (limit === undefined) {
    return DEFAULT_LIST_LIMIT;
  }
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIST_LIMIT) {
    throw new AppError(`Limit must be between 1 and ${MAX_LIST_LIMIT}`, {
      statusCode: 400,
      code: 'INVALID_LIST_LIMIT',
      details: { field: 'limit' },
    });
  }
  return limit;
}

function requireText(value: string, field: string, maxLength: number): string {
  const normalized = value.trim();
  if (normalized.length === 0 || normalized.length > maxLength) {
    throw new AppError(`${field} must be between 1 and ${maxLength} characters`, {
      statusCode: 400,
      code: 'INVALID_DISCOVERY_INPUT',
      details: { field },
    });
  }
  return normalized;
}

function requireHttpUrl(value: string): string {
  const normalized = value.trim();
  try {
    const url = new URL(normalized);
    if ((url.protocol === 'https:' || url.protocol === 'http:') && normalized.length <= 2_048) {
      return normalized;
    }
  } catch {
    // Fall through to the client error below.
  }

  throw new AppError('redirectUri must be an absolute http(s) URL', {
    statusCode: 400,
    code: 'INVALID_DISCOVERY_INPUT',
    details: { field: 'redirectUri' },
  });
}

function requireExternalAccountId(value: string): string {
  const normalized = value.trim();
  if (!EXTERNAL_ACCOUNT_PATTERN.test(normalized)) {
    throw new AppError('Ad account id must look like act_1234567890', {
      statusCode: 400,
      code: 'INVALID_AD_ACCOUNT',
      details: { field: 'externalAccountId' },
    });
  }
  return normalized;
}

function requireCampaignId(value: string): string {
  const normalized = value.trim();
  if (normalized.length === 0 || normalized.length > 100) {
    throw new AppError('Campaign id must be between 1 and 100 characters', {
      statusCode: 400,
      code: 'INVALID_CAMPAIGN_ID',
      details: { field: 'externalCampaignId' },
    });
  }
  return normalized;
}

function requiresReauth(connection: AdAccountConnection): AppError {
  return new AppError('Ad account must be reconnected before it can call Facebook', {
    statusCode: 409,
    code: 'AD_ACCOUNT_REQUIRES_REAUTH',
    details: {
      externalAccountId: connection.externalAccountId,
      status: connection.status,
    },
  });
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error('Unknown discovery error');
}

/**
 * Discovery use cases.
 *
 * Tenant eligibility is answered exclusively through the tenant module's public
 * verification contract. Facebook is reached only through the gateway port, and
 * credentials are encrypted with the injected cipher before they touch the
 * repository.
 */
export class DefaultDiscoveryService implements DiscoveryService {
  constructor(
    private readonly repository: DiscoveryRepository,
    private readonly gateway: FacebookMarketingGateway,
    private readonly cipher: TokenCipher,
    private readonly tenantVerification: TenantVerificationService,
    private readonly eventBus: EventBus,
    private readonly logger: Logger,
  ) {}

  async connectAdAccount(
    tenantId: string,
    input: ConnectAdAccountRequest,
  ): Promise<AdAccountSummary> {
    await this.requireActiveTenant(tenantId);

    const code = requireText(input.code, 'code', 4_096);
    const redirectUri = requireHttpUrl(input.redirectUri);
    const requestedAccountId =
      input.externalAccountId === undefined
        ? undefined
        : requireExternalAccountId(input.externalAccountId);

    const credential = await this.gateway.exchangeCredential({ code, redirectUri });
    const profile = await this.gateway.fetchAdAccount(credential.accessToken, requestedAccountId);

    const now = new Date();
    const encryptedCredential = this.cipher.encrypt(credential.accessToken);
    const existing = await this.repository.findAdAccountByExternalId(
      tenantId,
      profile.externalAccountId,
    );

    const connection =
      existing === undefined
        ? AdAccountConnection.connect({
            id: randomUUID(),
            tenantId,
            provider: 'facebook',
            externalAccountId: profile.externalAccountId,
            accountName: profile.accountName,
            pageId: input.pageId ?? null,
            currency: profile.currency,
            timezone: profile.timezone,
            credential: encryptedCredential,
            tokenExpiresAt: credential.expiresAt,
            now,
          })
        : existing.refreshCredential({
            accountName: profile.accountName,
            pageId: input.pageId ?? existing.pageId,
            currency: profile.currency,
            timezone: profile.timezone,
            credential: encryptedCredential,
            tokenExpiresAt: credential.expiresAt,
            now,
          });

    const saved = await this.repository.saveAdAccount(connection);
    await this.publish(DISCOVERY_EVENT_TYPES.adAccountConnected, tenantId, {
      connectionId: saved.id,
      tenantId,
      provider: saved.provider,
      externalAccountId: saved.externalAccountId,
      pageId: saved.pageId,
      status: saved.status,
    });
    this.logger.info(
      {
        tenantId,
        connectionId: saved.id,
        externalAccountId: saved.externalAccountId,
        reconnected: existing !== undefined,
      },
      'facebook ad account connected',
    );

    return toAdAccountSummary(saved);
  }

  async disconnectAdAccount(
    tenantId: string,
    externalAccountId: string,
  ): Promise<AdAccountSummary> {
    await this.requireActiveTenant(tenantId);
    const accountId = requireExternalAccountId(externalAccountId);

    const existing = await this.repository.findAdAccountByExternalId(tenantId, accountId);
    if (existing === undefined) {
      throw new AppError('Ad account not found', {
        statusCode: 404,
        code: 'AD_ACCOUNT_NOT_FOUND',
      });
    }

    const revoked = await this.repository.saveAdAccount(existing.revoke());
    await this.publish(DISCOVERY_EVENT_TYPES.adAccountDisconnected, tenantId, {
      connectionId: revoked.id,
      tenantId,
      externalAccountId: revoked.externalAccountId,
      status: revoked.status,
    });
    this.logger.info(
      { tenantId, connectionId: revoked.id, externalAccountId: revoked.externalAccountId },
      'facebook ad account disconnected',
    );

    return toAdAccountSummary(revoked);
  }

  async listAdAccounts(tenantId: string): Promise<readonly AdAccountSummary[]> {
    await this.requireTenant(tenantId);
    const connections = await this.repository.listAdAccounts(tenantId);
    return connections.map(toAdAccountSummary);
  }

  async syncCampaigns(tenantId: string, externalAccountId?: string): Promise<CampaignSyncResult> {
    await this.requireActiveTenant(tenantId);

    const account =
      externalAccountId === undefined
        ? await this.repository.findAdAccountByTenantId(tenantId)
        : await this.repository.findAdAccountByExternalId(
            tenantId,
            requireExternalAccountId(externalAccountId),
          );

    if (account === undefined) {
      throw new AppError('Ad account not found', {
        statusCode: 404,
        code: 'AD_ACCOUNT_NOT_FOUND',
      });
    }

    const now = new Date();
    if (!account.isUsable(now)) {
      throw requiresReauth(account);
    }

    const campaigns = await this.gateway.fetchCampaigns(
      this.cipher.decrypt(account.credential),
      account.externalAccountId,
    );

    const metrics = campaigns.map((campaign) =>
      CampaignMetrics.reconstitute({
        id: randomUUID(),
        tenantId,
        adAccountId: account.id,
        externalCampaignId: campaign.externalCampaignId,
        name: campaign.name,
        status: campaign.status,
        objective: campaign.objective,
        dailyBudgetCents: campaign.dailyBudgetCents,
        lifetimeBudgetCents: campaign.lifetimeBudgetCents,
        spendCents: campaign.spendCents,
        impressions: campaign.impressions,
        clicks: campaign.clicks,
        leads: campaign.leads,
        syncedAt: now,
        createdAt: now,
        updatedAt: now,
      }),
    );

    const saved = await this.repository.saveCampaignMetrics(metrics);
    await this.repository.saveAdAccount(account.markSynced(now));
    await this.publish(DISCOVERY_EVENT_TYPES.campaignsSynced, tenantId, {
      tenantId,
      adAccountId: account.id,
      externalAccountId: account.externalAccountId,
      syncedCampaigns: saved.length,
      syncedAt: now.toISOString(),
    });
    this.logger.info(
      {
        tenantId,
        adAccountId: account.id,
        syncedCampaigns: saved.length,
      },
      'facebook campaigns synced',
    );

    return { adAccountId: account.id, syncedCampaigns: saved.length, syncedAt: now };
  }

  async listCampaigns(tenantId: string, limit?: number): Promise<readonly CampaignSummary[]> {
    await this.requireTenant(tenantId);
    const campaigns = await this.repository.listCampaignMetrics(tenantId, normalizeLimit(limit));
    return campaigns.map(toCampaignSummary);
  }

  async updateCampaignBudget(
    tenantId: string,
    externalCampaignId: string,
    dailyBudgetCents: number,
  ): Promise<CampaignSummary> {
    await this.requireActiveTenant(tenantId);
    const campaignId = requireCampaignId(externalCampaignId);

    const campaign = await this.repository.findCampaignByExternalId(tenantId, campaignId);
    if (campaign === undefined) {
      throw new AppError('Campaign not found', {
        statusCode: 404,
        code: 'CAMPAIGN_NOT_FOUND',
      });
    }

    const account = await this.repository.findAdAccountById(tenantId, campaign.adAccountId);
    if (account === undefined) {
      throw new AppError('Ad account not found', {
        statusCode: 404,
        code: 'AD_ACCOUNT_NOT_FOUND',
      });
    }

    const now = new Date();
    if (!account.isUsable(now)) {
      throw requiresReauth(account);
    }

    // Validate the amount before spending a provider round-trip on it.
    const updated = campaign.changeDailyBudget(dailyBudgetCents, now);
    await this.gateway.updateCampaignDailyBudget(
      this.cipher.decrypt(account.credential),
      campaignId,
      dailyBudgetCents,
    );

    const saved = await this.repository.saveCampaignMetrics([updated]);
    const persisted = saved[0] ?? updated;

    await this.publish(DISCOVERY_EVENT_TYPES.campaignBudgetUpdated, tenantId, {
      tenantId,
      externalCampaignId: campaignId,
      dailyBudgetCents,
      currency: account.currency,
    });
    this.logger.info(
      { tenantId, externalCampaignId: campaignId, dailyBudgetCents },
      'facebook campaign budget updated',
    );

    return toCampaignSummary(persisted);
  }

  async ingestLeadWebhook(
    payload: Buffer,
    signature: string | undefined,
  ): Promise<LeadIngestionResult> {
    const notifications = this.gateway.parseLeadWebhook(payload, signature);

    let ingested = 0;
    let duplicates = 0;
    let ignored = 0;
    let failed = 0;
    let firstFailure: Error | undefined;

    for (const notification of notifications) {
      try {
        const outcome = await this.ingestLeadNotification(notification);
        if (outcome === 'ingested') {
          ingested += 1;
        } else if (outcome === 'duplicate') {
          duplicates += 1;
        } else {
          ignored += 1;
        }
      } catch (error) {
        failed += 1;
        firstFailure ??= asError(error);
        this.logger.error(
          {
            err: error,
            leadgenId: notification.leadgenId,
            pageId: notification.pageId,
          },
          'facebook lead ingestion failed',
        );
      }
    }

    const received = notifications.length;
    // The service reports counts; the HTTP adapter turns any failure into a 5xx
    // so Facebook retries. Retries are safe because accepted leads are
    // deduplicated by leadgen id before the Graph call and by the unique index.
    if (failed > 0 && ingested === 0 && duplicates === 0 && ignored === 0) {
      throw firstFailure ?? new Error('Facebook lead ingestion failed');
    }

    const status: LeadIngestionStatus =
      failed > 0
        ? 'partial'
        : ingested > 0
          ? 'processed'
          : duplicates > 0
            ? 'duplicate'
            : 'ignored';

    return { status, received, ingested, duplicates, ignored, failed };
  }

  async listLeads(tenantId: string, limit?: number): Promise<readonly LeadSummary[]> {
    await this.requireTenant(tenantId);
    const leads = await this.repository.listLeads(tenantId, normalizeLimit(limit));
    return leads.map(toLeadSummary);
  }

  verifyWebhookChallenge(input: FacebookWebhookChallengeInput): string {
    return this.gateway.verifySubscriptionChallenge(input);
  }

  private async ingestLeadNotification(
    notification: FacebookLeadNotification,
  ): Promise<'ingested' | 'duplicate' | 'ignored'> {
    const connection = await this.repository.findAdAccountByPageId(notification.pageId);
    if (connection === undefined) {
      this.logger.warn(
        { pageId: notification.pageId, leadgenId: notification.leadgenId },
        'no ad account is mapped to this Facebook page; lead ignored',
      );
      return 'ignored';
    }

    const tenant = await this.tenantVerification.verify(connection.tenantId);
    if (tenant.status !== 'verified') {
      this.logger.warn(
        {
          tenantId: connection.tenantId,
          tenantStatus: tenant.status,
          leadgenId: notification.leadgenId,
        },
        'lead ignored because the tenant may not act',
      );
      return 'ignored';
    }

    const existing = await this.repository.findLeadByExternalId(
      connection.tenantId,
      'facebook',
      notification.leadgenId,
    );
    if (existing !== undefined) {
      return 'duplicate';
    }

    const now = new Date();
    if (!connection.isUsable(now)) {
      throw requiresReauth(connection);
    }

    const submission = await this.gateway.fetchLeadSubmission(
      this.cipher.decrypt(connection.credential),
      notification.leadgenId,
    );

    let lead: Lead;
    try {
      lead = Lead.capture({
        id: randomUUID(),
        tenantId: connection.tenantId,
        adAccountId: connection.id,
        source: 'facebook',
        externalLeadId: notification.leadgenId,
        contact: {
          fullName: submission.fullName,
          email: submission.email,
          phone: submission.phone,
          postcode: submission.postcode,
        },
        form: {
          formId: submission.formId ?? notification.formId,
          campaignId: submission.campaignId ?? notification.campaignId,
          adId: submission.adId ?? notification.adId,
          propertyType: submission.propertyType,
          message: submission.message,
        },
        rawPayload: {
          leadgenId: notification.leadgenId,
          pageId: notification.pageId,
          formId: submission.formId,
          fieldValues: submission.fieldValues,
        },
        capturedAt: notification.createdTime,
        now,
      });
    } catch (error) {
      // A form that fails domain validation (no usable contact, malformed
      // postcode, oversized field) can never become actionable; treat it as a
      // permanent skip instead of a retryable provider failure.
      if (isAppError(error) && error.statusCode === 400) {
        this.logger.warn(
          {
            err: error,
            leadgenId: notification.leadgenId,
            pageId: notification.pageId,
          },
          'facebook lead form failed domain validation; lead ignored',
        );
        return 'ignored';
      }
      throw error;
    }

    const record: LeadIngestionRecord = {
      lead,
      outbox: {
        eventType: DISCOVERY_EVENT_TYPES.leadCaptured,
        payload: leadCapturedPayload(lead, submission),
        occurredAt: now,
      },
    };

    const outcome = await this.repository.saveLeadWithOutbox(record);
    if (outcome.status === 'duplicate') {
      return 'duplicate';
    }

    this.logger.info(
      {
        tenantId: lead.tenantId,
        leadId: lead.id,
        leadgenId: lead.externalLeadId,
        warmth: lead.warmth,
      },
      'facebook lead captured',
    );

    return 'ingested';
  }

  private async requireTenant(tenantId: string): Promise<TenantVerification> {
    if (!isUuid(tenantId)) {
      throw new AppError('Tenant id must be a UUID', {
        statusCode: 400,
        code: 'INVALID_TENANT_ID',
        details: { field: 'tenantId' },
      });
    }

    const tenant = await this.tenantVerification.verify(tenantId);
    if (tenant.status === 'unknown') {
      throw new AppError('Tenant not found', {
        statusCode: 404,
        code: 'TENANT_NOT_FOUND',
      });
    }

    return tenant;
  }

  private async requireActiveTenant(tenantId: string): Promise<TenantVerification> {
    const tenant = await this.requireTenant(tenantId);
    if (tenant.status !== 'verified') {
      throw new AppError('Tenant must be active before using discovery integrations', {
        statusCode: 409,
        code: 'TENANT_NOT_ELIGIBLE',
        details: { tenantStatus: tenant.status },
      });
    }
    return tenant;
  }

  private async publish(
    type: DiscoveryEventType,
    tenantId: string,
    payload: Readonly<Record<string, unknown>>,
  ): Promise<void> {
    const event: DomainEvent<DiscoveryEventType, Readonly<Record<string, unknown>>> = {
      id: randomUUID(),
      type,
      occurredAt: new Date(),
      tenantId,
      payload,
    };

    await this.eventBus.publish(event);
  }
}
