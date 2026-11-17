import { randomUUID } from 'node:crypto';
import {
  AppError,
  isAppError,
  type AuditLogger,
  type DomainEvent,
  type EventBus,
  type Logger,
} from '../../../shared/index.js';
import type { LeadErasureSink } from '../../../shared/ports/lead-erasure.js';
import type {
  TenantDirectory,
  TenantVerification,
  TenantVerificationService,
} from '../../tenant/index.js';
import {
  AdAccountConnection,
  type AdAccountProvider,
  type AdAccountStatus,
} from '../domain/ad-account-connection.js';
import { CampaignMetrics, type CampaignStatus } from '../domain/campaign-metrics.js';
import { MarketingCampaign } from '../domain/campaign.js';
import { contactFingerprint } from '../domain/contact-fingerprint.js';
import { resolveConsentPolicy } from '../domain/consent.js';
import { isUuid } from '../domain/identifiers.js';
import {
  Lead,
  type LeadSource,
  type LeadStatus,
  type LeadTimeline,
  type LeadWarmth,
  type LoftType,
  type SuitabilityStatus,
} from '../domain/lead.js';
import type { DiscoveryRepository, LeadIngestionRecord } from './ports/discovery-repository.js';
import type {
  FacebookLeadNotification,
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
  readonly campaignKey: string | null;
  readonly adId: string | null;
  readonly fullName: string | null;
  readonly email: string | null;
  readonly phone: string | null;
  readonly postcode: string | null;
  readonly propertyType: string | null;
  readonly loftType: LoftType | null;
  readonly timeline: LeadTimeline | null;
  readonly budgetCents: number | null;
  readonly bedrooms: number | null;
  readonly suitability: SuitabilityStatus;
  readonly consentGiven: boolean;
  readonly marketingOptIn: boolean;
  readonly utmSource: string | null;
  readonly utmCampaign: string | null;
  readonly landingPage: string | null;
  readonly message: string | null;
  readonly status: LeadStatus;
  readonly warmth: LeadWarmth;
  readonly retentionExpiresAt: Date | null;
  readonly redactedAt: Date | null;
  readonly capturedAt: Date;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface MarketingCampaignSummary {
  readonly id: string;
  readonly tenantId: string;
  readonly name: string;
  readonly channel: string;
  readonly publicKey: string;
  readonly externalCampaignId: string | null;
  readonly utmSource: string | null;
  readonly utmMedium: string | null;
  readonly utmCampaign: string | null;
  readonly landingPage: string | null;
  readonly status: string;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface CreateMarketingCampaignRequest {
  readonly name: string;
  readonly channel?: string;
  readonly publicKey: string;
  readonly externalCampaignId?: string | null;
  readonly utmSource?: string | null;
  readonly utmMedium?: string | null;
  readonly utmCampaign?: string | null;
  readonly landingPage?: string | null;
}

/**
 * Public form bootstrap view. It carries no internal ids, no contact data and
 * no spend: a landing page only needs to render the client's name and the
 * campaign it is attributing to.
 */
export interface PublicCampaignView {
  readonly tenant: { readonly slug: string; readonly name: string };
  readonly campaign: {
    readonly key: string;
    readonly name: string;
    readonly channel: string;
  } | null;
}

export interface FirstPartyLeadInput {
  readonly tenantSlug: string;
  readonly campaignKey?: string | null;
  readonly formKey?: string | null;
  readonly fullName?: string | null;
  readonly email?: string | null;
  readonly phone?: string | null;
  readonly postcode?: string | null;
  readonly propertyType?: string | null;
  readonly loftType?: string | null;
  readonly bedrooms?: number | null;
  readonly timeline?: string | null;
  readonly budgetCents?: number | null;
  readonly message?: string | null;
  readonly consent: boolean;
  readonly consentVersion: string;
  readonly marketingOptIn?: boolean;
  readonly utm?: {
    readonly source?: string | undefined;
    readonly medium?: string | undefined;
    readonly campaign?: string | undefined;
    readonly term?: string | undefined;
    readonly content?: string | undefined;
  };
  readonly landingPage?: string | null;
  readonly referrer?: string | null;
  /** Anti-bot field: a real browser leaves it empty. */
  readonly honeypot?: string | null;
  readonly idempotencyKey?: string | null;
  readonly ipHash?: string | null;
  readonly userAgent?: string | null;
}

export interface FirstPartyLeadResult {
  readonly leadId: string;
  readonly reference: string;
  readonly tenantId: string;
  readonly campaignKey: string | null;
  readonly replayed: boolean;
  /** True when the submission matched a recent enquiry from the same contact. */
  readonly duplicate: boolean;
}

export interface DiscoveryIntakeOptions {
  /**
   * Slug resolver for the public form. Without it the intake endpoint fails
   * closed with 503 rather than guessing a tenant.
   */
  readonly tenantDirectory?: TenantDirectory;
  readonly audit?: AuditLogger;
  /** How long a first-party enquiry is retained before redaction. */
  readonly retentionMonths?: number;
  readonly now?: () => Date;
  /**
   * Scrubs copies of the enquiry held by other contexts (outreach messages).
   * Injected by the composition root so this module never reaches across
   * schemas. Without it, erasure still redacts the lead and its outbox copy.
   */
  readonly erasure?: LeadErasureSink;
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
  readonly campaignKey: string | null;
  readonly adId: string | null;
  readonly fullName: string | null;
  readonly email: string | null;
  readonly phone: string | null;
  readonly postcode: string | null;
  readonly propertyType: string | null;
  readonly loftType: string | null;
  readonly suitability: string;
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
  leadErased: 'discovery.lead.erased',
  marketingCampaignCreated: 'discovery.marketing_campaign.created',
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

  createMarketingCampaign(
    tenantId: string,
    input: CreateMarketingCampaignRequest,
  ): Promise<MarketingCampaignSummary>;
  listMarketingCampaigns(
    tenantId: string,
    limit?: number,
  ): Promise<readonly MarketingCampaignSummary[]>;
  resolvePublicCampaign(tenantSlug: string, campaignKey?: string): Promise<PublicCampaignView>;
  resolvePublicClient(
    tenantSlug: string,
  ): Promise<{ readonly slug: string; readonly name: string }>;
  captureFirstPartyLead(input: FirstPartyLeadInput): Promise<FirstPartyLeadResult>;
  eraseLead(tenantId: string, leadId: string): Promise<LeadSummary>;
  purgeExpiredLeads(tenantId: string): Promise<number>;
  /** Clears a lead for automated outreach; required for public form enquiries. */
  approveOutreach(tenantId: string, leadId: string, actorUserId: string): Promise<LeadSummary>;
  /** Scheduled sweep across every tenant with an expired lead. */
  runRetentionSweep(): Promise<{ tenants: number; redacted: number }>;
}

const MAX_LIST_LIMIT = 100;
const DEFAULT_LIST_LIMIT = 25;
/**
 * How long a repeat enquiry from the same contact is treated as the same
 * opportunity. Long enough to absorb a form reload or a retry, short enough
 * that a genuine second project next quarter is a new lead.
 */
const DUPLICATE_WINDOW_DAYS = 30;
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
  const intake = lead.intake;
  return {
    id: lead.id,
    tenantId: lead.tenantId,
    adAccountId: lead.adAccountId,
    source: lead.source,
    externalLeadId: lead.externalLeadId,
    formId: lead.formId,
    campaignId: lead.campaignId,
    campaignKey: intake.attribution.campaignKey,
    adId: lead.adId,
    fullName: lead.fullName,
    email: lead.email,
    phone: lead.phone,
    postcode: lead.postcode,
    propertyType: lead.propertyType,
    loftType: intake.loftType,
    timeline: intake.timeline,
    budgetCents: intake.budgetCents,
    bedrooms: intake.bedrooms,
    suitability: intake.suitability,
    consentGiven: intake.consent.given,
    marketingOptIn: intake.consent.marketingOptIn,
    utmSource: intake.attribution.utmSource,
    utmCampaign: intake.attribution.utmCampaign,
    landingPage: intake.attribution.landingPage,
    message: lead.message,
    status: lead.status,
    warmth: lead.warmth,
    retentionExpiresAt: intake.retentionExpiresAt,
    redactedAt: lead.redactedAt,
    capturedAt: lead.capturedAt,
    createdAt: lead.createdAt,
    updatedAt: lead.updatedAt,
  };
}

function toMarketingCampaignSummary(campaign: MarketingCampaign): MarketingCampaignSummary {
  return {
    id: campaign.id,
    tenantId: campaign.tenantId,
    name: campaign.name,
    channel: campaign.channel,
    publicKey: campaign.publicKey,
    externalCampaignId: campaign.externalCampaignId,
    utmSource: campaign.utmSource,
    utmMedium: campaign.utmMedium,
    utmCampaign: campaign.utmCampaign,
    landingPage: campaign.landingPage,
    status: campaign.status,
    createdAt: campaign.createdAt,
    updatedAt: campaign.updatedAt,
  };
}

function leadCapturedPayload(
  lead: Lead,
  scoring: { readonly timeline: string | null; readonly budgetCents: number | null },
): LeadCapturedEventPayload {
  return {
    leadId: lead.id,
    tenantId: lead.tenantId,
    source: lead.source,
    externalLeadId: lead.externalLeadId,
    adAccountId: lead.adAccountId,
    formId: lead.formId,
    campaignId: lead.campaignId,
    campaignKey: lead.intake.attribution.campaignKey,
    adId: lead.adId,
    fullName: lead.fullName,
    email: lead.email,
    phone: lead.phone,
    postcode: lead.postcode,
    propertyType: lead.propertyType,
    loftType: lead.intake.loftType,
    suitability: lead.intake.suitability,
    message: lead.message,
    timeline: scoring.timeline,
    budgetCents: scoring.budgetCents,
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

function optionalText(
  value: string | null | undefined,
  field: string,
  maxLength: number,
): string | null {
  if (value === null || value === undefined) {
    return null;
  }

  const normalized = value.trim();
  if (normalized.length === 0) {
    return null;
  }
  if (normalized.length > maxLength) {
    throw new AppError(`${field} must be at most ${maxLength} characters`, {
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
    private readonly intakeOptions: DiscoveryIntakeOptions = {},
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

  async createMarketingCampaign(
    tenantId: string,
    input: CreateMarketingCampaignRequest,
  ): Promise<MarketingCampaignSummary> {
    await this.requireActiveTenant(tenantId);

    const campaign = MarketingCampaign.create({
      id: randomUUID(),
      tenantId,
      name: input.name,
      publicKey: input.publicKey,
      ...(input.channel === undefined ? {} : { channel: input.channel }),
      externalCampaignId: input.externalCampaignId ?? null,
      utmSource: input.utmSource ?? null,
      utmMedium: input.utmMedium ?? null,
      utmCampaign: input.utmCampaign ?? null,
      landingPage: input.landingPage ?? null,
      now: this.now(),
    });

    const saved = await this.repository.saveMarketingCampaign(campaign);
    await this.publish(DISCOVERY_EVENT_TYPES.marketingCampaignCreated, tenantId, {
      tenantId,
      campaignId: saved.id,
      publicKey: saved.publicKey,
      channel: saved.channel,
    });
    await this.intakeOptions.audit?.record({
      tenantId,
      actorUserId: null,
      action: DISCOVERY_EVENT_TYPES.marketingCampaignCreated,
      resourceType: 'marketing_campaign',
      resourceId: saved.id,
      metadata: { publicKey: saved.publicKey, channel: saved.channel },
      occurredAt: this.now(),
    });
    this.logger.info(
      { tenantId, campaignId: saved.id, publicKey: saved.publicKey },
      'marketing campaign created',
    );

    return toMarketingCampaignSummary(saved);
  }

  async listMarketingCampaigns(
    tenantId: string,
    limit?: number,
  ): Promise<readonly MarketingCampaignSummary[]> {
    await this.requireTenant(tenantId);
    const campaigns = await this.repository.listMarketingCampaigns(tenantId, normalizeLimit(limit));
    return campaigns.map(toMarketingCampaignSummary);
  }

  async resolvePublicCampaign(
    tenantSlug: string,
    campaignKey?: string,
  ): Promise<PublicCampaignView> {
    const tenant = await this.requireActiveTenantBySlug(tenantSlug);
    const key = optionalText(campaignKey, 'campaignKey', 100);

    if (key === null) {
      return { tenant: { slug: tenant.slug, name: tenant.name }, campaign: null };
    }

    const campaign = await this.repository.findMarketingCampaignByPublicKey(tenant.tenantId, key);
    return {
      tenant: { slug: tenant.slug, name: tenant.name },
      campaign: !campaign?.isActive()
        ? null
        : { key: campaign.publicKey, name: campaign.name, channel: campaign.channel },
    };
  }

  /** Public, minimal client identity for white-labelling the enquiry form. */
  async resolvePublicClient(
    tenantSlug: string,
  ): Promise<{ readonly slug: string; readonly name: string }> {
    const tenant = await this.requireActiveTenantBySlug(tenantSlug);
    return { slug: tenant.slug, name: tenant.name };
  }

  /**
   * Public, tenant-addressed homeowner enquiry.
   *
   * The homeowner is not authenticated and never sees another tenant's data:
   * the tenant is resolved from the marketing slug, the campaign from its
   * public key, and the lead is written with the resolved tenant id. Consent is
   * mandatory and recorded with its version. The scoring event is written in
   * the same transaction, so qualification happens asynchronously and cannot
   * fail the submission.
   */
  async captureFirstPartyLead(input: FirstPartyLeadInput): Promise<FirstPartyLeadResult> {
    if (typeof input.honeypot === 'string' && input.honeypot.trim().length > 0) {
      throw new AppError('The enquiry could not be accepted', {
        statusCode: 400,
        code: 'ENQUIRY_REJECTED',
      });
    }

    if (input.consent !== true) {
      throw new AppError('Consent is required before an enquiry can be stored', {
        statusCode: 400,
        code: 'CONSENT_REQUIRED',
        details: { field: 'consent' },
      });
    }

    const tenant = await this.requireActiveTenantBySlug(input.tenantSlug);
    const now = this.now();
    // The version is resolved against the server-side policy registry, never
    // trusted as an opaque client string, and the hash of the exact wording is
    // persisted with the lead as verifiable evidence.
    const consentPolicy = resolveConsentPolicy(
      requireText(input.consentVersion, 'consentVersion', 40),
    );
    const campaignKey = optionalText(input.campaignKey, 'campaignKey', 100);
    const campaign =
      campaignKey === null
        ? undefined
        : await this.requireActiveCampaign(tenant.tenantId, campaignKey);

    const idempotencyKey = optionalText(input.idempotencyKey, 'idempotencyKey', 255);
    if (idempotencyKey !== null) {
      const existing = await this.repository.findLeadByExternalId(
        tenant.tenantId,
        'website',
        idempotencyKey,
      );
      if (existing !== undefined) {
        return {
          leadId: existing.id,
          reference: existing.externalLeadId,
          tenantId: tenant.tenantId,
          campaignKey: existing.intake.attribution.campaignKey,
          replayed: true,
          duplicate: false,
        };
      }
    }

    const externalLeadId = idempotencyKey ?? `web-${randomUUID()}`;

    // Recognise a repeat enquiry from the same person even when the client sends
    // a fresh idempotency key (the web proxy generates one per submit, so key
    // matching alone never catches a reload). Without this a double submission
    // creates a second lead, a second evaluation and a second automated
    // follow-up.
    const fingerprint = contactFingerprint({
      tenantId: tenant.tenantId,
      email: input.email ?? null,
      phone: input.phone ?? null,
    });

    if (fingerprint !== null) {
      const since = new Date(now.getTime() - DUPLICATE_WINDOW_DAYS * 24 * 60 * 60 * 1_000);
      const recent = await this.repository.findRecentLeadByContact(
        tenant.tenantId,
        fingerprint,
        since,
      );

      if (recent !== undefined) {
        this.logger.info(
          { tenantId: tenant.tenantId, leadId: recent.id },
          'duplicate enquiry recognised from the same contact',
        );
        return {
          leadId: recent.id,
          reference: recent.externalLeadId,
          tenantId: tenant.tenantId,
          campaignKey: recent.intake.attribution.campaignKey,
          replayed: false,
          duplicate: true,
        };
      }
    }
    const lead = Lead.capture({
      id: randomUUID(),
      tenantId: tenant.tenantId,
      source: 'website',
      externalLeadId,
      contact: {
        fullName: input.fullName ?? null,
        email: input.email ?? null,
        phone: input.phone ?? null,
        postcode: input.postcode ?? null,
      },
      form: {
        formId: input.formKey ?? null,
        campaignId: campaign?.externalCampaignId ?? null,
        propertyType: input.propertyType ?? null,
        message: input.message ?? null,
      },
      intake: {
        loftType: input.loftType ?? null,
        timeline: input.timeline ?? null,
        budgetCents: input.budgetCents ?? null,
        bedrooms: input.bedrooms ?? null,
        suitability: 'unassessed',
        consent: {
          given: true,
          at: now,
          version: consentPolicy.version,
          source: 'website_enquiry_form',
          textHash: consentPolicy.textHash,
          marketingOptIn: input.marketingOptIn === true,
        },
        attribution: {
          campaignKey: campaign?.publicKey ?? null,
          utmSource: input.utm?.source ?? campaign?.utmSource ?? null,
          utmMedium: input.utm?.medium ?? campaign?.utmMedium ?? null,
          utmCampaign: input.utm?.campaign ?? campaign?.utmCampaign ?? null,
          utmTerm: input.utm?.term ?? null,
          utmContent: input.utm?.content ?? null,
          landingPage: input.landingPage ?? campaign?.landingPage ?? null,
          referrer: input.referrer ?? null,
        },
        retentionExpiresAt: this.retentionExpiry(now),
        ipHash: input.ipHash ?? null,
      },
      rawPayload: {
        formKey: input.formKey ?? null,
        campaignKey: campaign?.publicKey ?? null,
        userAgent: typeof input.userAgent === 'string' ? input.userAgent.slice(0, 300) : null,
      },
      capturedAt: now,
      now,
    });

    const outcome = await this.repository.saveLeadWithOutbox({
      lead,
      contactFingerprint: fingerprint,
      // A public, unauthenticated form submission must be approved by a tenant
      // member before it can trigger automated contact.
      outreachApproved: false,
      outbox: {
        eventType: DISCOVERY_EVENT_TYPES.leadCaptured,
        payload: leadCapturedPayload(lead, {
          timeline: lead.intake.timeline,
          budgetCents: lead.intake.budgetCents,
        }),
        occurredAt: now,
      },
    });

    if (outcome.status === 'duplicate') {
      const existing = await this.repository.findLeadByExternalId(
        tenant.tenantId,
        'website',
        externalLeadId,
      );
      if (existing === undefined) {
        throw new AppError('The enquiry conflicted with a concurrent submission', {
          statusCode: 409,
          code: 'ENQUIRY_CONFLICT',
        });
      }
      return {
        leadId: existing.id,
        reference: existing.externalLeadId,
        tenantId: tenant.tenantId,
        campaignKey: existing.intake.attribution.campaignKey,
        replayed: true,
        duplicate: false,
      };
    }

    await this.intakeOptions.audit?.record({
      tenantId: tenant.tenantId,
      actorUserId: null,
      action: 'discovery.lead.captured',
      resourceType: 'lead',
      resourceId: lead.id,
      metadata: {
        source: lead.source,
        campaignKey: lead.intake.attribution.campaignKey,
        consentVersion: lead.intake.consent.version,
        consentTextHash: lead.intake.consent.textHash,
      },
      occurredAt: now,
    });
    this.logger.info(
      {
        tenantId: tenant.tenantId,
        leadId: lead.id,
        campaignKey: lead.intake.attribution.campaignKey,
        source: lead.source,
      },
      'first-party lead captured',
    );

    return {
      leadId: lead.id,
      reference: lead.externalLeadId,
      tenantId: tenant.tenantId,
      campaignKey: lead.intake.attribution.campaignKey,
      replayed: false,
      duplicate: false,
    };
  }

  /**
   * Erasure control. Removes direct identifiers and archives the lead while
   * keeping non-personal funnel history intact.
   */
  /**
   * Clears a lead for automated outreach.
   *
   * Public form submissions arrive unapproved so that the unauthenticated intake
   * endpoint cannot be used to message a third party. Approval is the explicit
   * human step that lets the lead enter a sequence.
   */
  async approveOutreach(
    tenantId: string,
    leadId: string,
    actorUserId: string,
  ): Promise<LeadSummary> {
    await this.requireTenant(tenantId);
    if (!isUuid(leadId)) {
      throw new AppError('Lead id must be a UUID', {
        statusCode: 400,
        code: 'INVALID_LEAD_ID',
        details: { field: 'leadId' },
      });
    }

    const lead = await this.repository.findLeadById(tenantId, leadId);
    if (lead === undefined) {
      throw new AppError('Lead not found', { statusCode: 404, code: 'LEAD_NOT_FOUND' });
    }
    if (lead.redactedAt !== null) {
      throw AppError.conflict('An erased lead cannot be approved for outreach', 'LEAD_ARCHIVED');
    }

    const now = this.now();
    const approved = await this.repository.approveLeadOutreach(tenantId, leadId, actorUserId, now);
    if (!approved) {
      throw AppError.conflict(
        'The lead could not be approved for outreach',
        'LEAD_APPROVAL_CONFLICT',
      );
    }

    await this.intakeOptions.audit?.record({
      tenantId,
      actorUserId,
      action: 'discovery.lead.outreach_approved',
      resourceType: 'lead',
      resourceId: leadId,
      metadata: { source: lead.source },
      occurredAt: now,
    });

    return toLeadSummary(lead);
  }

  async eraseLead(tenantId: string, leadId: string): Promise<LeadSummary> {    await this.requireTenant(tenantId);
    if (!isUuid(leadId)) {
      throw new AppError('Lead id must be a UUID', {
        statusCode: 400,
        code: 'INVALID_LEAD_ID',
        details: { field: 'leadId' },
      });
    }

    const lead = await this.repository.findLeadById(tenantId, leadId);
    if (lead === undefined) {
      throw new AppError('Lead not found', { statusCode: 404, code: 'LEAD_NOT_FOUND' });
    }

    const now = this.now();
    const redacted = await this.repository.updateLead(lead.redact(now));
    // Copy the erasure into every context that stored its own copy. Failure here
    // must not silently leave personal data behind, so it is not swallowed.
    await this.intakeOptions.erasure?.scrubLead(tenantId, leadId);
    await this.intakeOptions.audit?.record({
      tenantId,
      actorUserId: null,
      action: 'discovery.lead.erased',
      resourceType: 'lead',
      resourceId: leadId,
      metadata: { source: lead.source, campaignKey: lead.intake.attribution.campaignKey },
      occurredAt: now,
    });
    this.logger.info({ tenantId, leadId }, 'lead erased at the data subject’s request');

    return toLeadSummary(redacted);
  }

  /**
   * Retention sweep: redacts every lead that is past its retention date across
   * all tenants. Safe to call repeatedly; each tenant is redacted in its own
   * set-based statement.
   */
  async runRetentionSweep(): Promise<{ tenants: number; redacted: number }> {
    const now = this.now();
    const tenantIds = await this.repository.listTenantIdsWithExpiredLeads(now, 100);

    let redacted = 0;
    for (const tenantId of tenantIds) {
      redacted += await this.repository.redactExpiredLeads(tenantId, now);
    }

    if (redacted > 0) {
      this.logger.info({ tenants: tenantIds.length, redacted }, 'retention sweep completed');
    }

    return { tenants: tenantIds.length, redacted };
  }

  /**
   * Retention control: redacts every lead whose retention date has passed.
   * Returns the number of records anonymised.
   */
  async purgeExpiredLeads(tenantId: string): Promise<number> {
    await this.requireActiveTenant(tenantId);
    const now = this.now();
    const redacted = await this.repository.redactExpiredLeads(tenantId, now);

    if (redacted > 0) {
      await this.intakeOptions.audit?.record({
        tenantId,
        actorUserId: null,
        action: 'discovery.leads.retention_purged',
        resourceType: 'lead_batch',
        resourceId: tenantId,
        metadata: { redacted },
        occurredAt: now,
      });
      this.logger.info({ tenantId, redacted }, 'expired leads redacted');
    }

    return redacted;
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
        intake: {
          suitability: 'unassessed',
          // Facebook leads previously carried no retention date and were kept
          // indefinitely. They hold the same personal data as a website enquiry
          // and are subject to the same policy.
          retentionExpiresAt: this.retentionExpiry(now),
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
      contactFingerprint: contactFingerprint({
        tenantId: lead.tenantId,
        email: lead.email,
        phone: lead.phone,
      }),
      // Provenance is a verifiable Meta signature rather than an open form, so
      // these may enter outreach immediately.
      outreachApproved: true,
      outbox: {
        eventType: DISCOVERY_EVENT_TYPES.leadCaptured,
        payload: leadCapturedPayload(lead, {
          timeline: submission.timeline ?? null,
          budgetCents: submission.budgetCents ?? null,
        }),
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

  private now(): Date {
    return this.intakeOptions.now?.() ?? new Date();
  }

  private retentionExpiry(now: Date): Date {
    const months = this.intakeOptions.retentionMonths ?? 24;
    const expiry = new Date(now.getTime());
    expiry.setUTCMonth(expiry.getUTCMonth() + months);
    return expiry;
  }

  private async requireActiveTenantBySlug(slug: string) {
    const directory = this.intakeOptions.tenantDirectory;
    if (directory === undefined) {
      throw new AppError('Public lead intake is not configured', {
        statusCode: 503,
        code: 'INTAKE_UNAVAILABLE',
      });
    }

    const normalized = slug.trim().toLowerCase();
    if (normalized.length === 0 || normalized.length > 63) {
      throw new AppError('A client slug is required', {
        statusCode: 400,
        code: 'INVALID_TENANT_SLUG',
        details: { field: 'tenant' },
      });
    }

    const tenant = await directory.resolveBySlug(normalized);
    if (tenant === undefined) {
      throw new AppError('Client not found', { statusCode: 404, code: 'TENANT_NOT_FOUND' });
    }
    if (tenant.status !== 'active') {
      throw new AppError('This client is not currently accepting enquiries', {
        statusCode: 409,
        code: 'TENANT_NOT_ACTIVE',
      });
    }

    return tenant;
  }

  private async requireActiveCampaign(tenantId: string, publicKey: string) {
    const campaign = await this.repository.findMarketingCampaignByPublicKey(tenantId, publicKey);
    if (campaign === undefined) {
      throw new AppError('The campaign this enquiry came from is not recognised', {
        statusCode: 400,
        code: 'UNKNOWN_CAMPAIGN',
        details: { field: 'campaignKey' },
      });
    }
    if (!campaign.isActive()) {
      throw new AppError('This campaign is not currently accepting enquiries', {
        statusCode: 409,
        code: 'CAMPAIGN_INACTIVE',
      });
    }
    return campaign;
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
