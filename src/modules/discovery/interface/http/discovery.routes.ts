import { createHash } from 'node:crypto';
import { Router, type Request } from 'express';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import {
  AppError,
  PERMISSIONS,
  authenticatedTenantId,
  permitAllGuards,
  type RequestAuthorizationGuards,
} from '../../../../shared/index.js';
import type {
  AdAccountSummary,
  CampaignSummary,
  ConnectAdAccountRequest,
  DiscoveryService,
  LeadSummary,
  MarketingCampaignSummary,
} from '../../application/discovery-service.js';
import { MAX_DAILY_BUDGET_CENTS, MIN_DAILY_BUDGET_CENTS } from '../../domain/campaign-metrics.js';
import { LEAD_TIMELINES, LOFT_TYPES } from '../../domain/lead.js';

const ExternalAccountIdSchema = z.string().regex(/^act_[0-9]{5,32}$/);
const PageIdSchema = z.string().regex(/^[0-9]{5,32}$/);
const CampaignIdSchema = z.string().min(1).max(100);
const EmailSchema = z
  .string()
  .trim()
  .max(254)
  .regex(/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/, 'must be a valid email address');

const ConnectAdAccountBody = z
  .object({
    code: z.string().min(1).max(4_096),
    redirectUri: z.string().url().max(2_048),
    externalAccountId: ExternalAccountIdSchema.optional(),
    pageId: PageIdSchema.optional(),
  })
  .strict();

const SyncCampaignsBody = z
  .object({
    externalAccountId: ExternalAccountIdSchema.optional(),
  })
  .strict();

const UpdateBudgetBody = z
  .object({
    dailyBudgetCents: z.number().int().min(MIN_DAILY_BUDGET_CENTS).max(MAX_DAILY_BUDGET_CENTS),
  })
  .strict();

const ListQuery = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).optional(),
  })
  .strict();

const MarketingCampaignBody = z
  .object({
    name: z.string().trim().min(1).max(160),
    publicKey: z
      .string()
      .trim()
      .min(2)
      .max(64)
      .regex(/^[a-z0-9](?:[a-z0-9_-]{0,62}[a-z0-9])?$/, 'must be a lowercase handle'),
    channel: z.enum(['facebook', 'google', 'website', 'referral', 'other']).optional(),
    externalCampaignId: z.string().trim().min(1).max(100).optional(),
    utmSource: z.string().trim().min(1).max(100).optional(),
    utmMedium: z.string().trim().min(1).max(100).optional(),
    utmCampaign: z.string().trim().min(1).max(120).optional(),
    landingPage: z.string().trim().url().max(2_048).optional(),
  })
  .strict();

/**
 * Homeowner enquiry body.
 *
 * `consent` is a literal `true`: an enquiry without explicit consent is a
 * validation failure, not a business decision. `website` is the honeypot.
 */
const PublicLeadBody = z
  .object({
    tenant: z.string().trim().min(1).max(63),
    campaignKey: z.string().trim().min(1).max(100).optional(),
    formKey: z.string().trim().min(1).max(100).optional(),
    fullName: z.string().trim().min(1).max(160).optional(),
    email: EmailSchema.optional(),
    phone: z.string().trim().min(1).max(32).optional(),
    postcode: z.string().trim().min(1).max(10).optional(),
    propertyType: z.string().trim().min(1).max(80).optional(),
    loftType: z.enum(LOFT_TYPES).optional(),
    bedrooms: z.number().int().min(1).max(20).optional(),
    timeline: z.enum(LEAD_TIMELINES).optional(),
    budgetCents: z.number().int().min(0).max(100_000_000).optional(),
    message: z.string().trim().min(1).max(2_000).optional(),
    consent: z.literal(true),
    consentVersion: z.string().trim().min(1).max(40),
    marketingOptIn: z.boolean().optional(),
    utm: z
      .object({
        source: z.string().trim().min(1).max(100).optional(),
        medium: z.string().trim().min(1).max(100).optional(),
        campaign: z.string().trim().min(1).max(120).optional(),
        term: z.string().trim().min(1).max(120).optional(),
        content: z.string().trim().min(1).max(120).optional(),
      })
      .strict()
      .optional(),
    landingPage: z.string().trim().max(2_048).optional(),
    referrer: z.string().trim().max(2_048).optional(),
    website: z.string().max(0).optional(),
  })
  .strict();

export interface DiscoveryRouterOptions {
  /**
   * Optional pepper used to pseudonymise the enquiry IP. Without it no IP is
   * stored at all rather than persisting a raw address.
   */
  readonly intakeHashSalt?: string;
}

function parseExternalAccountId(value: unknown): string {
  const parsed = ExternalAccountIdSchema.safeParse(typeof value === 'string' ? value : undefined);
  if (!parsed.success) {
    throw new AppError('externalAccountId must look like act_1234567890', {
      statusCode: 400,
      code: 'INVALID_AD_ACCOUNT',
      details: { field: 'externalAccountId' },
    });
  }
  return parsed.data;
}

function parseCampaignId(value: unknown): string {
  const parsed = CampaignIdSchema.safeParse(typeof value === 'string' ? value : undefined);
  if (!parsed.success) {
    throw new AppError('externalCampaignId must be between 1 and 100 characters', {
      statusCode: 400,
      code: 'INVALID_CAMPAIGN_ID',
      details: { field: 'externalCampaignId' },
    });
  }
  return parsed.data;
}

function queryString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/**
 * Normalises a UK homeowner phone number to E.164 so the lead aggregate's
 * international-number rule does not reject a perfectly valid local entry.
 */
function normalizePhoneInput(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }

  let compact = value.replace(/[\s().-]/g, '').trim();
  if (compact.startsWith('00')) {
    compact = `+${compact.slice(2)}`;
  } else if (/^0\d{9,10}$/.test(compact)) {
    compact = `+44${compact.slice(1)}`;
  }
  return compact;
}

function hashIp(request: Request, salt: string | undefined): string | undefined {
  if (salt === undefined || salt.length === 0) {
    return undefined;
  }
  const address = request.ip;
  if (address === undefined || address.length === 0) {
    return undefined;
  }
  return createHash('sha256').update(`${salt}:${address}`).digest('hex');
}

function serializeAdAccount(account: AdAccountSummary): Record<string, unknown> {
  return {
    id: account.id,
    tenantId: account.tenantId,
    provider: account.provider,
    externalAccountId: account.externalAccountId,
    accountName: account.accountName,
    pageId: account.pageId,
    currency: account.currency,
    timezone: account.timezone,
    status: account.status,
    tokenExpiresAt: account.tokenExpiresAt?.toISOString() ?? null,
    lastSyncedAt: account.lastSyncedAt?.toISOString() ?? null,
    createdAt: account.createdAt.toISOString(),
    updatedAt: account.updatedAt.toISOString(),
  };
}

function serializeCampaign(campaign: CampaignSummary): Record<string, unknown> {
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
    syncedAt: campaign.syncedAt.toISOString(),
  };
}

function serializeMarketingCampaign(campaign: MarketingCampaignSummary): Record<string, unknown> {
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
    createdAt: campaign.createdAt.toISOString(),
    updatedAt: campaign.updatedAt.toISOString(),
  };
}

function serializeLead(lead: LeadSummary): Record<string, unknown> {
  return {
    id: lead.id,
    tenantId: lead.tenantId,
    adAccountId: lead.adAccountId,
    source: lead.source,
    externalLeadId: lead.externalLeadId,
    formId: lead.formId,
    campaignId: lead.campaignId,
    campaignKey: lead.campaignKey,
    adId: lead.adId,
    fullName: lead.fullName,
    email: lead.email,
    phone: lead.phone,
    postcode: lead.postcode,
    propertyType: lead.propertyType,
    loftType: lead.loftType,
    timeline: lead.timeline,
    budgetCents: lead.budgetCents,
    bedrooms: lead.bedrooms,
    suitability: lead.suitability,
    consentGiven: lead.consentGiven,
    marketingOptIn: lead.marketingOptIn,
    utmSource: lead.utmSource,
    utmCampaign: lead.utmCampaign,
    landingPage: lead.landingPage,
    message: lead.message,
    status: lead.status,
    warmth: lead.warmth,
    retentionExpiresAt: lead.retentionExpiresAt?.toISOString() ?? null,
    redactedAt: lead.redactedAt?.toISOString() ?? null,
    capturedAt: lead.capturedAt.toISOString(),
    createdAt: lead.createdAt.toISOString(),
    updatedAt: lead.updatedAt.toISOString(),
  };
}

/**
 * Discovery HTTP adapter.
 *
 * Tenant ids come from the authenticated principal. Reads require
 * `discovery:read`; connecting, revoking, syncing and budget changes require
 * `discovery:manage`. The Facebook webhook and the homeowner enquiry endpoint
 * are unauthenticated by design: the webhook is protected by HMAC over the
 * captured raw body, and the enquiry endpoint is protected by consent, strict
 * validation, a honeypot and a dedicated rate limit.
 *
 * Ad-account connect accepts an OAuth code that the initiating layer obtained
 * after validating a per-session `state`; this adapter does not mint or store
 * OAuth state itself.
 */
export function createDiscoveryRouter(
  service: DiscoveryService,
  guards: RequestAuthorizationGuards = permitAllGuards,
  options: DiscoveryRouterOptions = {},
): Router {
  const router = Router();
  const read = guards.authorize(PERMISSIONS.discoveryRead);
  const manage = guards.authorize(PERMISSIONS.discoveryManage);

  /**
   * The public form is cheap to submit and expensive to abuse. Ten enquiries
   * per minute per IP is well above a genuine householder's rate.
   */
  const publicIntakeLimiter = rateLimit({
    windowMs: 60_000,
    limit: 10,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    handler: (_request, _response, next) => {
      next(
        new AppError('Too many enquiries from this connection; please try again shortly', {
          statusCode: 429,
          code: 'INTAKE_RATE_LIMITED',
        }),
      );
    },
  });

  router.get('/status', (_request, response) => {
    response.status(200).json({
      module: 'discovery',
      status: 'loaded',
    });
  });

  router.get('/public/clients/:slug', async (request, response) => {
    const slug = queryString(request.params.slug) ?? '';
    const client = await service.resolvePublicClient(slug);
    response.status(200).setHeader('cache-control', 'public, max-age=60').json({ client });
  });

  router.get('/public/campaigns/:publicKey', async (request, response) => {
    const tenant = queryString(request.query.tenant);
    const publicKey = queryString(request.params.publicKey);
    const view = await service.resolvePublicCampaign(tenant ?? '', publicKey);

    response
      .status(200)
      .setHeader('cache-control', 'public, max-age=60')
      .json({ ...view });
  });

  router.post('/public/leads', publicIntakeLimiter, async (request, response) => {
    const body = PublicLeadBody.parse(request.body as unknown);
    const ipHash = hashIp(request, options.intakeHashSalt);
    const idempotencyKey = request.header('idempotency-key');
    const userAgent = request.header('user-agent');
    const result = await service.captureFirstPartyLead({
      tenantSlug: body.tenant,
      ...(body.campaignKey === undefined ? {} : { campaignKey: body.campaignKey }),
      ...(body.formKey === undefined ? {} : { formKey: body.formKey }),
      ...(body.fullName === undefined ? {} : { fullName: body.fullName }),
      ...(body.email === undefined ? {} : { email: body.email }),
      ...(body.phone === undefined ? {} : { phone: normalizePhoneInput(body.phone) ?? null }),
      ...(body.postcode === undefined ? {} : { postcode: body.postcode }),
      ...(body.propertyType === undefined ? {} : { propertyType: body.propertyType }),
      ...(body.loftType === undefined ? {} : { loftType: body.loftType }),
      ...(body.bedrooms === undefined ? {} : { bedrooms: body.bedrooms }),
      ...(body.timeline === undefined ? {} : { timeline: body.timeline }),
      ...(body.budgetCents === undefined ? {} : { budgetCents: body.budgetCents }),
      ...(body.message === undefined ? {} : { message: body.message }),
      consent: body.consent,
      consentVersion: body.consentVersion,
      ...(body.marketingOptIn === undefined ? {} : { marketingOptIn: body.marketingOptIn }),
      ...(body.utm === undefined ? {} : { utm: body.utm }),
      ...(body.landingPage === undefined ? {} : { landingPage: body.landingPage }),
      ...(body.referrer === undefined ? {} : { referrer: body.referrer }),
      ...(body.website === undefined ? {} : { honeypot: body.website }),
      ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
      ...(ipHash === undefined ? {} : { ipHash }),
      ...(userAgent === undefined ? {} : { userAgent }),
    });

    response
      .status(result.replayed || result.duplicate ? 200 : 201)
      .setHeader('cache-control', 'no-store')
      .json({
        leadId: result.leadId,
        reference: result.reference,
        status: 'received',
        replayed: result.replayed,
        duplicate: result.duplicate,
      });
  });

  router.get('/webhook/facebook', (request, response) => {
    const challenge = service.verifyWebhookChallenge({
      mode: queryString(request.query['hub.mode']),
      token: queryString(request.query['hub.verify_token']),
      challenge: queryString(request.query['hub.challenge']),
    });

    response.status(200).type('text/plain').send(challenge);
  });

  router.post('/webhook/facebook', async (request, response) => {
    const payload = request.rawBody;
    if (payload === undefined) {
      throw new AppError('Missing raw webhook payload', {
        statusCode: 400,
        code: 'MISSING_WEBHOOK_BODY',
      });
    }

    const signature = request.header('x-hub-signature-256') ?? request.header('x-hub-signature');
    const result = await service.ingestLeadWebhook(payload, signature);

    // Facebook retries any non-2xx delivery. Retrying is safe because accepted
    // leads are deduplicated by leadgen id, so a partial batch must fail loudly
    // rather than silently dropping the entries that hit a provider error.
    if (result.failed > 0) {
      throw new AppError('Facebook lead webhook was only partially processed', {
        statusCode: 502,
        code: 'FACEBOOK_WEBHOOK_PARTIAL_FAILURE',
        details: { ...result },
      });
    }

    response.status(200).json({ acknowledged: true, ...result });
  });

  router.get('/tenants/:tenantId/ad-accounts', read, async (request, response) => {
    const tenantId = authenticatedTenantId(request);
    const accounts = await service.listAdAccounts(tenantId);
    response.status(200).json({ adAccounts: accounts.map(serializeAdAccount) });
  });

  router.post('/tenants/:tenantId/ad-accounts', manage, async (request, response) => {
    const tenantId = authenticatedTenantId(request);
    const body = ConnectAdAccountBody.parse(request.body as unknown);
    const input: ConnectAdAccountRequest = {
      code: body.code,
      redirectUri: body.redirectUri,
      ...(body.externalAccountId === undefined
        ? {}
        : { externalAccountId: body.externalAccountId }),
      ...(body.pageId === undefined ? {} : { pageId: body.pageId }),
    };

    const account = await service.connectAdAccount(tenantId, input);
    response
      .status(201)
      .location(`${request.baseUrl}/tenants/${tenantId}/ad-accounts`)
      .json(serializeAdAccount(account));
  });

  router.delete(
    '/tenants/:tenantId/ad-accounts/:externalAccountId',
    manage,
    async (request, response) => {
      const tenantId = authenticatedTenantId(request);
      const externalAccountId = parseExternalAccountId(request.params.externalAccountId);
      const account = await service.disconnectAdAccount(tenantId, externalAccountId);
      response.status(200).json(serializeAdAccount(account));
    },
  );

  router.post('/tenants/:tenantId/campaigns/sync', manage, async (request, response) => {
    const tenantId = authenticatedTenantId(request);
    const body = SyncCampaignsBody.parse(request.body as unknown);
    const result = await service.syncCampaigns(tenantId, body.externalAccountId);
    response.status(200).json({
      adAccountId: result.adAccountId,
      syncedCampaigns: result.syncedCampaigns,
      syncedAt: result.syncedAt.toISOString(),
    });
  });

  router.get('/tenants/:tenantId/campaigns', read, async (request, response) => {
    const tenantId = authenticatedTenantId(request);
    const query = ListQuery.parse(request.query);
    const campaigns = await service.listCampaigns(tenantId, query.limit);
    response.status(200).json({ campaigns: campaigns.map(serializeCampaign) });
  });

  router.patch(
    '/tenants/:tenantId/campaigns/:externalCampaignId/budget',
    manage,
    async (request, response) => {
      const tenantId = authenticatedTenantId(request);
      const externalCampaignId = parseCampaignId(request.params.externalCampaignId);
      const body = UpdateBudgetBody.parse(request.body as unknown);
      const campaign = await service.updateCampaignBudget(
        tenantId,
        externalCampaignId,
        body.dailyBudgetCents,
      );
      response.status(200).json(serializeCampaign(campaign));
    },
  );

  router.get('/tenants/:tenantId/marketing-campaigns', read, async (request, response) => {
    const tenantId = authenticatedTenantId(request);
    const query = ListQuery.parse(request.query);
    const campaigns = await service.listMarketingCampaigns(tenantId, query.limit);
    response.status(200).json({ campaigns: campaigns.map(serializeMarketingCampaign) });
  });

  router.post('/tenants/:tenantId/marketing-campaigns', manage, async (request, response) => {
    const tenantId = authenticatedTenantId(request);
    const body = MarketingCampaignBody.parse(request.body as unknown);
    const campaign = await service.createMarketingCampaign(tenantId, {
      name: body.name,
      publicKey: body.publicKey,
      ...(body.channel === undefined ? {} : { channel: body.channel }),
      ...(body.externalCampaignId === undefined
        ? {}
        : { externalCampaignId: body.externalCampaignId }),
      ...(body.utmSource === undefined ? {} : { utmSource: body.utmSource }),
      ...(body.utmMedium === undefined ? {} : { utmMedium: body.utmMedium }),
      ...(body.utmCampaign === undefined ? {} : { utmCampaign: body.utmCampaign }),
      ...(body.landingPage === undefined ? {} : { landingPage: body.landingPage }),
    });

    response
      .status(201)
      .location(`${request.baseUrl}/tenants/${tenantId}/marketing-campaigns/${campaign.publicKey}`)
      .json(serializeMarketingCampaign(campaign));
  });

  router.get('/tenants/:tenantId/leads', read, async (request, response) => {
    const tenantId = authenticatedTenantId(request);
    const query = ListQuery.parse(request.query);
    const leads = await service.listLeads(tenantId, query.limit);
    response.status(200).json({ leads: leads.map(serializeLead) });
  });

  router.delete('/tenants/:tenantId/leads/:leadId', manage, async (request, response) => {
    const tenantId = authenticatedTenantId(request);
    const leadId = routeParamOrThrow(request.params.leadId, 'leadId');
    const lead = await service.eraseLead(tenantId, leadId);
    response.status(200).json(serializeLead(lead));
  });

  router.post('/tenants/:tenantId/leads/:leadId/outreach-approval', manage, async (request, response) => {
    const tenantId = authenticatedTenantId(request);
    const principal = request.auth;
    if (principal === undefined) {
      throw AppError.unauthorized('A tenant context is required');
    }
    const leadId = routeParamOrThrow(request.params.leadId, 'leadId');
    const lead = await service.approveOutreach(tenantId, leadId, principal.userId);
    response.status(200).json(serializeLead(lead));
  });

  router.post('/tenants/:tenantId/leads/retention/purge', manage, async (request, response) => {
    const tenantId = authenticatedTenantId(request);
    const redacted = await service.purgeExpiredLeads(tenantId);
    response.status(200).json({ redacted });
  });

  return router;
}

function routeParamOrThrow(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new AppError(`${field} is required`, {
      statusCode: 400,
      code: 'INVALID_PATH_PARAMETER',
      details: { field },
    });
  }
  return value;
}
