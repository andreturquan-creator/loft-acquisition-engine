import { createHmac, timingSafeEqual } from 'node:crypto';
import axios from 'axios';
import { z } from 'zod';
import { AppError } from '../../../shared/index.js';
import type { CampaignStatus } from '../domain/campaign-metrics.js';
import type {
  FacebookAdAccountProfile,
  FacebookCampaignSnapshot,
  FacebookCredential,
  FacebookCredentialExchangeInput,
  FacebookLeadNotification,
  FacebookLeadSubmission,
  FacebookMarketingGateway,
  FacebookWebhookChallengeInput,
} from '../application/ports/facebook-gateway.js';

const DEFAULT_GRAPH_BASE_URL = 'https://graph.facebook.com';
const DEFAULT_API_VERSION = 'v21.0';
const DEFAULT_TIMEOUT_MS = 15_000;
const ACCOUNT_FIELDS = 'id,name,currency,timezone_name';
const CAMPAIGN_FIELDS =
  'id,name,status,objective,daily_budget,lifetime_budget,' +
  'insights.date_preset(last_30d){spend,impressions,clicks,actions}';
const LEAD_FIELDS = 'id,created_time,form_id,ad_id,adgroup_id,campaign_id,field_data';

const AccountSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  currency: z.string().min(1),
  timezone_name: z.string().min(1),
});

const AccountListSchema = z.object({
  data: z.array(AccountSchema),
});

const TokenResponseSchema = z.object({
  access_token: z.string().min(1),
  expires_in: z.number().optional(),
});

const CampaignInsightSchema = z.object({
  spend: z.string().optional(),
  impressions: z.string().optional(),
  clicks: z.string().optional(),
  actions: z
    .array(
      z.object({
        action_type: z.string(),
        value: z.union([z.string(), z.number()]),
      }),
    )
    .optional(),
});

const CampaignSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  status: z.string().min(1),
  objective: z.string().optional(),
  daily_budget: z.string().optional(),
  lifetime_budget: z.string().optional(),
  insights: z
    .object({
      data: z.array(CampaignInsightSchema).optional(),
    })
    .optional(),
});

const CampaignListSchema = z.object({
  data: z.array(CampaignSchema),
});

const LeadFieldSchema = z.object({
  name: z.string().min(1),
  values: z.array(z.string()),
});

const LeadSchema = z.object({
  id: z.string().min(1),
  created_time: z.string().min(1),
  form_id: z.string().optional(),
  ad_id: z.string().optional(),
  campaign_id: z.string().optional(),
  field_data: z.array(LeadFieldSchema),
});

const LeadgenValueSchema = z.object({
  leadgen_id: z.string().min(1),
  page_id: z.string().min(1).optional(),
  form_id: z.string().min(1),
  created_time: z.union([z.string(), z.number()]).optional(),
  ad_id: z.string().optional(),
  campaign_id: z.string().optional(),
});

const WebhookSchema = z.object({
  object: z.string(),
  entry: z
    .array(
      z.object({
        id: z.string().min(1),
        time: z.number().optional(),
        changes: z
          .array(
            z.object({
              field: z.string(),
              value: z.unknown(),
            }),
          )
          .default([]),
      }),
    )
    .default([]),
});

const MutationSchema = z.object({
  success: z.boolean().optional(),
});

export interface FacebookGraphRequest {
  readonly method: 'GET' | 'POST';
  readonly path: string;
  readonly params?: Readonly<Record<string, string>>;
  readonly body?: Readonly<Record<string, string>>;
}

/**
 * Narrow HTTP seam. Production uses Axios; tests inject a test double so
 * campaign, lead and token mapping can be verified without network access.
 */
export interface FacebookGraphTransport {
  request<Response>(request: FacebookGraphRequest): Promise<Response>;
}

export interface FacebookMarketingAdapterOptions {
  readonly appId?: string | undefined;
  readonly appSecret?: string | undefined;
  readonly webhookVerifyToken?: string | undefined;
  readonly graphBaseUrl?: string | undefined;
  readonly apiVersion?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly transport?: FacebookGraphTransport | undefined;
}

function invalidPayload(kind: string): AppError {
  return new AppError(`Facebook ${kind} payload is invalid`, {
    statusCode: 502,
    code: 'FACEBOOK_PROVIDER_PAYLOAD_INVALID',
  });
}

function invalidSignature(): AppError {
  return new AppError('Invalid Facebook webhook signature', {
    statusCode: 400,
    code: 'INVALID_WEBHOOK_SIGNATURE',
  });
}

function normalizeAdAccountId(value: string): string {
  const trimmed = value.trim();
  return trimmed.startsWith('act_') ? trimmed : `act_${trimmed}`;
}

function normalizeFieldName(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

function mapCampaignStatus(value: string): CampaignStatus {
  switch (value.toUpperCase()) {
    case 'ACTIVE':
      return 'active';
    case 'PAUSED':
      return 'paused';
    case 'ARCHIVED':
    case 'DELETED':
      return 'archived';
    case 'COMPLETED':
      return 'completed';
    default:
      return 'unknown';
  }
}

function parseBudgetCents(value: string | undefined): number | null {
  if (value === undefined || value.trim().length === 0) {
    return null;
  }

  // Facebook returns budgets as an integer amount in the account currency's
  // smallest unit, so no conversion is needed.
  const cents = Number.parseInt(value, 10);
  if (!Number.isSafeInteger(cents) || cents < 0) {
    throw invalidPayload('campaign budget');
  }
  return cents;
}

function parseSpendCents(value: string | undefined): number {
  if (value === undefined || value.trim().length === 0) {
    return 0;
  }

  const amount = Number.parseFloat(value);
  if (!Number.isFinite(amount) || amount < 0) {
    throw invalidPayload('campaign spend');
  }
  return Math.round(amount * 100);
}

function parseCount(value: string | undefined): number {
  if (value === undefined || value.trim().length === 0) {
    return 0;
  }

  const count = Number.parseInt(value, 10);
  if (!Number.isSafeInteger(count) || count < 0) {
    throw invalidPayload('campaign metric');
  }
  return count;
}

function parseLeadCount(
  actions: readonly { readonly action_type: string; readonly value: string | number }[] | undefined,
): number {
  if (actions === undefined) {
    return 0;
  }

  for (const action of actions) {
    if (action.action_type === 'lead') {
      const value =
        typeof action.value === 'number' ? action.value : Number.parseInt(action.value, 10);
      if (!Number.isSafeInteger(value) || value < 0) {
        throw invalidPayload('lead action');
      }
      return value;
    }
  }

  return 0;
}

function toCampaignSnapshot(campaign: z.infer<typeof CampaignSchema>): FacebookCampaignSnapshot {
  const insight = campaign.insights?.data?.[0];

  return {
    externalCampaignId: campaign.id,
    name: campaign.name,
    status: mapCampaignStatus(campaign.status),
    objective: campaign.objective ?? null,
    dailyBudgetCents: parseBudgetCents(campaign.daily_budget),
    lifetimeBudgetCents: parseBudgetCents(campaign.lifetime_budget),
    spendCents: parseSpendCents(insight?.spend),
    impressions: parseCount(insight?.impressions),
    clicks: parseCount(insight?.clicks),
    leads: parseLeadCount(insight?.actions),
  };
}

function toFieldValues(
  fields: readonly { readonly name: string; readonly values: readonly string[] }[],
): Readonly<Record<string, string>> {
  const values: Record<string, string> = {};

  for (const field of fields) {
    const name = normalizeFieldName(field.name);
    if (name.length === 0 || name in values) {
      continue;
    }
    const value = field.values.find((candidate) => candidate.trim().length > 0);
    if (value !== undefined) {
      values[name] = value.trim();
    }
  }

  return values;
}

function pick(values: Readonly<Record<string, string>>, names: readonly string[]): string | null {
  for (const name of names) {
    const value = values[name];
    if (value !== undefined && value.length > 0) {
      return value;
    }
  }
  return null;
}

function combineName(values: Readonly<Record<string, string>>): string | null {
  const fullName = pick(values, ['full_name', 'fullname', 'name']);
  if (fullName !== null) {
    return fullName;
  }

  const first = pick(values, ['first_name', 'firstname']);
  const last = pick(values, ['last_name', 'lastname']);
  const combined = [first, last]
    .filter((part): part is string => part !== null)
    .join(' ')
    .trim();
  return combined.length > 0 ? combined : null;
}

function toLeadSubmission(lead: z.infer<typeof LeadSchema>): FacebookLeadSubmission {
  const createdAt = new Date(lead.created_time);
  if (Number.isNaN(createdAt.getTime())) {
    throw invalidPayload('lead created_time');
  }

  const fieldValues = toFieldValues(lead.field_data);

  return {
    leadgenId: lead.id,
    formId: lead.form_id ?? null,
    createdTime: createdAt,
    campaignId: lead.campaign_id ?? null,
    adId: lead.ad_id ?? null,
    fullName: combineName(fieldValues),
    email: pick(fieldValues, ['email', 'email_address', 'work_email']),
    phone: pick(fieldValues, ['phone_number', 'phone', 'mobile', 'mobile_number']),
    postcode: pick(fieldValues, ['postcode', 'postal_code', 'zip_code', 'zip']),
    propertyType: pick(fieldValues, ['property_type', 'property', 'loft_type', 'project_type']),
    message: pick(fieldValues, [
      'message',
      'comments',
      'notes',
      'additional_information',
      'tell_us_more',
    ]),
    timeline: pick(fieldValues, ['timeline', 'project_timeline', 'timeframe', 'when']),
    budgetCents: parseLeadBudgetCents(
      pick(fieldValues, ['budget', 'project_budget', 'budget_gbp']),
    ),
    fieldValues,
  };
}

/**
 * Lead forms express a budget in whole currency units ("50,000"), unlike the
 * Marketing API's campaign budgets which are already in minor units. Evidence
 * that cannot be read is dropped rather than failing the whole lead: the
 * ai-engine treats an absent budget as unknown confidence.
 */
function parseLeadBudgetCents(value: string | null | undefined): number | null {
  if (value === undefined || value === null || value.trim().length === 0) {
    return null;
  }

  const amount = Number.parseFloat(value.replace(/[^0-9.]/g, ''));
  if (!Number.isFinite(amount) || amount < 0) {
    return null;
  }

  const cents = Math.round(amount * 100);
  return Number.isSafeInteger(cents) && cents <= 100_000_000 ? cents : null;
}

function parseWebhookCreatedTime(
  value: string | number | undefined,
  entryTime: number | undefined,
): Date {
  const candidate = value ?? entryTime;

  if (candidate === undefined) {
    throw invalidPayload('leadgen created_time');
  }

  if (typeof candidate === 'number') {
    const fromSeconds = new Date(candidate * 1_000);
    if (Number.isNaN(fromSeconds.getTime())) {
      throw invalidPayload('leadgen created_time');
    }
    return fromSeconds;
  }

  const numeric = Number(candidate);
  const date =
    Number.isFinite(numeric) && /^\d+$/.test(candidate)
      ? new Date(numeric * 1_000)
      : new Date(candidate);
  if (Number.isNaN(date.getTime())) {
    throw invalidPayload('leadgen created_time');
  }
  return date;
}

function timingSafeEquals(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left, 'utf8');
  const rightBuffer = Buffer.from(right, 'utf8');
  return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
}

class AxiosFacebookTransport implements FacebookGraphTransport {
  constructor(
    private readonly baseUrl: string,
    private readonly timeoutMs: number,
  ) {}

  async request<Response>(request: FacebookGraphRequest): Promise<Response> {
    const response = await axios.request<Response>({
      method: request.method,
      baseURL: this.baseUrl,
      url: request.path,
      timeout: this.timeoutMs,
      headers: { accept: 'application/json' },
      ...(request.params === undefined ? {} : { params: { ...request.params } }),
      ...(request.body === undefined ? {} : { data: { ...request.body } }),
    });

    return response.data;
  }
}

/**
 * Facebook Graph/Marketing adapter.
 *
 * Responsibilities: OAuth token exchange, appsecret_proof signing, campaign and
 * insight normalisation, lead retrieval, webhook signature verification and the
 * GET subscription handshake. It never persists anything and never sees tenant
 * ids on the webhook path.
 */
export class FacebookMarketingAdapter implements FacebookMarketingGateway {
  private readonly appId: string | undefined;
  private readonly appSecret: string | undefined;
  private readonly webhookVerifyToken: string | undefined;
  private readonly apiVersion: string;
  private readonly transport: FacebookGraphTransport;

  constructor(options: FacebookMarketingAdapterOptions = {}) {
    this.appId = options.appId;
    this.appSecret = options.appSecret;
    this.webhookVerifyToken = options.webhookVerifyToken;
    this.apiVersion = options.apiVersion ?? DEFAULT_API_VERSION;
    this.transport =
      options.transport ??
      new AxiosFacebookTransport(
        (options.graphBaseUrl ?? DEFAULT_GRAPH_BASE_URL).replace(/\/+$/, ''),
        options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      );
  }

  async exchangeCredential(input: FacebookCredentialExchangeInput): Promise<FacebookCredential> {
    const { appId, appSecret } = this.requireAppCredentials();

    const shortLived = this.parse(
      TokenResponseSchema,
      await this.get('/oauth/access_token', {
        client_id: appId,
        client_secret: appSecret,
        redirect_uri: input.redirectUri,
        code: input.code,
      }),
      'access token',
    );

    // Short-lived tokens expire within hours; exchange for the long-lived token
    // that a background sync can actually use.
    const longLived = this.parse(
      TokenResponseSchema,
      await this.get('/oauth/access_token', {
        grant_type: 'fb_exchange_token',
        client_id: appId,
        client_secret: appSecret,
        fb_exchange_token: shortLived.access_token,
      }),
      'long-lived access token',
    );

    return {
      accessToken: longLived.access_token,
      expiresAt:
        typeof longLived.expires_in === 'number'
          ? new Date(Date.now() + longLived.expires_in * 1_000)
          : null,
    };
  }

  async fetchAdAccount(
    accessToken: string,
    externalAccountId?: string,
  ): Promise<FacebookAdAccountProfile> {
    const { appSecret } = this.requireAppCredentials();
    const params = this.authorizedParams(accessToken, appSecret, { fields: ACCOUNT_FIELDS });

    if (externalAccountId !== undefined) {
      const account = this.parse(
        AccountSchema,
        await this.get(`/${normalizeAdAccountId(externalAccountId)}`, params),
        'ad account',
      );

      return {
        externalAccountId: normalizeAdAccountId(account.id),
        accountName: account.name.trim(),
        currency: account.currency.trim().toUpperCase(),
        timezone: account.timezone_name.trim(),
      };
    }

    const list = this.parse(
      AccountListSchema,
      await this.get('/me/adaccounts', { ...params, limit: '1' }),
      'ad account list',
    );
    const account = list.data[0];
    if (account === undefined) {
      throw new AppError('No Facebook ad account is available for this token', {
        statusCode: 404,
        code: 'FACEBOOK_AD_ACCOUNT_NOT_FOUND',
      });
    }

    return {
      externalAccountId: normalizeAdAccountId(account.id),
      accountName: account.name.trim(),
      currency: account.currency.trim().toUpperCase(),
      timezone: account.timezone_name.trim(),
    };
  }

  async fetchCampaigns(
    accessToken: string,
    externalAccountId: string,
  ): Promise<readonly FacebookCampaignSnapshot[]> {
    const { appSecret } = this.requireAppCredentials();
    const response = this.parse(
      CampaignListSchema,
      await this.get(
        `/${normalizeAdAccountId(externalAccountId)}/campaigns`,
        this.authorizedParams(accessToken, appSecret, {
          fields: CAMPAIGN_FIELDS,
          limit: '200',
        }),
      ),
      'campaign list',
    );

    return response.data.map(toCampaignSnapshot);
  }

  async updateCampaignDailyBudget(
    accessToken: string,
    externalCampaignId: string,
    dailyBudgetCents: number,
  ): Promise<void> {
    const { appSecret } = this.requireAppCredentials();
    const result = this.parse(
      MutationSchema,
      await this.post(
        `/${externalCampaignId}`,
        this.authorizedParams(accessToken, appSecret, {
          daily_budget: String(dailyBudgetCents),
        }),
      ),
      'campaign update',
    );

    if (result.success === false) {
      throw invalidPayload('campaign update');
    }
  }

  async fetchLeadSubmission(
    accessToken: string,
    leadgenId: string,
  ): Promise<FacebookLeadSubmission> {
    const { appSecret } = this.requireAppCredentials();
    const lead = this.parse(
      LeadSchema,
      await this.get(
        `/${leadgenId}`,
        this.authorizedParams(accessToken, appSecret, { fields: LEAD_FIELDS }),
      ),
      'lead',
    );

    return toLeadSubmission(lead);
  }

  parseLeadWebhook(
    payload: Buffer,
    signature: string | undefined,
  ): readonly FacebookLeadNotification[] {
    this.verifySignature(payload, signature);

    let body: unknown;
    try {
      body = JSON.parse(payload.toString('utf8')) as unknown;
    } catch {
      throw invalidPayload('webhook');
    }

    const parsed = this.parse(WebhookSchema, body, 'webhook');
    if (parsed.object !== 'page') {
      return [];
    }

    const notifications: FacebookLeadNotification[] = [];

    for (const entry of parsed.entry) {
      for (const change of entry.changes) {
        if (change.field !== 'leadgen') {
          continue;
        }

        const value = LeadgenValueSchema.safeParse(change.value);
        if (!value.success) {
          // A malformed leadgen entry is not ignorable: dropping it would lose a
          // real enquiry, so fail so Facebook retries the delivery.
          throw invalidPayload('leadgen change');
        }

        notifications.push({
          leadgenId: value.data.leadgen_id,
          pageId: value.data.page_id ?? entry.id,
          formId: value.data.form_id,
          createdTime: parseWebhookCreatedTime(value.data.created_time, entry.time),
          adId: value.data.ad_id ?? null,
          campaignId: value.data.campaign_id ?? null,
        });
      }
    }

    return notifications;
  }

  verifySubscriptionChallenge(input: FacebookWebhookChallengeInput): string {
    if (input.mode !== 'subscribe') {
      throw new AppError('Unsupported Facebook webhook mode', {
        statusCode: 400,
        code: 'INVALID_WEBHOOK_MODE',
      });
    }

    const verifyToken = this.webhookVerifyToken;
    if (verifyToken === undefined || verifyToken.trim().length === 0) {
      throw new AppError('Facebook webhook verification is not configured', {
        statusCode: 503,
        code: 'FACEBOOK_WEBHOOK_NOT_CONFIGURED',
      });
    }

    if (input.challenge === undefined || input.challenge.trim().length === 0) {
      throw new AppError('Missing Facebook webhook challenge', {
        statusCode: 400,
        code: 'MISSING_WEBHOOK_CHALLENGE',
      });
    }

    if (input.token === undefined || !timingSafeEquals(input.token, verifyToken)) {
      throw new AppError('Invalid Facebook webhook verify token', {
        statusCode: 403,
        code: 'INVALID_WEBHOOK_VERIFY_TOKEN',
      });
    }

    return input.challenge;
  }

  private requireAppCredentials(): { appId: string; appSecret: string } {
    const appId = this.appId;
    const appSecret = this.appSecret;
    if (
      appId === undefined ||
      appId.trim().length === 0 ||
      appSecret === undefined ||
      appSecret.trim().length === 0
    ) {
      throw new AppError('Facebook integration is not configured', {
        statusCode: 503,
        code: 'FACEBOOK_NOT_CONFIGURED',
      });
    }
    return { appId, appSecret };
  }

  private requireWebhookSecret(): string {
    const appSecret = this.appSecret;
    if (appSecret === undefined || appSecret.trim().length === 0) {
      throw new AppError('Facebook webhook verification is not configured', {
        statusCode: 503,
        code: 'FACEBOOK_WEBHOOK_NOT_CONFIGURED',
      });
    }
    return appSecret;
  }

  private verifySignature(payload: Buffer, signature: string | undefined): void {
    const appSecret = this.requireWebhookSecret();

    if (signature === undefined || signature.trim().length === 0) {
      throw new AppError('Missing Facebook webhook signature header', {
        statusCode: 400,
        code: 'MISSING_WEBHOOK_SIGNATURE',
      });
    }

    const separator = signature.indexOf('=');
    if (separator <= 0) {
      throw invalidSignature();
    }

    const algorithm = signature.slice(0, separator).toLowerCase();
    const provided = signature.slice(separator + 1).trim();
    if (algorithm !== 'sha256' && algorithm !== 'sha1') {
      throw invalidSignature();
    }
    if (provided.length === 0 || !/^[0-9a-f]+$/i.test(provided)) {
      throw invalidSignature();
    }

    const expected = createHmac(algorithm, appSecret).update(payload).digest('hex');
    const providedBuffer = Buffer.from(provided, 'hex');
    const expectedBuffer = Buffer.from(expected, 'hex');
    if (
      providedBuffer.length !== expectedBuffer.length ||
      !timingSafeEqual(providedBuffer, expectedBuffer)
    ) {
      throw invalidSignature();
    }
  }

  private authorizedParams(
    accessToken: string,
    appSecret: string,
    extra: Readonly<Record<string, string>>,
  ): Readonly<Record<string, string>> {
    return {
      ...extra,
      access_token: accessToken,
      // Facebook requires this proof for server-side calls made with an app
      // secret; without it, token leakage is much easier to exploit.
      appsecret_proof: createHmac('sha256', appSecret).update(accessToken).digest('hex'),
    };
  }

  private async get(path: string, params: Readonly<Record<string, string>>): Promise<unknown> {
    return this.call({ method: 'GET', path: this.graphPath(path), params });
  }

  private async post(path: string, body: Readonly<Record<string, string>>): Promise<unknown> {
    return this.call({ method: 'POST', path: this.graphPath(path), body });
  }

  private async call(request: FacebookGraphRequest): Promise<unknown> {
    try {
      return await this.transport.request<unknown>(request);
    } catch (error) {
      if (error instanceof AppError) {
        throw error;
      }
      throw new AppError('Facebook Graph API request failed', {
        statusCode: 502,
        code: 'FACEBOOK_PROVIDER_ERROR',
        cause: error,
      });
    }
  }

  private graphPath(path: string): string {
    const suffix = path.startsWith('/') ? path : `/${path}`;
    return `/${this.apiVersion}${suffix}`;
  }

  private parse<Output>(schema: z.ZodType<Output>, value: unknown, kind: string): Output {
    const parsed = schema.safeParse(value);
    if (!parsed.success) {
      throw invalidPayload(kind);
    }
    return parsed.data;
  }
}
