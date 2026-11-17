import { createHmac } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createModules } from '../../src/bootstrap/modules.js';
import { createErrorHandler } from '../../src/infrastructure/http/error-handler.js';
import { withTestPrincipal } from '../helpers/test-principal.js';
import {
  DefaultDiscoveryService,
  DISCOVERY_EVENT_TYPES,
} from '../../src/modules/discovery/application/discovery-service.js';
import type {
  DiscoveryRepository,
  LeadIngestionRecord,
  LeadIngestionOutcome,
  OutboxEventRecord,
} from '../../src/modules/discovery/application/ports/discovery-repository.js';
import type {
  FacebookAdAccountProfile,
  FacebookCampaignSnapshot,
  FacebookCredentialExchangeInput,
  FacebookLeadNotification,
  FacebookLeadSubmission,
  FacebookMarketingGateway,
  FacebookWebhookChallengeInput,
} from '../../src/modules/discovery/application/ports/facebook-gateway.js';
import {
  AdAccountConnection,
  type ConnectAdAccountInput,
} from '../../src/modules/discovery/domain/ad-account-connection.js';
import {
  CampaignMetrics,
  type CampaignMetricsSnapshot,
} from '../../src/modules/discovery/domain/campaign-metrics.js';
import { type MarketingCampaign } from '../../src/modules/discovery/domain/campaign.js';
import {
  Lead,
  type CaptureLeadInput,
  type LeadSnapshot,
} from '../../src/modules/discovery/domain/lead.js';
import { AesGcmTokenCipher } from '../../src/modules/discovery/infrastructure/aes-gcm-token-cipher.js';
import {
  FacebookMarketingAdapter,
  type FacebookGraphRequest,
  type FacebookGraphTransport,
} from '../../src/modules/discovery/infrastructure/facebook-marketing-adapter.js';
import { createDiscoveryRouter } from '../../src/modules/discovery/interface/http/discovery.routes.js';
import { DiscoveryModule } from '../../src/modules/discovery/index.js';
import type {
  TenantVerification,
  TenantVerificationService,
} from '../../src/modules/tenant/index.js';
import type {
  Database,
  DomainEvent,
  EventBus,
  Logger,
  ModuleContext,
} from '../../src/shared/index.js';

const TENANT_ID = '3f2f6f6e-8d1a-4f7b-9c2e-5a6b7c8d9e0f';
const CONNECTION_ID = '22222222-2222-4222-8222-222222222222';
const LEAD_ID = '11111111-1111-4111-8111-111111111111';
const CAMPAIGN_DB_ID = '33333333-3333-4333-8333-333333333333';
const PAGE_ID = '123456789012345';
const EXTERNAL_ACCOUNT_ID = 'act_1234567890';
const CAMPAIGN_ID = '987654321';
const LEADGEN_ID = 'leadgen-100';
const CHECKED_AT = new Date('2026-01-01T00:00:00.000Z');
const CAPTURED_AT = new Date('2026-01-02T10:00:00.000Z');
const NOW = new Date('2026-01-02T10:05:00.000Z');
const TEST_KEY = Buffer.alloc(32, 7).toString('base64');
const APP_SECRET = 'facebook-app-secret';
const VERIFY_TOKEN = 'facebook-verify-token';

function createLogger(): Logger {
  return {
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
  };
}

function createEventBus(): { bus: EventBus; events: DomainEvent[] } {
  const events: DomainEvent[] = [];
  const bus: EventBus = {
    publish(event) {
      events.push(event);
      return Promise.resolve();
    },
    subscribe() {
      return () => undefined;
    },
  };

  return { bus, events };
}

function createTenantVerification(
  status: 'verified' | 'inactive' | 'unknown',
): TenantVerificationService {
  return {
    verify(tenantId: string): Promise<TenantVerification> {
      const checkedAt = CHECKED_AT;
      switch (status) {
        case 'verified':
          return Promise.resolve({ tenantId, status, tenantStatus: 'active', checkedAt });
        case 'inactive':
          return Promise.resolve({ tenantId, status, tenantStatus: 'suspended', checkedAt });
        case 'unknown':
          return Promise.resolve({ tenantId, status, checkedAt });
      }
    },
  };
}

function createContext(): ModuleContext {
  const database: Database = {
    query: vi.fn(),
    transaction: vi.fn(),
    ping: vi.fn(() => Promise.resolve()),
    close: vi.fn(() => Promise.resolve()),
  };
  const { bus } = createEventBus();

  return { logger: createLogger(), database, eventBus: bus };
}

function requireDefined<Value>(value: Value | undefined): Value {
  if (value === undefined) {
    throw new Error('Expected a defined value');
  }
  return value;
}

function expectAppError(action: () => unknown, code: string): void {
  try {
    action();
  } catch (error) {
    expect(error).toMatchObject({ code });
    return;
  }
  throw new Error(`Expected AppError with code ${code}`);
}

function leadInput(overrides: Partial<CaptureLeadInput> = {}): CaptureLeadInput {
  return {
    id: LEAD_ID,
    tenantId: TENANT_ID,
    adAccountId: null,
    source: 'facebook',
    externalLeadId: LEADGEN_ID,
    contact: {
      fullName: 'Sam Taylor',
      email: 'Sam@Example.com',
      phone: '+44 7700 900123',
      postcode: 'sw1a1aa',
    },
    form: {
      formId: 'form-1',
      campaignId: CAMPAIGN_ID,
      adId: 'ad-1',
      propertyType: 'Loft conversion',
      message: 'Please call me about a loft conversion',
    },
    capturedAt: CAPTURED_AT,
    now: NOW,
    ...overrides,
  };
}

function createLead(overrides: Partial<CaptureLeadInput> = {}): Lead {
  return Lead.capture(leadInput(overrides));
}

function connectionInput(overrides: Partial<ConnectAdAccountInput> = {}): ConnectAdAccountInput {
  return {
    id: CONNECTION_ID,
    tenantId: TENANT_ID,
    provider: 'facebook',
    externalAccountId: EXTERNAL_ACCOUNT_ID,
    accountName: 'Loft Ads',
    pageId: PAGE_ID,
    currency: 'GBP',
    timezone: 'Europe/London',
    credential: 'encrypted-page-token',
    tokenExpiresAt: new Date('2027-01-01T00:00:00.000Z'),
    now: CHECKED_AT,
    ...overrides,
  };
}

function campaignSnapshot(
  overrides: Partial<CampaignMetricsSnapshot> = {},
): CampaignMetricsSnapshot {
  return {
    id: CAMPAIGN_DB_ID,
    tenantId: TENANT_ID,
    adAccountId: CONNECTION_ID,
    externalCampaignId: CAMPAIGN_ID,
    name: 'Loft Leads',
    status: 'active',
    objective: 'OUTCOME_LEADS',
    dailyBudgetCents: 5_000,
    lifetimeBudgetCents: null,
    spendCents: 12_345,
    impressions: 10_000,
    clicks: 250,
    leads: 7,
    syncedAt: CHECKED_AT,
    createdAt: CHECKED_AT,
    updatedAt: CHECKED_AT,
    ...overrides,
  };
}

function createCampaign(overrides: Partial<CampaignMetricsSnapshot> = {}): CampaignMetrics {
  return CampaignMetrics.reconstitute(campaignSnapshot(overrides));
}

function campaignSummary(
  overrides: Partial<FacebookCampaignSnapshot> = {},
): FacebookCampaignSnapshot {
  return {
    externalCampaignId: CAMPAIGN_ID,
    name: 'Loft Leads',
    status: 'active',
    objective: 'OUTCOME_LEADS',
    dailyBudgetCents: 5_000,
    lifetimeBudgetCents: null,
    spendCents: 12_345,
    impressions: 10_000,
    clicks: 250,
    leads: 7,
    ...overrides,
  };
}

function leadSubmission(overrides: Partial<FacebookLeadSubmission> = {}): FacebookLeadSubmission {
  return {
    leadgenId: LEADGEN_ID,
    formId: 'form-1',
    createdTime: CAPTURED_AT,
    campaignId: CAMPAIGN_ID,
    adId: 'ad-1',
    fullName: 'Sam Taylor',
    email: 'Sam@Example.com',
    phone: '+44 7700 900123',
    postcode: 'sw1a1aa',
    propertyType: 'Loft conversion',
    message: 'Please call me about a loft conversion',
    fieldValues: { full_name: 'Sam Taylor', email: 'Sam@Example.com' },
    ...overrides,
  };
}

function leadNotification(
  overrides: Partial<FacebookLeadNotification> = {},
): FacebookLeadNotification {
  return {
    leadgenId: LEADGEN_ID,
    pageId: PAGE_ID,
    formId: 'form-1',
    createdTime: CAPTURED_AT,
    adId: 'ad-1',
    campaignId: CAMPAIGN_ID,
    ...overrides,
  };
}

/**
 * In-memory double for the persistence port. It mirrors the Postgres adapter's
 * dedupe and outbox semantics so service tests exercise the real use cases.
 */
class InMemoryDiscoveryRepository implements DiscoveryRepository {
  readonly accounts = new Map<string, AdAccountConnection>();
  readonly campaigns = new Map<string, CampaignMetrics>();
  readonly marketingCampaigns = new Map<string, MarketingCampaign>();
  readonly leads = new Map<string, Lead>();
  readonly outboxEvents: OutboxEventRecord[] = [];

  saveAdAccount(connection: AdAccountConnection): Promise<AdAccountConnection> {
    this.accounts.set(connection.id, connection);
    return Promise.resolve(connection);
  }

  findAdAccountByTenantId(tenantId: string): Promise<AdAccountConnection | undefined> {
    return Promise.resolve(
      [...this.accounts.values()]
        .filter((account) => account.tenantId === tenantId)
        .sort((left, right) => right.createdAt.getTime() - left.createdAt.getTime())[0],
    );
  }

  findAdAccountById(tenantId: string, id: string): Promise<AdAccountConnection | undefined> {
    const account = this.accounts.get(id);
    return Promise.resolve(account?.tenantId === tenantId ? account : undefined);
  }

  findAdAccountByExternalId(
    tenantId: string,
    externalAccountId: string,
  ): Promise<AdAccountConnection | undefined> {
    return Promise.resolve(
      [...this.accounts.values()].find(
        (account) =>
          account.tenantId === tenantId && account.externalAccountId === externalAccountId,
      ),
    );
  }

  findAdAccountByPageId(pageId: string): Promise<AdAccountConnection | undefined> {
    return Promise.resolve(
      [...this.accounts.values()].find((account) => account.pageId === pageId),
    );
  }

  listAdAccounts(tenantId: string): Promise<readonly AdAccountConnection[]> {
    return Promise.resolve(
      [...this.accounts.values()].filter((account) => account.tenantId === tenantId),
    );
  }

  saveCampaignMetrics(metrics: readonly CampaignMetrics[]): Promise<readonly CampaignMetrics[]> {
    const saved: CampaignMetrics[] = [];

    for (const metric of metrics) {
      const key = `${metric.tenantId}:${metric.externalCampaignId}`;
      const existing = this.campaigns.get(key);
      const persisted =
        existing === undefined
          ? metric
          : CampaignMetrics.reconstitute({
              ...metric.toSnapshot(),
              id: existing.id,
              createdAt: existing.createdAt,
            });
      this.campaigns.set(key, persisted);
      saved.push(persisted);
    }

    return Promise.resolve(saved);
  }

  findCampaignByExternalId(
    tenantId: string,
    externalCampaignId: string,
  ): Promise<CampaignMetrics | undefined> {
    return Promise.resolve(this.campaigns.get(`${tenantId}:${externalCampaignId}`));
  }

  listCampaignMetrics(tenantId: string, limit: number): Promise<readonly CampaignMetrics[]> {
    return Promise.resolve(
      [...this.campaigns.values()]
        .filter((campaign) => campaign.tenantId === tenantId)
        .sort((left, right) => right.spendCents - left.spendCents)
        .slice(0, limit),
    );
  }

  saveMarketingCampaign(campaign: MarketingCampaign): Promise<MarketingCampaign> {
    this.marketingCampaigns.set(`${campaign.tenantId}:${campaign.publicKey}`, campaign);
    return Promise.resolve(campaign);
  }

  findMarketingCampaignByPublicKey(
    tenantId: string,
    publicKey: string,
  ): Promise<MarketingCampaign | undefined> {
    return Promise.resolve(this.marketingCampaigns.get(`${tenantId}:${publicKey}`));
  }

  listMarketingCampaigns(tenantId: string, limit: number): Promise<readonly MarketingCampaign[]> {
    return Promise.resolve(
      [...this.marketingCampaigns.values()]
        .filter((campaign) => campaign.tenantId === tenantId)
        .sort((left, right) => right.createdAt.getTime() - left.createdAt.getTime())
        .slice(0, limit),
    );
  }

  findLeadById(tenantId: string, leadId: string): Promise<Lead | undefined> {
    return Promise.resolve(
      [...this.leads.values()].find((lead) => lead.tenantId === tenantId && lead.id === leadId),
    );
  }

  /**
   * The in-memory fake does not model contact fingerprints; duplicate detection
   * is exercised against Postgres in the integration suite.
   */
  findRecentLeadByContact(
    _tenantId: string,
    _contactFingerprint: string,
    _since: Date,
  ): Promise<Lead | undefined> {
    return Promise.resolve(undefined);
  }

  updateLead(lead: Lead): Promise<Lead> {
    const key = `${lead.tenantId}:${lead.source}:${lead.externalLeadId}`;
    this.leads.set(key, lead);
    return Promise.resolve(lead);
  }

  /** Leads cleared for automated outreach, mirroring `outreach_approved_at`. */
  readonly approvedOutreach = new Set<string>();

  approveLeadOutreach(
    tenantId: string,
    leadId: string,
    _actorUserId: string,
    _now: Date,
  ): Promise<boolean> {
    const exists = [...this.leads.values()].some(
      (lead) => lead.tenantId === tenantId && lead.id === leadId && !lead.isRedacted(),
    );
    if (exists) {
      this.approvedOutreach.add(leadId);
    }
    return Promise.resolve(exists);
  }

  redactExpiredLeads(tenantId: string, now: Date): Promise<number> {
    let redacted = 0;
    for (const [key, lead] of this.leads) {
      if (lead.tenantId !== tenantId || lead.isRedacted()) {
        continue;
      }
      const expiresAt = lead.intake.retentionExpiresAt;
      if (expiresAt !== null && expiresAt.getTime() <= now.getTime()) {
        this.leads.set(key, lead.redact(now));
        redacted += 1;
      }
    }
    return Promise.resolve(redacted);
  }

  listTenantIdsWithExpiredLeads(now: Date, limit: number): Promise<readonly string[]> {    const tenants = new Set<string>();
    for (const lead of this.leads.values()) {
      if (lead.isRedacted()) {
        continue;
      }
      const expiresAt = lead.intake.retentionExpiresAt;
      if (expiresAt !== null && expiresAt.getTime() <= now.getTime()) {
        tenants.add(lead.tenantId);
        if (tenants.size >= limit) {
          break;
        }
      }
    }
    return Promise.resolve([...tenants]);
  }

  findLeadByExternalId(
    tenantId: string,
    source: 'facebook' | 'website' | 'manual',
    externalLeadId: string,
  ): Promise<Lead | undefined> {
    return Promise.resolve(this.leads.get(`${tenantId}:${source}:${externalLeadId}`));
  }

  saveLeadWithOutbox(record: LeadIngestionRecord): Promise<LeadIngestionOutcome> {
    const key = `${record.lead.tenantId}:${record.lead.source}:${record.lead.externalLeadId}`;
    if (this.leads.has(key)) {
      return Promise.resolve<LeadIngestionOutcome>({ status: 'duplicate' });
    }

    this.leads.set(key, record.lead);
    this.outboxEvents.push(record.outbox);
    return Promise.resolve<LeadIngestionOutcome>({ status: 'ingested', lead: record.lead });
  }

  listLeads(tenantId: string, limit: number): Promise<readonly Lead[]> {
    return Promise.resolve(
      [...this.leads.values()]
        .filter((lead) => lead.tenantId === tenantId)
        .sort((left, right) => right.capturedAt.getTime() - left.capturedAt.getTime())
        .slice(0, limit),
    );
  }
}

class FakeFacebookGateway implements FacebookMarketingGateway {
  readonly exchanged: FacebookCredentialExchangeInput[] = [];
  readonly fetchedLeads: string[] = [];
  readonly budgetUpdates: { readonly campaignId: string; readonly cents: number }[] = [];
  readonly failedLeadFetches = new Set<string>();
  readonly submissions = new Map<string, FacebookLeadSubmission>();
  notifications: readonly FacebookLeadNotification[] = [];
  campaigns: readonly FacebookCampaignSnapshot[] = [];
  accessToken = 'facebook-user-token';
  profile: FacebookAdAccountProfile = {
    externalAccountId: EXTERNAL_ACCOUNT_ID,
    accountName: 'Loft Ads',
    currency: 'GBP',
    timezone: 'Europe/London',
  };

  exchangeCredential(input: FacebookCredentialExchangeInput): Promise<{
    accessToken: string;
    expiresAt: Date | null;
  }> {
    this.exchanged.push(input);
    return Promise.resolve({
      accessToken: this.accessToken,
      expiresAt: new Date('2027-01-01T00:00:00.000Z'),
    });
  }

  fetchAdAccount(): Promise<FacebookAdAccountProfile> {
    return Promise.resolve(this.profile);
  }

  fetchCampaigns(): Promise<readonly FacebookCampaignSnapshot[]> {
    return Promise.resolve(this.campaigns);
  }

  updateCampaignDailyBudget(
    _accessToken: string,
    campaignId: string,
    dailyBudgetCents: number,
  ): Promise<void> {
    this.budgetUpdates.push({ campaignId, cents: dailyBudgetCents });
    return Promise.resolve();
  }

  fetchLeadSubmission(_accessToken: string, leadgenId: string): Promise<FacebookLeadSubmission> {
    this.fetchedLeads.push(leadgenId);
    if (this.failedLeadFetches.has(leadgenId)) {
      return Promise.reject(new Error('Graph API unavailable'));
    }

    const submission = this.submissions.get(leadgenId);
    if (submission === undefined) {
      return Promise.reject(new Error(`No submission configured for ${leadgenId}`));
    }
    return Promise.resolve(submission);
  }

  parseLeadWebhook(): readonly FacebookLeadNotification[] {
    return this.notifications;
  }

  verifySubscriptionChallenge(input: FacebookWebhookChallengeInput): string {
    return input.challenge ?? '';
  }
}

interface ServiceHarness {
  readonly service: DefaultDiscoveryService;
  readonly repository: InMemoryDiscoveryRepository;
  readonly gateway: FakeFacebookGateway;
  readonly cipher: AesGcmTokenCipher;
  readonly events: DomainEvent[];
}

function buildService(
  tenantStatus: 'verified' | 'inactive' | 'unknown' = 'verified',
): ServiceHarness {
  const repository = new InMemoryDiscoveryRepository();
  const gateway = new FakeFacebookGateway();
  const { bus, events } = createEventBus();
  const cipher = AesGcmTokenCipher.fromBase64Key(TEST_KEY);
  const service = new DefaultDiscoveryService(
    repository,
    gateway,
    cipher,
    createTenantVerification(tenantStatus),
    bus,
    createLogger(),
  );

  return { service, repository, gateway, cipher, events };
}

function seedConnection(
  repository: InMemoryDiscoveryRepository,
  cipher: AesGcmTokenCipher,
  overrides: Partial<ConnectAdAccountInput> = {},
): Promise<AdAccountConnection> {
  return repository.saveAdAccount(
    AdAccountConnection.connect(
      connectionInput({
        credential: cipher.encrypt('page-access-token'),
        ...overrides,
      }),
    ),
  );
}

class FakeFacebookTransport implements FacebookGraphTransport {
  readonly requests: FacebookGraphRequest[] = [];
  private readonly responses: Map<string, unknown[]>;

  constructor(responses: Readonly<Record<string, readonly unknown[]>>) {
    this.responses = new Map(Object.entries(responses).map(([key, value]) => [key, [...value]]));
  }

  request<Response>(request: FacebookGraphRequest): Promise<Response> {
    this.requests.push(request);
    const queue = this.responses.get(`${request.method} ${request.path}`);
    const value = queue?.shift();
    if (value === undefined) {
      return Promise.reject(new Error(`No stub for ${request.method} ${request.path}`));
    }
    return Promise.resolve(value as Response);
  }
}

function createAdapter(responses: Readonly<Record<string, readonly unknown[]>> = {}): {
  adapter: FacebookMarketingAdapter;
  transport: FakeFacebookTransport;
} {
  const transport = new FakeFacebookTransport(responses);
  const adapter = new FacebookMarketingAdapter({
    appId: 'app-123',
    appSecret: APP_SECRET,
    webhookVerifyToken: VERIFY_TOKEN,
    graphBaseUrl: 'https://graph.facebook.com',
    apiVersion: 'v21.0',
    transport,
  });

  return { adapter, transport };
}

function sign(body: string): string {
  return `sha256=${createHmac('sha256', APP_SECRET).update(body).digest('hex')}`;
}

describe('Lead aggregate', () => {
  it('requires at least one usable contact channel', () => {
    expectAppError(
      () => createLead({ contact: { fullName: 'Sam Taylor' } }),
      'INVALID_LEAD_CONTACT',
    );
  });

  it('normalizes contact details and derives hot warmth', () => {
    const lead = createLead();

    expect(lead.email).toBe('sam@example.com');
    expect(lead.phone).toBe('+447700900123');
    expect(lead.postcode).toBe('SW1A 1AA');
    expect(lead.fullName).toBe('Sam Taylor');
    expect(lead.status).toBe('new');
    expect(lead.warmth).toBe('hot');
    expect(lead.isContactable()).toBe(true);
  });

  it('derives cool warmth for an email-only lead and warm for a phone number', () => {
    const emailOnly = createLead({
      contact: { email: 'sam@example.com' },
      form: {},
    });
    expect(emailOnly.warmth).toBe('cool');

    const phoneOnly = createLead({
      contact: { phone: '+447700900123' },
      form: {},
    });
    expect(phoneOnly.warmth).toBe('warm');
  });

  it('rejects malformed contact details at the domain boundary', () => {
    expectAppError(
      () => createLead({ contact: { email: 'not-an-email' } }),
      'INVALID_LEAD_CONTACT',
    );
    expectAppError(() => createLead({ contact: { phone: '12345' } }), 'INVALID_LEAD_CONTACT');
    expectAppError(
      () => createLead({ contact: { email: 'sam@example.com', postcode: 'ZZZZZ' } }),
      'INVALID_LEAD_CONTACT',
    );
  });

  it('follows the status machine and treats archived as terminal', () => {
    const qualified = createLead().qualify();
    expect(qualified.status).toBe('qualified');

    const converted = qualified.convert();
    expect(converted.status).toBe('converted');
    expectAppError(() => converted.disqualify(), 'INVALID_LEAD_TRANSITION');

    const archived = converted.archive();
    expect(archived.isTerminal()).toBe(true);
    expect(archived.archive()).toBe(archived);
    expectAppError(() => archived.qualify(), 'LEAD_ARCHIVED');
  });

  it('warms a qualified lead and cools a disqualified one', () => {
    const cool = createLead({ contact: { email: 'sam@example.com' }, form: {} });
    expect(cool.qualify().warmth).toBe('warm');
    expect(cool.disqualify().warmth).toBe('cold');
  });

  it('rejects corrupt persisted rows', () => {
    const snapshot = createLead().toSnapshot();
    expectAppError(
      () => Lead.reconstitute({ ...snapshot, email: null, phone: null }),
      'LEAD_DATA_CORRUPT',
    );
    expectAppError(
      () => Lead.reconstitute({ ...snapshot, status: 'unknown' as LeadSnapshot['status'] }),
      'LEAD_DATA_CORRUPT',
    );
  });
});

describe('AdAccountConnection aggregate', () => {
  it('tracks usability, revocation and credential refresh', () => {
    const connection = AdAccountConnection.connect(connectionInput());
    expect(connection.isUsable(CHECKED_AT)).toBe(true);

    const expired = AdAccountConnection.connect(
      connectionInput({ tokenExpiresAt: new Date('2025-12-31T00:00:00.000Z') }),
    );
    expect(expired.isExpired(CHECKED_AT)).toBe(true);
    expect(expired.isUsable(CHECKED_AT)).toBe(false);

    const revoked = connection.revoke();
    expect(revoked.status).toBe('revoked');
    expect(revoked.isUsable(CHECKED_AT)).toBe(false);

    const refreshed = revoked.refreshCredential({
      accountName: 'Loft Ads',
      pageId: PAGE_ID,
      currency: 'GBP',
      timezone: 'Europe/London',
      credential: 'rotated-token',
      tokenExpiresAt: new Date('2027-06-01T00:00:00.000Z'),
      now: NOW,
    });
    expect(refreshed.status).toBe('active');
    expect(refreshed.credential).toBe('rotated-token');
    expect(refreshed.isUsable(NOW)).toBe(true);
  });

  it('validates account identity fields', () => {
    expectAppError(
      () => AdAccountConnection.connect(connectionInput({ externalAccountId: 'act_12' })),
      'INVALID_AD_ACCOUNT',
    );
    expectAppError(
      () => AdAccountConnection.connect(connectionInput({ currency: 'POUNDS' })),
      'INVALID_AD_ACCOUNT',
    );
    expectAppError(
      () => AdAccountConnection.connect(connectionInput({ timezone: 'Europe London' })),
      'INVALID_AD_ACCOUNT',
    );
    expectAppError(
      () => AdAccountConnection.connect(connectionInput({ pageId: 'not-a-page' })),
      'INVALID_AD_ACCOUNT',
    );
  });
});

describe('CampaignMetrics', () => {
  it('validates daily budget bounds before persisting', () => {
    const campaign = createCampaign();
    expect(campaign.changeDailyBudget(7_500, NOW).dailyBudgetCents).toBe(7_500);

    expectAppError(() => campaign.changeDailyBudget(0, NOW), 'INVALID_CAMPAIGN_BUDGET');
    expectAppError(() => campaign.changeDailyBudget(100_000_001, NOW), 'INVALID_CAMPAIGN_BUDGET');
  });

  it('refuses to edit archived campaigns and rejects corrupt metrics', () => {
    const archived = createCampaign({ status: 'archived' });
    expectAppError(() => archived.changeDailyBudget(7_500, NOW), 'CAMPAIGN_ARCHIVED');

    expectAppError(
      () => CampaignMetrics.reconstitute(campaignSnapshot({ spendCents: -1 })),
      'CAMPAIGN_DATA_CORRUPT',
    );
  });
});

describe('DiscoveryService ad account use cases', () => {
  it('connects an account through the gateway and stores only ciphertext', async () => {
    const { service, repository, gateway, cipher, events } = buildService();

    const summary = await service.connectAdAccount(TENANT_ID, {
      code: 'oauth-code',
      redirectUri: 'https://app.example.com/integrations/facebook/callback',
      pageId: PAGE_ID,
    });

    expect(summary).toMatchObject({
      tenantId: TENANT_ID,
      externalAccountId: EXTERNAL_ACCOUNT_ID,
      status: 'active',
      pageId: PAGE_ID,
      currency: 'GBP',
    });
    expect(gateway.exchanged).toEqual([
      {
        code: 'oauth-code',
        redirectUri: 'https://app.example.com/integrations/facebook/callback',
      },
    ]);

    const stored = requireDefined(
      await repository.findAdAccountByExternalId(TENANT_ID, EXTERNAL_ACCOUNT_ID),
    );
    expect(stored.credential).not.toBe(gateway.accessToken);
    expect(stored.credential.startsWith('v1:')).toBe(true);
    expect(cipher.decrypt(stored.credential)).toBe(gateway.accessToken);
    expect(events.map((event) => event.type)).toContain(DISCOVERY_EVENT_TYPES.adAccountConnected);
  });

  it('refreshes an existing connection instead of duplicating it', async () => {
    const { service, repository, gateway, cipher } = buildService();
    const original = await seedConnection(repository, cipher);

    const summary = await service.connectAdAccount(TENANT_ID, {
      code: 'new-code',
      redirectUri: 'https://app.example.com/callback',
    });

    expect(summary.id).toBe(original.id);
    expect(await repository.listAdAccounts(TENANT_ID)).toHaveLength(1);
    const stored = requireDefined(
      await repository.findAdAccountByExternalId(TENANT_ID, EXTERNAL_ACCOUNT_ID),
    );
    expect(cipher.decrypt(stored.credential)).toBe(gateway.accessToken);
  });

  it('refuses mutations for inactive and unknown tenants', async () => {
    const inactive = buildService('inactive');
    await expect(
      inactive.service.connectAdAccount(TENANT_ID, {
        code: 'code',
        redirectUri: 'https://app.example.com/callback',
      }),
    ).rejects.toMatchObject({ code: 'TENANT_NOT_ELIGIBLE', statusCode: 409 });

    const unknown = buildService('unknown');
    await expect(unknown.service.listAdAccounts(TENANT_ID)).rejects.toMatchObject({
      code: 'TENANT_NOT_FOUND',
      statusCode: 404,
    });
  });

  it('disconnects an ad account by revoking it', async () => {
    const { service, repository, cipher, events } = buildService();
    await seedConnection(repository, cipher);

    const summary = await service.disconnectAdAccount(TENANT_ID, EXTERNAL_ACCOUNT_ID);

    expect(summary.status).toBe('revoked');
    expect(events.map((event) => event.type)).toContain(
      DISCOVERY_EVENT_TYPES.adAccountDisconnected,
    );
  });
});

describe('DiscoveryService campaign use cases', () => {
  it('syncs campaigns, persists the projection and marks the account synced', async () => {
    const { service, repository, gateway, cipher, events } = buildService();
    await seedConnection(repository, cipher);
    gateway.campaigns = [campaignSummary()];

    const result = await service.syncCampaigns(TENANT_ID);

    expect(result).toMatchObject({ syncedCampaigns: 1 });
    const campaigns = await service.listCampaigns(TENANT_ID);
    expect(campaigns).toHaveLength(1);
    expect(campaigns[0]).toMatchObject({
      externalCampaignId: CAMPAIGN_ID,
      spendCents: 12_345,
      leads: 7,
    });

    const connection = requireDefined(await repository.findAdAccountByTenantId(TENANT_ID));
    expect(connection.lastSyncedAt).toBeInstanceOf(Date);
    expect(events.map((event) => event.type)).toContain(DISCOVERY_EVENT_TYPES.campaignsSynced);
  });

  it('requires reauthentication when the stored credential has expired', async () => {
    const { service, repository, cipher } = buildService();
    await seedConnection(repository, cipher, {
      tokenExpiresAt: new Date('2020-01-01T00:00:00.000Z'),
    });

    await expect(service.syncCampaigns(TENANT_ID)).rejects.toMatchObject({
      code: 'AD_ACCOUNT_REQUIRES_REAUTH',
      statusCode: 409,
    });
  });

  it('validates the budget, calls the provider, then updates the cache', async () => {
    const { service, repository, gateway, cipher } = buildService();
    await seedConnection(repository, cipher);
    await repository.saveCampaignMetrics([createCampaign()]);

    await expect(service.updateCampaignBudget(TENANT_ID, CAMPAIGN_ID, 0)).rejects.toMatchObject({
      code: 'INVALID_CAMPAIGN_BUDGET',
    });
    expect(gateway.budgetUpdates).toHaveLength(0);

    const updated = await service.updateCampaignBudget(TENANT_ID, CAMPAIGN_ID, 7_500);

    expect(updated.dailyBudgetCents).toBe(7_500);
    expect(gateway.budgetUpdates).toEqual([{ campaignId: CAMPAIGN_ID, cents: 7_500 }]);
    const stored = requireDefined(
      await repository.findCampaignByExternalId(TENANT_ID, CAMPAIGN_ID),
    );
    expect(stored.dailyBudgetCents).toBe(7_500);
  });

  it('rejects unknown campaigns', async () => {
    const { service, repository, cipher } = buildService();
    await seedConnection(repository, cipher);

    await expect(
      service.updateCampaignBudget(TENANT_ID, 'does-not-exist', 7_500),
    ).rejects.toMatchObject({ code: 'CAMPAIGN_NOT_FOUND', statusCode: 404 });
  });
});

describe('DiscoveryService lead ingestion', () => {
  it('ingests a webhook lead and writes exactly one outbox event', async () => {
    const { service, repository, gateway, cipher, events } = buildService();
    await seedConnection(repository, cipher);
    gateway.notifications = [leadNotification()];
    gateway.submissions.set(LEADGEN_ID, leadSubmission());

    const result = await service.ingestLeadWebhook(Buffer.from('{}'), 'sha256=signature');

    expect(result).toEqual({
      status: 'processed',
      received: 1,
      ingested: 1,
      duplicates: 0,
      ignored: 0,
      failed: 0,
    });

    const leads = await service.listLeads(TENANT_ID);
    expect(leads).toHaveLength(1);
    expect(leads[0]).toMatchObject({
      externalLeadId: LEADGEN_ID,
      email: 'sam@example.com',
      phone: '+447700900123',
      status: 'new',
      warmth: 'hot',
      formId: 'form-1',
      campaignId: CAMPAIGN_ID,
    });

    expect(repository.outboxEvents).toHaveLength(1);
    expect(repository.outboxEvents[0]).toMatchObject({
      eventType: DISCOVERY_EVENT_TYPES.leadCaptured,
      payload: { leadId: leads[0]?.id, tenantId: TENANT_ID, warmth: 'hot' },
    });
    // Lead handoff is durable via the outbox, not the in-process bus.
    expect(events).toEqual([]);
  });

  it('deduplicates redelivered leads without calling the Graph API twice', async () => {
    const { service, repository, gateway, cipher } = buildService();
    await seedConnection(repository, cipher);
    gateway.notifications = [leadNotification()];
    gateway.submissions.set(LEADGEN_ID, leadSubmission());

    await service.ingestLeadWebhook(Buffer.from('{}'), 'signature');
    const duplicate = await service.ingestLeadWebhook(Buffer.from('{}'), 'signature');

    expect(duplicate).toMatchObject({
      status: 'duplicate',
      received: 1,
      ingested: 0,
      duplicates: 1,
    });
    expect(repository.leads.size).toBe(1);
    expect(repository.outboxEvents).toHaveLength(1);
    expect(gateway.fetchedLeads).toEqual([LEADGEN_ID]);
  });

  it('ignores leads for unknown pages and inactive tenants', async () => {
    const unknownPage = buildService();
    await seedConnection(unknownPage.repository, unknownPage.cipher);
    unknownPage.gateway.notifications = [leadNotification({ pageId: '999999999' })];

    await expect(
      unknownPage.service.ingestLeadWebhook(Buffer.from('{}'), 'signature'),
    ).resolves.toMatchObject({ status: 'ignored', ignored: 1, ingested: 0 });
    expect(unknownPage.gateway.fetchedLeads).toEqual([]);

    const inactive = buildService('inactive');
    await seedConnection(inactive.repository, inactive.cipher);
    inactive.gateway.notifications = [leadNotification()];

    await expect(
      inactive.service.ingestLeadWebhook(Buffer.from('{}'), 'signature'),
    ).resolves.toMatchObject({ status: 'ignored', ignored: 1 });
  });

  it('skips a form that has no email or phone instead of retrying forever', async () => {
    const { service, repository, gateway, cipher } = buildService();
    await seedConnection(repository, cipher);
    gateway.notifications = [leadNotification()];
    gateway.submissions.set(LEADGEN_ID, leadSubmission({ email: null, phone: null }));

    const result = await service.ingestLeadWebhook(Buffer.from('{}'), 'signature');

    expect(result).toMatchObject({ status: 'ignored', ignored: 1, failed: 0 });
    expect(repository.leads.size).toBe(0);
    expect(repository.outboxEvents).toEqual([]);
  });

  it('reports partial batches and fails the delivery when nothing was accepted', async () => {
    const partial = buildService();
    await seedConnection(partial.repository, partial.cipher);
    partial.gateway.notifications = [
      leadNotification(),
      leadNotification({ leadgenId: 'leadgen-200' }),
    ];
    partial.gateway.submissions.set(LEADGEN_ID, leadSubmission());
    partial.gateway.failedLeadFetches.add('leadgen-200');

    await expect(
      partial.service.ingestLeadWebhook(Buffer.from('{}'), 'signature'),
    ).resolves.toMatchObject({
      status: 'partial',
      ingested: 1,
      failed: 1,
      received: 2,
    });

    const failing = buildService();
    await seedConnection(failing.repository, failing.cipher);
    failing.gateway.notifications = [leadNotification()];
    failing.gateway.failedLeadFetches.add(LEADGEN_ID);

    await expect(failing.service.ingestLeadWebhook(Buffer.from('{}'), 'signature')).rejects.toThrow(
      'Graph API unavailable',
    );
  });
});

describe('FacebookMarketingAdapter', () => {
  it('completes the subscription challenge only for the configured token', () => {
    const { adapter } = createAdapter();

    expect(
      adapter.verifySubscriptionChallenge({
        mode: 'subscribe',
        token: VERIFY_TOKEN,
        challenge: 'challenge-123',
      }),
    ).toBe('challenge-123');

    expectAppError(
      () =>
        adapter.verifySubscriptionChallenge({
          mode: 'subscribe',
          token: 'wrong-token',
          challenge: 'challenge-123',
        }),
      'INVALID_WEBHOOK_VERIFY_TOKEN',
    );
    expectAppError(
      () =>
        adapter.verifySubscriptionChallenge({
          mode: 'unsubscribe',
          token: VERIFY_TOKEN,
          challenge: 'challenge-123',
        }),
      'INVALID_WEBHOOK_MODE',
    );
  });

  it('verifies the HMAC signature and parses leadgen notifications', () => {
    const { adapter } = createAdapter();
    const body = JSON.stringify({
      object: 'page',
      entry: [
        {
          id: PAGE_ID,
          time: 1_767_000_000,
          changes: [
            {
              field: 'leadgen',
              value: {
                leadgen_id: LEADGEN_ID,
                page_id: PAGE_ID,
                form_id: 'form-1',
                created_time: 1_767_000_000,
                ad_id: 'ad-1',
                campaign_id: CAMPAIGN_ID,
              },
            },
          ],
        },
      ],
    });

    const notifications = adapter.parseLeadWebhook(Buffer.from(body), sign(body));

    expect(notifications).toHaveLength(1);
    expect(notifications[0]).toMatchObject({
      leadgenId: LEADGEN_ID,
      pageId: PAGE_ID,
      formId: 'form-1',
      adId: 'ad-1',
      campaignId: CAMPAIGN_ID,
    });
    expect(notifications[0]?.createdTime.toISOString()).toBe(
      new Date(1_767_000_000 * 1_000).toISOString(),
    );
  });

  it('rejects missing, malformed and tampered signatures', () => {
    const { adapter } = createAdapter();
    const body = JSON.stringify({ object: 'page', entry: [] });

    expectAppError(
      () => adapter.parseLeadWebhook(Buffer.from(body), undefined),
      'MISSING_WEBHOOK_SIGNATURE',
    );
    expectAppError(
      () => adapter.parseLeadWebhook(Buffer.from(body), 'not-a-signature'),
      'INVALID_WEBHOOK_SIGNATURE',
    );
    expectAppError(
      () => adapter.parseLeadWebhook(Buffer.from(`${body} `), sign(body)),
      'INVALID_WEBHOOK_SIGNATURE',
    );
  });

  it('exchanges the OAuth code for a long-lived token', async () => {
    const { adapter, transport } = createAdapter({
      'GET /v21.0/oauth/access_token': [
        { access_token: 'short-lived' },
        { access_token: 'long-lived', expires_in: 5_184_000 },
      ],
    });

    const credential = await adapter.exchangeCredential({
      code: 'oauth-code',
      redirectUri: 'https://app.example.com/callback',
    });

    expect(credential.accessToken).toBe('long-lived');
    expect(credential.expiresAt?.getTime()).toBeGreaterThan(Date.now());
    expect(transport.requests[1]?.params).toMatchObject({
      grant_type: 'fb_exchange_token',
      fb_exchange_token: 'short-lived',
    });
  });

  it('resolves the first ad account and normalizes its currency', async () => {
    const { adapter } = createAdapter({
      'GET /v21.0/me/adaccounts': [
        {
          data: [
            {
              id: 'act_1234567890',
              name: ' Loft Ads ',
              currency: 'gbp',
              timezone_name: 'Europe/London',
            },
          ],
        },
      ],
    });

    await expect(adapter.fetchAdAccount('page-token')).resolves.toEqual({
      externalAccountId: 'act_1234567890',
      accountName: 'Loft Ads',
      currency: 'GBP',
      timezone: 'Europe/London',
    });
  });

  it('normalizes campaign budgets and insights', async () => {
    const { adapter } = createAdapter({
      'GET /v21.0/act_1234567890/campaigns': [
        {
          data: [
            {
              id: CAMPAIGN_ID,
              name: 'Loft Leads',
              status: 'PAUSED',
              objective: 'OUTCOME_LEADS',
              daily_budget: '5000',
              lifetime_budget: '200000',
              insights: {
                data: [
                  {
                    spend: '123.45',
                    impressions: '10000',
                    clicks: '250',
                    actions: [{ action_type: 'lead', value: '7' }],
                  },
                ],
              },
            },
          ],
        },
      ],
    });

    const campaigns = await adapter.fetchCampaigns('page-token', EXTERNAL_ACCOUNT_ID);

    expect(campaigns).toEqual([
      {
        externalCampaignId: CAMPAIGN_ID,
        name: 'Loft Leads',
        status: 'paused',
        objective: 'OUTCOME_LEADS',
        dailyBudgetCents: 5_000,
        lifetimeBudgetCents: 200_000,
        spendCents: 12_345,
        impressions: 10_000,
        clicks: 250,
        leads: 7,
      },
    ]);
  });

  it('updates a campaign budget with an appsecret_proof', async () => {
    const { adapter, transport } = createAdapter({
      'POST /v21.0/987654321': [{ success: true }],
    });

    await adapter.updateCampaignDailyBudget('page-token', CAMPAIGN_ID, 7_500);

    const post = transport.requests.find((entry) => entry.method === 'POST');
    expect(post?.body).toMatchObject({
      daily_budget: '7500',
      access_token: 'page-token',
    });
    expect(post?.body?.appsecret_proof).toBe(
      createHmac('sha256', APP_SECRET).update('page-token').digest('hex'),
    );
  });

  it('maps Facebook lead form fields onto the canonical submission', async () => {
    const { adapter } = createAdapter({
      'GET /v21.0/leadgen-100': [
        {
          id: LEADGEN_ID,
          created_time: '2026-01-02T10:00:00+0000',
          form_id: 'form-1',
          ad_id: 'ad-1',
          campaign_id: CAMPAIGN_ID,
          field_data: [
            { name: 'full_name', values: ['Sam Taylor'] },
            { name: 'email', values: ['Sam@Example.com'] },
            { name: 'phone_number', values: ['+44 7700 900123'] },
            { name: 'postcode', values: ['sw1a1aa'] },
            { name: 'property_type', values: ['Loft conversion'] },
            { name: 'message', values: ['Please call me'] },
          ],
        },
      ],
    });

    const submission = await adapter.fetchLeadSubmission('page-token', LEADGEN_ID);

    expect(submission).toMatchObject({
      leadgenId: LEADGEN_ID,
      formId: 'form-1',
      campaignId: CAMPAIGN_ID,
      adId: 'ad-1',
      fullName: 'Sam Taylor',
      email: 'Sam@Example.com',
      phone: '+44 7700 900123',
      postcode: 'sw1a1aa',
      propertyType: 'Loft conversion',
      message: 'Please call me',
    });
    expect(submission.fieldValues).toMatchObject({ full_name: 'Sam Taylor' });
  });
});

describe('AesGcmTokenCipher', () => {
  it('round-trips credentials and detects tampering', () => {
    const cipher = AesGcmTokenCipher.fromBase64Key(TEST_KEY);
    const sealed = cipher.encrypt('page-access-token');

    expect(sealed.startsWith('v1:')).toBe(true);
    expect(cipher.decrypt(sealed)).toBe('page-access-token');

    const [version, iv, tag, data] = sealed.split(':');
    // Flip a high-order bit of the ciphertext: every bit of a ciphertext byte is
    // significant, unlike the padding bits at the end of a base64 tag.
    const tamperedData = `${data?.startsWith('A') ? 'B' : 'A'}${data?.slice(1)}`;
    expectAppError(
      () => cipher.decrypt(`${version}:${iv}:${tag}:${tamperedData}`),
      'CREDENTIAL_UNREADABLE',
    );
  });

  it('fails closed when no encryption key is configured', () => {
    const cipher = AesGcmTokenCipher.fromBase64Key(undefined);

    expect(cipher.configured).toBe(false);
    expectAppError(() => cipher.encrypt('token'), 'DISCOVERY_VAULT_NOT_CONFIGURED');
  });
});

describe('discovery HTTP adapter', () => {
  function createApplication(service: DefaultDiscoveryService) {
    const app = express();
    app.use(
      express.json({
        verify: (request, _response, buffer) => {
          request.rawBody = Buffer.from(buffer);
        },
      }),
    );
    app.use(withTestPrincipal(TENANT_ID));
    app.use('/discovery', createDiscoveryRouter(service));
    app.use(createErrorHandler(createLogger()));
    return app;
  }

  it('serves the module status probe', async () => {
    const { service } = buildService();
    const response = await request(createApplication(service)).get('/discovery/status');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ module: 'discovery', status: 'loaded' });
  });

  it('completes the Facebook webhook verification handshake', async () => {
    const { service } = buildService();
    const response = await request(createApplication(service))
      .get('/discovery/webhook/facebook')
      .query({
        'hub.mode': 'subscribe',
        'hub.verify_token': VERIFY_TOKEN,
        'hub.challenge': 'challenge-123',
      });

    // The fake gateway echoes the challenge; signature/config behaviour is
    // covered against the real adapter above.
    expect(response.status).toBe(200);
    expect(response.text).toBe('challenge-123');
  });

  it('returns 502 when a delivery is only partially processed', async () => {
    const { service, repository, gateway, cipher } = buildService();
    await seedConnection(repository, cipher);
    gateway.notifications = [leadNotification(), leadNotification({ leadgenId: 'leadgen-200' })];
    gateway.submissions.set(LEADGEN_ID, leadSubmission());
    gateway.failedLeadFetches.add('leadgen-200');

    const response = await request(createApplication(service))
      .post('/discovery/webhook/facebook')
      .set('content-type', 'application/json')
      .send('{}');

    expect(response.status).toBe(502);
    expect(response.body).toMatchObject({ code: 'FACEBOOK_WEBHOOK_PARTIAL_FAILURE' });
  });

  it('rejects a webhook without a signature and accepts a signed delivery', async () => {
    const repository = new InMemoryDiscoveryRepository();
    const cipher = AesGcmTokenCipher.fromBase64Key(TEST_KEY);
    await seedConnection(repository, cipher);
    const { bus } = createEventBus();
    const { adapter } = createAdapter({
      'GET /v21.0/leadgen-100': [
        {
          id: LEADGEN_ID,
          created_time: '2026-01-02T10:00:00+0000',
          form_id: 'form-1',
          campaign_id: CAMPAIGN_ID,
          ad_id: 'ad-1',
          field_data: [
            { name: 'full_name', values: ['Sam Taylor'] },
            { name: 'email', values: ['sam@example.com'] },
            { name: 'phone_number', values: ['+44 7700 900123'] },
          ],
        },
      ],
    });
    const service = new DefaultDiscoveryService(
      repository,
      adapter,
      cipher,
      createTenantVerification('verified'),
      bus,
      createLogger(),
    );
    const app = createApplication(service);

    const unsigned = await request(app)
      .post('/discovery/webhook/facebook')
      .set('content-type', 'application/json')
      .send('{"object":"page","entry":[]}');
    expect(unsigned.status).toBe(400);
    expect(unsigned.body).toMatchObject({ code: 'MISSING_WEBHOOK_SIGNATURE' });

    const payload = JSON.stringify({
      object: 'page',
      entry: [
        {
          id: PAGE_ID,
          time: 1_767_000_000,
          changes: [
            {
              field: 'leadgen',
              value: {
                leadgen_id: LEADGEN_ID,
                page_id: PAGE_ID,
                form_id: 'form-1',
                created_time: 1_767_000_000,
              },
            },
          ],
        },
      ],
    });

    const signed = await request(app)
      .post('/discovery/webhook/facebook')
      .set('content-type', 'application/json')
      .set('x-hub-signature-256', sign(payload))
      .send(payload);

    expect(signed.status).toBe(200);
    expect(signed.body).toMatchObject({
      acknowledged: true,
      status: 'processed',
      ingested: 1,
    });
    expect(repository.outboxEvents).toHaveLength(1);
  });
});

describe('DiscoveryModule', () => {
  it('implements the AppModule contract and lifecycle health', () => {
    const module = new DiscoveryModule(createContext(), {
      tenantVerification: createTenantVerification('verified'),
      facebook: {},
    });

    expect(module.name).toBe('discovery');
    expect(module.mountPath).toBe('/discovery');
    expect(module.register()).toBe(module.router);
    expect(module.health().status).toBe('degraded');

    module.start();
    expect(module.health()).toMatchObject({
      status: 'up',
      details: {
        schema: 'discovery',
        providerConfigured: false,
        webhookConfigured: false,
        vaultConfigured: false,
      },
    });

    module.stop();
    expect(module.health().status).toBe('degraded');
  });

  it('reports the injected Facebook configuration', () => {
    const module = new DiscoveryModule(createContext(), {
      tenantVerification: createTenantVerification('verified'),
      facebook: {
        appId: 'app-123',
        appSecret: APP_SECRET,
        webhookVerifyToken: VERIFY_TOKEN,
        tokenEncryptionKey: TEST_KEY,
      },
    });

    module.start();

    expect(module.health()).toMatchObject({
      status: 'up',
      details: {
        providerConfigured: true,
        webhookConfigured: true,
        vaultConfigured: true,
      },
    });
  });
});

describe('module registry', () => {
  it('composes discovery with tenant verification in canonical order', () => {
    const context = createContext();

    expect(createModules(context).map((module) => module.name)).toEqual([
      'tenant',
      'billing',
      'discovery',
      'ai-engine',
      'outreach',
      'crm',
    ]);
    expect(() => createModules(context, ['discovery'])).toThrow(/requires the tenant module/);
  });
});
