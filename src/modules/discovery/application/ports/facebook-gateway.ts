import type { CampaignStatus } from '../../domain/campaign-metrics.js';

/**
 * OAuth code exchanged for a provider credential. `expiresAt` is null when
 * Facebook does not return a lifetime (for example a never-expiring page token).
 */
export interface FacebookCredentialExchangeInput {
  readonly code: string;
  readonly redirectUri: string;
}

export interface FacebookCredential {
  readonly accessToken: string;
  readonly expiresAt: Date | null;
}

export interface FacebookAdAccountProfile {
  readonly externalAccountId: string;
  readonly accountName: string;
  readonly currency: string;
  readonly timezone: string;
}

export interface FacebookCampaignSnapshot {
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
}

/**
 * One leadgen entry from a Facebook webhook. The webhook carries identifiers
 * only; the field data must be fetched from the Graph API with a Page token.
 */
export interface FacebookLeadNotification {
  readonly leadgenId: string;
  readonly pageId: string;
  readonly formId: string;
  readonly createdTime: Date;
  readonly adId: string | null;
  readonly campaignId: string | null;
}

export interface FacebookLeadSubmission {
  readonly leadgenId: string;
  readonly formId: string | null;
  readonly createdTime: Date;
  readonly campaignId: string | null;
  readonly adId: string | null;
  readonly fullName: string | null;
  readonly email: string | null;
  readonly phone: string | null;
  readonly postcode: string | null;
  readonly propertyType: string | null;
  readonly message: string | null;
  /**
   * Optional buying-intent evidence captured by the lead form. These are the
   * inputs the ai-engine needs to grade a lead without waiting for an operator;
   * an absent timeline is scored as `unknown` rather than guessed.
   */
  readonly timeline?: string | null;
  readonly budgetCents?: number | null;
  /** Canonicalised form values, retained for audit and future re-mapping. */
  readonly fieldValues: Readonly<Record<string, string>>;
}

export interface FacebookWebhookChallengeInput {
  readonly mode: string | undefined;
  readonly token: string | undefined;
  readonly challenge: string | undefined;
}

/**
 * Port for the Facebook Graph/Marketing API. The application layer never sees
 * HTTP, signatures or Facebook's wire format; the adapter owns verification,
 * pagination and payload normalisation.
 */
export interface FacebookMarketingGateway {
  /** Exchanges an OAuth code for a long-lived access token. */
  exchangeCredential(input: FacebookCredentialExchangeInput): Promise<FacebookCredential>;

  /** Resolves the ad account the contractor selected (or the first one). */
  fetchAdAccount(
    accessToken: string,
    externalAccountId?: string,
  ): Promise<FacebookAdAccountProfile>;

  fetchCampaigns(
    accessToken: string,
    externalAccountId: string,
  ): Promise<readonly FacebookCampaignSnapshot[]>;

  updateCampaignDailyBudget(
    accessToken: string,
    externalCampaignId: string,
    dailyBudgetCents: number,
  ): Promise<void>;

  fetchLeadSubmission(accessToken: string, leadgenId: string): Promise<FacebookLeadSubmission>;

  /**
   * Verifies the `x-hub-signature-256` header against the raw request bytes and
   * extracts leadgen notifications. Throws a shared `AppError` for a missing or
   * invalid signature.
   */
  parseLeadWebhook(
    payload: Buffer,
    signature: string | undefined,
  ): readonly FacebookLeadNotification[];

  /**
   * Completes Facebook's GET subscription handshake by returning the challenge
   * only when the verify token matches.
   */
  verifySubscriptionChallenge(input: FacebookWebhookChallengeInput): string;
}
