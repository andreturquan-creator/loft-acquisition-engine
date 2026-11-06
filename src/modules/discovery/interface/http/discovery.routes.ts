import { Router } from 'express';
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
} from '../../application/discovery-service.js';
import { MAX_DAILY_BUDGET_CENTS, MIN_DAILY_BUDGET_CENTS } from '../../domain/campaign-metrics.js';

const ExternalAccountIdSchema = z.string().regex(/^act_[0-9]{5,32}$/);
const PageIdSchema = z.string().regex(/^[0-9]{5,32}$/);
const CampaignIdSchema = z.string().min(1).max(100);

const ConnectAdAccountBody = z.object({
  code: z.string().min(1).max(4_096),
  redirectUri: z.string().url().max(2_048),
  externalAccountId: ExternalAccountIdSchema.optional(),
  pageId: PageIdSchema.optional(),
});

const SyncCampaignsBody = z.object({
  externalAccountId: ExternalAccountIdSchema.optional(),
});

const UpdateBudgetBody = z.object({
  dailyBudgetCents: z.number().int().min(MIN_DAILY_BUDGET_CENTS).max(MAX_DAILY_BUDGET_CENTS),
});

const ListQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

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

function serializeLead(lead: LeadSummary): Record<string, unknown> {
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
 * `discovery:manage`. The Facebook webhook is unauthenticated by design and is
 * protected by HMAC signature verification over the captured raw body.
 *
 * Ad-account connect accepts an OAuth code that the initiating layer obtained
 * after validating a per-session `state`; this adapter does not mint or store
 * OAuth state itself.
 */
export function createDiscoveryRouter(
  service: DiscoveryService,
  guards: RequestAuthorizationGuards = permitAllGuards,
): Router {
  const router = Router();
  const read = guards.authorize(PERMISSIONS.discoveryRead);
  const manage = guards.authorize(PERMISSIONS.discoveryManage);

  router.get('/status', (_request, response) => {
    response.status(200).json({
      module: 'discovery',
      status: 'loaded',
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

  router.get('/tenants/:tenantId/leads', read, async (request, response) => {
    const tenantId = authenticatedTenantId(request);
    const query = ListQuery.parse(request.query);
    const leads = await service.listLeads(tenantId, query.limit);
    response.status(200).json({ leads: leads.map(serializeLead) });
  });

  return router;
}
